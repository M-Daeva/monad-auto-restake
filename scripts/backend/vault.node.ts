// NODE ONLY. Worker signer backed by the self-hosted signing-guard + HashiCorp Vault.
//
//   backend ──AppRole login──▶ guard ──▶ Vault        (short-lived token, IP-bound)
//   backend ──unsigned tx + token──▶ guard            (guard checks the token with Vault,
//                                                      applies policy.json, signs)
//
// The private key never reaches the backend: it is stored encrypted by Vault transit and
// only decrypted inside the guard. This module sends unsigned txs and gets signed txs back.
import { readFile } from "node:fs/promises";
import { getAddress, serializeTransaction, type Address, type Hex } from "viem";
import { toAccount } from "viem/accounts";
import type { TxSigner } from "../common";

export interface VaultAppRoleConfig {
  /** signing-guard URL, e.g. https://signer.internal:8443 (HTTPS is mandatory) */
  addr: string;
  /** key name in the guard (policy.json keyName) */
  keyName: string;
  /** Expected address of the key. Pinned: a different key is refused. */
  address: string;
  roleId?: string;
  roleIdFile?: string;
  secretId?: string;
  secretIdFile?: string;
  /** Re-login this many seconds before the token expires (default 300) */
  refreshMarginS?: number;
}

interface Session {
  token: string;
  expiresAt: number; // ms epoch
}

class RemoteError extends Error {
  constructor(
    readonly status: number,
    readonly response: string
  ) {
    super(`signing-guard / Vault refused (${status}): ${response}`);
    this.name = "RemoteError";
  }
}

async function secret(inline: string | undefined, file: string | undefined, name: string) {
  if (inline) return inline.trim();
  if (file) {
    try {
      return (await readFile(file, "utf8")).trim();
    } catch (e) {
      throw new Error(
        `Vault config: cannot read ${name}File "${file}" (${(e as NodeJS.ErrnoException).code ?? e}). ` +
          `Copy it from the Vault server, or set <NAME>_SOURCE=keystore to use a local key.`
      );
    }
  }
  throw new Error(`Vault config: ${name} or ${name}File is required`);
}

/** Token expired / revoked → worth one re-login. Policy rejections are NOT retried. */
function isTokenError(e: unknown): boolean {
  return (
    e instanceof RemoteError &&
    e.status === 403 &&
    !e.response.includes("signing-guard") &&
    /permission denied|missing client token|invalid token/i.test(e.response)
  );
}

export async function loadVaultSigner(cfg: VaultAppRoleConfig): Promise<TxSigner> {
  const addr = cfg.addr.replace(/\/+$/, "");
  if (!addr.startsWith("https://")) throw new Error("Vault config: addr must be https://");

  const roleId = await secret(cfg.roleId, cfg.roleIdFile, "roleId");
  const secretId = await secret(cfg.secretId, cfg.secretIdFile, "secretId");
  const marginMs = (cfg.refreshMarginS ?? 300) * 1000;
  const address = getAddress(cfg.address);

  async function request<T>(path: string, init: { token?: string; body?: unknown; method?: string }) {
    const res = await fetch(`${addr}${path}`, {
      method: init.method ?? "POST",
      headers: {
        "Content-Type": "application/json",
        ...(init.token ? { "X-Vault-Token": init.token } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new RemoteError(res.status, text);
    return JSON.parse(text) as T;
  }

  async function login(): Promise<Session> {
    const body = await request<{ auth?: { client_token: string; lease_duration: number } }>(
      "/v1/auth/approle/login",
      { body: { role_id: roleId, secret_id: secretId } }
    ).catch((e) => {
      throw new Error(`Vault AppRole login failed: ${(e as Error).message}`);
    });
    if (!body.auth) throw new Error("Vault AppRole login: no auth in response");
    return {
      token: body.auth.client_token,
      expiresAt: Date.now() + body.auth.lease_duration * 1000,
    };
  }

  let session = await login();
  let pending: Promise<Session> | undefined;

  /** Single-flight refresh: concurrent signers share one login */
  function refresh(): Promise<Session> {
    pending ??= login()
      .then((s) => (session = s))
      .finally(() => (pending = undefined));
    return pending;
  }

  async function current(): Promise<Session> {
    return Date.now() < session.expiresAt - marginMs ? session : refresh();
  }

  // Pin the key: the guard must serve exactly the address we expect
  const info = await request<{ data: { address: Address } }>(`/v1/evm/keys/${cfg.keyName}`, {
    method: "GET",
    token: session.token,
  });
  if (getAddress(info.data.address) !== address) {
    throw new Error(`Guard key "${cfg.keyName}" is ${info.data.address}, expected ${address}`);
  }

  async function sign(unsigned: Hex): Promise<Hex> {
    const call = (token: string) =>
      request<{ data: { signed_transaction: Hex } }>(`/v1/evm/sign/${cfg.keyName}`, {
        token,
        body: { transaction: unsigned },
      });

    try {
      return (await call((await current()).token)).data.signed_transaction;
    } catch (e) {
      if (!isTokenError(e)) throw e;
      // RFC 6979 signatures are deterministic, so retrying the same tx is safe
      return (await call((await refresh()).token)).data.signed_transaction;
    }
  }

  return toAccount({
    address,
    async signTransaction(transaction, options) {
      const serializer = options?.serializer ?? serializeTransaction;
      // the caller (handleTx) re-checks fields and the recovered signer
      return sign(serializer(transaction) as Hex);
    },
    // Off-chain signatures (permits, EIP-7702 authorizations, Safe txs) can move funds
    // without a visible tx, so the worker key never produces them.
    async signMessage() {
      throw new Error("Vault signer: message signing is disabled by design");
    },
    async signTypedData() {
      throw new Error("Vault signer: typed-data signing is disabled by design");
    },
  });
}

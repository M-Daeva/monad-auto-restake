// NODE ONLY. Named signers (ADMIN, WORKER, ...) resolved from env.
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import type { TxSigner } from "../common";
import { decryptKeystore, readSecretFile } from "./utils";
import { loadVaultSigner, type VaultAppRoleConfig } from "./vault.node";

type SignerSource = "vault" | "keystore" | "private_key";
const SOURCES: SignerSource[] = ["vault", "keystore", "private_key"];

/**
 * Resolves a named signer from env:
 *   <NAME>_VAULT        JSON VaultAppRoleConfig — signing-guard + Vault via AppRole (production)
 *                       {"addr":"https://signer.internal:8443","keyName":"oracle-worker",
 *                        "address":"0x...","roleIdFile":"/etc/oracle/role_id",
 *                        "secretIdFile":"/etc/oracle/secret_id"}
 *   <NAME>_KEYSTORE     path to an encrypted v3 keystore (`cast wallet new`), password from
 *                       <NAME>_KEYSTORE_PASSWORD_FILE (or <NAME>_KEYSTORE_PASSWORD for dev)
 *   <NAME>_PRIVATE_KEY  0x-hex private key (local anvil / CI only)
 *
 * <NAME>_SOURCE=vault|keystore|private_key picks one explicitly; otherwise the first one set wins.
 * Returns undefined if none is set.
 */
export async function loadSignerFromEnv(
  name: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<TxSigner | undefined> {
  const picked = env[`${name}_SOURCE`]?.trim().toLowerCase();
  if (picked && !SOURCES.includes(picked as SignerSource)) {
    throw new Error(`${name}_SOURCE must be one of ${SOURCES.join(", ")}, got "${picked}"`);
  }

  const source =
    (picked as SignerSource | undefined) ?? SOURCES.find((s) => env[`${name}_${s.toUpperCase()}`]);
  if (!source) return undefined;

  const value = env[`${name}_${source.toUpperCase()}`];
  if (!value) {
    throw new Error(`${name}_SOURCE=${source} but ${name}_${source.toUpperCase()} is not set`);
  }

  switch (source) {
    case "vault":
      return loadVaultSigner(JSON.parse(value) as VaultAppRoleConfig);

    case "keystore": {
      const passwordFile = env[`${name}_KEYSTORE_PASSWORD_FILE`];
      const password = passwordFile
        ? await readSecretFile(passwordFile)
        : env[`${name}_KEYSTORE_PASSWORD`];
      if (password === undefined) {
        throw new Error(`${name}_KEYSTORE needs ${name}_KEYSTORE_PASSWORD_FILE`);
      }
      return privateKeyToAccount(await decryptKeystore(value, password));
    }

    case "private_key":
      return privateKeyToAccount(value.trim() as Hex);
  }
}

/**
 * Admin: contract owner (upgrades / config). Keep it OFF the server — a Safe multisig or a
 * hardware wallet (`forge script --ledger`). The keystore source is for testnets.
 */
export function loadAdminSigner(): Promise<TxSigner> {
  return loadRequired("ADMIN");
}

/** Worker: the hot key that updates prices. Production: WORKER_VAULT. */
export function loadWorkerSigner(): Promise<TxSigner> {
  return loadRequired("WORKER");
}

export async function loadRequired(name: string): Promise<TxSigner> {
  const signer = await loadSignerFromEnv(name);
  if (!signer) {
    throw new Error(
      `${name} signer not configured: set ${name}_VAULT, ${name}_KEYSTORE or ${name}_PRIVATE_KEY in .env`
    );
  }
  return signer;
}

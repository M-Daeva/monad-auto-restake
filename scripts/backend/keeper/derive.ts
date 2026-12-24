// keeper/derive.ts — enrollment derivation (D20, 2026-12-24). The keeper's
// enrollment set is derived from ON-CHAIN vault state instead of a wallet
// signature: the owner's `configure(true, …)` tx and their `delegate` txs ARE
// the authorization (they are the exact state `compoundFor` checks), so the
// old EIP-712-signed POST/DELETE /enrollment was redundant — it only proved
// intent the chain already recorded. What it changes:
//
//   enable  = 1 tx (configure) — the pair appears here on the next derivation
//   remove  = undelegate/withdraw (the pair drops out), pause (the pair is
//             gated "disabled"), or setValidatorExcluded (on-chain opt-out,
//             the gate skips it — stronger than the old signed DELETE, which
//             only edited a DB row)
//
// Security: unchanged, or slightly stronger. A hostile registration/enrollment
// can at worst make the keeper POLL a pair — `compoundFor` still reverts
// unless the owner enabled + delegated on-chain (policy gates:
// not-deployed/disabled/excluded/no-active-stake). Removal is on-chain now.
//
// syncVaultPairs is pure over an injectable reads interface (unit-tested with
// fake reads in scripts/tests/keeper-derive.test.ts); onChainReads is the
// production binding. The manager calls it per registered vault, throttled
// (KEEPER_DERIVE_INTERVAL_MS) — delegation sets change rarely.
import {
  decodeFunctionResult,
  encodeFunctionData,
  type Address,
} from "viem";
import {
  autoCompoundVaultAbi,
  monadStakingAbi,
  STAKING_PRECOMPILE,
  type Provider,
} from "../../common";
import type { KeeperDb } from "./db";

/** The chain reads a vault's derivation needs — injectable for unit tests. */
export interface VaultReads {
  /** deployed code at the vault ("0x" or empty = not deployed). */
  getCode(vault: Address): Promise<string>;
  /** the vault's immutable owner — the pair's delegator column. */
  owner(vault: Address): Promise<Address | null>;
  /** the owner's on-chain opt-in (null = unreadable → skip the vault). */
  autoCompoundEnabled(vault: Address): Promise<boolean | null>;
  /** validator ids the vault holds a delegation record with (paginated). */
  delegations(vault: Address): Promise<bigint[]>;
}

/** Production reads over the injected provider (plain CALLs; failures read as
 * "unreadable" so a transient RPC hiccup never wipes the enrollment set). */
export function onChainReads(provider: Provider): VaultReads {
  async function call<T>(
    to: Address,
    abi: unknown,
    functionName: string,
    args: unknown[],
  ): Promise<T | null> {
    try {
      const { data } = await provider.client.call({
        to,
        data: encodeFunctionData({ abi, functionName, args } as never),
      });
      if (!data) return null;
      return decodeFunctionResult({ abi, functionName, data } as never) as T;
    } catch {
      return null;
    }
  }

  return {
    getCode: async (vault) => (await provider.client.getCode({ address: vault })) ?? "0x",
    owner: (vault) => call<Address>(vault, autoCompoundVaultAbi, "owner", []),
    autoCompoundEnabled: (vault) =>
      call<boolean>(vault, autoCompoundVaultAbi, "autoCompoundEnabled", []),
    delegations: async (vault) => {
      const ids: bigint[] = [];
      let start = 0n;
      // same pagination bound as the UI (hooks.ts useMyDelegations)
      for (let page = 0; page < 10; page++) {
        const result = await call<[boolean, bigint, bigint[]]>(
          STAKING_PRECOMPILE,
          monadStakingAbi,
          "getDelegations",
          [vault, start],
        );
        if (!result) break;
        const [done, nextValId, pageIds] = result;
        ids.push(...pageIds);
        if (done) break;
        start = nextValId;
      }
      return ids;
    },
  };
}

export interface DeriveResult {
  added: number;
  removed: number;
}

/** Reconciles one vault's pairs against its on-chain state:
 *
 *   - undeployed / unreadable vault            → no-op (nothing derivable)
 *   - validator left the delegation list       → pair removed (the "remove" path:
 *     undelegate/withdraw on-chain drops it)
 *   - enabled + delegated to a new validator   → pair added (delegator = the
 *     vault's immutable owner — read from the chain, never from the registry)
 *   - disabled                                 → existing pairs stay (the keeper's
 *     "disabled" gate skips them; resume is then instant, no re-derivation wait)
 *
 * Excluded validators (setValidatorExcluded) deliberately KEEP their pair —
 * the on-chain "excluded" gate skips it; dropping the row would re-enroll it
 * on the next re-inclusion and lose the compound history.
 */
export async function syncVaultPairs(
  db: KeeperDb,
  vault: Address,
  reads: VaultReads,
): Promise<DeriveResult> {
  const code = await reads.getCode(vault);
  if (code === "0x") return { added: 0, removed: 0 };
  const owner = await reads.owner(vault);
  if (!owner) return { added: 0, removed: 0 };
  const ids = await reads.delegations(vault);
  const enabled = await reads.autoCompoundEnabled(vault);

  const existing = db
    .listPairs()
    .filter((p) => p.vault.toLowerCase() === vault.toLowerCase());
  const onChain = new Set(ids);

  let removed = 0;
  for (const pair of existing) {
    if (!onChain.has(BigInt(pair.validatorId))) {
      db.removePair(pair.delegator, pair.vault, pair.validatorId);
      removed += 1;
    }
  }

  let added = 0;
  if (enabled === true) {
    const existingIds = new Set(existing.map((p) => BigInt(p.validatorId)));
    for (const id of ids) {
      if (!existingIds.has(id)) {
        db.addPair({ delegator: owner, vault, validatorId: Number(id) });
        added += 1;
      }
    }
  }
  return { added, removed };
}

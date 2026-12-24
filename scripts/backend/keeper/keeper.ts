// keeper/keeper.ts — the AutoCompoundVault keeper (docs/autocompound-spec.md §4).
// Permissionless: reads its assigned pairs from the SQLite DB (keeper/db.ts),
// applies the policy gates (keeper/policy.ts), ATOMICALLY claims each
// (pair, bucket) in compound_log so only one keeper compounds it, submits
// compoundFor() with transient-failure retry (keeper/submit.ts), and records
// the result (tx, gas, duration — the duration feeds the manager's
// pairs-per-keeper estimator and compound_log is the per-validator billing
// statement).
//
//   bun run keeper                        # standalone: ALL pairs in the DB
//
// Fleet mode (spawned by the keeper manager — KEEPER_ID set): only the pairs
// the manager assigned to this keeper (`pairs.keeper = KEEPER_ID`). The cold
// keeper simply has an empty set until the manager assigns its first pair.
//
// V1 funding is off-chain (spec §5): after each success the keeper logs the
// fee-claim line a validator's billing statement would consume. No on-chain
// escrow yet (CompoundFunding = V2).
//
// Env:
//   KEEPER_DB               path to the SQLite DB (default below)
//   KEEPER_ID               keeper name in the fleet (pairs.keeper = this).
//                           Unset = standalone keeper over ALL pairs.
//   KEEPER_ROLE             cold | hot (informational; assignment decides)
//   KEEPER_PRIVATE_KEY      fleet key (manager passes it); default ADMIN signer
//   KEEPER_NETWORK          MonadLocalnet | MonadTestnet | Monad (default MonadLocalnet)
//   MONAD_LOCALNET_RPC_URLS / MONAD_TESTNET_RPC_URLS / MONAD_RPC_URLS
//                           comma-separated RPC list — the keeper fails over
//                           from a failed endpoint to a healthy one
//   KEEPER_INTERVAL_MS      poll interval (default 10_000)
//   KEEPER_MAX_COMPOUNDS    exit after N successful compounds (default 0 = unlimited)
//   KEEPER_RESERVE_MON      never spend the keeper below this balance (default 1)
//   KEEPER_MIN_STAKE_MON    minimum active stake to compound (default 5; D16 — the
//                           economics gate was removed, profitability is not a gate)
//   KEEPER_MARGIN_BLOCKS    don't submit closer than this to the boundary (default 5)
//   KEEPER_COMPOUND_GAS     gas limit for compoundFor (default 600_000; measured
//                           559,047 on solonet: precompile compound + vault wrapper)
//   KEEPER_EPOCH_LENGTH     override the per-chain epoch length (defaults below)
//   KEEPER_EPOCH_DELAY      override the per-chain delay-window length
//   KEEPER_RETRY_MAX        compound submit attempts (default 3; transient errors only)
//   KEEPER_RETRY_BACKOFF_MS backoff base between attempts (default 2_000)
//   KEEPER_CLAIM_STALE_MS   take over an in-flight claim older than this (default 300_000)
//   KEEPER_RETRY_BLOCKS     per-pair scheduling (D18): after a non-epoch skip,
//                           re-check the pair after this many blocks
//                           (default epochLength / 2)
//
//   Restake interval: each pair's min-interval gate is driven by the user's
//   on-chain restakeIntervalSeconds (read from the vault) × the measured block
//   cadence. 0 = keeper default (one compound per epoch).
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import {
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  parseEther,
  type Address,
  type Hex,
} from "viem";
import {
  handleTx,
  l,
  monadStakingAbi,
  Network,
  STAKING_PRECOMPILE,
  wait,
  type Provider,
} from "../../common";
import { autoCompoundVaultAbi, createProviderFromList } from "../../common";
import { loadAdminSigner } from "../signer.node";
import { getRpcList } from "../utils";
import { openDb, type KeeperDb } from "./db";
import { FALLBACK_BPS, geometryFor, measureCadence } from "./geometry";
import { decide, DEFAULT_POLICY, nextDueBlock, type PairState } from "./policy";
import { isNoRetryError, SubmitExhaustedError, submitWithRetry } from "./submit";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEFAULT_DB = path.join(ROOT, "scripts/backend/keeper-db.sqlite");

const DB_PATH = process.env.KEEPER_DB ?? DEFAULT_DB;
const KEEPER_ID = process.env.KEEPER_ID?.trim() || null;
const INTERVAL_MS = Number(process.env.KEEPER_INTERVAL_MS ?? 10_000);
const MAX_COMPOUNDS = Number(process.env.KEEPER_MAX_COMPOUNDS ?? 0);
const RESERVE = parseEther(process.env.KEEPER_RESERVE_MON ?? "1");
const MIN_STAKE = parseEther(process.env.KEEPER_MIN_STAKE_MON ?? "5");
const MARGIN_BLOCKS = Number(process.env.KEEPER_MARGIN_BLOCKS ?? DEFAULT_POLICY.marginBlocks);
const COMPOUND_GAS = BigInt(process.env.KEEPER_COMPOUND_GAS ?? 600_000);
const RETRY_MAX = Number(process.env.KEEPER_RETRY_MAX ?? 3);
const RETRY_BACKOFF_MS = Number(process.env.KEEPER_RETRY_BACKOFF_MS ?? 2_000);
const CLAIM_STALE_MS = Number(process.env.KEEPER_CLAIM_STALE_MS ?? 300_000);

const EPOCH_LENGTH = Number(process.env.KEEPER_EPOCH_LENGTH ?? 0);
const EPOCH_DELAY = Number(process.env.KEEPER_EPOCH_DELAY ?? 0);

// ── chain reads ───────────────────────────────────────────────────────────────

async function readEpoch(provider: Provider): Promise<{ epoch: bigint; inDelay: boolean }> {
  const { data } = await provider.client.call({
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({ abi: monadStakingAbi, functionName: "getEpoch", args: [] }),
  });
  if (!data) throw new Error("precompile getEpoch: empty result");
  const [epoch, inDelay] = decodeFunctionResult({
    abi: monadStakingAbi,
    functionName: "getEpoch",
    data,
  }) as [bigint, boolean];
  return { epoch, inDelay };
}

async function readDelegator(provider: Provider, delegator: Address, validatorId: bigint) {
  try {
    const { data } = await provider.client.call({
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({
        abi: monadStakingAbi,
        functionName: "getDelegator",
        args: [validatorId, delegator],
      }),
    });
    if (!data) return null;
    const [stake, , unclaimed] = decodeFunctionResult({
      abi: monadStakingAbi,
      functionName: "getDelegator",
      data,
    }) as unknown as [bigint, bigint, bigint];
    return { stake, unclaimed };
  } catch {
    return null; // unknown delegator/validator — treated as no active stake
  }
}

/** Reads a config value from the vault (plain CALL). An undeployed vault has
 * no code → the read returns nothing and the pair is gated as not-deployed. */
async function readVaultConfig<T>(
  provider: Provider,
  vault: Address,
  functionName: "autoCompoundEnabled" | "validatorExcluded" | "restakeIntervalSeconds",
  args: unknown[],
  fallback: T,
): Promise<T> {
  try {
    const { data } = await provider.client.call({
      to: vault,
      data: encodeFunctionData({ abi: autoCompoundVaultAbi, functionName, args } as never),
    });
    if (!data) return fallback;
    // single-output decodeFunctionResult returns the BARE value, not an array
    return decodeFunctionResult({
      abi: autoCompoundVaultAbi,
      functionName,
      data,
    } as never) as T;
  } catch {
    return fallback;
  }
}

// ── epoch anchor (DB meta replaces the old state file) ────────────────────────

const META_EPOCH_START = "epoch_start_block";

/** The claim bucket for a pair: the per-epoch default, or the interval window
 * for sub-epoch restake periods (D12). Both keepers that could race on a pair
 * compute the same bucket from the chain head, so the UNIQUE(pair_id, bucket)
 * claim is race-free. */
function claimBucket(epoch: bigint, block: bigint, minIntervalBlocks: bigint): string {
  return minIntervalBlocks > 0n
    ? `win:${block / minIntervalBlocks}`
    : `epoch:${epoch}`;
}

// ── main loop ─────────────────────────────────────────────────────────────────

async function main() {
  // fleet mode: the manager passes this keeper's HD-derived key; standalone
  // falls back to the ADMIN signer
  const privateKey = process.env.KEEPER_PRIVATE_KEY?.trim();
  const signer = privateKey ? privateKeyToAccount(privateKey as Hex) : await loadAdminSigner();
  const keeperAddress = signer.address;

  const network = (process.env.KEEPER_NETWORK as Network) ?? Network.MonadLocalnet;
  const provider = createProviderFromList(network, getRpcList(network), signer);
  const chainId = await provider.client.getChainId();

  const geometry = geometryFor(chainId);
  const epochLength = EPOCH_LENGTH || geometry.length;
  const epochDelay = EPOCH_DELAY || geometry.delay;

  const db: KeeperDb = openDb(DB_PATH);

  // the pairs this keeper works: fleet mode = the manager's assignment;
  // standalone (no KEEPER_ID) = everything in the DB
  const readPairs = () => (KEEPER_ID ? db.listPairs(KEEPER_ID) : db.listPairs());

  l(`\n═══ AutoCompoundVault keeper ═══`);
  l(`chain id ${chainId} · epoch ${epochLength} blocks (delay ${epochDelay}) · margin ${MARGIN_BLOCKS} blocks`);
  l(`db ${DB_PATH} · mode ${KEEPER_ID ? `fleet (keeper "${KEEPER_ID}")` : "standalone (all pairs)"}`);
  l(`rpc failover: ${getRpcList(network).join(", ")}`);
  l(`keeper ${keeperAddress} · reserve ${formatEther(RESERVE)} MON · interval ${INTERVAL_MS / 1000}s`);
  l(`retry ${RETRY_MAX} attempts / ${RETRY_BACKOFF_MS}ms backoff · stale claim ${CLAIM_STALE_MS / 1000}s\n`);

  let compounds = 0;
  const fallbackBps = FALLBACK_BPS[chainId] ?? 1;
  let cadence: { anchor: { block: bigint; ts: bigint }; bps: number } | null = null;

  // epoch anchor: persist across restarts via DB meta (the old state file's job)
  let epochStartBlock = BigInt(db.getMeta(META_EPOCH_START) ?? 0);

  // per-pair scheduling (D18): pairId → the block it is next checked at.
  // Empty on boot → everything is due once (a full sweep), then the schedule
  // converges. Pairs that are not due cost ZERO RPC this pass.
  const due = new Map<number, bigint>();
  const retryBlocks =
    Number(process.env.KEEPER_RETRY_BLOCKS ?? 0) > 0
      ? BigInt(process.env.KEEPER_RETRY_BLOCKS ?? 0)
      : BigInt(Math.max(1, Math.floor(epochLength / 2)));

  for (;;) {
    const block = await provider.client.getBlockNumber();
    const blockTs = (await provider.client.getBlock()).timestamp;
    cadence = measureCadence(block, blockTs, cadence, fallbackBps);
    const { epoch, inDelay } = await readEpoch(provider);

    // track the epoch boundary: on a fresh epoch, (re)anchor the start block
    if (epochStartBlock === 0n || block - epochStartBlock >= BigInt(epochLength)) {
      epochStartBlock = block;
      db.setMeta(META_EPOCH_START, epochStartBlock.toString());
    }

    const boundaryBlock = epochStartBlock + BigInt(epochLength);
    const epochInfo = {
      epoch,
      inDelay,
      epochStartBlock,
      block,
      epochLength,
      delayLength: epochDelay,
    };
    const fees = await provider.client.estimateFeesPerGas();
    const gasCost = COMPOUND_GAS * fees.maxFeePerGas;
    const keeperBalance = await provider.client.getBalance({ address: keeperAddress });
    const pairs = readPairs();
    if (pairs.length === 0 && KEEPER_ID) {
      l(`(keeper "${KEEPER_ID}" has no assigned pairs — waiting for the manager)`);
    }

    for (const row of pairs) {
      // scheduled out? zero RPC until due (policy.ts nextDueBlock)
      if ((due.get(row.id) ?? 0n) > block) continue;

      const validatorId = BigInt(row.validatorId);
      const vault = row.vault as Address;
      const delegator = row.delegator as Address;
      const key = `${vault.toLowerCase().slice(0, 12)}…-${validatorId}`;

      const code = (await provider.client.getCode({ address: vault })) ?? "0x";
      const d = await readDelegator(provider, vault, validatorId);
      const intervalSeconds = await readVaultConfig(provider, vault, "restakeIntervalSeconds", [], 0n);
      const minIntervalBlocks =
        intervalSeconds > 0n
          ? BigInt(Math.max(2, Math.ceil(Number(intervalSeconds) * cadence.bps)))
          : 0n; // 0 = keeper default (one compound per epoch)

      // last successful compound block, from the claim log. The DB persists
      // across chain resets: a block beyond the current head is from a
      // PREVIOUS chain run — treat as 0 so the pair compounds on the fresh
      // chain immediately instead of being interval-gated.
      const stored = db.lastDoneBlock(row.id);
      const pair: PairState = {
        delegator: vault,
        validatorId,
        vaultDeployed: code !== "0x",
        autoCompoundEnabled: await readVaultConfig(provider, vault, "autoCompoundEnabled", [], false),
        validatorExcluded: await readVaultConfig(provider, vault, "validatorExcluded", [validatorId], false),
        activeStake: d?.stake ?? 0n,
        unclaimedRewards: d?.unclaimed ?? 0n,
        lastCompoundBlock: stored > block ? 0n : stored,
        minIntervalBlocks,
        inFlight: false,
      };

      const decision = decide(pair, epochInfo, {
        gasCost,
        dust: 1_000_000_000n, // 1 gwei
        keeperBalance,
        reserve: RESERVE,
      }, { ...DEFAULT_POLICY, marginBlocks: MARGIN_BLOCKS, minStake: MIN_STAKE });

      if (decision.action === "skip") {
        l(`skip ${key}: ${decision.reason}` +
          ` (epoch ${epoch}${inDelay ? " delay" : ""} · unclaimed ${formatEther(pair.unclaimedRewards)} MON)`);
        due.set(row.id, nextDueBlock(decision, epochInfo, retryBlocks));
        continue;
      }

      // another keeper may hold a fresh in-flight claim on this pair (race on
      // the interval-window boundary — see claimBucket)
      if (db.hasFreshInFlight(row.id, CLAIM_STALE_MS)) {
        l(`skip ${key}: claimed by another keeper`);
        due.set(row.id, boundaryBlock); // the other keeper settles it this window
        continue;
      }

      // ATOMIC claim: only the keeper whose INSERT wins proceeds — double
      // compound in one window is impossible, and pairs may be re-assigned
      // between keepers at any time (the claim lives in the DB, not in a
      // per-keeper state file).
      const bucket = claimBucket(epoch, block, minIntervalBlocks);
      const claim = db.claimCompound({
        pairId: row.id,
        delegator,
        vault,
        validatorId: row.validatorId,
        bucket,
        epoch,
        keeper: KEEPER_ID ?? "standalone",
        staleMs: CLAIM_STALE_MS,
      });
      if (claim.outcome !== "won") {
        l(`skip ${key}: ${claim.outcome === "in-flight" ? "in-flight (other keeper)" : `settled ${claim.status} this window`}`);
        due.set(row.id, boundaryBlock); // this window is taken — next window is the boundary
        continue;
      }

      l(`▶ compound ${key} (unclaimed ${formatEther(pair.unclaimedRewards)} MON, gasCost ~${formatEther(gasCost)} MON)`);
      const startedAt = Date.now();
      try {
        // no fixed gas: the pipeline estimates (tighter limit; Monad charges
        // the LIMIT). COMPOUND_GAS feeds the reserve gate + the log line.
        const receipt = await submitWithRetry(
          () =>
            handleTx(
              provider,
              {
                to: vault,
                data: encodeFunctionData({
                  abi: autoCompoundVaultAbi,
                  functionName: "compoundFor",
                  args: [validatorId],
                }),
              },
              { executor: signer },
              { abi: autoCompoundVaultAbi },
            ),
          {
            attempts: RETRY_MAX,
            backoffMs: RETRY_BACKOFF_MS,
            noRetry: isNoRetryError,
            waitForHash: (hash: Hex) =>
              provider.client.waitForTransactionReceipt({
                hash,
                confirmations: provider.config.confirmations,
              }),
            onRetry: (attempt, total, error) =>
              l(`  retry ${attempt}/${total}: ${(error as Error).message.split("\n")[0]}`),
          },
        );

        let eventSeen = false;
        for (const log of receipt.logs) {
          try {
            const ev = decodeEventLog({ abi: autoCompoundVaultAbi, ...log });
            if (ev.eventName === "AutoCompoundExecuted") eventSeen = true;
          } catch {
            /* not ours */
          }
        }
        if (!eventSeen) throw new Error("no AutoCompoundExecuted event in receipt");

        db.finishCompound(claim.id, {
          txHash: receipt.transactionHash,
          gasCostWei: receipt.gasUsed * fees.maxFeePerGas,
          durationMs: Date.now() - startedAt,
          block: BigInt(receipt.blockNumber),
        });
        compounds += 1;
        l(`✓ compounded ${key} block #${receipt.blockNumber} · gas ${receipt.gasUsed} · ${Date.now() - startedAt}ms`);
        l(`  FEE-CLAIM (V1, off-chain): validator ${validatorId} owes keeper for` +
          ` delegator ${delegator} (vault ${vault}) · epoch ${epoch} · ` +
          `gas ${receipt.gasUsed} × ${formatEther(fees.maxFeePerGas)} MON`);
      } catch (error) {
        const message = (error as Error).message.split("\n")[0];
        if (error instanceof SubmitExhaustedError) {
          l(`  compound failed after ${error.attempts} attempts (retryable — will retry next window): ${message}`);
        } else {
          l(`  compound failed (no retry — deterministic): ${message}`);
        }
        // keep the claim row: it guards this window. A deterministic revert
        // (e.g. undelegated mid-flight) stays failed until the next window.
        db.failCompound(claim.id, message);
      } finally {
        // scheduling after the attempt (success OR failure): sub-epoch
        // intervals re-check after their window; default pairs next epoch.
        due.set(
          row.id,
          minIntervalBlocks > 0n ? block + minIntervalBlocks : boundaryBlock,
        );
      }

      if (MAX_COMPOUNDS > 0 && compounds >= MAX_COMPOUNDS) {
        l(`\n═══ keeper done: ${compounds} compound(s) ═══\n`);
        process.exit(0);
      }
    }

    await wait(INTERVAL_MS);
  }
}

main().catch((error) => {
  console.error("\n❌ keeper failed:", error);
  process.exit(1);
});

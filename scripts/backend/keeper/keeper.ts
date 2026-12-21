// keeper/keeper.ts — the AutoCompoundVault keeper (docs/autocompound-spec.md §4).
// Permissionless: reads the enrollment set, applies the policy gates
// (keeper/policy.ts), submits compoundFor() for qualifying (vault, validator)
// pairs, records AutoCompoundExecuted events, and persists a resumable state.
//
//   bun run keeper
//
// V1 funding is off-chain (spec §5): after each success the keeper logs the
// fee-claim line a validator's billing statement would consume. No on-chain
// escrow yet (CompoundFunding = V2).
//
// Env:
//   KEEPER_ENROLLMENT       path to the enrollment JSON (default below)
//   KEEPER_NETWORK          MonadLocalnet | MonadTestnet | Monad (default MonadLocalnet)
//   KEEPER_STATE            path to the keeper state JSON (default below)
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
//
//   Restake interval: each pair's min-interval gate is driven by the user's
//   on-chain restakeIntervalSeconds (read from the vault) × the measured block
//   cadence. 0 = keeper default (one compound per epoch).
//
//   Enrollment JSON: { "pairs": [{ "delegator": "0x…owner", "vault": "0x…",
//   "validatorId": 1 }] } — the keeper calls compoundFor on the VAULT (the
//   vault is the staking delegator), reads config from the vault, and keeps
//   per-(vault, validator) state. `delegator` is the owner EOA, used for
//   display and the off-chain fee-claim log.
import fs from "node:fs";
import path from "node:path";
import {
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  parseEther,
  type Address,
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
import { autoCompoundVaultAbi } from "../../common";
import { createProvider } from "../../common";
import { loadAdminSigner } from "../signer.node";
import { getRpc } from "../utils";
import { decide, DEFAULT_POLICY, type PairState } from "./policy";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEFAULT_ENROLLMENT = path.join(ROOT, "scripts/backend/keeper-enrollment.json");
const DEFAULT_STATE = path.join(ROOT, "scripts/backend/keeper-state.json");

const ENROLLMENT_PATH = process.env.KEEPER_ENROLLMENT ?? DEFAULT_ENROLLMENT;
const STATE_PATH = process.env.KEEPER_STATE ?? DEFAULT_STATE;
const INTERVAL_MS = Number(process.env.KEEPER_INTERVAL_MS ?? 10_000);
const MAX_COMPOUNDS = Number(process.env.KEEPER_MAX_COMPOUNDS ?? 0);
const RESERVE = parseEther(process.env.KEEPER_RESERVE_MON ?? "1");
const MIN_STAKE = parseEther(process.env.KEEPER_MIN_STAKE_MON ?? "5");
const MARGIN_BLOCKS = Number(process.env.KEEPER_MARGIN_BLOCKS ?? DEFAULT_POLICY.marginBlocks);
const COMPOUND_GAS = BigInt(process.env.KEEPER_COMPOUND_GAS ?? 600_000);

// per-chain epoch geometry (localnet fast-epoch override: KNOWLEDGE.md §4;
// mainnet values: autocompound-spec.md §1.1)
const EPOCH_GEOMETRY: Record<number, { length: number; delay: number }> = {
  20143: { length: 100, delay: 50 }, // solonet
  10143: { length: 50_000, delay: 5_000 }, // testnet
  143: { length: 50_000, delay: 5_000 }, // mainnet
};
const EPOCH_LENGTH = Number(process.env.KEEPER_EPOCH_LENGTH ?? 0);
const EPOCH_DELAY = Number(process.env.KEEPER_EPOCH_DELAY ?? 0);

// fallback block cadence (blocks/second) while the live measurement warms up:
// solonet ~3 bps (KNOWLEDGE.md §4), testnet/mainnet ~1 bps nominal
const FALLBACK_BPS: Record<number, number> = { 20143: 3, 10143: 1, 143: 1 };

/** Measured block cadence: re-anchors every ≥30 blocks, clamped to sane bounds.
 * Keeps the last measured value between re-anchors (starts at the fallback). */
function measureCadence(
  block: bigint,
  blockTs: bigint,
  state: { anchor: { block: bigint; ts: bigint }; bps: number } | null,
  fallbackBps: number,
): { anchor: { block: bigint; ts: bigint }; bps: number } {
  if (state && block > state.anchor.block + 30n && blockTs > state.anchor.ts) {
    const bps = Number(block - state.anchor.block) / Number(blockTs - state.anchor.ts);
    return { bps: Math.min(10, Math.max(0.1, bps)), anchor: { block, ts: blockTs } };
  }
  return state ?? { anchor: { block, ts: blockTs }, bps: fallbackBps };
}

interface Enrollment {
  /** delegator = the user's EOA (owner; display + fee-claim only).
   * vault = the per-user vault (the keeper's call target and the staking
   * delegator). */
  pairs: { delegator: Address; vault: Address; validatorId: number }[];
}

interface State {
  epoch: bigint;
  epochStartBlock: bigint;
  lastCompoundBlock: Record<string, bigint>;
  history: {
    delegator: Address;
    validatorId: bigint;
    epoch: bigint;
    block: bigint;
    txHash: string;
    gasUsed: bigint;
  }[];
}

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

// ── state persistence ─────────────────────────────────────────────────────────

function loadState(): State {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return {
      epoch: BigInt(raw.epoch ?? 0),
      epochStartBlock: BigInt(raw.epochStartBlock ?? 0),
      lastCompoundBlock: raw.lastCompoundBlock ?? {},
      history: raw.history ?? [],
    };
  } catch {
    return { epoch: 0n, epochStartBlock: 0n, lastCompoundBlock: {}, history: [] };
  }
}

function saveState(state: State) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify(
      {
        epoch: state.epoch.toString(),
        epochStartBlock: state.epochStartBlock.toString(),
        lastCompoundBlock: Object.fromEntries(
          Object.entries(state.lastCompoundBlock).map(([k, v]) => [k, v.toString()]),
        ),
        history: state.history.map((h) => ({
          ...h,
          validatorId: h.validatorId.toString(),
          epoch: h.epoch.toString(),
          block: h.block.toString(),
          gasUsed: h.gasUsed.toString(),
        })),
      },
      null,
      2,
    ),
  );
}

const pairKey = (delegator: Address, validatorId: bigint) =>
  `${delegator.toLowerCase()}-${validatorId}`;

// ── main loop ─────────────────────────────────────────────────────────────────

async function main() {
  const keeper = await loadAdminSigner();
  const network = (process.env.KEEPER_NETWORK as Network) ?? Network.MonadLocalnet;
  const provider = createProvider(network, getRpc(network), keeper);
  const chainId = await provider.client.getChainId();

  const geometry = EPOCH_GEOMETRY[chainId];
  if (!geometry) throw new Error(`no epoch geometry for chain id ${chainId}`);
  const epochLength = EPOCH_LENGTH || geometry.length;
  const epochDelay = EPOCH_DELAY || geometry.delay;

  // reloaded every loop: the UI backend (server-elysia.ts /enrollment) edits this file live.
  // An empty set is fine — pairs arrive as users opt in through the UI.
  const readEnrollment = (): Enrollment => {
    const enrollment: Enrollment = JSON.parse(fs.readFileSync(ENROLLMENT_PATH, "utf8"));
    if (enrollment.pairs.length === 0) {
      l(`enrollment empty — waiting for pairs (the UI adds them via /enrollment)`);
    }
    return enrollment;
  };
  const state = loadState();

  l(`\n═══ AutoCompoundVault keeper ═══`);
  l(`chain id ${chainId} · epoch ${epochLength} blocks (delay ${epochDelay}) · margin ${MARGIN_BLOCKS} blocks`);
  l(`enrollment: live reload from ${ENROLLMENT_PATH}`);
  l(`keeper: ${keeper.address} · reserve ${formatEther(RESERVE)} MON · interval ${INTERVAL_MS / 1000}s\n`);

  let compounds = 0;
  const inFlight = new Set<string>();
  const fallbackBps = FALLBACK_BPS[chainId] ?? 1;
  let cadence: { anchor: { block: bigint; ts: bigint }; bps: number } | null = null;

  for (;;) {
    const block = await provider.client.getBlockNumber();
    const blockTs = (await provider.client.getBlock()).timestamp;
    cadence = measureCadence(block, blockTs, cadence, fallbackBps);
    const { epoch, inDelay } = await readEpoch(provider);

    // track the epoch boundary: on a fresh epoch, (re)anchor the start block
    if (epoch !== state.epoch || block - state.epochStartBlock >= BigInt(epochLength)) {
      state.epoch = epoch;
      state.epochStartBlock = block;
      saveState(state);
    }

    const epochInfo = {
      epoch,
      inDelay,
      epochStartBlock: state.epochStartBlock,
      block,
      epochLength,
      delayLength: epochDelay,
    };
    const fees = await provider.client.estimateFeesPerGas();
    const gasCost = COMPOUND_GAS * fees.maxFeePerGas;
    const keeperBalance = await provider.client.getBalance({ address: keeper.address });
    const enrollment = readEnrollment();

    for (const { delegator, vault, validatorId: rawId } of enrollment.pairs) {
      const validatorId = BigInt(rawId);
      const key = pairKey(vault, validatorId);
      if (inFlight.has(key)) continue; // gate 4

      const code = (await provider.client.getCode({ address: vault })) ?? "0x";
      const d = await readDelegator(provider, vault, validatorId);
      const intervalSeconds = await readVaultConfig(provider, vault, "restakeIntervalSeconds", [], 0n);
      const minIntervalBlocks =
        intervalSeconds > 0n
          ? BigInt(Math.max(2, Math.ceil(Number(intervalSeconds) * cadence.bps)))
          : 0n; // 0 = keeper default (one compound per epoch)
      // The state file persists across chain resets: a lastCompoundBlock
      // beyond the current head is from a PREVIOUS chain run. Treating it
      // as 0 lets the pair compound on the fresh chain immediately instead
      // of being interval-gated until the chain outgrows the stale marker.
      const stored = BigInt(state.lastCompoundBlock[key] ?? 0);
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
        l(`skip ${key.slice(0, 12)}…: ${decision.reason}` +
          ` (epoch ${epoch}${inDelay ? " delay" : ""} · unclaimed ${formatEther(pair.unclaimedRewards)} MON)`);
        continue;
      }

      // gate passed → submit compoundFor on the vault
      inFlight.add(key);
      l(`▶ compound ${key.slice(0, 12)}… (unclaimed ${formatEther(pair.unclaimedRewards)} MON, gasCost ~${formatEther(gasCost)} MON)`);
      try {
        // no fixed gas: the pipeline estimates (tighter limit; Monad charges the LIMIT).
        // COMPOUND_GAS feeds the reserve gate + the gasCost log line above.
        const receipt = await handleTx(
          provider,
          {
            to: vault,
            data: encodeFunctionData({
              abi: autoCompoundVaultAbi,
              functionName: "compoundFor",
              args: [validatorId],
            }),
          },
          { executor: keeper },
          { abi: autoCompoundVaultAbi },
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

        state.lastCompoundBlock[key] = BigInt(receipt.blockNumber);
        state.history.push({
          delegator,
          validatorId,
          epoch,
          block: BigInt(receipt.blockNumber),
          txHash: receipt.transactionHash,
          gasUsed: receipt.gasUsed,
        });
        saveState(state);
        compounds += 1;
        l(`✓ compounded ${key.slice(0, 12)}… block #${receipt.blockNumber} · gas ${receipt.gasUsed}`);
        l(`  FEE-CLAIM (V1, off-chain): validator ${validatorId} owes keeper for` +
          ` delegator ${delegator} (vault ${vault}) · epoch ${epoch} · ` +
          `gas ${receipt.gasUsed} × ${formatEther(fees.maxFeePerGas)} MON`);
      } catch (error) {
        l(`  compound failed (skip this round): ${(error as Error).message.split("\n")[0]}`);
      } finally {
        inFlight.delete(key);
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

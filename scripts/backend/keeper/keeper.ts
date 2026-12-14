// keeper/keeper.ts — the AutoCompound keeper (docs/autocompound-spec.md §4).
// Permissionless: reads the enrollment set, applies the policy gates
// (keeper/policy.ts), submits compoundFor() for qualifying (delegator, validator)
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
//   KEEPER_STATE            path to the keeper state JSON (default below)
//   KEEPER_INTERVAL_MS      poll interval (default 10_000)
//   KEEPER_MAX_COMPOUNDS    exit after N successful compounds (default 0 = unlimited)
//   KEEPER_RESERVE_MON      never spend the keeper below this balance (default 1)
//   KEEPER_MARGIN_BLOCKS    don't submit closer than this to the boundary (default 5)
//   KEEPER_COMPOUND_GAS     gas limit for compoundFor (default 600_000; measured
//                           558,974 on solonet: precompile compound 289,325 fixed
//                           + wrapper overhead)
//   KEEPER_EPOCH_LENGTH     override the per-chain epoch length (defaults below)
//   KEEPER_EPOCH_DELAY      override the per-chain delay-window length
//
//   Enrollment JSON: { "pairs": [{ "delegator": "0x…", "validatorId": 1 }] }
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
import { autoCompoundAbi } from "../../common";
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

interface Enrollment {
  pairs: { delegator: Address; validatorId: number }[];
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

/** Reads through the delegated code (plain CALL, like the precompile requires). */
async function readThroughDelegation(
  provider: Provider,
  delegator: Address,
  functionName: "autoCompoundEnabled" | "validatorExcluded",
  args: unknown[],
): Promise<boolean> {
  try {
    const { data } = await provider.client.call({
      to: delegator,
      data: encodeFunctionData({ abi: autoCompoundAbi, functionName, args } as never),
    });
    if (!data) return false;
    // single-output decodeFunctionResult returns the BARE value, not an array
    const value = decodeFunctionResult({
      abi: autoCompoundAbi,
      functionName,
      data,
    } as never) as boolean;
    return value;
  } catch {
    return false; // no code / wrong implementation → not enrolled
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
  const provider = createProvider(Network.MonadLocalnet, getRpc(Network.MonadLocalnet), keeper);
  const chainId = await provider.client.getChainId();

  const geometry = EPOCH_GEOMETRY[chainId];
  if (!geometry) throw new Error(`no epoch geometry for chain id ${chainId}`);
  const epochLength = EPOCH_LENGTH || geometry.length;
  const epochDelay = EPOCH_DELAY || geometry.delay;

  const enrollment: Enrollment = JSON.parse(fs.readFileSync(ENROLLMENT_PATH, "utf8"));
  if (enrollment.pairs.length === 0) throw new Error(`no pairs in ${ENROLLMENT_PATH}`);
  const state = loadState();

  l(`\n═══ AutoCompound keeper ═══`);
  l(`chain id ${chainId} · epoch ${epochLength} blocks (delay ${epochDelay}) · margin ${MARGIN_BLOCKS} blocks`);
  l(`enrollment: ${enrollment.pairs.length} pair(s) from ${ENROLLMENT_PATH}`);
  l(`keeper: ${keeper.address} · reserve ${formatEther(RESERVE)} MON · interval ${INTERVAL_MS / 1000}s\n`);

  let compounds = 0;
  const inFlight = new Set<string>();

  for (;;) {
    const block = await provider.client.getBlockNumber();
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

    for (const { delegator, validatorId: rawId } of enrollment.pairs) {
      const validatorId = BigInt(rawId);
      const key = pairKey(delegator, validatorId);
      if (inFlight.has(key)) continue; // gate 4

      const code = (await provider.client.getCode({ address: delegator })) ?? "0x";
      const d = await readDelegator(provider, delegator, validatorId);
      const pair: PairState = {
        delegator,
        validatorId,
        delegated: code !== "0x",
        autoCompoundEnabled: await readThroughDelegation(provider, delegator, "autoCompoundEnabled", []),
        validatorExcluded: await readThroughDelegation(provider, delegator, "validatorExcluded", [validatorId]),
        activeStake: d?.stake ?? 0n,
        unclaimedRewards: d?.unclaimed ?? 0n,
        lastCompoundBlock: BigInt(state.lastCompoundBlock[key] ?? 0),
        inFlight: false,
      };

      const decision = decide(pair, epochInfo, {
        gasCost,
        dust: 1_000_000_000n, // 1 gwei
        keeperBalance,
        reserve: RESERVE,
      }, { ...DEFAULT_POLICY, marginBlocks: MARGIN_BLOCKS });

      if (decision.action === "skip") {
        l(`skip ${key.slice(0, 12)}…: ${decision.reason}` +
          ` (epoch ${epoch}${inDelay ? " delay" : ""} · unclaimed ${formatEther(pair.unclaimedRewards)} MON)`);
        continue;
      }

      // gate passed → submit compoundFor
      inFlight.add(key);
      l(`▶ compound ${key.slice(0, 12)}… (unclaimed ${formatEther(pair.unclaimedRewards)} MON, gasCost ~${formatEther(gasCost)} MON)`);
      try {
        // no fixed gas: the pipeline estimates (tighter limit; Monad charges the LIMIT).
        // COMPOUND_GAS is only the economics-gate bound above.
        const receipt = await handleTx(
          provider,
          {
            to: delegator,
            data: encodeFunctionData({
              abi: autoCompoundAbi,
              functionName: "compoundFor",
              args: [validatorId],
            }),
          },
          { executor: keeper },
          { abi: autoCompoundAbi },
        );

        let eventSeen = false;
        for (const log of receipt.logs) {
          try {
            const ev = decodeEventLog({ abi: autoCompoundAbi, ...log });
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
          ` delegator ${delegator} · epoch ${epoch} · gas ${receipt.gasUsed} × ${formatEther(fees.maxFeePerGas)} MON`);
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

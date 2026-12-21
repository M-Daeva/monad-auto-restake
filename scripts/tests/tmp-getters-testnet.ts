// tmp-getters-testnet.ts — READ-ONLY probe of the testnet staking precompile
// (staging checklist: getter names/layouts re-verified on the testnet build).
// No signer, no txs. Run: bun scripts/tests/tmp-getters-testnet.ts
import { createPublicClient, encodeFunctionData, http, type Address } from "viem";
import { monadStakingAbi, STAKING_PRECOMPILE } from "../common";

const RPC = "https://testnet-rpc.monad.xyz";
const VAULT = "0x3D51692e8477A419236bcabFd31562ED4b664585" as Address;
const VALIDATOR_ID = 282n;
const EXPECTED_AUTH = "0xAcA6453FD9B6f092A9465774B0bF7253395eFD42";

const client = createPublicClient({ transport: http(RPC) });

async function call(fn: string, args: unknown[]) {
  const { data } = (await client.call({
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({
      abi: monadStakingAbi,
      functionName: fn as never,
      args: args as never,
    }),
  })) as { data: `0x${string}` };
  return data;
}

function decode(fn: string, data: `0x${string}`, abi = monadStakingAbi) {
  const item = (abi as unknown as { name: string }[]).find((a) => a.name === fn);
  return { fn, data, decoded: null as unknown, abiItem: item };
}

const l = (s: string) => console.log(s);

l("═══ testnet precompile getter probe ═══\n");

// 1. getEpoch — compare with the server's /info (epoch 1802, inDelay false)
try {
  const data = await call("getEpoch", []);
  const [epoch, inEpochDelayPeriod] = (await import("viem")).decodeFunctionResult({
    abi: monadStakingAbi,
    functionName: "getEpoch",
    data,
  }) as [bigint, boolean];
  l(`getEpoch():           epoch=${epoch} inEpochDelayPeriod=${inEpochDelayPeriod}`);
} catch (e) {
  l(`getEpoch():           FAILED — ${(e as Error).message.slice(0, 200)}`);
}

// 2. getValidator(282) — auth address must match 0xAcA6…
try {
  const data = await call("getValidator", [VALIDATOR_ID]);
  const v = (await import("viem")).decodeFunctionResult({
    abi: monadStakingAbi,
    functionName: "getValidator",
    data,
  }) as [Address, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, `0x${string}`, `0x${string}`];
  l(`getValidator(282):    authAddress=${v[0]} stake=${v[2]} commission=${v[4]}`);
  l(`  auth match 0xAcA6…:  ${v[0].toLowerCase() === EXPECTED_AUTH.toLowerCase()}`);
} catch (e) {
  l(`getValidator(282):    FAILED — ${(e as Error).message.slice(0, 200)}`);
}

// 3. getDelegator(282, vault) — the user's vault stake on validator 282
try {
  const data = await call("getDelegator", [VALIDATOR_ID, VAULT]);
  const d = (await import("viem")).decodeFunctionResult({
    abi: monadStakingAbi,
    functionName: "getDelegator",
    data,
  }) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  l(`getDelegator(282,vault): stake=${d[0]} unclaimedRewards=${d[2]} deltaStake=${d[3]} nextDeltaStake=${d[4]} deltaEpoch=${d[5]} nextDeltaEpoch=${d[6]}`);
} catch (e) {
  l(`getDelegator(282,vault): FAILED — ${(e as Error).message.slice(0, 200)}`);
}

// 4. getter rename check: getDelegations (old) vs getValidatorsForDelegator (new)
for (const name of ["getDelegations", "getValidatorsForDelegator"]) {
  try {
    const abiEntry = { type: "function", name, stateMutability: "nonpayable",
      inputs: [{ name: "delegator", type: "address" }, { name: "startValId", type: "uint64" }],
      outputs: [{ name: "done", type: "bool" }, { name: "nextValId", type: "uint64" }, { name: "valIds", type: "uint64[]" }] };
    const { data } = (await client.call({
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({ abi: [abiEntry], functionName: name, args: [VAULT, 0n] }),
    })) as { data: `0x${string}` };
    const r = (await import("viem")).decodeFunctionResult({ abi: [abiEntry], functionName: name, data }) as [boolean, bigint, bigint[]];
    l(`${name}(vault):  WORKS — done=${r[0]} nextValId=${r[1]} valIds=[${r[2].join(",")}]`);
  } catch (e) {
    l(`${name}(vault):  REVERTS — ${(e as Error).message.slice(0, 160)}`);
  }
}

// 5. vault deployed on testnet?
const code = await client.getCode({ address: VAULT });
l(`vault 0x3D51… code:   ${code && code !== "0x" ? "DEPLOYED (" + code.length + " bytes)" : "NOT DEPLOYED"}`);

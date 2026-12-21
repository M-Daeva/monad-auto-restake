// scripts/backend/find-validator.ts — look up a validator's numeric ID by its
// EVM (auth) address on the staking precompile.
//
//   bun run find-validator 0xAcA6453FD9B6f092A9465774B0bF7253395eFD42
//   FIND_NETWORK=MonadLocalnet bun run find-validator 0x…
//
// Search by the staking AUTH address — it can differ from the MonadVision
// listing key. Testnet staging validator cortex-validator-testnet (ID 282):
// MonadVision key 0xB906…, auth address 0xAcA6… (found via the latter,
// 2026-12-21). Searching the listing key prints "not registered".
//
// Read-only (no signer needed). Two passes:
//   1. the EXECUTION validator set (getExecutionValidatorSet + getValidator)
//   2. if not there, a REGISTERED scan: IDs are assigned sequentially at
//      registration and the precompile has no address→id lookup, so the script
//      probes getValidator(1 … maxKnownId + FIND_SCAN_MARGIN). A validator that
//      is registered but not in the active set (stake-gated) is found here.
//
// The uint64 validator ID is what delegate/compound/enrollment/demo scripts
// all use. (If nothing is found, the operator's registration output or the
// MonadVision validator page is the fallback source.)
//
// NB: getter names verified on solonet v0.17.0 (2026-12-16); a newer upstream
// snapshot renames getDelegations → getValidatorsForDelegator, and the testnet
// build's getter names must be re-verified during staging (KNOWLEDGE.md §5).
// If the target chain renamed getExecutionValidatorSet too, this script fails
// loudly — the UI's Validators tab uses the same getter, so update both.
import {
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  type Address,
  type PublicClient,
} from "viem";
import { monadStakingAbi, NETWORK_CONFIG, Network, STAKING_PRECOMPILE } from "../common";
import { getRpc } from "./utils";

/** Defaults to testnet: the use case is "what's my validator's ID on Monad
 * testnet" (localnet always has validator id 1 — KNOWLEDGE.md §4). */
const NETWORK = (process.env.FIND_NETWORK as Network) ?? Network.MonadTestnet;
/** Registered-scan upper bound = max ID seen in the active set + this margin.
 * Raise it if the target validator registered late and the ID space grew. */
const SCAN_MARGIN = Number(process.env.FIND_SCAN_MARGIN ?? 300);
const CHUNK = 20;

type ChainClient = PublicClient;

async function authMatches(client: ChainClient, id: bigint, authAddress: Address): Promise<boolean> {
  try {
    const { data } = await client.call({
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({
        abi: monadStakingAbi,
        functionName: "getValidator",
        args: [id],
      }),
    });
    if (!data) return false;
    // first return field of getValidator is authAddress (12 fields total);
    // unregistered IDs revert, caught below
    const [auth] = decodeFunctionResult({
      abi: monadStakingAbi,
      functionName: "getValidator",
      data,
    }) as unknown as [string];
    return auth.toLowerCase() === authAddress.toLowerCase();
  } catch {
    return false; // unregistered id — the call reverts
  }
}

async function scanIds(
  client: ChainClient,
  ids: readonly bigint[],
  authAddress: Address,
): Promise<bigint | null> {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const hits = await Promise.all(
      chunk.map(async (id) => ((await authMatches(client, id, authAddress)) ? id : null)),
    );
    const hit = hits.find((h): h is bigint => h !== null);
    if (hit) return hit;
  }
  return null;
}

async function main() {
  const arg = process.argv[2]?.trim() ?? "";
  if (!isAddress(arg)) {
    console.error(
      "usage: bun run find-validator 0x…authAddress   " +
        "(FIND_NETWORK=MonadTestnet|MonadLocalnet|Monad, default MonadTestnet)",
    );
    process.exit(1);
  }
  const auth = getAddress(arg);
  const client = createPublicClient({
    chain: NETWORK_CONFIG[NETWORK].chain,
    transport: http(getRpc(NETWORK), { retryCount: 3, timeout: 20_000 }),
  });
  console.log(`\n═══ find-validator (${NETWORK} · ${getRpc(NETWORK)}) ═══\n`);
  console.log(`looking for auth address ${auth} …\n`);

  // ── pass 1: execution (active) validator set ─────────────────────────────
  const activeIds: bigint[] = [];
  let startIndex = 0;
  let pages = 0;
  for (;;) {
    pages += 1;
    const { data } = await client.call({
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({
        abi: monadStakingAbi,
        functionName: "getExecutionValidatorSet",
        args: [startIndex],
      }),
    });
    if (!data) throw new Error("getExecutionValidatorSet: empty result");
    const [done, nextIndex, valIds] = decodeFunctionResult({
      abi: monadStakingAbi,
      functionName: "getExecutionValidatorSet",
      data,
    }) as [boolean, number, readonly bigint[]];
    activeIds.push(...valIds);
    if (done) break;
    startIndex = Number(nextIndex);
    if (pages > 100) throw new Error("validator set pagination exceeded 100 pages");
  }
  console.log(`  execution set: ${activeIds.length} validator(s)`);

  const activeHit = await scanIds(client, activeIds, auth);
  if (activeHit !== null) {
    console.log(`\n✓ validator ID: ${activeHit} (in the ACTIVE validator set)\n`);
    console.log(`  use it for: vault.delegate(${activeHit}) · keeper enrollment validatorId ·\n`);
    console.log(`              VALIDATOR_ID in vault-demo.ts / staking-demo.ts\n`);
    return;
  }

  // ── pass 2: registered scan (IDs are sequential from registration) ───────
  const maxKnown = activeIds.reduce((m, id) => (id > m ? id : m), 0n);
  const upper = maxKnown + BigInt(SCAN_MARGIN);
  const registeredIds: bigint[] = [];
  for (let id = 1n; id <= upper; id++) {
    if (!activeIds.includes(id)) registeredIds.push(id);
  }
  console.log(`  not in the active set — scanning registered IDs 1…${upper} …`);
  const registeredHit = await scanIds(client, registeredIds, auth);
  if (registeredHit !== null) {
    console.log(
      `\n✓ validator ID: ${registeredHit} — registered but NOT in the execution set\n` +
        `  (stake-gated; delegations and compounding still target this ID, but the\n` +
        `  validator currently earns no consensus rewards.)\n`,
    );
    console.log(`  use it for: vault.delegate(${registeredHit}) · keeper enrollment validatorId ·\n`);
    console.log(`              VALIDATOR_ID in vault-demo.ts / staking-demo.ts\n`);
    return;
  }

  console.log(
    `\n✗ not found among ${upper} probed IDs — the address is not registered in the staking\n` +
      `  precompile on this network (or registered with an ID above ${upper}: raise FIND_SCAN_MARGIN).\n` +
      `  Fallbacks: the operator's registration output, MonadVision's validator page, or the\n` +
      `  registration tx in the explorer.\n`,
  );
  process.exit(1);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("\n❌ find-validator failed:", error);
    process.exit(1);
  });
}

// canonical-address.ts — derive AutoCompound's fixed CREATE2 address
// (docs/autocompound-spec.md §3.1: "Deployed once at a fixed address").
//
//   bun run canonical-address
//
// Deterministic CREATE2 with Arachnid's deployment proxy (0x4e59…B4956C, the
// CREATE2_FACTORY constant — present on Ethereum, the L2s and Monad testnet;
// check with `cast code` on a new chain before relying on it).
//
// The address depends ONLY on: factory address + salt + init code hash.
// Bytecode reproducibility is guaranteed by foundry.toml (solc 0.8.30 pinned,
// optimizer_runs 10_000, bytecode_hash = "none", cbor_metadata = false), so
// the artifact in out/ fully defines the canonical address on every chain.
//
// Salt scheme:
//   keccak256("monad-auto-restake/AutoCompound/v2")
// A self-describing, chain-independent salt: same AutoCompound address on
// localnet, testnet and mainnet. /v1 was the pre-restake-interval contract
// (slot 2); /v2 adds restakeIntervalSeconds + configure() — bumped before
// any testnet/mainnet deployment, only localnet carried /v1.
//
// Deploy with the same salt:
//   forge create --rpc-url monad_testnet --create2 --salt <SALT_HEX> AutoCompound
//
// The script also checks (if a reachable RPC is configured) whether the
// canonical address already carries code, and whether that code matches the
// artifact — the check a testnet staging run should pass before users delegate.
//
// Deploy mode (a plain tx to Arachnid's factory carrying salt ‖ init code —
// the factory computes the address, so a successful deploy is also the
// independent verification of the derivation):
//   DEPLOY_CANONICAL=1 DEPLOY_NETWORK=MonadLocalnet bun run canonical-address
// Deploys from the ADMIN signer on the chosen network (default MonadLocalnet).
import { keccak256, getAddress, type Address, type Hex } from "viem";
import { readFileSync } from "node:fs";
import { createProvider, CREATE2_FACTORY, handleTx, Network } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

/** Canonical salt — see the header comment. */
export const CANONICAL_SALT = keccak256(Buffer.from("monad-auto-restake/AutoCompound/v2"));
export const ARTIFACT_PATH = new URL("../../out/AutoCompound.sol/AutoCompound.json", import.meta.url)
  .pathname;

function derive(factory: `0x${string}`, salt: `0x${string}`, initCodeHash: `0x${string}`) {
  const address = keccak256(`0xff${factory.slice(2)}${salt.slice(2)}${initCodeHash.slice(2)}`);
  return getAddress(`0x${address.slice(-40)}`);
}

/** The fixed AutoCompound address on every chain (factory + salt + artifact). */
export function deriveCanonicalAddress(): Address {
  const artifact = JSON.parse(readFileSync(ARTIFACT_PATH, "utf8")) as {
    bytecode: { object: `0x${string}` };
  };
  return derive(CREATE2_FACTORY, CANONICAL_SALT, keccak256(artifact.bytecode.object));
}

async function deployCanonical(
  network: Network,
  salt: `0x${string}`,
  initCode: `0x${string}`,
  expectedAddress: `0x${string}`,
) {
  const provider = createProvider(network, getRpc(network), await loadAdminSigner());
  const artifact = JSON.parse(readFileSync(ARTIFACT_PATH, "utf8")) as {
    deployedBytecode: { object: `0x${string}` };
  };
  const existing = (await provider.client.getCode({ address: expectedAddress })) ?? "0x";
  if (existing === artifact.deployedBytecode.object) {
    console.log(`✓ already live at the canonical address: ${expectedAddress} (code matches the artifact)\n`);
    return;
  }
  console.log(`\ndeploying on ${network} via the factory (salt ‖ init code) …`);
  // NOTE: if the slot already carries DIFFERENT code, create2 fails and the
  // factory reverts — this branch only runs on empty slots.
  const receipt = await handleTx(
    provider,
    { to: CREATE2_FACTORY, data: `${salt}${initCode.slice(2)}` as Hex },
    { executor: await loadAdminSigner() },
  );
  console.log(`tx ${receipt.transactionHash} · gas ${receipt.gasUsed} limit`);
  // The creation happens inside the factory call, so receipt.contractAddress is
  // null — verify by reading the code at the derived address instead. The
  // factory computed the address on-chain, so a code match also independently
  // verifies the off-chain derivation.
  const code = (await provider.client.getCode({ address: expectedAddress })) ?? "0x";
  if (code !== artifact.deployedBytecode.object) {
    throw new Error(
      `expected runtime code at ${expectedAddress} but got ${code === "0x" ? "EMPTY" : "different code"} — derivation mismatch`,
    );
  }
  console.log(`✓ AutoCompound live at the canonical address: ${expectedAddress} (code matches the artifact)\n`);
}

async function main() {
  const artifact = JSON.parse(readFileSync(ARTIFACT_PATH, "utf8")) as {
    bytecode: { object: `0x${string}` };
    deployedBytecode: { object: `0x${string}` };
  };
  const initCode = artifact.bytecode.object;
  const initCodeHash = keccak256(initCode);

  const address = derive(CREATE2_FACTORY, CANONICAL_SALT, initCodeHash);

  console.log("\n═══ AutoCompound canonical CREATE2 address ═══\n");
  console.log(`factory:      ${CREATE2_FACTORY}`);
  console.log(`salt:         ${CANONICAL_SALT}`);
  console.log(`init code:    ${(initCode.length - 2) / 2} bytes (out/AutoCompound.sol/AutoCompound.json)`);
  console.log(`initCodeHash: ${initCodeHash}`);
  console.log(`\n  address:     ${address}\n`);
  console.log(`deploy (same salt, any chain with the factory):`);
  console.log(`  forge create --rpc-url <network> --create2 --salt ${CANONICAL_SALT} AutoCompound`);
  console.log(`  (or --rpc-url monad_testnet / monad for staging)\n`);

  if (process.env.DEPLOY_CANONICAL === "1") {
    const deployNetwork = (process.env.DEPLOY_NETWORK as Network) ?? Network.MonadLocalnet;
    await deployCanonical(deployNetwork, CANONICAL_SALT, initCode, address);
  }

  // on-chain check against every configured network with a reachable RPC
  const networks: Network[] = [Network.MonadLocalnet, Network.MonadTestnet, Network.Monad];
  for (const network of networks) {
    try {
      const rpc = getRpc(network);
      const provider = createProvider(network, rpc, await loadAdminSigner());
      const code = (await provider.client.getCode({ address })) ?? "0x";
      if (code === "0x") {
        console.log(`${network.padEnd(14)} ${rpc} → empty (not deployed)`);
      } else {
        const expected = artifact.deployedBytecode.object;
        console.log(
          `${network.padEnd(14)} ${rpc} → CODE PRESENT (${(code.length - 2) / 2} bytes runtime, ` +
            (code === expected ? "matches the artifact ✓" : "DIFFERS from the artifact ✗") + ")",
        );
      }
    } catch (e) {
      console.log(`${network.padEnd(14)} unreachable (${(e as Error).message.split("\n")[0]})`);
    }
  }
  console.log("");
}

main().catch((error) => {
  console.error("\n❌ canonical-address failed:", error);
  process.exit(1);
});

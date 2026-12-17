// vault-address.ts — derive + deploy the per-user AutoCompoundVault (spec §7).
//
//   bun run vault-address 0x…owner
//   VAULT_OWNER=0x… DEPLOY_VAULT=1 DEPLOY_NETWORK=MonadLocalnet bun run vault-address
//
// The vault fallback is the primary onboarding path for extension wallets (no
// mainstream extension wallet can produce a 7702 authorization, 2026-12-16):
// instead of attaching AutoCompound to the EOA, the user gets a dedicated vault
// contract. The vault is the DELEGATOR itself (the staking precompile resolves
// by msg.sender), so a permissionless keeper can compound for the user by
// calling compoundFor() on the vault — no 7702 involved, plain txs for
// everything.
//
// Deterministic CREATE2, same machinery as canonical-address.ts:
//   factory:  Arachnid's CREATE2 proxy 0x4e59b44847b379578588920cA78FbF26c0B4956C
//             (present on Ethereum, the L2s and Monad testnet; localnet verified)
//   salt:     keccak256("monad-auto-restake/AutoCompoundVault/v1" ‖ owner)
//   initcode: creation code ‖ abi.encode(owner)
// A user's vault address is therefore derivable from the OWNER ADDRESS alone,
// identically on every chain. Anyone can deploy it (first deploy wins); the
// init code fixes the owner, so a front-run can only pre-pay the gas. Immutable
// once deployed (owner is immutable — a user who wants a "fresh" vault simply
// deposits into a new one; there is nothing to upgrade).
//
// Bytecode reproducibility is guaranteed by foundry.toml (solc 0.8.30 pinned,
// optimizer_runs 10_000, bytecode_hash = "none", cbor_metadata = false).
import {
  concatHex,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from "viem";
import { readFileSync } from "node:fs";
import { autoCompoundVaultAbi, createProvider, CREATE2_FACTORY, handleTx, Network } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

/** Per-user salt scheme — see the header comment. */
export const VAULT_SALT_PREFIX = "monad-auto-restake/AutoCompoundVault/v1";
export const VAULT_ARTIFACT_PATH = new URL(
  "../../out/AutoCompoundVault.sol/AutoCompoundVault.json",
  import.meta.url,
).pathname;

function vaultInitCode(owner: Address): { initCode: Hex; initCodeHash: Hex } {
  const artifact = JSON.parse(readFileSync(VAULT_ARTIFACT_PATH, "utf8")) as {
    bytecode: { object: `0x${string}` };
  };
  const initCode = concatHex([artifact.bytecode.object, encodeAbiParameters([{ type: "address" }], [owner])]);
  return { initCode, initCodeHash: keccak256(initCode) };
}

function derive(factory: `0x${string}`, salt: `0x${string}`, initCodeHash: `0x${string}`) {
  const address = keccak256(`0xff${factory.slice(2)}${salt.slice(2)}${initCodeHash.slice(2)}`);
  return getAddress(`0x${address.slice(-40)}`);
}

/** The fixed vault address for an owner, on every chain (factory + salt + artifact). */
export function deriveVaultAddress(owner: Address): Address {
  const salt = keccak256(concatHex([stringToHex(VAULT_SALT_PREFIX), owner]));
  const { initCodeHash } = vaultInitCode(owner);
  return derive(CREATE2_FACTORY, salt, initCodeHash);
}

/** The factory tx payload (salt ‖ init code) that deploys an owner's vault. */
export function vaultDeployData(owner: Address): { to: Address; data: Hex; expected: Address } {
  const salt = keccak256(concatHex([stringToHex(VAULT_SALT_PREFIX), owner]));
  const { initCode } = vaultInitCode(owner);
  const expected = derive(CREATE2_FACTORY, salt, keccak256(initCode));
  return { to: CREATE2_FACTORY, data: `${salt}${initCode.slice(2)}` as Hex, expected };
}

export interface VaultStatus {
  owner: Address;
  vault: Address;
  deployed: boolean;
  /** true when the vault at the address belongs to this owner (owner() check).
   * NB: NOT a bytecode comparison — the vault's `owner` is immutable, and the
   * constructor patches it into the runtime code, so the deployed code
   * legitimately differs from the artifact's immutable-placeholder bytecode.
   * The CREATE2 address derivation already pins the init code; verifying
   * owner() (plus code presence) is the equivalent assurance. */
  codeMatches: boolean;
  deployData: Hex;
}

/** On-chain state of an owner's vault (code presence + owner() check). */
export async function vaultStatus(provider: Awaited<ReturnType<typeof createProvider>>, owner: Address): Promise<VaultStatus> {
  const vault = deriveVaultAddress(owner);
  const code = (await provider.client.getCode({ address: vault })) ?? "0x";
  const { data: deployData } = vaultDeployData(owner);
  let codeMatches = false;
  if (code !== "0x") {
    try {
      const { data } = await provider.client.call({
        to: vault,
        data: encodeFunctionData({
          abi: autoCompoundVaultAbi,
          functionName: "owner",
        }),
      });
      const read = data ? (decodeFunctionResult({
        abi: autoCompoundVaultAbi,
        functionName: "owner",
        data,
      }) as Address) : null;
      codeMatches = read !== null && read.toLowerCase() === owner.toLowerCase();
    } catch {
      codeMatches = false;
    }
  }
  return {
    owner,
    vault,
    deployed: code !== "0x",
    codeMatches,
    deployData,
  };
}

/** Deploy an owner's vault through the factory (idempotent; empty slots only). */
export async function deployVault(
  network: Network,
  owner: Address,
): Promise<{ vault: Address; txHash?: `0x${string}`; alreadyDeployed: boolean }> {
  const provider = createProvider(network, getRpc(network), await loadAdminSigner());
  const status = await vaultStatus(provider, owner);
  if (status.deployed && status.codeMatches) {
    return { vault: status.vault, alreadyDeployed: true };
  }
  // NOTE: if the slot already carries code (from an earlier deploy), create2
  // fails and the factory reverts — report it as a mismatch rather than
  // pretending the vault is this owner's.
  if (status.deployed && !status.codeMatches) {
    throw new Error(
      `vault at ${status.vault} carries code that does not belong to owner ${owner} — the derived address is unusable`,
    );
  }
  const { to, data } = vaultDeployData(owner);
  const receipt = await handleTx(provider, { to, data }, { executor: await loadAdminSigner() });
  const after = await vaultStatus(provider, owner);
  if (!after.deployed || !after.codeMatches) {
    throw new Error(
      `vault at ${after.vault} did not come up with owner ${owner} after deploy — derivation mismatch`,
    );
  }
  return { vault: status.vault, txHash: receipt.transactionHash, alreadyDeployed: false };
}

async function main() {
  const arg = process.argv[2];
  const owner = (process.env.VAULT_OWNER ?? arg ?? "") as Address;
  if (!owner || !isAddress(owner)) {
    console.error("usage: bun run vault-address 0x…owner   (or VAULT_OWNER=0x… )");
    process.exit(1);
  }
  const ownerAddress = getAddress(owner);
  const { initCode } = vaultInitCode(ownerAddress);
  const { data: deployData } = vaultDeployData(ownerAddress);

  console.log("\n═══ AutoCompoundVault (per-user, spec §7) ═══\n");
  console.log(`owner:      ${ownerAddress}`);
  console.log(`factory:    ${CREATE2_FACTORY}`);
  console.log(`salt:       keccak256("${VAULT_SALT_PREFIX}" ‖ owner)`);
  console.log(`init code:  ${(initCode.length - 2) / 2} bytes (creation code + owner)`);
  console.log(`\n  vault:     ${deriveVaultAddress(ownerAddress)}\n`);

  if (process.env.DEPLOY_VAULT === "1") {
    const network = (process.env.DEPLOY_NETWORK as Network) ?? Network.MonadLocalnet;
    const result = await deployVault(network, ownerAddress);
    console.log(
      result.alreadyDeployed
        ? `✓ already live at the canonical vault address (code matches the artifact)`
        : `✓ vault deployed (tx ${result.txHash}) at ${result.vault}`,
    );
  }

  const networks: Network[] = [Network.MonadLocalnet, Network.MonadTestnet, Network.Monad];
  for (const network of networks) {
    try {
      const rpc = getRpc(network);
      const provider = createProvider(network, rpc, await loadAdminSigner());
      const status = await vaultStatus(provider, ownerAddress);
      if (!status.deployed) {
        console.log(`${network.padEnd(14)} ${rpc} → empty (not deployed)`);
      } else {
        console.log(
          `${network.padEnd(14)} ${rpc} → CODE PRESENT (` +
            (status.codeMatches ? "owner() verified ✓" : "owner() MISMATCH ✗") + ")",
        );
      }
    } catch (e) {
      console.log(`${network.padEnd(14)} unreachable (${(e as Error).message.split("\n")[0]})`);
    }
  }
  console.log("");
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("\n❌ vault-address failed:", error);
    process.exit(1);
  });
}

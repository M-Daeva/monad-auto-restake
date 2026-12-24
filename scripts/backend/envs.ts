import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { Network } from "../common/config";

// ENV_FILE overrides the default .env location — the VPS runs with
// ENV_FILE=…/.env-remote (set in the pm2 env block). Local dev uses the
// default .env. NB: ENV_FILE itself must come from the process environment
// (pm2/shell) — dotenv only fills in what isn't already set.
const envPath = process.env.ENV_FILE
  ? path.resolve(process.env.ENV_FILE)
  : path.resolve(import.meta.dirname, "../../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath, quiet: true });
}

/** Network.BaseSepolia → BASE_SEPOLIA_RPC_URL */
export function rpcEnvName(network: Network): string {
  return `${network.replace(/([a-z\d])([A-Z])/g, "$1_$2").toUpperCase()}_RPC_URL`;
}

/** RPC url from env; undefined → the chain's public default RPC is used */
export function getRpcFromEnv(network: Network): string | undefined {
  return process.env[rpcEnvName(network)]?.trim() || undefined;
}

/**
 * RPC LIST from env: `<NETWORK>_RPC_URLS` (comma-separated) wins, then the
 * single `<NETWORK>_RPC_URL`. Empty → the caller falls back to the chain's
 * public default. The backend and keeper fail over across this list
 * (scripts/common/provider.ts — createProviderFromList).
 */
export function getRpcListFromEnv(network: Network): string[] {
  const raw =
    process.env[`${rpcEnvName(network)}S`] ?? process.env[rpcEnvName(network)] ?? "";
  return raw
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
}

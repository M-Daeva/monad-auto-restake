import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { Network } from "../common/config";

const envPath = path.resolve(import.meta.dirname, "../../.env");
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

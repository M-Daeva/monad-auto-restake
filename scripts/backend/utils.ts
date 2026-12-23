// backend/utils.ts — NODE ONLY. File system, env, secrets.
import { createDecipheriv, scrypt as scryptCb, pbkdf2 as pbkdf2Cb } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { bytesToHex, concatBytes, keccak256, type Hex } from "viem";
import { NETWORK_CONFIG, Network } from "../common/config";
import { getRpcFromEnv, getRpcListFromEnv } from "./envs";

const scrypt = promisify(scryptCb) as (
  password: string | Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number }
) => Promise<Buffer>;
const pbkdf2 = promisify(pbkdf2Cb);

// --- paths ---

export function rootPath(dir: string): string {
  return path.resolve(import.meta.dirname, "../../", dir);
}

/** RPC LIST for a network: env (`<NETWORK>_RPC_URLS` / `<NETWORK>_RPC_URL`) or
 * the chain's public default. Backend + keeper fail over across this list. */
export function getRpcList(network: Network): string[] {
  const urls = getRpcListFromEnv(network);
  if (urls.length > 0) return urls;
  const fallback = NETWORK_CONFIG[network].chain.rpcUrls.default.http[0];
  return fallback ? [fallback] : [];
}

/** First RPC of the list (single-URL callers — demos and standalone tools). */
export function getRpc(network: Network): string {
  const url = getRpcList(network)[0];
  if (!url) throw new Error(`No RPC url for ${network}`);
  return url;
}

// --- keystore (Web3 Secret Storage v3: `cast wallet new`, geth, MetaMask export) ---

interface KeystoreV3 {
  version: 3;
  address?: string;
  crypto: {
    cipher: "aes-128-ctr";
    ciphertext: string;
    cipherparams: { iv: string };
    kdf: "scrypt" | "pbkdf2";
    kdfparams: {
      dklen: number;
      salt: string;
      n?: number;
      r?: number;
      p?: number;
      c?: number;
      prf?: string;
    };
    mac: string;
  };
}

/** Decrypts a v3 keystore file. Wrong password → throws (MAC mismatch). */
export async function decryptKeystore(keystorePath: string, password: string): Promise<Hex> {
  const ks = JSON.parse(await readFile(keystorePath, "utf8")) as KeystoreV3;
  const c = ks.crypto ?? (ks as any).Crypto;
  if (ks.version !== 3 || c.cipher !== "aes-128-ctr") {
    throw new Error(`Unsupported keystore: version ${ks.version}, cipher ${c?.cipher}`);
  }

  const salt = Buffer.from(c.kdfparams.salt, "hex");
  const { dklen } = c.kdfparams;
  let derived: Buffer;

  if (c.kdf === "scrypt") {
    const { n = 0, r = 8, p = 1 } = c.kdfparams;
    derived = await scrypt(password.normalize("NFKC"), salt, dklen, {
      N: n,
      r,
      p,
      maxmem: 256 * n * r + 1024 * 1024,
    });
  } else if (c.kdf === "pbkdf2") {
    if (c.kdfparams.prf !== "hmac-sha256") throw new Error("pbkdf2 keystore: only hmac-sha256");
    derived = await pbkdf2(password.normalize("NFKC"), salt, c.kdfparams.c ?? 0, dklen, "sha256");
  } else {
    throw new Error(`Unsupported keystore kdf: ${c.kdf}`);
  }

  const ciphertext = Buffer.from(c.ciphertext, "hex");
  const mac = keccak256(concatBytes([derived.subarray(16, 32), ciphertext]));
  if (mac.slice(2) !== c.mac.toLowerCase()) {
    throw new Error(`Keystore ${keystorePath}: wrong password`);
  }

  const decipher = createDecipheriv(
    "aes-128-ctr",
    derived.subarray(0, 16),
    Buffer.from(c.cipherparams.iv, "hex")
  );
  const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return bytesToHex(key);
}

export async function readSecretFile(filePath: string): Promise<string> {
  return (await readFile(filePath, "utf8")).trim();
}

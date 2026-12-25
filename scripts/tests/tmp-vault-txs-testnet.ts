// tmp-vault-txs-testnet.ts — READ-ONLY: every tx touching the staging vault
// on Monad testnet, with gasUsed × effectiveGasPrice per op (staging checklist:
// "Gas re-measured on testnet" — real receipts instead of the solonet
// extrapolation). No signer, no txs. Run: bun scripts/tests/tmp-vault-txs-testnet.ts
//
// The public RPC caps eth_getLogs at 100 blocks/range, so the address's logs
// are scanned in 100-block chunks with 4 concurrent workers; progress is
// persisted to cache/vault-txs-scan.json so an interrupted run resumes.
import {
  createPublicClient,
  formatEther,
  http,
  toFunctionSelector,
  type Address,
} from "viem";
import { autoCompoundVaultAbi } from "../common";
import fs from "node:fs";

const RPC = "https://testnet-rpc.monad.xyz";
const VAULT = "0x3D51692e8477A419236bcabFd31562ED4b664585" as Address;
const DEPLOY_BLOCK = 89_846_385n; // binary-searched eth_getCode (2026-12-20 16:51 UTC)
const CHUNK = 100n;
const WORKERS = 4;
const CACHE = "cache/vault-txs-scan.json";

const client = createPublicClient({ transport: http(RPC) });

// selector → function name from the vault ABI (writes only)
const SELECTORS: Record<string, string> = {};
for (const item of autoCompoundVaultAbi) {
  if (item.type !== "function") continue;
  if (item.stateMutability === "view") continue;
  SELECTORS[toFunctionSelector(item)] = item.name;
}

const l = (s: string) => console.log(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Cache {
  /** tx hash → first-seen chunk start block */
  hits: Record<string, number>;
  /** first block not yet scanned */
  nextFrom: number;
  /** tx hash → fetched row (phase 2 resume) */
  results?: Record<string, { op: string; from: string; value: string; block: number; status: string; gasUsed: string; gwei: number; fee: string }>;
}

function loadCache(): Cache {
  try {
    return JSON.parse(fs.readFileSync(CACHE, "utf8"));
  } catch {
    return { hits: {}, nextFrom: Number(DEPLOY_BLOCK) };
  }
}
function saveCache(c: Cache) {
  fs.writeFileSync(CACHE, JSON.stringify(c));
}

async function scanLogs(fromBlock: number, toBlock: number) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.getLogs({
        address: VAULT,
        fromBlock: BigInt(fromBlock),
        toBlock: BigInt(toBlock),
      });
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 429 && attempt < 6) {
        await wait(1500 * attempt);
        continue;
      }
      if (attempt < 3) {
        await wait(500);
        continue;
      }
      throw e;
    }
  }
}

async function main() {
  l("═══ staging vault tx history on testnet (gas re-measurement) ═══\n");
  const head = await client.getBlockNumber();
  l(`head block #${head} · deploy block #${DEPLOY_BLOCK}\n`);

  // ── phase 1: log scan (resumable) ──────────────────────────────────────────
  const cache = loadCache();
  if (cache.hits && Object.keys(cache.hits).length) {
    l(`resuming: ${Object.keys(cache.hits).length} tx hashes cached, next block #${cache.nextFrom}`);
  }

  if (cache.nextFrom <= Number(head)) {
    let cursor = cache.nextFrom; // shared cursor for the workers
    let scanned = 0;
    let coolingDown = false;

    const worker = async () => {
      for (;;) {
        if (coolingDown) {
          await wait(500);
          continue;
        }
        const from = cursor;
        if (from >= Number(head)) return;
        cursor += Number(CHUNK); // claim this range
        const to = Math.min(from + Number(CHUNK) - 1, Number(head));
        try {
          const logs = await scanLogs(from, to);
          for (const lg of logs) {
            if (!(lg.transactionHash in cache.hits)) cache.hits[lg.transactionHash] = from;
          }
          scanned++;
          if (scanned % 200 === 0) {
            cache.nextFrom = cursor;
            saveCache(cache);
            l(`   ${scanned} chunks · ${((Number(head) - cursor) / Number(CHUNK)).toFixed(0)} left · ${Object.keys(cache.hits).length} txs found`);
          }
        } catch (e) {
          // give the cursor back and back off (rate limit / transient)
          cursor = Math.min(cursor, from);
          coolingDown = true;
          await wait(2000);
          coolingDown = false;
        }
      }
    };

    await Promise.all(Array.from({ length: WORKERS }, worker));
    cache.nextFrom = Number(head) + 1;
    saveCache(cache);
    l(`scan complete: ${scanned} chunks · ${Object.keys(cache.hits).length} txs in logs\n`);
  } else {
    l("log scan already complete — skipping\n");
  }

  // ── phase 2: receipts + classification ─────────────────────────────────────
  const hashes = new Set(Object.keys(cache.hits));

  // the CREATE tx emits no events — find it in the deploy block explicitly
  const deployBlock = await client.getBlock({ blockNumber: DEPLOY_BLOCK, includeTransactions: true });
  for (const tx of deployBlock.transactions) {
    const receipt = await client.getTransactionReceipt({ hash: tx.hash });
    if (receipt.contractAddress?.toLowerCase() === VAULT.toLowerCase()) hashes.add(tx.hash);
  }

  // phase 2: receipts, serial with 429-aware backoff (the public RPC rate-limits
  // hard), resumable via cache.results
  cache.results = cache.results ?? {};
  const fetchWithBackoff = async <T>(fn: () => Promise<T>, label: string): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const status = (e as { status?: number }).status;
        if (status === 429 && attempt < 10) {
          l(`   ⚠ 429 on ${label} — backing off ${attempt * 2}s`);
          await wait(attempt * 2000);
          continue;
        }
        if (attempt < 3) {
          await wait(1000);
          continue;
        }
        throw e;
      }
    }
  };

  const rows = [];
  const pending = [...hashes].filter((h) => !(h in cache.results!));
  l(`${Object.keys(cache.results).length} receipts cached · ${pending.length} to fetch\n`);
  for (let i = 0; i < pending.length; i++) {
    const hash = pending[i];
    const [tx, receipt] = await fetchWithBackoff(
      async () =>
        Promise.all([
          client.getTransaction({ hash: hash as `0x${string}` }),
          client.getTransactionReceipt({ hash: hash as `0x${string}` }),
        ]),
      `tx ${i + 1}/${pending.length}`
    );
    const selector = tx.input.slice(0, 10);
    const op = SELECTORS[selector] ?? (tx.to === null ? "CREATE" : `?${selector}`);
    const fee = receipt.gasUsed * receipt.effectiveGasPrice;
    cache.results![hash] = {
      op,
      from: tx.from,
      value: tx.value.toString(),
      block: Number(receipt.blockNumber),
      status: receipt.status === "success" ? "ok" : "REVERTED",
      gasUsed: receipt.gasUsed.toString(),
      gwei: Number(receipt.effectiveGasPrice) / 1e9,
      fee: fee.toString(),
    };
    if (i % 10 === 9 || i === pending.length - 1) saveCache(cache);
  }
  for (const [hash, r] of Object.entries(cache.results)) {
    rows.push({ ...r, value: BigInt(r.value), gasUsed: BigInt(r.gasUsed), fee: BigInt(r.fee) });
  }
  saveCache(cache);
  rows.sort((a, b) => a.block - b.block);

  l("op            from                                     block        status  gasUsed    effGwei  fee (MON)   value (MON)");
  l("─".repeat(122));
  let totalFee = 0n;
  for (const r of rows) {
    totalFee += r.fee;
    l(
      `${r.op.padEnd(14)} ${r.from}  #${r.block}  ${r.status.padEnd(6)} ${r.gasUsed
        .toString()
        .padStart(9)}  ${r.gwei.toFixed(2).padStart(7)}  ${formatEther(r.fee).padStart(10)}  ${formatEther(r.value)}`
    );
  }
  l("─".repeat(122));
  l(`${rows.length} txs · total gas fees ${formatEther(totalFee)} MON`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

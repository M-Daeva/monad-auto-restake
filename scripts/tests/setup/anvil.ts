// Fresh anvil per test app: the EVM counterpart of `new LiteSVM()`.
import { spawn } from "node:child_process";
import net from "node:net";
import { wait } from "../../common";

export interface AnvilInstance {
  rpcUrl: string;
  stop: () => Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

export async function startAnvil(extraArgs: string[] = []): Promise<AnvilInstance> {
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;

  const proc = spawn(
    process.env.ANVIL_BIN ?? "anvil",
    ["--port", String(port), "--chain-id", "31337", "--silent", ...extraArgs],
    { stdio: ["ignore", "ignore", "pipe"] }
  );

  let stderr = "";
  let spawnError: Error | undefined;
  proc.stderr.on("data", (d) => (stderr += d));
  proc.on("error", (e) => (spawnError = e));

  for (let i = 0; i < 100; i++) {
    if (spawnError) {
      throw new Error(
        `Can't start anvil (${spawnError.message}). Install Foundry: https://getfoundry.sh`
      );
    }
    if (proc.exitCode !== null) throw new Error(`anvil exited: ${stderr}`);
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) break;
    } catch {
      // not up yet
    }
    await wait(50);
  }

  return {
    rpcUrl,
    stop: async () => {
      if (proc.exitCode !== null) return;
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGTERM");
      await exited;
    },
  };
}

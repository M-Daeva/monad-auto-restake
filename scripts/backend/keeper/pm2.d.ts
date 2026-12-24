// Minimal type shim for the pm2 programmatic API (connect/start/delete/list) —
// enough for keeper/manager.ts. pm2 ships no bundled types and @types/pm2 is
// stale; the manager uses a tiny surface, typed here explicitly.
declare module "pm2" {
  export interface Pm2Process {
    name: string;
    pid?: number;
    pm2_env?: {
      status?: string;
      pm_uptime?: number;
      restart_time?: number;
    };
  }

  export interface StartOptions {
    name: string;
    script: string;
    args?: string;
    cwd?: string;
    autorestart?: boolean;
    restart_delay?: number;
    kill_timeout?: number;
    out_file?: string;
    error_file?: string;
    env?: Record<string, string>;
  }

  const pm2: {
    connect(errback?: (err: unknown) => void): void;
    disconnect(): void;
    start(options: StartOptions, cb: (err: unknown) => void): void;
    delete(name: string, cb: (err: unknown) => void): void;
    list(cb: (err: unknown, list: Pm2Process[]) => void): void;
  };

  export = pm2;
}

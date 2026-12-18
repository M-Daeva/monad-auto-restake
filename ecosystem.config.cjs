// ecosystem.config.cjs — pm2 processes for the VPS localnet demo
// (docs/deployment.md). Run from the repo root:
//
//   pm2 start ecosystem.config.cjs
//   pm2 save && pm2 startup   # survive reboots
//
// One origin serves everything: caddy/cloudflared :443 → restake-server
// (API + /rpc proxy + static UI from SERVER_STATIC_DIR).
module.exports = {
  apps: [
    {
      // solonet node. NOTE: prefer docker's own restart policy for the node
      // container; this entry re-runs boot/resume after a VPS reboot.
      name: "restake-solonet",
      script: "bash",
      args: "scripts/localnet.sh start",
      cwd: "/home/<user>/monad-auto-restake",
      autorestart: true,
      restart_delay: 3000,
      max_restarts: 10,
    },
    {
      name: "restake-server",
      script: "bun",
      // args: "run server-elysia",  // after the Elysia port is validated on the VPS
      args: "run server",
      cwd: "/home/<user>/monad-auto-restake",
      autorestart: true,
      restart_delay: 2000,
      env: {
        SERVER_NETWORK: "MonadLocalnet",
        // NOTE: no SERVER_PORT here — dotenv does NOT override env vars pm2
        // already set, so pinning it here would silently beat the port in
        // .env. The server takes SERVER_PORT from .env (default 8787); the
        // caddy/cloudflared upstream and the UI's baked VITE_BACKEND_URL must
        // match it (origin-agnostic build → port irrelevant to the UI).
        // built UI (deploy-vps.sh in monad-auto-restake-ui). Same-origin, so
        // CORS stays permissive; pin SERVER_CORS_ORIGIN if the UI ever moves
        // off this origin (e.g. Vercel staging).
        SERVER_STATIC_DIR: "/home/<user>/monad-auto-restake-ui-dist",
        SERVER_RPC_PROXY_URL: "http://127.0.0.1:48080",
        // FAUCET_* defaults are fine on localnet (enabled, 30 MON / 60s)
        // ADMIN_PRIVATE_KEY (or ADMIN_KEYSTORE*) is loaded from .env at the
        // repo root — keep it out of this file.
      },
    },
    {
      name: "restake-keeper",
      script: "bun",
      args: "run keeper",
      cwd: "/home/<user>/monad-auto-restake",
      autorestart: true,
      restart_delay: 5000,
      env: {
        KEEPER_INTERVAL_MS: "10000",
        // KEEPER_MAX_COMPOUNDS / KEEPER_RESERVE_MON / KEEPER_MARGIN_BLOCKS / …
        // — see scripts/backend/keeper/keeper.ts header
      },
    },
  ],
};

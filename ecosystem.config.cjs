// ecosystem.config.cjs — pm2 processes for the VPS testnet demo
// (docs/deployment.md). Run from the repo root:
//
//   pm2 start ecosystem.config.cjs
//   pm2 save && pm2 startup   # survive reboots
//
// One origin serves everything: caddy :443 → restake-server
// (API + /rpc proxy + static UI from SERVER_STATIC_DIR). The keeper talks to
// the public testnet RPC directly.
module.exports = {
  apps: [
    {
      name: "restake-server",
      script: "bun",
      args: "run server-elysia",
      cwd: "/root/monad-auto-restake",
      autorestart: true,
      restart_delay: 2000,
      env: {
        // all config lives in .env-remote (cp env-remote-example) — pm2 only
        // points at the file, because dotenv does NOT override vars pm2 has
        // already set, so anything pinned here would silently beat the file.
        ENV_FILE: "/root/monad-auto-restake/.env-remote",
      },
    },
    {
      name: "restake-keeper",
      script: "bun",
      args: "run keeper",
      cwd: "/root/monad-auto-restake",
      autorestart: true,
      restart_delay: 5000,
      env: {
        // keeper config lives in the same .env-remote (see restake-server)
        ENV_FILE: "/root/monad-auto-restake/.env-remote",
      },
    },
  ],
};

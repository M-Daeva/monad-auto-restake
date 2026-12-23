// ecosystem.config.cjs — pm2 processes for the VPS testnet demo
// (docs/deployment.md). Run from the repo root:
//
//   pm2 start ecosystem.config.cjs
//   pm2 save && pm2 startup   # survive reboots
//
// One origin serves everything: caddy :443 → restake-server
// (API + /rpc proxy + static UI from SERVER_STATIC_DIR).
//
// The keeper fleet is DYNAMIC (D17): restake-manager spawns/stops the
// restake-keeper-* processes itself via the pm2 API (hot/cold scheme, see
// docs/deployment.md §13) — do NOT add static keeper entries here, the
// manager owns them. Keepers talk to the chain through the RPC list in
// .env-remote (MONAD_TESTNET_RPC_URLS) and share the SQLite DB
// (KEEPER_DB).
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
      name: "restake-manager",
      script: "bun",
      args: "run keeper-manager",
      cwd: "/root/monad-auto-restake",
      autorestart: true,
      restart_delay: 5000,
      env: {
        // manager config lives in the same .env-remote (KEEPER_MNEMONIC,
        // KEEPER_DB, MONAD_TESTNET_RPC_URLS, ...) — see restake-server
        ENV_FILE: "/root/monad-auto-restake/.env-remote",
      },
    },
  ],
};

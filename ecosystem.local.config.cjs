// ecosystem.local.config.cjs — pm2 processes for LOCALNET testing (the D17
// requirement: keeper scaling runs under pm2 EVEN for localnet tests, so the
// fleet manager is exercised the same way locally as on the VPS).
//
//   scripts/localnet.sh start            # the chain first (monad-solonet)
//   pm2 start ecosystem.local.config.cjs # server + keeper manager
//   pm2 logs                             # watch the fleet spawn/compound
//   pm2 delete all                       # tear down (chain: localnet.sh stop)
//
// Same shape as the VPS file (ecosystem.config.cjs) but: cwd = this repo,
// env from the repo .env (localnet dev keys), network = MonadLocalnet, and
// the keeper DB lives in scripts/backend/keeper-db.sqlite (shared by server,
// manager and the keeper fleet). Keepers are spawned by the manager — no
// static keeper entries here.
const path = require("node:path");

const cwd = path.resolve(__dirname);

module.exports = {
  apps: [
    {
      name: "restake-server",
      script: "bun",
      args: "run server-elysia",
      cwd,
      autorestart: true,
      restart_delay: 2000,
      env: {
        SERVER_NETWORK: "MonadLocalnet",
        KEEPER_DB: path.join(cwd, "scripts/backend/keeper-db.sqlite"),
      },
    },
    {
      name: "restake-manager",
      script: "bun",
      args: "run keeper-manager",
      cwd,
      autorestart: true,
      restart_delay: 5000,
      env: {
        KEEPER_NETWORK: "MonadLocalnet",
        KEEPER_DB: path.join(cwd, "scripts/backend/keeper-db.sqlite"),
        // keepers are funded automatically on localnet (manager tops them up
        // from the ADMIN dev account); the default hardhat dev mnemonic is
        // used for fleet keys unless KEEPER_MNEMONIC is set
      },
    },
  ],
};

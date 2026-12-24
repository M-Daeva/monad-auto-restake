#!/usr/bin/env bash
# Local Monad solonet control (docker) — the staking playground for this repo.
#
#   scripts/localnet.sh start    start block generation (builds + boots the chain on
#                                first run; resumes a paused chain)
#   scripts/localnet.sh pause    stop block generation, PRESERVE state (RPC stays up)
#   scripts/localnet.sh stop     stop block generation, RESET state (next start = genesis;
#                                the keeper SQLite DB is cleared with it — see below)
#   scripts/localnet.sh status   block height + service states
#   scripts/localnet.sh logs     follow the node container logs
#
# The chain lives in $SOLONET_DIR (default ~/dev/monad-solonet, the monad-solonet
# checkout) and is driven through its solonetctl wrapper. RPC defaults to
# http://127.0.0.1:48080 (= network.toml port_base 48000 + 80) — override with
# MONAD_LOCALNET_RPC_URL.
#
# pause mechanics: services run under supervisord inside the node container;
# stopping `monad-bft` halts consensus (no new blocks) while execution + RPC stay
# up for reads. State lives in the docker volume + container fs, so `pause` keeps
# everything; `stop` runs `docker compose down --volumes` and wipes it.
#
# keeper DB lifecycle (D17): the SQLite DB (scripts/backend/keeper-db.sqlite) is
# APP state tied to the CHAIN state — `stop` clears it together with the chain
# (the reset chain's vault addresses are dead anyway; no migration by design),
# while `pause` and `start` preserve it. Tear down the pm2 stack FIRST (the
# keepers hold an open DB handle — see the stop() warning).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOLONET_DIR="${SOLONET_DIR:-$HOME/dev/monad-solonet}"
RPC_URL="${MONAD_LOCALNET_RPC_URL:-http://127.0.0.1:48080}"
BOOT_TIMEOUT_SEC="${LOCALNET_BOOT_TIMEOUT_SEC:-1200}"

# compose project name from network.toml (`name = "my-solonet"`); the node
# container is "<name>-solonet-node-1" (rendered by solonetctl).
project_name() {
  grep -E '^[[:space:]]*name[[:space:]]*=' "$SOLONET_DIR/network.toml" 2>/dev/null |
    head -1 | sed -E 's/^[[:space:]]*name[[:space:]]*=[[:space:]]*"([^"]+)"/\1/' |
    grep . || echo my-solonet
}

node_container() {
  docker ps -a --filter "name=solonet-node-1" --format '{{.Names}}' | head -1
}

require_node() {
  local c
  c="$(node_container)"
  if [ -z "$c" ]; then
    echo "❌ solonet is not created — run: $0 start" >&2
    exit 1
  fi
  echo "$c"
}

rpc_block() {
  local resp block_hex
  resp="$(curl -s -m 5 -X POST -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' "$RPC_URL" || true)"
  block_hex="$(echo "$resp" | grep -o '"result":"0x[0-9a-f]*"' | cut -d'"' -f4 || true)"
  [ -n "$block_hex" ] && printf '%d\n' "$((16#${block_hex#0x}))" || return 1
}

start() {
  local c project
  c="$(node_container)"

  if [ -z "$c" ]; then
    project="$(project_name)"
    if docker image inspect "$project-solonet-node-1" >/dev/null 2>&1; then
      echo "▶ starting solonet (image already built) …"
      (cd "$SOLONET_DIR" && ./solonetctl up -d --no-build)
    else
      echo "▶ building + starting solonet (first run — the image build takes a while) …"
      (cd "$SOLONET_DIR" && ./solonetctl up -d)
    fi
    c="$(require_node)"
  elif [ "$(docker inspect -f '{{.State.Status}}' "$c")" != "running" ]; then
    echo "▶ starting stopped containers (state preserved) …"
    (cd "$SOLONET_DIR" && ./solonetctl start)
  fi

  # boot takes ~2–3 min (keys, config, 10 blocks, validator registration)
  echo "▶ waiting for RPC $RPC_URL (up to $((BOOT_TIMEOUT_SEC / 60)) min) …"
  local waited=0
  until rpc_block >/dev/null 2>&1; do
    [ "$waited" -ge "$BOOT_TIMEOUT_SEC" ] && {
      echo "❌ RPC still down after ${BOOT_TIMEOUT_SEC}s — check: $0 logs" >&2
      exit 1
    }
    sleep 5
    waited=$((waited + 5))
  done

  # resume block production if the chain was paused (no-op otherwise)
  docker exec "$c" supervisorctl start monad-bft >/dev/null 2>&1 || true
  echo "✔ block generation running — block #$(rpc_block)"

  # wait for the boot-time validator registration (staking-cli task, ~10-30
  # blocks after the chain starts) so the chain is demo-ready on return —
  # delegate reverts "unknown validator" if a demo runs before this lands
  echo "▶ waiting for validator registration (staking-cli) …"
  local waited=0
  until docker exec "$c" staking-cli query validator --validator-id 1 2>/dev/null | grep -q secp; do
    [ "$waited" -ge 180 ] && {
      echo "⚠ validator 1 not registered after 180s — check: $0 logs" >&2
      break
    }
    sleep 5
    waited=$((waited + 5))
  done
  if [ "$waited" -lt 180 ]; then
    echo "✔ validator 1 registered — chain is demo-ready"
  fi
}

pause() {
  local c
  c="$(require_node)"
  echo "⏸ stopping block production (monad-bft) — chain state preserved …"
  docker exec "$c" supervisorctl stop monad-bft
  echo "✔ paused. RPC still serves reads; block height is frozen."
  echo "  resume with: $0 start"
}

stop() {
  if [ -n "$(node_container)" ]; then
    echo "■ stopping solonet and RESETTING state (containers + volumes removed) …"
    (cd "$SOLONET_DIR" && ./solonetctl down --volumes)
  fi

  # the keeper DB is app state tied to the chain: a genesis reset wipes it too
  local db="${KEEPER_DB:-scripts/backend/keeper-db.sqlite}"
  case "$db" in /*) ;; *) db="$REPO_ROOT/$db" ;; esac
  if [ -e "$db" ] || [ -e "$db-wal" ] || [ -e "$db-shm" ]; then
    if command -v pm2 >/dev/null 2>&1 && pm2 list 2>/dev/null | grep -qE "restake.*online"; then
      # running processes hold an open handle to the DB — deleting it under them
      # would orphan their writes (and a later autorestart would split-brain onto
      # a fresh empty DB). Abort the clear; the chain IS reset.
      echo "⚠ restake pm2 processes are still ONLINE — run 'pm2 delete all' first, then" >&2
      echo "  re-run '$0 stop' to also clear the keeper DB. (Chain state IS reset.)" >&2
    else
      rm -f "$db" "$db-wal" "$db-shm"
      echo "✔ keeper DB cleared ($db — it was tied to the reset chain state)"
    fi
  fi
  echo "✔ stopped — next start boots a fresh chain from genesis"
}

status() {
  local c block
  c="$(node_container)"
  if [ -z "$c" ] || [ "$(docker inspect -f '{{.State.Status}}' "$c" 2>/dev/null)" != "running" ]; then
    echo "solonet: not running"
    return 1
  fi
  block="$(rpc_block 2>/dev/null || echo 'RPC down')"
  echo "container:  $c"
  echo "rpc:        $RPC_URL — block #$block"
  docker exec "$c" supervisorctl status 2>/dev/null | sed 's/^/services:   /' || true
}

logs() {
  local c
  c="$(require_node)"
  docker logs -f --tail 100 "$c"
}

case "${1:-}" in
  start)  start ;;
  pause)  pause ;;
  stop)   stop ;;
  status) status ;;
  logs)   logs ;;
  *)
    echo "usage: $0 {start|pause|stop|status|logs}" >&2
    echo "  start  – start block generation (builds/boots on first run, resumes when paused)" >&2
    echo "  pause  – stop block generation, preserve state" >&2
    echo "  stop   – stop block generation, reset state (volumes deleted)" >&2
    exit 2
    ;;
esac

#!/usr/bin/env bash
# scripts/deploy-ui.sh — the single entry point for shipping the UI to the VPS
# (docs/deployment.md §5). The UI SOURCE lives in the sibling repo, so the build
# runs there — but this script, from the main repo, drives everything:
#
#   VPS_SSH=demo bash scripts/deploy-ui.sh
#
# 1. builds monad-auto-restake-ui origin-agnostically — no .env needed in the
#    UI repo: VITE_BACKEND_URL="" + VITE_MONAD_TESTNET_RPC=/rpc are passed
#    inline and baked by Vite; relative values → the bundle contains no
#    hostname and works behind any domain
# 2. stages dist/ into ui-dist/ (gitignored) so the main repo owns the
#    deployable artifact
# 3. rsyncs ui-dist/ to the VPS — SERVER_STATIC_DIR there must point at
#    VPS_UI_DIR (ecosystem.config.cjs default /root/monad-auto-restake-ui-dist)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UI_REPO="${UI_REPO:-$ROOT/../monad-auto-restake-ui}"
VPS_SSH="${VPS_SSH:-demo}"                        # ssh host alias
VPS_UI_DIR="${VPS_UI_DIR:-~/monad-auto-restake-ui-dist}"

if [[ ! -d "$UI_REPO" ]]; then
  echo "✗ UI repo not found at $UI_REPO (set UI_REPO=…)" >&2
  exit 1
fi

(cd "$UI_REPO" && \
  VITE_BACKEND_URL= \
  VITE_MONAD_TESTNET_RPC=/rpc \
  VITE_MONAD_LOCALNET_RPC=/rpc \
  bun run build)

rm -rf "$ROOT/ui-dist"
mkdir -p "$ROOT/ui-dist"
cp -r "$UI_REPO/dist/." "$ROOT/ui-dist/"
echo "✓ dist staged at ui-dist/ ($(du -sh "$ROOT/ui-dist" | cut -f1))"

rsync -az --delete "$ROOT/ui-dist/" "$VPS_SSH:$VPS_UI_DIR/"
echo "✓ ui-dist → $VPS_SSH:$VPS_UI_DIR"
echo "  then: ssh $VPS_SSH 'pm2 restart restake-server'"

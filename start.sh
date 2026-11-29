#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
export PORT="${PORT:-3000}"

python3 translator/server.py &
translator_pid=$!
node server.mjs &
app_pid=$!

cleanup() {
  kill "$translator_pid" "$app_pid" 2>/dev/null || true
  wait "$translator_pid" "$app_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
wait -n "$translator_pid" "$app_pid"

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

npm install --no-audit --no-fund

export PUBLIC_URL="https://${CODESPACE_NAME}-3000.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}"

if pgrep -f "node server.js" >/dev/null 2>&1; then
  pkill -f "node server.js" || true
  sleep 1
fi

if command -v setsid >/dev/null 2>&1; then
  setsid node server.js > /tmp/chepuha.log 2>&1 < /dev/null &
else
  nohup node server.js > /tmp/chepuha.log 2>&1 < /dev/null &
fi

sleep 2
tail -n 20 /tmp/chepuha.log || true

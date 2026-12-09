#!/usr/bin/env bash
# Starts Kalshi Quant and opens it in your web browser.   bash run_web.sh
set -e
cd "$(dirname "$0")"
[ -f desktop/server.mjs ] || cd ..
[ -f desktop/server.mjs ] || { echo "The app files are missing. Unzip the WHOLE zip first."; exit 1; }
NODE="runtime/node"
if [ -f "$NODE" ]; then
  chmod +x "$NODE" 2>/dev/null || true   # some unzip tools drop the mark
else
  NODE="$(command -v node || true)"
  [ -n "$NODE" ] || { echo "Node.js 20.12 or newer is needed to run from source: https://nodejs.org"; echo "Or download the ready-made Kalshi-Web-App zip, which has it built in."; exit 1; }
fi
echo "Keep this window open while you use Kalshi Quant. Ctrl+C stops it."
exec "$NODE" desktop/server.mjs "$@"

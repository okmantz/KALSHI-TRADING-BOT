#!/bin/sh
# Kalshi Quant — Linux / Chromebook starter. Works even when the unzip lost the "executable" mark (ChromeOS Files app, some
# archive tools): run it as   bash start-kalshi-quant.sh   from a terminal. Safe to run again any time.
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" || exit 1
if [ ! -f ./KalshiQuant ]; then
  echo "KalshiQuant is missing next to this script ($HERE). Extract the WHOLE zip again and run this from inside that folder."
  exit 1
fi
chmod +x ./KalshiQuant ./start-kalshi-quant.sh 2>/dev/null
case "$(uname -m)" in
  x86_64|amd64) want=x64 ;;
  aarch64|arm64) want=ARM64 ;;
  *) want="$(uname -m)" ;;
esac
echo "Starting Kalshi Quant (this computer: $(uname -m) → you need the Linux-$want zip)…"
./KalshiQuant "$@"
code=$?
if [ "$code" -ne 0 ]; then
  echo
  echo "Kalshi Quant stopped (code $code). How to fix:"
  echo "  • 'cannot execute binary file' / 'Exec format error' → wrong zip for this computer. Download Kalshi-Quant-Linux-$want.zip."
  echo "  • 'Permission denied' → run:  chmod +x \"$HERE/KalshiQuant\"   then start this script again."
  echo "  • Anything else → the log is in ~/.config/kalshi-quant/kalshi-quant.log (no keys or passwords in it)."
  printf "Press Enter to close this window. "; read -r _ </dev/tty 2>/dev/null || true
fi
exit $code

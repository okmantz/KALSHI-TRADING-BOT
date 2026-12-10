Kalshi Quant v6.11.0 - unzip at the repo root, overwrite when asked. No files need deleting.

IMPORTANT: this zip has a hidden folder, .github (the workflow that builds the web app).
On Linux press Ctrl+H to see it, on a Mac Cmd+Shift+. . If the web upload skips it,
edit .github/workflows/web-cross-platform.yml on GitHub and paste in the new contents.

Upload everything in ONE commit, then open the Actions tab and wait for "web-cross-platform"
to turn green. Download AFTER it is green, from:
  https://github.com/okmantz/KALSHI-TRADING-BOT/releases/tag/web-app

  Windows: extract > double-click KalshiQuant.exe
  Mac:     extract > right-click "Kalshi Quant" > Open
  Linux:   extract > double-click KalshiQuant (gear icon)


WHAT'S NEW IN v6.10.0 (see CHANGES.md): overnight weather strategy + tick floor strategy (both start in PAPER),
win-rate check (npm run winrate), audited paper runner (tools/paper_weather_runner.py), small-account config
(docs/config.small-account.v3.json). Nothing was tested against live Kalshi or live data feeds.

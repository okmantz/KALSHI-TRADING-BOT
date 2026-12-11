Kalshi Quant v6.12.0 - unzip at the repo root, overwrite when asked. No files need deleting.

This update changes only the files in this zip (no .github workflow changes, nothing to delete).

Upload everything in ONE commit, then open the Actions tab and wait for "web-cross-platform"
to turn green. Download AFTER it is green, from:
  https://github.com/okmantz/KALSHI-TRADING-BOT/releases/tag/web-app

  Windows: extract > double-click KalshiQuant.exe
  Mac:     extract > right-click "Kalshi Quant" > Open
  Linux:   extract > double-click KalshiQuant (gear icon)


WHAT'S NEW IN v6.12.0 (see CHANGES.md): the capital governor now heals with time and fits a small account (one lost bet no longer freezes it for a week),
the small learning bets keep running while it recovers, the default pace is Busy, and a bot that is on but idle tells you why (Doctor + log).

WHAT'S NEW IN v6.10.0 (see CHANGES.md): overnight weather strategy + tick floor strategy (both start in PAPER),
win-rate check (npm run winrate), audited paper runner (tools/paper_weather_runner.py), small-account config
(docs/config.small-account.v3.json). Nothing was tested against live Kalshi or live data feeds.

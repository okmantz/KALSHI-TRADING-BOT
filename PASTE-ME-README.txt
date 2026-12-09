Kalshi Quant v6.9.0 - unzip at the repo root, overwrite when asked. No files need deleting.

IMPORTANT: this zip has a hidden folder, .github (the workflow that builds the web app).
Windows shows it; on a Mac press Cmd+Shift+. in Finder to see it. If the web upload skips it,
add the file by hand: GitHub > Add file > Create new file > name it
.github/workflows/web-cross-platform.yml > paste the contents > Commit.

Upload everything in ONE commit, so GitHub never tests a half-updated copy.
Then open the Actions tab and wait for "web-cross-platform" to turn green (about 15 minutes).
The download is then at: https://github.com/okmantz/KALSHI-TRADING-BOT/releases/tag/web-app

To check on your own computer: npm run check && npm test

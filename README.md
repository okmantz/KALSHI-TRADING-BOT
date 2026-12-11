# Kalshi Quant Engine

A free, no-build trading research and execution system for [Kalshi](https://kalshi.com): a luxury-grade dashboard (static site for GitHub Pages) **and** a 24/7 headless runner. Same engine in both. Prices markets from public data (Open-Meteo, NWS, Coinbase/Kraken, Deribit, ESPN, optional The Odds API), sizes bets with evidence-based risk controls, and places real orders through Kalshi's current V2 order API.

> **Honest status.** No performance claims are made or implied. Nothing here has been shown to be profitable. The build sandbox could not reach live Kalshi or the data feeds, so integrations were verified against a simulated exchange and mocked responses; first contact with the real APIs is the one thing you must verify yourself. Use **Settings → Account & Kalshi → Connect Kalshi** in the Android app (it tests everything and, on a practice account, sends and cancels a 1¢ test order). Read `docs/USER-MANUAL.md`.

## Strategies from the overnight audits (v6.10)
Two rule-based strategies run next to the models, **in Paper until they earn real money** (Settings → `strategies`, state → `strategies`):

- **Overnight weather**: daily-high ladders (24 cities) + `KXRAIN`, decided hourly 00:00-08:00 UTC, win chance ≥ 75% and lower-bound edge ≥ 4¢ after fees. Held-out backtest: n=118, win 76.3%, +10.3¢ a contract (range +2.7¢ to +18.0¢) — not pre-registered, December weaker. Real money after its own forward record shows 50+ trades, win ≥ 75%, profit range above zero. `python3 tools/paper_weather_runner.py scan|settle|report` is the independent paper runner for the same profile.
- **Tick floor**: buy the 99¢ side when the other side is bid at 1¢; ~0.7¢ a contract, one loss ≈ 99¢. Real money after 100+ paper bets with at most 1 loss.
- **Win-rate check**: `npm run winrate` (or `node cli/winrate.mjs --fetch`) measures win rate and profit after fees on real settled markets, no account or key.
- Small account? `docs/config.small-account.v3.json` holds the REPORT-V3 limits; copy it to `bot.config.json`.

## Quick start
1. **Deploy**: unzip into the repo root (`index.html` at top level), push to `main`, Settings → Pages → *Deploy from a branch* → `main` / root.
2. **Get the Android app** (needed for live trading from a phone): the *Android app* workflow builds it on every push. On your phone open `https://github.com/<you>/<repo>/releases/latest/download/KalshiQuant.apk`, install it (allow "install unknown apps"), open **Kalshi Quant**. It talks to Kalshi directly — just your API key, nothing else to set up.
3. **Create an account** in the app (email + password; everything is encrypted on your device).
4. **Connect Kalshi** with the wizard — practice account first.
5. **Go live**: pick Live (or tap *Arm now* in the banner). One guided sheet checks your account, key and connection, shows your balance, and arms with one tap — choose *Trade now* to use the balance right away, or *Prove it first* to paper-trade until a strategy passes the statistical gate. Arming and your connection are restored automatically after a refresh or app restart.

## Web app: opens in your browser, trades live
Download the zip for your computer, extract the whole folder, and double-click the app. Nothing else to install.

| Computer | Download | Double-click |
|---|---|---|
| Windows | [Kalshi-Web-App-Windows.zip](https://github.com/okmantz/KALSHI-TRADING-BOT/releases/download/web-app/Kalshi-Web-App-Windows.zip) | **KalshiQuant.exe** (first time: *More info → Run anyway*) |
| Mac, Apple chip | [Kalshi-Web-App-macOS-AppleSilicon.zip](https://github.com/okmantz/KALSHI-TRADING-BOT/releases/download/web-app/Kalshi-Web-App-macOS-AppleSilicon.zip) | **Kalshi Quant** (first time: right-click → *Open*) |
| Mac, Intel | [Kalshi-Web-App-macOS-Intel.zip](https://github.com/okmantz/KALSHI-TRADING-BOT/releases/download/web-app/Kalshi-Web-App-macOS-Intel.zip) | **Kalshi Quant** (first time: right-click → *Open*) |
| Linux | [Kalshi-Web-App-Linux-x64.zip](https://github.com/okmantz/KALSHI-TRADING-BOT/releases/download/web-app/Kalshi-Web-App-Linux-x64.zip) | **KalshiQuant** (gear icon) |

It opens http://localhost:8787 in your browser.

**From the repository itself:** with Node 20.12+ installed, double-click `launchers/run_web.bat` (Windows) or `launchers/run_web.command` (Mac), or run `bash launchers/run_web.sh` (use that on a Mac too if the `.command` file will not open: web uploads drop its "runnable" mark).

## Desktop app (Windows · macOS · Linux) + your phone
The **Desktop app** workflow (`.github/workflows/desktop.yml`) tests everything, then builds a one-file program for each system and publishes them on the release **desktop-app** (`https://github.com/<you>/<repo>/releases/tag/desktop-app`); each run's zips are also under *Actions → Desktop app → Artifacts* (`Kalshi-Quant-App-Windows`, `-macOS-AppleSilicon`, `-macOS-Intel`, `-Linux-x64`, `-Linux-ARM64`).
1. Download the zip for your computer, unzip, double-click **Kalshi Quant** (read `READ-ME-FIRST.txt`: Windows "More info → Run anyway", Mac right-click → Open — the app is not code-signed). It installs itself, adds a shortcut and opens in your browser like a website (http://localhost:8787).
2. Create your account and connect your Kalshi key on the computer. The program talks to Kalshi itself, so signed requests (balance, orders) just work — no relay, no Android app.
3. **Phone:** Settings → *Desktop app & phone* (or the `/phone` page) shows two QR codes — **same Wi-Fi** and **Tailscale** (works from anywhere). Scan, accept the one-time certificate warning (the program makes its own HTTPS certificate so encryption works on phones), sign in with the same email + password: your account and key are already there.
4. Only one device trades live at a time. The other one is told so and gets a *Take over* button.

Every red message in the app has **How to fix ›**: the exact steps for your system and a button that takes you to the right screen. Run from source with `npm run desktop`; build locally with `npm run desktop:build`.

> **Why an app?** Kalshi serves public prices to web pages but refuses *signed* requests (balance, orders) from them — browsers block those. The website still runs demo and paper trading and can be installed to the home screen; live orders from the website need the optional relay in `worker/cors-proxy.js`. The desktop app and the Android app do not.

## 24/7 unattended
**Phone off, no server:** the included GitHub Actions workflow runs the bot every 15 minutes (paper by default). Download `bot.config.json` from Settings, commit it, set repo variable `KQE_ENABLED=true`. See `docs/ALWAYS-ON.md`.

On your own machine:
```bash
npm run setup        # asks for key, style, mode; writes a private .env; tests the connection
npm run bot          # runs the bot (paper unless .env says live + KQE_ARM_LIVE=I_UNDERSTAND)
npm run check:connection   # test feeds + your key, exit code 0 = good
```
Keep it alive with Docker (`docker compose up -d`), systemd (`deploy/kalshi-bot.service`) or pm2 (`deploy/pm2.config.cjs`). Set `KQE_WEBHOOK_URL` (Discord / Slack / ntfy.sh) for phone alerts and `KQE_STATUS_PORT` for `/healthz` and `/status`. Needs Node ≥ 20.12.

## What's inside
- **Learns in minutes, not weeks (v6)**: *Quick Learn* replays the models on Kalshi's recently settled markets (weather from archived forecasts, crypto from hourly prices — only data that existed before each market closed), so the scorecards and the real-money gate have evidence right away. A round-robin settlement checker (with Kalshi's historical archive) scores every logged prediction; auto-tune re-checks the edge settings against settled results. v6.1 adds a Kalshi-only market-calibration model (needs no outside feed), tiny capped *exploration bets* so evidence starts accumulating immediately, an **Order journal** (every attempt, including refused ones) and a **"What the bot is doing"** card on Home and Learning that says what is blocking trades and has a button for each missing step. The **Learning** page shows per strategy: logged, waiting, settled, distance to the real-money bar, and where markets drop out of the scan.
- **Learning bets (v6)**: in Live, an unproven strategy may place small real bets (default ≤ $2 each, ≤ 4 open) that clear the full edge test; full size only after it passes the gate. Settings → Learning.
- **New categories (v6)**: Elections, Economics, Culture, Tech & Science and World, routed by Kalshi's own series category and priced only from a verified, liquid matching market (Polymarket) with a news guard — no verified source, no bet.
- **Phone watch mode (v6)**: with the desktop app, your phone shows the trading computer's balance, P&L, open bets and every finished trade, end-to-end encrypted with your account key, and can pause / resume / stop it or take over live trading.
- **Markets**: daily temperature (high/low), rain, snowfall, Bitcoin/Ethereum ranges, stock indexes/oil/gold (runner only), sports (NFL, NBA, MLB, NHL, college, soccer, tennis, esports), politics & public events (executive orders, approval and race polls, legislation), elections, economics, culture, tech & science and world events (verified cross-venue prices), calibration rules from Kalshi's own history, structural arbitrage.
- **More independent sources (v4.7)**: weather adds NOAA's National Blend of Models and the 3 km HRRR as bias-tracked forecast systems; crypto prices are the median of six of the seven exchanges in the CME CF index Kalshi settles on (adds Crypto.com and Bullish). Order/fill/position handling re-checked against Kalshi's current API reference.
- **Calibration & ensembles (v4.3)**: every model's probability is corrected per model / city-coin-league / market type / hours-to-settlement from its own settled results (only when it beats the raw number out of sample); sports pool the book, a hierarchical team-strength model, Elo and live game simulations with learned weights; weather tracks each forecast system's bias, uncertainty that shrinks toward settlement, disagreement and revisions; crypto/finance volatility comes from independently scored forecasters.
- **Event detection & news**: price-jump / stale-quote / news-burst guards and source-reliability scoring (`js/signals.js`) — they delay or shrink bets, they never set a probability.
- **Learning page → Scorecard**: Brier Skill Score, Log Loss, Calibration Error, Closing Line Value, Net EV Accuracy, Execution Slippage, Return on Capital, Risk-adjusted Return, Max Drawdown, Edge Decay, Model Drift, Opportunity Capture (`npm run research` for the runner).
- **Edge**: model probability → Bayesian shrink toward the market → lower confidence bound → minus fees → fractional Kelly. Weather markets are traded only if their rules text names the station the model measures.
- **Edge Map**: each strategy trades small on probation, grows only after beating the market price with statistical significance, and is sized to zero if it does not.
- **Proving ground**: in live mode, strategies that have not passed the gate keep a simulated book at real prices to earn it, alongside capped learning bets (switch those off in Settings → Learning).
- **Risk**: caps per trade / market / event / category / correlated cluster / day's deployment, the **capital governor** (v6.11/v6.12: a drawdown, a bad day or a cold streak shrink the bets, raise the edge bar and keep more cash in reserve instead of switching auto-trade off; a drawdown heals with time and is judged against limits that fit the account's size; the small learning bets keep running at a reduced scale while it recovers; a hot run at the high sizes up a little; optional Hard stops bring back the daily halt and drawdown kill switch), a manual kill switch (cancels resting orders, survives restarts) and a last-resort stop at a 90% fall, exchange-pause and clock-skew guards, reconciliation with your real balance and positions.
- **Small-account Turbo**: at $100 or less every bet gets a small whole-contract lot floor so a small account can trade at all; the lot scales with how much each strategy has earned, and nothing about the edge bar, Kelly fraction or exits is loosened. Choose Auto / Always / Off in Settings.
- **Sprint style (high risk, off by default)**: same edge bar as Balanced, much bigger bets while the account is small. It helps only if the edge is real; it can lose most of the account in days. `npm run sizing-sim` shows both outcomes.
- **Challenge style (maximum risk, off by default)**: for a short run at a target. `npm run goal-sim` shows the odds of $25 → $100 in 15 days: about half only if the claimed edge is fully real, about 1 in 6 if half is, about 1 in 50 with none (simulated bets).
- **Kalshi's separate cash balances**: before a live buy, cash is moved to the balance that market trades from.
- **Self-checks**: bets are sized on the share of the model's claimed edge that has actually shown up in settled trades; a family that is losing and significantly worse than predicted is stood down; claimed edges are capped; a bet needs two separate looks; crypto prices are a multi-exchange median.
- **Safe / Balanced / Active** presets change dozens of limits at once (see the table in the manual).
- **Transparency**: every market sheet and the Sources page show the feeds behind a prediction, with links and live health.

## Tests
`npm test` (402 offline tests across 26 files, run in parallel; `npm run test:serial` for one at a time incl. live-order path against the simulated exchange, the self-checks and a sizing-simulation guard-rail) · `npm run selftest` (every strategy/bot end-to-end) · `npm run check` · `npm run ui-test` (headless Chrome, phone + desktop, sign-up/login/wizard, connection cases, desktop app ↔ phone end to end) · `npm run demo` · `npm run sizing-sim` (old vs new Turbo on identical bets) · `npm run manual` (regenerates `docs/USER-MANUAL.md`; a test fails if stale). CI runs check, tests and self-test; the Desktop app workflow runs them again and smoke-tests each built program before publishing it.

## Caveats
- Kalshi API shapes, fees and order semantics can change; `js/kalshi.js` implements the V2 order endpoint (YES-book bid/ask; the NO-side mapping is inferred from the docs — the practice-account order test exists to confirm it on your key).
- Accounts are local to a device by default. For one email + password on every device, deploy `worker/account-sync.js` (free Cloudflare Worker; stores only the encrypted vault). A forgotten password cannot be recovered.
- Politics, elections/economics/culture/tech/world (cross-venue), Quick Learn's archive reads, snow, tennis, esports and the news feeds (Federal Register, VoteHub, GovTrack, Polymarket, GDELT, PandaScore) were built against documented response shapes and a simulated world; their live behaviour is unverified from the build sandbox. Each fails closed (no prediction) when a feed is down or looks different.
- Research software, not financial advice. You can lose money.

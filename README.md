# Kalshi Quant Engine

A static, no-build, client-side trading research and execution system for [Kalshi](https://kalshi.com): market scanner, per-category probability models, fee-aware edge detection, strategy lab, backtesting, paper/live execution, risk controls and performance analytics. Free to run: GitHub Pages + public data sources (Kalshi, Open-Meteo, NWS, ESPN, Coinbase/Kraken).

> **Honest status.** This software ships with **no performance claims**. Nothing here has been shown to be profitable. Every backtest in the app runs on real fetched history at the moment *you* run it; synthetic data exists only in unit tests to prove the statistics code works. The live Kalshi / ESPN / NWS / Open-Meteo endpoints could **not** be exercised from the build sandbox (network allowlist), so integrations were tested against mocked responses. Expect to debug first contact with the real APIs — start with Settings → *Run connection test*.

## What's new in v3
- **Redesigned, mobile-first app**: Home / Markets / Trades / Strategies / Settings, a floating **Coach** (search anything + next steps + "Why isn't it trading?"), one-tap **Safe / Balanced / Active** styles, sectioned & searchable Settings.
- **Trades page**: every open, pending and finished trade with the data behind it; export to **CSV or JSON**.
- **Strategies page**: five bots with on/off, live results, learned model trust, sliders to tune each one, and a one-click simulated test.
- **Engine**: minimum-win-chance filter (the main lever for win rate), models are scaled by their own track record vs the market, bets spread across categories/events, no early sale of hedged baskets, arbitrage baskets counted as one trade, Demo auto-trade on by default.
- **Honest numbers**: in the *simulator* the default style wins roughly three of four trades. The simulator deliberately contains the kinds of inefficiency a data-driven bot can exploit, so this proves the machinery, not real-market profit. Judge the bot by **Paper mode on real markets** and the win rate / accuracy the app measures for you.

## Deploy (GitHub Pages)
1. Unzip into the root of your repo (`index.html` at top level), commit, push to `main`.
2. Repo → Settings → Pages → Source: *Deploy from a branch* → `main` / `(root)`.
3. Open `https://<user>.github.io/<repo>/`.

## First run
1. **Settings → Run connection test.** Public data needs no key.
2. **Start engine.** Defaults to **paper** mode: simulated fills against real order books.
3. For account data/live orders: add API key ID + private key (Settings). Authenticated browser calls may be blocked by CORS; if the test says so, deploy `worker/cors-proxy.js` as a free Cloudflare Worker and paste its URL in *CORS proxy URL*. Or use the headless runner (below), which has no CORS.

## Recommended workflow
Strategy Lab → Backtest → paper trade → statistical gate → Demo environment → tiny live.
- **Strategy Lab** mines real settled markets for price buckets that paid after fees; rules are chosen on the first 60% of history with a multiple-comparison-corrected threshold and scored only on the last 40%. "No deployable edge" is a normal, expected result.
- **Backtest** fits per-city weather forecast bias/σ and runs a walk-forward weather P&L; also replays/sweeps your own prediction log.
- **Predictions** scorecards compare each model's Brier score to the market's own price. A model may trade live only if it beats the market (Brier skill > 0, event-clustered t ≥ 1.65, ≥ 30 events) **and** has positive paper ROI over enough trades.

## Safety design
- Live orders need: mode = live, explicit *ARM LIVE* each session (never persisted), kill switch clear, passed gate, absolute dollar cap per order. Manual orders bypass only the gate.
- Risk: fractional Kelly on the *lower confidence bound*, caps per trade/market/event/category/total, daily-loss halt, drawdown kill switch, max open positions.
- Edge = lower-bound posterior probability − price − fee ≥ min edge. Model estimates are Bayesian-shrunk toward the market price.
- Private key is parsed in-browser (WebCrypto); stored only if you tick *Remember* (localStorage — less safe). Use a dedicated key.

## Caveats
- The engine runs only while the tab is open (static hosting). For 24/7: `node cli/run.mjs` (env: `KALSHI_KEY_ID`, `KALSHI_PRIVATE_KEY_FILE`, `KALSHI_ENV`, `KQE_MODE`, `KQE_AUTOTRADE=1`; live additionally needs `KQE_ARM_LIVE=I_UNDERSTAND`).
- Only 7 weather stations are marked verified (NYC, CHI, MIA, AUS, LAX, DEN, PHL). Verify each series' settlement station against Kalshi's rules before enabling others.
- Sports/crypto models use textbook priors; the scorecard — not the code — decides if they are good enough.
- Kalshi fee formula and API shapes may change; check `js/fees.js` and `js/kalshi.js` against current docs.
- Research software, not financial advice. You can lose money.

## Demo mode (no account needed)
Open the app and pick **Try the demo**. A simulated Kalshi exchange (weather, crypto, sports, econ markets, order books, fills, settlement) runs in your browser, so every bot can be exercised without a key. Switch between **Demo / Paper / Live** any time on Home. Demo data is synthetic and proves the machinery works; it says nothing about profitability.

## Connect your Kalshi account
Settings → *Connect your Kalshi account*: choose Production or Kalshi demo, paste the Key ID and private key (or upload the .pem), then *Save & connect*. Paper mode uses real data with simulated fills; Live needs Live mode + arming in Trade + a passed statistical gate.

## Tests
- `npm test` — 41 offline tests (signing vs OpenSSL, fees, books, models, edge, risk, ledger, arbitrage and basket sizing, walk-forward false-positive rate, mocked E2E, live-mode guards, demo exchange, full self-test).
- `npm run selftest` — drives every strategy/bot end-to-end on the simulated exchange (27 checks, ~6 s). Also available in the app: Strategies → Self-test.
- `npm run check` — syntax check of every JS file. `npm run demo` — headless bot vs the simulator.
- `npm run ui-test` — headless-Chrome walk of every page at phone and desktop size (set `PLAYWRIGHT_DIR`/`CHROME_PATH` if needed; skips if unavailable).
- `.github/workflows/ci.yml` runs check, tests and self-test on every push.

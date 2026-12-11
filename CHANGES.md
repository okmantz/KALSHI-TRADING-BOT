# v6.12.0

**The bot stops freezing after a small loss, keeps its small bets going while it recovers, trades at a Busy pace by default, and tells you why when it has gone hours without a bet. Nothing here guarantees a profit, and none of it was tested against live Kalshi or live data feeds (the build environment cannot reach them).**

Why "nothing is taking trades": the v6.11 capital governor measured drawdown against the style's own 15% limit, from the highest equity of the last 7 days. On a $25 account one lost $1.50 bet is a 6% drawdown, which put it in "survival" (20% size, double the usual edge) AND switched off every small learning, exploration and activity bet, the only bets that place on a quiet day, for as long as that high stayed in the 7-day window. In addition, the small-bet budget was capped at 6% of the balance a day ($1.50 on $25: one bet).

Fixed — the governor (`js/risk.js`)
- **It heals.** A drawdown counts for half as much every `risk.govHealHours` (18) since the last losing trade or the high, and never for less than `risk.govHealFloor` (20%) of its depth while the high is still in the window. A fresh loss counts in full again.
- **It fits the account.** It follows the limits that suit the account's size (small-account Turbo already widens them), instead of the style's 15% / 5%, so one lot lost on a small account is ordinary variance, not a crisis. Large accounts see no change.
- **One loss is counted once.** The drawdown and the day's loss no longer multiply (a single loss was counted in both); the worse of the two sets the size. A cold streak still multiplies.
- **The edge bar rises at most 1.5×** while recovering (`risk.edgeBoostMax`, was 2×).
- **Small bets shrink instead of switching off.** Exploration, starter and activity bets run at a share of normal (`learnScale`) and pause only when the size falls below 35% (`risk.learnMinMult`) or 75% of the day's loss budget is used. Trading itself, and every full-edge bet, goes on.
- **Last-resort stop** now at a 90% fall from the recent high (was 80%); 0 = never.
- New setting: Settings → Risk limits → Recovery speed.

Changed — more bets, within the same caps
- **Default pace is Busy** (up to ~10 small bets a day; exploration budget 16% of the balance a day, 12 open). Every pace now carries its own `exploreDailyPct` (Calm 6%, Steady 10%, Busy 16%, Max 25%). A saved setting still on the old Steady values moves to Busy; a pace or number you chose stays.
- **A thin book no longer keeps a small bet out.** Exploration and activity bets (1–3 contracts) may use a book of 2+ contracts; the order is still checked against the book size, and full-size bets still need the full book.

New — "why isn't it trading?"
- **Idle watchdog** (`Engine.idleCheck`): if auto-trade is on and the bot has scanned for 3 hours without opening a position on the active book, it writes the reasons to the log (every 3 hours) and keeps them in the engine state. It only reports; it never loosens a limit by itself.
- **Doctor** now also names: the governor pausing small bets (as a warning, not an aside), models stood down, models sized to zero, no model past the statistical gate in Live (so real orders are limited to learning bets), orders refused in the last 3 hours (most common reason), and a scan where nothing could be priced (a feed is down).

Tests: tests/engine29.mjs (14 tests). Updated for the new defaults: engine20 (pace), engine21 (default pace), engine28 (edge-bar cap, last-resort level, migration). Settings version 10.

What this does NOT do: it cannot make Kalshi's prices wrong. If the models see no edge after fees, the bot still sits out; more small bets means more fee drag if their estimated edge is not real, and the realised-edge feedback (which shrinks and stands down families that under-perform their prediction) is what limits that. Review the first week's results before raising the pace or the size.

# v6.11.0

**Auto-trade no longer switches itself off. A drawdown, a bad day or a cold streak now shrink the bets, make the bot pickier and keep more cash in reserve, and the size comes back by itself. Nothing here guarantees a profit, and none of it was tested against live Kalshi (the build environment cannot reach it).**

Why auto-trade kept turning off: the drawdown kill switch (15% on Balanced, wider on small accounts) set auto-trade to off and stayed tripped until reset by hand; the daily-loss limit halted the day; a run of losers paused trading; and drawdown was measured from the all-time peak, with open bets marked at the bid, so the spread alone looked like a loss.

New: the capital governor (`js/risk.js`, `RiskManager.regime`)
- **Size**: drawdown from the 7-day high, how much of the day's loss budget is used, and the recent losing streak each shrink every bet smoothly, down to `risk.govFloor` (20%) of normal. Never to zero, never a halt.
- **Pickier while recovering**: a bet needs `1 + 0.25 × (1/size − 1)` times the usual minimum edge (up to 2×), and a small account's one-contract minimum needs a stronger Kelly signal once size is cut below half.
- **Cash reserve**: total and category exposure caps shrink to as little as 60% of normal while recovering.
- **Booms**: after a profitable dozen bets, from an account at its high and up on the day, size grows up to `risk.boomMax` (125%). Every per-trade, market, event and exposure cap still applies.
- **Learning, starter and activity bets** (which cost money by design) only run at normal size on a day that is not losing. The overnight and tick-floor strategies are sized and filtered by the governor too.
- **Mid-market equity**: the governor reads equity at the middle of the market, so the spread on open bets is not mistaken for a loss. It uses the style's own limits, not the widened small-account ones.
- **Restart recovery**: a stop saved by the old automatic drawdown rule is cleared at start-up and auto-trade is switched back on. A kill switch you pulled by hand stays.
- **Last resort**: the kill switch still trips if equity falls 80% below its 7-day high (`risk.ruinStopPct`, 0 = never). Hard stops (`risk.hardStops: true`, Settings → Risk) bring back the old behaviour exactly.
- The dashboard and Doctor show the governor's tier (normal, cautious, defensive, survival, hot) and why.

Changed
- Settings version 9: exploration may spend 6% of the balance a day (was 15%), and a stood-down model sits out 4 hours (was 12). Only settings still at the old defaults are changed.
- The ledger tracks `peakRecent` (highest equity in the last 7 days; `risk.ddWindowDays`).

Tests: tests/engine28.mjs (14 tests). Four older tests that asserted the daily halt, kill switch and streak pause now run with `hardStops: true`; the built-in self-test has both a hard-stop and a governor check.

# v6.10.0

**Two rule-based strategies from the overnight audit reports, a win-rate check, and fixes so the reports' markets are actually reached. Both strategies start in Paper and must earn real money on their own record. Nothing here guarantees a profit, and none of it was tested against live Kalshi or live data feeds (the build environment cannot reach them).**

New
- **Overnight weather profile** (`js/overnight.js`, `js/models/lean.js`): the configuration REPORT-V3 validated on held-out data (n=118, win 76.3%, +10.3¢ a contract after fees; 95% range +2.7¢ to +18.0¢). Daily-HIGH ladders of 24 cities plus the `KXRAIN` any-rain series (41 stations), priced by the four-system "lean proxy" (GFS, ECMWF, ICON, GEM), decided once an hour 00:00-08:00 UTC on markets whose climate day is today's UTC date; bought only when the posterior win chance is at least 75% and the lower-bound edge after fees is at least 4¢; held to settlement. Daily-LOW ladders stay excluded (they lost on test). The probabilities and decisions equal the paper runner's (`tests/engine27.mjs` checks the Python reference numbers).
- **Tick floor** (`js/tickfloor.js`): when one side is bid at the 1¢ minimum, buy the other side at 99¢ and hold. 978 recorded cases, 2 losses, +0.70¢ a contract after fees. Markets closing in 1-36 h, spread at most 10¢, seen on two separate quotes, quote re-read right before the order; at most 10% of the balance a bet ($100 max), 40% in total, two markets per event, never an event held by another strategy, one bet per market. Self-stop: no new bets the rest of a day with a loss, none at all once 2 or more have lost and the loss rate is above 1%.
- **Real money is earned, not switched on**: in Live mode each strategy paper-trades on real prices until you turn on `strategies.<name>.live` AND its own settled record clears its bar (overnight: 50+ trades, win rate 75%+, profit after fees with its 95% range above zero; tick floor: 100+ bets, at most 1 loss, in profit). Their positions are never sold early. `Engine.strategyStatus()` and the engine state show each record, gate and reason.
- **Win-rate check** (`js/winrate.js`, `npm run winrate`): win rate and profit after fees per price band, favourites, and the tick-floor rule on real settled markets, with ranges that cluster by event. `node cli/winrate.mjs --fetch` reads Kalshi's public settled markets (no account, no key). Estimated quotes are never used.
- `tools/paper_weather_runner.py` (`npm run paper-weather`): the audited, public-reads-only paper runner for the same overnight profile, as an independent cross-check. Fixes: the ledger rewrite is atomic and keeps trades a scan added meanwhile, a half-written ledger line no longer breaks reports, and the promotion line says which criterion is missing.
- `docs/config.small-account.v3.json`: the small-account limits from REPORT-V3 as an importable config (smaller orders, stricter gate, no starter bets). Not applied automatically.

Fixed
- `KXRAIN` (the single any-rain series, station in the ticker) was not classified as a rain market, so none of its markets were modelled. It now is, with the 41 settlement-station coordinates.
- Four daily-high cities of the reports' 24 (Newark, San Diego, Louisville, Trenton) were missing from the city list. The nine-system model keeps them research-only until a market's rules name the station; the overnight profile trades them from its own table.
- The fallback series list used when Kalshi's series list is unreadable now includes all 24 daily-high series and `KXRAIN`.

Tests: tests/engine27.mjs (20 tests). Settings version 8 (the new `strategies` block; saved settings follow it automatically).

What the reports say it is NOT: the overnight profile was not pre-registered (one subfamily rule was chosen during the run), its win-rate range reaches down to 67.8%, December was weaker (n=19), and the backtest used archived day-before forecasts while the bot reads the current run. The tick floor makes about 0.7% on the money in a bet and one loss costs about 99¢ a contract; its rule was found in the same data it was measured on, and the same rule at a 2¢ floor lost money. Honest expectation from REPORT-V3: dollars a day at a small account's size, not hundreds.

# v6.9.1

**The web app is a double-click app on every system. No change to the strategy, sizing or risk limits.**

- Windows, macOS and Linux web-app zips now each hold a real app (`KalshiQuant.exe`, `Kalshi Quant.app`, `KalshiQuant`) instead of a folder of files with a start script.
- The Windows download on the Actions run page was a zip inside a zip. One unzip now shows the app.
- The website shows download buttons on the sign-in screen, the welcome screen and the sidebar.
- `Start-Kalshi-Quant.bat` / `start-kalshi-quant.sh` at the top of the repository, for people who download the code itself.
- Moving cash between Kalshi balances needs an API key with the Transfers permission. A key without it now gets a plain explanation, and the setup wizard says which permission to pick.

# v6.9.0

**A downloadable web app, a fix for Kalshi's separate cash balances, and an opt-in Challenge style. Nothing here makes the bot profitable, and it was not tested against live Kalshi or live data feeds (the build environment cannot reach them).**

Fixed
- Live orders on markets that trade from a different Kalshi balance (for example crypto) could be refused although the account had enough money: the app never moved cash across. It now does, before a buy. Switch: `exec.autoShardFunding` (on).
- The website suppressed the browser's own install prompt and offered no button in its place.
- On a computer, the go-live checklist's "Download app" gave the Android file.
- Portfolio value reads Kalshi's `portfolio_value_dollars` (the old field is deprecated).

New
- Web app: one zip per computer (`Kalshi-Web-App-*`). Unzip, start, and it opens in your browser. Workflow `.github/workflows/web-cross-platform.yml`; start files in `launchers/`; Settings → Get the app.
- Challenge style (off by default, asks before switching on). `npm run goal-sim` shows the odds.
- tests/engine26.mjs.

# v6.8.0

**Accuracy fixes and an opt-in high-risk Sprint style. Nothing here makes the bot profitable, and it was not tested against live Kalshi or live data feeds.**

Fixed
- Fees: every order was rounded up to a whole cent. Accounts opened directly with Kalshi are rounded to $0.0001, so small orders were charged too much on paper and some good bets were skipped.
- Daily-loss stop used the computer's date instead of the engine's clock. In the sizing simulator and other simulated time, one bad day stopped trading for the rest of the run. Earlier simulator figures were affected.
- Forecast weights counted more of a system's bias as error than remains after correction.
- A forecast reused from its last good answer was shown as freshly working.
- Waiting (maker) orders now count against cash and total exposure.

New
- Sprint style (off by default, asks before switching on): bigger bets while the account is small, $5 learning-bet cap. Same edge and win-chance bar as Balanced.
- tests/engine25.mjs.

# v6.7.0

**Opens like a website, steadier data connections, and weather forecasts that trust the more accurate models more. Nothing here makes the bot profitable, and it was not tested against live Kalshi or live data feeds (the build environment cannot reach them).**

App
- The desktop app now opens the dashboard in your browser like a website (a normal tab at http://localhost:8787), the way the T58 web app does. Chrome or Edge is still used first when installed, so the browser holding your saved account does not change. The old borderless window: start with `--app-window` or set `KQE_APP_WINDOW=1`.

Connections
- Data feeds: a server error (5xx) is retried once; a rate limit (429) once when the server says the wait is 3 s or less. A used-up quota and any other HTTP error are reported at once, as before. All are reads, so a retry can never double anything. Kalshi orders and cancels are unchanged (never re-sent).
- Slow-moving feeds (forecast grids, NWS station lookups and hourly forecasts, past-forecast archive, ESPN history and injuries, Deribit implied-vol history) fall back to their last good answer for a limited time when the source is down. The data-sources table shows them as "stale" with their age, and they are asked again within a minute. Live prices, scoreboards, sportsbook odds and station observations never do this.

Strategy
- Weather: every forecast system (GFS, ECMWF, ICON, AIFS, NBM, HRRR, GEM, UK Met Office, NWS) is now scored against the settled temperature per city and lead time, and the pooled forecast weights each system by that record (more accurate = more say). With few settled days the weights stay near equal; no system can count for more than 2x or less than 0.5x. The forecast's source list shows the weights. Switch: `weather.skillWeights` (on).

Tests
- tests/engine24.mjs (new, 12 tests). engine7, engine9, engine13 and engine22 updated for the retry and browser changes. 385 tests pass on Node 20 and Node 22; self-test 31/31.

Not verified: no live Kalshi, Open-Meteo, NWS, ESPN or exchange access from the build environment. No profit is promised or implied.

# v6.6.1

**Fixes the failing Desktop app build, a sign-up form glitch and two order-safety gaps. Nothing here makes the bot profitable, and it was not tested against live Kalshi or live data feeds.**

Build
- The Desktop app build failed in `tests/engine13.mjs`: the "no browser" test still found the Chrome installed on GitHub's runner, so the result depended on how fast Chrome gave up. The test now switches that lookup off (`KQE_APP_BROWSER=none`) and waits for the result instead of a fixed 2.5 s.

App
- Sign-up screen: the cursor could jump to another box while a field was being filled, ending in "The two passwords do not match".

Money
- Resting (maker) orders: a second order is no longer placed on a market where one is still waiting.
- Activity bets: the pre-order check allowed up to 0.5c of expected loss per contract above your setting. It no longer does. Expect slightly fewer activity bets.

# v6.6.0

**Fixes that stop the bot losing money for no reason, a desktop build that no longer fails twice, and sturdier connections. Nothing here makes the bot profitable, and it was not tested against live Kalshi or live data feeds.**

Money
- Arbitrage: one event can hold ladders for different subjects (both teams' spreads, several players). They were paired as "risk-free" when both legs could lose. Only the same subject is paired now.
- Live arbitrage legs are no longer priced 1c above the price the profit was calculated at.
- The bot could sell positions you placed yourself, and could sell on a research-only or hours-old estimate. It does neither now.
- Weather: a whole-degree-C station reading was treated as an exact F value, giving 0% to outcomes that could still happen.
- Rain: a "last hour" total reported just after midnight no longer decides the new day.
- Snow: "more than 2 inches" now means 2.1 or more (totals are reported in tenths).
- Live sports: extra uncertainty for the scoreboard running behind the game.
- Activity and starter bets no longer include bets the bot expects to lose (saved settings are updated; change it in Settings, "Allowed expected loss per contract"). Expect fewer trades.
- Small bets no longer double up on an event you hold or pass the position/exposure limits; the exploration budget shrinks with a small account.

Connections
- A dropped read (Kalshi or a data feed) is retried. Orders and cancels are never re-sent.
- Private keys pasted with literal \n now load; a clear message if the browser cannot use Ed25519.

Build
- The release job runs only if the apps were built. download-artifact v7.
- Timing-based test waits now poll. A failed test file is retried once alone, and the failing test is shown on the GitHub run page.

# v6.5.0

**Redesigned screens, a 60-second guided tour, trade details that say what the bet was, a historical study on first connection, an adjustable trading pace and fixes to the data-source page. Nothing here makes the bot profitable, and the build environment cannot reach Kalshi.**

Fixed
- Kalshi API showed "Not called yet" while live: the app's Kalshi calls were never recorded in feed health. All clients now share one request record.
- Yahoo Finance showed "Failing: Failed to fetch" on the website: browsers block that site. It now shows grey "not available here"; the desktop app relays it and the Android app calls it directly.
- Data sources page printed "[object Object]" and silently dropped its last three cards (including the Odds API key box).
- Your own bets placed outside the app were counted in the bot's win rate. They are now labelled and left out.
- Positions that Kalshi no longer listed were dropped without a result. They are now looked up and settled.
- Market cards could read "closes in closed".

New
- Home: total profit/loss and account at the top, one status card, Pace (Calm / Steady / Busy / Max) and risk style.
- Trades grouped by day; each opens with the event, the bet, price, fees, result and reason.
- Model accuracy: one verdict per strategy and "said X%, happened Y%". Learning, Backtest, Performance and risk controls rewritten to match.
- Guided tour (replay from the Guide). Sign-in remembers your email on this device only.
- History study (js/deepscan.js): settled markets and their pre-close prices, on first connection and weekly.
- More corroboration: GEM and UK Met Office forecast models added to weather; "Check all now" calls every data source.

Tests
- tests/engine21.mjs (new); ui-smoke now walks the tour, checks that no boxes touch on any tab and opens a trade.

Not verified: no live Kalshi, Yahoo or Open-Meteo access from the build environment. No profit is promised or implied.

# v6.4.0

**The bot no longer sits idle on real markets: an activity floor places a few small, cost-capped bets a day. Nothing here makes the bot profitable, and the build environment still cannot reach Kalshi.**
- **Why it kept not trading (inferred from the code, not confirmed on live Kalshi).** Every small "starter" bet had to have an estimated cost of about 1¢ a contract or less. On a liquid real market, crossing the spread and paying Kalshi's fee already costs about 2–3¢, so a market that just matches its price can never qualify; only a real mispricing does. The simulated exchange plants mispricings, so every test passed while real markets stayed quiet. (The order body itself was re-checked field by field against Kalshi's current Create Order V2 reference — `side` bid/ask, `count` and `price` as strings, `time_in_force`, `self_trade_prevention_type` — and matches.)
- **Activity floor** (`edge.floor`, on by default; Settings → Learning). Spreads `floorPerDay` (4) bets across each UTC day (the n-th is due n/4 of the way through it; any position opened that day counts, so real strategy bets satisfy it too), each at most `floorUsd` ($1.50), on markets a model can price, with a win chance above your minimum, a spread of at most 3¢ and an estimated cost of at most 5¢ a contract. Cheapest first, one per event, spread across categories, two looks required like every other bet. **Hard caps:** at most `floorMaxOpen` (6) open at once, and the day's ESTIMATED expected cost at most the smaller of `floorDailyCostUsd` ($0.50) and `floorDailyCostPct` (1%) of equity — about 25¢ on a $25 account. In Live it needs the session armed. It is the price of staying active; on average it loses a little. Switch it off to trade only on a real edge.
- Bets are tagged `activity` (Trades, order journal, CSV `bet_type`, breakdown "Small activity bets"). The Home / Learning "what the bot is doing" card now explains when the floor is what is trading.
- Arbitrage-basket legs count as one trade for the day's activity count.
- **Tests**: `tests/engine20.mjs` (10 tests: defaults, a full simulated day with no real edge places 3–4 bets on different events spread through the day, off switch, a failed safety rule never qualifies, pacing, the daily cost cap, the open limit, unconfirmed / unarmed-live sends nothing, edge re-checked at the order, tags/CSV/doctor). Added to `npm test`.
- **Not verified / not promised**: no live Kalshi access from the build environment; the floor's behaviour on real order books is untested. No profit is promised or implied. Turning $25 into $50, $100, $1,000 or $500 a day is a target, not something code can guarantee; a bot that trades without an edge loses to fees.

# v6.3.0

**Why the bot was not trading: weather, crypto and index markets never reached the models. They are now fetched by name, skip reasons show real numbers, and every strategy is run end to end in the tests.**
- **Most likely root cause of "Weather 0" and "feeds: not called yet"** (inferred from the screenshots: 3,989 markets scanned is almost exactly 4 pages x 1,000, and Weather was 0; it could not be confirmed against live Kalshi from the build environment). A full scan read at most 4 pages x 1,000 of "everything closing in the next 72 hours". On a busy sports day Kalshi lists far more than that (player props, exact-total brackets), so those pages filled up with sports props and the temperature / rain / snow / crypto / index / league-game series, the only ones with a real model, were never in the scan. The Markets page showed Weather 0, Sports 756, the weather data feeds said "not called yet", and every market the bot did price lost to fees. Now `js/scanplan.js` lists the model-backed series (from Kalshi's own series list, a per-category request if that list is unavailable, or a built-in seed list as the last resort) and `Engine.addPriorityMarkets` fetches each one directly (`GET /markets?series_ticker=...&status=open`) on every full scan and merges what the general sweep missed. A failing series is counted and skipped; a series with no open markets is not re-asked for 30 minutes. Switch: `scan.prioritySeries` (default on), `priorityMax` (160 series), `priorityPages` (2). The general sweep now reads 6 pages (was 4). Settings migrate to version 5.
- **Skip reasons are readable.** "edge -#c < #c (800)" was the reason text with its numbers replaced by "#" so that it could be counted. Reasons are now grouped by kind and show the real limits and the closest market ("Edge after fees below the 4c minimum (closest: -0.8c)").
- **"Closest to a trade right now"** on Home and Learning: the five markets nearest to passing, with their edge, win chance and what still blocks each.
- **Learning page** now says how many series were fetched by name and how many markets that added.
- **Quick Learn no longer reports a normal 404 as a problem.** A 404 from Kalshi's historical archive just means a market has not been archived yet (every recently settled market). It is no longer counted as a failure or toward the circuit breaker.
- **Simulated exchange** now answers `GET /series` (bulk, with category) and `GET /markets?series_ticker=&status=open`, like Kalshi.
- **Tests**: `tests/engine18.mjs` (12 tests: the flooded-pages regression with the fix on and off, series-list outage fallback, one failing series, 30-minute empty-series memory, settings migration, reason summaries, closest-to-trading, archive 404) and `tests/engine19.mjs` (17 tests: each of the 14 strategy switches run alone end to end with auto-trade on, books consistent, sensible probabilities; all strategies together place and fill practice orders; the in-app Self-test passes every check). Both are in `npm test`.
- **Not verified**: the build environment cannot reach Kalshi, so all of this ran against the simulated exchange. Kalshi's documented `GET /markets` and `GET /series` parameters were re-read and used as documented (series_ticker with status=open; no close-time filter combined with a status). What this does NOT change: a bot only trades when the model beats the market price by more than fees, and the held-out check in your screenshots (n=106, ROI -9.9%) says the current settings do not yet. No profit is promised.

# v6.2.0

**One-tap Autopilot, Quick Learn that works on short-lived markets, probe and starter bets so trading starts without waiting, and a trade ledger that shows where the money came from.**
- **Root cause of "0 settled events".** Quick Learn read prices at fixed 2 / 6 / 24 hours before close. Many Kalshi markets (esports, in-game sports) live under an hour, so no price existed at those points and nothing was scored. Horizons now follow each market's own lifetime and use 1-minute candles for short markets (`pickHorizons`, `candlePeriod`). A circuit breaker stops a failing candle endpoint from stalling the whole run.
- **Continuous learning.** Every market the bot priced that later settles teaches the market-calibration table. A light Quick Learn top-up runs every 20 minutes between the full replays.
- **Exploration that actually fires.** The repeat-look confirmation counter was only kept for full-size bets, so exploration candidates never confirmed. Fixed. New probe bets (judged with a looser margin) and starter bets (only while the bot has fewer than 30 settled trades of its own) are tiny, capped, tagged `explore`, tracked per group (strategy, category, side), grown when a group earns, and dropped when it loses. Starter bets cost a little in expectation by design and switch off after 30 settled trades.
- **Autopilot card (Home and Research → Learning).** One button runs connect (live only), start, auto-trade on, and Quick Learn now, with a progress bar and the current stage in plain words.
- **Research → Learning** now shows what the price table learned (price band, how often YES really happened, the gap, confidence) and which bet groups are earning.
- **Trades**: new "Where the profit and loss comes from" breakdown by kind of bet, strategy and category; exploration bets are labelled in the trade card, detail sheet and CSV (`bet_type`).
- Settings migrate to version 4 (new defaults only; your choices are kept).
- Tests: `tests/engine17.mjs` (16 tests) added to `npm test`; the full suite is 303 tests plus selftest, all browser suites and the desktop build.
- **Not verified**: the build environment cannot reach Kalshi, so all of this ran against simulators and a fake exchange shaped like the real API. No profit is promised; real edges after fees are small. Start in Paper or with practice money first.

# v6.1.0

**Quick Learn now actually learns on real Kalshi data, the bot places small exploration bets so it can start earning evidence right away, and every order — including refused ones — is recorded.**
- **Why Quick Learn "did nothing" before.** It depended on the last market scan to know which markets to read, hid its errors, and its price lookup broke on Kalshi's real (sparse, empty-book) candlesticks. Now it discovers settled markets exchange-wide (`GET /markets?status=settled`, plus the historical archive), works with no prior scan, walks back through sparse candles (or falls back to trade prices, flagged approximate), and reports each stage: markets found, read, prices from where, rows added, and what failed — shown on Research → Learning.
- **Market-calibration model (Kalshi-only)**: learns from settled Kalshi markets how far each price band / hours-to-close / category deviates from the price (favorite–longshot bias), with hierarchical shrinkage. Needs no outside feed, so a settled-events scorecard (the 30-event bar) fills within one Quick Learn even if weather/crypto feeds are unreachable. It is scored walk-forward (every market priced only from earlier-closing markets) and is **research-only until it beats the raw market price out of sample**.
- **Exploration bets** (Settings → Learning / `edge.explore*`): tiny bets (default $1.50) that clear every rule except the full edge bar while the conservative edge after fees is still positive. Hard limits: 6 open, $8 per day, 2 per scan, one per event, and a strategy whose exploration bets have lost (≥10 settled, ROI below −20%) stops exploring. Live exploration only when armed. Tagged `explore` everywhere. They exist to gather settled evidence faster; they are not guaranteed to be profitable.
- **Order journal**: every order attempt (filled, resting, refused, with the reason) is saved (last 1,500) and shown under Trades → Order journal with CSV export. Finished trades with bet, fees, outcome and P&L stay on All trades.
- **"What the bot is doing" card** (Home and Research → Learning): stage (stopped / scanning / learning / ready / blocked / trading), a checklist from Start → Scan → Learn → Auto-trade → Arm → First trade, one button per missing step, and plain-language blockers (kill switch, day halt, pause, auto-trade off, not armed, Quick Learn problems, last refused order, most common reasons markets are skipped).
- Quick Learn runs immediately when the bot starts (then every 2 hours, retrying after 15 minutes if it found nothing) and right after arming live trading.
- Settings migrated to version 3 (new defaults only; your choices are kept).
- Tests: `tests/engine16.mjs` (14 tests: sparse/null candles, trade-price fallback, no look-ahead in the calibration walk-forward, Quick Learn with no prior scan and on real-shaped data, failures reported, exploration budgets, journal persistence, doctor, and fresh engine → Quick Learn → armed practice account → orders placed); 287 unit tests + 31 selftest + all browser suites pass.
- **Not verified**: the sandbox this was built in cannot reach Kalshi, Open-Meteo or Coinbase, so live behavior was tested only against the simulator (with a wrapper that makes its answers sparse like the real API). Nothing here can promise profit.

# v6.0.0

**The bot learns in minutes, trades sooner with small capped real bets, covers Elections / Economics / Culture / Tech & Science / World, and your phone shows the live account.**
- **Why the scorecards stayed at 0.** Several things compounded: (1) a prediction was only logged when a market had an executable side, so many priced markets were never recorded; (2) the settlement checker took the first 300 tickers each pass, so markets that had closed but not yet settled blocked everything behind them; markets moved to Kalshi's historical archive were never found; (3) the prediction log was never trimmed; (4) unproven strategies could only paper-trade, so nothing built a record fast. The "Logged" column in Model accuracy actually showed *settled* predictions. All fixed — and the app now shows you, per strategy, exactly where markets drop out.
- **Quick Learn** (`js/quicklearn.js`): after the first scan and every 6 hours, replays the weather and crypto models on the last 21 days of settled Kalshi markets (weather: archived forecasts with bias fitted only on earlier days; crypto: hourly prices before each snapshot, EWMA volatility, fat tails), mines price-pattern rules walk-forward, and fills the scorecards — replays are tagged and never duplicated. The gate's profit test can use replayed trades when there are too few paper trades.
- **Settlement checker**: round-robin with a 10-minute recheck per market (up to 1,000 per pass), falls back to `/historical/markets/{ticker}`, settles the proving-ground book too, and refreshes trust after every resolution. Settled-market queries now use `min_settled_ts`/`max_settled_ts`.
- **Learning bets**: in Live, an unproven strategy can place real bets that clear the full edge test, capped at $2 each and 4 open (Settings → Learning). Tagged "learning bet" everywhere.
- **Auto-tune**: every 3 hours re-picks the minimum edge (2–10¢) and confidence margin, applied only if the held-out half of settled history confirms it (n ≥ 20, ROI > 0, t ≥ 1).
- **New categories**: Kalshi's own series category (one `GET /series` call a day) routes markets to Elections, Politics, Economics, Culture, Tech & Science and World. `js/models/events.js` prices them from the same question on Polymarket only when that market has ≥ $20k volume and the wording matches closely, with a news-burst guard; otherwise no opinion. A long-horizon scan (45 days) picks up these slower markets.
- **Phone watch mode** (`js/mirror.js`, `js/mirrorui.js`, desktop `/desktop/api/mirror`): the trading device publishes an AES-GCM snapshot sealed with the account key; your phone shows balance, today, open bets and finished trades, and can Pause / Resume / Stop (sealed, fresh-only, applied once) or Take over live trading.
- **Trade records**: every trade shows bet size, fees, paid back, the market's final outcome (YES/NO), how it ended, whether it was a learning bet, and the market close time; CSV adds `market_result` and `bet_type`.
- **Navigation**: sidebar is Home · Markets · Trades · Bots · Learning · Settings (+ Guide). Learning holds the live learning panel, the 12-metric Scorecard and Data sources. Settings: each sidebar item opens its own page (new **Learning** page), search still covers everything; old links still work.
- **Guide redesigned**: a four-step "how it works", topic cards in five groups, and a calm reading view with Previous/Next. New sections: "How the bot learns (and how fast)", watching from your phone, the new categories.
- **Correction**: in an earlier note I said the Strategy Lab's settled-market query used a filter Kalshi rejects. In fact no caller passed those close-time filters, so it was a latent bug, not an active one; it is fixed anyway.
- **Tests**: `tests/engine14.mjs` (classification, events model, Quick Learn replays without look-ahead, end-to-end Quick Learn, resolver round-robin + archive, gate replay, auto-tune noise rejection, funnel) and `tests/engine15.mjs` (mirror crypto, commands, desktop relay, snapshot + trade records). 273 unit tests in 15 files, 31 self-test checks and 5 browser suites pass.

# v5.1.0

**The desktop app now opens from a double-click on every computer (incl. Chromebook Linux), never fails silently, and a setup guide follows you on every page.**
- **Fixed: Linux app would not open.** When no Chrome/Chromium was installed inside Linux (normal on a Chromebook and on minimal Linux), the program tried `xdg-open`; if that command did not exist, Node raised an unhandled error a split second after start and the app closed — with no window to show why. Every program the app starts now goes through `trySpawn` (`desktop/lib/os.mjs`), which reports a failure instead of crashing, and the app tries every way the computer has to open a page (Chrome/Edge app window → ChromeOS's Chrome via garcon → `$BROWSER` → xdg-open → gio → sensible-browser → x-www-browser → Firefox/Chromium) before telling you the address to open.
- **Installed copy is verified.** The first start installs the app and hands over to the installed copy; if that copy does not answer within 20 s, the app keeps running from the download folder instead of quitting.
- **Chromebook support:** detects ChromeOS Linux, listens on a port ChromeOS forwards to Chrome's `localhost` (8080, then 8000, 8888…) so the account encryption works, accepts requests from ChromeOS's bridge (100.115.92.x) as "this computer" (no https redirect, Quit/Install work), never mistakes that bridge for a Tailscale address, and — if Chrome lands on `penguin.linux.test` — shows a one-click "Open on localhost" fix with the port-forwarding steps.
- **Never silent:** every start is logged (`~/.config/kalshi-quant/kalshi-quant.log`, `%APPDATA%\KalshiQuant\…`, `~/Library/Application Support/KalshiQuant/…`); a start problem opens a "could not start" page with numbered fixes in the browser; a stray background error is logged instead of killing the app.
- **`start-kalshi-quant.sh`** restores the executable mark (some unzip tools drop it), checks you have the right zip for your CPU, and explains failures. The app-menu shortcut gets `Path=`, and the GNOME desktop icon is marked trusted.
- **Setup guide strip** on every page (Paper/Live) until live trading works: "Setup · step 3 of 6: Connect your Kalshi key → [Connect]", with "All steps" and "Hide". In Live it steps aside for the live banner's own fix buttons.
- **CI:** each Linux build is started on a bare Debian 12 (the Chromebook Linux base, no browser) the way a double-click starts it — install, hand-over, serve — before it can be released. All workflows moved off the deprecated Node 20 action versions (checkout/setup-node v5, setup-java v5, upload/download-artifact v6, cache v5).
- **Tests:** `tests/engine13.mjs` (13): missing-program survival (and proof that Node would crash without it), opener fall-through, app window, Chromebook opener/port/bridge, penguin fix, fatal page, start from source with NO browser command, starter script on a non-executable binary, Linux shortcut, workflow checks. 258 unit tests in 13 files, 31 self-test checks and 5 browser suites pass.
- Kalshi API re-checked against the current docs (Create Order V2 `POST /portfolio/events/orders`, Cancel V2 `DELETE /portfolio/events/orders/{id}?market_ticker=`, fixed-point price/count strings, `external-api.kalshi.com` hosts): the client already matches.

# v5.0.0

**A desktop app for Windows, macOS and Linux that holds your Kalshi key and serves your phone — and every error now tells you how to fix it.**
- **Desktop app** (`desktop/`): one double-click program (Node 22 single-executable, no install of Node needed) that serves the app, calls Kalshi itself (signed requests work — no relay, no Android app), keeps an encrypted mirror of your account, installs itself with a shortcut, and opens in its own window. Built and smoke-tested per system by `.github/workflows/desktop.yml` (Windows, macOS Apple Silicon + Intel, Linux x64 + ARM64), published to the `desktop-app` release without disturbing the APK's `latest` link.
- **Phone, two ways:** QR codes for the same Wi-Fi and for Tailscale (with `tailscale serve` for a trusted address when available). The program makes its own HTTPS certificate so encryption and key signing work in phone browsers. Sign in with the same email + password and the account and key come over.
- **One live device at a time:** a lease (15 s heartbeat) stops the computer and phone from both sending live orders; the other device is told and gets *Take over*. A phone arriving through `tailscale serve` is never treated as the computer.
- **"How to fix" everywhere** (`js/fixit.js`, `js/fixui.js`): every red notice, failed check, page crash and start-up error opens a sheet with what happened, numbered steps for your system (clock, wrong key, PEM, blocked network, firewall, rate limits, kill switch, storage, sync, offline…) and a button that goes to the right screen.
- **Guidance:** Settings → *Desktop app & phone*, a phone card on Home, a *Get the desktop app* button, new manual sections ("Desktop app & phone", "When something goes wrong").
- **Tests:** `tests/engine12.mjs` (23, in `npm test`: server, relay, engine through the relay, lease, guards, certificate, phone page, account mirror end to end, password change, Tailscale, QR, fix rules) and `tests/ui-desktop.mjs` (headless Chrome: computer + phone, same account, key comes over, live take-over, QR codes, fix sheet). `tests/ui-persist.mjs` no longer needs 3 demo trades in 4 minutes (the simulated world is clock-dependent; it failed on the old code at some hours) — one trade proves persistence. 245 unit tests in 12 files, 31 self-test checks and 5 browser tests pass.

# v4.9.0

**It just works: one guided screen to live trading, arming that survives a refresh, automatic reconnect, "trade now".**
- **Why it wasn't trading.** In Live mode every strategy had to pass a statistical gate (weeks of settled paper results) before it could send a real order; a new account has none, so every bet went to the paper "proving ground" and the real account sat idle. There is now a clear choice when you arm: **Trade now** (every strategy can place real orders right away — unproven ones bet small; Turbo lets a $15 account place whole-contract bets) or **Prove it first** (the old behaviour). Settings → Order execution → "Prove strategies before real money" switches it later. Runner: `KQE_TRADE_NOW=1`.
- **Arming is remembered.** It used to be wiped on every refresh by design. Now it is saved per account and restored after a refresh / app restart — but only after Kalshi has answered with your balance (no blind re-arm). Switching to Paper or pressing Disarm forgets it.
- **Reconnect on its own.** On every start, when the app comes back to the foreground (after 20 s+), and when the phone gets signal back, the app reloads your key from the encrypted vault, tests Kalshi, re-arms and keeps the bot running. Every "Test connection" button does the same on demand (top banner, Settings → Account, Trades → Live & risk controls, the go-live sheet).
- **Guided go-live sheet** (`js/golive.js`): account → app/relay → key → connection (shows your balance) → arm → bot running, each step with its own button. Opens automatically when you pick Live, from the banner ("Live, not armed — Arm now"), from Home, and from Trades. One tick-box + one button arms, turns on auto-trade and starts the bot. The old "type ARM LIVE" box is gone.
- **Home** shows a readiness card in Live (or a "Trade real money" shortcut once you have an account); the live banner shows balance, order cap and whether it is trading, or a plain-words error with a Test connection button.
- **Stays signed in in the Android app** (the session is always kept on the phone), and the wizard ends in the go-live sheet instead of "press ARM on the Trades page".
- **Reset to default** button at the top of Settings: every slider and limit back to default; account, key, mode, arming, paper balance, alerts and learned calibration are kept. (The old "Restore" reset everything, including your connection.)
- **Tests**: `tests/engine11.mjs` (9, in `npm test`: saved arming, reset, connection errors, a $15 live account places real orders on the simulated exchange with Trade now and none with Prove first, kill switch still wins, runner flag) and `tests/ui-golive.mjs` (headless Chrome, phone size, Android app against a simulated Kalshi with $15.01: create account → connect → one-tap arm → reload re-arms → every page → connection lost/restored → reset to default → Paper disarms). 222 unit tests + 31 self-test checks + four headless-browser suites pass.

**What this does NOT claim**: nothing here makes a strategy profitable. "Trade now" means real money is used by models that have not yet shown an edge on live markets; you can lose the balance. Every existing limit (per-order cap, daily-loss stop, drawdown kill switch, confirmation scans, edge after fees) still applies. Live behaviour against the real Kalshi API was not reachable from the build sandbox.

# v4.8.0

**Connecting from your phone, fixed — plus an installable Android app and a phone-first redesign.**
- **Why "Connect Kalshi" failed with a valid key.** Kalshi answers public prices to any web page (so "public markets" passed), but it does not let a web page send *signed* requests — balance, positions, orders. The browser blocks them before they leave the phone, which the old test reported as "Could not connect (2 requests failed)". Nothing in a website can switch that off.
- **Android app (new, `app/`, `.github/workflows/android.yml`).** The same dashboard packaged as a real app (Capacitor 7). Requests go through the phone's native HTTP stack, so signed Kalshi requests work with **just your API key — no relay, no other account**. GitHub builds the APK on every push and publishes it as the latest release (`…/releases/latest/download/KalshiQuant.apk`); unit tests must pass first. Every build uses the same signing key, so updates install over the old app and keep your account, key and trades. The screen stays on while the app is open so the bot keeps scanning. In the app a relay address is ignored: it always calls Kalshi directly.
- **The wizard now diagnoses the failure** (`js/platform.js`): *blocked* (public works, signed blocked → "Your key is fine — this web browser is the blocker", **Download the app** first, paper trading still allowed, live option explains why it needs the app), *offline*, *wrong key* (401 → says the key is wrong), *paused*. No developer jargon.
- **Optional relay for the website** (`worker/cors-proxy.js`): health check (`/health`) the app verifies before saving, `Date` exposed for the clock check, forwards only Kalshi API paths and only the signing headers, clear 502 when Kalshi is unreachable. Settings → Connection has one-tap "copy relay code".
- **Installable website**: web-app manifest, icons, service worker (network-first for the app's own files; never touches Kalshi or data feeds), so Chrome offers **Install app / Add to Home screen**.
- **Phone layout** (`css/app.css`): dialogs are bottom sheets that always fit the screen (the Connect popup was wider than the phone and cut off on the right), compact "Step 4 of 5" header instead of a wrapping five-label stepper, sticky wizard buttons, no page scroll behind a sheet, 16px inputs (no zoom-on-focus), 44px touch targets, at most three short notices at a time (tap to dismiss), home balance shown as a Today / Profit / Cash strip, account and connection cards keep the icon beside the text.
- **Fixes**: two end-to-end tests passed or failed depending on the time of day they ran (the mock weather market was built from the current clock) — the mock now pins its clock, so results are identical at any hour. The desktop sign-in UI test could time out on a slow machine, and a crashed UI test left its web server running so the next run tested stale files; both fixed. Diagnostics show the balance as dollars and the history check in words.
- **Tests**: `tests/engine10.mjs` (14) in `npm test`; `tests/ui-connect.mjs` (headless Chrome at phone size: website blocked / app connected / app with a rejected key, and that the sheet fits the screen) in `npm run ui-test`. 213 unit tests + 31 self-test checks + three headless-browser suites pass.

**What this does NOT claim**: the build sandbox cannot reach Kalshi or build an APK (no Android SDK), so the APK build runs for the first time on GitHub Actions and the live connection is confirmed by the wizard on your phone. The browser-block diagnosis matches the screenshot exactly (public requests pass, signed ones fail at the network level). No profit is promised.

# v4.7.0

**More independent, correlated data — and a field-by-field check of the Kalshi integration against the current API reference.**
- **Weather: two more forecast systems.** NOAA's **National Blend of Models** (the calibrated blend NWS forecasters start from, updated hourly) and **HRRR** (3 km, updated hourly — the strongest same-day US system) now vote on every daily high/low alongside the four ensembles and the NWS forecast. Each carries its own learned per-city bias (the same tracker as the ensembles), so a system that runs warm in Denver is corrected there. A system must cover ≥90% of the hours it is asked about **and** reach the end of the NWS climate day; HRRR's 18–48 h horizon often stops before tomorrow's afternoon, and a "maximum" of a truncated window would be biased low, so it sits those days out. Settings: `weather.deterministicModels` (`[]` turns them off). Rejected model names fall back to known aliases, same rule as the ensembles; Diagnostics tests each system separately.
- **Crypto: six of the seven settlement-index venues.** Kalshi's crypto markets settle on the CME CF Bitcoin Real Time Index (BRTI). Its constituents are Coinbase, Kraken, Bitstamp, Gemini, LMAX Digital, Bullish and Crypto.com (itBit was suspended in July 2026). The spot consensus now adds **Crypto.com** and **Bullish** to the existing four (LMAX has no public feed). Both are optional voters: an unreadable answer is dropped and backed off for 10 min, and a wrong price is out-voted by the existing 0.5% median rule, so neither can block or skew trading. Diagnostics now show the price, the venues that answered and their spread.
- **Kalshi API audit (docs.kalshi.com, Dec 2026)** — no code changes were needed; every shape is now pinned by a test so a regression is caught: V2 create-order body (`side` bid/ask on the YES leg, fixed-point `count`/`price` strings, `time_in_force`, `self_trade_prevention_type`; `reduce_only` only with IOC, `expiration_time` only with GTC), V2 cancel with `market_ticker` (required for shard auto-routing), `external-api` hosts, `orderbook_fp` dollar levels, market `_dollars`/`_fp` fields and the `active` status, positions with no `side` field (sign of `position_fp`), fills/orders read from `count_fp`/`fill_count_fp` and both prices (the deprecated `side`/`action` fields are never relied on), balance `balance_dollars`, deposits/withdrawals `amount_cents`/`status: applied`, fee model (0.07 taker, 0.0175 maker on designated series, 0.035 combo maker, per-series multiplier).
- **Demo world** now simulates Kraken, Bitstamp, Gemini, Crypto.com, Bullish and NBM/HRRR (HRRR with a truncated horizon), so the full consensus and the coverage rule run end to end offline.
- **Tests**: `tests/engine9.mjs` (14) in `npm test`. 199 unit tests + 31 self-test checks + both headless-browser UI tests pass.

**What this does NOT claim**: the build sandbox cannot reach Kalshi, Open-Meteo or the exchanges, so the live answers of the new feeds are unverified (they fail closed and show up in Diagnostics). More sources improve forecast inputs; they are not evidence of live profit. Simulator P&L is not evidence of edge.

# v4.6.0

**Nothing resets on refresh any more, and signing back in works.** Bugs behind the report "every refresh wipes my trades, history and learning, and I have trouble logging back in":
- **Demo mode ran on a throw-away in-memory store** ("never persisted"), and its settings (e.g. a $25 bankroll) were never saved. Demo now has its own saved store and settings **per account** (`<account>.demo`, separate from paper/live, so simulated results never count toward the live gate). Its practice "live" book is not restored, because the simulated exchange behind it is rebuilt on every load.
- **The app always reopened in Paper mode**: the last mode was written to storage but never read. It now reopens in the mode you left (Live is selected again but never re-armed) and resumes running if it was running — Demo included.
- **Up to 20 s of trades could be lost** on refresh/close: every fill, sell and settlement is now saved within a moment, and everything is flushed when the page is hidden or closed. The app also asks the browser to keep its storage (`navigator.storage.persist`).
- **Sign-in**: "Keep me signed in" is now offered on Create account too and is on by default, so reopening the app or a new tab does not ask again. An email that is not in this browser gets its own message (accounts live in the browser that created them — a different browser, private tab, home-screen app or web address has separate storage) instead of "email or password incorrect". Password boxes never auto-capitalise/auto-correct while shown, and a stray trailing space from a keyboard or password manager is tolerated.
- **Tests**: `tests/engine8.mjs` (12) in `npm test`; `tests/ui-persist.mjs` (headless Chrome: create account → $25 demo trades → refresh → new tab → sign out and back in, same trades/learning/settings) in `npm run ui-test`. 185 unit tests + 31 self-test checks pass on Node 20 and 22.

**What this does NOT claim**: nothing here changes risk limits, sizing or any model. The build sandbox cannot reach Kalshi or the data feeds. Demo results are simulator output (the simulator plants mispricings on purpose so the detector has something to find) and are not evidence of live edge.

# v4.5.0

**Audit round: bugs found by reading every order, data and deploy path, each with a regression test (`tests/engine7.mjs`, 14 tests).**
- **Wrong exchange by typo**: an unknown `KALSHI_ENV` (e.g. `production`) used to fall through to the real-money host. The runner now refuses it, and live mode refuses to start unless `KALSHI_ENV` is set to `demo` or `prod` on purpose. `deploy/fly.toml` told you to set `KQE_ENV`, which nothing reads; it now says `KALSHI_ENV`. A test checks that every `KQE_*`/`KALSHI_*` name in the deploy files is one the runner reads.
- **Order endpoint fallback**: the V2 → legacy fallback fired on any 404, including real "market not found" answers. It now falls back only when the route itself is missing (405/501, or a 404 with no error code), and a 410 from the legacy endpoint resets the cached choice.
- **Sports matching**: a series ticker's date no longer matches a game on a different day; "Texas" no longer matches Texas Tech; the YES side is chosen by the longest team-name match.
- **Open-Meteo model names**: if a model ID is rejected, the engine tries known aliases and remembers the one that works; Diagnostics now reports each ensemble model separately, so a bad ID shows up as one red line instead of silent weather misses.
- **Order-blocking crash**: a model whose explanation text hit a missing field could throw inside order placement. The explanation is now wrapped; the order goes through regardless.
- **Edge Map**: when the realism circuit shrinks a family to under half size, the "why" text says how much of the edge is actually being used.
- **`npm test` runs the seven test files in parallel** (`tests/all.mjs`, ~4 min on 2 cores instead of ~6+); `npm run test:serial` keeps the old one-after-another behavior.

**What this does NOT claim**: the build sandbox cannot reach Kalshi or the live data feeds. Nothing here changes risk limits or sizing; the demo's per-category results are simulator output, not evidence of live edge.

# v4.4.0

**Order and fill accuracy (what the bot believes it owns = what Kalshi says it owns).** Fills are now read from Kalshi's explicit fills ledger (YES and NO price, fee, count per fill) instead of inferring them from order objects whose cost fields do not say which side they quote; the fallback chain never books a zero fee. A POST that times out or returns 5xx is **never retried** (a retry could double-fill); the outcome is reconciled from the exchange instead, and any resting order of ours (`kqe-` client id) that the bot is not tracking is cancelled, while orders you placed by hand are left alone. Every attempt is signed afresh, and requests time out instead of hanging.
**Account management**: deposits and withdrawals are read from Kalshi and shift the start/peak/day baselines, so withdrawing profit can no longer look like a drawdown and trip the persistent kill switch; the bot's cash is audited against Kalshi's balance (with a guard for settlement payouts still in flight); positions Kalshi lists after the bot already settled them are not re-adopted; scalar markets are never traded; sizing has a final hard guard (never more than cash or the per-order cap); milestone alerts at $50 / $100 / $250 / $1k …
**24/7**: watchdog (restarts a hung runner), dead-man heartbeat (`KQE_HEARTBEAT_URL`), constant-time status-token check, `--verify-orders` (demo-only order round trip), `deploy/fly.toml`, a rewritten always-on guide with a pre-flight checklist. `npm run growth` prints honest compounding arithmetic.
**Bugs found by the new tests**: the reconcile audit used `snapshot()` before updating cash, which pushed the peak back up and undid the withdrawal adjustment (a 50% withdrawal tripped the kill switch); the simulator returned `NaN` average prices on the V2 create response.
**Tests**: 19 new in `tests/engine6.mjs`, wired into `npm test`.
**What this does NOT claim**: the build sandbox cannot reach Kalshi, so request/response shapes are verified against the published API docs and the simulator only — run the pre-flight steps on the demo environment first. No profit is promised; $500/day needs a bankroll of roughly $25k-$50k at a sustainable return.

# v4.3.0

**Probabilities are calibrated per slice.** `js/calibrator.js` learns a correction for every model from its own settled predictions — per model, city/coin/league, market type and hours-to-settlement — falling back through coarser slices; used only if it beats the raw probability on held-out markets, faded in by sample size, identity with no data. Saved and refit hourly; the learned trust now scores the calibrated probability.
**Sports**: hierarchical (partial-pooling) team-strength ratings, Elo with margin of victory, injury / starting-pitcher adjustments (applied only to the strength models — the book already prices them), and live Monte-Carlo game simulations (basketball, hockey, football, baseball; exact tennis DP), pooled with stacking weights learned per league. New: tennis (ESPN scoreboard) and esports (PandaScore, your own free key).
**Weather**: per-system bias tracking, uncertainty from hours-to-the-daily-extreme (24 h ≠ 6 h), disagreement and forecast-revision penalties, nowcast from station readings, settlement against the NWS **climate day (local standard time)**; snowfall is its own model. **Crypto / finance**: independent volatility forecasters scored against realised vol, tails fitted from data.
**Politics & public events** (`js/models/politics.js`): Federal Register executive-order counts, VoteHub approval and race polls, GovTrack bill status, Polymarket cross-check; research-only without an official or independent source. **Signals** (`js/signals.js`): price-jump / stale-quote detection, news velocity, fact extraction and source-reliability scoring; delays and shrinks bets, never sets a probability.
**Research page + `npm run research`**: the twelve metrics (Brier Skill Score … Opportunity Capture), each with its sample size. **Accounts**: optional zero-knowledge cross-device sync (`worker/account-sync.js`, `js/sync.js`) — same email + password on every device; the server holds only the encrypted vault.
**Fixes found on the way**: `partialPool` re-weighted its own moment estimate and collapsed between-group variance to zero (ratings would have been shrunk to nothing); time-zone formatters were rebuilt on every call (self-test 26 s → 8 s).
**Tests**: 28 new in `tests/engine5.mjs`; the self-test now also runs the politics, snow and tennis bots and the research metrics on the simulated exchange (31 checks).
**What this does NOT claim**: no profit is promised or implied. The build sandbox could not reach Kalshi or any data feed, so every new feed's live shape is unverified; they fail closed. New families start on probation size and earn more only by beating the market on settled results.

# v4.2.0

**Turbo rebuilt (it was making small accounts trade worse).** v4.1 Turbo lowered the minimum edge, made bets 4–6× bigger, loosened daily-loss and drawdown limits, ranked bets 3× by speed and sold positions early to chase faster ones — all at once, on exactly the trades whose edge is least certain. The repo's own `sizing-sim` showed it ending below start in 20–28% of runs when only half the model's edge was real, and hitting the kill switch in ~30% of runs when there was none. Turbo now does only what a small account needs: a small whole-contract **lot floor** (scaled by how much each strategy has earned), tiny orders allowed (the exact-fee check still guards them), and loss limits tied to the lot. It no longer lowers the edge bar, raises Kelly, adds bets per scan, ranks hard by speed (now a ±33% tie-breaker) or sells early (`exec.recycle` is opt-in, default off).
**Realised-edge feedback** (`js/realism.js`, all styles, Turbo on or off): the bot compares what its settled trades earned with what the model predicted. Kelly is computed on the share of the claimed edge that has actually shown up (marginal edges that no longer cover the fee disappear; strong ones stay). A model family that is both losing money and significantly worse than predicted (≥12 settled trades, z ≤ −1.75) is **stood down** for 12 h, then restarts at half size on a clean slate. Persisted across restarts; shown on the Edge Map.
**Edge-claim cap**: a model may not claim more than 30 points over the market (45 once proven). **Two looks**: a bet must look tradeable on two scans ≥10 s apart with a steady price before an order is sent.
**Crypto data**: spot price is now the median of Coinbase, Kraken, Bitstamp and Gemini (whichever answer), mirroring the composite index Kalshi settles on; a venue that is off by >0.5% is out-voted and, if the venues disagree by >0.4%, the bot refuses to trade crypto until they agree. Optional venues are back-off cached and never turn the health table red.
**Sizing**: first-contract rounding for small accounts (only in Turbo, only when every cap has room). **Settings migration** (`migrateSettings`, settings version 2): v4.1 saved `exec.recycle = true` into every browser profile and exported `bot.config.json`, so a changed default would never have reached an existing user; saved settings and config files from before v4.2 now get early selling switched off (re-enable it deliberately if you want it).
**Tests**: 18 new in `tests/engine4.mjs` (realism, breaker + restart, edge cap, venue consensus, confirmation, settings migration, engine wiring, and a sizing-simulation guard-rail); 6 Turbo tests in `tests/engine3.mjs` rewritten for the new rules; one pipeline test sets `exec.confirmScans = 1`. `npm run sizing-sim` now compares off / v4.1 / v4.2 on identical bets (`scripts/sim-lib.mjs`).
**What this does NOT claim**: nothing here shows the bot is profitable in live markets — the build sandbox cannot reach Kalshi or the data feeds, so live API shapes (including Bitstamp/Gemini) are unverified. The simulator is a stress test of sizing, and v4.2 earns less than v4.1 when the model's edge is real (that is the price of losing far less when it is not).

# v4.1.0

**Small-account Turbo**: at a balance of $100 or less (fades out by $125) the bot widens size and exposure caps, accepts a smaller edge, ranks bets by payout speed and recycles capital from slow positions. Settings: Auto / Always / Off and a threshold. Values chosen with `scripts/sizing-sim.mjs` (a simulation under stated assumptions, not a profit claim).
**Accuracy**: exact cent-rounded fee in order sizing; Kalshi's ~60 s crypto settle-average modelled; per-city/coin/league/index trust (sub-niche learning); ECMWF AIFS added to weather ensembles.
**New market family**: S&P 500, Nasdaq-100, Dow, WTI and gold (Yahoo Finance + implied-vol indices, trading-hours variance, Student-t). Runner only (browsers cannot reach the feed). Live tickers unverified from the build sandbox.
**24/7**: `.github/workflows/bot.yml` (opt-in, paper by default, state kept in the Actions cache), `bot.config.json` export from Settings, `--minutes` time box, `docs/ALWAYS-ON.md`, `.gitignore`, `.env.example`, `.nojekyll`.
**Tests**: 26 new tests in `tests/engine3.mjs` (Turbo, fee sizing, sub-niche, finance, recycling, runner lifecycle, workflow hygiene).

# v4.0.0

**Live trading fixed**: Kalshi retired `POST /portfolio/orders` (June 2026). Orders now use V2 `POST /portfolio/events/orders`, price-grid snapping, fixed-point fields, authoritative fills from GET order, V2 cancel, position/balance reconciliation, exchange-status and clock gates, daily deployment cap. Headless runner now actually arms live mode (it never did).
**Engine**: Edge Map niche sizing, cluster caps, drawdown throttle, streak pause, shadow "proving ground" for unproven models in live mode (the statistical gate previously could never pass in live mode), kill switch cancels live orders, rules-text weather-station verification, auto weather calibration, rain markets, Deribit implied vol, sportsbook consensus (Odds API), more coins.
**Accounts**: email + password, PBKDF2-600k + AES-GCM vault, per-account data, backup/restore, change/delete. Plaintext key storage removed.
**UI**: "Obsidian & Champagne" redesign (dark/light), sign-in, Kalshi connect wizard with practice-order test, Sources page, provenance in market sheets, Edge Map, in-app Guide, phone alerts.
**Ops**: `cli/run.mjs` (--check, health endpoint, heartbeat, webhooks), `npm run setup`, Dockerfile, compose, systemd, pm2, `.env.example`.
**Docs/tests**: `docs/USER-MANUAL.md` generated from `js/manual.js`; 27 new tests in `tests/engine2.mjs`.
New files: `js/{accounts,authui,accountui,connect,alerts,niche,provenance,datapages,manual}.js js/models/rain.js css/luxe.css tests/engine2.mjs scripts/{setup,build-manual}.mjs deploy/* docs/USER-MANUAL.md`

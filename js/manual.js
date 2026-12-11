// manual.js — the user manual, written once. The in-app Guide renders it; `npm run manual` writes docs/USER-MANUAL.md from it
// (a test fails if the file is out of date). Numbers in the style table come straight from PRESETS so they cannot drift.
import { PRESETS } from './config.js';

const pc = (x, d = 0) => (x * 100).toFixed(d) + '%';
const P = PRESETS;
const row = (label, f) => [label, f(P.safe), f(P.balanced), f(P.active)];

export const MANUAL = [
  { id: 'what', title: 'What this app is', blocks: [
    { t: 'p', x: 'Kalshi Quant is a trading assistant for Kalshi, the US-regulated prediction market. It scans open markets, prices each one with its own models (weather forecasts, crypto prices and volatility, live sports data, and verified matching markets for elections, economics, culture, tech and world events), compares that price with what Kalshi is asking, and bets only when the model says the market is wrong by enough to cover fees and uncertainty.' },
    { t: 'p', x: 'It runs three ways: **Demo** (a simulated exchange, no account needed), **Paper** (real Kalshi prices, simulated money) and **Live** (real orders on your Kalshi account).' },
    { t: 'warn', x: 'Trading can lose money. Nothing in this app guarantees or implies a profit. Demo results come from a simulator and prove only that the machinery works. The honest test is Paper mode on real markets — the app keeps score of its own accuracy so you can judge it.' },
  ] },
  { id: 'quick', title: 'Quick start (10 minutes)', blocks: [
    { t: 'ol', items: [
      '**Try the demo.** On the first screen choose "Explore without an account" → "Try the demo". Press Start and watch it find and take simulated trades.',
      '**Create your account.** Email + password. Everything is stored encrypted on your device.',
      '**Install the Android app** for live trading (Settings → Get the Android app). The website does demo and paper; only the app can send orders to Kalshi without extra setup.',
      '**Connect Kalshi.** Settings → Account → Connect Kalshi. Start with a **practice** account (Kalshi Demo) — the wizard walks you through every click.',
      '**Pick a style.** Safe, Balanced or Active (see below). Balanced is a good start.',
      '**Run in Paper mode for a while.** Let it collect results. The **Learning** page shows how accurate each strategy has been and how close it is to real-money size.',
      '**Go live only when you are ready.** Practice money first, then real money with a small per-order cap.',
    ] },
  ] },
  { id: 'account', title: 'Your account', blocks: [
    { t: 'p', x: 'There is no company server. Your account is a locked vault on this device: your password is stretched with PBKDF2 (600,000 rounds) into an AES-256 key that encrypts your Kalshi key. The password itself is never stored.' },
    { t: 'ul', items: [
      '**Forgot your password?** It cannot be recovered. Create a new account and a new Kalshi key (delete the old key on Kalshi).',
      '**Another device?** Easiest: deploy `worker/account-sync.js` (a free Cloudflare Worker, two minutes), then Settings → Account → **Sync across devices**. On the new device choose **New device? Sign in from your sync server** and use the same email and password. The server holds only your encrypted vault and a hash of a separate sign-in token — it never sees your password or your Kalshi key. No server? Download the account backup and use "Restore from a backup file" on the new device instead.',
      '**What is saved, and where.** Everything — paper and live trades, history, the prediction log the models learn from, settings, and your Demo session — is saved per account in this browser and survives a refresh. The app reopens in the mode you left it in (Demo, Paper or Live; Live is never re-armed automatically). Demo keeps its own separate history: simulated results never count toward the evidence that unlocks live trading.',
      '**Can\'t sign in?** Accounts live in the browser that created them. Another browser, a private tab, the home-screen app versus Safari, or a different web address each have their own storage — the sign-in screen tells you when the email is not in this browser. Use the backup file or the sync server to move an account.',
      '**Shared computer?** Untick "Keep me signed in" (it is on by default), and sign out when finished.',
    ] },
  ] },
  { id: 'connect', title: 'Connecting your Kalshi account', blocks: [
    { t: 'p', x: 'The bot talks to Kalshi with an **API key**: a Key ID plus a private key file (.pem). It can place and cancel orders and read your balance. It cannot withdraw money.' },
    { t: 'ol', items: [
      'Settings → Account → **Connect Kalshi**.',
      'Choose **Practice** (kalshi demo site, fake money) or **Real money**. The two are separate logins with separate keys.',
      'On Kalshi: Account → API Keys → Create new key, with full access (or both Trade and Transfers). Download the .pem file straight away — Kalshi shows it once.',
      'Drop the .pem file in the wizard and paste the Key ID.',
      'The wizard tests the connection (your balance, open positions, clock). On practice accounts it can also send and cancel a 1¢ test order so you see ordering really works.',
    ] },
    { t: 'tip', x: 'Always start on the practice account. If the test order succeeds there, the same code path places real orders on a real account.' },
  ] },
  { id: 'app', title: 'The Android app (live trading from your phone)', blocks: [
    { t: 'p', x: 'Kalshi answers public prices to any web page, but it does **not** accept signed requests (balance, positions, orders) from a web page — the browser blocks them before they leave your phone. That is why, on the website, the connection test shows prices working but "Signed requests … blocked". Your key is fine. The **Android app** sends requests through the phone itself, so it connects with just your API key: no relay, no other account.' },
    { t: 'ol', items: [
      'Open the website on your phone → Settings → Account & Kalshi → **Get the Android app** (or the wizard\'s **Download the app** button). It downloads `KalshiQuant.apk` from your own repo\'s Releases page — GitHub builds it automatically each time you push.',
      'Open the download. If Android asks, allow your browser to **install unknown apps**, then tap Install.',
      'Open **Kalshi Quant**, create your account (or restore your account backup), and connect Kalshi with the same Key ID and private key.',
      'Updates: download the newest APK the same way and install it over the old one — your account, saved key and trades are kept.',
    ] },
    { t: 'tip', x: 'The app keeps the screen on while it is open so the bot keeps scanning; Android pauses apps in the background. For trading with the phone off, use the 24/7 runner (see "Always on").' },
    { t: 'p', x: '**Install the website instead?** In Chrome: menu → **Add to Home screen / Install app**. It opens full-screen and works for demo and paper trading. Live orders from the website need the optional relay (`worker/cors-proxy.js`, Settings → Connection) — the Android app does not.' },
  ] },
  { id: 'webapp', title: 'The web app: run it in your browser from your own computer', blocks: [
    { t: 'p', x: 'The web app is the same dashboard, served from your own computer. It opens in a normal browser tab and **live trading works**, because a program on your computer passes your signed requests to Kalshi. The first start installs it and adds a shortcut.' },
    { t: 'ol', items: [
      'Download: Settings → **Get the app** (or your repo\'s Releases page → "Web app"). Pick **Windows**, **Mac (Apple chip)**, **Mac (Intel)** or **Linux / Chromebook**.',
      'Unzip the **whole** folder somewhere you will keep it.',
      'Windows: double-click **KalshiQuant** (if warned: More info → Run anyway). Mac: right-click **Kalshi Quant** → Open the first time. Linux: double-click **KalshiQuant** (the gear icon).',
      'Your browser opens http://localhost:8787. The program keeps running while you use it (on Windows, leave its black window open). To stop it: Settings → Desktop app → Quit.',
      'To update: quit the old one first, then double-click the new one.',
    ] },
    { t: 'tip', x: 'Running from the repository itself also works: install Node.js (LTS), download the repository as a ZIP, unzip it, and start the file for your system in the **launchers** folder.' },
  ] },
  { id: 'desktop', title: 'The desktop app (Windows, Mac, Linux) and your phone', blocks: [
    { t: 'p', x: 'The desktop app is Kalshi Quant as a program on your computer. Live trading works with **just your API key**: the app signs each request and the program passes it straight to Kalshi, so no browser blocks it and there is nothing to deploy. It also puts the app on **your phone** (iPhone or Android) with a QR code: at home over the same Wi-Fi, or anywhere with Tailscale.' },
    { t: 'ol', items: [
      'Download from your repo\'s Releases page → "Desktop app". Pick the zip for your computer: **Windows**, **macOS Apple silicon** (M1–M4), **macOS Intel**, **Linux x64** (also Chromebooks) or **Linux ARM64**. GitHub builds them automatically on every push (workflow "Desktop app").',
      'Unzip and start **Kalshi Quant**. Windows: "Windows protected your PC" → More info → Run anyway; if the firewall asks, tick **Private networks** → Allow. Mac, first time only: right-click the app → Open → Open. Linux: double-click **KalshiQuant** (or run `bash kalshi-quant/start-kalshi-quant.sh` in a terminal). Chromebook: in the Linux Terminal run `bash kalshi-quant/start-kalshi-quant.sh` — it opens at http://localhost:8080 and adds Kalshi Quant to the launcher. If it ever cannot start, a page with the fix opens and a log is written to ~/.config/kalshi-quant/kalshi-quant.log.',
      'The first start installs it (with a Desktop / Start-menu / app-menu shortcut) and opens it in your browser like a website (http://localhost:8787). Create your account and connect Kalshi as usual.',
      'Phone: Settings → **Desktop app & phone** → scan the **Same Wi-Fi** QR code. The phone warns the connection is "not private" once — it is your own computer, which uses its own certificate. Android: Advanced → Proceed. iPhone: Show Details → visit this website.',
      'Sign in on the phone with the **same email and password**. Your account and Kalshi key come over from the computer by themselves (still encrypted). Add it to the home screen.',
    ] },
    { t: 'p', x: '**Away from home: Tailscale.** Install Tailscale (free) on the computer and the phone and sign in with the same account on both. The **Tailscale** QR code then works on any network, including mobile data. Press **Get a trusted Tailscale address** on the phone page to remove the warning page for good (it uses Tailscale\'s own HTTPS certificates; the page tells you the one setting to switch on if your tailnet needs it).' },
    { t: 'tip', x: 'Only **one device trades live at a time**, so a bet is never placed twice. If the computer is armed and you arm the phone, the phone asks whether to **take over**; the computer then stops sending live orders and tells you why. Keep the computer on with the program running while you use the phone.' },
    { t: 'tip', x: '**Watch from your phone.** While the computer trades, your phone\'s Home screen shows the computer\'s balance, today\'s profit, every open bet and every finished trade, refreshed every few seconds. Buttons let you **pause**, **resume** or **stop** the bot, or **take over** live trading on the phone. It is end-to-end encrypted with your account, so nobody else on the Wi-Fi can read it or send commands.' },
  ] },
  { id: 'fix', title: 'When something goes wrong: "How to fix"', blocks: [
    { t: 'p', x: 'Every red notice in the app has a **How to fix** button. It opens a sheet with what happened in plain words, numbered steps for your device (computer, phone through the desktop app, Android app or website), and buttons that take you to the exact screen that fixes it: Connect Kalshi, Test connection, Risk settings, Live controls, the Kalshi API-keys page, and so on. A failed line in Settings → Diagnostics has the same button, and so does a page that fails to draw. **Copy details** puts the exact error on your clipboard for a GitHub issue.' },
  ] },
  { id: 'styles', title: 'Safe, Balanced and Active', blocks: [
    { t: 'p', x: 'One choice sets dozens of limits. You can still fine-tune each one in Settings.' },
    { t: 'table', head: ['', 'Safe', 'Balanced', 'Active'], rows: [
      row('Bets only if model win chance ≥', (p) => pc(p.edge.minWinProb)),
      row('Minimum edge after fees', (p) => (p.edge.minEdge * 100).toFixed(0) + '¢'),
      row('Share of the "ideal" bet used (Kelly)', (p) => pc(p.risk.kellyFraction)),
      row('Largest single bet', (p) => pc(p.risk.maxTradePct, 1) + ' of balance'),
      row('Most in one weather day / coin / game', (p) => pc(p.risk.maxClusterPct)),
      row('Most money at risk at once', (p) => pc(p.risk.maxTotalPct)),
      row('Daily loss limit', (p) => pc(p.risk.dailyLossPct)),
      row('Kill-switch drawdown', (p) => pc(p.risk.maxDrawdownPct)),
      row('Pauses after losing trades in a row', (p) => String(p.risk.streakPause)),
      row('Size for a not-yet-proven strategy', (p) => pc(p.niche.probationMult) + ' of normal'),
    ] },
    { t: 'p', x: '**Which one?** Safe if protecting your balance matters most and you accept fewer trades. Balanced for most people. Active only if you are comfortable with large swings — it takes lower-probability bets and bigger positions.' },
    { t: 'p', x: '**Sprint (high risk, off by default).** The same minimum edge and win chance as Balanced, with much bigger bets while the account is small: up to about 20% of the balance on one position, a learning-bet cap of $5, a daily stop near 40% to 50% and a kill switch between about 55% and 70% below the peak. Above the Turbo threshold it drops back to far smaller limits. It reaches a target faster only if the edge is real. If it is not, expect to lose most of the account. Choose it only with money you can afford to lose.' },
    { t: 'p', x: '**Challenge (maximum risk, off by default; "Goal" on Home).** For a short run at a target, such as $25 to $100. Same minimum edge and win chance as Balanced, full Kelly on the lower-bound edge, up to 20% of the account on one bet even for unproven strategies, and a kill switch 60% below the peak. In the simulator (`npm run goal-sim`, 15 days, about 20 good bets a day) it reached $100 about half the time only when the claimed edge was fully real, about 1 time in 6 when half was real, and about 1 time in 50 with no edge, where it ended at half or less about 1 time in 9. With about 5 good bets a day the odds are far lower. These are simulated bets, not results from Kalshi.' },
  ] },
  { id: 'balances', title: 'Why Kalshi has more than one cash balance', blocks: [
    { t: 'p', x: 'Kalshi keeps separate cash for different kinds of markets (most markets; crypto and commodities; some sports; combos). An order is refused if the money is on the wrong one, even when your total is enough. Before a live buy the app checks the balance for that market and, if it is short, moves cash across (a free transfer inside your own account) and waits for it to arrive. Switch: Settings → Risk → **Move cash between Kalshi balances** (on).' },
  ] },
  { id: 'turbo', title: 'Small-account Turbo ($100 or less)', blocks: [
    { t: 'p', x: 'On a $50 account the normal limits round down to less than one contract per bet, so a careful bot cannot trade at all. **Turbo** is on by default while your balance is **$100 or less**, and it does only what a small account needs: it gives every bet a small **lot floor** (a few percent of your balance, enough for one or two whole contracts) and allows tiny orders. It does **not** lower the edge the bot demands, raise the Kelly fraction, place more bets per scan or sell positions early.' },
    { t: 'ul', items: [
      'The lot is scaled by **evidence**: a strategy with no track record gets about 40% of the lot, a proven one 100%, and one that is blocked or stood down gets nothing. Size grows because a strategy earned it, not because the balance is small.',
      'Loss limits are tied to the lot (never looser than about 2.5 lots a day and 3.5 lots of drawdown), so one ordinary losing bet cannot halt the day, but a real slide still stops the bot.',
      'It fades out smoothly between $100 and $125 so there is no cliff: above that you are back to your normal Safe / Balanced / Active limits.',
      'It never makes any limit **stricter** than the one you set, and each style stays more cautious than the next.',
      'Orders are sized with Kalshi\'s fee rounded to a hundredth of a cent, as for accounts opened directly with Kalshi.',
      'Settings → Small-account Turbo: **Auto** (default), **Always** (keep it at any balance) or **Off** (use your normal limits). You can change the $100 threshold.',
    ] },
    { t: 'tip', x: 'Version 4.1\'s Turbo also lowered the edge bar and made bets several times bigger. In the simulator (sizing-sim, independent bets) that did well when the model\'s edge was real and lost a quarter to a half of a small account when it was not. The current rules give up most of that upside to keep losses small in the bad case. The simulation is not a profit forecast; only your own paper results are evidence.' },
  ] },
  { id: 'selfcheck', title: 'How the bot checks its own work', blocks: [
    { t: 'p', x: 'A model that sounds confident is not the same as a model that is right. These safeguards apply in every trading style, with Turbo on or off.' },
    { t: 'ul', items: [
      '**Edge that actually showed up.** The bot compares what its settled trades earned with what the model predicted they would. Every bet is sized on the share of the claimed edge that has really appeared, so a model that over-promises is automatically bet smaller. (Edge Map → "Edge that showed up".)',
      '**Stand-down.** If a model family has at least 12 settled trades, is losing money, and is significantly worse than it predicted, it sits out for 12 hours and then restarts at half size on a clean slate.',
      '**Edge-claim cap.** A model may not claim more than 30 points of edge over the market price (45 once proven). Giant claimed edges are mostly model error, and Kelly sizing would otherwise turn them into the biggest bets.',
      '**Two looks.** A bet must look good on two separate scans at least 10 seconds apart with the price not jumping, so one glitchy quote or a stale feed cannot trigger an order.',
      '**Crypto prices from several exchanges.** The spot price is the median of Coinbase, Kraken, Bitstamp, Gemini, Crypto.com and Bullish (whichever respond) — six of the seven exchanges in the CME CF Real Time Index that Kalshi settles crypto markets on (the seventh, LMAX Digital, has no public price feed). A venue more than 0.5% from the others is out-voted. If they disagree by more than 0.4% the bot does not trade crypto until they agree.',
    ] },
  ] },
  { id: 'markets', title: 'What the bot trades', blocks: [
    { t: 'table', head: ['Market', 'How it is priced', 'Data sources'], rows: [
      ['Daily high / low temperature', 'Share of ~100 forecast-model runs landing in each bracket, corrected for each model system\'s bias in each city, with uncertainty that shrinks as the hour of the high or low approaches (a forecast 6 hours out is not trusted like one 24 hours out), widened when the systems disagree or keep revising, then locked in by readings already taken today. Days follow the NWS climate day (local standard time).', 'Open-Meteo ensembles (GFS, ECMWF IFS + AIFS, ICON), NOAA National Blend of Models and HRRR (each with its own learned per-city bias; HRRR only for days its horizon fully covers), NWS forecast and station observations, Kalshi settled results'],
      ['Will it rain?', 'Share of model runs whose rainfall total reaches the threshold, widened because raw rain forecasts are over-confident.', 'Open-Meteo precipitation ensembles, NWS'],
      ['Bitcoin & Ethereum price ranges', 'Probability the price finishes above/below a level, from current price, recent volatility and what the options market expects.', 'Coinbase, Kraken, Deribit volatility index'],
      ['Snowfall', 'Each ensemble member\'s snowfall total for the climate day, spread by a lead-time-dependent snow-to-liquid uncertainty; zero-snow members stay zero.', 'Open-Meteo snowfall ensembles'],
      ['Sports games (NFL, NBA, MLB, NHL, college, soccer)', 'Several independent estimates pooled with weights learned from this bot\'s own results: the sportsbook line (margin removed), a team-strength model fitted on the season, Elo, and a live game simulation (injuries and pitchers applied only to the strength models, since the line already prices them).', 'ESPN scores, season results and injuries, The Odds API (optional free key)'],
      ['Tennis', 'A live point-by-point match simulation from the scoreboard (sets, games, who serves); before a match it only has the ranking, so it is research-only.', 'ESPN tennis scoreboard'],
      ['Esports (optional)', 'The match state and team strength from PandaScore.', 'PandaScore (your own free key in Settings)'],
      ['Politics & public events', 'Executive-order counts from the Federal Register (official), approval and race polls (VoteHub), bill status (GovTrack) and the same question on Polymarket as an independent cross-check. If the sources disagree, the error bar widens; with no official or independent source, it is research-only. News flow can widen the error bar, never set a probability.', 'Federal Register, VoteHub, GovTrack, Polymarket, GDELT'],
      ['Elections, Economics, Culture, Tech & Science, World', 'Kalshi\'s own category sorts each market. The price comes from the **same question on Polymarket** — used only when that market has real money on it and the wording matches closely — with a check for breaking news. No verified match means no opinion and no bet. Settled history adds learned price rules.', 'Kalshi series categories, Polymarket, news headlines'],
      ['Stock indexes, oil and gold (runner only)', 'Probability the S&P 500, Nasdaq-100, Dow, WTI or gold finishes above/below a level, from the live quote, trading-hours-only variance, the blend of implied (VIX-type) and recent realised volatility, and fat-tailed (Student-t) moves.', 'Yahoo Finance quotes and volatility indices. Browsers cannot reach this feed, so these markets are only priced by the headless runner.'],
      ['Mispriced price bands', 'Patterns in Kalshi\'s own settled history that held up out-of-sample.', 'Kalshi history (Strategy Lab)'],
      ['Arbitrage', 'Sets of outcomes whose combined price is below what they must pay.', 'Kalshi order books'],
    ] },
    { t: 'p', x: 'Trust is learned per niche **and** per city, coin, league or index. A city where the weather model keeps beating the market earns bigger bets; one where it does not is sized down, then blocked. New ones inherit their family\'s trust until they have about 15 settled predictions.' },
    { t: 'p', x: 'Every market is only traded if its rules text matches what the model measures (for example, the exact weather station). If the rules name a different station, the bot skips it.' },
  ] },
  { id: 'decide', title: 'How the bot decides', blocks: [
    { t: 'ol', items: [
      '**Price it.** Models turn data into a probability and a standard error.',
      '**Shrink toward the market.** The market price carries information. The bot blends its own number with the market price, leaning on itself only as much as it has earned.',
      '**Demand a safety margin.** It uses a conservative lower bound on its edge, subtracts fees, and requires the result to clear your minimum edge and minimum win chance.',
      '**Size it.** A fraction of the Kelly bet, capped per trade, per market, per event, per category and per "cluster" (all temperature and rain bets for one city-day move together, so they share one cap).',
      '**Scale by evidence (Edge Map).** Each strategy is "On probation" (small size) until it has enough settled predictions, "Developing" while its record is positive, "Proven" once it beats the market with statistical significance, and "Blocked" (zero size) if it is no better than the market price.',
      '**Capital governor.** Trading is not switched off when things get hard. The deeper the drawdown (measured from the last 7 days\' high, and judged against limits that fit the size of your account), the more of the day\'s loss budget is used, and the longer the losing streak, the smaller the bets (never below 20% of normal), the higher the edge a bet needs (at most 1.5× the usual), and the more cash is kept in reserve. A drawdown heals: it counts for half as much every 18 hours after the last loss (Settings → Risk → Recovery speed), so the size returns by itself as time passes and the account recovers, and grows up to 25% while it runs hot at its high. The small learning, exploration and activity bets keep going at a reduced size while it recovers and only pause when the account is deep in a hole or the day\'s loss budget is nearly used. In Settings → Risk, *Hard stops* brings back the old daily halt and drawdown kill switch. As a last resort the kill switch still trips if equity falls 90% below its 7-day high. If auto-trade is on and nothing has been bought for 3 hours, the log and the Doctor say why.',
    ] },
    { t: 'tip', x: 'In Live mode a strategy that has not yet passed the statistical gate keeps a **proving ground** (simulated trades at real prices that build its track record) **and** may place small real **learning bets** — each one capped at a few dollars, a few at a time (Settings → **Learning**). Full-size real bets start once it passes. To bet full size right away instead, choose **Trade now** when you arm (Settings → Learning → "Prove strategies before full-size bets"). Arming is saved to your account and restored automatically after a refresh or app restart.' },
    { t: 'tip', x: '**Activity floor.** When no market clears the full-size edge bar, the floor looks for a few small bets across each UTC day (default up to 4, about $1.50 each) on liquid favorites with a tight spread, tagged "activity". Since v6.6 it only takes bets the bot\'s own estimate **does not expect to lose** after Kalshi\'s fee, so some days it places fewer, or none. If you would rather pay to stay busy, raise Settings → "Allowed expected loss per contract"; the day\'s estimated cost stays capped (default: the smaller of $0.50 and 1% of your balance). Activity and exploration bets never double up on an event you already hold and never pass your exposure limits.' },
  ] },
  { id: 'learning', title: 'How the bot learns (and how fast)', blocks: [
    { t: 'p', x: 'Think of each strategy as a new player trying out for a team. It has to **show** it is better than the market before it gets real playing time.' },
    { t: 'ol', items: [
      '**It writes down every guess.** Each time the bot prices a market it logs its number and the market\'s number. These are "predictions".',
      '**It checks its homework.** When the market settles, every guess is scored: was the bot closer to the truth than the market was? This happens by itself every few minutes, and markets that have moved into Kalshi\'s archive are still found.',
      '**Quick Learn gives it a head start.** Right after the first scan (and every few hours) the bot replays its models on markets Kalshi has **already settled** in the last three weeks, using only data that existed before each one closed. The scorecards fill in minutes instead of weeks. Replayed results are marked as replays everywhere.',
      '**Small learning bets.** In Live, a strategy still proving itself may place small real bets (up to $2 each, a few at a time — change it in Settings → Learning). They need the same edge as any other bet.',
      '**Full size when it has earned it.** Once a strategy has 30 settled events, beats the market price with statistical confidence and is profitable after fees on its trades, it bets full size. If it starts doing worse, it is sized down again.',
      '**It keeps tuning itself.** Every few hours it re-checks its edge settings against settled results and changes them only if the newer half of the history agrees.',
    ] },
    { t: 'tip', x: 'See it happen: **Learning** in the menu shows, per strategy, how many predictions are logged, waiting and settled, a progress bar to the real-money bar, where markets drop out of the scan, and a **Run Quick Learn now** button.' },
    { t: 'warn', x: 'Learning faster does not make a strategy good. If a model is not better than the market, the scorecard will show it quickly — and the bot will not bet it full size. That is the point.' },
  ] },
  { id: 'accuracy', title: 'How the bot keeps its probabilities honest', blocks: [
    { t: 'ul', items: [
      '**Independent calibration.** Every model\'s probability is passed through a correction learned from its own settled results — separately for each model, city / coin / league, market type (spread vs winner) and hours-to-settlement. A correction is only used if it beats the raw number on markets it was not trained on, and it fades in as evidence builds. With no history it changes nothing.',
      '**Learned weights.** Where several sources feed one answer (sports), their weights are learned per league from how each source actually performed.',
      '**Volatility scorecard.** Crypto and index volatility come from several independent forecasters; the bot scores each against what volatility really turned out to be and weights the better ones more. Tail fatness is measured from the data.',
      '**Event detection.** If a price jumps while the bot\'s own estimate did not move, someone may know something: the bet waits. If the bot\'s estimate moved and the price did not, that is noted as a fresh edge. A burst of reliable news shrinks bet size. News never sets a probability.',
      '**Source reliability.** Each news outlet starts with a tier (official records, wire services, major outlets, everything else) and drifts with how often its stories are independently confirmed.',
    ] },
  ] },
  { id: 'research', title: 'The Learning page', blocks: [
    { t: 'p', x: 'Menu → **Learning** has three tabs: **Learning** (is it learning right now?), **Scorecard** and **Data sources**. The Scorecard (or `npm run research` on the runner) shows twelve measures, each with how much data is behind it and a plain-English read. Small samples are shown but flagged as too few to judge.' },
    { t: 'table', head: ['Measure', 'The question it answers'], rows: [
      ['Brier Skill Score', 'Do the model\'s probabilities beat the market\'s own? Above 0% means yes.'],
      ['Log Loss', 'How good are the probabilities when confident mistakes are punished hard? Compared with the market\'s.'],
      ['Calibration Error', 'When it says 70%, does 70% happen?'],
      ['Closing Line Value', 'Did we buy at a better price than the market ended at? The earliest honest sign of a real edge.'],
      ['Net EV Accuracy', 'Did the profit the model predicted actually show up?'],
      ['Execution Slippage', 'How much did actually trading cost versus the plan?'],
      ['Return on Capital', 'Profit per dollar tied up, annualised.'],
      ['Risk-adjusted Return', 'Sharpe, Sortino and Calmar: does the profit justify the swings?'],
      ['Maximum Drawdown', 'The worst peak-to-trough fall.'],
      ['Edge Decay', 'How fast the market closes a gap the bot found (half-life in hours).'],
      ['Model Drift', 'Is a model getting worse than it used to be?'],
      ['Opportunity Capture', 'Of the bets that qualified, how many were actually taken?'],
    ] },
  ] },
  { id: 'live', title: 'Going live, safely', blocks: [
    { t: 'ul', items: [
      'Pick **Live** mode, then press **ARM** on the Trades page. Until armed, no order is ever sent.',
      'Set **Max dollars per order** (Settings → Risk limits). It is an absolute cap — nothing larger is ever sent.',
      'A **daily deployment cap** limits how much new money the bot can commit in one day.',
      'The bot refuses to trade while Kalshi reports the exchange paused, or if your computer clock is more than 25 seconds off (Kalshi would reject the orders anyway).',
      'It reconciles with your real Kalshi balance and positions every few minutes, so what you see matches your account.',
      'The **kill switch** (pulled by hand, or tripped by the last-resort stop) stops trading, cancels every resting order and stays tripped (even after a restart) until you reset it. A stop saved by an older version\'s automatic drawdown rule is cleared when v6.11 starts, and auto-trade is switched back on.',
    ] },
    { t: 'warn', x: 'Start with an amount you can afford to lose entirely. Raise it only after weeks of results you understand.' },
  ] },
  { id: 'always', title: 'Running 24/7 while you are away', blocks: [
    { t: 'p', x: 'A browser tab only trades while it is open and the computer is awake. For true 24/7 trading run the **headless runner** on an always-on machine. It uses the same engine, with no browser.' },
    { t: 'ol', items: [
      'Get the project onto a small always-on computer: a cheap cloud server (about $5/month), a Raspberry Pi or a spare PC. Node.js 20.12 or newer is required.',
      'Run `npm run setup`. It asks for your Key ID, key file, style and mode, saves a private `.env` file, and tests the connection.',
      'Start it: `npm run bot`. To keep it running and restart after reboots, use Docker (`docker compose up -d`), systemd (`deploy/kalshi-bot.service`) or pm2 (`deploy/pm2.config.cjs`).',
      'Paste a Discord, Slack or ntfy.sh address into `KQE_WEBHOOK_URL` to get phone alerts for trades, errors, and the kill switch.',
      'Set `KQE_STATUS_PORT` to check health at `/healthz`, or the full status at `/status` with your token.',
    ] },
    { t: 'p', x: '**No server? Use GitHub Actions.** The repository includes a workflow that runs the bot every 15 minutes on GitHub\'s computers, so it keeps trading with your phone off. In Settings → Run while my phone is off, download `bot.config.json`, commit it, then set the repository variable `KQE_ENABLED=true`. The default is paper trading; see `docs/ALWAYS-ON.md` for secrets and the live-trading switch. Free GitHub accounts have monthly minute limits, and scheduled runs can be delayed, so a small always-on host is more dependable.' },
    { t: 'tip', x: 'The runner has its own account and ledger, separate from the one in your browser. Starting auto-trade in the browser does not start it on the runner; the config file and variables do.' },
    { t: 'tip', x: 'For real-money trading the runner needs both `KQE_MODE=live` and `KQE_ARM_LIVE=I_UNDERSTAND`. Leave the second line out and it only watches.' },
  ] },
  { id: 'screens', title: 'Reading the screens', blocks: [
    { t: 'ul', items: [
      '**Home** — total profit and loss, account value, what the bot is doing right now, how much it trades, your latest bets and the next ones in line.',
      '**Markets** — everything the bot has priced, with the reason it is or is not tradeable.',
      '**Trades** — every bet, grouped by day. Tap one to see the event (who played whom), what you bet, the price and fees, how it ended and why it was placed. Also the order journal and the safety controls.',
      '**Bots** — your strategies, Performance, Model accuracy, the Edge Map, the Strategy Lab, Backtest and Self-test.',
      '**Learning** — the history study, what the bot has noticed about prices, the scorecard and the data sources.',
      '**Settings** — account, Kalshi connection, style, risk, scanning, execution, backup.',
    ] },
    { t: 'p', x: 'A **60-second tour** runs the first time you open the app. Replay it from the Guide.' },
    { t: 'p', x: '**Pace** (Home) sets the most small bets a day the bot may add when nothing stands out: Calm 2, Steady 4, Busy 10, Max 20. It is a ceiling, not a promise, and it is not a profit setting.' },
    { t: 'p', x: '**History study.** After the first successful Kalshi connection (or once the bot is running) it reads recently settled markets and their prices before closing, then repeats weekly. It takes a few minutes.' },
  ] },
  { id: 'trouble', title: 'Troubleshooting', blocks: [
    { t: 'table', head: ['Problem', 'What to do'], rows: [
      ['"Kalshi rejected the key"', 'The Key ID and private key must be from the same key, created on the same site (practice vs real) as the account type you chose.'],
      ['Prices work but "Signed requests … blocked"', 'You are on the website: browsers may not send signed requests to Kalshi. Use the desktop app or the Android app (no setup) — see those sections. Your key is fine.'],
      ['Phone: "This site can\'t be reached" from the QR code', 'Phone and computer must be on the same Wi-Fi (not guest Wi-Fi, not mobile data), the program must be running, and Windows Firewall must allow Kalshi Quant on Private networks. Anywhere else: use the Tailscale QR code. The phone page on the computer (Settings → Desktop app & phone → Step-by-step phone setup) lists every fix.'],
      ['Phone: "Secure storage needs HTTPS"', 'You opened an http:// address. Use the QR code — it is https:// — and continue past the one-time warning.'],
      ['"Live trading is already running on …"', 'Another device holds live trading. Press Take over on this one, or leave it trading there.'],
      ['"Failed to fetch" / network error', 'The phone could not reach Kalshi or a data feed at all. Check Wi-Fi / mobile data and try again.'],
      ['"Clock is off"', 'Turn on automatic time on your computer. Kalshi rejects requests more than 30 seconds out.'],
      ['It is not placing any real orders', 'Open the go-live sheet (tap the Live banner, or Settings → Account → Go live): it checks account, key, connection, arming and the bot, each with a fix button. If you armed with **Prove it first**, strategies paper-trade until they pass the statistical gate — choose **Trade now** to use real money right away. Also check the kill switch and that a bet has actually passed every rule (Coach → Why isn\'t it trading?).'],
      ['It placed fewer trades than I expected', 'Safe is deliberately selective. Open Markets to see the reason each market was skipped, or use the Coach button → "Why isn\'t it trading?".'],
      ['Kill switch tripped', 'The reason is shown on the Trades page. Read it, then reset it when you are comfortable.'],
    ] },
  ] },
  { id: 'glossary', title: 'Glossary', blocks: [
    { t: 'table', head: ['Term', 'Meaning'], rows: [
      ['Edge', 'How much better the true chance is than the price you pay, after fees. Shown in cents per contract.'],
      ['Kelly', 'A formula for the ideal bet size given your edge. The bot uses a fraction of it because estimates are imperfect.'],
      ['Brier skill', 'Accuracy of a model\'s probabilities compared with the market\'s. Above zero means it beat the market price.'],
      ['Drawdown', 'How far your balance has fallen from its highest point.'],
      ['Cluster', 'Bets that win or lose together, such as every temperature bracket for one city on one day.'],
      ['Maker / taker', 'Taker orders fill instantly and pay a higher fee. Maker orders wait at a price and pay less.'],
      ['IOC', 'Immediate-or-cancel: fill what is available right now, cancel the rest.'],
    ] },
  ] },
  { id: 'honest', title: 'Honest limits', blocks: [
    { t: 'ul', items: [
      'Prediction markets are competitive. A model that looks good on history can fail on new data; that is why the bot measures itself and starts small.',
      'Forecast and price feeds are public and free; they can be late, wrong or down. The bot marks each feed\'s health and skips markets it cannot price.',
      'This is research software, not financial advice. You are responsible for your account and for following the laws and Kalshi rules that apply to you.',
    ] },
  ] },
];

// ---------------------------------------------------------------- markdown (for docs/USER-MANUAL.md)
const md = (s) => s; // content already uses **bold** and `code`
export function manualMarkdown() {
  const out = ['# Kalshi Quant — User Manual', '', '> Generated from `js/manual.js` by `npm run manual`. Edit that file, not this one. The same text is in the app under **Guide**.', ''];
  out.push('## Contents', '', ...MANUAL.map((s, i) => `${i + 1}. [${s.title}](#${slug(s.title)})`), '');
  for (const sec of MANUAL) {
    out.push(`## ${sec.title}`, '');
    for (const b of sec.blocks) {
      if (b.t === 'p') out.push(md(b.x), '');
      else if (b.t === 'ul') out.push(...b.items.map((x) => `- ${md(x)}`), '');
      else if (b.t === 'ol') out.push(...b.items.map((x, i) => `${i + 1}. ${md(x)}`), '');
      else if (b.t === 'tip') out.push(`> **Tip:** ${md(b.x)}`, '');
      else if (b.t === 'warn') out.push(`> **Important:** ${md(b.x)}`, '');
      else if (b.t === 'table') out.push(`| ${b.head.join(' | ')} |`, `| ${b.head.map(() => '---').join(' | ')} |`, ...b.rows.map((r) => `| ${r.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`), '');
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
export const slug = (t) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().replace(/ +/g, '-');

# Keep the bot trading while your phone is off

**Why the app stops:** the dashboard is a web page. When the screen locks or the tab closes, the page stops running — and so does auto-trade. The same engine also exists as a **runner** (`cli/run.mjs`) that has no browser, so it can run anywhere that stays on. Two ways to run it:

| | A. GitHub Actions | B. Your own always-on machine |
|---|---|---|
| Cost | Free on a public repo | Free (old laptop, Raspberry Pi, Oracle Cloud free VM) to ~$5/mo (VPS) |
| Setup | 10 minutes, no server | 20 minutes |
| Reliability | Good, not perfect (GitHub may start a run a few minutes late; busy times are worse) | Best |
| Where the state lives | GitHub's private Actions cache | A file on the machine |
| Best for | Trying it, paper trading, small live accounts | Serious live trading |

Either way, **the runner is a separate bot from the one in your browser**. They do not share a ledger. The runner's results show up in the Actions run summary, in phone alerts, and (live mode) on Kalshi itself.

---

## A. GitHub Actions (no server)

Everything is already in this repo: `.github/workflows/bot.yml`.

1. **Practice first.** In your repo: *Settings → Secrets and variables → Actions → Variables → New repository variable*
   - `KQE_ENABLED` = `true` (the workflow does nothing until this exists)
   - optional: `KQE_STYLE` = `safe` | `balanced` | `active`, `KQE_BANKROLL` = `50`, `KQE_GROWTH` = `auto` | `always` | `off`
2. In the dashboard open **Settings → Run while my phone is off → Download bot.config.json**, and upload that file to the repo root (next to `package.json`). The runner reads it on every start. It contains your tuned limits only — never keys.
3. Open the **Actions** tab → **Bot (24/7 on GitHub)** → *Run workflow*. After a minute the *Status summary* of the run shows equity, open bets and recent log lines. From then on it runs by itself, around the clock.
4. **Phone alerts (recommended):** install the free *ntfy* app, pick a secret topic name, and add a *secret* `KQE_WEBHOOK_URL` = `https://ntfy.sh/your-secret-topic`. You get a message for every trade and every safety stop.

By default this is **paper trading on real Kalshi prices** (read-only, no key needed). It places no real orders.

### Going live (real money) — only after paper looks right
Real orders need **all** of these, on purpose:
1. Create a Kalshi API key (Account → API keys). Start with the **demo** environment (practice money): variable `KALSHI_ENV` = `demo`.
2. Secrets: `KALSHI_KEY_ID` = the key id, `KALSHI_PRIVATE_KEY` = the full text of the `.pem` file.
3. Variable `KQE_MODE` = `live` **and** secret `KQE_ARM_LIVE` = `I_UNDERSTAND`.
4. Run it on demo for a few days. Then, to use real money: variable `KALSHI_ENV` = `prod` and a modest `KQE_MAX_ORDER_USD` (default 25).

Remove `KQE_ARM_LIVE` at any time and the bot becomes a read-only observer on its next run (≤15 min). To stop immediately: *Actions → the running job → Cancel* (resting orders are cancelled on the way out), or delete the Kalshi API key.

### Honest limits of GitHub Actions
- GitHub starts scheduled runs on a best-effort basis; expect occasional gaps of a few minutes. Positions are held to settlement either way, but the bot only sells early / enters while a run is active.
- A scheduled workflow is paused by GitHub after **60 days with no repository activity**. A commit (even a README tweak) keeps it going; the *Actions* tab shows a banner if it was paused.
- Free minutes are unlimited for **public** repos. On a private repo the free allowance (2,000 min/month) covers only a day or two of 24/7 running — use option B there.
- State (ledger, learning, kill switch) is stored in the Actions cache. If it is ever lost, live mode re-reads your cash and positions from Kalshi, but the prediction log restarts and models have to re-earn trust.
- Free data feeds are rate-limited; the runner is polite, but a feed outage just means fewer trades, never wrong ones (stale data blocks trading).

---

## B. Your own always-on machine

```bash
git clone https://github.com/okmantz/KALSHI-TRADING-BOT && cd KALSHI-TRADING-BOT
npm run setup          # asks a few questions, writes .env, tests your connection
npm run bot            # or one of the supervisors below
```
- **Docker:** `docker compose up -d` (state survives restarts; see `docker-compose.yml`).
- **pm2:** `npm i -g pm2 && pm2 start deploy/pm2.config.cjs && pm2 save && pm2 startup`
- **systemd (Linux / Raspberry Pi):** `deploy/kalshi-bot.service`.

Health check: `curl localhost:8787/healthz`. Set `KQE_STATUS_TOKEN` to read `/status` (equity, open bets, Turbo state, last scan).

## C. Recommended for real money: a small always-on US server
GitHub Actions has gaps and Kalshi blocks some regions, so for live trading use a host that never sleeps in the **US**: Fly.io (`deploy/fly.toml`, ~$2-4/mo), any US VPS with Docker, or a home machine that stays on. The runner restarts itself if a scan hangs (watchdog), and your supervisor (Docker `restart: unless-stopped`, pm2, systemd, Fly) brings it straight back.

**Do these, in order, before the first real dollar:**
1. Create a Kalshi API key with **read + trading scopes only** (never a key that can transfer money). Put it in the host's secrets, not in the repo.
2. `npm run check:connection` — confirms the signature, balance and clock.
3. On the **demo** environment: `npm run verify:orders` — places and cancels a 1¢ order end to end (never runs against real money).
4. Run `KQE_MODE=paper` for at least a week. Open the Research page: a strategy only gets real money after it passes the statistical gate.
5. Set `KQE_HEARTBEAT_URL` to a free healthchecks.io check so you are told if the bot ever stops — the one thing it cannot report itself.
6. Then `KQE_MODE=live KQE_ARM_LIVE=I_UNDERSTAND` with a small `KQE_MAX_ORDER_USD`. Watch `/status` → `execution` (fills vs. what the bot expected: slippage, fee model vs. actual) and `cashDrift` (should stay ~$0).

Deposits and withdrawals are detected from Kalshi and do not count as profit or loss, so taking money out can never trip the drawdown kill switch.

## Safety rails that apply to both
- Paper first. Live needs the explicit `KQE_ARM_LIVE=I_UNDERSTAND`, a per-order dollar cap, a daily deployment cap, a daily loss limit, a drawdown kill switch (persisted across restarts), a losing-streak pause, and a statistical gate each strategy must pass before it can use real money.
- `bot.config.json` can never carry credentials or arm live trading (the runner ignores those fields).
- This is research software, not financial advice. Nothing here guarantees a profit.

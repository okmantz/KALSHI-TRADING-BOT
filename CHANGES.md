# v4.0.0

**Live trading fixed**: Kalshi retired `POST /portfolio/orders` (June 2026). Orders now use V2 `POST /portfolio/events/orders`, price-grid snapping, fixed-point fields, authoritative fills from GET order, V2 cancel, position/balance reconciliation, exchange-status and clock gates, daily deployment cap. Headless runner now actually arms live mode (it never did).
**Engine**: Edge Map niche sizing, cluster caps, drawdown throttle, streak pause, shadow "proving ground" for unproven models in live mode (the statistical gate previously could never pass in live mode), kill switch cancels live orders, rules-text weather-station verification, auto weather calibration, rain markets, Deribit implied vol, sportsbook consensus (Odds API), more coins.
**Accounts**: email + password, PBKDF2-600k + AES-GCM vault, per-account data, backup/restore, change/delete. Plaintext key storage removed.
**UI**: "Obsidian & Champagne" redesign (dark/light), sign-in, Kalshi connect wizard with practice-order test, Sources page, provenance in market sheets, Edge Map, in-app Guide, phone alerts.
**Ops**: `cli/run.mjs` (--check, health endpoint, heartbeat, webhooks), `npm run setup`, Dockerfile, compose, systemd, pm2, `.env.example`.
**Docs/tests**: `docs/USER-MANUAL.md` generated from `js/manual.js`; 27 new tests in `tests/engine2.mjs`.
New files: `js/{accounts,authui,accountui,connect,alerts,niche,provenance,datapages,manual}.js js/models/rain.js css/luxe.css tests/engine2.mjs scripts/{setup,build-manual}.mjs deploy/* docs/USER-MANUAL.md`

# v3.0.0 changes

**Why the demo looked all-red**: (1) hedged arbitrage baskets were scored leg by leg, so a winning basket showed mostly "losses"; (2) open positions were marked at the bid, so every new trade started red from spread + fee; (3) weather bets favoured long shots (~36% hit rate); (4) hedge legs could be sold individually.

New files: `js/learn.js js/explain.js js/trades.js js/coach.js js/pages.js js/pages2.js css/theme.css`
Changed: `js/config.js js/edge.js js/engine.js js/executor.js js/portfolio.js js/arb.js js/app.js js/ui.js js/models/weather.js index.html tests/run.mjs tests/ui-smoke.mjs package.json README.md`
Old `views1-3.js` are still used for Strategy Lab, Backtest, Model accuracy, Self-test, the connect form and live controls.

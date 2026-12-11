// engine.js — orchestrator: scan → classify → predict → evaluate edge → size → (auto)execute → manage → learn.
// No DOM access: the same engine runs in the browser dashboard and in the headless Node runner (cli/run.mjs).

import { isNativeApp } from './platform.js';
import { desktopRelayUrl } from './desktop.js';
import { KalshiClient, normalizeMarket } from './kalshi.js';
import { Signer } from './auth.js';
import { Sources } from './sources.js';
import { classify } from './classify.js';
import { prioritySeries, hasPriorityMeta, PRIORITY_CATEGORIES, SEED_PRIORITY_SERIES } from './scanplan.js';
import { predictWeather } from './models/weather.js';
import { predictCrypto } from './models/crypto.js';
import { predictRain } from './models/rain.js';
import { predictFinance } from './models/finance.js';
import { predictSports } from './models/sports.js';
import { predictSnow } from './models/snow.js';
import { predictPolitics } from './models/politics.js';
import { predictEvents, EVENT_FAMILIES } from './models/events.js';
import { quickLearn, tuneEntry } from './quicklearn.js';
import { deepScan } from './deepscan.js';
import { probeSources, kalshiHealth } from './probe.js';
import { isOutside } from './portfolio.js';
import { CalibrationBook } from './calibrator.js';
import { ForecastTracker } from './models/wxplus.js';
import { VolBook } from './models/volplus.js';
import { fitStackWeights } from './models/sportsplus.js';
import { NewsDesk, SourceScores, PriceWatch, RevisionTracker, verdict } from './signals.js';
import { predictCalibration, predictTable, PriceTable } from './models/calibration.js';
import { evaluateMarket, midPrice } from './edge.js';
import { trackRecord, trust } from './learn.js';
import { tradeRows } from './trades.js';
import { RiskManager } from './risk.js';
import { Ledger } from './portfolio.js';
import { Executor } from './executor.js';
import { findArbs } from './arb.js';
import { nicheMap, clusterKey, subOf, subNiche, turboEvidence } from './niche.js';
import { realismByFamily, breakerTripped, realismMult } from './realism.js';
import { effectiveSettings, growthWeight } from './config.js';
import { feeDollars } from './fees.js';
import { gateStatus, FAMILIES, scoreFamily } from './analytics.js';
import { pMap, sleep, isNum } from './util.js';
import { overnightSpec, overnightWindow, overnightEvaluate } from './overnight.js';
import { tickFloorEligible, tickFloorStop, tickFloorSize } from './tickfloor.js';
import { strategyRecord, overnightGate, tickFloorGate, rowsOf } from './strategies.js';
import { kellyStake } from './edge.js';
import { parseTickerDate } from './kalshi.js';
import { diagnose } from './doctor.js';

const MAX_PREDS = 60000; // live prediction rows kept (newest); Quick Learn replays have their own budget below
const MAX_BACKFILL = 25000;
const EVENT_FAMS = new Set(['politics', 'elections', ...EVENT_FAMILIES]);
const LADDER = [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
const LOG_TABLE_MS = 3 * 3600_000; // market-calibration rows cover every market on Kalshi, so each is logged far less often
const IDLE_WARN_MS = 3 * 3600_000; // auto-trade is on and scanning, yet nothing was bought for this long: say why (idleCheck)
const LOG_EVERY_MS = 30 * 60_000; // one logged prediction per market per half hour is plenty for scoring and keeps storage bounded

/** the narrow group an exploration bet belongs to: model family · category · side */
export const armKey = (c) => `${c.family}|${c.category || ''}|${c.side || ''}`;

export class Engine {
  /** demo=true runs against the simulated exchange in demo.js (pass its fetchImpl); nothing real is ever contacted. */
  constructor({ settings, store, fetchImpl = null, now = () => Date.now(), demo = false }) {
    this.s = settings;
    this.store = store;
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.isDemo = !!demo;
    this.sources = new Sources({ fetchImpl, now, maxTtlMs: demo ? 20_000 : Infinity });
    this.signer = null;
    // independently trained layers (each persisted; each is the identity until it has data): calibration, forecast tracking, vol scorecard, stacking, news/event detection
    this.calib = new CalibrationBook();
    this.fc = new ForecastTracker();
    this.vol = new VolBook();
    this.stack = {};
    this.srcScores = new SourceScores();
    this.news = new NewsDesk({ sources: this.sources, scores: this.srcScores, now });
    this.priceWatch = new PriceWatch();
    this.revs = new RevisionTracker();
    this._lastCalib = 0;
    this.lastQuote = new Map(); // ticker → { q, ts }: the latest mid we saw (becomes the closing line when the market settles)
    this.opp = new Map(); // ticker → { f: family, ts, taken }: every qualifying opportunity and whether we took it (Opportunity Capture)
    this.kalshiStats = null; // shared by every client this engine creates, so "last successful call" survives a settings change
    this.client = this._makeClient();
    this.ledgers = { paper: new Ledger({ bankroll: settings.paperBankroll, mode: 'paper' }), live: new Ledger({ bankroll: 0, mode: 'live' }) };
    this._eq = settings.paperBankroll || 0; // current equity of the active book — drives small-account Turbo (config.js effectiveSettings)
    this._eqShadow = settings.paperBankroll || 0;
    this.risk = new RiskManager(() => this.eff());
    this.executor = new Executor({
      getClient: () => this.client, ledger: this.ledger, risk: this.risk, getSettings: () => this.eff(),
      getFeeMeta: (series) => this.feeMeta(series), log: (l, t) => this.logMsg(l, t), getMarkets: () => this.markets, now: () => this.now(),
    });
    // "proving ground": in live mode, model families that have not yet passed the statistical gate trade on a simulated
    // (paper) book with real prices, so evidence accumulates and they can earn live money — never real orders.
    this.shadowRisk = new RiskManager(() => this.shadowEff());
    this.executor.onJournal = (e) => this._journalPut(e);
    this.shadow = new Executor({
      getClient: () => this.client, ledger: this.ledgers.paper, risk: this.shadowRisk, getSettings: () => this.shadowEff(),
      getFeeMeta: (series) => this.feeMeta(series), log: (l, t) => this.logMsg(l, t.replace(/^PAPER/, 'PROVING (paper)')), getMarkets: () => this.markets, now: () => this.now(),
    });
    this.markets = new Map();
    this.cands = [];
    this.probeCands = []; // candidates eligible for a tiny exploration bet (see _evaluate → cand.explore), best first
    this.activityCands = []; // candidates eligible for an activity-floor bet (see _evaluate → cand.activity), cheapest first
    this.arbs = [];
    this.preds = [];
    this.predByTicker = new Map();
    this.lastLogged = new Map();
    this.seriesMeta = new Map();
    this.calibRules = [];
    this.priceTable = null; // market-calibration table learned from Kalshi's settled history (models/calibration.js)
    this.gates = {};
    this.niche = {}; // Edge Map: per-family sizing multiplier from earned evidence (niche.js)
    this.learned = {}; // per-model trust learned from its own resolved predictions (see learn.js)
    this.learnedSub = {}; // the same, per city / coin / league / index (Edge Map level 2)
    this.realism = {}; // per family: how much of the predicted profit the settled trades really earned (realism.js)
    this.famPause = {}; // families stood down for being significantly worse than predicted: { family: { until, since, reason } }
    this.seen = new Map(); // ticker → how many separate looks it has looked tradeable on (confirmation, see confirmed())
    this._sysEv = 0.4; // average evidence across families — scales the Turbo loss limits the system-level checks use
    this.logs = [];
    this.handlers = new Map();
    this.mcache = new Map();
    this.scan = { lastFull: 0, lastHot: 0, nMarkets: 0, nPred: 0, durMs: 0, errors: 0, busy: false, universe: {}, priority: null };
    this.timers = [];
    this.recent = new Map();
    this.doneArbs = new Map();
    this._ovn = new Map(); // overnight strategy: ticker → the UTC hour it was last evaluated in (one decision per market per hour, as in the backtest)
    this._tf = new Map(); // tick floor: ticker → { n, last } looks it has been eligible on
    this.stratNote = {}; // why each rule-based strategy did or did not trade last time (shown in the status)
    this.idle = null; // set by idleCheck() while the bot is on but has not bought anything for a while: { ts, hours, headline, blockers, topReasons }
    this._lastIdleLog = 0;
    this.running = false;
    this._lastPersist = 0;
    this._lastResolve = 0;
    this._lastGate = 0;
    this._lastLearn = 0;
    this._lastReconcile = 0;
    this._lastCal = 0;
    this._calBusy = false;
    this.quick = { running: false, last: null, progress: null, lastFullTs: 0 }; // Quick Learn (quicklearn.js)
    this.funnel = {}; // per family, last full scan: how many markets were seen / priced / logged / tradeable, and why the rest were not
    this.tune = null; // last auto-tune result
    this._chk = new Map(); // ticker → last time the resolver asked Kalshi about it (round-robin, so unsettled markets cannot block the queue)
    this.deep = { running: false, last: null, progress: null }; // historical deep scan (deepscan.js)
    this._evCache = new Map(); // ticker → { t, r }: event-family predictions (cross-venue searches) are reused for 10 minutes
  }

  shadowSettings() { return this.s.mode === 'live' ? { ...this.s, mode: 'paper', liveArmed: false } : this.s; }
  /** the settings the engine actually trades with right now: yours, with small-account Turbo blended in while equity is small */
  eff() { return effectiveSettings(this.s, this._eq, this._sysEv); }
  shadowEff() { return effectiveSettings(this.shadowSettings(), this._eqShadow, this._sysEv); }
  /** settings for ONE candidate: Turbo's lot is scaled by how much its model family (and city/coin/league) has earned */
  candSettings(ev, shadow = false) { return shadow ? effectiveSettings(this.shadowSettings(), this._eqShadow, ev) : effectiveSettings(this.s, this._eq, ev); }
  /** refresh the equity figures that decide whether Turbo is on */
  _syncEquity() {
    const t = this.now();
    this._eq = this.ledger.snapshot(this.markets, t).equity;
    this._eqShadow = this.ledgers.paper.snapshot(this.markets, t).equity;
  }
  /** 0…1: how much of small-account Turbo is active (for the UI and ranking) */
  turbo() { return growthWeight(this.s, this._eq); }
  get ledger() { return this.ledgers[this.s.mode === 'live' ? 'live' : 'paper']; }

  on(type, fn) { if (!this.handlers.has(type)) this.handlers.set(type, []); this.handlers.get(type).push(fn); }
  emit(type, data) { for (const f of this.handlers.get(type) || []) { try { f(data); } catch (e) { console.error(e); } } }
  logMsg(level, text) {
    const e = { ts: this.now(), level, text };
    this.logs.push(e);
    if (this.logs.length > 500) this.logs.shift();
    this.emit('log', e);
    if (level === 'trade') this._persistSoon(); // every fill / sell / settlement is saved within a moment, not at the next 20 s save
  }
  _persistSoon() {
    if (this._psTimer) return;
    this._psTimer = setTimeout(() => { this._psTimer = null; this.persist(true).catch(() => {}); }, 250);
    this._psTimer.unref?.();
  }

  _makeClient() { return new KalshiClient({ env: this.s.env, proxy: this.isDemo || isNativeApp() ? '' : desktopRelayUrl() || this.s.proxy, // the Android app calls Kalshi directly; the desktop app relays through itself; a relay is only for the website
      signer: this.signer, fetchImpl: this.fetchImpl, rps: this.isDemo ? 1000 : 8, orderApi: this.s.exec?.orderApi || 'auto', stats: this.kalshiStats || (this.kalshiStats = { requests: 0, errors: 0, last: null, lastError: null, lastOk: null, lastFail: null, ms: null }) }); }

  async init() {
    const st = this.store;
    for (const mode of this._bookModes()) {
      const saved = await st.get('kv', `ledger:${mode}`);
      if (saved) this.ledgers[mode] = Ledger.from(saved);
    }
    this.executor.ledger = this.ledger; this.shadow.ledger = this.ledgers.paper;
    try { const j = (await st.all('orders')).filter((x) => x && x.ts).sort((a, b) => a.ts - b.ts).slice(-1500); this.executor.journal = j; } catch { /* no journal yet */ }
    const kill = await st.get('kv', 'kill');
    if (kill?.on) {
      // A stop the ENGINE tripped by itself (the old drawdown kill switch, or the last-resort stop) must not leave the bot switched off for good:
      // with the capital governor on, it is cleared at start-up, and auto-trade — which that stop turned off — is switched back on. A kill switch the owner pulled stays.
      const byEngine = kill.auto === true || /^max drawdown/i.test(String(kill.reason || ''));
      if (byEngine && this.s.risk?.hardStops !== true) {
        await st.del('kv', 'kill'); await st.del('kv', 'autoOffByRisk');
        this.s.autoTrade = true;
        this.logMsg('info', `cleared an automatic safety stop (${kill.reason}) — the capital governor now sizes bets down in a drawdown instead of switching trading off; auto-trade is back on`);
      } else this.risk.kill = kill;
    }
    this.famPause = (await st.get('kv', 'famPause')) || {};
    this._ms = (await st.get('kv', 'milestones')) || {};
    try {
      const cb = await st.get('kv', 'calibBook'); if (cb) this.calib = CalibrationBook.from(cb);
      const ft = await st.get('kv', 'fcTrack'); if (ft) this.fc = new ForecastTracker(ft);
      const vb = await st.get('kv', 'volBook'); if (vb) this.vol = new VolBook(vb);
      const ss = await st.get('kv', 'srcScores'); if (ss) { this.srcScores = new SourceScores(ss); this.news.scores = this.srcScores; }
      this.stack = (await st.get('kv', 'stack')) || {};
      const op = await st.get('kv', 'opp'); if (Array.isArray(op)) this.opp = new Map(op);
    } catch (e) { this.logMsg('warn', 'could not restore learned state: ' + e.message); }
    this.calibRules = (await st.get('kv', 'calibRules'))?.rules || [];
    { const pt = await st.get('kv', 'priceTable'); if (pt?.cells) this.priceTable = PriceTable.from(pt); }
    const wcal = await st.get('kv', 'weatherCal');
    if (wcal?.cal && !Object.keys(this.s.weather.cal || {}).length) this.s.weather.cal = wcal.cal;
    for (const [k, v] of await st.entries('series')) this.seriesMeta.set(k, v);
    const preds = await st.all('predictions');
    preds.sort((a, b) => a.ts - b.ts);
    this.preds = preds;
    this._trimPreds(true);
    for (const r of this.preds) if (r.src !== 'backfill') this.lastLogged.set(r.ticker, r.ts);
    this.quick.last = (await st.get('kv', 'quickLearn')) || null;
    this.deep.last = (await st.get('kv', 'deepScan')) || null;
    this.tune = (await st.get('kv', 'autoTune')) || null;
    this.refreshGates();
    this.refreshLearn();
    this.logMsg('info', `engine ready — ${this.preds.length} logged predictions, ${this.calibRules.length} calibration rules, mode=${this.s.mode}`);
  }

  /** save one order-journal line (the oldest are dropped past 1,500) */
  _journalPut(e) {
    const key = `${String(e.ts).padStart(14, '0')}-${(this._jn = (this._jn || 0) + 1)}`;
    e.id = key;
    this.store.put('orders', key, e)?.catch?.(() => {});
    const j = this.executor.journal;
    if (j.length >= 1500 && j[0]?.id) this.store.del('orders', j[0].id)?.catch?.(() => {});
  }

  async setSigner(keyId, pem) {
    this.signer = keyId && pem ? await Signer.create(keyId, pem) : null;
    this.client = this._makeClient();
  }
  /** demo engine only: a stand-in "key" so the live-order pipeline can be exercised against the simulated exchange */
  useDemoAccount() {
    if (!this.isDemo) throw new Error('practice account exists only in demo mode');
    this.signer = { keyId: 'demo-practice-account', demo: true, sign: async () => ({}) };
    this.client = this._makeClient();
  }
  applySettings() {
    this.client = this._makeClient();
    this.executor.ledger = this.ledger;
    if (this.s.mode !== 'live') this.s.liveArmed = false;
    this.emit('update');
  }
  async setPriceTable(t) {
    this.priceTable = t;
    await this.store.put('kv', 'priceTable', JSON.parse(JSON.stringify(t)));
  }
  async setCalibRules(rules) {
    this.calibRules = rules;
    await this.store.put('kv', 'calibRules', { rules, ts: this.now() });
  }

  feeMeta(series) {
    const m = this.seriesMeta.get(series);
    return { feeType: m?.feeType || 'quadratic', multiplier: m?.multiplier ?? 1 };
  }

  // ------------------------------------------------------------------ lifecycle
  start() {
    if (this.running) return;
    this.running = true;
    this._startedAt = this.now();
    this.logMsg('info', 'engine started');
    const fullLoop = async () => {
      while (this.running) {
        await this.scanFull();
        await sleep(this.s.scan.fullEverySec * 1000);
      }
    };
    const hotLoop = async () => {
      await sleep(8000);
      while (this.running) {
        await this.scanHot();
        await sleep(this.eff().scan.hotEverySec * 1000);
      }
    };
    fullLoop(); hotLoop();
  }
  stop() { this.running = false; this.logMsg('info', 'engine stopped'); this.persist(true); }

  // ------------------------------------------------------------------ scanning
  async scanFull() {
    if (this.scan.busy) return;
    this.scan.busy = true;
    const t0 = this.now();
    try {
      const nowS = Math.floor(this.now() / 1000);
      const H = this.s.scan.horizonHours;
      let raw;
      try {
        raw = await this.client.closingBetween({ fromTs: nowS, toTs: nowS + H * 3600, maxPages: this.s.scan.maxPages, mve: this.s.scan.includeCombos ? '' : 'exclude' });
      } catch (e) {
        this.logMsg('warn', `closing-window query failed (${e.message}); falling back to status=open`);
        raw = await this.client.openMarkets({ maxPages: this.s.scan.maxPages });
      }
      const inWindow = (m) => (m.status === 'active' || m.status === 'open') && m.marketType !== 'scalar' && m.closeMs && m.closeMs > this.now() && m.closeMs < this.now() + H * 3600_000 && (m.bid !== null || m.ask !== null);
      let all = raw.map(normalizeMarket).filter(inWindow);
      await this.loadSeriesMeta(all);
      // the general pages above fill up with sports props on a busy day: the series that have a real model are asked for by name
      await this.addPriorityMarkets(all, inWindow);
      // Elections, politics, economics, culture, tech & science and world questions usually close weeks out: scan those too (liquid ones only)
      const LD = this.s.scan.longHorizonDays ?? 0;
      if (LD > H / 24) {
        try {
          const far = (await this.client.closingBetween({ fromTs: nowS + H * 3600, toTs: nowS + LD * 86400, maxPages: this.s.scan.longMaxPages ?? 3, mve: 'exclude' })).map(normalizeMarket)
            .filter((m) => (m.status === 'active' || m.status === 'open') && m.marketType !== 'scalar' && m.closeMs && isNum(m.bid) && isNum(m.ask) && (m.volume24h || 0) >= (this.s.scan.longMinVolume ?? 200));
          await this.loadSeriesMeta(far);
          const seen = new Set(all.map((m) => m.ticker));
          for (const m of far) { if (seen.has(m.ticker)) continue; const c = classify(m, this.seriesMeta.get(m.series)); if (EVENT_FAMS.has(c.family)) { m.cls = c; all.push(m); } }
        } catch (e) { this.logMsg('warn', `long-dated scan skipped: ${e.message}`); }
      }
      this.mcache.clear();
      const next = new Map(all.map((m) => [m.ticker, m]));
      for (const [k, v] of this.markets) if (!next.has(k) && (this.ledger.positions.has(`${k}|yes`) || this.ledger.positions.has(`${k}|no`))) next.set(k, v);
      this.markets = next;
      const universe = {};
      for (const m of all) { m.cls = m.cls || classify(m, this.seriesMeta.get(m.series)); universe[m.cls.category] = (universe[m.cls.category] || 0) + 1; }
      this.scan.universe = universe;
      this.scan.nMarkets = all.length;
      this._funnel = {};
      const cands = await this.evaluateMarkets(all, { count: true });
      this.funnel = this._funnel; this._funnel = null;
      this.probeCands = cands.filter((c) => c.explore || c.starter).sort((a, b) => this.probeScore(b) - this.probeScore(a)).slice(0, 150);
      this.activityCands = cands.filter((c) => c.activity).sort((a, b) => this.activityScore(b) - this.activityScore(a)).slice(0, 80);
      this.cands = cands.sort((a, b) => b.evCons - a.evCons).slice(0, 800);
      if (this.s.models.arbitrage) this.arbs = findArbs(all, (sr) => this.feeMeta(sr));
      this.scan.lastFull = this.now();
      this.scan.nPred = cands.length;
      await this.housekeeping();
      await this.autoTrade();
    } catch (e) {
      this.scan.errors++;
      this.logMsg('error', `scan failed: ${e.message}`);
    } finally {
      this.scan.durMs = this.now() - t0;
      this.scan.busy = false;
      this.emit('update');
    }
  }

  /**
   * Fetch every open market of the model-backed series (temperature, rain, snow, crypto, indices, league games) by series ticker and add the ones
   * the general scan missed. Never throws and never blocks the scan: a series that fails is counted in `scan.priority` and skipped; a series that
   * had no open markets is not asked again for 30 minutes. Mutates `all`.
   */
  async addPriorityMarkets(all, inWindow) {
    const info = this.scan.priority = { series: 0, fetched: 0, added: 0, errors: 0, lastError: '', byFamily: {} };
    if (this.s.scan.prioritySeries === false) return info;
    try {
      // Kalshi's full series list normally arrives with loadSeriesMeta; when it did not, ask for the four categories that matter
      if (!hasPriorityMeta(this.seriesMeta) && !(this._prioMetaTry && this.now() - this._prioMetaTry < 10 * 60_000)) {
        this._prioMetaTry = this.now();
        await pMap(PRIORITY_CATEGORIES, async (cat) => {
          try {
            for (const x of await this.client.seriesList(cat)) {
              if (!x?.ticker || this.seriesMeta.has(x.ticker)) continue;
              this.seriesMeta.set(x.ticker, { feeType: x.fee_type || 'quadratic', multiplier: Number.isFinite(+x.fee_multiplier) ? +x.fee_multiplier : 1, category: x.category || cat, title: x.title, ts: this.now() });
            }
          } catch (e) { info.errors++; info.lastError = String(e.message || e).slice(0, 160); }
        }, 2);
      }
      const names = prioritySeries(this.seriesMeta, { max: this.s.scan.priorityMax ?? 160, extra: hasPriorityMeta(this.seriesMeta) ? [] : SEED_PRIORITY_SERIES });
      info.series = names.length;
      const have = new Set(all.map((m) => m.ticker));
      const empty = this._prioEmpty || (this._prioEmpty = new Map());
      const fresh = [];
      await pMap(names, async (sr) => {
        const t = empty.get(sr);
        if (t && this.now() - t < 30 * 60_000) return;
        try {
          const rows = (await this.client.openMarketsBySeries(sr, { maxPages: this.s.scan.priorityPages ?? 2 })).map(normalizeMarket).filter(inWindow);
          info.fetched++;
          if (!rows.length) { empty.set(sr, this.now()); return; }
          empty.delete(sr);
          for (const m of rows) if (!have.has(m.ticker)) { have.add(m.ticker); fresh.push(m); }
        } catch (e) { info.errors++; info.lastError = `${sr}: ${String(e.message || e).slice(0, 140)}`; }
      }, 4);
      if (empty.size > 2000) empty.clear();
      if (fresh.length) {
        await this.loadSeriesMeta(fresh);
        for (const m of fresh) { m.cls = classify(m, this.seriesMeta.get(m.series)); info.byFamily[m.cls.family] = (info.byFamily[m.cls.family] || 0) + 1; all.push(m); }
      }
      info.added = fresh.length;
      if (info.errors && !info.fetched) this.logMsg('warn', `priority series fetch failed (${info.lastError}) — only the general scan is used`);
    } catch (e) { info.errors++; info.lastError = String(e.message || e).slice(0, 160); this.logMsg('warn', `priority series fetch skipped: ${info.lastError}`); }
    return info;
  }

  async scanHot() {
    if (this.scan.busy || !this.cands.length && !this.ledger.positions.size) return;
    this.scan.busy = true;
    try {
      const hot = new Set();
      for (const c of this.cands.slice(0, 60)) if (c.evCons > -0.01) hot.add(c.ticker);
      for (const c of this.probeCands.slice(0, 40)) hot.add(c.ticker);
      for (const c of this.activityCands.slice(0, 20)) hot.add(c.ticker);
      for (const p of this.ledger.positions.values()) hot.add(p.ticker);
      for (const o of this.ledger.resting) hot.add(o.ticker);
      const tickers = [...hot];
      const fresh = [];
      for (let i = 0; i < tickers.length; i += 50) {
        const ms = await this.client.marketsByTickers(tickers.slice(i, i + 50));
        for (const raw of ms) { const m = normalizeMarket(raw); m.cls = classify(m, this.seriesMeta.get(m.series)); fresh.push(m); this.markets.set(m.ticker, m); }
      }
      this.executor.settleFromMarkets(fresh);
      this.executor.tickResting(this.markets);
      await this.executor.pollLiveResting();
      const live = fresh.filter((m) => m.status === 'active' || m.status === 'open');
      for (const m of live) m.cls = m.cls || classify(m, this.seriesMeta.get(m.series));
      const upd = await this.evaluateMarkets(live);
      const byT = new Map(this.cands.map((c) => [c.ticker, c]));
      for (const c of upd) byT.set(c.ticker, c);
      this.cands = [...byT.values()].sort((a, b) => b.evCons - a.evCons).slice(0, 800);
      { const refreshed = new Set(upd.map((c) => c.ticker)), closed = new Set(fresh.filter((m) => !(m.status === 'active' || m.status === 'open')).map((m) => m.ticker));
        this.probeCands = [...this.probeCands.filter((c) => !refreshed.has(c.ticker) && !closed.has(c.ticker)), ...upd.filter((c) => c.explore || c.starter)].sort((a, b) => this.probeScore(b) - this.probeScore(a)).slice(0, 150);
        this.activityCands = [...this.activityCands.filter((c) => !refreshed.has(c.ticker) && !closed.has(c.ticker)), ...upd.filter((c) => c.activity)].sort((a, b) => this.activityScore(b) - this.activityScore(a)).slice(0, 80); }
      await this.executor.manageExits(this.markets, this.predByTicker);
      if (this.s.mode === 'live') { this.shadow.settleFromMarkets(fresh); this.shadow.tickResting(this.markets); await this.shadow.manageExits(this.markets, this.predByTicker); }
      this.scan.lastHot = this.now();
      await this.autoTrade();
      await this.housekeeping();
    } catch (e) {
      this.logMsg('warn', `hot refresh failed: ${e.message}`);
    } finally {
      this.scan.busy = false;
      this.emit('update');
    }
  }

  async loadSeriesMeta(markets) {
    // one request returns every series with its category and fee schedule (GET /series); refreshed daily
    if (!this._seriesBulkTs || this.now() - this._seriesBulkTs > 24 * 3600_000) {
      this._seriesBulkTs = this.now();
      try {
        const list = await this.client.seriesList();
        const rows = [];
        for (const x of list) {
          if (!x?.ticker) continue;
          const v = { feeType: x.fee_type || 'quadratic', multiplier: Number.isFinite(+x.fee_multiplier) ? +x.fee_multiplier : 1, category: x.category, title: x.title, sources: (x.settlement_sources || []).map((z) => z?.name).filter(Boolean).slice(0, 3), ts: this.now() };
          this.seriesMeta.set(x.ticker, v); rows.push([x.ticker, v]);
        }
        if (rows.length) await this.store.bulkPut('series', rows);
      } catch (e) { this._seriesBulkTs = this.now() - 23 * 3600_000; this.logMsg('warn', `series list unavailable (${e.message}) — reading series one by one`); }
    }
    const need = [...new Set(markets.map((m) => m.series))].filter((sr) => { const v = this.seriesMeta.get(sr); return !v || this.now() - v.ts > 24 * 3600_000; });
    // model families first — their fee type matters most
    need.sort((a, b) => (/^KX(HIGH|LOW|BTC|ETH|NBA|NFL|NHL|MLB)/.test(b) ? 1 : 0) - (/^KX(HIGH|LOW|BTC|ETH|NBA|NFL|NHL|MLB)/.test(a) ? 1 : 0));
    await pMap(need.slice(0, 40), async (sr) => {
      let v;
      try {
        const x = await this.client.series(sr);
        v = { feeType: x.fee_type || 'quadratic', multiplier: Number.isFinite(+x.fee_multiplier) ? +x.fee_multiplier : 1, category: x.category, title: x.title, ts: this.now() };
      } catch { v = { feeType: 'quadratic', multiplier: 1, failed: true, ts: this.now() - 23 * 3600_000 }; }
      this.seriesMeta.set(sr, v);
      await this.store.put('series', sr, v);
    }, 4);
  }

  async predict(m) {
    const cls = m.cls || classify(m);
    const ctx = { sources: this.sources, settings: this.s, cache: this.mcache, now: this.now, calibRules: this.calibRules, priceTable: this.priceTable, fc: this.fc, vol: this.vol, stack: this.stack, news: this.s.signals?.enabled !== false && this.s.signals?.news !== false ? this.news : null };
    let pred = null;
    let cls2 = cls;
    if (cls.family === 'weather' && this.s.models.weather) pred = await predictWeather(m, cls, ctx);
    else if (cls.family === 'rain' && this.s.models.rain) pred = await predictRain(m, cls, ctx);
    else if (cls.family === 'crypto' && this.s.models.crypto) pred = await predictCrypto(m, cls, ctx);
    else if (cls.family === 'finance' && this.s.models.finance) pred = await predictFinance(m, cls, ctx);
    else if (cls.family === 'sports' && this.s.models.sports) pred = await predictSports(m, cls, ctx);
    else if (cls.family === 'snow' && this.s.models.snow) pred = await predictSnow(m, cls, ctx);
    else if ((cls.family === 'politics' || cls.family === 'elections') && this.s.models[cls.family] !== false) {
      pred = await this._cachedEvent(m, () => predictPolitics(m, cls, ctx));
      if (pred) pred = { ...pred, family: cls.family };
    } else if (EVENT_FAMILIES.includes(cls.family) && this.s.models[cls.family] !== false) {
      pred = await this._cachedEvent(m, () => predictEvents(m, cls, ctx));
    }
    // a validated price-pattern rule (models/calibration.js) covers markets the specialist model has no tradeable opinion on
    if ((!pred || pred.tradeable === false) && this.s.models.calibration) { const c = predictCalibration(m, cls, ctx); if (c) { pred = c; cls2 = { ...cls, family: 'other' }; } } // 'other' → the row is filed under the calibration family
    // nothing else has an opinion on this market: price it from Kalshi's own settled history (research-only until that table has beaten the market out of sample)
    if (!pred && this.s.models.calibration) { const c = predictTable(m, cls, ctx); if (c) { pred = c; cls2 = { ...cls, family: 'other' }; } }
    return pred ? { pred, cls: cls2 } : null;
  }

  /** event-family predictions search other venues and news; reuse each one for 10 minutes so a scan of thousands of markets stays light */
  async _cachedEvent(m, fn) {
    const t = this.now(), key = `${m.ticker}|${m.title}|${m.yesSub}|${(m.rules || '').length}|${m.closeMs}`, hit = this._evCache.get(key);
    if (hit && t - hit.t < 10 * 60_000) return hit.r;
    const r = await fn();
    this._evCache.set(key, { t, r });
    if (this._evCache.size > 8000) this._evCache.delete(this._evCache.keys().next().value);
    return r;
  }

  /** per-family scan funnel (full scans only): what happened to every market the scanner saw */
  _fn(fam, key, msg) {
    const F = this._funnel;
    if (!F) return;
    const f = F[fam] || (F[fam] = { seen: 0, priced: 0, noForecast: 0, errors: 0, noPrice: 0, logged: 0, ready: 0, watch: 0, lastError: '' });
    f[key]++;
    if (msg) f.lastError = String(msg).slice(0, 160);
  }

  async evaluateMarkets(markets, { count = false } = {}) {
    if (!count) { const keep = this._funnel; this._funnel = null; try { return await this._evaluate(markets); } finally { this._funnel = keep; } }
    return this._evaluate(markets);
  }

  async _evaluate(markets) {
    this._syncEquity();
    const S = this.eff();
    const snap = this.ledger.snapshot(this.markets, this.now());
    const out = [];
    await pMap(markets, async (m) => {
      let r;
      const fam00 = m.cls?.family === 'other' ? (m.cls?.category === 'Other' ? 'other' : m.cls.category.toLowerCase()) : m.cls?.family || 'other';
      this._fn(fam00, 'seen');
      try { r = await this.predict(m); } catch (e) { this.scan.errors++; this._fn(fam00, 'errors', e?.message || e); return; }
      if (!r) { this._fn(fam00, 'noForecast'); return; }
      const { pred: raw, cls } = r;
      const meta = this.feeMeta(m.series);
      // scale the model's disagreement with the market by how much its track record has earned (learn.js)
      const fam0 = cls.family === 'other' ? raw.family : cls.family;
      const sub = subOf(fam0, raw.features);
      const subRec = sub ? this.learnedSub[`${fam0}|${sub}`] : null;
      // a city / coin / league with its own track record is trusted by THAT record; otherwise by its family's
      const rec = subRec && subRec.n >= (this.s.learn?.minResolved ?? 15) ? subRec : this.learned[fam0];
      // independent calibration (family / city-coin-league / market type / hours-to-settlement), then the learned trust in the model
      const leadH = m.closeMs ? (m.closeMs - this.now()) / 3_600_000 : NaN;
      const mkt = cls.market || cls.snowKind || cls.dir || raw.features?.kind || null;
      const cal = this.s.calib?.enabled === false || raw.family === 'calibration' ? null : this.calib.apply({ family: fam0, sub, mkt, leadH, p: raw.p });
      const pCal = cal ? cal.p : raw.p;
      const pred = this.s.learn?.enabled ? { ...raw, p: trust(pCal, midPrice(m), rec, this.s.learn) } : { ...raw, p: pCal };
      // an unproven family may not claim as big an edge over the market as a proven one (edge.js caps the disagreement)
      const proven = this.niche[fam0]?.status === 'proven';
      const ev = evaluateMarket(m, pred, S, meta, 20, { maxDisagree: proven ? S.edge.maxDisagreeProven : S.edge.maxDisagree });
      this._fn(fam0, 'priced');
      // log the prediction whenever the market has a price — scoring needs it even when there is nothing to buy right now
      if (isNum(ev.q)) { this.logPrediction(m, cls, raw, ev, meta, sub, { pCal, leadH, mkt }); this.lastQuote.set(m.ticker, { q: midPrice(m), ts: this.now() }); }
      if (this.lastQuote.size > 20000) this.lastQuote.delete(this.lastQuote.keys().next().value);
      if (!ev.best) { this._fn(fam0, 'noPrice'); return; }
      const b = ev.best;
      this.predByTicker.set(m.ticker, { p: ev.post.p, se: ev.post.se, ts: this.now(), tradeable: raw.tradeable !== false });
      const cand = {
        id: m.ticker, ticker: m.ticker, event: m.event, series: m.series, title: m.title, yesSub: m.yesSub, family: fam0, sub, category: cls.category,
        side: b.side, price: b.price, p: ev.post.p, pRaw: raw.p, q: ev.q, se: ev.post.se, seRaw: raw.se, w: ev.post.w, pSide: b.pSide, lcb: b.lcb, fee1: b.fee1, evPoint: b.evPoint, evCons: b.evCons, roi: b.evCons / b.price,
        closeMs: m.closeMs, bid: m.bid, ask: m.ask, askSize: m.askSize, bidSize: m.bidSize, feeMeta: meta, features: raw.features, note: raw.note, tradeable: raw.tradeable !== false, reasons: [...ev.reasons],
      };
      cand.cluster = clusterKey(cand);
      const sn = subNiche({ learnedSub: this.learnedSub, family: cand.family, sub, settings: S });
      cand.subStatus = sn.status;
      const rz = this.realismFor(cand.family); // how much of the predicted profit this family's settled trades really earned
      cand.realism = rz.mult;
      cand.turboEv = rz.paused ? 0 : turboEvidence(this.niche[cand.family], sn);
      cand.nicheMult = (this.niche[cand.family]?.mult ?? 1) * sn.mult * (rz.paused ? 0 : 1);
      const Sc = this.candSettings(cand.turboEv); // Turbo's lot, scaled by what THIS family has earned
      // event detection: has the price jumped without our model following (hold), did our model move first (fresh), is news breaking (size down)?
      let vd = { hold: false, mult: 1, fresh: false, reasons: [] };
      if (this.s.signals?.enabled !== false) {
        const mid = midPrice(m), t = this.now();
        const pw = this.priceWatch.push(m.ticker, mid, t), rv = this.revs.push(m.ticker, ev.post.p, mid, t);
        vd = verdict({ rev: rv, price: pw, news: raw.features?.news ? { burst: raw.features.news.z >= 3 && raw.features.news.sources >= 2, perHour: raw.features.news.perHour, velocityZ: raw.features.news.z } : null, cfg: this.s.signals });
        if (vd.fresh) cand.fresh = true;
        if (vd.hold) { cand.reasons.push(vd.reasons[0]); this.news.note({ type: 'price-jump', key: m.ticker, ts: t, text: `${m.title}: ${vd.reasons[0]}` }); }
        cand.signals = vd.reasons;
      }
      cand.nicheMult *= vd.mult;
      const book = b.side === 'yes' ? m.askSize : m.bidSize;
      const sz = this.risk.size(cand, snap, { maxCountBook: isNum(book) ? book : Infinity, mult: cand.nicheMult, feeFn: this.feeFnFor(cand, Sc), settings: Sc, realism: rz.mult });
      if (rz.paused) cand.reasons.push(`${cand.family} model stood down until ${new Date(rz.until).toISOString().slice(11, 16)}Z — ${rz.reason}`);
      if (sn.status === 'blocked') cand.reasons.push(`${sub} (${cand.family}) has not beaten the market over ${sn.n} settled predictions — sized to zero`);
      cand.count = sz.count; cand.stake = sz.stake;
      if (!cand.tradeable) cand.reasons.push(raw.note || 'research only');
      if (cand.reasons.length === 0) for (const r of sz.reasons) cand.reasons.push(r);
      if (!cand.count && !cand.reasons.length) cand.reasons.push('size is zero');
      cand.gatePass = !!this.gates[cand.family]?.pass;
      cand.status = cand.reasons.length === 0 ? 'ready' : b.evCons > 0 ? 'watch' : 'no-edge';
      // exploration (tiny bets that exist to find out): judged with a looser confidence margin than full-size bets.
      // The only things allowed to stand in the way are "the edge is below the full bar" and "this model is still research-only" — never spread,
      // thin book, win chance, a stood-down or blocked model. A research-only market-calibration table needs real data behind it first.
      cand.lcbProbe = b.pSide - (S.edge.probeZ ?? 0.5) * ev.post.se;
      cand.evProbe = cand.lcbProbe - b.price - b.fee1;
      const isTable = raw.features?.kind === 'table';
      // a thin book is no obstacle to a 1–3 contract bet (the order is checked against the book size again before it goes out): v6.12 lets these small bets use books of 2+ contracts
      const smallBook = isNum(b.side === 'yes' ? m.askSize : m.bidSize) && (b.side === 'yes' ? m.askSize : m.bidSize) >= 2;
      const soft = (r) => /^edge /.test(r) || (isTable && /research only/.test(r)) || (smallBook && /^thin book/.test(r));
      const tableOk = !isTable || ((raw.features?.tableN ?? 0) >= (S.edge.probeMinTable ?? 150) && (raw.features?.n ?? 0) >= 20);
      const softOnly = cand.reasons.length > 0 && cand.reasons.every(soft) && tableOk && !rz.paused && sn.status !== 'blocked' && cand.evProbe >= -0.05;
      const explorable = S.edge.explore !== false && softOnly;
      cand.explore = explorable && cand.evProbe >= (S.edge.exploreMinEdge ?? 0.01);
      cand.starter = explorable && !cand.explore && cand.evProbe >= (S.edge.starterMinEdge ?? -0.01);
      // activity floor (see edge.floor in config.js): same safety rules as exploration (only "edge below the bar" may stand in the way), plus a tight spread
      // and a bounded estimated cost per contract (point estimate: win chance − price − fee). Lets the bot stay active on markets that merely match their price.
      const spreadNow = isNum(m.ask) && isNum(m.bid) ? m.ask - m.bid : null;
      cand.activity = S.edge.floor !== false && softOnly && spreadNow !== null && spreadNow <= (S.edge.floorMaxSpread ?? 0.03) && cand.evPoint >= -(S.edge.floorMaxCost ?? 0);
      this._fn(cand.family, cand.status === 'ready' ? 'ready' : 'watch');
      this.noteSeen(cand);
      out.push(cand);
    }, 8);
    return out;
  }

  /** exact total fee for `n` contracts of this candidate (rounded the way Kalshi rounds it: fees.js) */
  feeFnFor(c, S = this.eff()) {
    const role = S.exec.style === 'maker' ? 'maker' : 'taker';
    return (n) => feeDollars({ price: c.price, count: n, role, ...(c.feeMeta || {}) });
  }

  logPrediction(m, cls, pred, ev, meta, sub = null, extra = {}) {
    const t = this.now();
    const tbl = pred.features?.kind === 'table';
    if (t - (this.lastLogged.get(m.ticker) || 0) < (tbl ? LOG_TABLE_MS : LOG_EVERY_MS)) return;
    if (tbl && !(isNum(m.ask) && isNum(m.bid) && m.ask - m.bid <= 0.15)) return; // a wide, empty quote says nothing about the price
    this.lastLogged.set(m.ticker, t);
    const row = { id: `${m.ticker}|${Math.floor(t / LOG_EVERY_MS)}`, ts: t, ticker: m.ticker, event: m.event, series: m.series, family: cls.family === 'other' ? pred.family : cls.family, sub, category: cls.category, p: ev.post.p, pRaw: pred.p, pCal: extra.pCal, leadH: isNum(extra.leadH) ? +extra.leadH.toFixed(2) : undefined, mkt: extra.mkt || undefined, comps: pred.features?.comps, se: pred.se, q: ev.q, bid: m.bid, ask: m.ask, closeMs: m.closeMs, feeMeta: meta, result: null };
    this.preds.push(row);
    this._fn(row.family, 'logged');
    if (this.preds.length > MAX_PREDS + MAX_BACKFILL + 2000) this._trimPreds();
    this.store.put('predictions', row.id, row);
  }

  /**
   * Keep the prediction log bounded (in memory AND in storage): the newest MAX_PREDS live rows and the newest MAX_BACKFILL Quick Learn rows.
   * Older rows are deleted from storage too, so the database cannot grow without limit on a bot that runs for months.
   */
  _trimPreds(quiet = false) {
    const live = [], bf = [];
    for (const r of this.preds) (r.src === 'backfill' ? bf : live).push(r);
    if (live.length <= MAX_PREDS && bf.length <= MAX_BACKFILL) return;
    const drop = [...live.slice(0, Math.max(0, live.length - MAX_PREDS)), ...bf.slice(0, Math.max(0, bf.length - MAX_BACKFILL))];
    const dropIds = new Set(drop.map((r) => r.id));
    this.preds = this.preds.filter((r) => !dropIds.has(r.id));
    for (const id of dropIds) this.store.del('predictions', id)?.catch?.(() => {});
    if (!quiet) this.logMsg('info', `prediction log trimmed (${dropIds.size} oldest rows archived out)`);
  }

  /** add Quick Learn replays (deduplicated by id), then re-score everything */
  addBackfill(rows) {
    const have = new Set(this.preds.filter((r) => r.src === 'backfill').map((r) => r.id));
    const fresh = rows.filter((r) => !have.has(r.id));
    if (fresh.length) {
      this.preds.push(...fresh);
      this.preds.sort((a, b) => a.ts - b.ts);
      this._trimPreds(true);
      this.store.bulkPut('predictions', fresh.map((r) => [r.id, r]))?.catch?.(() => {});
    }
    this.refitCalibration(); this.refreshGates(); this.refreshLearn();
    this.emit('update');
    return fresh.length;
  }

  /** Quick Learn (quicklearn.js): replay the models on Kalshi's recently settled markets. Runs in the background; safe to call any time. */
  async runQuickLearn({ force = false, light = false } = {}) {
    if (this.quick.running) return null;
    const L = this.s.learn || {};
    if (!force && L.quickLearn === false) return null;
    this.quick.running = true; this.quick.progress = { done: 0, total: 0, text: 'Starting…' }; this.emit('update');
    this.logMsg('info', 'Quick Learn: replaying the models on Kalshi\'s recently settled markets…');
    try {
      const sum = await quickLearn(this, { ...(light ? { days: 2, maxMarkets: 200, maxSeries: 20 } : {}), onProgress: (p) => { this.quick.progress = p; this.emit('update'); } });
      sum.light = !!light;
      if (!light) this.quick.lastFullTs = sum.ts;
      this.quick.last = sum;
      await this.store.put('kv', 'quickLearn', sum);
      const bf = Object.entries(sum.backfill).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
      this.logMsg('info', `Quick Learn done in ${Math.round(sum.durMs / 1000)}s — ${sum.settled} settled markets, replayed predictions: ${bf}; ${sum.rules} price-pattern rule(s) passed the out-of-sample test${sum.problems?.length ? `; ${sum.problems.length} problem(s)` : ''}`);
      this.logMsg(sum.backfill && Object.keys(sum.backfill).length ? 'info' : 'warn', sum.headline);
      for (const p of (sum.problems || []).slice(0, 6)) this.logMsg('warn', `Quick Learn: ${p.text}${p.count > 1 ? ` (×${p.count})` : ''}${p.sample ? ` — ${p.sample}` : ''}`);
      return sum;
    } catch (e) { this.logMsg('warn', 'Quick Learn failed: ' + (e.message || e)); this.quick.last = { ts: this.now(), error: String(e.message || e) }; return null; }
    finally { this.quick.running = false; this.quick.progress = null; this.emit('update'); }
  }

  /** is the big historical scan due? Never done on this account, or older than `deepEveryDays` (a failed or empty one is retried after 30 minutes). */
  deepDue() {
    const L = this.s.learn || {};
    if (L.deepScan === false || L.quickLearn === false || this.deep.running || this.quick.running) return false;
    const last = this.deep.last;
    if (!last) return true;
    return this.now() - last.ts > (last.error || !last.snapshots ? 30 * 60_000 : (L.deepEveryDays ?? 7) * 86_400_000);
  }

  /**
   * The historical deep scan (deepscan.js): thousands of settled Kalshi markets with their pre-close prices, then a full Quick Learn that trains the
   * price table and tests price-pattern rules out of sample on all of it. Safe to call any time; never throws.
   */
  async runDeepScan() {
    if (this.deep.running || this.quick.running) return null;
    this.deep.running = true; this.deep.progress = { frac: 0.01, text: 'Starting the historical scan…' }; this.emit('update');
    this.logMsg('info', 'Deep scan: reading Kalshi\'s settled markets and their price history (a few minutes)…');
    const prog = (frac, text) => { this.deep.progress = { frac, text }; this.emit('update'); };
    try {
      const L = this.s.learn || {};
      const sum = await deepScan(this, { days: L.deepDays ?? 45, maxMarkets: this.isDemo ? 1500 : L.deepMaxMarkets ?? 12000, onProgress: (p) => prog(0.8 * p.frac, p.text) });
      prog(0.82, 'Training the models on everything read…');
      const q = await this.runQuickLearn({ force: true });
      sum.rules = q?.rules ?? 0;
      sum.beatsMarket = !!this.priceTable?.val?.ok;
      sum.trainedOn = this.priceTable?.n ?? 0;
      sum.durMs = this.now() - sum.ts;
      this.deep.last = sum;
      await this.store.put('kv', 'deepScan', sum);
      this.logMsg('info', `Deep scan done: ${sum.listed.toLocaleString('en-US')} settled markets listed, ${sum.read.toLocaleString('en-US')} read, ${sum.snapshots.toLocaleString('en-US')} price points; price model trained on ${sum.trainedOn.toLocaleString('en-US')}.`);
      return sum;
    } catch (e) {
      this.deep.last = { ts: this.now(), error: String(e.message || e), snapshots: 0 };
      await this.store.put('kv', 'deepScan', this.deep.last)?.catch?.(() => {});
      this.logMsg('warn', 'Deep scan failed: ' + (e.message || e) + ' — it retries on its own.');
      return null;
    } finally { this.deep.running = false; this.deep.progress = null; this.emit('update'); }
  }

  /** call every data source once so the Data sources page shows what really works from this device */
  probeSources(opts) { return probeSources(this, opts); }

  /**
   * Fill in names for positions the app did not open (and any older record that only has a ticker), and fetch the event title
   * ("Dallas at Seattle") for every trade so the detail sheet can say who played whom.
   */
  async enrichTrades(limit = 40) {
    const rows = [...this.ledgers.live.positions.values(), ...this.ledgers.live.closed, ...this.ledgers.paper.positions.values(), ...this.ledgers.paper.closed];
    const need = rows.filter((r) => !r.title || r.title === r.ticker || r.eventTitle === undefined);
    const tickers = [...new Set(need.map((r) => r.ticker))].slice(0, limit);
    let n = 0;
    for (const tk of tickers) {
      const ctx = await this.tradeContext(tk).catch(() => null);
      if (!ctx?.market) continue;
      const m = ctx.market, cls = classify(m, this.seriesMeta.get(m.series));
      for (const r of rows) {
        if (r.ticker !== tk) continue;
        if (!r.title || r.title === r.ticker) { r.title = m.title || r.title; r.category = cls.category; r.family = cls.family; r.closeMs = r.closeMs ?? m.closeMs; r.event = m.event || r.event; }
        if (!r.yesSub) r.yesSub = m.yesSub || '';
        r.eventTitle = ctx.eventTitle || '';
        n++;
      }
    }
    if (n) { await this.persist(true); this.emit('update'); }
    return n;
  }

  /** everything Kalshi says about one market and the event it belongs to (cached for a minute) */
  async tradeContext(ticker) {
    this._ctx = this._ctx || new Map();
    const hit = this._ctx.get(ticker);
    if (hit && this.now() - hit.t < 60_000) return hit.v;
    let raw = null;
    try { raw = (await this.client.marketsByTickers([ticker]))[0] || null; } catch { /* try the archive */ }
    if (!raw) raw = await this.client.historicalMarket(ticker).catch(() => null);
    if (!raw) return { market: this.markets.get(ticker) || null, eventTitle: '', eventSub: '' };
    const market = normalizeMarket(raw);
    let eventTitle = '', eventSub = '';
    if (market.event) { try { const r = await this.client.event(market.event); eventTitle = r?.event?.title || ''; eventSub = r?.event?.sub_title || ''; } catch { /* title only */ } }
    const v = { market, eventTitle, eventSub };
    this._ctx.set(ticker, { t: this.now(), v });
    if (this._ctx.size > 500) this._ctx.delete(this._ctx.keys().next().value);
    return v;
  }

  /** re-pick minEdge / zConf from all scored predictions; applied only if the later (held-out) part of the history agrees */
  autoTune() {
    const done = this.preds.filter((r) => r.result === 0 || r.result === 1);
    const r = tuneEntry(done, this.s);
    r.ts = this.now();
    if (r.applied) {
      const was = { minEdge: this.s.edge.minEdge, zConf: this.s.edge.zConf };
      if (Math.abs(was.minEdge - r.minEdge) > 1e-9 || Math.abs(was.zConf - r.zConf) > 1e-9) {
        this.s.edge.minEdge = r.minEdge; this.s.edge.zConf = r.zConf;
        this.logMsg('info', `auto-tune: minimum edge ${(was.minEdge * 100).toFixed(0)}¢ → ${(r.minEdge * 100).toFixed(0)}¢, confidence margin ${was.zConf} → ${r.zConf} (held-out test: ${r.test.n} trades, ROI ${(r.test.roi * 100).toFixed(1)}%)`);
        this.emit('settings');
      }
      r.was = was;
    }
    this.tune = r;
    this.store.put('kv', 'autoTune', r)?.catch?.(() => {});
    return r;
  }

  // ------------------------------------------------------------------ trading
  freshSize(c, ledger = this.ledger, risk = this.risk) {
    const snap = ledger.snapshot(this.markets, this.now());
    const book = c.side === 'yes' ? c.askSize : c.bidSize;
    const Sc = this.candSettings(c.turboEv ?? 1, ledger !== this.ledger);
    return risk.size(c, snap, { maxCountBook: isNum(book) ? book : Infinity, mult: c.nicheMult ?? 1, feeFn: this.feeFnFor(c, Sc), settings: Sc, realism: c.realism ?? 1 });
  }

  /** realised-edge multiplier for a model family, and whether it is currently stood down (see realism.js) */
  realismFor(fam) {
    const cfg = this.s.realism || {};
    if (cfg.enabled === false) return { mult: 1, paused: false };
    const p = this.famPause[fam], t = this.now();
    if (p && p.until > t) return { mult: 0, paused: true, until: p.until, reason: p.reason };
    let mult = realismMult(this.realism, fam, cfg);
    if (p && (this.realism[fam]?.n ?? 0) < 8) mult *= 0.5; // restarting after a stand-down: half size until it has fresh evidence
    return { mult, paused: false };
  }

  /**
   * Confirmation: a bet must look tradeable on `confirmScans` separate looks, at least `confirmGapSec` apart, with the price
   * not drifting more than `confirmDrift` between them. A single glitchy quote or stale feed then cannot trigger an order.
   */
  noteSeen(c) {
    const t = this.now();
    if (c.status !== 'ready' && !c.explore && !c.starter && !c.activity) { this.seen.delete(c.ticker); return; } // (small exploration bets need the same repeated looks)
    if (c.status !== 'ready') { /* fall through to the confirmation count only */ } else if (c.tradeable !== false && !this.opp.has(c.ticker)) { this.opp.set(c.ticker, { f: c.family, ts: t, taken: false }); if (this.opp.size > 6000) this.opp.delete(this.opp.keys().next().value); }
    const X = this.s.exec, e = this.seen.get(c.ticker);
    if (!e || e.side !== c.side || t - e.last > 6 * 60_000 || Math.abs(c.price - e.px) > (X.confirmDrift ?? 0.03)) { this.seen.set(c.ticker, { side: c.side, px: c.price, first: t, last: t, n: 1 }); return; }
    if (t - e.last >= (X.confirmGapSec ?? 15) * 1000) { e.n++; e.last = t; e.px = c.price; }
  }
  noteTaken(c) { const o = this.opp.get(c.ticker); if (o) o.taken = true; else this.opp.set(c.ticker, { f: c.family, ts: this.now(), taken: true }); }
  confirmed(c) {
    const need = this.s.exec.confirmScans ?? 1;
    return need <= 1 || (this.seen.get(c.ticker)?.n ?? 0) >= need;
  }

  async autoTrade() {
    if (!this.s.autoTrade || !this.running) return;
    this._syncEquity();
    const sys = this.risk.checkSystem(this.ledger.snapshot(this.markets, this.now()), this.now());
    if (!sys.ok) return;
    const X = this.eff().exec, maxN = X.maxPerCycle ?? 3, maxCat = X.maxPerCategoryPerCycle ?? 2;
    const w = this.turbo();
    // best first: big safe edge AND a high chance of actually winning (so the bot's wins are frequent, not just large).
    // In Turbo, faster-paying bets rank higher: a small account compounds on how often its money turns over.
    const ready = this.cands.filter((c) => c.status === 'ready').sort((a, b) => this.rankScore(b, w) - this.rankScore(a, w));
    if (w > 0) await this.recycleCapital(ready, w);
    const perCat = {}, events = new Set();
    let placed = 0;
    for (const c of ready) {
      if (placed >= maxN) break;
      if (!this.confirmed(c)) continue; // not yet seen tradeable on enough separate looks
      if ((this.recent.get(c.ticker) || 0) > this.now() - 120_000) continue;
      if (this.ledger.positions.has(`${c.ticker}|yes`) || this.ledger.positions.has(`${c.ticker}|no`)) continue; // never hold both sides of one market
      if ((perCat[c.category] || 0) >= maxCat || events.has(c.event)) continue; // spread bets across categories and events
      const prove = this.s.mode === 'live' && this.s.edge.requireGate && !c.gatePass; // not yet trusted with real money
      const sz = this.freshSize(c, prove ? this.ledgers.paper : this.ledger, prove ? this.shadowRisk : this.risk);
      if (!sz.count) continue;
      if (prove) {
        // 1) the proving ground: a paper trade on real prices, so the strategy builds its record
        let took = false;
        if (!this.ledgers.paper.positions.has(`${c.ticker}|yes`) && !this.ledgers.paper.positions.has(`${c.ticker}|no`)) {
          const pr = await this.shadow.submit({ ...c, count: sz.count, stake: sz.stake }, { gatePass: true });
          took = pr.ok;
        }
        // 2) "learn with small real bets": the same full-edge bet, for real, capped at a couple of dollars while the strategy is unproven
        if (this.s.edge.probationLive !== false && this.s.liveArmed && this.niche[c.family]?.status !== 'blocked' && this.learningOpen() < (this.eff().risk.probationMaxOpen ?? 4)) {
          const lz = this.freshSize(c);
          if (lz.count > 0) {
            const r = await this.executor.submit({ ...c, count: lz.count, stake: lz.stake }, { gatePass: false, probation: true });
            if (r.ok) { took = true; placed++; }
          }
        }
        this.recent.set(c.ticker, this.now());
        if (took) { this.noteTaken(c); perCat[c.category] = (perCat[c.category] || 0) + 1; events.add(c.event); }
        continue;
      }
      const r = await this.executor.submit({ ...c, count: sz.count, stake: sz.stake }, { gatePass: c.gatePass });
      this.recent.set(c.ticker, this.now());
      if (r.ok) { this.noteTaken(c); placed++; perCat[c.category] = (perCat[c.category] || 0) + 1; events.add(c.event); }
    }
    await this.exploreBets({ perCat, events, maxCat });
    await this.activityBets({ perCat, events, maxCat });
    await this.overnightBets().catch((e) => this.logMsg('warn', `overnight strategy: ${e.message}`));
    await this.tickFloorBets().catch((e) => this.logMsg('warn', `tick floor: ${e.message}`));
    if (this.s.models.arbitrage) {
      for (const a of this.arbs.slice(0, 3)) {
        const key = `${a.event}|${a.kind}`;
        if ((this.doneArbs.get(key) || 0) > this.now() - 10 * 60_000) continue;
        if (this.s.mode === 'live' && !this.s.exec.allowMultiLeg) continue;
        this.doneArbs.set(key, this.now());
        await this.executor.submitArb(a);
      }
    }
  }

  // ------------------------------------------------------------------ rule-based strategies (v6.10)
  /** every closed trade of one strategy, live and paper together: the record its gate is judged on */
  _stratRows(tag) { return [...this.ledgers.live.closedTrades(), ...this.ledgers.paper.closedTrades()].filter((r) => r.tag === tag); }

  /** record + gate + whether it trades real money right now, for both strategies (also part of the engine's state) */
  strategyStatus() {
    const O = this.s.strategies?.overnight || {}, T = this.s.strategies?.tickFloor || {};
    const ro = strategyRecord(this._stratRows('overnight')), rt = strategyRecord(this._stratRows('tickfloor'));
    const go = overnightGate(ro, O), gt = tickFloorGate(rt, T);
    const real = (on, gate) => this.s.mode === 'live' && on?.live === true && gate.pass && this.s.liveArmed;
    return {
      overnight: { enabled: O.enabled !== false, record: ro, gate: go, realMoney: !!real(O, go), wantsReal: O.live === true, note: this.stratNote.overnight || '' },
      tickFloor: { enabled: T.enabled !== false, record: rt, gate: gt, realMoney: !!real(T, gt), wantsReal: T.live === true, stop: tickFloorStop(this._stratRows('tickfloor'), this.now(), T), note: this.stratNote.tickFloor || '' },
    };
  }

  /** where a strategy's order goes: real money only when it earned it; otherwise paper (in Live mode the paper "proving ground" ledger) */
  _stratTarget(real) {
    const toPaper = this.s.mode === 'live' && !real;
    return toPaper ? { exec: this.shadow, ledger: this.ledgers.paper, risk: this.shadowRisk } : { exec: this.executor, ledger: this.ledger, risk: this.risk };
  }

  _tradedTickers() {
    const out = new Set();
    for (const L of [this.ledgers.paper, this.ledgers.live]) { for (const p of L.positions.values()) out.add(p.ticker); for (const c of L.closed) out.add(c.ticker); }
    return out;
  }

  /**
   * The validated overnight weather profile (overnight.js). Between 00:00 and 08:00 UTC, each daily-HIGH ladder market and KXRAIN market whose
   * climate day is today is evaluated once per hour with the lean proxy; if it clears the hiwin bar (win chance ≥ 75%, lower-bound edge ≥ 4¢ after
   * fees) it is bought and held to settlement. Earliest firing hour wins; a ticker already in either ledger is never bought twice.
   */
  async overnightBets() {
    const O = this.s.strategies?.overnight;
    if (!O || O.enabled === false || !this.s.autoTrade || !this.running) return 0;
    const now = this.now(), win = overnightWindow(now, O);
    if (!win.inWindow) { this.stratNote.overnight = 'waiting for the 00:00–08:00 UTC window'; return 0; }
    const st = this.strategyStatus().overnight;
    const { exec, ledger, risk } = this._stratTarget(st.realMoney);
    if (!risk.checkSystem(ledger.snapshot(this.markets, now), now).ok) { this.stratNote.overnight = 'a safety stop is active'; return 0; }
    const hourKey = `${win.day}T${win.hour}`, taken = this._tradedTickers();
    const ctx = { sources: this.sources, cache: this.mcache, now: this.now };
    let placed = 0, looked = 0;
    const todo = [...this.markets.values()].filter((m) => (m.status === 'active' || m.status === 'open') && overnightSpec(m) && !taken.has(m.ticker) && this._ovn.get(m.ticker) !== hourKey
      && (parseTickerDate(m.event) || parseTickerDate(m.ticker)) === win.day);
    if (!todo.length) { this.stratNote.overnight = `no covered market for ${win.day} is waiting for this hour's look`; return 0; }
    // fetch each forecast location once, a few at a time, so a first pass over ~65 locations does not take minutes (the source caches each for 15 minutes)
    const spots = new Map();
    for (const m of todo) { const sp = overnightSpec(m); spots.set(`${sp.kind}|${sp.lat}|${sp.lon}`, sp); }
    await pMap([...spots.values()], (sp) => this.sources.leanForecast(sp.lat, sp.lon, sp.tz, sp.kind === 'hi' ? 'temp' : 'precip').catch(() => null), 6);
    for (const m of todo) {
      const meta = this.feeMeta(m.series);
      const ev = await overnightEvaluate(m, ctx, undefined, meta, win);
      if (!ev.pred) continue; // no forecast right now: asked again on the next scan, not counted as this hour's look
      this._ovn.set(m.ticker, hourKey); looked++;
      if (this._ovn.size > 5000) this._ovn.delete(this._ovn.keys().next().value);
      const d = ev.decision;
      if (!d) continue;
      const snap = ledger.snapshot(this.markets, now);
      const mine = [...ledger.positions.values()].filter((p) => p.tag === 'overnight');
      if (mine.filter((p) => p.event === m.event).length >= (O.maxPerEvent ?? 2)) continue;
      const open = mine.reduce((a, p) => a + p.cost, 0);
      const cost1 = d.price + d.fee1;
      const reg = risk.regime(snap, now); // the capital governor sizes this strategy too, and raises its edge bar while recovering
      if (reg.edgeBoost > 1.01 && d.ev < 0.04 * reg.edgeBoost) { this.stratNote.overnight = `${m.ticker}: recovering (${reg.tier}) — only bets with at least ${(0.04 * reg.edgeBoost * 100).toFixed(1)}¢ edge for now`; continue; }
      const kelly = kellyStake({ lcb: d.lcb, cost: cost1, bankroll: Math.max(0, snap.equity), fraction: O.kellyFraction ?? 0.2 }) * reg.mult;
      const budget = Math.min(kelly, (O.maxPct ?? 0.06) * snap.equity, O.maxUsd ?? 25, snap.cash, (O.maxTotalPct ?? 0.30) * snap.equity - open);
      const book = d.side === 'yes' ? m.askSize : m.bidSize;
      let count = Math.floor(budget / cost1);
      if (isNum(book)) count = Math.min(count, Math.floor(book));
      const feeOf = (n) => feeDollars({ price: d.price, count: n, ...meta });
      while (count > 0 && count * d.price + feeOf(count) > budget + 1e-9) count--;
      if (count < 1) { this.stratNote.overnight = `${m.ticker}: a bet fits no contract at the current size limits`; continue; }
      const cand = {
        id: m.ticker, ticker: m.ticker, event: m.event, series: m.series, title: m.title, yesSub: m.yesSub, family: 'overnight', sub: ev.spec.kind, category: 'Weather',
        side: d.side, price: d.price, p: d.post, pRaw: ev.pred.p, q: (m.bid + m.ask) / 2, se: d.se, seRaw: ev.pred.se, pSide: d.pSide, lcb: d.lcb, fee1: d.fee1, evPoint: d.pSide - d.price - d.fee1, evCons: d.ev,
        closeMs: m.closeMs, bid: m.bid, ask: m.ask, askSize: m.askSize, bidSize: m.bidSize, feeMeta: meta, tradeable: true, reasons: [], cluster: `${ev.spec.code}|${ev.date}`,
        note: `Validated overnight profile (${ev.spec.kind === 'hi' ? 'daily high' : 'any rain'}, lean four-system forecast): win chance ${(d.pSide * 100).toFixed(0)}%, lower-bound edge ${(d.ev * 100).toFixed(1)}¢ after fees. Held to settlement.`,
        features: { kind: ev.spec.kind, code: ev.spec.code, date: ev.date, members: ev.members.map((x) => +x.toFixed(2)), utcHour: win.hour },
      };
      const r = await exec.submit({ ...cand, count, stake: count * d.price + feeOf(count) }, { strategy: 'overnight', gatePass: st.realMoney });
      if (r.ok && r.count > 0) { placed++; taken.add(m.ticker); this.noteTaken(cand); this.logMsg('info', `overnight strategy: ${d.side.toUpperCase()} ${r.count} ${m.ticker} @ ${(r.price * 100).toFixed(0)}¢ (${st.realMoney ? 'real money' : 'paper'})`); }
      else if (!r.ok) this.stratNote.overnight = `${m.ticker}: ${r.reason}`;
    }
    if (placed) this.stratNote.overnight = `${placed} bet(s) this scan`;
    else if (looked && !this.stratNote.overnight?.includes(':')) this.stratNote.overnight = `looked at ${looked} market(s) at ${win.hour}:00 UTC — none cleared the bar`;
    return placed;
  }

  /** Tick floor (tickfloor.js): buy the 99¢ side when the other side is bid at the 1¢ minimum; refuse if the 1¢ bid has moved; hold to the end. */
  async tickFloorBets() {
    const T = this.s.strategies?.tickFloor;
    if (!T || T.enabled === false || !this.s.autoTrade || !this.running) return 0;
    const now = this.now();
    const rows = this._stratRows('tickfloor');
    const stop = tickFloorStop(rows, now, T);
    if (!stop.ok) { this.stratNote.tickFloor = stop.reason; return 0; }
    const st = this.strategyStatus().tickFloor;
    const { exec, ledger, risk } = this._stratTarget(st.realMoney);
    if (!risk.checkSystem(ledger.snapshot(this.markets, now), now).ok) { this.stratNote.tickFloor = 'a safety stop is active'; return 0; }
    // confirmation: eligible on `confirmScans` separate looks, at least `confirmGapSec` apart
    const pool = [];
    for (const m of this.markets.values()) {
      const el = tickFloorEligible(m, now, T);
      if (!el.ok) { this._tf.delete(m.ticker); continue; }
      const e = this._tf.get(m.ticker) || { n: 0, last: 0 };
      // a look counts only when it is a NEW quote (the hot refresh runs the strategies again on a quote that has not been re-read) and far enough apart
      if (m.ts !== e.ts && now - e.last >= (T.confirmGapSec ?? 15) * 1000) { e.n++; e.last = now; e.ts = m.ts; }
      this._tf.set(m.ticker, e);
      if (e.n >= (T.confirmScans ?? 2)) pool.push({ m, el });
    }
    if (this._tf.size > 20000) this._tf.delete(this._tf.keys().next().value);
    if (!pool.length) { this.stratNote.tickFloor = 'no market is bid at the 1¢ floor right now'; return 0; }
    pool.sort((a, b) => a.m.closeMs - b.m.closeMs); // money turns over fastest first
    const taken = this._tradedTickers();
    let placed = 0;
    for (const { m, el } of pool) {
      if (placed >= 2) break;
      if (taken.has(m.ticker)) continue; // one bet per market, ever
      const held = [...ledger.positions.values()];
      if (held.some((p) => p.event === m.event && p.tag !== 'tickfloor')) continue; // never an event the bot already holds with another strategy
      const mine = held.filter((p) => p.tag === 'tickfloor');
      if (mine.filter((p) => p.event === m.event).length >= (T.maxPerEvent ?? 2)) continue;
      // read the market again right before buying: the 1¢ bid must still be there, on the same side
      let fresh = null;
      try { const raw = await this.client.marketsByTickers([m.ticker]); if (raw[0]) fresh = normalizeMarket(raw[0]); } catch { /* the order itself reads the book too */ }
      if (!fresh) continue;
      const again = tickFloorEligible(fresh, this.now(), T);
      if (!again.ok || again.side !== el.side) { this._tf.delete(m.ticker); this.stratNote.tickFloor = `${m.ticker}: the 1¢ bid moved — skipped`; continue; }
      const snap = ledger.snapshot(this.markets, now), meta = this.feeMeta(m.series);
      const reg = risk.regime(snap, now); // one loss here costs ~99¢ a contract, so it never sizes up — only down
      const sz = tickFloorSize({ price: again.price, equity: snap.equity * Math.min(1, reg.mult), cash: snap.cash, openCost: mine.reduce((a, p) => a + p.cost, 0), feeMeta: meta, cfg: T });
      if (!sz.count) { this.stratNote.tickFloor = `${m.ticker}: ${sz.reason}`; continue; }
      const book = again.side === 'yes' ? fresh.askSize : fresh.bidSize; // the side we buy: YES ask size, or the YES bid size for NO
      const count = isNum(book) ? Math.min(sz.count, Math.floor(book)) : sz.count;
      if (count < 1) continue;
      const fee1 = feeDollars({ price: again.price, count, ...meta }) / count;
      const cand = {
        id: m.ticker, ticker: m.ticker, event: m.event, series: m.series, title: m.title, yesSub: m.yesSub, family: 'tickfloor', category: this.markets.get(m.ticker)?.cls?.category || 'Other',
        side: again.side, price: again.price, p: again.side === 'yes' ? T.assumedWin : 1 - T.assumedWin, pRaw: null, q: (fresh.bid + fresh.ask) / 2, se: 0.01, pSide: T.assumedWin, lcb: T.assumedWin, fee1,
        evPoint: T.assumedWin - again.price - fee1, evCons: T.assumedWin - again.price - fee1, pointEv: true, closeMs: m.closeMs, bid: fresh.bid, ask: fresh.ask, askSize: fresh.askSize, bidSize: fresh.bidSize,
        feeMeta: meta, tradeable: true, reasons: [], note: `Tick floor: the ${again.floorSide.toUpperCase()} side is bid at the 1¢ minimum, so the ${again.side.toUpperCase()} side costs 99¢. 976 of 978 recorded cases paid out. Held to settlement.`,
      };
      cand.cluster = m.event;
      const r = await exec.submit({ ...cand, count, stake: sz.stake }, { strategy: 'tickfloor', gatePass: st.realMoney, minEv: T.minEdge, capUsd: sz.stake * 1.001 + 0.01 });
      this._tf.delete(m.ticker);
      if (r.ok && r.count > 0) { placed++; taken.add(m.ticker); this.logMsg('info', `tick floor: ${again.side.toUpperCase()} ${r.count} ${m.ticker} @ ${(r.price * 100).toFixed(0)}¢ (${st.realMoney ? 'real money' : 'paper'})`); }
      else if (!r.ok) this.stratNote.tickFloor = `${m.ticker}: ${r.reason}`;
    }
    if (placed) this.stratNote.tickFloor = `${placed} bet(s) this scan`;
    return placed;
  }

  // ------------------------------------------------------------------ exploration bets
  /** how good a tiny exploration bet looks: expected profit per contract (judged with the looser probe margin), weighted by the chance of winning, and a small preference for markets that settle soon (results arrive sooner) */
  probeScore(c) {
    const hours = Math.max(0.1, ((c.closeMs || this.now()) - this.now()) / 3600_000);
    return (c.evProbe ?? -1) * (c.pSide ?? 0.5) - 0.0006 * Math.min(hours, 48);
  }

  /**
   * Exploration bets (ledger tag 'explore') currently open, what was spent on those opened today (UTC day), and the record of every exploration
   * bet that has settled — per model family and per "arm" (family · category · side), read from the ledger so it survives restarts.
   */
  exploreStats(ledger = this.ledger) {
    const today = new Date(this.now()).toISOString().slice(0, 10), day = (ts) => new Date(ts || 0).toISOString().slice(0, 10);
    let open = 0, spent = 0;
    for (const p of ledger.positions.values()) if (p.tag === 'explore') { open++; if (day(p.openedAt) === today) spent += p.cost; } // (a position's cost already includes its fees)
    const byFam = {}, byArm = {};
    const add = (o, k, c) => { const f = o[k] || (o[k] = { n: 0, cost: 0, pnl: 0, w: 0, s2: 0 }); const r = c.cost > 0 ? c.pnl / c.cost : 0; f.n++; f.cost += c.cost; f.pnl += c.pnl; f.w += c.pnl > 0 ? 1 : 0; f.s2 += r * r; };
    for (const c of ledger.closedTrades()) if (c.tag === 'explore') {
      if (day(c.openedAt) === today) spent += c.cost;
      add(byFam, c.family, c); add(byArm, armKey(c), c);
    }
    return { open, spent, byFam, byArm };
  }

  /** every settled own trade, live or paper: how many the bot has to learn from (starter bets switch themselves off once there are enough) */
  settledOwnTrades() { return this.ledger.botTrades().length; }

  /**
   * Small bets that exist to find out. Two kinds, both tiny (edge.exploreUsd), few at a time (exploreMaxOpen), capped per day (exploreDailyUsd):
   *   • probes   — the estimated edge after fees is positive when judged with a looser margin (probeZ) than full-size bets use. If an arm
   *                (family · category · side) has earned money over ≥ 8 settled probes, its next bets are bigger (up to 3×); if it has lost
   *                clearly (≥ 8 settled, ROI below −25%) it stops. This is the loop that keeps moving money toward what works.
   *   • starters — until the bot has `starterBets` settled trades of its own, bets whose estimated cost is no worse than about a cent a contract,
   *                preferring markets that settle soon, so real results start arriving within hours. They end on their own once the record exists.
   * Everything is tagged "exploration" in the trade log.
   */
  async exploreBets({ perCat = {}, events = new Set(), maxCat = 2 } = {}) {
    const S = this.eff(), E = S.edge;
    if (E.explore === false || !this.s.autoTrade || !this.running) return 0;
    const live = this.s.mode === 'live';
    if (live && !(this.s.liveArmed && E.probationLive !== false)) return 0;
    const st = this.exploreStats();
    const openMax = E.exploreMaxOpen ?? 8, per = 2;
    if (st.open >= openMax) return 0;
    const lscale = this.learningScale();
    if (!(lscale > 0)) return 0; // deep in a hole, or the day's loss budget is nearly used: capital goes to full-edge bets only
    const starters = (E.starterBets ?? 30) > this.settledOwnTrades();
    let snap = this.ledger.snapshot(this.markets, this.now());
    // the dollar budget also shrinks with the account: $10 a day is nothing on $1,000 and 40% of $25 (never below two bets' worth); while recovering it shrinks with the governor (never below one bet)
    const dayMax = Math.max(E.exploreUsd ?? 1.5, lscale * Math.min(E.exploreDailyUsd ?? 10, Math.max(2 * (E.exploreUsd ?? 1.5), (E.exploreDailyPct ?? 0.15) * Math.max(0, snap.equity))));
    if (st.spent >= dayMax) return 0;
    const pool = this.probeCands.filter((c) => c.explore || (starters && c.starter)).sort((a, b) => (b.explore - a.explore) || (this.probeScore(b) - this.probeScore(a)));
    let placed = 0, spent = st.spent, open = st.open;
    for (const c of pool) {
      if (placed >= per || open >= openMax) break;
      if (!this.confirmed(c)) continue;
      if ((this.recent.get(c.ticker) || 0) > this.now() - 120_000) continue;
      if (this.ledger.positions.has(`${c.ticker}|yes`) || this.ledger.positions.has(`${c.ticker}|no`)) continue;
      if ((perCat[c.category] || 0) >= maxCat || events.has(c.event)) continue;
      if (this.niche[c.family]?.status === 'blocked' || this.realismFor(c.family).paused) continue;
      const f = st.byFam[c.family], arm = st.byArm[armKey(c)];
      if (f && f.n >= 10 && f.cost > 0 && f.pnl / f.cost < -0.2) continue; // its exploration bets have lost clearly: stop exploring it
      if (arm && arm.n >= 8 && arm.cost > 0 && arm.pnl / arm.cost < -0.25) continue; // …and so has this narrower arm
      // an arm that has earned money gets a bigger next bet (still tiny): 1× → 3×
      let mult = 1;
      if (arm && arm.n >= 8 && arm.cost > 0) { const roi = arm.pnl / arm.cost, sd = Math.sqrt(Math.max(1e-9, arm.s2 / arm.n - roi * roi)), t = roi / (sd / Math.sqrt(arm.n)); if (roi > 0.03 && t >= 1) mult = Math.min(3, 1 + 8 * roi); }
      const budget = (E.exploreUsd ?? 1.5) * mult;
      const fee = this.feeFnFor(c, S);
      let count = Math.max(1, Math.floor(budget / (c.price + c.fee1)));
      while (count > 1 && count * c.price + fee(count) > budget + 1e-9) count--;
      const cost = count * c.price + fee(count);
      if (cost > snap.cash + 1e-9 || spent + cost > dayMax + 1e-9) continue;
      if (this.smallBetBlocked(c, cost, snap, S)) continue;
      const book = c.side === 'yes' ? c.askSize : c.bidSize;
      if (isNum(book) && book < count) continue;
      const minEv = c.explore ? (E.exploreMinEdge ?? 0.01) : (E.starterMinEdge ?? 0);
      const r = await this.executor.submit({ ...c, count, stake: cost }, { explore: true, probation: live, gatePass: true, minEv, capUsd: Math.max(budget, E.exploreUsd ?? 1.5) });
      this.recent.set(c.ticker, this.now());
      if (r.ok && r.count > 0) { placed++; open++; spent += cost; perCat[c.category] = (perCat[c.category] || 0) + 1; events.add(c.event); this.noteTaken(c); snap = this.ledger.snapshot(this.markets, this.now()); }
    }
    return placed;
  }

  /**
   * The small bets skip Kelly sizing, not the portfolio limits: nothing new in an event the bot already holds (brackets of one event are the same
   * bet, or opposite bets that pay two fees), and never past the open-position or total-exposure limits. → reason it is not allowed, or ''.
   */
  smallBetBlocked(c, cost, snap, S) {
    const r = S.risk;
    for (const p of this.ledger.positions.values()) if (c.event && p.event === c.event) return 'already holding this event';
    if (snap.openCount >= r.maxOpenPositions) return 'max open positions';
    if (snap.exposure.total + cost > r.maxTotalPct * Math.max(0, snap.equity) + 1e-9) return 'total exposure cap';
    return '';
  }

  // ------------------------------------------------------------------ activity floor
  /** cheapest first: the estimated cost per contract (win chance − price − fee, negative = a cost), with a small preference for markets that settle soon */
  activityScore(c) {
    const hours = Math.max(0.1, ((c.closeMs || this.now()) - this.now()) / 3600_000);
    return (c.evPoint ?? -1) - 0.0004 * Math.min(hours, 48);
  }

  /**
   * Today's (UTC) trading activity, read from the ledger so it survives restarts: how many positions were opened today (any kind), how many
   * activity-floor bets are open, and the ESTIMATED expected cost of today's activity bets (what the model said each contract would cost on average:
   * price + fee − win chance, never below zero) — the number the daily cost cap is checked against.
   */
  activityStats(ledger = this.ledger) {
    const today = new Date(this.now()).toISOString().slice(0, 10), day = (ts) => new Date(ts || 0).toISOString().slice(0, 10);
    const est = (p) => Math.max(0, (p.c0 ?? 0) - (p.p0 ?? 0)) * (p.count ?? 0);
    let buysToday = 0, open = 0, estCost = 0, spent = 0;
    const baskets = new Set(); // the legs of one arbitrage basket are ONE trade
    const once = (p) => { if (!p.basket) return true; if (baskets.has(p.basket)) return false; baskets.add(p.basket); return true; };
    for (const p of ledger.positions.values()) {
      if (isOutside(p)) continue; // your own bets are not the bot being active
      if (day(p.openedAt) === today && once(p)) buysToday++;
      if (p.tag === 'activity') { open++; if (day(p.openedAt) === today) { estCost += est(p); spent += p.cost; } }
    }
    for (const c of ledger.closed) {
      if (day(c.openedAt) !== today || isOutside(c)) continue;
      if (once(c)) buysToday++;
      if (c.tag === 'activity') { estCost += est(c); spent += c.cost; }
    }
    return { buysToday, open, estCost, spent };
  }

  /**
   * The activity floor: keep the bot trading when nothing clears the full-size bar. By default (`floorMaxCost` 0) only bets the estimate does not expect to lose. Spreads `edge.floorPerDay` small bets over the UTC day (the n-th bet is due
   * n/floorPerDay of the way through it; every position opened today counts, so real strategy bets satisfy the floor too), cheapest-and-most-likely-to-win
   * first, one per event, spread across categories, inside two hard limits: at most `floorMaxOpen` open at once, and the day's ESTIMATED expected cost
   * at most min(floorDailyCostUsd, floorDailyCostPct × equity). In Live it needs the session armed, like every other real order.
   */
  async activityBets({ perCat = {}, events = new Set(), maxCat = 2 } = {}) {
    const S = this.eff(), E = S.edge;
    if (E.floor === false || !this.s.autoTrade || !this.running) return 0;
    if (this.s.mode === 'live' && !(this.s.liveArmed && E.probationLive !== false)) return 0; // real money: armed, and the owner has not switched small real bets off ("prove first")
    const now = this.now(), dayStart = Date.parse(new Date(now).toISOString().slice(0, 10) + 'T00:00:00Z');
    const lscale = this.learningScale();
    if (!(lscale > 0)) return 0; // deep in a hole, or the day's loss budget is nearly used
    const perDay = Math.max(0, Math.floor(E.floorPerDay ?? 4));
    if (!perDay) return 0;
    const due = Math.min(Math.max(1, Math.ceil(perDay * lscale)), Math.max(1, Math.ceil((perDay * lscale * (now - dayStart)) / 86_400_000)));
    const st = this.activityStats();
    if (st.buysToday >= due || st.open >= (E.floorMaxOpen ?? 6)) return 0;
    let snap = this.ledger.snapshot(this.markets, now);
    const costCap = lscale * Math.min(E.floorDailyCostUsd ?? 0.5, (E.floorDailyCostPct ?? 0.01) * Math.max(0, snap.equity));
    let estCost = st.estCost, buys = st.buysToday, open = st.open, placed = 0;
    const budget = E.floorUsd ?? 1.5, fee = (c) => this.feeFnFor(c, S);
    const pool = this.activityCands.filter((c) => c.activity).sort((a, b) => this.activityScore(b) - this.activityScore(a));
    for (const c of pool) {
      if (placed >= 2 || buys >= due || open >= (E.floorMaxOpen ?? 6)) break;
      if (!this.confirmed(c)) continue;
      if ((this.recent.get(c.ticker) || 0) > now - 120_000) continue;
      if (this.ledger.positions.has(`${c.ticker}|yes`) || this.ledger.positions.has(`${c.ticker}|no`)) continue;
      if ((perCat[c.category] || 0) >= maxCat || events.has(c.event)) continue;
      if (this.niche[c.family]?.status === 'blocked' || this.realismFor(c.family).paused) continue;
      const f = fee(c);
      let count = Math.max(1, Math.floor(budget / (c.price + c.fee1)));
      while (count > 1 && count * c.price + f(count) > budget + 1e-9) count--;
      const cost = count * c.price + f(count);
      if (cost > snap.cash + 1e-9) continue;
      const book = c.side === 'yes' ? c.askSize : c.bidSize;
      if (isNum(book) && book < count) continue;
      if (this.smallBetBlocked(c, cost, snap, S)) continue;
      const est = Math.max(0, c.price + c.fee1 - c.pSide) * count;
      if (estCost + est > costCap + 1e-9) continue; // the day's cost cap: a cheaper candidate further down the list may still fit
      const r = await this.executor.submit({ ...c, count, stake: cost }, { activity: true, gatePass: true, minEv: -(E.floorMaxCost ?? 0), capUsd: Math.max(budget, cost) });
      this.recent.set(c.ticker, now);
      if (r.ok && r.count > 0) { placed++; buys++; open++; estCost += est; perCat[c.category] = (perCat[c.category] || 0) + 1; events.add(c.event); this.noteTaken(c); snap = this.ledger.snapshot(this.markets, this.now()); }
    }
    return placed;
  }

  /** real-money learning bets currently open */
  learningOpen() { let n = 0; for (const p of this.ledger.positions.values()) if (p.tag === 'learning') n++; return n; }

  rankScore(c, w = 0) {
    const base = c.evCons * c.pSide;
    if (!(w > 0)) return base;
    const hours = Math.max(0.25, ((c.closeMs || this.now()) - this.now()) / 3600_000);
    // capital that turns over faster compounds faster — but only as a tie-breaker (×1.33 at best, ×0.67 at worst), never over a better edge
    return base / Math.min(1.5, Math.max(0.75, 1 + w * 0.25 * (Math.sqrt(hours) - 1)));
  }

  /**
   * Turbo only. When a clearly better bet is waiting but the cash is tied up, sell the position that pays slowest — if it is
   * barely worth more held than sold. Compared per hour: (expected extra from holding ÷ money out) vs (the waiting bet's
   * return ÷ its time to settle). Needs a ≥2.5× faster alternative, gives up at most 4¢ a contract, one sale per scan.
   */
  async recycleCapital(ready, w) {
    const S = this.eff();
    if (S.exec.recycle === false || !ready.length || this.risk.kill.on) return null;
    const now = this.now();
    if (now - (this._lastRecycle || 0) < 120_000) return null;
    const snap = this.ledger.snapshot(this.markets, now);
    const want = ready.find((c) => { if (this.ledger.positions.has(`${c.ticker}|yes`) || this.ledger.positions.has(`${c.ticker}|no`)) return false; const z = this.freshSize(c); return !z.count && z.reasons.some((r) => /^(cash|total exposure cap) exhausted/.test(r)) && !z.reasons.some((r) => /Kelly|not beaten|fee rounding/.test(r)); });
    if (!want) return null;
    const hoursOf = (ms) => Math.max(0.5, ((ms || now) - now) / 3600_000);
    const newRate = want.evCons / (want.price + want.fee1) / hoursOf(want.closeMs);
    let best = null;
    for (const p of this.ledger.positions.values()) {
      const m = this.markets.get(p.ticker), pr = this.predByTicker.get(p.ticker);
      if (!m || !pr || p.basket || p.adopted || isOutside(p) || p.tag === 'tickfloor' || p.tag === 'overnight' || pr.tradeable === false || now - (p.openedAt || 0) < (S.exec.minHoldSec ?? 0) * 1000) continue;
      const bid = p.side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null;
      if (!isNum(bid) || bid <= 0.02) continue;
      const net = bid - feeDollars({ price: bid, count: p.count, ...this.feeMeta(m.series) }) / p.count;
      const fair = p.side === 'yes' ? pr.p : 1 - pr.p;
      const gain = fair - net; // what holding is expected to add, per contract, over selling now
      if (gain < 0 || gain > 0.04) continue; // negative → the normal exit rule handles it; large → worth holding
      const rate = gain / net / hoursOf(p.closeMs || m.closeMs);
      if (newRate < 2.5 * rate + 0.002) continue;
      if (snap.cash + net * p.count < want.price + want.fee1) continue; // would not even free enough cash
      if (!best || rate < best.rate) best = { p, m, rate, gain };
    }
    if (!best) return null;
    this._lastRecycle = now;
    this.logMsg('info', `Turbo: freeing cash from ${best.p.ticker} (holding adds only ${(best.gain * 100).toFixed(1)}¢) for a faster-paying bet on ${want.ticker}`);
    return this.executor.exitPosition(best.p, best.m, 'exit:recycle');
  }

  async manual(ticker, count) {
    const c = this.cands.find((x) => x.ticker === ticker);
    if (!c) return { ok: false, reason: 'candidate no longer in scanner' };
    const sz = this.freshSize(c);
    // manual orders bypass only the statistical gate — never the size caps
    if (!(sz.count > 0)) return { ok: false, reason: sz.reasons[0] || 'size is zero (risk limits)' };
    const n = count && count > 0 ? Math.min(count, sz.count) : sz.count;
    return this.executor.submit({ ...c, count: n }, { manual: true, gatePass: true });
  }

  async closePosition(ticker, side) {
    const p = this.ledger.positions.get(`${ticker}|${side}`);
    const m = this.markets.get(ticker);
    if (!p || !m) return { ok: false, reason: 'position/market not found' };
    const px = side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null;
    if (!isNum(px)) return { ok: false, reason: 'no bid to sell into' };
    if (this.s.mode === 'live') { const r = await this.executor.closeLive(ticker, side); this.emit('update'); return r; }
    const { feeDollars } = await import('./fees.js');
    const fee = feeDollars({ price: px, count: p.count, ...this.feeMeta(m.series) });
    this.ledger.sell({ ticker, side, count: p.count, price: px, fee, reason: 'manual-close' });
    this.logMsg('trade', `PAPER manual close ${ticker} ${side}`);
    this.emit('update');
    return { ok: true };
  }

  // ------------------------------------------------------------------ learning / bookkeeping
  async housekeeping() {
    const t = this.now();
    for (const L of Object.values(this.ledgers)) L.ddWindowMs = Math.max(1, +this.s.risk?.ddWindowDays || 7) * 86_400_000;
    this._syncEquity();
    const snap = this.ledger.snapshot(this.markets, t);
    this.ledger.recordEquity(snap.equity, t);
    this.noteMilestones(snap.equity);
    this.risk.noteTrades(this.ledger.botTrades(), t);
    if (this.s.mode === 'live') this.shadowRisk.noteTrades(this.ledgers.paper.closedTrades(), t);
    this.risk.checkSystem(snap, t);
    if (this.risk.kill.on) {
      if (this.s.autoTrade && this.s.mode === 'live') await this.executor.cancelAllLive().catch(() => {});
      this.s.autoTrade = false; await this.store.put('kv', 'kill', this.risk.kill);
      if (this.risk.kill.auto) { await this.store.put('kv', 'autoOffByRisk', true); this.logMsg('warn', `auto-trade switched off: ${this.risk.kill.reason}`); }
    }
    if (this.s.mode === 'live' && this.s.liveArmed && this.signer && t - this._lastReconcile > 5 * 60_000) { this._lastReconcile = t; await this.executor.reconcileLive().catch((e) => this.logMsg('warn', 'account sync: ' + e.message)); await this.enrichTrades().catch(() => {}); }
    if (t - this._lastResolve > 3 * 60_000) { this._lastResolve = t; await this.resolveAll().catch((e) => this.logMsg('warn', 'resolve: ' + e.message)); }
    const L = this.s.learn || {};
    if (this.running && this.deepDue()) this.runDeepScan(); // first run (and weekly): read thousands of settled markets, then train on them — in the background
    else if (L.quickLearn !== false && !this.quick.running && !this.deep.running) {
      // first run right away; then every `quickEveryHours`; a run that scored nothing is retried after 15 minutes (a connection that was down, a feed that was busy)
      const last = this.quick.last, empty = last && !last.error && !Object.keys(last.backfill || {}).length && !(last.stages?.alreadyKnown > 0);
      if (last && !last.light && !last.error && !this.quick.lastFullTs) this.quick.lastFullTs = last.ts || 0;
      const wait = !last ? 0 : last.error || empty ? 15 * 60_000 : (L.quickEveryHours ?? 2) * 3600_000;
      if (t - (this.quick.lastFullTs || last?.ts || 0) >= wait || !last) this.runQuickLearn(); // background: the full replay
      else if (t - (last?.ts || 0) >= (L.lightEveryMin ?? 20) * 60_000) this.runQuickLearn({ light: true }); // …and a quick top-up with whatever settled since
    }
    if (L.autoTune !== false && t - (this.tune?.ts || 0) > 3 * 3600_000) this.autoTune();
    if (t - this._lastGate > 5 * 60_000) { this._lastGate = t; this.refreshGates(); }
    if (t - this._lastLearn > 60_000) { this._lastLearn = t; this.refreshLearn(); }
    if (t - this._lastCalib > (this.s.calib?.refitMin ?? 60) * 60_000) { this._lastCalib = t; this.refitCalibration(); }
    if (t - this._lastCal > 3600_000) { this._lastCal = t; this.autoCalibrateWeather(); } // background, non-blocking
    this.idleCheck();
    await this.persist();
  }

  /**
   * v6.12 — the "why isn't it trading?" watchdog. When auto-trade is on and the bot has been scanning for a while but has bought nothing on this book for
   * `IDLE_WARN_MS`, it works out the reasons (the same Doctor read the dashboard shows), writes them to the log and keeps them in the state, and repeats every
   * few hours. It only reports: it never loosens a limit by itself.
   */
  idleCheck() {
    const t = this.now();
    // a 24/7 runner on GitHub Actions lives for under an hour at a time, so the clock is the saved ledger's, not this process's: the last bet, or (never bet) the first equity reading
    if (!this.running || !this.s.autoTrade || !this.scan.lastFull || t - (this._startedAt || t) < 20 * 60_000) { this.idle = null; return null; }
    const last = this.lastBuyAt(), born = Math.min(this._startedAt || t, this.ledger.equityHistory?.[0]?.[0] ?? t), ref = last || born;
    if (t - ref < IDLE_WARN_MS) { this.idle = null; return null; }
    let d;
    try { d = diagnose(this); } catch { return null; }
    const hours = +((t - ref) / 3600_000).toFixed(1);
    this.idle = { ts: t, hours, headline: d.headline, blockers: d.blockers.slice(0, 6), topReasons: d.topReasons };
    if (t - this._lastIdleLog >= IDLE_WARN_MS) {
      this._lastIdleLog = t;
      const why = d.blockers.filter((b) => b.level !== 'info' || d.blockers.length <= 2).slice(0, 3).map((b) => b.text).join(' ');
      const top = d.topReasons.map(([l, n]) => `${l} (${n})`).join('; ');
      this.logMsg('warn', `No bet placed in ${hours}h while auto-trade is on. ${why || d.headline}${top ? ` Most skipped markets: ${top}.` : ''}`);
    }
    return this.idle;
  }
  /** when the active book last opened a position (0 = never) */
  lastBuyAt() {
    let last = 0;
    for (const p of this.ledger.positions.values()) last = Math.max(last, p.openedAt || 0);
    for (const c of this.ledger.closed) last = Math.max(last, c.openedAt || 0);
    return last;
  }

  /**
   * The compounding ladder. Tell the owner each time equity first crosses a rung ($50, $100, $250, $500, $1,000 …) so growth is visible
   * without watching the screen. The first reading only sets the starting rung (no alert for rungs the account already stood above).
   */
  noteMilestones(equity) {
    if (!(equity > 0)) return;
    const mode = this.s.mode === 'live' ? 'live' : 'paper';
    const reached = [...LADDER].reverse().find((x) => equity >= x) ?? 0;
    const prev = this._ms?.[mode];
    if (prev === undefined) { this._ms = { ...(this._ms || {}), [mode]: reached }; this.store.put('kv', 'milestones', this._ms); return; }
    if (reached > prev) {
      this._ms[mode] = reached; this.store.put('kv', 'milestones', this._ms);
      this.logMsg('info', `MILESTONE: ${mode} equity crossed $${reached.toLocaleString('en-US')} (now $${equity.toFixed(2)})`);
    }
  }

  /**
   * Settle logged predictions. Round-robin over every market whose close has passed (each one is asked about at most every 10 minutes,
   * so markets that closed but have not been settled yet cannot block the others), up to 1,000 per pass. Markets Kalshi has already moved
   * to its archive (older than the historical cutoff) are looked up there.
   */
  async resolveAll() {
    const t = this.now();
    const unresolved = this.preds.filter((r) => r.result === null && r.closeMs && r.closeMs < t - 60_000);
    const closeOf = new Map();
    for (const r of unresolved) if (!closeOf.has(r.ticker)) closeOf.set(r.ticker, r.closeMs);
    for (const p of this.ledger.positions.values()) if (p.closeMs && p.closeMs < t) closeOf.set(p.ticker, p.closeMs);
    const list = [...closeOf.entries()].filter(([k]) => t - (this._chk.get(k) || 0) > 10 * 60_000).sort((a, b) => (this._chk.get(a[0]) || 0) - (this._chk.get(b[0]) || 0) || a[1] - b[1]).slice(0, 1000).map(([k]) => k);
    const results = new Map();
    const missing = [];
    for (let i = 0; i < list.length; i += 50) {
      const batch = list.slice(i, i + 50);
      let ms;
      try { ms = await this.client.marketsByTickers(batch); } catch (e) { this.logMsg('warn', 'resolve: ' + e.message); break; }
      const norm = ms.map(normalizeMarket);
      this.executor.settleFromMarkets(norm);
      if (this.s.mode === 'live') this.shadow.settleFromMarkets(norm);
      const got = new Set();
      for (const m of norm) { got.add(m.ticker); if (m.result === 'yes' || m.result === 'no') results.set(m.ticker, m.result === 'yes' ? 1 : 0); }
      for (const k of batch) { this._chk.set(k, t); if (!got.has(k) && t - (closeOf.get(k) || t) > 6 * 3_600_000) missing.push(k); }
    }
    for (const k of missing.slice(0, 40)) {
      try { const raw = await this.client.historicalMarket(k); if (raw) { const m = normalizeMarket(raw); this.executor.settleFromMarkets([m]); if (m.result === 'yes' || m.result === 'no') results.set(k, m.result === 'yes' ? 1 : 0); } } catch { /* try again later */ }
    }
    if (this._chk.size > 50_000) for (const k of [...this._chk.keys()].slice(0, 10_000)) this._chk.delete(k);
    let n = 0;
    const newly = [];
    for (const r of unresolved) {
      if (results.has(r.ticker)) { r.result = results.get(r.ticker); const lq = this.lastQuote.get(r.ticker); if (lq && r.closeMs - lq.ts <= 6 * 3_600_000) r.qClose = lq.q; this.store.put('predictions', r.id, r); n++; newly.push(r); }
      else if (r.closeMs < t - 14 * 86400_000) { r.result = 'void'; this.store.put('predictions', r.id, r); }
    }
    this.resolveStats = { ts: t, asked: list.length, settled: n, waiting: closeOf.size - results.size };
    if (n) this.logMsg('info', `resolved ${n} logged predictions`);
    await this.settleForecasts().catch(() => {});
    if (n) { await this._learnTableFrom(newly).catch((e) => this.logMsg('warn', 'market-calibration update skipped: ' + e.message)); this.refitCalibration(); this.refreshGates(); this.refreshLearn(); }
  }

  /**
   * Online learning: every market the bot priced and that has now settled is one more observation (price at the time → how it ended) for the
   * market-calibration table, so it keeps sharpening between Quick Learn runs. One observation per market (the earliest logged price within a day of
   * close); the same rows are written to the Quick Learn history ('hist') so the next Quick Learn rebuild keeps them.
   */
  async _learnTableFrom(rows) {
    if (this.s.models.calibration === false) return 0;
    const by = new Map();
    for (const r of rows) {
      if (r.src === 'backfill' || !(r.result === 0 || r.result === 1) || !(r.q > 0 && r.q < 1) || !(r.bid > 0 && r.ask > 0 && r.ask - r.bid <= 0.2) || !isNum(r.leadH) || !(r.leadH > 0 && r.leadH <= 24) || !r.closeMs) continue;
      const cur = by.get(r.ticker);
      if (!cur || r.leadH > cur.leadH) by.set(r.ticker, r);
    }
    if (!by.size) return 0;
    const t = this.priceTable || new PriceTable({ K: 40 });
    const hist = [];
    for (const r of by.values()) {
      const h = +r.leadH.toFixed(2);
      t.add({ category: r.category, h, q: r.q, y: r.result });
      hist.push([`${r.ticker}|${h}`, { ticker: r.ticker, event: r.event, series: r.series, category: r.category, h, bid: r.bid, ask: r.ask, vol: 0, result: r.result, closeTs: Math.floor(r.closeMs / 1000), live: true }]);
    }
    await this.store.bulkPut('hist', hist);
    this.refreshTableVal(t);
    await this.setPriceTable(t);
    return by.size;
  }

  /** has the market-calibration table beaten the market out of sample? Scored on every calibration prediction made before its outcome was known (Quick Learn's walk-forward rows and the live ones). It may place real bets only when yes. */
  refreshTableVal(table = this.priceTable) {
    if (!table) return null;
    const sc = scoreFamily(this.preds.filter((r) => r.family === 'calibration' && (r.result === 0 || r.result === 1)));
    const g = this.s.gate || {};
    table.val = { ts: this.now(), n: table.n, events: sc.events, skill: Number.isFinite(sc.skill) ? sc.skill : null, t: sc.t, ok: sc.events >= (g.minEvents ?? 30) && sc.skill > 0 && sc.t >= (g.minT ?? 1.65) };
    return table.val;
  }

  /**
   * Refit each city's forecast bias / error from Kalshi's own settled temperatures (every 12h, in the background).
   * Guarded: needs ≥30 usable days, plausible numbers, and the bias is shrunk toward zero by n/(n+15) so one odd month
   * cannot drag the model off. Disabled in demo (its history is synthetic) and via weather.autoCalibrate=false.
   */
  async autoCalibrateWeather({ force = false } = {}) {
    if (this.isDemo || this._calBusy || this.s.weather.autoCalibrate === false) return null;
    const meta = await this.store.get('kv', 'weatherCalMeta');
    if (!force && meta && this.now() - meta.ts < 12 * 3600_000) return null;
    this._calBusy = true;
    try {
      const { fitWeatherCalibration } = await import('./lab.js');
      const { cal, detail } = await fitWeatherCalibration(this.client, this.sources, this.s, { days: 60 });
      const next = { ...(this.s.weather.cal || {}) };
      let n = 0;
      for (const [k, v] of Object.entries(cal)) {
        if (!(v.n >= 30) || Math.abs(v.bias) > 4 || v.sigma < 1 || v.sigma > 6) continue;
        next[k] = { bias: +(v.bias * (v.n / (v.n + 15))).toFixed(2), sigma: v.sigma, n: v.n, auto: true }; n++;
      }
      if (n) { this.s.weather.cal = next; await this.store.put('kv', 'weatherCal', { cal: next, ts: this.now() }); this.logMsg('info', `weather forecast calibration refreshed for ${n} city(ies)`); }
      await this.store.put('kv', 'weatherCalMeta', { ts: this.now(), detail });
      this.emit('update');
      return { cal: next, detail };
    } catch (e) { this.logMsg('warn', 'weather calibration skipped: ' + e.message); return null; } finally { this._calBusy = false; }
  }

  /** retrain the calibration maps and the per-league stacking weights from the bot's own settled predictions */
  refitCalibration() {
    try {
      const done = this.preds.filter((r) => r.result === 0 || r.result === 1);
      this.calib.fit(done, this.now());
      this.stack = fitStackWeights(done);
    } catch (e) { this.logMsg('warn', 'calibration refit skipped: ' + e.message); }
  }

  /** score stored weather forecasts against what the station recorded (needs a full climate day of observations still in the NWS window) */
  async settleForecasts() {
    const t = this.now();
    for (const p of this.fc.pending().slice(0, 40)) {
      try {
        if (!(Date.parse(p.date + 'T00:00:00Z') + 2 * 86_400_000 < t + 14 * 3_600_000)) continue; // climate day (LST) must be over
        const obs = (await this.sources.nwsObservations(p.st, p.tz)).filter((o) => (o.lst ?? o.date) === p.date && Number.isFinite(o.tempF));
        if (obs.length < 18) continue;
        const v = p.dir === 'low' ? Math.min(...obs.map((o) => o.tempF)) : Math.max(...obs.map((o) => o.tempF));
        this.fc.settle(p.city, p.date, p.dir, Math.round(v));
      } catch { /* try again next cycle */ }
    }
  }

  refreshGates() {
    const preds = this.preds.filter((r) => r.result === 0 || r.result === 1);
    for (const f of FAMILIES) this.gates[f] = gateStatus(f, preds, this.ledgers.paper, this.s);
  }

  refreshLearn() {
    this.learned = trackRecord(this.preds, this.s.learn);
    this.learnedSub = trackRecord(this.preds, this.s.learn, (r) => (r.sub ? `${r.family}|${r.sub}` : null));
    this.niche = nicheMap({ learned: this.learned, gates: this.gates, settings: this.s });
    this.refreshRealism();
  }

  /** realised-vs-predicted profit per family, the circuit breaker that stands a significantly overconfident family down, and the Edge Map annotations */
  refreshRealism() {
    const cfg = this.s.realism || {}, t = this.now();
    if (cfg.enabled === false) { this.realism = {}; this._sysEv = 1; return; }
    const rows = [...this.ledgers.live.botTrades(), ...this.ledgers.paper.botTrades()];
    const since = Object.fromEntries(Object.entries(this.famPause).map(([f, p]) => [f, p.since || 0]));
    this.realism = realismByFamily(rows, cfg, since);
    let changed = false;
    for (const [fam, rec] of Object.entries(this.realism)) {
      const p = this.famPause[fam];
      if (p && p.until > t) continue;
      const why = breakerTripped(rec, cfg);
      if (!why) continue;
      this.famPause[fam] = { until: t + (cfg.pauseHours ?? 12) * 3600_000, since: rec.lastClosedAt, reason: why, at: t };
      changed = true;
      this.logMsg('warn', `${fam} model stood down for ${cfg.pauseHours ?? 12}h — ${why}`);
    }
    if (changed) this.store.put('kv', 'famPause', this.famPause);
    let sum = 0, k = 0;
    for (const [fam, e] of Object.entries(this.niche)) {
      const rz = this.realismFor(fam), rec = this.realism[fam];
      if (rz.paused) { this.niche[fam] = { ...e, status: 'stood-down', why: `Stood down: ${rz.reason}. It sits out until ${new Date(rz.until).toISOString().slice(0, 16)}Z, then restarts at half size.` }; }
      this.niche[fam].effMult = this.niche[fam].mult * (rz.paused ? 0 : Math.min(1, rz.mult)); // shown on the Edge Map: roughly how much of normal size this family gets
      // the card must not say "sized at 100%" next to a bet size of 0%: say plainly when the settled trades have cut the size
      if (!rz.paused && this.niche[fam].mult > 0 && rz.mult < 0.5 && rec) this.niche[fam].why += ` Right now only ${Math.round(this.niche[fam].effMult * 100)}% of that is used: its ${rec.n} settled trade${rec.n === 1 ? '' : 's'} earned $${rec.actual.toFixed(2)} against a predicted $${rec.expected.toFixed(2)}, so bets shrink until the results catch up.`;
      if (rec) this.niche[fam].realism = { n: rec.n, rho: rec.rho, z: rec.z };
      if (this.s.models[fam] !== false) { sum += turboEvidence(this.niche[fam]); k++; }
    }
    this._sysEv = k ? sum / k : 0.4;
  }

  /** every trade (open, pending, closed) with the data behind it — for the Trades page and exports */
  trades() { return tradeRows(this); }

  /** books that are saved between sessions. The demo's practice "live" book mirrors a simulated exchange that is rebuilt on every
   * load, so only its paper book is kept (restoring the other would look like phantom positions to the reconcile audit). */
  _bookModes() { return this.isDemo ? ['paper'] : ['paper', 'live']; }

  async persist(force = false) {
    const t = this.now();
    if (!force && t - this._lastPersist < 20_000) return;
    this._lastPersist = t;
    for (const mode of this._bookModes()) await this.store.put('kv', `ledger:${mode}`, JSON.parse(JSON.stringify(this.ledgers[mode])));
    const kvs = { calibBook: this.calib, fcTrack: this.fc, volBook: this.vol, srcScores: this.srcScores };
    for (const [k, v] of Object.entries(kvs)) { try { await this.store.put('kv', k, JSON.parse(JSON.stringify(v))); } catch { /* best effort */ } }
    await this.store.put('kv', 'stack', this.stack);
    await this.store.put('kv', 'opp', [...this.opp.entries()].slice(-4000));
    await this.store.flush();
  }

  async resetPaper(bankroll) {
    this.ledgers.paper = new Ledger({ bankroll, mode: 'paper' });
    this.executor.ledger = this.ledger; this.shadow.ledger = this.ledgers.paper;
    this.risk.reset();
    await this.store.del('kv', 'kill');
    await this.persist(true);
    this.emit('update');
  }
  /** manual kill: stop trading now, pull every resting live order, remember it across restarts */
  async killSwitch(reason = 'manual') {
    this.risk.trip(reason); this.s.autoTrade = false;
    if (this.s.mode === 'live' && this.s.liveArmed && this.signer) await this.executor.cancelAllLive().catch((e) => this.logMsg('error', 'could not cancel orders: ' + e.message));
    await this.store.put('kv', 'kill', this.risk.kill);
    this.logMsg('warn', `KILL switch: ${reason}`); this.emit('update');
  }
  async resetKill() { this.risk.reset(); await this.store.del('kv', 'kill'); await this.store.del('kv', 'autoOffByRisk'); this.logMsg('info', 'kill switch reset'); this.emit('update'); }

  /** the capital governor's reading of the active book right now (size multiplier, edge bar, exposure room, tier) — see RiskManager.regime */
  govern(ledger = this.ledger, risk = this.risk) { const t = this.now(); return risk.regime(ledger.snapshot(this.markets, t), t); }
  /** v6.12: the small learning / activity bets cost money by design, so they SHRINK with the governor (full size at normal, a share of it while recovering) and only pause when the account is deep in a hole or the day's loss budget is nearly used */
  learningScale() { const g = this.govern(); return Number.isFinite(g.learnScale) ? g.learnScale : g.mult >= 0.9 && g.dayLoss < 0.02 ? 1 : 0; }
  learningBetsAllowed() { return this.learningScale() > 0; }
  /**
   * "Does ordering really work with my key?" — Kalshi DEMO only (practice money). Places a 1-contract resting bid at 1¢
   * (post-only, cannot fill), checks it appears, cancels it, checks it is gone. Returns [{ step, ok, detail }].
   */
  async verifyOrderPath() {
    const steps = [];
    const add = (step, ok, detail) => { steps.push({ step, ok, detail }); return ok; };
    if (!this.signer) { add('Key loaded', false, 'Connect your API key first.'); return steps; }
    if (!this.isDemo && this.s.env !== 'demo') { add('Practice environment', false, 'The order test only runs on Kalshi Demo (practice money), never on a real-money account.'); return steps; }
    add('Key loaded', true, 'ready to sign requests');
    let id = null, ticker = null;
    try {
      const r = await this.client.get('/markets', { limit: 100, status: 'open' });
      const m = (r.markets || []).map(normalizeMarket).find((x) => x.status === 'active' || x.status === 'open');
      if (!m) { add('Find a market', false, 'No open market on the demo exchange right now — try again later.'); return steps; }
      ticker = m.ticker; add('Find a market', true, m.ticker);
      const res = await this.client.placeOrder({ ticker, side: 'yes', action: 'buy', count: 1, price: 0.01, tif: 'gtc', postOnly: true, expiresAtS: Math.floor(Date.now() / 1000) + 300, ranges: m.priceRanges });
      id = res.orderId;
      if (!add('Place a test order', !!id, id ? `1 contract @ 1¢, order ${String(id).slice(0, 8)}…` : 'exchange accepted the request but returned no order id')) return steps;
    } catch (e) { add('Place a test order', false, e.message); return steps; }
    try {
      const o = await this.client.order(id);
      const st = String(o?.status ?? 'resting');
      add('Order is visible on your account', !/cancel|reject/.test(st), `status: ${st}`);
    } catch (e) { add('Order is visible on your account', false, e.message); }
    try { await this.client.cancelOrder(id, ticker); add('Cancel the test order', true, 'cancelled — nothing was bought'); }
    catch (e) { add('Cancel the test order', false, e.message + ' — cancel it by hand on the Kalshi demo site'); }
    return steps;
  }

  async armLive() {
    if (this.s.mode !== 'live') throw new Error('switch mode to live first');
    if (!this.signer) throw new Error('load an API key first');
    const b = await this.executor.reconcileLive();
    if (!b) throw new Error('could not read your Kalshi account');
    if (this.ledgers.live.startBankroll === 0) {
      const eq = b.cash + [...this.ledgers.live.positions.values()].reduce((x, p) => x + p.cost, 0);
      const old = this.ledgers.live; // keep what reconcile just recorded about cash movements, so a deposit made right now is not mistaken for a gain
      this.ledgers.live = Object.assign(new Ledger({ bankroll: eq, mode: 'live' }), { cash: b.cash, positions: old.positions, flowSeen: old.flowSeen, flowInit: old.flowInit });
      this.executor.ledger = this.ledger;
    }
    this.s.liveArmed = true;
    this.enrichTrades().catch(() => {});
    this.logMsg('warn', `LIVE TRADING ARMED on ${this.s.env} — balance $${b.cash.toFixed(2)}${b.adopted.length ? `, ${b.adopted.length} existing position(s) adopted` : ''}`);
    this.emit('update');
    return b;
  }
  disarm() { this.s.liveArmed = false; this.logMsg('info', 'live trading disarmed'); this.emit('update'); }

  async diagnostics() {
    const out = [];
    const run = async (name, fn) => { const t0 = Date.now(); try { const d = await fn(); out.push({ name, ok: true, ms: Date.now() - t0, detail: d || '' }); } catch (e) { out.push({ name, ok: false, ms: Date.now() - t0, detail: String(e.message || e) }); } };
    await run('Kalshi public markets', async () => { const r = await this.client.get('/markets', { limit: 1, status: 'open' }); return `${r.markets?.length ?? 0} market(s), host ${new URL(this.client.root).host}`; });
    await run('Kalshi historical cutoff', async () => { const r = await this.client.historicalCutoff(); const t = Date.parse(r?.market_settled_ts || ''); return Number.isFinite(t) ? `settled-market history available (archive up to ${new Date(t).toISOString().slice(0, 10)})` : 'answered'; });
    await run('Kalshi exchange status', async () => { const r = await this.client.exchangeStatus(); if (r.trading_active === false || r.exchange_active === false) throw new Error('Kalshi reports trading is currently paused'); return 'open for trading'; });
    if (this.signer) {
      await run('Kalshi signed request (balance)', async () => { const b = await this.client.balance(); return `balance $${Number(b.balance_dollars ?? (b.balance || 0) / 100).toFixed(2)}`; });
      await run('Kalshi positions', async () => `${(await this.client.positionsAll()).length} open position(s) on the account`);
      await run('Computer clock vs Kalshi', async () => { const k = this.client.skewMs; if (k === null) return 'not measurable from this connection (fine)'; if (Math.abs(k) > 25000) throw new Error(`clock is ${Math.round(k / 1000)}s off — fix your computer clock`); return `${(k / 1000).toFixed(1)}s difference`; });
    } else out.push({ name: 'Kalshi signed request (balance)', ok: null, detail: 'no key loaded' });
    // every configured ensemble system is tested on its own: a system whose name the API rejects drops out of the forecast without any other sign
    for (const mdl of this.s.weather.ensembleModels) {
      await run(`Open-Meteo ensemble · ${mdl}`, async () => { const e = await this.sources.ensemble(40.78, -73.97, 'America/New_York', mdl); if (!e.members.length) throw new Error('answered with no ensemble members'); const alias = this.sources.modelAlias?.[mdl]; return `${e.members.length} members${alias ? ` (the API knows it as ${alias})` : ''}`; });
    }
    for (const mdl of this.s.weather.deterministicModels || []) {
      await run(`Open-Meteo high-res · ${mdl}`, async () => { const e = await this.sources.deterministic(40.78, -73.97, 'America/New_York', mdl); const n = (e.members[0] || []).filter((v) => v !== null).length; if (!n) throw new Error('answered with no temperatures'); const alias = this.sources.modelAlias?.[mdl]; return `${n} hourly values${alias ? ` (the API knows it as ${alias})` : ''}`; });
    }
    await run('Open-Meteo previous-runs', async () => `${(await this.sources.previousRunsDaily(40.78, -73.97, 'America/New_York', 7, 1)).length} days`);
    await run('NWS hourly forecast', async () => `${(await this.sources.nwsHourly(40.78, -73.97)).length} periods`);
    await run('NWS observations', async () => `${(await this.sources.nwsObservations('KNYC', 'America/New_York')).length} obs`);
    await run('ESPN scoreboard', async () => `${(await this.sources.espnScoreboard('basketball/nba')).length} NBA games`);
    await run('Deribit implied volatility', async () => { const r = await this.sources.impliedVol('BTC'); if (!r) throw new Error('no usable value'); return `BTC DVOL ${(r.iv * 100).toFixed(0)}%`; });
    if (this.s.sports.oddsApiKey) await run('The Odds API', async () => `${(await this.sources.oddsConsensus('basketball_nba', this.s.sports.oddsApiKey, 1))?.length ?? 0} NBA games with sportsbook consensus`);
    await run('Crypto spot consensus', async () => { const r = await this.sources.spot('BTC'); return `BTC ${r.price.toFixed(2)} from ${r.n} venue(s): ${r.venues.join(', ')}${r.n > 1 ? ` · spread ${(r.dispersion * 100).toFixed(3)}%` : ''}`; });
    return out;
  }

  getState() {
    const snap = this.ledger.snapshot(this.markets, this.now());
    return { quick: this.quick, funnel: this.funnel, tune: this.tune, resolve: this.resolveStats || null, settings: this.s, snap, scan: this.scan, cands: this.cands, arbs: this.arbs, strategies: this.strategyStatus(), gates: this.gates, learned: this.learned, learnedSub: this.learnedSub, niche: this.niche, realism: this.realism, famPause: this.famPause, turbo: this.turbo(), pause: this.risk.pause, kill: this.risk.kill, dayHalt: this.risk.dayHalt, regime: this.risk.reg || this.govern(), health: { ...this.sources.health, ...(kalshiHealth(this.client.stats) ? { kalshi: kalshiHealth(this.client.stats) } : {}) }, client: this.client.stats, deep: this.deep, running: this.running, idle: this.idle };
  }
}

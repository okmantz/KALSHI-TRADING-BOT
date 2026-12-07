// probe.js — call every data source once, so "Data sources" shows what really works from this device instead of "not called yet".
// Each call goes through Sources.json(), which records success / failure in the health table. Nothing here changes a prediction.

const NY = [40.78, -73.97, 'America/New_York'];

/** the Kalshi API row of the health table, from the client's own counters (Kalshi calls do not go through Sources) */
export function kalshiHealth(st) {
  if (!st || (!st.lastOk && !st.lastFail)) return null;
  if (st.lastOk && (!st.lastFail || st.lastOk >= st.lastFail)) return { ok: true, ms: st.ms ?? 0, ts: st.lastOk };
  return { ok: false, err: st.lastError || 'last request failed', ts: st.lastFail };
}

/** @returns {Promise<number>} how many probes answered */
export async function probeSources(engine, { force = false } = {}) {
  if (engine._probing) return engine._probing;
  const t = engine.now();
  if (!force && engine._probedAt && t - engine._probedAt < 5 * 60_000) return 0;
  const S = engine.sources, s = engine.s;
  const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
  const jobs = [
    () => engine.client.exchangeStatus(),
    () => S.ensemble(...NY, s.weather.ensembleModels[0]),
    () => S.previousRunsDaily(...NY, 7, 1),
    () => S.deterministic(...NY, 'ncep_nbm_conus'),
    () => S.deterministic(...NY, 'gem_seamless'),
    () => S.nwsHourly(NY[0], NY[1]),
    () => S.nwsObservations('KNYC', NY[2]),
    () => S.spot('BTC'),
    () => S.impliedVol('BTC'),
    () => S.yahooChart('^GSPC', '1d', '5d'),
    () => S.espnScoreboard('basketball/nba'),
    ...(s.sports.oddsApiKey ? [() => S.oddsConsensus('basketball_nba', s.sports.oddsApiKey, 20)] : []),
    () => S.polymarket('election'),
    () => S.federalRegisterPresidential('executive_order', ymd(t - 14 * 86_400_000), ymd(t)),
    () => S.govtrackBills('appropriations'),
    () => S.votehubPolls({ type: 'approval', since: ymd(t - 30 * 86_400_000) }),
    () => S.gdelt('economy', '6h', 5),
  ];
  engine._probing = (async () => {
    const r = await Promise.allSettled(jobs.map((j) => Promise.resolve().then(j)));
    engine._probedAt = engine.now();
    engine._probing = null;
    engine.emit('update');
    return r.filter((x) => x.status === 'fulfilled').length;
  })();
  return engine._probing;
}

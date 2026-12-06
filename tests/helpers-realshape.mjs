// Wrap the simulated exchange so its responses look like the real Kalshi docs:
//  - markets carry no series_ticker; settled markets have 0 bid/ask
//  - candlesticks are SPARSE (periods with no activity are simply missing) and quotes can be null / "0.0000" when a side of the book is empty
export function realShape(world, { keep = 0.35, nullRate = 0.25, seed = 7 } = {}) {
  let s = seed; const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const inner = world.fetchImpl;
  const fetchImpl = async (url, init) => {
    const res = await inner(url, init);
    const u = new URL(String(url));
    const body = JSON.parse(await res.text());
    if (body.markets) for (const m of body.markets) delete m.series_ticker;
    if (body.market) delete body.market.series_ticker;
    if (/\/candlesticks$/.test(u.pathname) && body.candlesticks) {
      body.ticker = 'x';
      body.candlesticks = body.candlesticks.filter(() => rnd() < keep).map((c) => {
        const r = rnd();
        const bid = c.yes_bid.close_dollars, ask = c.yes_ask.close_dollars;
        const q = r < nullRate ? { yes_bid: { open_dollars: null, close_dollars: null }, yes_ask: { open_dollars: null, close_dollars: null } }
          : r < nullRate * 1.6 ? { yes_bid: { close_dollars: '0.0000' }, yes_ask: { close_dollars: ask } }
          : { yes_bid: { close_dollars: bid }, yes_ask: { close_dollars: ask } };
        return { end_period_ts: c.end_period_ts, ...q, price: { close_dollars: bid, mean_dollars: bid, previous_dollars: bid }, volume_fp: '3.00', open_interest_fp: '10.00' };
      });
    }
    const text = JSON.stringify(body);
    return { ok: res.ok, status: res.status, text: async () => text, json: async () => JSON.parse(text), headers: new Map() };
  };
  return { ...world, fetchImpl };
}

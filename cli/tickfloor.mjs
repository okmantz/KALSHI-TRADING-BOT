#!/usr/bin/env node
// cli/tickfloor.mjs — checks the tick-floor rule (buy the 99¢ side when the other side is bid at the 1¢ floor, hold to the end)
// on a file of settled Kalshi prices, with no network and no Kalshi key.
//
//   node cli/tickfloor.mjs --csv history.csv      columns: ticker,event,series,category,h,bid,ask,result,closeTs
//                                                 (bid/ask = the YES bid and ask in dollars, h = hours before close,
//                                                  result 1 = YES won, 0 = NO won, closeTs = close time in seconds or ms)
//   node cli/tickfloor.mjs --json rows.json       the same rows as a JSON array
//   add --out report.json to save the numbers.
import fs from 'node:fs';
import { tickFloorReport, tickFloorVerdict } from '../js/tickfloor.js';

const argv = process.argv.slice(2);
const arg = (k) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : undefined; };

function parseCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const head = lines[0].split(',').map((s) => s.trim());
  return lines.slice(1).map((l) => {
    const cells = l.split(','), r = {};
    head.forEach((k, i) => { const v = (cells[i] ?? '').trim(); r[k] = v !== '' && Number.isFinite(+v) ? +v : v; });
    return r;
  });
}

let rows;
if (arg('csv')) rows = parseCsv(fs.readFileSync(arg('csv'), 'utf8'));
else if (arg('json')) rows = JSON.parse(fs.readFileSync(arg('json'), 'utf8'));
else { console.error('Give a file: --csv FILE or --json FILE (see the top of this file).'); process.exit(2); }

const rep = tickFloorReport(rows);
const c = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(2)}¢` : '—');
const line = (name, s) => console.log(`  ${name.padEnd(9)} ${s?.n ? `${s.n} bets, ${s.losses} loss${s.losses === 1 ? '' : 'es'}, won ${(s.win * 100).toFixed(2)}%, ${c(s.evPer)} a contract after fees (95% range ${c(s.ci?.[0])} to ${c(s.ci?.[1])})` : 'no qualifying rows'}`);
console.log(`Tick floor on ${rows.length} rows`);
line('All', rep.all); line('Earlier', rep.earlier); line('Later', rep.later);
for (const [cat, s] of Object.entries(rep.byCategory).sort((a, b) => (b[1].n || 0) - (a[1].n || 0))) line(cat, s);
console.log('\n' + tickFloorVerdict(rep).text);
if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify(rep, null, 2));

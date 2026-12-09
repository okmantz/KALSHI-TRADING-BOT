#!/usr/bin/env python3
"""P11 paper-forward validation runner — Kalshi weather hiwin early-window profile.

Implements PATCHES-V2 P11 / REPORT-V3's validation protocol as a runnable tool.
PUBLIC API READS ONLY — no Kalshi account, no API key, no orders. It scans live
weather temperature markets during the 00:00-08:00 UTC decision window, applies
the exact backtested profile, and logs PAPER trades to a JSONL ledger. A separate
mode settles the ledger against official results and reports the running
validation stats vs the promotion criteria.

Profile (from config.recommended.v3.json, weather_profile) — the configuration
that MET the mission qualifier on held-out data (REPORT-V3):
  TEST Nov 1-Dec 7 2026: n=118, win 76.3%, expectancy +10.3c after fees
  [CI +2.7..+18.0], ROI +15.6% (fee@20; fee@1: n=112, win 75.9%, +10.1c).
  - Series: daily-HIGH temperature ladders, 24 US cities, PLUS KXRAIN daily
    any-precipitation binaries, 41 stations. Daily-LOW ladders are EXCLUDED:
    they failed the October selection rule (Oct hiwin P09 expectancy -4.6c;
    test -10.9c) — do not re-add without new selection-window evidence.
  - Config: minWinProb 0.75, minEdge 0.04, zConf 1.28, priorStrength 30, cap 0.30
    (repo-default edge settings; the "hiwin" profile of REPORT-V2/V3).
  - Calibrations: highs CAL_A frozen (bias -0.88F, sigma 1.4). Rain: precip
    kernel P = mean over models of 1-exp(-x/tau), tau = 0.01 in (fit on
    Oct 2026 by max log-likelihood; the fit sits at the grid floor — crude).
  - Model: lean proxy — 4 deterministic NWP systems (GFS/ECMWF/ICON/GEM) as
    mixture-CDF members from Open-Meteo's live forecast API. NOTE: the backtest
    used the historical-forecast archive (D-1 runs); the live runner uses the
    current forecast run. Same construction otherwise.
  - Decision: evaluate on the hour, 00:00-08:00 UTC, for markets whose climate
    day is today (UTC date of the event). Earliest firing hour wins per market
    (later scans skip tickers already in the ledger).
  - Fees scored at count=1 (true small-account size) AND count=20.

Usage:
  python3 paper_weather_runner.py scan     # one scan pass (run hourly 00-08 UTC)
  python3 paper_weather_runner.py settle   # score unsettled ledger entries
  python3 paper_weather_runner.py report   # running stats vs promotion criteria

Ledger: ./paper_ledger.jsonl next to this script (override: PAPER_LEDGER env).
Fees: rounded up to a whole cent per order (the backtest's rule). The bot itself rounds to $0.0001 for accounts opened directly with Kalshi,
so the bot's real fees are the same or slightly lower than the ones scored here — this script is the conservative side.
The engine runs the SAME profile natively (js/overnight.js) — this script is the independent cross-check and the zero-install option.
Promotion criteria (P11): at n >= 50 settled paper trades — win rate >= 75%
AND expectancy after fees > 0 AND expectancy 95% CI excludes 0. Until then the
profile stays paper. This script never places real orders.
"""
import json, math, os, sys, datetime, urllib.request, urllib.error

API = "https://api.elections.kalshi.com/trade-api/v2"
LEDGER = os.environ.get("PAPER_LEDGER", os.path.join(os.path.dirname(os.path.abspath(__file__)), "paper_ledger.jsonl"))
MODELS = ["gfs_seamless", "ecmwf_ifs025", "icon_seamless", "gem_seamless"]
CFG = dict(bar=0.04, z=1.28, ps=30, cap=0.30, minwp=0.75)
CAL_HI = (-0.88, 1.4)   # frozen 2024 calibration (backtest CAL_A)
RAIN_TAU = 0.01         # inches; October-2026 max-loglik fit (grid floor — crude)
# rain station suffix: (lat, lon, open-meteo timezone) — settlement-station coords
RAIN_STATIONS = {
 "ABQ": (35.03,-106.6,"America/Denver"), "ATL": (33.63,-84.42,"America/New_York"), "AUS": (30.19,-97.66,"America/Chicago"),
 "BOS": (42.36,-71.03,"America/New_York"), "CHI": (41.98,-87.93,"America/Chicago"), "CLE": (41.41,-81.84,"America/New_York"),
 "CLL": (30.58,-96.36,"America/Chicago"), "CMH": (39.99,-82.91,"America/New_York"), "DAL": (32.89,-97.03,"America/Chicago"),
 "DC": (38.84,-77.04,"America/New_York"), "DEN": (39.85,-104.68,"America/Denver"), "DET": (42.22,-83.35,"America/New_York"),
 "DTW": (42.22,-83.35,"America/New_York"), "EWR": (40.69,-74.18,"America/New_York"), "HOU": (29.66,-95.27,"America/Chicago"),
 "IND": (39.73,-86.29,"America/New_York"), "LAX": (33.95,-118.4,"America/Los_Angeles"), "LEX": (38.03,-84.62,"America/New_York"),
 "LV": (36.08,-115.16,"America/Los_Angeles"), "MIA": (25.79,-80.31,"America/New_York"), "MIN": (44.89,-93.23,"America/Chicago"),
 "MKE": (42.95,-87.9,"America/Chicago"), "NOLA": (30.0,-90.26,"America/Chicago"), "NYC": (40.79,-73.97,"America/New_York"),
 "OKC": (35.4,-97.61,"America/Chicago"), "ORL": (28.54,-81.32,"America/New_York"), "PHIL": (39.87,-75.26,"America/New_York"),
 "PHX": (33.44,-112.06,"America/Phoenix"), "PIT": (40.48,-80.25,"America/New_York"), "PVD": (41.72,-71.43,"America/New_York"),
 "SAN": (32.74,-117.19,"America/Los_Angeles"), "SATX": (29.52,-98.46,"America/Chicago"), "SDF": (38.18,-85.74,"America/New_York"),
 "SEA": (47.46,-122.31,"America/Los_Angeles"), "SFO": (37.63,-122.4,"America/Los_Angeles"), "SGF": (37.24,-93.41,"America/Chicago"),
 "STL": (38.74,-90.37,"America/Chicago"), "TAM": (27.97,-82.53,"America/New_York"), "TPA": (27.97,-82.53,"America/New_York"),
 "TTN": (40.22,-74.75,"America/New_York"), "WPB": (26.67,-80.1,"America/New_York"),
}
# code: (high series, low series, lat, lon, open-meteo timezone)
CITIES = {
 "NYC": ("KXHIGHNY","KXLOWTNYC",40.78,-73.97,"America/New_York"), "CHI": ("KXHIGHCHI","KXLOWTCHI",41.79,-87.75,"America/Chicago"),
 "MIA": ("KXHIGHMIA","KXLOWTMIA",25.79,-80.32,"America/New_York"), "LAX": ("KXHIGHLAX","KXLOWTLAX",33.94,-118.41,"America/Los_Angeles"),
 "DEN": ("KXHIGHDEN","KXLOWTDEN",39.86,-104.67,"America/Denver"), "AUS": ("KXHIGHAUS","KXLOWTAUS",30.19,-97.67,"America/Chicago"),
 "PHIL": ("KXHIGHPHIL","KXLOWTPHIL",39.87,-75.24,"America/New_York"), "ATL": ("KXHIGHTATL","KXLOWTATL",33.64,-84.43,"America/New_York"),
 "BOS": ("KXHIGHTBOS","KXLOWTBOS",42.36,-71.01,"America/New_York"), "DAL": ("KXHIGHTDAL","KXLOWTDAL",32.85,-96.85,"America/Chicago"),
 "DC": ("KXHIGHTDC","KXLOWTDC",38.85,-77.04,"America/New_York"), "EWR": ("KXHIGHTEWR","KXLOWTEWR",40.69,-74.17,"America/New_York"),
 "HOU": ("KXHIGHTHOU","KXLOWTHOU",29.65,-95.28,"America/Chicago"), "LV": ("KXHIGHTLV","KXLOWTLV",36.08,-115.15,"America/Los_Angeles"),
 "MSP": ("KXHIGHTMIN","KXLOWTMIN",44.88,-93.22,"America/Chicago"), "NOLA": ("KXHIGHTNOLA","KXLOWTNOLA",29.99,-90.26,"America/Chicago"),
 "OKC": ("KXHIGHTOKC","KXLOWTOKC",35.39,-97.60,"America/Chicago"), "PHX": ("KXHIGHTPHX","KXLOWTPHX",33.44,-112.07,"America/Phoenix"),
 "SAN": ("KXHIGHTSAN","KXLOWTSAN",32.73,-117.19,"America/Los_Angeles"), "SATX": ("KXHIGHTSATX","KXLOWTSATX",29.53,-98.47,"America/Chicago"),
 "SDF": ("KXHIGHTSDF","KXLOWTSDF",38.17,-85.74,"America/New_York"), "SEA": ("KXHIGHTSEA","KXLOWTSEA",47.45,-122.31,"America/Los_Angeles"),
 "SFO": ("KXHIGHTSFO","KXLOWTSFO",37.62,-122.38,"America/Los_Angeles"), "TTTN": ("KXHIGHTTTN","KXLOWTTTN",40.22,-74.75,"America/New_York"),
}

def get(url, tries=3):
    for a in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "kalshi-paper/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r: return json.load(r)
        except Exception:
            if a == tries - 1: return None
            import time; time.sleep(2 * (a + 1))
    return None

def ncdf(x): return 0.5 * (1 + math.erf(x / math.sqrt(2)))
def mix_sf(members, T, sigma, bias):
    return sum(1 - ncdf((T + 0.5 - (x + bias)) / sigma) for x in members) / len(members)

def strike_prob(m, members, cal):
    bias, sigma = cal; st = m.get("strike_type")
    if st == "greater": return mix_sf(members, m["floor_strike"], sigma, bias)
    if st == "less": return 1 - mix_sf(members, m["cap_strike"] - 1, sigma, bias)
    if st == "between": return mix_sf(members, m["floor_strike"] - 1, sigma, bias) - mix_sf(members, m["cap_strike"], sigma, bias)
    return None

def model_p_se(m, members, cal):
    bias, sigma = cal; p = strike_prob(m, members, cal)
    if p is None: return None, None
    vars_ = []
    for sg in (0.75, 1.4):
        for sh in (-0.8, 0.8):
            vars_.append(strike_prob(m, [x + sh for x in members], (bias, sigma * sg)))
    se = max(0.02, (max([p] + vars_) - min([p] + vars_)) / 3)
    return min(0.995, max(0.005, p)), se

def fee_pc(price, count): return math.ceil(0.07 * count * price * (1 - price) * 100 - 1e-9) / 100 / count

def members_for(lat, lon, tz, day, kind):
    tzq = tz.replace("/", "%2F")
    d = get(f"https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}"
            f"&hourly=temperature_2m&models={','.join(MODELS)}&forecast_days=4"
            f"&temperature_unit=fahrenheit&timezone={tzq}")
    if not d: return None
    h = d["hourly"]; vals = []
    for i, t in enumerate(h["time"]):
        if t[:10] != day: continue
        row = [h[f"temperature_2m_{m}"][i] for m in MODELS]
        if all(v is not None for v in row): vals.append(row)
    if not vals: return None
    agg = max if kind == "hi" else min
    return [agg(col) for col in zip(*vals)]

def precip_members_for(lat, lon, tz, day):
    """Per-model daily precip totals (inches) for the climate day, live forecast."""
    tzq = tz.replace("/", "%2F")
    d = get(f"https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}"
            f"&hourly=precipitation&models={','.join(MODELS)}&forecast_days=4"
            f"&timezone={tzq}")
    if not d: return None
    h = d["hourly"]; sums = [0.0] * len(MODELS); seen = False
    for i, t in enumerate(h["time"]):
        if t[:10] != day: continue
        row = [h[f"precipitation_{m}"][i] for m in MODELS]
        if any(v is None for v in row): continue
        seen = True
        for j, v in enumerate(row): sums[j] += v
    if not seen: return None
    return [s / 25.4 for s in sums]

def p_rain(members, tau): return sum(1 - math.exp(-max(x, 0.0) / tau) for x in members) / len(members)

def rain_p_se(members):
    p = p_rain(members, RAIN_TAU)
    vars_ = [p_rain(members, RAIN_TAU * 0.6), p_rain(members, RAIN_TAU * 1.6),
             p_rain([x * 0.7 for x in members], RAIN_TAU), p_rain([x * 1.4 + 0.01 for x in members], RAIN_TAU)]
    se = max(0.02, (max([p] + vars_) - min([p] + vars_)) / 3)
    return min(0.995, max(0.005, p)), se

MONTHS = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"]
def event_frag(day_iso):
    y, mo, dd = day_iso.split("-")
    return f"{y[2:]}{MONTHS[int(mo)-1]}{dd}"

def evaluate(m, p, se):
    """Shared posterior + edge gate. Returns (side, price, post_p, lcb) or None."""
    bid = m.get("yes_bid_dollars"); ask = m.get("yes_ask_dollars")
    if bid is None or ask is None: return None
    bid, ask = float(bid), float(ask)
    if bid < 0.01 or ask > 0.99 or ask <= bid: return None
    mid = (bid + ask) / 2
    pmC = min(0.999, max(0.001, p)); v = max(se ** 2, 1e-6)
    n1 = max(0.0, pmC * (1 - pmC) / v - 1); w = n1 / (CFG["ps"] + n1)
    post_p = mid + w * (pmC - mid)
    if abs(post_p - mid) > CFG["cap"]: post_p = mid + math.copysign(CFG["cap"], post_p - mid)
    post_se = math.sqrt(post_p * (1 - post_p) / (CFG["ps"] + n1 + 1))
    for side in (1, 0):
        p_side = post_p if side else 1 - post_p
        if p_side < CFG["minwp"]: continue
        price = ask if side else 1 - bid
        if price < 0.02 or price > 0.99: continue
        lcb = p_side - CFG["z"] * post_se
        if lcb - price - fee_pc(price, 20) < CFG["bar"]: continue
        return side, price, post_p, lcb
    return None

def load_ledger():
    if not os.path.exists(LEDGER): return []
    with open(LEDGER) as f:
        out = []
        for l in f:
            if not l.strip(): continue
            try: out.append(json.loads(l))
            except ValueError: pass  # a half-written last line (scan was interrupted) must not break settle/report
        return out

def write_ledger(entries):
    """rewrite the ledger atomically so a scan running at the same time can never see (or lose) a half-written file"""
    tmp = LEDGER + ".tmp"
    with open(tmp, "w") as lf:
        for e in entries: lf.write(json.dumps(e) + "\n")
    os.replace(tmp, LEDGER)

def scan():
    now = datetime.datetime.now(datetime.timezone.utc)
    if not (0 <= now.hour <= 8):
        print(f"{now.isoformat()} outside 00-08 UTC decision window — no scan"); return
    day = now.date().isoformat()
    frag = event_frag(day)
    seen = {e["ticker"] for e in load_ledger()}
    fired = 0
    with open(LEDGER, "a") as lf:
        # daily-HIGH temperature ladders only (lows excluded — see header)
        for code, (hs, ls, lat, lon, tz) in CITIES.items():
            d = get(f"{API}/markets?series_ticker={hs}&status=open&limit=1000")
            if not d: continue
            mem = None
            for m in d.get("markets", []):
                if m["ticker"] in seen: continue
                if frag not in m.get("event_ticker", ""): continue
                if mem is None: mem = members_for(lat, lon, tz, day, "hi")
                if mem is None: break
                p, se = model_p_se(m, mem, CAL_HI)
                if p is None: continue
                ev = evaluate(m, p, se)
                if ev is None: continue
                side, price, post_p, lcb = ev
                e = {"ts": now.isoformat(), "ticker": m["ticker"], "city": code, "kind": "hi",
                     "side": "yes" if side else "no", "ask": price, "model_p": round(p, 4),
                     "post_p": round(post_p, 4), "lcb": round(lcb, 4), "settled": False}
                lf.write(json.dumps(e) + "\n"); seen.add(m["ticker"]); fired += 1
        # KXRAIN any-precip binaries
        d = get(f"{API}/markets?series_ticker=KXRAIN&status=open&limit=1000")
        if d:
            memcache = {}
            for m in d.get("markets", []):
                if m["ticker"] in seen: continue
                if frag not in m.get("event_ticker", ""): continue
                suf = m["ticker"].rsplit("-", 1)[-1]
                st = RAIN_STATIONS.get(suf)
                if st is None: continue
                if suf not in memcache:
                    memcache[suf] = precip_members_for(st[0], st[1], st[2], day)
                mem = memcache[suf]
                if mem is None: continue
                p, se = rain_p_se(mem)
                ev = evaluate(m, p, se)
                if ev is None: continue
                side, price, post_p, lcb = ev
                e = {"ts": now.isoformat(), "ticker": m["ticker"], "city": suf, "kind": "rain",
                     "side": "yes" if side else "no", "ask": price, "model_p": round(p, 4),
                     "post_p": round(post_p, 4), "lcb": round(lcb, 4), "settled": False}
                lf.write(json.dumps(e) + "\n"); seen.add(m["ticker"]); fired += 1
    print(f"{now.isoformat()} scan complete: {fired} paper trades logged")

def settle():
    entries = load_ledger(); changed = False
    for e in entries:
        if e["settled"]: continue
        d = get(f"{API}/markets/{e['ticker']}")
        res = d["market"].get("result") if d else None
        if res not in ("yes", "no"): continue  # not settled yet
        win = (res == "yes") == (e["side"] == "yes")
        for cnt in (1, 20):
            f = fee_pc(e["ask"], cnt)
            e[f"pnl_fee{cnt}"] = round((1 - e["ask"] - f) if win else -(e["ask"] + f), 4)
        e["win"] = win; e["settled"] = True; changed = True
    if changed:
        # re-read first: a scan may have appended new entries while we were fetching results; keep those and only update what we settled
        done = {e["ticker"]: e for e in entries if e["settled"]}
        fresh = load_ledger()
        for e in fresh:
            if e["ticker"] in done and not e["settled"]: e.update(done[e["ticker"]])
        entries = fresh
        write_ledger(entries)
    report(entries)

def report(entries=None):
    if entries is None: entries = load_ledger()
    s = [e for e in entries if e["settled"]]
    n = len(s)
    print(f"paper ledger: {len(entries)} logged, {n} settled")
    if n == 0: return
    w = sum(e["win"] for e in s); ph = w / n; z = 1.96
    den = 1 + z * z / n; cen = (ph + z * z / (2 * n)) / den
    half = z * math.sqrt(ph * (1 - ph) / n + z * z / (4 * n * n)) / den
    for cnt in (1, 20):
        pn = [e[f"pnl_fee{cnt}"] for e in s]; mean = sum(pn) / n
        sd = math.sqrt(sum((x - mean) ** 2 for x in pn) / (n - 1)) if n > 1 else 0.0
        se = sd / math.sqrt(n)
        print(f" fee@{cnt}: win {ph:.3f} [CI {cen-half:.3f}-{cen+half:.3f}] exp {100*mean:+.2f}c "
              f"[CI {100*(mean-1.96*se):+.2f}..{100*(mean+1.96*se):+.2f}] ROI {sum(pn)/sum(e['ask']+fee_pc(e['ask'],cnt) for e in s):+.3f}")
    pn = [e["pnl_fee1"] for e in s]; mean = sum(pn) / n
    sd = math.sqrt(sum((x - mean) ** 2 for x in pn) / (n - 1)) if n > 1 else 0.0
    lo = mean - 1.96 * sd / math.sqrt(n)
    missing = []
    if n < 50: missing.append(f"n={n}/50")
    if ph < 0.75: missing.append(f"win {ph:.1%} < 75%")
    if mean <= 0: missing.append("expectancy not above 0")
    elif lo <= 0: missing.append(f"expectancy CI low {100*lo:+.2f}c still includes 0")
    print("PROMOTION CRITERIA (n>=50, win>=75%, exp>0, exp CI excludes 0):", "MET" if not missing else "not yet (" + "; ".join(missing) + ")")

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "report"
    {"scan": scan, "settle": settle, "report": report}.get(cmd, report)()

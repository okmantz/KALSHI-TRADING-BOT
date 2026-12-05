// desktop/lib/kvfile.mjs — a tiny file-backed stand-in for Cloudflare KV, so worker/account-sync.js runs unchanged on your computer.
// Supports get(key, 'json'?), put(key, value, { expirationTtl }), delete(key). Writes are atomic (temp file + rename).
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

export function fileKV(path, now = () => Date.now()) {
  mkdirSync(dirname(path), { recursive: true });
  let data = {};
  try { if (existsSync(path)) data = JSON.parse(readFileSync(path, 'utf8')) || {}; } catch { data = {}; }
  const live = (k) => { const e = data[k]; if (!e) return null; if (e.exp && e.exp <= now()) { delete data[k]; return null; } return e; };
  const save = () => {
    // counters (rate limits, failed attempts) live in memory only; account records are saved to disk
    const keep = Object.fromEntries(Object.entries(data).filter(([k, e]) => k.startsWith('acct:') && !(e.exp && e.exp <= now())));
    const tmp = path + '.tmp';
    writeFileSync(tmp, JSON.stringify(keep), { mode: 0o600 });
    renameSync(tmp, path);
  };
  return {
    async get(k, type) { const e = live(k); if (!e) return null; return type === 'json' ? JSON.parse(e.v) : e.v; },
    async put(k, v, opts = {}) { data[k] = { v: String(v), exp: opts.expirationTtl ? now() + opts.expirationTtl * 1000 : 0 }; if (k.startsWith('acct:')) save(); },
    async delete(k) { const had = k in data; delete data[k]; if (had && k.startsWith('acct:')) save(); },
    _dump: () => data,
  };
}

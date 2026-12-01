// store.js — tiny async key/value tables. IndexedDB in browsers, JSON file in Node CLI, Map in tests.

const TABLES = ['predictions', 'trades', 'orders', 'equity', 'hist', 'series', 'kv', 'log'];

class MemStore {
  constructor() { this.t = Object.fromEntries(TABLES.map((n) => [n, new Map()])); }
  async put(table, key, val) { this.t[table].set(key, val); }
  async bulkPut(table, rows) { for (const [k, v] of rows) this.t[table].set(k, v); }
  async get(table, key) { return this.t[table].get(key); }
  async all(table) { return [...this.t[table].values()]; }
  async entries(table) { return [...this.t[table].entries()]; }
  async del(table, key) { this.t[table].delete(key); }
  async clear(table) { this.t[table].clear(); }
  async count(table) { return this.t[table].size; }
  async flush() {}
}

class FileStore extends MemStore {
  constructor(path, fs) {
    super();
    this.path = path; this.fs = fs; this.dirty = false;
    try {
      const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
      for (const n of TABLES) this.t[n] = new Map(raw[n] || []);
    } catch { /* new file */ }
    this._timer = setInterval(() => this.flush(), 5000);
    this._timer.unref?.();
  }
  async put(...a) { await super.put(...a); this.dirty = true; }
  async bulkPut(...a) { await super.bulkPut(...a); this.dirty = true; }
  async del(...a) { await super.del(...a); this.dirty = true; }
  async clear(...a) { await super.clear(...a); this.dirty = true; }
  async flush() {
    if (!this.dirty) return;
    const out = {};
    for (const n of TABLES) out[n] = [...this.t[n].entries()];
    this.fs.writeFileSync(this.path + '.tmp', JSON.stringify(out));
    this.fs.renameSync(this.path + '.tmp', this.path);
    this.dirty = false;
  }
}

class IdbStore {
  constructor(db) { this.db = db; }
  static open(name = 'kalshi-quant-engine') {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => { for (const t of TABLES) if (!req.result.objectStoreNames.contains(t)) req.result.createObjectStore(t); };
      req.onsuccess = () => resolve(new IdbStore(req.result));
      req.onerror = () => reject(req.error);
    });
  }
  _tx(table, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(table, mode);
      const st = tx.objectStore(table);
      let result;
      Promise.resolve(fn(st)).then((r) => { result = r; }).catch(reject);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  _req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
  put(table, key, val) { return this._tx(table, 'readwrite', (st) => this._req(st.put(val, key))); }
  bulkPut(table, rows) { return this._tx(table, 'readwrite', (st) => { for (const [k, v] of rows) st.put(v, k); }); }
  get(table, key) { return this._tx(table, 'readonly', (st) => this._req(st.get(key))); }
  all(table) { return this._tx(table, 'readonly', (st) => this._req(st.getAll())); }
  async entries(table) {
    return this._tx(table, 'readonly', async (st) => {
      const keys = await this._req(st.getAllKeys());
      const vals = await this._req(st.getAll());
      return keys.map((k, i) => [k, vals[i]]);
    });
  }
  del(table, key) { return this._tx(table, 'readwrite', (st) => this._req(st.delete(key))); }
  clear(table) { return this._tx(table, 'readwrite', (st) => this._req(st.clear())); }
  count(table) { return this._tx(table, 'readonly', (st) => this._req(st.count())); }
  async flush() {}
}

export async function openStore({ file, ns = '' } = {}) {
  if (file) {
    const fs = await import('node:fs');
    return new FileStore(file, fs);
  }
  if (typeof indexedDB !== 'undefined') {
    try { return await IdbStore.open(ns ? `kalshi-quant-engine-${ns}` : 'kalshi-quant-engine'); } catch (e) { console.warn('IndexedDB unavailable, using memory store', e); }
  }
  return new MemStore();
}
export { MemStore };

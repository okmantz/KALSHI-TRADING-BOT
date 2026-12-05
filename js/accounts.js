// accounts.js — email + password accounts for the static site. There is no server, so an "account" is a local, encrypted
// vault on THIS device:
//   • password → PBKDF2-SHA256 (600k iterations, random salt) → AES-GCM key. The password itself is never stored.
//   • the vault (Kalshi key ID + private key) is stored only as AES-GCM ciphertext; without the password it is unreadable.
//   • each account has its own settings, ledgers and prediction log (namespaced storage).
// Honest limits: it protects against someone browsing this device's storage, not against malware running in your browser;
// it does not sync between devices (use Export); a forgotten password cannot be recovered (the key can be re-created at Kalshi).

const enc = new TextEncoder(), dec = new TextDecoder();
const subtle = () => globalThis.crypto?.subtle;
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

export const KDF_ITERATIONS = 600_000;
export const normEmail = (e) => String(e || '').trim().toLowerCase();
export const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normEmail(e)) && normEmail(e).length <= 254;

export function passwordStrength(pw) {
  pw = String(pw || '');
  const hints = [];
  let score = 0;
  if (pw.length >= 10) score++; else hints.push('Use at least 10 characters');
  if (pw.length >= 14) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++; else hints.push('Mix upper and lower case');
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) score++; else hints.push('Add a number and a symbol');
  if (/^(password|12345678|qwerty|letmein|admin|kalshi)/i.test(pw) || /(.)\1{3,}/.test(pw)) { score = Math.min(score, 1); hints.unshift('Avoid common words and repeated characters'); }
  score = Math.max(0, Math.min(4, score));
  return { score, label: ['Too weak', 'Weak', 'Okay', 'Strong', 'Excellent'][score], hints: hints.slice(0, 2), ok: pw.length >= 10 && score >= 2 };
}

async function deriveKey(password, salt, iter, extractable = true) {
  const base = await subtle().importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']);
}
async function seal(key, obj) {
  const iv = rand(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
  return { iv: b64(iv), ct: b64(ct) };
}
async function open(key, box) {
  const pt = await subtle().decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.ct));
  return JSON.parse(dec.decode(pt));
}

export class AccountError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

/** storage / session are Storage-like ({getItem,setItem,removeItem}); injectable so tests need no browser */
export function createAccounts({ storage = globalThis.localStorage, session = globalThis.sessionStorage, iter = KDF_ITERATIONS } = {}) {
  const LS = 'kqe.accounts.v1', SESS = 'kqe.session.v1', VAULT = (id) => `kqe.vault.${id}`;
  const read = () => { try { return JSON.parse(storage.getItem(LS)) || { users: [] }; } catch { return { users: [] }; } };
  const write = (d) => storage.setItem(LS, JSON.stringify(d));
  let fails = 0, lockUntil = 0;

  const api = {
    list: () => read().users.map((u) => ({ id: u.id, email: u.email, created: u.created })),
    hasAccounts: () => read().users.length > 0,
    legacyAdopted: () => read().users.some((u) => u.legacy),

    /** first account on a device that already has pre-account data adopts it (legacy namespace '') */
    async create(email, password, { adoptLegacy = false, remember = false } = {}) {
      if (!subtle()) throw new AccountError('Secure storage needs HTTPS (GitHub Pages is) or localhost.', 'nocrypto');
      email = normEmail(email);
      if (!validEmail(email)) throw new AccountError('Enter a valid email address.', 'email');
      if (!passwordStrength(password).ok) throw new AccountError('Choose a stronger password (10+ characters, mixed case and a number or symbol).', 'weak');
      const d = read();
      if (d.users.some((u) => u.email === email)) throw new AccountError('An account with this email already exists on this device. Sign in instead.', 'exists');
      const salt = rand(16), key = await deriveKey(password, salt, iter);
      const user = { id: b64(rand(9)).replace(/[^A-Za-z0-9]/g, 'x'), email, salt: b64(salt), iter, check: await seal(key, { ok: 'kqe-v1' }), created: Date.now(), legacy: !!adoptLegacy && !d.users.some((u) => u.legacy) };
      d.users.push(user); write(d);
      storage.setItem(VAULT(user.id), JSON.stringify(await seal(key, {})));
      const sess = api._session(user, key);
      await api._persistSession(sess, remember);
      return sess;
    },

    async signIn(email, password, { remember = false } = {}) {
      if (!subtle()) throw new AccountError('Secure storage needs HTTPS (GitHub Pages is) or localhost.', 'nocrypto');
      if (Date.now() < lockUntil) throw new AccountError(`Too many attempts. Try again in ${Math.ceil((lockUntil - Date.now()) / 1000)}s.`, 'locked');
      email = normEmail(email);
      const user = read().users.find((u) => u.email === email);
      // The account list is stored in plain sight on this device anyway, so saying "not on this device" leaks nothing — and it is
      // the most common sign-in problem (accounts live in the browser that created them: another browser, a private tab, the
      // home-screen app vs Safari, or a different web address each have their own storage).
      if (!user) {
        const others = read().users.length;
        throw new AccountError(others ? 'No account with this email in this browser. Check the spelling, or restore a backup / use your sync server if you created it somewhere else.' : 'No accounts exist in this browser yet. Accounts are stored in the browser that created them — restore a backup, use your sync server, or create the account again.', 'nouser');
      }
      // a password manager or phone keyboard can add a stray space; try the exact text first, then the trimmed text
      const tries = [password, ...(String(password).trim() !== password ? [String(password).trim()] : [])];
      let key = null;
      for (const pw of tries) {
        const k = await deriveKey(pw, unb64(user.salt), user.iter);
        try { const chk = await open(k, user.check); if (chk.ok === 'kqe-v1') { key = k; break; } } catch { /* wrong password */ }
      }
      if (!key) {
        fails++; if (fails >= 3) lockUntil = Date.now() + Math.min(60_000, 2 ** fails * 1000);
        throw new AccountError('That password is incorrect for this account (passwords are case-sensitive).', 'bad');
      }
      fails = 0;
      const s = api._session(user, key);
      await api._persistSession(s, remember);
      return s;
    },

    _session(user, key) { return { id: user.id, email: user.email, ns: user.legacy ? '' : user.id, key, user }; },

    /** keep the tab signed in across reloads (sessionStorage), or on the device (remember=true → localStorage; weaker) */
    async _persistSession(s, remember) {
      const raw = new Uint8Array(await subtle().exportKey('raw', s.key));
      const blob = JSON.stringify({ id: s.id, k: b64(raw) });
      (remember ? storage : session).setItem(SESS, blob);
      (remember ? session : storage).removeItem?.(SESS);
    },

    async restore() {
      if (!subtle()) return null;
      const blob = session?.getItem(SESS) || storage.getItem(SESS);
      if (!blob) return null;
      try {
        const { id, k } = JSON.parse(blob);
        const user = read().users.find((u) => u.id === id);
        if (!user) return null;
        const key = await subtle().importKey('raw', unb64(k), 'AES-GCM', true, ['encrypt', 'decrypt']);
        await open(key, user.check); // proves the stored key is still this account's key
        return api._session(user, key);
      } catch { api.signOut(); return null; }
    },
    signOut() { try { session?.removeItem(SESS); storage.removeItem(SESS); } catch { /* ignore */ } },

    async readVault(s) {
      const raw = storage.getItem(VAULT(s.id));
      if (!raw) return {};
      try { return await open(s.key, JSON.parse(raw)); } catch { throw new AccountError('Could not decrypt the vault.', 'vault'); }
    },
    async writeVault(s, obj) { storage.setItem(VAULT(s.id), JSON.stringify(await seal(s.key, obj))); },

    async changePassword(s, oldPw, newPw) {
      const user = read().users.find((u) => u.id === s.id);
      const oldKey = await deriveKey(oldPw, unb64(user.salt), user.iter);
      try { await open(oldKey, user.check); } catch { throw new AccountError('Current password is incorrect.', 'bad'); }
      if (!passwordStrength(newPw).ok) throw new AccountError('Choose a stronger new password.', 'weak');
      const vault = await api.readVault(s);
      const salt = rand(16), key = await deriveKey(newPw, salt, iter);
      const d = read(), u = d.users.find((x) => x.id === s.id);
      Object.assign(u, { salt: b64(salt), iter, check: await seal(key, { ok: 'kqe-v1' }) }); write(d);
      storage.setItem(VAULT(s.id), JSON.stringify(await seal(key, vault)));
      const ns = api._session(u, key);
      await api._persistSession(ns, !!storage.getItem(SESS));
      return ns;
    },

    /** password-protected backup of this account (vault ciphertext + salt) — restore on any device with Import */
    exportAccount(s, extra = {}) {
      const u = read().users.find((x) => x.id === s.id);
      return JSON.stringify({ kqe: 'account-backup', v: 1, user: { email: u.email, salt: u.salt, iter: u.iter, check: u.check, legacy: false }, vault: JSON.parse(storage.getItem(VAULT(s.id)) || 'null'), extra });
    },
    async importAccount(json) {
      let o; try { o = JSON.parse(json); } catch { throw new AccountError('That file is not a backup.', 'format'); }
      if (o.kqe !== 'account-backup' || !o.user?.email || !o.user?.salt) throw new AccountError('That file is not a backup.', 'format');
      const d = read();
      if (d.users.some((u) => u.email === normEmail(o.user.email))) throw new AccountError('This email already has an account on this device.', 'exists');
      const user = { id: b64(rand(9)).replace(/[^A-Za-z0-9]/g, 'x'), email: normEmail(o.user.email), salt: o.user.salt, iter: o.user.iter, check: o.user.check, created: Date.now(), legacy: false };
      d.users.push(user); write(d);
      if (o.vault) storage.setItem(VAULT(user.id), JSON.stringify(o.vault));
      return { id: user.id, email: user.email, extra: o.extra || {} };
    },
    /** bring this device's copy of an account up to date from a backup (same email): new device → added; existing → replaced, same id */
    async upsertFromBackup(json) {
      let o; try { o = typeof json === 'string' ? JSON.parse(json) : json; } catch { throw new AccountError('That file is not a backup.', 'format'); }
      if (o?.kqe !== 'account-backup' || !o.user?.email || !o.user?.salt) throw new AccountError('That file is not a backup.', 'format');
      const d = read(), u = d.users.find((x) => x.email === normEmail(o.user.email));
      if (!u) return { ...(await api.importAccount(JSON.stringify(o))), added: true };
      Object.assign(u, { salt: o.user.salt, iter: o.user.iter, check: o.user.check }); write(d);
      if (o.vault) storage.setItem(VAULT(u.id), JSON.stringify(o.vault));
      return { id: u.id, email: u.email, added: false };
    },
    deleteAccount(s) {
      const d = read(); d.users = d.users.filter((u) => u.id !== s.id); write(d);
      storage.removeItem(VAULT(s.id)); api.signOut();
    },
  };
  return api;
}

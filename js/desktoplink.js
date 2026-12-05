// desktoplink.js — inside the desktop app, keep each account mirrored to the desktop program so the SAME email + password works on
// the computer and on a phone connected to it. Nothing to set up: create the account (or connect your key) on either device, then
// sign in on the other.
//
// It wraps the accounts object (accounts.js). What is sent is the same encrypted backup as "Download account backup": the program
// stores ciphertext only. A sign-in token derived from your password (not the password, not the vault key) is kept on this device
// so later changes — e.g. connecting your Kalshi key — reach the program without asking for the password again.
import { createSync, SyncError, syncToken } from './sync.js';
import { AccountError, normEmail } from './accounts.js';

const TOK = (id) => `kqe.dsync.${id}`;
const REV = (id) => `kqe.dsync.rev.${id}`;

export function linkAccountsToDesktop(accounts, { url, storage = globalThis.localStorage, fetchImpl, iter, onStatus = () => {} } = {}) {
  const sync = createSync({ url, fetchImpl, iter });
  const get = (k) => { try { return storage.getItem(k); } catch { return null; } };
  const set = (k, v) => { try { if (v === null || v === undefined) storage.removeItem(k); else storage.setItem(k, String(v)); } catch { /* storage full */ } };
  const tokenOf = (email, password) => syncToken(email, password, iter);
  const idOf = (email) => accounts.list().find((u) => u.email === normEmail(email))?.id;

  const status = { state: 'idle', at: 0, error: '' };
  const report = (state, error = '') => { Object.assign(status, { state, at: Date.now(), error }); try { onStatus(status); } catch { /* UI gone */ } };

  /** remote copy → this device, if it is newer than what we last saw. Returns the pull result or null (none there). */
  async function pullInto(email, cred) {
    let got;
    try { got = await sync.pull(email, cred); } catch (e) { if (e instanceof SyncError && e.status === 404) return null; throw e; }
    const id = idOf(email);
    if (!id || Number(got.rev) > Number(get(REV(id)) || 0)) {
      const r = await accounts.upsertFromBackup(got.backup);
      set(REV(r.id), got.rev);
    }
    return got;
  }
  async function pushFrom(s, cred) {
    const r = await sync.push(s.email, cred, accounts.exportAccount(s));
    set(REV(s.id), r.rev);
    report('synced');
    return r;
  }
  let timer = null;
  const pushSoon = (s) => {
    const tok = get(TOK(s.id)); if (!tok) return;
    clearTimeout(timer);
    timer = setTimeout(() => { pushFrom(s, { token: tok }).catch((e) => report('error', e.message || String(e))); }, 400);
  };

  const orig = { create: accounts.create, signIn: accounts.signIn, writeVault: accounts.writeVault, changePassword: accounts.changePassword, restore: accounts.restore };

  accounts.create = async (email, password, opts = {}) => {
    // the program may already hold this account (made on the other device): use it instead of making a second, different one
    try {
      const got = await pullInto(email, password);
      if (got) { report('pulled'); return accounts.signIn(email, password, opts); }
    } catch (e) {
      if (e instanceof SyncError && e.status === 401) throw new AccountError('This email already has an account on your computer, with a different password. Switch to "Sign in" and use that password, or pick another email.', 'exists');
      if (!(e instanceof SyncError)) throw e; // not a sync problem
      report('error', e.message); // program unreachable: create locally, mirror later
    }
    const s = await orig.create(email, password, opts);
    set(TOK(s.id), await tokenOf(email, password));
    try { await pushFrom(s, password); } catch (e) { report('error', e.message || String(e)); }
    return s;
  };

  accounts.signIn = async (email, password, opts = {}) => {
    let remote = 'unknown';
    try { remote = (await pullInto(email, password)) ? 'pulled' : 'none'; } catch (e) { remote = e instanceof SyncError && e.status === 401 ? 'rejected' : 'offline'; if (remote === 'offline') report('error', e.message); }
    const s = await orig.signIn(email, password, opts);
    if (remote !== 'rejected') set(TOK(s.id), await tokenOf(email, password));
    if (remote === 'none') { try { await pushFrom(s, password); } catch (e) { report('error', e.message || String(e)); } } // first time on the program: mirror it
    else if (remote === 'pulled') report('pulled');
    return s;
  };

  accounts.writeVault = async (s, obj) => { await orig.writeVault(s, obj); pushSoon(s); };

  accounts.changePassword = async (s, oldPw, newPw) => {
    const ns = await orig.changePassword(s, oldPw, newPw);
    // the program checks the token made from the OLD password: remove that copy, then store a fresh one under the new password
    try { await sync.remove(s.email, oldPw); set(REV(ns.id), 0); await pushFrom(ns, newPw); set(TOK(ns.id), await tokenOf(ns.email, newPw)); } catch (e) { report('error', e.message || String(e)); }
    return ns;
  };

  accounts.restore = async () => {
    const s = await orig.restore();
    if (!s) return s;
    const tok = get(TOK(s.id));
    if (!tok) return s;
    try {
      const got = await pullInto(s.email, { token: tok });
      if (!got) { await pushFrom(s, { token: tok }); return s; }
      // newer copy from the other device, same password → this session still opens it; different password → sign in again
      return await orig.restore();
    } catch (e) { report('error', e.message || String(e)); return s; }
  };

  accounts.desktopSync = { status, pushNow: (s) => pushFrom(s, { token: get(TOK(s.id)) }), hasToken: (s) => !!get(TOK(s.id)) };
  return accounts;
}

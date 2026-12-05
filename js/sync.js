// sync.js — optional cross-device sign-in. The account backup (already encrypted on the device — see accounts.js) is stored on a tiny
// Cloudflare Worker you deploy yourself (worker/account-sync.js). The server holds ciphertext and a hash of a SEPARATE sign-in token; it
// never learns the password, the Kalshi key, or the key that opens the backup.
//
//   token  = PBKDF2-SHA256(password, "kqe-sync-auth|" + email, 200 000) → base64url   (different salt label than the vault key)
//   id     = SHA-256(lower-cased email) → hex
//
// New device:  pull(email, password) → accounts.importAccount(backup) → accounts.signIn(email, password). Same email + password, same account.

const enc = new TextEncoder();
const subtle = () => globalThis.crypto?.subtle;
const b64url = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
export const normEmail = (e) => String(e || '').trim().toLowerCase();
export const SYNC_ITER = 200_000;

export async function syncId(email) {
  const d = await subtle().digest('SHA-256', enc.encode(normEmail(email)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function syncToken(email, password, iter = SYNC_ITER) {
  const base = await subtle().importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle().deriveBits({ name: 'PBKDF2', salt: enc.encode('kqe-sync-auth|' + normEmail(email)), iterations: iter, hash: 'SHA-256' }, base, 384);
  return b64url(new Uint8Array(bits)); // 48 bytes → 64 chars
}

export class SyncError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

export function createSync({ url, fetchImpl = globalThis.fetch?.bind(globalThis), iter = SYNC_ITER } = {}) {
  const base = String(url || '').replace(/\/+$/, '');
  const call = async (method, email, password, body, extra = {}) => {
    if (!base) throw new SyncError('No sync server is set. Deploy worker/account-sync.js and paste its address in Settings → Account.', 0);
    // `password` may also be { token } — a token saved earlier (the desktop app keeps one so it can mirror changes without asking again)
    const auth = password && typeof password === 'object' && password.token ? password.token : await syncToken(email, password, iter);
    const headers = { 'x-kqe-id': await syncId(email), 'x-kqe-auth': auth, ...extra };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let r;
    try { r = await fetchImpl(base + '/v1/account', { method, headers, body, cache: 'no-store' }); } catch { throw new SyncError('Could not reach the sync server.', 0); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new SyncError(j.error || `sync server answered ${r.status}`, r.status);
    return j;
  };
  return {
    /** upload this device's encrypted backup (creates the account on the server the first time). Returns { rev } */
    push: (email, password, backupJson, { rev = null } = {}) => call('PUT', email, password, backupJson, rev === null ? {} : { 'if-match': String(rev) }),
    /** download the newest backup → { rev, updated, backup } (hand `backup` to accounts.importAccount) */
    pull: (email, password) => call('GET', email, password),
    /** erase the server copy */
    remove: (email, password) => call('DELETE', email, password),
  };
}

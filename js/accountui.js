// accountui.js — Settings → Account: who is signed in, password, backup, sign out, delete.
import { h, btn, note, pill, icon, toast, modal, download, field } from './ui.js';
import { passwordStrength } from './accounts.js';
import { createSync } from './sync.js';

const SYNC_KEY = 'kqe.syncurl';
const lsGet = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };

export function accountCard(A) {
  const acc = A.account;
  if (!acc) {
    return h('div', { class: 'conncard' },
      h('div', { class: 'cc-head' }, h('span', { class: 'cc-ic' }, icon('user', 22)), h('div', null, h('b', null, 'You are exploring as a guest'), h('small', null, 'Demo and paper trading work. Create an account to keep your Kalshi key (encrypted) and settings between visits.')), h('span', { class: 'sp' }), pill('Guest')),
      btn('Create an account', () => { try { sessionStorage.removeItem('kqe.guest'); } catch { /* ignore */ } location.reload(); }, { kind: 'primary', ico: 'user' }));
  }
  const changePw = () => {
    const cur = h('input', { type: 'password', autocomplete: 'current-password' }), nw = h('input', { type: 'password', autocomplete: 'new-password' }), msg = h('div', { class: 'hint' });
    nw.addEventListener('input', () => { const st = passwordStrength(nw.value); msg.className = 'hint'; msg.textContent = nw.value ? `${st.label}${st.hints.length ? ' — ' + st.hints.join(' · ') : ''}` : ''; });
    modal('Change password', h('div', { class: 'stack' }, field('Current password', cur), field('New password', nw), msg), (close) => [btn('Cancel', close), btn('Change password', async () => {
      try { A.account = await A.accounts.changePassword(A.account, cur.value, nw.value); toast('Password changed', 'good'); close(); } catch (e) { msg.className = 'hint neg'; msg.textContent = e.message; }
    }, { kind: 'primary' })]);
  };
  const syncNow = () => {
    const url = h('input', { type: 'url', placeholder: 'https://your-sync.workers.dev', value: lsGet(SYNC_KEY), autocapitalize: 'off', spellcheck: 'false' }), pw = h('input', { type: 'password', autocomplete: 'current-password' }), msg = h('div', { class: 'hint' });
    modal('Sync this account', h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Uploads your encrypted account (Kalshi key and settings) so the same email and password works on every device. The server never sees your password or key. Deploy worker/account-sync.js first — see the Guide.'), field('Sync server address', url), field('Your password', pw), msg), (close) => [btn('Cancel', close), btn('Sync now', async () => {
      try {
        try { localStorage.setItem(SYNC_KEY, url.value.trim()); } catch { /* ignore */ }
        const sync = createSync({ url: url.value.trim() });
        await A.accounts.signIn(acc.email, pw.value); // proves the password before it is used for anything
        const r = await sync.push(acc.email, pw.value, A.accounts.exportAccount(acc));
        toast(`Synced (version ${r.rev}). Sign in from a new device with "Sign in from your sync server".`, 'good'); close();
      } catch (e) { msg.className = 'hint neg'; msg.textContent = e.message; }
    }, { kind: 'primary' })]);
  };
  return h('div', { class: 'conncard' },
    h('div', { class: 'cc-head' }, h('span', { class: 'cc-ic on' }, icon('user', 22)), h('div', null, h('b', null, acc.email), h('small', null, 'Signed in · everything is encrypted on this device')), h('span', { class: 'sp' }), pill('Account', 'pos')),
    h('div', { class: 'rowx wrap acctactions' },
      btn('Change password', changePw, { ico: 'lock' }),
      btn('Download account backup', () => { download('kalshi-quant-account-backup.json', A.accounts.exportAccount(acc), 'application/json'); toast('Backup saved. It is still protected by your password.', 'good'); }, { ico: 'download' }),
      btn('Sync across devices', syncNow, { ico: 'swap' }),
      btn('Sign out', () => { A.accounts.signOut(); location.reload(); }, { ico: 'logout' }),
      btn('Delete account', () => { if (confirm('Delete this account, its encrypted key and all settings on this device? This cannot be undone.')) { A.accounts.deleteAccount(acc); try { for (const k of Object.keys(localStorage)) if (k.includes('.' + acc.ns) && acc.ns) localStorage.removeItem(k); indexedDB?.deleteDatabase?.('kalshi-quant-engine-' + acc.ns); } catch { /* ignore */ } location.reload(); } }, { kind: 'ghost' })),
    note('Forgotten passwords cannot be recovered — you would create a new account and a new Kalshi key.', ''));
}

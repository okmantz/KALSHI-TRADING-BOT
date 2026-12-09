// authui.js — the sign-in / create-account screen. Resolves with { session } (signed in) or { guest: true }.
import { h, icon } from './ui.js';
import { passwordStrength, validEmail } from './accounts.js';
import { createSync } from './sync.js';
import { isNativeApp } from './platform.js';
import { downloadBlock } from './installui.js';

const SYNC_KEY = 'kqe.syncurl', REMEMBER_KEY = 'kqe.remember', LAST_EMAIL = 'kqe.lastEmail'; // kept only in this browser: a new device starts empty
const lsGet = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

export const logoSvg = '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 22l7-8 5 4 10-12"/><path d="M21 6h6v6" /></svg>';

export function authScreen({ accounts, hasLegacy = false, canGuest = true }) {
  return new Promise((resolve) => {
    let mode = accounts.hasAccounts() ? 'in' : 'up', viaSync = false;
    const root = h('div', { class: 'auth' });
    const finish = (r) => { root.classList.add('leaving'); setTimeout(() => { root.remove(); resolve(r); }, 220); };

    function paint() {
      const err = h('div', { class: 'autherr', role: 'alert', 'aria-live': 'polite' });
      const email = h('input', { type: 'email', autocomplete: 'username', placeholder: 'you@example.com', required: true, inputmode: 'email', autocapitalize: 'off', spellcheck: 'false' });
      const noFix = { autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }; // a phone must never "fix" a password while it is shown
      const pw = h('input', { type: 'password', autocomplete: mode === 'up' ? 'new-password' : 'current-password', placeholder: mode === 'up' ? 'At least 10 characters' : 'Your password', required: true, ...noFix });
      const pw2 = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Repeat password', ...noFix });
      const meter = h('div', { class: 'meter' }, h('i'), h('i'), h('i'), h('i'));
      const mlabel = h('small', { class: 'mlabel' }, '');
      let remember = isNativeApp() || lsGet(REMEMBER_KEY) !== '0'; // the app on your own phone always stays signed in; // stay signed in by default (a refresh or reopening the app should not ask again)
      const syncUrl = h('input', { type: 'url', placeholder: 'https://your-sync.workers.dev', value: lsGet(SYNC_KEY), autocapitalize: 'off', spellcheck: 'false' });
      const eye = h('button', { type: 'button', class: 'eye', 'aria-label': 'Show password', onClick: () => { const show = pw.type === 'password'; pw.type = show ? 'text' : 'password'; if (mode === 'up') pw2.type = pw.type; eye.replaceChildren(icon(show ? 'eyeoff' : 'eye', 18)); } }, icon('eye', 18));
      pw.addEventListener('input', () => {
        if (mode !== 'up') return;
        const st = passwordStrength(pw.value);
        [...meter.children].forEach((b, i) => { b.className = pw.value && i < st.score ? 's' + st.score : ''; });
        mlabel.textContent = pw.value ? `${st.label}${st.hints.length ? ' — ' + st.hints.join(' · ') : ''}` : '';
      });
      if (mode === 'in') email.value = lsGet(LAST_EMAIL);
      const submit = h('button', { class: 'btn primary lg', type: 'submit' }, mode === 'up' ? 'Create account' : 'Sign in');
      const form = h('form', { class: 'authform', onSubmit: async (ev) => {
        ev.preventDefault(); err.textContent = '';
        if (!validEmail(email.value)) { err.textContent = 'Enter a valid email address.'; return email.focus(); }
        if (mode === 'up' && pw.value !== pw2.value) { err.textContent = 'The two passwords do not match.'; return pw2.focus(); }
        submit.disabled = true; submit.classList.add('busy');
        try {
          if (viaSync && mode === 'in') { // new device: fetch the encrypted account from the sync server, then sign in with the same password
            const url = syncUrl.value.trim(); lsSet(SYNC_KEY, url);
            const got = await createSync({ url }).pull(email.value, pw.value);
            if (!accounts.list().some((u) => u.email === email.value.trim().toLowerCase())) await accounts.importAccount(got.backup);
          }
          lsSet(REMEMBER_KEY, remember ? '1' : '0');
          const session = mode === 'up' ? await accounts.create(email.value, pw.value, { adoptLegacy: hasLegacy, remember }) : await accounts.signIn(email.value, pw.value, { remember });
          lsSet(LAST_EMAIL, remember ? email.value.trim().toLowerCase() : '');
          finish({ session, fresh: mode === 'up' });
        } catch (e) { err.textContent = e.message || String(e); submit.disabled = false; submit.classList.remove('busy'); }
      } },
      h('label', { class: 'f' }, 'Email', email),
      h('label', { class: 'f' }, 'Password', h('div', { class: 'pwwrap' }, pw, eye), mode === 'up' ? h('div', { class: 'strength' }, meter, mlabel) : null),
      mode === 'up' ? h('label', { class: 'f' }, 'Confirm password', pw2) : null,
      mode === 'in' && viaSync ? h('label', { class: 'f' }, 'Sync server address', syncUrl) : null,
      h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: remember, onChange: (e) => { remember = e.target.checked; } }), 'Keep me signed in on this device'),
      err, submit);

      const restore = h('label', { class: 'linkbtn' }, 'Restore from a backup file', h('input', { type: 'file', accept: '.json,application/json', hidden: true, onChange: async (ev) => {
        const f = ev.target.files[0]; if (!f) return;
        try { await accounts.importAccount(await f.text()); mode = 'in'; paint(); root.querySelector('.autherr').textContent = 'Backup restored — sign in with that account\'s password.'; } catch (e) { root.querySelector('.autherr').textContent = e.message; }
      } }));

      root.replaceChildren(h('div', { class: 'authbg' }), h('div', { class: 'authcard' },
        h('div', { class: 'authbrand' }, h('span', { class: 'logo', html: logoSvg }), h('div', null, h('b', null, 'Kalshi Quant'), h('small', null, 'Prediction-market engine'))),
        h('h1', null, mode === 'up' ? 'Create your account' : 'Welcome back'),
        h('p', { class: 'lead' }, mode === 'up' ? 'Your account lives on this device. Your Kalshi key is locked inside it with your password — nobody else, including us, can read it.' : 'Sign in to open your bot, settings and Kalshi connection.'),
        h('div', { class: 'seg authseg' }, [['in', 'Sign in'], ['up', 'Create account']].map(([m, l]) => h('button', { type: 'button', class: mode === m ? 'on' : '', onClick: () => { mode = m; paint(); } }, l))),
        form,
        h('div', { class: 'authfoot' },
          canGuest ? h('button', { type: 'button', class: 'linkbtn', onClick: () => finish({ guest: true }) }, 'Explore without an account (demo & paper only)') : null,
          restore,
          mode === 'in' ? h('button', { type: 'button', class: 'linkbtn', onClick: () => { viaSync = !viaSync; paint(); } }, viaSync ? 'Use this device only' : 'New device? Sign in from your sync server') : null),
        downloadBlock(),
        h('p', { class: 'authfine' }, icon('lock', 14), 'Encrypted on this device with AES-256. A forgotten password cannot be recovered — you would simply create a new Kalshi key.')));
      // put the cursor in the first field, but never pull it away from a field already being filled in (typing or autofill)
      setTimeout(() => { if (!form.contains(document.activeElement)) (email.value ? pw : email).focus(); }, 60);
    }
    paint();
    document.body.append(root);
  });
}

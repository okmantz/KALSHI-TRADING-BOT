// connect.js — Kalshi connection: a guided wizard (modal) plus the compact status card used in Settings.
// Keys are stored only in the signed-in account's encrypted vault; guests keep them in memory for the session.
import { h, card, btn, note, pill, icon, toast, modal } from './ui.js';
import { PRESETS, applyPreset } from './config.js';
import { fmtUsd } from './util.js';

const LINKS = {
  prod: { site: 'https://kalshi.com/account/profile', label: 'kalshi.com → Account & security → API Keys' },
  demo: { site: 'https://demo.kalshi.co/account/profile', label: 'demo.kalshi.co → Account → API Keys' },
  docs: 'https://docs.kalshi.com/getting_started/api_keys',
};
const STYLE_COPY = {
  safe: ['Safe', 'Smallest bets, strictest filters, tightest loss limits. Built to protect capital first.'],
  balanced: ['Balanced', 'The recommended middle: moderate sizing, solid evidence required before sizing up.'],
  active: ['Active', 'Larger bets and more trades. More upside, bigger swings, deeper drawdowns possible.'],
};

/** persist credentials: encrypted vault for accounts, memory only for guests */
export async function saveCredentials(A, keyId, pem) {
  const real = A.real;
  await real.setSigner(keyId, pem);
  real.s.keyId = keyId;
  if (A.account) await A.accounts.writeVault(A.account, { ...(await A.accounts.readVault(A.account)), keyId, pem });
  A.save();
}
export async function forgetCredentials(A) {
  await A.real.setSigner('', '');
  A.real.s.keyId = ''; A.real.s.liveArmed = false;
  if (A.account) { const v = await A.accounts.readVault(A.account); delete v.keyId; delete v.pem; await A.accounts.writeVault(A.account, v); }
  A.save();
}

export function openWizard(A, { startStep = 0, onDone } = {}) {
  const real = A.real, s = real.s;
  const st = { env: s.env === 'demo' ? 'demo' : 'prod', keyId: s.keyId || '', pem: '', style: s.style || 'balanced', mode: 'paper', tested: null, balance: null, orderTest: null };
  let step = startStep, close = () => {};
  const body = h('div', { class: 'wiz' });
  const STEPS = ['Account type', 'Create a key', 'Paste your key', 'Test', 'Style & mode'];
  const stepper = () => h('ol', { class: 'stepper' }, STEPS.map((t, i) => h('li', { class: i < step ? 'done' : i === step ? 'on' : '' }, h('span', null, i < step ? icon('check', 14) : String(i + 1)), h('b', null, t))));

  const nav = (back, next, nextLabel = 'Continue', nextDisabled = false) => h('div', { class: 'wizfoot' },
    back ? btn('Back', () => { step--; paint(); }, { kind: 'ghost' }) : h('span'),
    next ? btn(nextLabel, next, { kind: 'primary', disabled: nextDisabled }) : h('span'));

  const screens = [
    // 0 ─ environment
    () => h('div', { class: 'stack' },
      h('h2', null, 'Which Kalshi account?'),
      h('p', { class: 'muted' }, 'Start with practice money so you can watch the bot place and settle real orders without risking a cent. You can switch to real money any time.'),
      h('div', { class: 'grid g2' },
        optionCard('flask', 'Practice account', 'Kalshi Demo — fake money, the real order system. Recommended first.', st.env === 'demo', () => { st.env = 'demo'; paint(); }, 'Recommended'),
        optionCard('bolt', 'Real-money account', 'Your normal Kalshi account. Orders use real dollars once you arm live trading.', st.env === 'prod', () => { st.env = 'prod'; paint(); })),
      note('Practice and real accounts are separate logins with separate API keys. A key from one does not work on the other.'),
      nav(false, () => { step++; paint(); })),
    // 1 ─ create key
    () => { const L = LINKS[st.env]; return h('div', { class: 'stack' },
      h('h2', null, 'Create an API key on Kalshi'),
      h('p', { class: 'muted' }, 'This takes about a minute. The key lets the bot trade for you — it can never withdraw money.'),
      h('ol', { class: 'howto' },
        h('li', null, 'Open ', h('a', { href: L.site, target: '_blank', rel: 'noopener' }, L.label, icon('external', 13)), ' and sign in.'),
        h('li', null, 'Choose ', h('b', null, 'Create new API key'), '.'),
        h('li', null, 'Kalshi shows a ', h('b', null, 'Key ID'), ' and lets you download a ', h('b', null, 'private key (.pem file)'), '. ', h('b', null, 'Download it now'), ' — Kalshi shows it only once.'),
        h('li', null, 'Come back here and press Continue.')),
      h('p', { class: 'hint' }, 'Stuck? ', h('a', { href: LINKS.docs, target: '_blank', rel: 'noopener' }, 'Kalshi\'s own API-key guide'), ' has screenshots.'),
      nav(true, () => { step++; paint(); })); },
    // 2 ─ paste
    () => {
      const keyId = h('input', { value: st.keyId, placeholder: 'Key ID — looks like a1b2c3d4-…', autocomplete: 'off', spellcheck: 'false', onInput: (e) => { st.keyId = e.target.value.trim(); check(); } });
      const pem = h('textarea', { rows: 6, placeholder: '-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----', spellcheck: 'false', onInput: (e) => { st.pem = e.target.value; check(); } });
      pem.value = st.pem;
      const msg = h('div', { class: 'hint' });
      const go = btn('Save key & continue', async () => {
        try { await real.setSigner(st.keyId, st.pem); s.env = st.env; real.applySettings(); await saveCredentials(A, st.keyId, st.pem); step++; paint(); }
        catch (e) { msg.className = 'hint neg'; msg.textContent = e.message || String(e); }
      }, { kind: 'primary', disabled: true });
      function check() { const ok = st.keyId.length >= 8 && /BEGIN [A-Z ]*PRIVATE KEY/.test(st.pem); go.disabled = !ok; msg.className = 'hint'; msg.textContent = ok ? '' : 'Enter the Key ID and the full private key (the text starts with -----BEGIN).'; }
      const drop = h('label', { class: 'dropzone' }, icon('upload', 20), h('span', null, 'Drop your .pem file here, or ', h('u', null, 'choose it')), h('input', { type: 'file', accept: '.pem,.key,.txt', hidden: true, onChange: async (ev) => { const f = ev.target.files[0]; if (f) { st.pem = await f.text(); pem.value = st.pem; check(); } } }));
      drop.addEventListener('dragover', (e) => e.preventDefault());
      drop.addEventListener('drop', async (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) { st.pem = await f.text(); pem.value = st.pem; check(); } });
      check();
      return h('div', { class: 'stack' },
        h('h2', null, 'Paste your key'),
        h('label', { class: 'f' }, 'Key ID', keyId), drop,
        h('label', { class: 'f' }, 'Private key', pem), msg,
        note(A.account ? 'Your key is encrypted with your account password and stored only on this device. It is never sent anywhere except as a signature on requests to Kalshi.' : 'You are exploring without an account, so the key is kept in memory for this visit only. Create an account to keep it (encrypted) between visits.', A.account ? 'good' : 'warn'),
        h('div', { class: 'wizfoot' }, btn('Back', () => { step--; paint(); }, { kind: 'ghost' }), go)); },
    // 3 ─ test
    () => {
      const out = h('div', { class: 'stack' });
      const run = async () => {
        out.replaceChildren(h('div', { class: 'testing' }, h('span', { class: 'spin' }), 'Testing your connection…'));
        try {
          const rows = (await real.diagnostics()).filter((r) => /^Kalshi|clock/i.test(r.name));
          st.tested = rows;
          const bal = rows.find((r) => /balance/i.test(r.name) && r.ok);
          st.balance = bal ? bal.detail : null;
          paintResult();
        } catch (e) { out.replaceChildren(note('The test could not run: ' + (e.message || e), 'bad')); }
      };
      const paintOrder = h('div');
      const paintResult = () => {
        let rows = st.tested || [];
        const bad = rows.filter((r) => r.ok === false);
        const net = bad.filter((r) => /Network|CORS|fetch/i.test(r.detail));
        if (net.length >= 2) rows = [{ name: 'Reaching Kalshi', ok: false, detail: `Could not connect (${net.length} requests failed).` }, ...rows.filter((r) => !net.includes(r))]; // one clear line instead of five identical ones
        out.replaceChildren(
          h('div', { class: 'testlist' }, rows.map((r) => h('div', { class: 'tl ' + (r.ok === true ? 'ok' : r.ok === false ? 'bad' : 'na') }, h('span', null, icon(r.ok === true ? 'check' : r.ok === false ? 'x' : 'info', 16)), h('div', null, h('b', null, r.name.replace(/^Kalshi /, '')), h('small', null, r.detail))))),
          bad.length ? note(explainFail(net.length >= 2 ? net[0] : bad[0]), 'bad') : note(st.balance ? `Connected. Your ${st.env === 'demo' ? 'practice' : 'real'} ${st.balance.toLowerCase()}.` : 'Connected.', 'good'),
          st.env === 'demo' && !bad.length ? h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Optional: prove the order system works. The bot places a 1-contract bid at 1¢ (it cannot fill), checks that it appears, then cancels it.'),
            btn('Test an order (practice money)', async () => { paintOrder.replaceChildren(h('div', { class: 'testing' }, h('span', { class: 'spin' }), 'Sending a test order…')); const r = await real.verifyOrderPath(); st.orderTest = r; paintOrder.replaceChildren(h('div', { class: 'testlist' }, r.map((x) => h('div', { class: 'tl ' + (x.ok ? 'ok' : 'bad') }, h('span', null, icon(x.ok ? 'check' : 'x', 16)), h('div', null, h('b', null, x.step), h('small', null, x.detail)))))); }, { ico: 'bolt' }), paintOrder)
            : st.env === 'prod' ? note('For safety the order test only runs on Kalshi Demo. On a real-money account nothing is ordered until you arm live trading yourself.', '') : null,
          h('div', { class: 'wizfoot' }, btn('Back', () => { step--; paint(); }, { kind: 'ghost' }), h('div', { class: 'rowx' }, btn('Run again', run, { kind: 'ghost', ico: 'refresh' }), btn('Continue', () => { step++; paint(); }, { kind: 'primary', disabled: !!bad.length }))));
      };
      if (!st.tested) run(); else paintResult();
      return h('div', { class: 'stack' }, h('h2', null, 'Testing the connection'), out); },
    // 4 ─ style & mode
    () => h('div', { class: 'stack' },
      h('h2', null, 'Choose how the bot should trade'),
      h('div', { class: 'styles' }, Object.keys(PRESETS).map((k) => h('button', { type: 'button', class: 'stylecard' + (st.style === k ? ' on' : ''), onClick: () => { st.style = k; paint(); } }, h('b', null, STYLE_COPY[k]?.[0] || k), h('small', null, STYLE_COPY[k]?.[1] || PRESETS[k].blurb || '')))),
      h('h3', null, 'Start in…'),
      h('div', { class: 'grid g2' },
        optionCard('markets', 'Paper trading', 'Real prices, simulated fills. The bot builds the track record it needs before it may use real money.', st.mode === 'paper', () => { st.mode = 'paper'; paint(); }, 'Recommended'),
        optionCard('bolt', st.env === 'demo' ? 'Live on practice money' : 'Live with real money', 'Real orders. Models trade small until they prove themselves; you stay in control with limits and a kill switch.', st.mode === 'live', () => { st.mode = 'live'; paint(); })),
      st.mode === 'live' ? note(st.env === 'demo' ? 'Practice money — a safe way to watch real orders flow.' : 'Real money. Orders happen only after you press ARM on the Trades page. Each order is capped at your "Max dollars per order" setting, and the kill switch stops everything.', st.env === 'demo' ? 'good' : 'warn') : null,
      nav(true, () => { finish(); }, 'Finish setup')),
  ];
  const optionCard = (ic, title, text, on, fn, tag) => h('button', { type: 'button', class: 'optcard' + (on ? ' on' : ''), onClick: fn }, h('span', { class: 'ic' }, icon(ic, 22)), h('b', null, title, tag ? h('em', null, tag) : null), h('small', null, text), on ? h('span', { class: 'tick' }, icon('check', 16)) : null);
  function explainFail(r) {
    const d = String(r.detail || '');
    if (/401|403|signature|auth|INCORRECT/i.test(d)) return `Kalshi rejected the key (${d.slice(0, 120)}). Check that the Key ID matches the private key, and that this key was created on the ${st.env === 'demo' ? 'Demo' : 'real'} site you picked.`;
    if (/clock/i.test(r.name) || /clock/i.test(d)) return d;
    if (/CORS|Network|fetch/i.test(d)) return 'The browser could not reach Kalshi. If you are on a work or school network try another network; if it keeps happening, add a free CORS helper (see the Guide → Troubleshooting).';
    return d.slice(0, 200) || 'Something failed — run the test again.';
  }
  async function finish() {
    applyPreset(s, st.style);
    s.env = st.env; s.mode = st.mode; s.liveArmed = false; s.setupDone = true;
    if (st.mode === 'paper') s.autoTrade = true; // paper money is safe: start working (and building the track record that unlocks real money) immediately
    A.save(); real.applySettings(); A.top();
    close(); toast(st.mode === 'live' ? 'Connected. Press ARM on the Trades page when you are ready.' : 'Connected. The bot is now paper-trading real prices.', 'good');
    await A.setMode(st.mode === 'live' ? 'live' : 'paper');
    if (st.mode === 'paper') A.start?.();
    onDone?.(st); A.nav(st.mode === 'live' ? 'trades' : 'home');
  }
  function paint() { body.replaceChildren(stepper(), h('div', { class: 'wizbody' }, screens[step]())); }
  paint();
  close = modal('Connect Kalshi', body, null, { wide: true });
  return close;
}

/** Settings → Account: connection status + entry points */
export function connectCard(A) {
  const real = A.real, s = real.s;
  const wrap = h('div');
  const paint = () => {
    const on = !!real.signer;
    wrap.replaceChildren(h('div', { class: 'conncard' },
      h('div', { class: 'cc-head' }, h('span', { class: 'cc-ic ' + (on ? 'on' : '') }, icon(on ? 'link' : 'key', 22)),
        h('div', null, h('b', null, on ? 'Kalshi connected' : 'Kalshi not connected'), h('small', null, on ? `${s.env === 'demo' ? 'Practice account' : 'Real-money account'} · key ${s.keyId ? s.keyId.slice(0, 8) + '…' : ''}` : 'Paper trading and demo work without a key.')),
        h('span', { class: 'sp' }), on ? pill(s.env === 'demo' ? 'Practice' : 'Real money', s.env === 'demo' ? 'acc' : 'warn') : pill('Not connected')),
      h('div', { class: 'rowx' },
        btn(on ? 'Reconnect / change key' : 'Connect Kalshi', () => openWizard(A, { onDone: paint }), { kind: 'primary', ico: 'link' }),
        on ? btn('Test connection', () => openWizard(A, { startStep: 3, onDone: paint }), { ico: 'shield' }) : null,
        on ? btn('Disconnect', async () => { if (confirm('Remove your Kalshi key from this device?')) { await forgetCredentials(A); toast('Key removed'); paint(); } }, { kind: 'ghost' }) : null)));
  };
  paint();
  return wrap;
}

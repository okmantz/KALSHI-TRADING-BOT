// fixit.js — every error, in plain words, with the exact steps and a button to the place that fixes it.
//
//   diagnose(error, ctx) → { id, title, why, steps[], actions[] }   (pure: no DOM, unit-tested in tests/engine12.mjs)
//   actions: { label, go }   go = 'route:<page>[:<section>]' | 'action:<name>' | 'url:<https…>' | 'reconnect' | 'golive' | 'wizard' | 'reload'
//
// ctx tells it where the app runs: { native, desktop, desktopLocal, browser, https, host, env, os }. The same error has a different fix
// on a phone connected to the desktop app than on the website, so every rule looks at ctx.

const KALSHI_KEYS = { prod: 'https://kalshi.com/account/profile', demo: 'https://demo.kalshi.co/account/profile' };
const msgOf = (e) => String(e?.message || e?.reason?.message || e?.reason || e || '').trim();

export function osClockSteps(os = '') {
  if (/win/i.test(os)) return ['Windows: Start → Settings → Time & language → Date & time.', 'Turn on "Set time automatically", then press "Sync now".'];
  if (/mac|darwin/i.test(os)) return ['Mac: Apple menu → System Settings → General → Date & Time.', 'Turn on "Set time and date automatically".'];
  if (/android/i.test(os)) return ['Android: Settings → System → Date & time → turn on "Automatic date & time".'];
  if (/iphone|ios/i.test(os)) return ['iPhone: Settings → General → Date & Time → turn on "Set Automatically".'];
  return ['Open your device\'s Date & Time settings and turn on automatic time.', 'On Linux: run  timedatectl set-ntp true  in a terminal.'];
}

/** the rules, most specific first. Each: [test(msg, e, ctx) → bool, build(msg, e, ctx) → fix] */
const RULES = [
  // ---- the desktop app / phone link
  [(m, e) => e?.code === 'lease' || /already running on .*only one device/i.test(m), (m, e) => ({
    id: 'lease', title: 'Live trading is on another device',
    why: `Only one device may trade live at a time, so the same bet is never placed twice.${e?.lease?.label ? ` Right now that is ${e.lease.label}.` : ''}`,
    steps: ['If you want to trade from HERE: press "Take over" below. The other device stops sending live orders within a few seconds (it shows a notice).', 'If not: leave it. The other device keeps trading. You can still watch everything here in Paper mode.'],
    actions: [{ label: 'Take over live trading', go: 'action:takeover' }, { label: 'Stay in Paper here', go: 'action:paper' }],
  })],
  [(m, e, c) => c.desktop && (/desktop program|Kalshi Quant desktop/i.test(m) || (/network failure|failed to fetch|load failed|networkerror/i.test(m) && !c.desktopLocal)), (m, e, c) => ({
    id: 'desktop-unreachable', title: c.desktopLocal ? 'The Kalshi Quant program stopped' : 'Your phone cannot reach the computer',
    why: c.desktopLocal ? 'This window talks to Kalshi through the Kalshi Quant program on this computer, and it is not answering.' : 'This phone uses the Kalshi Quant app running on your computer. The phone cannot reach it right now.',
    steps: c.desktopLocal
      ? ['Start Kalshi Quant again (Desktop or Start-menu shortcut). On Windows, its black window must stay open.', 'Then press "Try again".']
      : ['Check the computer is on, awake and the Kalshi Quant program is running.', 'Same Wi-Fi: the phone must be on the same Wi-Fi as the computer (not mobile data, not a guest network).', 'Away from home: open the Tailscale app on the phone and switch it on (same account as the computer).', 'Then press "Try again". Still stuck? On the computer open the app → Settings → Desktop app → "Connect your phone" for a fresh QR code.'],
    actions: [{ label: 'Try again', go: 'reconnect' }, { label: 'Reload the app', go: 'reload' }],
  })],
  // ---- Chromebook: ChromeOS opened the app as penguin.linux.test (not "secure") instead of localhost
  [(m, e, c) => (e?.code === 'nocrypto' || /secure storage needs https|crypto\.subtle|subtle is undefined|isSecureContext/i.test(m)) && /\.linux\.test$/.test(c.host || ''), (m, e, c) => ({
    id: 'chromebook-localhost', title: 'Open the app at its localhost address',
    why: 'On a Chromebook, Chrome only allows the encryption that protects your account on the "localhost" address of the Linux app — not on penguin.linux.test.',
    steps: [`Press "Open on localhost" below (it opens http://localhost:${c.port || 8080}/).`, `If that page cannot be reached: ChromeOS Settings → About ChromeOS → Developers → Linux development environment → Port forwarding → Add → port ${c.port || 8080} → turn it on. Then press the button again.`, 'Bookmark the localhost page — that is your app from now on.'],
    actions: [{ label: 'Open on localhost', go: `url:http://localhost:${c.port || 8080}/` }],
  })],
  // ---- secure context (phone on plain http)
  [(m, e) => e?.code === 'nocrypto' || /secure storage needs https|crypto\.subtle|subtle is undefined|isSecureContext/i.test(m), (m, e, c) => ({
    id: 'nocrypto', title: 'This address is not secure enough for your account',
    why: 'Browsers only allow the encryption that protects your account and Kalshi key on https:// pages (or on the computer itself).',
    steps: c.desktop || /^\d+\.\d+\.\d+\.\d+$/.test(c.host || '')
      ? ['Open the address that starts with https:// instead. On the computer: app → Settings → Desktop app → "Connect your phone" and scan the QR code.', 'When the phone warns "connection is not private": Android → Advanced → Proceed; iPhone → Show Details → visit this website. It is your own computer.']
      : ['Open the website through its normal https:// address (for example https://okmantz.github.io/KALSHI-TRADING-BOT/).', 'Or use the desktop app or the Android app.'],
    actions: c.desktop ? [{ label: 'Show phone QR codes', go: 'action:phone' }] : [],
  })],
  // ---- clock
  [(m) => /clock .*off|clock is .*s off|timestamp|request expired|time.*skew/i.test(m), (m, e, c) => ({
    id: 'clock', title: 'This device\'s clock is wrong',
    why: 'Kalshi refuses requests whose time is more than about 30 seconds off.',
    steps: [...osClockSteps(c.os), 'Then press "Test connection".'],
    actions: [{ label: 'Test connection', go: 'reconnect' }],
  })],
  // ---- key / signature
  [(m, e) => e?.status === 401 || e?.status === 403 || /\b(401|403)\b|INCORRECT_API_KEY_SIGNATURE|signature|unauthor|rejected your key|not signed in/i.test(m), (m, e, c) => ({
    id: 'badkey', title: /not signed in|add an api key/i.test(m) ? 'No Kalshi key connected yet' : 'Kalshi did not accept your API key',
    why: /not signed in|add an api key/i.test(m) ? 'Live trading and your real balance need a Kalshi API key.' : 'The Key ID and private key must belong to the same key, and to the account type you picked (practice and real money have different keys).',
    steps: [
      `Open Kalshi → Account → API keys (${c.env === 'demo' ? 'practice site: demo.kalshi.co' : 'kalshi.com'}).`,
      'Create a new key. Kalshi downloads a .key / .txt file — that file is the private key. Copy the Key ID shown next to it.',
      'Here: press "Connect Kalshi" and paste the Key ID and the WHOLE private key (from -----BEGIN to -----END-----).',
      'Make sure "Practice" vs "Real money" matches the site you made the key on.',
    ],
    actions: [{ label: 'Connect Kalshi', go: 'wizard' }, { label: 'Open Kalshi API keys', go: 'url:' + (c.env === 'demo' ? KALSHI_KEYS.demo : KALSHI_KEYS.prod) }],
  })],
  [(m) => /private key|PEM|BEGIN|pkcs|could not read the key|import.*key|DataError/i.test(m), () => ({
    id: 'pem', title: 'The private key could not be read',
    why: 'It must be the full text of the key file Kalshi gave you, including the BEGIN and END lines.',
    steps: ['Open the key file from Kalshi with Notepad (Windows) or TextEdit (Mac) — or on your phone, open it in Files.', 'Select ALL the text and copy it, including "-----BEGIN … PRIVATE KEY-----" and "-----END … PRIVATE KEY-----".', 'Paste it into the private-key box in Connect Kalshi. Lost the file? Create a new key on Kalshi; old files cannot be downloaded again.'],
    actions: [{ label: 'Connect Kalshi', go: 'wizard' }],
  })],
  // ---- browser blocks signed requests
  [(m, e, c) => c.browser && !c.desktop && /web browsers are not allowed|blocks signed|blocked|cors/i.test(m), () => ({
    id: 'blocked', title: 'This web browser cannot send orders to Kalshi',
    why: 'Kalshi lets web pages read prices but not send signed requests (balance, orders). Your key is fine.',
    steps: ['On a computer: download the Kalshi Quant web app (Windows, Mac, Linux), unzip it and double-click Kalshi Quant. It opens in your browser, connects with just your key and also puts the app on your phone.', 'On Android: install the Android app.', 'Paper and Demo trading keep working right here.'],
    actions: [{ label: 'Download the web app', go: 'url:desktop' }, { label: 'Get the Android app', go: 'url:android' }, { label: 'Use Paper here', go: 'action:paper' }],
  })],
  // ---- money / exchange
  [(m) => /insufficient[_ ]balance|not enough (money|cash|balance)/i.test(m), (m, e, c) => ({
    id: 'balance', title: 'Not enough money in your Kalshi account',
    why: 'The order costs more than the cash available.',
    steps: ['Deposit on Kalshi (Account → Deposit), or lower "Max per order" in Settings → Risk.', 'Then press "Test connection" so the app reads the new balance.'],
    actions: [{ label: 'Open Kalshi', go: 'url:' + (c.env === 'demo' ? 'https://demo.kalshi.co' : 'https://kalshi.com') }, { label: 'Risk settings', go: 'route:settings:risk' }],
  })],
  [(m) => /exchange (is )?(paused|closed)|trading.*(paused|halted)|exchange_inactive/i.test(m), () => ({
    id: 'paused', title: 'Kalshi has paused trading',
    why: 'Kalshi pauses for maintenance (usually early Thursday mornings, US Eastern). Nothing is wrong with your setup.',
    steps: ['Wait — the bot carries on by itself when Kalshi reopens.', 'Kalshi posts maintenance times on its status page.'],
    actions: [{ label: 'Kalshi status', go: 'url:https://status.kalshi.com' }],
  })],
  [(m, e) => e?.status === 429 || /\b429\b|rate limit|too many requests|slow down/i.test(m), () => ({
    id: 'ratelimit', title: 'Too many requests — Kalshi asked us to slow down',
    why: 'The app backs off on its own.',
    steps: ['Wait a minute. If it keeps happening, raise the scan interval in Settings → Market scanning, or run only one copy of the bot (phone, computer and GitHub bot all count).'],
    actions: [{ label: 'Scan settings', go: 'route:settings:markets' }],
  })],
  [(m) => /kill switch/i.test(m), () => ({
    id: 'kill', title: 'The kill switch stopped trading',
    why: 'The kill switch was pulled by hand, or the last-resort stop fired (the account fell 80% below its recent high), or hard stops are on. Open orders were cancelled. In the default capital-governor mode an ordinary drawdown or bad day only shrinks the bets.',
    steps: ['Open Trades → Live & risk controls and read the reason.', 'When you are happy, press Reset there. Limits live in Settings → Risk.'],
    actions: [{ label: 'Open live controls', go: 'route:trades:controls' }],
  })],
  [(m) => /daily.?loss|day halt|paused for today/i.test(m), () => ({
    id: 'dayhalt', title: 'Trading paused for the rest of today',
    why: 'Today\'s losses reached your daily-loss limit. It resets at midnight.',
    steps: ['Nothing to do — it restarts tomorrow by itself.', 'To change the limit: Settings → Risk → Daily loss stop.'],
    actions: [{ label: 'Risk settings', go: 'route:settings:risk' }],
  })],
  [(m) => /not armed/i.test(m), () => ({
    id: 'notarmed', title: 'Live trading is not armed',
    why: 'In Live mode no order is sent until you arm it.',
    steps: ['Press "Go live" and follow the checklist — one tick-box and one button.'],
    actions: [{ label: 'Go live', go: 'golive' }],
  })],
  [(m, e) => e?.status === 404 || /market.*not found|\b404\b/i.test(m), () => ({
    id: 'notfound', title: 'That market no longer exists',
    why: 'Markets close and settle; Kalshi then stops answering for them.',
    steps: ['Nothing to fix. The next scan drops it. Press Start if the bot is stopped.'],
    actions: [{ label: 'Open Markets', go: 'route:markets' }],
  })],
  // ---- accounts
  [(m, e) => e?.code === 'nouser' || /no account with this email|no accounts exist in this browser/i.test(m), (m, e, c) => ({
    id: 'nouser', title: 'That account is not on this device yet',
    why: 'Accounts are saved in the browser that made them.',
    steps: c.desktop
      ? ['Sign in on the computer once (the desktop app) — that copies your account to the program.', 'Then sign in here with the same email and password: it comes across by itself.']
      : ['Restore it: on the old device use Settings → Account → "Download account backup", then here press "Restore from a backup file".', 'Or use the desktop app: sign in once on the computer and your phone gets the account automatically.', 'Or create the account again and reconnect your Kalshi key.'],
    actions: [],
  })],
  [(m, e) => e?.code === 'bad' || /password is incorrect|current password is incorrect/i.test(m), () => ({
    id: 'password', title: 'Wrong password',
    why: 'Passwords are case-sensitive. A forgotten password cannot be recovered — not even by us.',
    steps: ['Check Caps Lock and try again (use the eye icon to see what you typed).', 'Forgot it? Create a new account (any email) and make a new Kalshi API key — your Kalshi money is safe on Kalshi either way.'],
    actions: [],
  })],
  [(m) => /quota|storage.*full|QuotaExceeded|private mode|indexeddb/i.test(m), () => ({
    id: 'storage', title: 'This browser will not save the app\'s data',
    why: 'Private / incognito windows and a full disk stop the app from saving trades and your account.',
    steps: ['Use a normal (not private) window.', 'Free some disk space, or export your trades (Settings → Data) and press Reset data.'],
    actions: [{ label: 'Data settings', go: 'route:settings:data' }],
  })],
  [(m) => /sync server|could not reach the sync/i.test(m), (m, e, c) => ({
    id: 'sync', title: 'Account sync did not work',
    why: c.desktop ? 'The desktop program keeps a copy of your account for your phone.' : 'The sync server address is wrong or not deployed.',
    steps: c.desktop ? ['Make sure Kalshi Quant is running on the computer, then sign out and sign in again.'] : ['Check the sync server address in Settings → Account, or use a backup file instead.'],
    actions: [{ label: 'Account settings', go: 'route:settings:account' }],
  })],
  // ---- generic network
  [(m) => /network failure|failed to fetch|networkerror|load failed|no answer after|timed out|ECONN|ENOTFOUND|EAI_AGAIN|offline/i.test(m), (m, e, c) => ({
    id: 'offline', title: 'No connection to Kalshi or a data feed',
    why: 'The request never got an answer.',
    steps: [c.native ? 'Check the phone has signal or Wi-Fi.' : 'Check this device is online (open any website).', 'Turn off any VPN or ad-blocker for this app, then press "Test connection".', 'Still failing? Settings → Diagnostics shows exactly which source is down.'],
    actions: [{ label: 'Test connection', go: 'reconnect' }, { label: 'Run diagnostics', go: 'route:settings:diagnostics' }],
  })],
  [(m) => /^Kalshi .* → 5\d\d|\b50[0-4]\b|server error/i.test(m), () => ({
    id: 'kalshi5xx', title: 'Kalshi had a server problem',
    why: 'Kalshi answered with an error on its side. The bot never re-sends an order blindly after this; it checks your orders first.',
    steps: ['Wait a minute and press "Test connection".', 'Check Trades → Open orders to see whether the order went through.'],
    actions: [{ label: 'Test connection', go: 'reconnect' }, { label: 'Kalshi status', go: 'url:https://status.kalshi.com' }],
  })],
];

export function diagnose(err, ctx = {}) {
  const m = msgOf(err);
  for (const [test, build] of RULES) {
    try { if (test(m, err, ctx)) return { ...build(m, err, ctx), message: m }; } catch { /* a rule must never break error handling */ }
  }
  return {
    id: 'generic', title: 'Something went wrong', message: m,
    why: 'The app hit a problem it does not have a specific fix for yet.',
    steps: ['Press "Reload the app" — your account, key, trades and settings are kept.', 'If it happens again: Settings → Diagnostics → Run test, and look for a red line.', 'Still stuck? Press "Copy details" and paste them into a GitHub issue so it can be fixed.'],
    actions: [{ label: 'Reload the app', go: 'reload' }, { label: 'Run diagnostics', go: 'route:settings:diagnostics' }],
  };
}

/** errors the browser raises that are noise, not problems (never shown) */
export function isNoise(err) {
  const m = msgOf(err);
  return !m || /ResizeObserver loop|Script error\.?$|AbortError|The user aborted|cancelled|NotAllowedError: play|extension:\/\//i.test(m);
}

/** where the app runs, for diagnose() */
export function fixContext(A = {}, env = globalThis) {
  const nav = env.navigator || {}, loc = env.location || {};
  const ua = nav.userAgent || '';
  const desk = env.KQE_DESKTOP || null;
  const native = !!env.Capacitor?.isNativePlatform?.();
  return {
    native, desktop: !!desk, desktopLocal: !!desk?.local, browser: !!env.document && !native,
    https: loc.protocol === 'https:', host: loc.hostname || '', port: desk?.port || Number(loc.port) || 0, chromebook: !!desk?.chromebook, env: A.real?.s?.env || A.s?.env || 'prod',
    os: desk?.local ? desk.os : /Android/i.test(ua) ? 'android' : /iPhone|iPad/i.test(ua) ? 'ios' : /Windows/i.test(ua) ? 'win' : /Mac/i.test(ua) ? 'mac' : 'linux',
  };
}

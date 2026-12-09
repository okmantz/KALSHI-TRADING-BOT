// desktop/lib/os.mjs — the operating-system glue: where to keep data, opening the dashboard in the browser, installing, shortcuts.
import { homedir, platform } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { existsSync, mkdirSync, writeFileSync, cpSync, rmSync, symlinkSync, chmodSync, readFileSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';

export const OS = platform(); // 'win32' | 'darwin' | 'linux'

/** per-user folder for the certificate, the account-sync store and app settings (never inside the install folder) */
export function dataDir(env = process.env) {
  if (env.KQE_DESKTOP_DATA) return env.KQE_DESKTOP_DATA;
  if (OS === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'KalshiQuant');
  if (OS === 'darwin') return join(homedir(), 'Library', 'Application Support', 'KalshiQuant');
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'kalshi-quant');
}

/** where "Install" copies the app to (a stable place, so shortcuts and the saved account keep working after you delete the download) */
export function installDir(env = process.env) {
  if (OS === 'win32') return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'KalshiQuant');
  if (OS === 'darwin') return join(homedir(), 'Applications');
  return join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'kalshi-quant');
}

export function readJson(p, dflt) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return dflt; } }
export function writeJson(p, v) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2)); }

const browsers = () => {
  const pf = process.env.ProgramFiles || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', lad = process.env.LOCALAPPDATA || '';
  if (OS === 'win32') return [`${pf}\\Google\\Chrome\\Application\\chrome.exe`, `${pf86}\\Google\\Chrome\\Application\\chrome.exe`, `${lad}\\Google\\Chrome\\Application\\chrome.exe`, `${pf86}\\Microsoft\\Edge\\Application\\msedge.exe`, `${pf}\\Microsoft\\Edge\\Application\\msedge.exe`];
  if (OS === 'darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/microsoft-edge'];
};

/** ChromeOS "Linux development environment" (Crostini): the browser is ChromeOS's own Chrome, OUTSIDE this Linux container */
export function isChromebookLinux(fsExists = existsSync) {
  if (OS !== 'linux') return false;
  try { return fsExists('/opt/google/cros-containers') || fsExists('/dev/.cros_milestone') || fsExists('/usr/bin/garcon-url-handler'); } catch { return false; }
}

/**
 * The address to open on THIS computer. Always "localhost": browsers only allow the encryption the app needs (WebCrypto) on https pages
 * or on localhost. On a Chromebook the app therefore listens on a port that ChromeOS forwards to Chrome's localhost by itself
 * (8080, 8000, 8888… — see CHROMEBOOK_PORTS in server.mjs); http://penguin.linux.test:<port> also reaches it but is not "secure".
 */
export function localUrl(port) { return `http://localhost:${port}/`; }

/**
 * Start a program without ever crashing this one. Node reports "program not found" as an 'error' EVENT a moment later (not as an
 * exception), and an unhandled 'error' event kills the whole app — on a computer with no browser command that was exactly the bug
 * "I double-click it and nothing happens". Resolves { ok, error } after the program started (or failed to).
 */
export function trySpawn(cmd, args, { spawnImpl = spawn, waitMs = 1200, ...o } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    try {
      const cp = spawnImpl(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, ...o });
      cp.on?.('error', (e) => finish({ ok: false, error: String(e?.code || e?.message || e) }));
      // a launcher (xdg-open, gio, garcon) exits quickly; exit code ≠ 0 means it could not open the page
      cp.on?.('exit', (code) => finish(code === 0 || code === null ? { ok: true } : { ok: false, error: `exit ${code}` }));
      cp.unref?.();
      setTimeout(() => finish({ ok: true }), waitMs); // still running (a browser window) = it worked
    } catch (e) { finish({ ok: false, error: String(e?.message || e) }); }
  });
}

/** true when the owner asked for the old borderless app window (KQE_APP_WINDOW=1 or `--app-window`) instead of a normal browser tab */
export const wantsAppWindow = (env = process.env) => /^(1|true|yes|on)$/i.test(String(env.KQE_APP_WINDOW || ''));

/**
 * every way to open a web address on this computer, best first.
 * v6.7: the dashboard opens like a website — a normal tab with an address bar, the same way the T58 web app opens. Chrome / Edge are still
 * tried first when installed (by full path), so the browser that holds your saved account does not change; KQE_APP_WINDOW=1 brings back
 * the borderless "--app" window. KQE_APP_BROWSER=none skips the installed Chrome / Edge (they are found by their full path, so hiding PATH
 * does not hide them).
 */
export function openers(url, { chromebook = isChromebookLinux(), fsExists = existsSync, env = process.env } = {}) {
  const list = [];
  const b = chromebook || env.KQE_APP_BROWSER === 'none' ? null : browsers().find((p) => { try { return fsExists(p); } catch { return false; } });
  if (b) list.push([b, wantsAppWindow(env) ? [`--app=${url}`, '--new-window'] : [url]]); // a normal tab (or, opted in, its own window)
  if (OS === 'win32') { list.push(['cmd', ['/c', 'start', '""', url]]); list.push(['explorer.exe', [url]]); return list; }
  if (OS === 'darwin') { list.push(['open', [url]]); return list; }
  if (chromebook) for (const g of ['/usr/bin/garcon-url-handler', '/opt/google/cros-containers/bin/garcon']) if (fsExists(g)) list.push(g.endsWith('garcon') ? [g, ['--client', '--url', url]] : [g, [url]]);
  if (env.BROWSER) for (const c of String(env.BROWSER).split(':').filter(Boolean)) list.push([c, [url]]);
  for (const c of ['xdg-open', 'gio', 'sensible-browser', 'x-www-browser', 'gnome-www-browser', 'firefox', 'chromium', 'google-chrome']) list.push(c === 'gio' ? [c, ['open', url]] : [c, [url]]);
  return list;
}

/**
 * Open the dashboard in the browser like a website (a normal tab in Chrome / Edge when installed; KQE_APP_WINDOW=1 = its own window with
 * no address bar). Falls back to the default browser, then to every other way this computer has to open a page. Never throws, never crashes the app.
 * The same browser is picked every time on purpose: your account is saved in the browser, so switching browsers would hide it.
 */
export async function openAppWindow(url, { spawnImpl = spawn, chromebook, fsExists, env } = {}) {
  const tried = [];
  for (const [cmd, args] of openers(url, { chromebook: chromebook ?? isChromebookLinux(fsExists), fsExists, env })) {
    const r = await trySpawn(cmd, args, { spawnImpl });
    if (r.ok) return { how: /chrome|edge|chromium/i.test(cmd) && args[0]?.startsWith('--app=') ? 'app-window' : /chrome|edge|chromium/i.test(cmd) && args.length === 1 && args[0] === url ? 'browser-tab' : 'default-browser', browser: basename(cmd), tried };
    tried.push(`${basename(cmd)}: ${r.error}`);
  }
  return { how: 'none', error: tried.join('; ') || 'no way to open a browser', tried };
}

/** the folder holding the running app's files: the .exe and www/ (Windows/Linux) or Kalshi Quant.app (macOS) */
export function packageRoot(execPath = process.execPath) {
  if (OS === 'darwin') { const m = execPath.match(/^(.*?\.app)\/Contents\/MacOS\//); if (m) return m[1]; }
  return dirname(execPath);
}

/** copy the app to installDir() and add shortcuts. Returns { installed, exe, shortcuts, note } (never throws). */
export function installApp({ execPath = process.execPath, wwwDir } = {}) {
  const out = { installed: false, exe: execPath, shortcuts: [], note: '' };
  try {
    const dest = installDir();
    mkdirSync(dest, { recursive: true });
    if (OS === 'darwin') {
      const app = packageRoot(execPath);
      if (!app.endsWith('.app')) { out.note = 'Not running from Kalshi Quant.app'; return out; }
      const target = join(dest, basename(app));
      if (app !== target) { rmSync(target, { recursive: true, force: true }); cpSync(app, target, { recursive: true, verbatimSymlinks: true }); }
      out.exe = join(target, 'Contents', 'MacOS', basename(execPath));
      out.installed = true;
      try { const link = join(homedir(), 'Desktop', basename(app)); if (!existsSync(link)) { symlinkSync(target, link); out.shortcuts.push(link); } } catch { /* no Desktop folder */ }
      return out;
    }
    const exeName = basename(execPath);
    const target = join(dest, exeName);
    if (dirname(execPath) !== dest) {
      cpSync(execPath, target);
      if (wwwDir && existsSync(wwwDir)) { rmSync(join(dest, 'www'), { recursive: true, force: true }); cpSync(wwwDir, join(dest, 'www'), { recursive: true }); }
      if (OS !== 'win32') chmodSync(target, 0o755);
    }
    out.exe = target; out.installed = true;
    out.shortcuts = makeShortcuts(target, join(dest, 'www', 'icons', 'icon-512.png'));
  } catch (e) { out.note = String(e.message || e); }
  return out;
}

export function makeShortcuts(exe, iconPng) {
  const made = [];
  if (OS === 'win32') {
    const ps = (lnk) => `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}');$s.TargetPath='${exe.replace(/'/g, "''")}';$s.WorkingDirectory='${dirname(exe).replace(/'/g, "''")}';$s.Description='Kalshi Quant';$s.IconLocation='${exe.replace(/'/g, "''")},0';$s.Save()`;
    const appdata = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    for (const lnk of [join(homedir(), 'Desktop', 'Kalshi Quant.lnk'), join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Kalshi Quant.lnk')]) {
      try { execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps(lnk)], { windowsHide: true }, () => {}); made.push(lnk); } catch { /* PowerShell missing */ }
    }
    return made;
  }
  if (OS === 'linux') {
    const entry = `[Desktop Entry]\nType=Application\nName=Kalshi Quant\nComment=Kalshi prediction-market engine\nExec="${exe}"\nPath=${dirname(exe)}\nIcon=${iconPng}\nTerminal=false\nStartupNotify=false\nCategories=Finance;Office;\n`;
    for (const p of [join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'applications', 'kalshi-quant.desktop'), join(homedir(), 'Desktop', 'kalshi-quant.desktop')]) {
      try {
        if (p.includes('Desktop') && !existsSync(dirname(p))) continue;
        mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, entry); chmodSync(p, 0o755); made.push(p);
        // GNOME: mark the Desktop icon as trusted so it opens on double-click (no "Allow Launching" step). Harmless elsewhere.
        if (p.includes('Desktop')) { try { execFile('gio', ['set', p, 'metadata::trusted', 'true'], () => {}).on('error', () => {}); } catch { /* no gio */ } }
      } catch { /* read-only home */ }
    }
  }
  return made;
}

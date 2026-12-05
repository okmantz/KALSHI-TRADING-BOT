// desktop/lib/os.mjs — the operating-system glue: where to keep data, opening the app window, installing, shortcuts.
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

/**
 * Open the dashboard in its own app window (Chrome / Edge "--app" mode, no address bar). Falls back to the default browser.
 * The same browser is picked every time on purpose: your account is saved in the browser, so switching browsers would hide it.
 */
export function openAppWindow(url, { spawnImpl = spawn } = {}) {
  const b = browsers().find((p) => { try { return existsSync(p); } catch { return false; } });
  try {
    if (b) { spawnImpl(b, [`--app=${url}`, '--new-window'], { detached: true, stdio: 'ignore' }).unref(); return { how: 'app-window', browser: basename(b) }; }
    if (OS === 'win32') spawnImpl('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else if (OS === 'darwin') spawnImpl('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawnImpl('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    return { how: 'default-browser' };
  } catch (e) { return { how: 'none', error: String(e.message || e) }; }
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
    const entry = `[Desktop Entry]\nType=Application\nName=Kalshi Quant\nComment=Kalshi prediction-market engine\nExec="${exe}"\nIcon=${iconPng}\nTerminal=false\nCategories=Finance;Office;\n`;
    for (const p of [join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'applications', 'kalshi-quant.desktop'), join(homedir(), 'Desktop', 'kalshi-quant.desktop')]) {
      try { if (p.includes('Desktop') && !existsSync(dirname(p))) continue; mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, entry); chmodSync(p, 0o755); made.push(p); } catch { /* read-only home */ }
    }
  }
  return made;
}

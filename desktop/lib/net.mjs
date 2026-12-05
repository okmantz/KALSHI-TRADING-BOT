// desktop/lib/net.mjs — this computer's addresses (Wi-Fi / Ethernet and Tailscale) and the Tailscale command-line tool.
import { networkInterfaces, hostname, platform } from 'node:os';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/** 100.115.92.0/23 is ChromeOS's own network between Chrome and the Linux container (Tailscale never uses it) */
export const isChromeOsBridgeIp = (ip) => { const p = String(ip).replace(/^::ffff:/, '').split('.').map(Number); return p.length === 4 && p[0] === 100 && p[1] === 115 && (p[2] === 92 || p[2] === 93); };
/** 100.64.0.0/10 is Tailscale's (CGNAT) range */
export const isTailscaleIp = (ip) => { const p = String(ip).split('.').map(Number); return p.length === 4 && p[0] === 100 && p[1] >= 64 && p[1] <= 127 && !isChromeOsBridgeIp(ip); };
/** private home / office network ranges */
export const isLanIp = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String(ip));
/** virtual adapters that a phone can never reach (Docker, WSL, VirtualBox, VMware, Hyper-V…) */
const VIRTUAL = /docker|veth|br-|vbox|virtualbox|vmnet|vmware|hyper-v|vethernet|wsl|utun|llw|awdl|zt|tun|tap/i;

/** { lan: [{ip, iface}], tailscale: [{ip, iface}] } — IPv4 only; best Wi-Fi/Ethernet candidate first */
export function addresses(ifaces = networkInterfaces()) {
  const lan = [], ts = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const a of list || []) {
      if (a.internal || (a.family !== 'IPv4' && a.family !== 4) || isChromeOsBridgeIp(a.address)) continue;
      if (isTailscaleIp(a.address) || /tailscale/i.test(name)) ts.push({ ip: a.address, iface: name });
      else if (isLanIp(a.address)) lan.push({ ip: a.address, iface: name, virtual: VIRTUAL.test(name) });
    }
  }
  const score = (x) => (x.virtual ? 10 : 0) + (/^(wi-?fi|wlan|wlp|en0|en1|ethernet|eth|enp|eno)/i.test(x.iface) ? 0 : 2) + (x.ip.startsWith('192.168.') ? 0 : 1);
  lan.sort((a, b) => score(a) - score(b));
  return { lan: lan.map(({ ip, iface }) => ({ ip, iface })), tailscale: ts };
}

/** where the Tailscale CLI usually lives */
export function tailscaleBinary() {
  const cands = platform() === 'win32'
    ? [`${process.env.ProgramFiles || 'C:\\Program Files'}\\Tailscale\\tailscale.exe`, 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe']
    : platform() === 'darwin'
      ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale']
      : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/usr/sbin/tailscale'];
  return cands.find((p) => { try { return existsSync(p); } catch { return false; } }) || 'tailscale';
}

const run = (bin, args, timeout = 6000) => new Promise((resolve) => {
  try {
    execFile(bin, args, { timeout, windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err }));
  } catch (err) { resolve({ ok: false, stdout: '', stderr: '', err }); }
});

/**
 * Ask Tailscale about this computer. Never throws.
 * → { installed, running, ip, dnsName, serveUrl, error }
 */
export async function tailscaleStatus(httpPort, runner = run) {
  const bin = tailscaleBinary();
  const st = await runner(bin, ['status', '--json']);
  if (!st.ok && /ENOENT|not found|not recognized/i.test(String(st.err?.code || st.err?.message || st.stderr))) return { installed: false, running: false };
  let j = null; try { j = JSON.parse(st.stdout); } catch { /* not JSON */ }
  if (!j) return { installed: true, running: false, error: (st.stderr || String(st.err?.message || '')).trim().slice(0, 200) };
  const self = j.Self || {};
  const ip = (self.TailscaleIPs || j.TailscaleIPs || []).find((x) => isTailscaleIp(x)) || '';
  const dnsName = String(self.DNSName || '').replace(/\.$/, '');
  const running = j.BackendState === 'Running';
  let serveUrl = '';
  if (running && dnsName) {
    const sv = await runner(bin, ['serve', 'status', '--json']);
    try {
      const s = JSON.parse(sv.stdout || '{}');
      const web = s.Web || {};
      for (const [hostPort, cfg] of Object.entries(web)) {
        const target = JSON.stringify(cfg.Handlers || {});
        if (target.includes(`:${httpPort}`)) { serveUrl = 'https://' + hostPort.replace(/:443$/, ''); break; }
      }
    } catch { /* serve not configured */ }
  }
  return { installed: true, running, ip, dnsName, serveUrl, state: j.BackendState || '' };
}

/** `tailscale serve --bg <port>`: Tailscale gives this computer a real, trusted https:// address on your tailnet (no warning page) */
export async function tailscaleServe(httpPort, runner = run) {
  const bin = tailscaleBinary();
  const r = await runner(bin, ['serve', '--bg', String(httpPort)], 20000);
  const out = (r.stdout + '\n' + r.stderr).trim();
  if (r.ok) return { ok: true, text: out };
  let fix = 'Open the Tailscale app on this computer, make sure you are signed in, then try again.';
  if (/HTTPS|cert|https.*not enabled|enable https/i.test(out)) fix = 'Turn on HTTPS for your tailnet: open https://login.tailscale.com/admin/dns, scroll to "HTTPS Certificates", click Enable, then try again.';
  else if (/access denied|permission|operator|sudo|root/i.test(out)) fix = platform() === 'linux' ? 'Run this once in a terminal, then try again:  sudo tailscale set --operator=$USER' : 'Tailscale refused the request. Run the Kalshi Quant app as the same user that is signed in to Tailscale, then try again.';
  else if (/ENOENT|not found|not recognized/i.test(String(r.err?.code || out))) fix = 'Tailscale is not installed on this computer. Get it free at https://tailscale.com/download, sign in, then try again.';
  return { ok: false, text: out.slice(0, 400), fix };
}

export const computerName = () => { try { return hostname().replace(/\.local$/, ''); } catch { return 'this computer'; } };

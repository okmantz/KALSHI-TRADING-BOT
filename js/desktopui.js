// desktopui.js — Settings → "Desktop app & phone": QR codes to put the app on your phone (same Wi-Fi or Tailscale), who is trading
// live, install / quit buttons. On the website it explains how to get the desktop app instead.
import { h, btn, icon, pill, toast, note } from './ui.js';
import { isDesktopHost, isDesktopLocal, desktopCfg, desktopInfo, desktopPost, desktopUrl, qrUrl } from './desktop.js';
import { desktopDownloadUrl } from './fixui.js';
import { isNativeApp } from './platform.js';

const qrTile = (url, title, sub) => h('figure', { class: 'qrtile' },
  h('img', { src: qrUrl(url, 200), width: 200, height: 200, alt: 'QR code for ' + url }),
  h('figcaption', null, h('b', null, title), h('small', null, sub), h('code', null, url),
    h('button', { type: 'button', class: 'linkbtn', onClick: async (e) => { try { await navigator.clipboard.writeText(url); e.currentTarget.textContent = 'Copied'; } catch { e.currentTarget.textContent = 'Select and copy it'; } } }, 'Copy address')));

/** the card body for Settings → Desktop app & phone */
export function desktopCard(A) {
  const box = h('div', { class: 'stack desktopcard' });
  if (!isDesktopHost()) {
    box.append(
      h('p', { class: 'hint' }, isNativeApp()
        ? 'You are in the Android app. The desktop app is the same thing for Windows, Mac and Linux. It also puts the app on any phone (iPhone too) over Wi-Fi or Tailscale.'
        : 'Install Kalshi Quant on your computer (Windows, Mac or Linux). It trades live with just your Kalshi key — no relay to deploy. It also shows a QR code that opens the app on your phone, at home (same Wi-Fi) or anywhere (Tailscale).'),
      h('ol', { class: 'fixsteps' },
        h('li', null, 'Open the download page and get the zip for your computer: ', h('b', null, 'Windows'), ', ', h('b', null, 'macOS'), ' (Apple chip or Intel), ', h('b', null, 'Linux'), ' or ', h('b', null, 'Chromebook'), '.'),
        h('li', null, 'Unzip it and double-click ', h('b', null, 'Kalshi Quant'), '. The first start installs it and adds a Desktop shortcut. On a Mac the first time: right-click the app → Open → Open.'),
        h('li', null, 'Create your account there (or sign in), connect your Kalshi key, then Settings → Desktop app & phone → scan the QR code with your phone.')),
      h('div', { class: 'rowx' }, h('a', { class: 'btn primary', href: desktopDownloadUrl(), target: '_blank', rel: 'noopener' }, icon('download', 18), 'Download the desktop app')));
    return box;
  }
  const cfg = desktopCfg();
  const local = isDesktopLocal();
  const status = h('div');
  const qrs = h('div', { class: 'qrgrid' });
  const lease = h('div');
  const paint = (inf) => {
    status.replaceChildren(note(local
      ? `Running as the desktop app on ${inf.computer} (v${inf.version}). Live orders go from here straight to Kalshi.`
      : `This phone is using the Kalshi Quant app on ${inf.computer}. Keep that computer on with the app running.`, 'good'));
    const tiles = [];
    if (inf.urls.wifi[0]) tiles.push(qrTile(inf.urls.wifi[0], 'Same Wi-Fi', 'Phone on the same Wi-Fi as this computer'));
    const ts = inf.tailscale || {};
    const tsUrl = ts.serveUrl || inf.urls.tailscale[0];
    if (tsUrl) tiles.push(qrTile(tsUrl, 'Tailscale (anywhere)', ts.serveUrl ? 'Trusted address — no warning page' : 'Tailscale switched on on both devices'));
    qrs.replaceChildren(...tiles);
    if (!tiles.length) qrs.append(note('No Wi-Fi or Tailscale address found. Connect this computer to Wi-Fi, or install Tailscale, then press Refresh.', 'warn'));
    lease.replaceChildren(inf.lease ? h('div', { class: 'rowx' }, pill('Live', 'pos'), h('small', null, `Live trading is armed on ${inf.lease.label}. Other devices can watch but not place live orders unless they take over.`)) : h('small', { class: 'muted' }, 'No device is trading live right now.'));
  };
  const load = async (fresh = false) => {
    try { paint(await desktopInfo({ fresh })); }
    catch { status.replaceChildren(h('div', { class: 'rowx' }, note('The desktop program is not answering. Is Kalshi Quant still running on the computer?', 'bad'), btn('How to fix', () => A.fix?.(new Error('Could not reach the Kalshi Quant desktop program')), { kind: 'sm' }))); }
  };
  load(true);
  box.append(status,
    local ? h('div', { class: 'stack' }, h('div', { class: 'eyebrow' }, 'Put the app on your phone'), h('p', { class: 'hint' }, 'Scan with the phone camera, continue past the one-time privacy warning (it is your own computer), then sign in with the same email and password. Your account and Kalshi key come over by themselves.'), qrs,
      h('div', { class: 'rowx wrap' }, h('a', { class: 'btn primary', href: desktopUrl('phone'), target: '_blank', rel: 'noopener' }, icon('arrow', 18), 'Step-by-step phone setup'), btn('Refresh', () => load(true), { ico: 'refresh' }))) : null,
    h('div', { class: 'stack' }, h('div', { class: 'eyebrow' }, 'Live trading'), lease),
    local ? h('div', { class: 'rowx wrap' },
      btn('Add Desktop shortcut', async () => { try { const r = await desktopPost('install'); toast(r.ok ? 'Installed — "Kalshi Quant" is on your Desktop' + (cfg.os === 'win32' ? ' and Start menu' : '') : r.note || 'Nothing to install', r.ok ? 'good' : ''); } catch (e) { A.fix?.(e); } }, { ico: 'download' }),
      btn('Quit the desktop app', async () => { if (!confirm('Stop Kalshi Quant on this computer? The bot stops and phones connected to it lose the connection.')) return; try { await desktopPost('quit'); } catch { /* it is gone */ } document.body.innerHTML = '<div class="boot">Kalshi Quant has stopped. Start it again from the Desktop / Start-menu shortcut.</div>'; }, { kind: 'ghost', ico: 'logout' })) : null);
  return box;
}

/** small Home card on the computer: "use it on your phone" */
export function phoneHomeCard(A) {
  if (!isDesktopLocal()) return null;
  let off = false; try { off = localStorage.getItem('kqe.phonecard') === 'off'; } catch { /* ignore */ }
  if (off) return null;
  const el = h('button', { type: 'button', class: 'golivecta', onClick: () => { A.focus = { section: 'desktop' }; A.nav('settings'); } },
    h('span', { class: 'ic' }, icon('swap', 20)), h('span', null, h('b', null, 'Use it on your phone'), h('small', null, 'Scan a QR code — same Wi-Fi at home, or Tailscale anywhere')), icon('arrow', 18));
  return el;
}

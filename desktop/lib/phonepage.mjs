// desktop/lib/phonepage.mjs — the "Connect your phone" page (http://localhost:<port>/phone). Server-rendered, no scripts needed
// to read it; a small script refreshes it when Tailscale is switched on and runs the "trusted address" button.
import { qrSvg } from './qr.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function phonePage(info, { local = true } = {}) {
  const wifi = info.urls.wifi[0] || '', ts = info.tailscale || {};
  const tsUrl = ts.serveUrl || info.urls.tailscale[0] || '';
  const qrBox = (url, label) => url
    ? `<figure class="qr">${qrSvg(url, { size: 230 })}<figcaption><b>${esc(label)}</b><code>${esc(url)}</code><button type="button" class="copy" data-copy="${esc(url)}">Copy address</button></figcaption></figure>`
    : '';
  const wifiBody = wifi ? `
    ${qrBox(wifi, 'Scan with your phone camera')}
    <ol class="steps">
      <li><b>Put your phone on the same Wi-Fi</b> as this computer (${esc(info.computer)}). Not mobile data, not a "guest" network.</li>
      <li><b>Scan the code</b> with the phone's camera and tap the link.</li>
      <li><b>You will see a privacy warning. That is expected.</b> The address is your own computer, which uses its own security certificate instead of one bought from a company. Continue past it:
        <ul><li><b>Android / Chrome:</b> tap <i>Advanced</i> → <i>Proceed to ${esc(wifi.replace(/^https:\/\/|\/$/g, ''))} (unsafe)</i>.</li>
            <li><b>iPhone / Safari:</b> tap <i>Show Details</i> → <i>visit this website</i> → <i>Visit Website</i>.</li></ul>
        You only do this once per phone. Optional check: the certificate fingerprint ends in <code>${esc(String(info.https.fingerprint || '').slice(-11))}</code>.</li>
      <li><b>Sign in with the same email and password</b> you use on this computer. Your account and Kalshi key come over from this computer, still encrypted. Nothing to paste.</li>
      <li><b>Add it to your home screen:</b> Chrome menu ⋮ → <i>Add to Home screen</i> · Safari share button → <i>Add to Home Screen</i>.</li>
    </ol>
    <details class="fix"><summary>The page does not open on my phone</summary><ol>
      <li><b>Check the Wi-Fi.</b> Phone and computer must be on the same network. Switch the phone's mobile data off and try again.</li>
      ${info.os === 'win32' ? `<li><b>Windows Firewall.</b> When Windows asked about "Kalshi Quant" the first time, it needed <i>Private networks</i> ticked. To fix it now: Start → type <i>Allow an app through Windows Firewall</i> → <i>Change settings</i> → find <i>Kalshi Quant</i> (or <i>node</i>) → tick <i>Private</i> → OK. Then make sure your Wi-Fi is set to <i>Private</i> (Settings → Network &amp; internet → Wi-Fi → your network → Network profile type → Private).</li>` : ''}
      ${info.os === 'darwin' ? '<li><b>macOS Firewall.</b> System Settings → Network → Firewall → Options → make sure <i>Kalshi Quant</i> is set to <i>Allow incoming connections</i>.</li>' : ''}
      ${info.os === 'linux' ? `<li><b>Linux firewall.</b> If you use ufw, run: <code>sudo ufw allow ${esc(info.https.port)}/tcp</code>. On a Chromebook, use the Tailscale tab instead (the Linux container is not reachable from Wi-Fi).</li>` : ''}
      <li><b>Hotel, school, office or "guest" Wi-Fi</b> often blocks devices from seeing each other. Use the <b>Tailscale</b> tab instead. It works on any network, including mobile data.</li>
      <li><b>Other addresses this computer has:</b> ${info.urls.wifi.map((u) => `<code>${esc(u)}</code>`).join(' · ') || 'none'}. If the first one fails, type the next one into the phone's browser.</li>
    </ol></details>`
    : `<div class="warn"><b>This computer is not on a Wi-Fi or wired home network right now.</b> Connect it to Wi-Fi (or plug in a network cable), then press <i>Refresh</i>. Or use the Tailscale tab, which also works away from home.</div>`;

  const tsBody = !ts.installed ? `
    <div class="warn"><b>Tailscale is not installed on this computer.</b> Tailscale is a free, private network between your own devices. Your phone can then reach this app from anywhere: work, mobile data, another city.</div>
    <ol class="steps">
      <li><b>On this computer:</b> download Tailscale from <a href="https://tailscale.com/download" target="_blank" rel="noopener">tailscale.com/download</a>, install it and sign in (Google, Microsoft or Apple account is fine).</li>
      <li><b>On your phone:</b> install <i>Tailscale</i> from the App Store or Google Play and sign in with the <b>same</b> account. Turn the switch on.</li>
      <li>Come back here and press <b>Refresh</b>. A QR code appears.</li>
    </ol>`
    : !ts.running ? `<div class="warn"><b>Tailscale is installed but not connected.</b> Open the Tailscale app on this computer and sign in / switch it on, then press <i>Refresh</i>.${ts.error ? `<br><small>Tailscale said: ${esc(ts.error)}</small>` : ''}</div>`
      : `
    ${qrBox(tsUrl, ts.serveUrl ? 'Trusted Tailscale address (no warning)' : 'Scan with your phone camera')}
    <ol class="steps">
      <li><b>On your phone, open the Tailscale app</b> and make sure it is switched on (same Tailscale account as this computer).</li>
      <li><b>Scan the code</b> and tap the link. It works on any network, including mobile data.</li>
      ${ts.serveUrl ? '' : '<li><b>A privacy warning appears.</b> That is expected, it is your own computer. Continue past it (Android: <i>Advanced → Proceed</i>; iPhone: <i>Show Details → visit this website</i>). Or remove the warning for good with the button below.</li>'}
      <li><b>Sign in with the same email and password</b>. Your account comes over from this computer automatically.</li>
      <li><b>Add it to your home screen</b> so it opens like an app.</li>
    </ol>
    ${ts.serveUrl ? '' : `<div class="trust">${local ? `<button type="button" id="tsserve" class="primary">Get a trusted Tailscale address (no warning page)</button><p class="hint" id="tsmsg">Uses Tailscale's free HTTPS certificates. If it fails, this page tells you the one setting to change.</p>` : '<p class="hint">To get a trusted address with no warning, open this page on the computer itself.</p>'}</div>`}`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect your phone · Kalshi Quant</title><meta name="color-scheme" content="dark light">
<style>
:root{--bg:#0b0c10;--card:#14161c;--line:#262a33;--tx:#eceef2;--mut:#9aa1ad;--acc:#dcc185;--warn:#f0b35a}
@media (prefers-color-scheme:light){:root{--bg:#f5f4f0;--card:#fff;--line:#e2dfd6;--tx:#17181c;--mut:#5c616b;--acc:#8a6a1f;--warn:#9a5b00}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:15px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:880px;margin:0 auto;padding:28px 18px 60px}h1{font-size:26px;margin:0 0 4px}p.lead{color:var(--mut);margin:0 0 20px}
.tabs{display:flex;gap:8px;margin:0 0 16px}.tabs button{flex:1;padding:12px;border-radius:12px;border:1px solid var(--line);background:var(--card);color:var(--tx);font:inherit;font-weight:600;cursor:pointer}
.tabs button.on{border-color:var(--acc);box-shadow:0 0 0 1px var(--acc) inset}.panel{display:none;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px}.panel.on{display:block}
.qr{display:flex;gap:20px;align-items:center;flex-wrap:wrap;margin:0 0 16px}.qr svg{border-radius:12px;background:#fff;padding:6px;flex:none}
.qr figcaption{display:flex;flex-direction:column;gap:6px;min-width:0}code{font:13px ui-monospace,Consolas,monospace;word-break:break-all;color:var(--acc)}
button{font:inherit}.copy,.primary,.ghost{padding:9px 14px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--tx);cursor:pointer;align-self:flex-start}
.primary{background:var(--acc);color:#111;border-color:var(--acc);font-weight:700}.steps li{margin:0 0 10px}.steps ul{margin:6px 0 0;padding-left:18px}
.warn{border:1px solid var(--warn);border-radius:12px;padding:12px 14px;margin:0 0 14px}.fix{margin-top:14px;border-top:1px solid var(--line);padding-top:12px}.fix summary{cursor:pointer;font-weight:600}
.hint{color:var(--mut);font-size:13px}.top{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:0 0 18px}.sp{flex:1}.ok{color:#5cc28a}.bad{color:#ef6b6b}
</style></head><body><main>
<div class="top"><div><h1>Connect your phone</h1><p class="lead">Use Kalshi Quant on your phone while this computer runs it. Live trading works from the phone too: orders go through this app, so the browser never blocks them.</p></div><span class="sp"></span><a class="ghost" href="./" style="text-decoration:none">← Back to the app</a><button class="ghost" onclick="location.reload()">Refresh</button></div>
<div class="tabs"><button type="button" data-t="wifi" class="on">Same Wi-Fi (at home)</button><button type="button" data-t="ts">Tailscale (anywhere)</button></div>
<section class="panel on" id="p-wifi">${wifiBody}</section>
<section class="panel" id="p-ts">${tsBody}</section>
<p class="hint" style="margin-top:18px">Keep this computer on and the Kalshi Quant app open while you use your phone. Only one device trades live at a time: if live trading is armed here, the phone shows it and asks before taking over.</p>
</main><script>
for(const b of document.querySelectorAll('.tabs button'))b.onclick=()=>{for(const x of document.querySelectorAll('.tabs button'))x.classList.toggle('on',x===b);for(const p of document.querySelectorAll('.panel'))p.classList.toggle('on',p.id==='p-'+b.dataset.t);try{sessionStorage.setItem('kqe.phonetab',b.dataset.t)}catch{}};
try{const t=sessionStorage.getItem('kqe.phonetab');if(t)document.querySelector('[data-t="'+t+'"]').click()}catch{}
for(const b of document.querySelectorAll('[data-copy]'))b.onclick=async()=>{try{await navigator.clipboard.writeText(b.dataset.copy);b.textContent='Copied'}catch{b.textContent='Select the address and copy it'}};
const ts=document.getElementById('tsserve');if(ts)ts.onclick=async()=>{const m=document.getElementById('tsmsg');ts.disabled=true;m.className='hint';m.textContent='Asking Tailscale… (up to 20 seconds)';try{const r=await fetch('desktop/api/tailscale-serve',{method:'POST',headers:{'x-kqe-desktop':'1'}});const j=await r.json();if(j.ok){m.className='hint ok';m.textContent='Done. Reloading…';setTimeout(()=>location.reload(),900)}else{m.className='hint bad';m.textContent='Not yet: '+(j.fix||j.text||'Tailscale refused.');ts.disabled=false}}catch(e){m.className='hint bad';m.textContent='The desktop app did not answer. Is it still running?';ts.disabled=false}};
</script></body></html>`;
}

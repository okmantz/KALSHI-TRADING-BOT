// desktop/lib/qr.mjs — QR codes as SVG (for the "Connect your phone" page) and as text (for the console window).
import qrcodeFactory from '../vendor/qrcode.cjs';

const make = (text) => {
  const qr = qrcodeFactory(0, 'M'); // 0 = smallest version that fits
  qr.addData(String(text));
  qr.make();
  return qr;
};

export function qrSvg(text, { size = 240, margin = 2, dark = '#111', light = '#fff' } = {}) {
  const qr = make(text), n = qr.getModuleCount(), total = n + margin * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + margin} ${r + margin}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${total}" height="${total}" fill="${light}"/><path d="${d}" fill="${dark}"/></svg>`;
}

/** two rows per text line with half-block characters, so the code is square in most terminals */
export function qrText(text, margin = 2) {
  const qr = make(text), n = qr.getModuleCount();
  const dark = (r, c) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
  const lines = [];
  for (let r = -margin; r < n + margin; r += 2) {
    let s = '';
    for (let c = -margin; c < n + margin; c++) {
      const top = dark(r, c), bot = dark(r + 1, c);
      // light-on-dark terminals: draw the LIGHT modules so phones read it either way round
      s += !top && !bot ? '█' : !top && bot ? '▀' : top && !bot ? '▄' : ' ';
    }
    lines.push(s);
  }
  return lines.join('\n');
}

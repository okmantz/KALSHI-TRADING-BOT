// desktop/lib/cert.mjs — a self-signed HTTPS certificate made with Node's own crypto (no openssl, no npm packages).
//
// Why: a phone opening http://192.168.x.x is NOT a "secure context", and browsers switch off the WebCrypto API there. The app needs
// WebCrypto to lock your account and to sign Kalshi requests. Over https:// (even with a self-signed certificate the phone was told
// to trust once) it works. The certificate covers this computer's name, localhost and every current Wi-Fi / Tailscale address.
import { generateKeyPairSync, sign, createPublicKey, createHash, randomBytes, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';

// ---- minimal DER encoder ---------------------------------------------------------------------------------------------
const len = (n) => {
  if (n < 0x80) return Buffer.from([n]);
  const b = []; while (n > 0) { b.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | b.length, ...b]);
};
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const int = (buf) => { let b = Buffer.from(buf); while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return tlv(0x02, b); };
const oid = (s) => {
  const p = s.split('.').map(Number), out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) { const st = [v & 0x7f]; let x = v >> 7; while (x > 0) { st.unshift((x & 0x7f) | 0x80); x >>= 7; } out.push(...st); }
  return tlv(0x06, Buffer.from(out));
};
const nul = () => Buffer.from([0x05, 0x00]);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const octet = (b) => tlv(0x04, b);
const bits = (b, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));
const ctx = (n, body, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, body);
const time = (d) => { // UTCTime before 2050, GeneralizedTime after
  const p = (x) => String(x).padStart(2, '0');
  const y = d.getUTCFullYear();
  const s = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return y < 2050 ? tlv(0x17, Buffer.from(p(y % 100) + s)) : tlv(0x18, Buffer.from(y + s));
};
const ipBytes = (ip) => {
  if (isIP(ip) === 4) return Buffer.from(ip.split('.').map(Number));
  const [head, tail = ''] = ip.split('::'); const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const parts = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return Buffer.from(parts.flatMap((x) => { const v = parseInt(x || '0', 16); return [v >> 8, v & 0xff]; }));
};

/** build a self-signed certificate. names: DNS names and/or IP addresses. Returns { cert, key } as PEM strings. */
export function makeSelfSigned(names, { days = 825, cn = 'Kalshi Quant (this computer)' } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const name = seq(set(seq(oid('2.5.4.3'), utf8(cn))), set(seq(oid('2.5.4.10'), utf8('Kalshi Quant desktop app'))));
  const alg = seq(oid('1.2.840.113549.1.1.11'), nul()); // sha256WithRSAEncryption
  const now = Date.now();
  const uniq = [...new Set(names.filter(Boolean).map(String))];
  const san = seq(...uniq.map((n) => (isIP(n) ? ctx(7, ipBytes(n), false) : ctx(2, Buffer.from(n, 'ascii'), false))));
  const ski = createHash('sha1').update(spki).digest();
  const exts = seq(
    seq(oid('2.5.29.19'), bool(true), octet(seq())), // basicConstraints: not a CA
    seq(oid('2.5.29.15'), bool(true), octet(bits(Buffer.from([0xa0]), 5))), // keyUsage: digitalSignature, keyEncipherment
    seq(oid('2.5.29.37'), octet(seq(oid('1.3.6.1.5.5.7.3.1')))), // extKeyUsage: serverAuth
    seq(oid('2.5.29.14'), octet(octet(ski))), // subjectKeyIdentifier
    seq(oid('2.5.29.17'), octet(san)), // subjectAltName
  );
  const serial = randomBytes(16); serial[0] &= 0x7f;
  const tbs = seq(ctx(0, int(Buffer.from([2]))), int(serial), alg, name, seq(time(new Date(now - 86_400_000)), time(new Date(now + days * 86_400_000))), name, spki, ctx(3, exts));
  const sig = sign('sha256', tbs, privateKey);
  const der = seq(tbs, alg, bits(sig));
  const pem = (label, b) => `-----BEGIN ${label}-----\n${b.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
  return { cert: pem('CERTIFICATE', der), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/** the certificate's names (SAN entries) and expiry, or null if it cannot be read */
export function certInfo(pem) {
  try {
    const x = new X509Certificate(pem);
    const names = String(x.subjectAltName || '').split(/,\s*/).map((s) => s.replace(/^(DNS|IP Address):/, '').trim()).filter(Boolean);
    return { names, validTo: Date.parse(x.validTo), fingerprint: x.fingerprint256 };
  } catch { return null; }
}

/**
 * Load the saved certificate from dir, or make a new one when it is missing, expiring within 30 days, or does not cover one of
 * the names this computer currently has (a new Wi-Fi address, Tailscale switched on…). Returns { cert, key, fresh, fingerprint }.
 */
export function ensureCert(dir, names) {
  mkdirSync(dir, { recursive: true });
  const cp = join(dir, 'https-cert.pem'), kp = join(dir, 'https-key.pem');
  if (existsSync(cp) && existsSync(kp)) {
    const cert = readFileSync(cp, 'utf8'), key = readFileSync(kp, 'utf8'), info = certInfo(cert);
    try { createPublicKey(key); } catch { /* broken key file → regenerate below */ }
    if (info && info.validTo - Date.now() > 30 * 86_400_000 && names.every((n) => info.names.includes(n))) return { cert, key, fresh: false, fingerprint: info.fingerprint };
  }
  const { cert, key } = makeSelfSigned(names);
  writeFileSync(cp, cert); writeFileSync(kp, key, { mode: 0o600 });
  return { cert, key, fresh: true, fingerprint: certInfo(cert)?.fingerprint || '' };
}

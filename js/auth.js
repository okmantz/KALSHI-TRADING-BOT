// auth.js — Kalshi request signing with WebCrypto (works in browsers and Node >= 20).
// Signature = base64( RSA-PSS-SHA256( timestamp_ms + METHOD + path_without_query ) ), salt length = 32.
// Kalshi hands out RSA keys as PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto only imports PKCS#8,
// so we wrap PKCS#1 into a PKCS#8 envelope ourselves.

const subtle = () => (globalThis.crypto && globalThis.crypto.subtle) || null;

export function b64ToBytes(b64) {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function derLen(n) {
  if (n < 128) return [n];
  const b = [];
  while (n > 0) { b.unshift(n & 255); n >>= 8; }
  return [0x80 | b.length, ...b];
}
const concat = (...arrs) => {
  const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};

export function pkcs1ToPkcs8(pkcs1) {
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  const algId = Uint8Array.from([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  const octet = concat(Uint8Array.from([0x04, ...derLen(pkcs1.length)]), pkcs1);
  const body = concat(version, algId, octet);
  return concat(Uint8Array.from([0x30, ...derLen(body.length)]), body);
}

export function parsePem(pem) {
  const text = String(pem || '').replace(/\\r/g, '').replace(/\\n/g, '\n').trim(); // a key pasted from a secrets box or .env often carries literal \n
  const m = text.match(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/);
  if (!m) throw new Error('Not a PEM block (expected -----BEGIN ... PRIVATE KEY-----)');
  const label = m[1];
  if (label.includes('ENCRYPTED')) throw new Error('Encrypted keys are not supported — use the key file Kalshi generated');
  return { label, der: b64ToBytes(m[2]) };
}

const hasEd25519Oid = (der) => {
  for (let i = 0; i < der.length - 4; i++) if (der[i] === 0x06 && der[i + 1] === 0x03 && der[i + 2] === 0x2b && der[i + 3] === 0x65 && der[i + 4] === 0x70) return true;
  return false;
};

/** Returns { kind: 'rsa-pss'|'ed25519', key: CryptoKey } */
export async function importPrivateKey(pem) {
  const s = subtle();
  if (!s) throw new Error('WebCrypto unavailable — the site must be served over HTTPS (GitHub Pages is).');
  const { label, der } = parsePem(pem);
  if (label === 'RSA PRIVATE KEY') {
    const key = await s.importKey('pkcs8', pkcs1ToPkcs8(der), { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']);
    return { kind: 'rsa-pss', key };
  }
  if (label === 'PRIVATE KEY') {
    if (hasEd25519Oid(der)) {
      try {
        const key = await s.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
        return { kind: 'ed25519', key };
      } catch (e) {
        throw new Error(`This browser cannot use an Ed25519 key — update it (or Android System WebView), or create an RSA key on Kalshi instead. (${e?.name || e})`);
      }
    }
    const key = await s.importKey('pkcs8', der, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']);
    return { kind: 'rsa-pss', key };
  }
  throw new Error('Unsupported key type: ' + label);
}

export class Signer {
  constructor(keyId, imported) { this.keyId = keyId; this.imported = imported; }
  static async create(keyId, pem) { return new Signer(keyId, await importPrivateKey(pem)); }
  async sign(method, path, tsMs = Date.now()) {
    const ts = String(tsMs);
    const msg = new TextEncoder().encode(ts + method.toUpperCase() + path.split('?')[0]);
    const algo = this.imported.kind === 'rsa-pss' ? { name: 'RSA-PSS', saltLength: 32 } : { name: 'Ed25519' };
    const sig = new Uint8Array(await subtle().sign(algo, this.imported.key, msg));
    return {
      'KALSHI-ACCESS-KEY': this.keyId,
      'KALSHI-ACCESS-TIMESTAMP': ts,
      'KALSHI-ACCESS-SIGNATURE': bytesToB64(sig),
    };
  }
}

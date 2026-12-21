// TOTP (RFC 6238) + reservekoder for minebøker.no. Ingen tredjepartslib.
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const c of s) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 0xff); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(secretBuf, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secretBuf).update(buf).digest();
  const off = hmac[hmac.length - 1] & 0xf;
  const bin = ((hmac[off] & 0x7f) << 24) | (hmac[off + 1] << 16) | (hmac[off + 2] << 8) | hmac[off + 3];
  return String(bin % 1e6).padStart(6, '0');
}
function totpAt(secretB32, time = Date.now(), step = 30) {
  return hotp(base32Decode(secretB32), Math.floor(time / 1000 / step));
}
// Godta ±1 tidssteg (klokkeslingring). Konstant-tids sammenligning.
function verifyTotp(secretB32, token, time = Date.now(), step = 30, window = 1) {
  const t = String(token || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(t)) return false;
  const secret = base32Decode(secretB32);
  const counter = Math.floor(time / 1000 / step);
  for (let w = -window; w <= window; w++) {
    const cand = hotp(secret, counter + w);
    if (cand.length === t.length && crypto.timingSafeEqual(Buffer.from(cand), Buffer.from(t))) return true;
  }
  return false;
}
function newSecret() { return base32Encode(crypto.randomBytes(20)); }
function otpauthUri(secretB32, account, issuer) {
  const label = encodeURIComponent(issuer) + ':' + encodeURIComponent(account);
  const p = new URLSearchParams({ secret: secretB32, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return 'otpauth://totp/' + label + '?' + p.toString();
}
// Reservekoder: 10 stk, vises én gang, lagres som sha256
function newBackupCodes(n = 10) {
  const codes = [];
  for (let i = 0; i < n; i++) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase(); // 10 hex-tegn
    codes.push(raw.slice(0, 5) + '-' + raw.slice(5));
  }
  return codes;
}
const hashBackup = c => crypto.createHash('sha256').update(String(c).toUpperCase().replace(/[^0-9A-F]/g, '')).digest('hex');

module.exports = { base32Encode, base32Decode, totpAt, verifyTotp, newSecret, otpauthUri, newBackupCodes, hashBackup };

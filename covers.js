// Omslag fra nettsider: henter og:image fra bokhandel-, forlags- og boksider som AI-søket fant,
// og kontrollerer at siden gjelder riktig bok og at bildet ligner et omslag.
const dns = require('dns').promises;
const net = require('net');

const UA = 'Mozilla/5.0 (compatible; minebok-omslag/1.0; +https://xn--minebker-94a.no)';
// Stenger ute automatiske oppslag, eller viser brukerbilder i stedet for omslag
const SKIP_HOSTS = /(^|\.)(ark\.no|finn\.no|tise\.com|youtube\.com|facebook\.com|instagram\.com|tiktok\.com|x\.com|twitter\.com|reddit\.com|wikipedia\.org|nb\.no)$/i;
const norm = t => String(t || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
const decode = s => String(s || '').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const privateNet = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) privateNet.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]]) privateNet.addSubnet(a, p, 'ipv6');
const isPrivate = ip => { const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1]; return v4 ? privateNet.check(v4, 'ipv4') : privateNet.check(ip, net.isIP(ip) === 6 ? 'ipv6' : 'ipv4'); };

// fetch som aldri når interne adresser, heller ikke via videresending
async function safeFetch(url, { accept, timeout = 8000, maxBytes, ua = UA }) {
  const signal = AbortSignal.timeout(timeout);
  let u = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    if (!/^https?:$/.test(u.protocol) || u.username || (u.port && !['80', '443'].includes(u.port))) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(x => x.address);
    if (!ips.length || ips.some(isPrivate)) return null;
    const r = await fetch(u.href, { headers: { 'User-Agent': ua, Accept: accept, 'Accept-Language': 'nb-NO,nb;q=0.9,en;q=0.5' }, redirect: 'manual', signal });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = new URL(r.headers.get('location'), u); continue; }
    if (!r.ok || !r.body) return null;
    const chunks = []; let size = 0;
    for await (const c of r.body) { size += c.length; if (size > maxBytes) return null; chunks.push(c); }
    return { url: u.href, type: (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(), buf: Buffer.concat(chunks) };
  }
  return null;
}

function imageSize(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), type: 'image/png' };
  if (b.length > 10 && b.toString('latin1', 0, 3) === 'GIF') return { w: b.readUInt16LE(6), h: b.readUInt16LE(8), type: 'image/gif' };
  if (b.length > 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const k = b.toString('latin1', 12, 16), type = 'image/webp';
    if (k === 'VP8X') return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3), type };
    if (k === 'VP8L') { const v = b.readUInt32LE(21); return { w: 1 + (v & 0x3fff), h: 1 + ((v >> 14) & 0x3fff), type }; }
    return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff, type };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5), type: 'image/jpeg' };
      i += m === 0x01 || (m >= 0xd0 && m <= 0xd9) ? 2 : 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

// Data-URL hvis bildet har omslagsform. square: kvadratisk bilde med omslaget midt i (beskjæres i appen)
async function fetchCoverImage(url, { square = false } = {}) {
  try {
    const r = await safeFetch(url, { accept: 'image/jpeg,image/png,image/webp', maxBytes: 3 * 1024 * 1024 });
    if (!r || r.buf.length < 3000) return null;
    const d = imageSize(r.buf);
    if (!d || d.w < 110 || d.h < 150) return null;
    const ratio = d.h / d.w;
    if (square ? Math.abs(ratio - 1) > 0.02 : ratio < 1.15 || ratio > 2.1) return null;
    return { data: `data:${d.type};base64,${r.buf.toString('base64')}`, w: d.w, h: d.h };
  } catch (_) { return null; }
}

function readMeta(html) {
  const meta = {};
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const get = n => { const m = new RegExp(`\\s${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag); return m && decode(m[1] ?? m[2]); };
    const k = (get('property') || get('name') || '').toLowerCase(), v = get('content');
    if (k && v && !meta[k]) meta[k] = v;
  }
  return { image: meta['og:image:secure_url'] || meta['og:image'] || meta['twitter:image'] || null,
    title: [meta['og:title'], decode(/<title[^>]*>([^<]*)/i.exec(html)?.[1])].filter(Boolean).join(' | ') };
}

// book: { titles, surname, isbns }
async function coverFromPage(url, book) {
  try {
    if (SKIP_HOSTS.test(new URL(url).hostname)) return null;
    const r = await safeFetch(url, { accept: 'text/html', maxBytes: 4 * 1024 * 1024 });
    if (!r || !/html/.test(r.type)) return null;
    const html = r.buf.toString('utf8');
    const m = readMeta(html);
    if (!m.image) return null;
    const image = new URL(m.image, r.url);
    const byIsbn = book.isbns.some(i => r.url.includes(i) || image.href.includes(i));
    const title = ` ${norm(m.title)} `;
    const byTitle = book.titles.some(t => norm(t) && title.includes(` ${norm(t)} `)) && (!book.surname || ` ${norm(decode(html))} `.includes(` ${norm(book.surname)} `));
    if (!byIsbn && !byTitle) return null;
    if (/(^|\.)norli\.no$/.test(image.hostname)) image.searchParams.set('width', '700');
    const host = new URL(r.url).hostname.replace(/^www\./, '');
    return { url: image.href, source: host, exact: byIsbn };
  } catch (_) { return null; }
}

async function coversFromPages(urls, book) {
  const list = [...new Set(urls)].slice(0, 12);
  const found = (await Promise.all(list.map(u => coverFromPage(u, book)))).filter(Boolean);
  return found.sort((a, b) => b.exact - a.exact);
}

module.exports = { safeFetch, imageSize, fetchCoverImage, coversFromPages, readMeta };

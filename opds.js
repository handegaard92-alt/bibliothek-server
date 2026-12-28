// OPDS 1.2-katalog for KOReader (jailbreaket Kindle) og andre leseapper.
// Adresse: https://<domene>/opds — HTTP Basic med vanlig konto eller gjestekonto.
// Kun lesing: ingenting her skriver til biblioteket. Fremdrift og sending: se koreader.js.
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { GetObjectCommand } = require('@aws-sdk/client-s3');

const PAGE_SIZE = 40;
const AUTH_CACHE_MS = 10 * 60 * 1000; // scrypt er tregt; husk godkjent innlogging i 10 min
const NAV = 'application/atom+xml;profile=opds-catalog;kind=navigation';
const ACQ = 'application/atom+xml;profile=opds-catalog;kind=acquisition';
const MIME = {
  epub: 'application/epub+zip', pdf: 'application/pdf', mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook', fb2: 'application/fb2+xml', cbz: 'application/vnd.comicbook+zip', txt: 'text/plain',
};

// Fjerner også tegn som ikke er lov i XML (ellers feiler hele katalogen på én bok)
const esc = s => String(s ?? '')
  .replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const text = v => String(v ?? '').trim();
const byName = new Intl.Collator('nb', { numeric: true, sensitivity: 'base' }).compare;
const isoDate = v => { const d = new Date(v); return v && !isNaN(d) ? d.toISOString() : '1970-01-01T00:00:00Z'; };
const extOf = b => (/\.([a-z0-9]+)$/i.exec(b.r2Key || '')?.[1] || '').toLowerCase();

const VIEWS = {
  new:     { title: 'Sist lagt til', filter: () => true, sort: (a, b) => (Number(b.added) || 0) - (Number(a.added) || 0) },
  reading: { title: 'Leser nå', filter: b => b.status === 'reading' },
  unread:  { title: 'Uleste', filter: b => !b.status || b.status === 'unread' },
  all:     { title: 'Alle bøker A–Å', filter: () => true },
};

module.exports = function mountOpds(app, { r2, BUCKET, hashPin, loadUser, verifyPassword, loadLibrary, koreader }) {
  const authCache = new Map(); // sha256(bruker:passord) -> { libraryKey, expires }

  // Teller bare mislykkede innlogginger, så blading aldri blir stoppet
  const limiter = rateLimit({
    windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => res.statusCode !== 401,
    message: 'For mange forsøk. Prøv igjen om ett minutt.',
  });

  async function auth(req, res, next) {
    const deny = () => {
      res.set('WWW-Authenticate', 'Basic realm="Mine boker", charset="UTF-8"');
      res.status(401).type('text/plain').send('Innlogging påkrevd');
    };
    try {
      if (!r2) return res.status(503).type('text/plain').send('Lagring ikke konfigurert');
      const m = /^Basic\s+(\S+)$/i.exec(req.headers.authorization || '');
      if (!m) return deny();
      const raw = Buffer.from(m[1], 'base64').toString('utf8');
      const colon = raw.indexOf(':');
      if (colon < 1) return deny();
      const id = crypto.createHash('sha256').update(raw).digest('hex');
      const hit = authCache.get(id);
      if (hit && hit.expires > Date.now()) { req.libraryKey = hit.libraryKey; req.linked = hit.linked; return next(); }
      authCache.delete(id);
      const user = await loadUser(raw.slice(0, colon));
      if (!user || !verifyPassword(raw.slice(colon + 1), user.salt, user.passwordHash)) return deny();
      await koreader.rememberSyncKey(user, raw.slice(colon + 1)).catch(e => console.warn('OPDS synk-nøkkel:', e.message));
      const libraryKey = user.readOnlyForLibraryKey || user.libraryKey;
      const linked = !user.readOnlyForLibraryKey || !!user.syncToOwner; // ser «Sendt til KOReader»
      if (authCache.size > 200) authCache.clear();
      authCache.set(id, { libraryKey, linked, expires: Date.now() + AUTH_CACHE_MS });
      req.libraryKey = libraryKey;
      req.linked = linked;
      next();
    } catch (e) { next(e); }
  }

  // Bøker som faktisk har fil i dette bibliotekets egen mappe
  async function books(req) {
    const lib = await loadLibrary(req.libraryKey);
    if (!lib) { const e = new Error('Fikk ikke lest biblioteket'); e.status = 503; throw e; }
    const prefix = hashPin(req.libraryKey) + '/';
    return (lib.books || []).filter(b =>
      b && b.status !== 'wishlist' && typeof b.r2Key === 'string' && b.r2Key.startsWith(prefix) && MIME[extOf(b)]);
  }

  const sendFeed = (res, kind, { id, title, self, links = [], entries }) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Type', kind + ';charset=utf-8');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/" xmlns:opds="http://opds-spec.org/2010/catalog">
<id>urn:mineboker:${esc(id)}</id>
<title>${esc(title)}</title>
<updated>${new Date().toISOString()}</updated>
<link rel="self" href="${esc(self)}" type="${kind}"/>
<link rel="start" href="/opds" type="${NAV}"/>
<link rel="search" href="/opds/books?q={searchTerms}" type="application/atom+xml"/>
${links.join('\n')}
${entries.join('\n')}
</feed>`);
  };

  const navEntry = (id, title, href, content, kind = ACQ) => `<entry>
<title>${esc(title)}</title><id>urn:mineboker:${esc(id)}</id><updated>1970-01-01T00:00:00Z</updated>
<content type="text">${esc(content)}</content>
<link rel="subsection" href="${esc(href)}" type="${kind}"/>
</entry>`;

  function bookEntry(b, sentAt) {
    const id = encodeURIComponent(String(b.id)), ext = extOf(b);
    const num = b.seriesNum ? ` #${b.seriesNum}` : '';
    const summary = [b.series ? `${b.series}${num}` : '', text(b.description || b.desc)].filter(Boolean).join(' — ').slice(0, 1500);
    // Bare egne omslag: KOReader sender brukernavn/passord til omslagsadressen, så eksterne lenker utelates
    const cover = coverKey(b, '') ? `<link rel="http://opds-spec.org/image" href="/opds/cover/${id}" type="image/jpeg"/>
<link rel="http://opds-spec.org/image/thumbnail" href="/opds/cover/${id}" type="image/jpeg"/>` : '';
    return `<entry>
<title>${esc(text(b.title) || 'Uten tittel')}</title><id>urn:mineboker:bok:${esc(b.id)}</id>
<updated>${isoDate(Number(b.added) || b.added)}</updated>
<author><name>${esc(text(b.author) || 'Ukjent')}</name></author>
${b.year ? `<dc:issued>${esc(b.year)}</dc:issued>` : ''}${b.genre ? `<category term="${esc(b.genre)}" label="${esc(b.genre)}"/>` : ''}
<summary type="text">${esc(summary)}</summary>
${cover}
<link rel="http://opds-spec.org/acquisition" href="/opds/file/${id}/bok.${ext}${sentAt ? `?s=${sentAt}` : ''}" type="${MIME[ext]}"/>
</entry>`;
  }

  // Omslag lagret av appen: …/files/download/<pin>/<mappe>/<fil>
  function coverKey(b, prefix) {
    const m = /\/files\/download\/[^/]+\/([^/?#]+)\/([^/?#]+)/.exec(b.coverUrl || '');
    if (!m) return null;
    try {
      const dir = decodeURIComponent(m[1]), file = decodeURIComponent(m[2]);
      if (/[/\\]/.test(dir + file) || !/\.(jpe?g|png|webp|gif)$/i.test(file)) return null;
      return `${prefix}/${dir}/${file}`;
    } catch (_) { return null; }
  }

  async function streamKey(res, key, headers) {
    let data;
    try { data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: key })); }
    catch (_) { return res.status(404).type('text/plain').send('Fant ikke filen'); }
    if (data.ContentLength) res.set('Content-Length', String(data.ContentLength));
    res.set({ 'Content-Type': data.ContentType || 'application/octet-stream', ...headers });
    data.Body.on('error', () => res.destroy());
    data.Body.pipe(res);
  }

  const wrap = fn => (req, res, next) => fn(req, res).catch(next);
  app.use('/opds', limiter, auth);

  app.get('/opds', wrap(async (req, res) => {
    const all = await books(req);
    const count = v => `${all.filter(VIEWS[v].filter).length} bøker`;
    sendFeed(res, NAV, { id: 'rot', title: 'Mine bøker', self: '/opds', entries: [
      ...(req.linked ? [navEntry('sendt', 'Sendt til KOReader', '/opds/sendt', 'Nyeste først')] : []),
      ...Object.keys(VIEWS).map(v => navEntry(v, VIEWS[v].title, `/opds/books?view=${v}`, count(v))),
      navEntry('authors', 'Forfattere', '/opds/groups/author', 'Bla etter forfatter', NAV),
      navEntry('series', 'Serier', '/opds/groups/series', 'Bla etter serie', NAV),
    ] });
  }));

  app.get('/opds/groups/:field(author|series)', wrap(async (req, res) => {
    const { field } = req.params, groups = new Map();
    for (const b of await books(req)) {
      const name = text(b[field]);
      if (name) groups.set(name, (groups.get(name) || 0) + 1);
    }
    sendFeed(res, NAV, { id: field, title: field === 'author' ? 'Forfattere' : 'Serier', self: `/opds/groups/${field}`,
      entries: [...groups].sort((a, b) => byName(a[0], b[0])).map(([name, n]) =>
        navEntry(`${field}:${name}`, name, `/opds/books?${field}=${encodeURIComponent(name)}`, `${n} ${n === 1 ? 'bok' : 'bøker'}`)) });
  }));

  app.get('/opds/books', wrap(async (req, res) => {
    const q = Object.fromEntries(['view', 'author', 'series', 'q'].map(k => [k, typeof req.query[k] === 'string' ? req.query[k].trim() : '']));
    const view = Object.hasOwn(VIEWS, q.view) ? VIEWS[q.view] : VIEWS.all;
    const words = q.q.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
    const list = (await books(req)).filter(b => {
      if (!view.filter(b)) return false;
      if (q.author && text(b.author) !== q.author) return false;
      if (q.series && text(b.series) !== q.series) return false;
      const hay = [b.title, b.author, b.series, b.genre].map(text).join(' ').normalize('NFC').toLowerCase();
      return words.every(w => hay.includes(w));
    });
    const title = (a, b) => byName(text(a.title), text(b.title));
    list.sort(q.series ? (a, b) => (a.seriesNum || 1e9) - (b.seriesNum || 1e9) || title(a, b) : view.sort || title);

    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    const page = Math.min(pages, Math.max(1, parseInt(req.query.page) || 1));
    const href = p => '/opds/books?' + new URLSearchParams({ ...Object.fromEntries(Object.entries(q).filter(e => e[1])), page: p });
    const links = [];
    if (page > 1) links.push(`<link rel="previous" href="${esc(href(page - 1))}" type="${ACQ}"/>`);
    if (page < pages) links.push(`<link rel="next" href="${esc(href(page + 1))}" type="${ACQ}"/>`);
    sendFeed(res, ACQ, { id: 'liste', title: q.q ? `Søk: ${q.q}` : q.author || q.series || view.title, self: href(page), links,
      entries: list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(b => bookEntry(b)) });
  }));

  // Bøker sendt fra appen, nyeste først. ?s= gjør at en bok som sendes på nytt regnes som ny av KOReaders synk
  app.get('/opds/sendt', wrap(async (req, res) => {
    const byId = new Map((await books(req)).map(b => [b.id, b]));
    const sent = req.linked ? (await koreader.sentBooks(req.libraryKey)).filter(x => byId.has(x.id)) : [];
    sendFeed(res, ACQ, { id: 'sendt', title: 'Sendt til KOReader', self: '/opds/sendt', entries: sent.map(x => bookEntry(byId.get(x.id), x.at)) });
  }));

  const findBook = async req => (await books(req)).find(b => String(b.id) === req.params.id);

  app.get('/opds/file/:id/:name', wrap(async (req, res) => {
    const b = await findBook(req);
    if (!b) return res.status(404).type('text/plain').send('Fant ikke boken');
    const ext = extOf(b);
    const name = [text(b.author), text(b.title)].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').slice(0, 120) || 'bok';
    const ascii = name.replace(/æ/g, 'ae').replace(/Æ/g, 'Ae').replace(/ø/g, 'o').replace(/Ø/g, 'O')
      .normalize('NFD').replace(/[^\x20-\x7e]/g, '');
    res.on('finish', () => koreader.rememberFile(req.libraryKey, b.id, b.r2Key, Number(res.get('Content-Length')))
      .catch(e => console.warn('OPDS filavtrykk:', e.message)));
    await streamKey(res, b.r2Key, { 'Content-Type': MIME[ext], 'Content-Disposition': `attachment; filename="${ascii}.${ext}"` });
  }));

  app.get('/opds/cover/:id', wrap(async (req, res) => {
    const b = await findBook(req);
    const key = b && coverKey(b, hashPin(req.libraryKey));
    if (!key) return res.status(404).type('text/plain').send('Ingen omslag');
    await streamKey(res, key, { 'Cache-Control': 'private, max-age=86400' });
  }));

  app.use('/opds', (err, req, res, next) => {
    console.warn('OPDS:', err.message);
    if (res.headersSent) return res.destroy();
    res.status(err.status || 500).type('text/plain').send('Katalogen er utilgjengelig akkurat nå');
  });

  koreader.onForget(() => authCache.clear());
};

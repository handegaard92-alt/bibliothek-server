// KOReader på Kindle: lesefremdrift (kosync-protokollen) og «Send til KOReader».
// Synk-adresse i KOReader: https://<domene>/kosync — samme bruker og passord som OPDS-katalogen.
//
// Bare gjestekontoer kan brukes. En gjest med syncToOwner oppdaterer eierens fremdrift;
// for andre gjester lagres posisjonen kun på gjesten selv.
//
// R2:
//   <gjestens libraryKey>/_kosync.json   — { docs: { <filavtrykk>: { progress, percentage, device, device_id, timestamp } } }
//   <eierens libraryKey>/_koreader.json  — { digests: { <filavtrykk>: bookId }, sent: [{ id, at }], last: { <gjest>: { at, id, pct } },
//                                            app: { <bookId>: { pct, at, progress } } }  — prosent satt i appen
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const { readEpub, xpointerAt } = require('./epub-position');

const MAX_DOCS = 1000, MAX_SENT = 40;
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);

module.exports = function mountKoreader(app, { r2, BUCKET, loadUser, saveUser, hashPassword, verifyPassword, getLibrary, putLibrary, requireAuth, loadGuestList, saveGuestList }) {
  // KOReader sender md5(passord) som nøkkel. Vi lagrer kun scrypt av den.
  const syncHashFor = (password, salt) => hashPassword(md5(password), salt).hash;

  // Eldre gjester mangler syncHash; den lages første gang passordet er kjent (OPDS-innlogging)
  async function rememberSyncKey(user, password) {
    if (!user.readOnlyForLibraryKey || user.syncHash) return;
    user.syncHash = syncHashFor(password, user.salt);
    await saveUser(user);
  }

  // ── JSON i R2, med minne-kopi og én skriving om gangen pr. fil ──
  const cache = new Map(), queue = new Map();
  async function readJson(key, empty) {
    if (cache.has(key)) return cache.get(key);
    let value;
    try {
      const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      const chunks = [];
      for await (const c of data.Body) chunks.push(c);
      value = JSON.parse(Buffer.concat(chunks).toString());
    } catch (e) {
      if (e.name !== 'NoSuchKey' && e.$metadata?.httpStatusCode !== 404) throw e; // ikke overskriv ved lagringsfeil
      value = {};
    }
    value = { ...empty, ...value };
    if (cache.size > 100) cache.clear();
    cache.set(key, value);
    return value;
  }
  function update(key, empty, change) {
    const run = (queue.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
      const next = structuredClone(await readJson(key, empty));
      const result = change(next);
      if (result === false) return false;
      await r2.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: JSON.stringify(next), ContentType: 'application/json' }));
      cache.set(key, next);
      return result;
    });
    queue.set(key, run);
    run.catch(() => {}).finally(() => { if (queue.get(key) === run) queue.delete(key); });
    return run;
  }
  const docsKey = user => `${user.libraryKey}/_kosync.json`;
  const ownerKey = lib => `${lib}/_koreader.json`;
  const EMPTY_DOCS = { docs: {} }, EMPTY_OWNER = { digests: {}, sent: [], last: {}, app: {} };

  // ── Filavtrykk: samme som KOReaders util.partialMD5 (første posisjon er 0) ──
  async function digestOf(r2Key) {
    let size = Infinity;
    const h = crypto.createHash('md5');
    for (let i = -1; i <= 10; i++) {
      const at = i < 0 ? 0 : 1024 * 4 ** i;
      if (at >= size) break;
      const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: r2Key, Range: `bytes=${at}-${at + 1023}` }));
      size = Number(/\/(\d+)$/.exec(data.ContentRange || '')?.[1]) || size;
      for await (const c of data.Body) h.update(c);
    }
    return h.digest('hex');
  }
  // Kalles når en bok lastes ned via OPDS, så senere synk vet hvilken bok det gjelder
  async function rememberFile(lib, bookId, r2Key) {
    const digest = await digestOf(r2Key);
    if ((await readJson(ownerKey(lib), EMPTY_OWNER)).digests[digest] === bookId) return;
    await update(ownerKey(lib), EMPTY_OWNER, s => { s.digests[digest] = bookId; });
  }

  // Ukjent fil (lagt inn med kabel, eller lastet ned før koblingen fantes): mål alle bøkene én gang
  const indexed = new Map(); // lib -> tidspunkt
  async function indexLibrary(lib) {
    if (Date.now() - (indexed.get(lib) || 0) < 10 * 60 * 1000) return;
    indexed.set(lib, Date.now());
    const known = new Set(Object.values((await readJson(ownerKey(lib), EMPTY_OWNER)).digests));
    const todo = ((await getLibrary(lib))?.books || []).filter(b => b?.r2Key && !known.has(b.id));
    const found = {};
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let b; (b = todo.pop());) {
        try { found[await digestOf(b.r2Key)] = b.id; } catch (e) { console.warn('kosync måling:', e.message); }
      }
    }));
    await update(ownerKey(lib), EMPTY_OWNER, s => { s.digests = { ...found, ...s.digests }; });
  }

  // Kjøres etter at Kindlen har fått svar; KOReader gir opp etter et par sekunder
  async function passToOwner(user, document, pct) {
    const lib = user.readOnlyForLibraryKey;
    const lookup = async () => { const { digests } = await readJson(ownerKey(lib), EMPTY_OWNER); return Object.hasOwn(digests, document) ? digests[document] : null; };
    let id = await lookup();
    if (id === null) { await indexLibrary(lib); id = await lookup(); }
    if (id !== null) await applyProgress(lib, id, pct);
    await update(ownerKey(lib), EMPTY_OWNER, s => { s.last[user.username] = { at: Date.now(), id, pct: Math.round(pct * 100) }; });
    console.log(`kosync: ${Math.round(pct * 100)} % mottatt, ${id === null ? 'ukjent fil' : 'bok funnet'}`);
  }

  // ── Fra appen til Kindlen ──
  // KOReader trenger et sted i teksten, ikke prosent. Stedet regnes ut når prosenten endres,
  // så svaret er klart når Kindlen spør.
  const outlines = new Map(); // r2Key -> Promise (de siste bøkene, så blading i appen ikke henter filen på nytt)
  function outlineOf(r2Key) {
    if (!outlines.has(r2Key)) {
      const p = (async () => {
        const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: r2Key }));
        if (data.ContentLength > 80e6) throw new Error('for stor fil');
        const chunks = [];
        for await (const c of data.Body) chunks.push(c);
        return readEpub(Buffer.concat(chunks));
      })();
      p.catch(() => outlines.delete(r2Key));
      if (outlines.size >= 3) outlines.delete(outlines.keys().next().value);
      outlines.set(r2Key, p);
    }
    return outlines.get(r2Key);
  }
  async function appProgress(lib, before, after) {
    const old = new Map((before || []).map(b => [b.id, b]));
    const changed = after.filter(b => {
      const o = old.get(b?.id);
      return o && b.progress !== o.progress && b.progress > 0 && b.progress < 100 && b.status !== 'done' && /\.epub$/i.test(b.r2Key || '');
    });
    if (!changed.length || changed.length > 5) return; // mange på én gang er import eller gjenoppretting
    const at = Date.now();
    const known = new Set(Object.values((await readJson(ownerKey(lib), EMPTY_OWNER)).digests));
    for (const b of changed) {
      if (!known.has(b.id)) continue; // boken har aldri vært på Kindlen
      const progress = xpointerAt(await outlineOf(b.r2Key), b.progress);
      if (progress) await update(ownerKey(lib), EMPTY_OWNER, s => {
        if ((s.app[b.id]?.at || 0) > at) return false;
        s.app[b.id] = { pct: b.progress, at, progress };
      });
    }
  }

  // ── Fremdrift inn i eierens bibliotek ──
  async function applyProgress(lib, bookId, percentage) {
    const data = await getLibrary(lib);
    const old = data?.books?.find(b => b.id === bookId);
    if (!old || old.status === 'wishlist' || old.status === 'done') return; // ferdig lest forblir ferdig
    const pct = Math.max(0, Math.min(100, Math.round(percentage * 100)));
    if (pct === (old.progress || 0) || (pct === 0 && !old.koAt)) return;
    // Kindlen har nettopp hoppet til appens prosent: sideinndelingen kan gi ett poeng forskjell
    const app = (await readJson(ownerKey(lib), EMPTY_OWNER)).app[bookId];
    if (app && app.pct === old.progress && Math.abs(pct - app.pct) <= 1) return;
    const b = { ...old, progress: pct, koAt: Date.now() };
    if (pct >= 99) { b.status = 'done'; b.finishedDate = b.finishedDate || today(); }
    else if (pct > 0) b.status = 'reading';
    await putLibrary(lib, data.books.map(x => x === old ? b : x));
  }

  // En åpen app kan ha eldre fremdrift enn Kindlen. Når den lagrer, beholdes Kindlens
  // fremdrift med mindre appens kopi har kommet lengre. Returnerer det appen må ta inn.
  function mergeProgress(incoming, stored) {
    const byId = new Map((stored || []).filter(b => b && b.koAt).map(b => [b.id, b]));
    const merged = [];
    const books = incoming.map(b => {
      const s = b && byId.get(b.id);
      if (!s || (b.koAt || 0) >= s.koAt) return b;
      const keep = { koAt: s.koAt };
      if (b.status !== 'done' && (b.progress || 0) < (s.progress || 0)) {
        Object.assign(keep, { progress: s.progress, status: s.status, finishedDate: s.finishedDate || null });
      }
      merged.push({ id: b.id, ...keep });
      return { ...b, ...keep };
    });
    return { books, merged };
  }

  // ── kosync-protokollen ──
  const limiter = rateLimit({
    windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => res.statusCode !== 401,
    message: { message: 'For mange forsøk. Prøv igjen om ett minutt.' },
  });
  const logins = new Map(); // sha256(bruker:nøkkel) -> { user, expires }
  async function auth(req, res, next) {
    const deny = () => res.status(401).json({ message: 'Feil brukernavn eller passord. Åpne OPDS-katalogen med samme bruker først.' });
    try {
      if (!r2) return res.status(503).json({ message: 'Lagring ikke konfigurert' });
      // Node leser headere som latin1; KOReader sender UTF-8 (æøå i brukernavn)
      const name = Buffer.from(req.get('x-auth-user') || '', 'latin1').toString('utf8').normalize('NFC'), key = req.get('x-auth-key');
      if (!name || !/^[a-f0-9]{32}$/i.test(key || '')) return deny();
      const id = crypto.createHash('sha256').update(name.toLowerCase() + ':' + key.toLowerCase()).digest('hex');
      const hit = logins.get(id);
      if (hit && hit.expires > Date.now()) { req.koUser = hit.user; return next(); }
      logins.delete(id);
      const user = await loadUser(name);
      if (!user?.readOnlyForLibraryKey || !user.syncHash || !verifyPassword(key.toLowerCase(), user.salt, user.syncHash)) return deny();
      if (logins.size > 200) logins.clear();
      logins.set(id, { user, expires: Date.now() + 10 * 60 * 1000 });
      req.koUser = user;
      next();
    } catch (e) { next(e); }
  }
  const wrap = fn => (req, res, next) => fn(req, res).catch(next);
  const isDoc = d => typeof d === 'string' && /^[a-f0-9]{32}$/i.test(d);

  app.use('/kosync', limiter);
  app.post('/kosync/users/create', (req, res) => res.status(402).json({ message: 'Lag gjesten på minebøker.no, og velg Logg inn her.' }));
  app.get('/kosync/users/auth', auth, (req, res) => res.json({ authorized: 'OK' }));

  app.put('/kosync/syncs/progress', auth, wrap(async (req, res) => {
    const { document, progress, percentage, device, device_id } = req.body || {};
    const pct = Number(percentage);
    if (!isDoc(document) || progress == null || !(pct >= 0 && pct <= 1)) return res.status(400).json({ message: 'Ugyldig fremdrift' });
    const timestamp = Math.floor(Date.now() / 1000);
    const cut = (v, n) => String(v ?? '').slice(0, n);
    const saved = update(docsKey(req.koUser), EMPTY_DOCS, s => {
      s.docs[document] = { progress: cut(progress, 2000), percentage: pct, device: cut(device, 100), device_id: cut(device_id, 100), timestamp };
      const all = Object.entries(s.docs);
      if (all.length > MAX_DOCS) s.docs = Object.fromEntries(all.sort((a, b) => b[1].timestamp - a[1].timestamp).slice(0, MAX_DOCS));
    });
    saved.catch(e => console.warn('kosync lagring:', e.message));
    await Promise.race([saved, new Promise(r => setTimeout(r, 800))]); // svar innen KOReaders tidsfrist
    res.json({ document, timestamp });
    if (req.koUser.syncToOwner) passToOwner(req.koUser, document, pct).catch(e => console.warn('kosync til eier:', e.message));
    else console.log('kosync: mottatt fra gjest som ikke er koblet til eier');
  }));

  app.get('/kosync/syncs/progress/:document', auth, wrap(async (req, res) => {
    await queue.get(docsKey(req.koUser))?.catch(() => {});
    const { docs } = await readJson(docsKey(req.koUser), EMPTY_DOCS);
    const d = req.params.document;
    const mine = isDoc(d) && Object.hasOwn(docs, d) ? docs[d] : null;
    if (isDoc(d) && req.koUser.syncToOwner) {
      const s = await readJson(ownerKey(req.koUser.readOnlyForLibraryKey), EMPTY_OWNER);
      const app = Object.hasOwn(s.digests, d) ? s.app[s.digests[d]] : null;
      if (app && app.at / 1000 > (mine?.timestamp || 0)) {
        return res.json({ document: d, progress: app.progress, percentage: app.pct / 100, device: 'minebøker.no', device_id: 'mineboker', timestamp: Math.floor(app.at / 1000) });
      }
    }
    res.json(mine ? { document: d, ...mine } : {});
  }));

  app.use('/kosync', (err, req, res, next) => {
    console.warn('kosync:', err.message);
    if (!res.headersSent) res.status(503).json({ message: 'Synk er utilgjengelig akkurat nå' });
  });

  // ── Eierens valg i appen ──
  const ownerOnly = (req, res, next) => req.session.readOnly
    ? res.status(403).json({ ok: false, error: 'Kun eieren kan gjøre dette' }) : next();
  const fail = (res, e) => { console.warn('koreader:', e.message); res.status(500).json({ ok: false, error: 'Noe gikk galt. Prøv igjen.' }); };

  // Koble en gjest til eierens egen fremdrift og «Sendt»-katalogen
  app.put('/koreader/guest/:username', requireAuth, ownerOnly, async (req, res) => {
    try {
      const guest = await loadUser(req.params.username);
      if (!guest || guest.readOnlyForLibraryKey !== req.session.libraryKey) return res.status(404).json({ ok: false, error: 'Gjest ikke funnet' });
      guest.syncToOwner = req.body?.enabled === true;
      await saveUser(guest);
      const list = await loadGuestList(req.session.libraryKey);
      const entry = list.find(g => g.guestUsername === guest.username);
      if (entry) { entry.syncToOwner = guest.syncToOwner; await saveGuestList(req.session.libraryKey, list); }
      forget();
      res.json({ ok: true, enabled: guest.syncToOwner });
    } catch (e) { fail(res, e); }
  });

  app.post('/koreader/send', requireAuth, ownerOnly, async (req, res) => {
    try {
      const lib = req.session.libraryKey, id = req.body?.bookId;
      const list = await loadGuestList(lib);
      if (!list.some(g => g.syncToOwner)) return res.status(409).json({ ok: false, error: 'Koble en gjest til KOReader under Profil først' });
      const book = (await getLibrary(lib))?.books?.find(b => b.id === id);
      if (!book?.r2Key) return res.status(404).json({ ok: false, error: 'Boken har ingen fil i skyen' });
      await update(ownerKey(lib), EMPTY_OWNER, s => {
        s.sent = [{ id, at: Date.now() }, ...s.sent.filter(x => x.id !== id)].slice(0, MAX_SENT);
      });
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  const forgetters = [() => logins.clear()];
  const forget = () => forgetters.forEach(f => f());
  return {
    syncHashFor, rememberSyncKey, rememberFile, mergeProgress, appProgress, forget,
    onForget: f => forgetters.push(f),
    lastSync: async lib => (await readJson(ownerKey(lib), EMPTY_OWNER)).last,
    sentBooks: async lib => (await readJson(ownerKey(lib), EMPTY_OWNER)).sent,
  };
};

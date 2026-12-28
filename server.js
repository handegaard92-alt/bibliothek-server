const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const totp = require('./totp');
const QRCode = require('qrcode');

const app = express();
app.set('trust proxy', 1); // nødvendig for rate limiting bak Render sin proxy

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

app.use(express.json({ limit: '10mb' }));

// Sikkerhetsheaders (CSP deaktivert — bibliothek.html bruker inline scripts)
app.use(helmet({
  // Appen er én stor inline-fil med onclick-handlere → inline/eval må tillates.
  // Verdien ligger i å låse script-kilder (kun oss + jsdelivr), object, base og framing.
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      'default-src': ["'self'", 'https:', 'data:', 'blob:'],
      'script-src': ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'blob:', 'https://cdn.jsdelivr.net'],
      'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      'font-src': ["'self'", 'https://fonts.gstatic.com', 'data:'],
      'img-src': ["'self'", 'data:', 'blob:', 'https:'],
      'connect-src': ["'self'", 'https:'],
      'object-src': ["'none'"],
      'base-uri': ["'self'"],
      'frame-ancestors': ["'self'"],
      'form-action': ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

// Automatisk redirect til primær-domene (hvis satt)
// PRIMARY_HOST kan være "minebøker.no" eller punycode-formen "xn--minebker-94a.no"
const PRIMARY_HOST = process.env.PRIMARY_HOST || '';
app.use((req, res, next) => {
  if (PRIMARY_HOST) {
    const host = (req.headers.host || '').toLowerCase();
    const primaryLower = PRIMARY_HOST.toLowerCase();
    if (host && host !== primaryLower) {
      // Redirect:
      //  - fra Render-default URL (*.onrender.com)
      //  - fra www.<primær> til naken primær
      const isRenderHost = host.endsWith('.onrender.com');
      const isWwwOfPrimary = host === 'www.' + primaryLower;
      if (isRenderHost || isWwwOfPrimary) {
        return res.redirect(301, 'https://' + PRIMARY_HOST + req.originalUrl);
      }
    }
  }
  next();
});

app.use((req, res, next) => {
  const allowed = process.env.ALLOWED_ORIGIN || (PRIMARY_HOST ? 'https://' + PRIMARY_HOST : '');
  if (allowed) res.header('Access-Control-Allow-Origin', allowed);
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type,X-Auth-Token');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// R2 S3 client
const r2 = process.env.R2_ENDPOINT ? new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
}) : null;
const BUCKET = process.env.R2_BUCKET || 'bibliothek-files';

// In-memory PIN store for library metadata
const pinStore = new Map();
function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin)).digest('hex').slice(0, 16);
}

// ── BRUKER-AUTENTISERING ──
// Lagring: R2 under users/<usernameLower>.json
//   { username, passwordHash, salt, libraryKey, createdAt, updatedAt }
// passwordHash = scrypt(password, salt, 64) i hex
// libraryKey = identifikator brukt som R2-prefix for biblioteket (bevarer eksisterende PIN-data ved migrering)
const sessionStore = new Map(); // token -> { username, libraryKey, expiresAt }
// 2FA: kortvarige utfordringer mellom passord-steg og kode-steg (5 min)
const twofaChallenges = new Map(); // challenge -> { username, expiresAt }
const TWOFA_CHALLENGE_MS = 5 * 60 * 1000;
function newChallenge(username) {
  for (const [c, v] of twofaChallenges) if (v.expiresAt < Date.now()) twofaChallenges.delete(c);
  const c = crypto.randomBytes(32).toString('base64url');
  twofaChallenges.set(c, { username, expiresAt: Date.now() + TWOFA_CHALLENGE_MS });
  return c;
}
async function issueSession(user) {
  const isGuest = !!user.readOnlyForLibraryKey;
  const libraryKey = isGuest ? user.readOnlyForLibraryKey : user.libraryKey;
  const token = makeToken();
  const sessionData = { username: user.username, libraryKey, readOnly: isGuest, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS };
  sessionStore.set(token, sessionData);
  await persistSession(token, sessionData);
  return { ok: true, token, username: user.username, libraryKey, readOnly: isGuest };
}
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 år

function sessionR2Key(token) {
  // Bruk hash av token som nøkkel (ikke rå token) for sikkerhet
  return 'sessions/' + crypto.createHash('sha256').update(token).digest('hex') + '.json';
}

async function persistSession(token, data) {
  if (!r2) return;
  try {
    await r2.send(new PutObjectCommand({
      Bucket: BUCKET, Key: sessionR2Key(token),
      Body: JSON.stringify(data), ContentType: 'application/json',
    }));
  } catch(e) { console.warn('Session persist failed:', e.message); }
}

async function loadSessionR2(token) {
  if (!r2) return null;
  try {
    const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: sessionR2Key(token) }));
    const chunks = [];
    for await (const chunk of data.Body) chunks.push(chunk);
    const session = JSON.parse(Buffer.concat(chunks).toString());
    if (!session?.expiresAt) return null;
    if (Date.now() > session.expiresAt) {
      r2.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: sessionR2Key(token) })).catch(() => {});
      return null;
    }
    sessionStore.set(token, session); // cache i minnet
    return session;
  } catch(_) { return null; }
}

async function deleteSessionR2(token) {
  if (!r2) return;
  try { await r2.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: sessionR2Key(token) })); } catch(_) {}
}

async function getSession(token) {
  if (!token) return null;
  const mem = sessionStore.get(token);
  if (mem) {
    if (Date.now() > mem.expiresAt) {
      sessionStore.delete(token);
      deleteSessionR2(token).catch(() => {});
      return null;
    }
    if (!(await sessionUserValid(mem))) return revoke(token);
    touchSession(token, mem);
    return mem;
  }
  const session = await loadSessionR2(token); // fall back til R2 etter restart
  if (!session) return null;
  if (!(await sessionUserValid(session))) return revoke(token);
  touchSession(token, session);
  return session;
}

function revoke(token) {
  sessionStore.delete(token);
  deleteSessionR2(token).catch(() => {});
  return null;
}

// En økt gjelder bare så lenge brukeren finnes. Uten dette var slettede gjester innlogget i opptil ett år.
// Resultatet huskes i ett minutt; sletting tømmer det med en gang.
const userCheckCache = new Map(); // username -> { createdAt (null = slettet), checked }
const USER_CHECK_MS = 60 * 1000;
const SESSION_CREATED_SINCE = Date.parse('2026-12-22T00:00:00Z'); // eldre økter mangler createdAt
async function sessionUserValid(session) {
  if (!r2 || !session.username) return true;
  const name = session.username.toLowerCase();
  let hit = userCheckCache.get(name);
  if (!hit || Date.now() - hit.checked > USER_CHECK_MS) {
    try {
      const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: userKey(name) }));
      const user = JSON.parse(await data.Body.transformToString());
      hit = { createdAt: Date.parse(user.createdAt) || 0, validFrom: user.sessionsValidFrom || 0, checked: Date.now() };
    } catch (e) {
      if (e.name !== 'NoSuchKey') return hit ? hit.createdAt !== null : true; // R2-feil skal ikke logge ut alle
      hit = { createdAt: null, checked: Date.now() };
    }
    userCheckCache.set(name, hit);
  }
  if (hit.createdAt === null) return false;
  if (hit.validFrom > (session.createdAt || 0)) return false; // passordet er byttet etter innlogging
  // Økt fra en slettet bruker skal ikke gjelde for en ny bruker med samme navn
  return hit.createdAt <= (session.createdAt || SESSION_CREATED_SINCE);
}

// Glidende utløp: forleng sesjonen ved bruk (maks én R2-skriving per døgn per sesjon)
const SESSION_RENEW_MS = 24 * 60 * 60 * 1000;
function touchSession(token, session) {
  const newExpiry = Date.now() + SESSION_TTL_MS;
  if (newExpiry - session.expiresAt < SESSION_RENEW_MS) return;
  session.expiresAt = newExpiry;
  persistSession(token, session).catch(() => {});
}

// Rate limiter for autentiseringsendepunkter
const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.AUTH_RATE_MAX) || 10,
  message: { ok: false, error: 'For mange forsøk. Prøv igjen om ett minutt.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Grense per bruker for det som koster penger eller sender e-post
const costLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 200, standardHeaders: true, legacyHeaders: false,
  keyGenerator: req => 'u:' + req.session.username.toLowerCase(),
  message: { ok: false, error: 'For mange forespørsler. Prøv igjen senere.' },
});

// Middleware: krev gyldig innlogget sesjon
async function requireAuth(req, res, next) {
  const token = req.headers['x-auth-token'];
  if (!token) return res.status(401).json({ ok: false, error: 'Innlogging påkrevd' });
  const session = await getSession(token);
  if (!session) return res.status(401).json({ ok: false, error: 'Ugyldig eller utløpt sesjon' });
  req.session = session;
  next();
}

// Middleware: krev auth + at session.libraryKey matcher :pin-parameteret
async function requireLibraryAccess(req, res, next) {
  const token = req.headers['x-auth-token'];
  if (!token) return res.status(401).json({ ok: false, error: 'Innlogging påkrevd' });
  const session = await getSession(token);
  if (!session) return res.status(401).json({ ok: false, error: 'Ugyldig eller utløpt sesjon' });
  if (session.libraryKey !== req.params.pin) {
    return res.status(403).json({ ok: false, error: 'Ingen tilgang til dette biblioteket' });
  }
  req.session = session;
  next();
}

function userKey(usernameLower) { return `users/${usernameLower}.json`; }

async function loadUser(username) {
  if (!r2) return null;
  try {
    const data = await r2.send(new GetObjectCommand({
      Bucket: BUCKET, Key: userKey(String(username).toLowerCase().trim()),
    }));
    const chunks = [];
    for await (const chunk of data.Body) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch(e) { return null; }
}

async function saveUser(user) {
  if (!r2) throw new Error('R2 ikke konfigurert');
  user.updatedAt = new Date().toISOString();
  await r2.send(new PutObjectCommand({
    Bucket: BUCKET, Key: userKey(user.username.toLowerCase()),
    Body: JSON.stringify(user), ContentType: 'application/json',
  }));
}

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), s, 64).toString('hex');
  return { salt: s, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const { hash } = hashPassword(password, salt);
  // Konstant-tids sammenligning
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function makeToken() { return crypto.randomBytes(32).toString('base64url'); }

function validateUsername(u) {
  if (!u || typeof u !== 'string') return 'Brukernavn mangler';
  const s = u.trim();
  if (s.length < 2) return 'Brukernavn må være minst 2 tegn';
  if (s.length > 32) return 'Brukernavn maks 32 tegn';
  if (!/^[a-zA-ZæøåÆØÅ0-9_-]+$/.test(s)) return 'Brukernavn kan kun inneholde bokstaver, tall, _ og -';
  return null;
}

// Sjekk om noen bruker finnes (for å avgjøre om registrering er åpen)
async function anyUserExists() {
  if (!r2) return true;
  try {
    const { ListObjectsV2Command } = require('@aws-sdk/client-s3');
    const list = await r2.send(new ListObjectsV2Command({
      Bucket: BUCKET, Prefix: 'users/', MaxKeys: 1,
    }));
    return (list.Contents || []).length > 0;
  } catch(_) { return true; } // ved lagringsfeil: hold registreringen stengt
}

// GET /auth/registration-open — sier om åpen registrering er tillatt
app.get('/auth/registration-open', async (req, res) => {
  const blocked = await anyUserExists();
  res.json({ ok: true, open: !blocked });
});

// POST /auth/register — body: {username, password, migratePinHash?}
// Tillates KUN hvis det ikke finnes brukere (førstegangsoppsett)
app.post('/auth/register', authLimiter, async (req, res) => {
  try {
    if (await anyUserExists()) {
      return res.status(403).json({
        ok: false,
        error: 'Registrering er stengt. Be eieren legge til kontoen din via brukerpanelet.',
      });
    }
    const { username, password } = req.body || {};
    const err = validateUsername(username);
    if (err) return res.status(400).json({ ok: false, error: err });
    if (!password || password.length < 8) return res.status(400).json({ ok: false, error: 'Passord må være minst 8 tegn' });
    const lower = username.trim().toLowerCase();
    const existing = await loadUser(lower);
    if (existing) return res.status(409).json({ ok: false, error: 'Brukernavnet er allerede tatt' });
    const { salt, hash } = hashPassword(password);
    // Nøkkelen lages alltid av serveren: en valgfri nøkkel ga tilgang til et eksisterende bibliotek
    const libraryKey = crypto.randomBytes(16).toString('hex');
    const user = {
      username: username.trim(),
      passwordHash: hash, salt,
      libraryKey,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await saveUser(user);
    const token = makeToken();
    const sessionData = { username: user.username, libraryKey, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS };
    sessionStore.set(token, sessionData);
    await persistSession(token, sessionData);
    res.json({ ok: true, token, username: user.username, libraryKey });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /auth/create-user — eier oppretter ny full bruker (ikke gjest)
// Body: {ownerUsername, ownerPassword, newUsername, newPassword}
app.post('/auth/create-user', authLimiter, async (req, res) => {
  try {
    const { ownerUsername, ownerPassword, newUsername, newPassword } = req.body || {};
    if (!ownerUsername || !ownerPassword) return res.status(400).json({ ok: false, error: 'Eier-credentials påkrevd' });
    const owner = await loadUser(ownerUsername);
    if (!owner || !verifyPassword(ownerPassword, owner.salt, owner.passwordHash)) {
      return res.status(401).json({ ok: false, error: 'Feil eier-passord' });
    }
    // Eierroller: ingen gjester kan opprette nye brukere
    if (owner.readOnlyForLibraryKey) {
      return res.status(403).json({ ok: false, error: 'Kun eiere kan opprette nye brukere' });
    }
    const err = validateUsername(newUsername);
    if (err) return res.status(400).json({ ok: false, error: err });
    if (!newPassword || newPassword.length < 8) return res.status(400).json({ ok: false, error: 'Passord må være minst 8 tegn' });
    const lower = newUsername.trim().toLowerCase();
    if (lower === ownerUsername.trim().toLowerCase()) return res.status(400).json({ ok: false, error: 'Brukernavnet må være forskjellig fra ditt eget' });
    const existing = await loadUser(lower);
    if (existing) return res.status(409).json({ ok: false, error: 'Brukernavnet er allerede tatt' });
    const { salt, hash } = hashPassword(newPassword);
    const user = {
      username: newUsername.trim(),
      passwordHash: hash, salt,
      libraryKey: crypto.randomBytes(16).toString('hex'),
      createdBy: owner.username,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await saveUser(user);
    res.json({ ok: true, username: user.username });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /auth/login — body: {username, password}
app.post('/auth/login', authLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ ok: false, error: 'Brukernavn og passord påkrevd' });
    const user = await loadUser(username);
    if (!user) return res.status(401).json({ ok: false, error: 'Feil brukernavn eller passord' });
    if (!verifyPassword(password, user.salt, user.passwordHash)) {
      return res.status(401).json({ ok: false, error: 'Feil brukernavn eller passord' });
    }
    if (user.totpEnabled) {
      return res.json({ ok: true, need2fa: true, challenge: newChallenge(user.username) });
    }
    res.json(await issueSession(user));
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /auth/create-guest — body: {ownerUsername, ownerPassword, guestUsername, guestPassword, label?}
app.post('/auth/create-guest', authLimiter, async (req, res) => {
  try {
    const { ownerUsername, ownerPassword, guestUsername, guestPassword, label } = req.body || {};
    if (!ownerUsername || !ownerPassword) return res.status(400).json({ ok: false, error: 'Eier-credentials påkrevd' });
    const owner = await loadUser(ownerUsername);
    if (!owner || !verifyPassword(ownerPassword, owner.salt, owner.passwordHash)) {
      return res.status(401).json({ ok: false, error: 'Feil eier-passord' });
    }
    if (owner.readOnlyForLibraryKey) return res.status(403).json({ ok: false, error: 'Kun eiere kan opprette gjester' });
    const err = validateUsername(guestUsername);
    if (err) return res.status(400).json({ ok: false, error: err });
    if (!guestPassword || guestPassword.length < 8) return res.status(400).json({ ok: false, error: 'Gjeste-passord må være minst 8 tegn' });
    const lower = guestUsername.trim().toLowerCase();
    if (lower === ownerUsername.trim().toLowerCase()) return res.status(400).json({ ok: false, error: 'Gjeste-brukernavn må være forskjellig fra eier' });
    const existing = await loadUser(lower);
    if (existing) return res.status(409).json({ ok: false, error: 'Brukernavnet er allerede tatt' });
    const { salt, hash } = hashPassword(guestPassword);
    const guest = {
      username: guestUsername.trim(),
      passwordHash: hash, salt,
      libraryKey: crypto.randomBytes(8).toString('hex'),
      readOnlyForLibraryKey: owner.libraryKey,
      ownerUsername: owner.username,
      label: label || guestUsername.trim(),
      syncHash: koreader.syncHashFor(guestPassword, salt),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await saveUser(guest);
    // Lagre i eierens gjesteliste i R2
    try {
      const list = await loadGuestList(owner.libraryKey);
      list.push({ guestUsername: guest.username, label: guest.label, created: guest.createdAt });
      await saveGuestList(owner.libraryKey, list);
    } catch(_) {}
    res.json({ ok: true, guest: { username: guest.username, label: guest.label } });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /auth/guests/:ownerUsername — list guests for an owner (krever at innlogget bruker ER eieren)
app.get('/auth/guests/:ownerUsername', requireAuth, async (req, res) => {
  try {
    if (req.session.username.toLowerCase() !== req.params.ownerUsername.toLowerCase()) {
      return res.status(403).json({ ok: false, error: 'Ingen tilgang' });
    }
    const owner = await loadUser(req.params.ownerUsername);
    if (!owner) return res.status(404).json({ ok: false, error: 'Eier ikke funnet' });
    const list = await loadGuestList(owner.libraryKey);
    // Filtrer ut PIN-baserte og behold bare bruker-baserte
    const last = await koreader.lastSync(owner.libraryKey).catch(() => ({}));
    const guestUsers = list.filter(g => g.guestUsername).map(g => ({ username: g.guestUsername, label: g.label, created: g.created, syncToOwner: !!g.syncToOwner, lastSync: last[g.guestUsername] || null }));
    res.json({ ok: true, guests: guestUsers });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// DELETE /auth/guest/:username — body: {ownerUsername, ownerPassword}
app.delete('/auth/guest/:username', requireAuth, authLimiter, async (req, res) => {
  try {
    const { ownerUsername, ownerPassword } = req.body || {};
    const owner = await loadUser(ownerUsername);
    if (!owner || !verifyPassword(ownerPassword, owner.salt, owner.passwordHash)) {
      return res.status(401).json({ ok: false, error: 'Feil eier-passord' });
    }
    const guest = await loadUser(req.params.username);
    if (!guest || guest.readOnlyForLibraryKey !== owner.libraryKey) {
      return res.status(404).json({ ok: false, error: 'Gjest ikke funnet' });
    }
    // Slett bruker
    if (r2) {
      // Feiler slettingen, skal eieren få vite det (ikke «ok»)
      await r2.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: userKey(guest.username.toLowerCase()) }));
    }
    // Kast ut gjesten med en gang: åpne økter og Kindle-katalogen
    userCheckCache.delete(guest.username.toLowerCase());
    for (const [t, sess] of sessionStore) {
      if (sess.username.toLowerCase() === guest.username.toLowerCase()) revoke(t);
    }
    koreader.forget();
    // Fjern fra liste
    try {
      const list = await loadGuestList(owner.libraryKey);
      await saveGuestList(owner.libraryKey, list.filter(g => g.guestUsername !== guest.username));
    } catch(_) {}
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── TOFAKTOR (TOTP) ──
// POST /auth/2fa/login — andre steg: {challenge, code}
app.post('/auth/2fa/login', authLimiter, async (req, res) => {
  try {
    const { challenge, code } = req.body || {};
    const ch = challenge && twofaChallenges.get(challenge);
    if (!ch || ch.expiresAt < Date.now()) { if (challenge) twofaChallenges.delete(challenge); return res.status(401).json({ ok: false, error: 'Utfordringen er utløpt — logg inn på nytt' }); }
    const user = await loadUser(ch.username);
    if (!user || !user.totpEnabled) { twofaChallenges.delete(challenge); return res.status(401).json({ ok: false, error: 'Ugyldig' }); }
    const clean = String(code || '').replace(/\s/g, '');
    let ok = totp.verifyTotp(user.totpSecret, clean);
    if (!ok && /^[0-9A-Fa-f]{5}-?[0-9A-Fa-f]{5}$/.test(clean)) {
      // Reservekode: brukes opp
      const h = totp.hashBackup(clean);
      const idx = (user.totpBackup || []).indexOf(h);
      if (idx >= 0) { user.totpBackup.splice(idx, 1); await saveUser(user); ok = true; }
    }
    if (!ok) return res.status(401).json({ ok: false, error: 'Feil kode' });
    twofaChallenges.delete(challenge);
    res.json(await issueSession(user));
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// POST /auth/2fa/setup — start registrering (krever innlogging). Lagrer midlertidig hemmelighet.
app.post('/auth/2fa/setup', requireAuth, authLimiter, async (req, res) => {
  try {
    const user = await loadUser(req.session.username);
    if (!user) return res.status(404).json({ ok: false, error: 'Bruker ikke funnet' });
    if (user.totpEnabled) return res.status(409).json({ ok: false, error: 'Tofaktor er allerede på' });
    const secret = totp.newSecret();
    user.totpPending = secret;
    await saveUser(user);
    const otpauth = totp.otpauthUri(secret, user.username, 'minebøker.no');
    let qr = null;
    try { qr = await QRCode.toDataURL(otpauth, { margin: 1, width: 220, errorCorrectionLevel: 'M' }); } catch(_) {}
    res.json({ ok: true, secret, otpauth, qr });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// POST /auth/2fa/enable — {code}: bekreft at appen virker, slå på, returner reservekoder én gang
app.post('/auth/2fa/enable', requireAuth, authLimiter, async (req, res) => {
  try {
    const user = await loadUser(req.session.username);
    if (!user) return res.status(404).json({ ok: false, error: 'Bruker ikke funnet' });
    if (user.totpEnabled) return res.status(409).json({ ok: false, error: 'Tofaktor er allerede på' });
    if (!user.totpPending) return res.status(400).json({ ok: false, error: 'Start oppsett først' });
    if (!totp.verifyTotp(user.totpPending, String(req.body?.code || ''))) return res.status(401).json({ ok: false, error: 'Feil kode — sjekk at klokka på telefonen er riktig' });
    const codes = totp.newBackupCodes();
    user.totpSecret = user.totpPending;
    user.totpEnabled = true;
    user.totpBackup = codes.map(totp.hashBackup);
    delete user.totpPending;
    await saveUser(user);
    res.json({ ok: true, backupCodes: codes });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// POST /auth/2fa/disable — {password, code}: krever både passord og gyldig kode/reservekode
app.post('/auth/2fa/disable', requireAuth, authLimiter, async (req, res) => {
  try {
    const user = await loadUser(req.session.username);
    if (!user) return res.status(404).json({ ok: false, error: 'Bruker ikke funnet' });
    if (!user.totpEnabled) return res.json({ ok: true });
    if (!verifyPassword(String(req.body?.password || ''), user.salt, user.passwordHash)) return res.status(401).json({ ok: false, error: 'Feil passord' });
    const clean = String(req.body?.code || '').replace(/\s/g, '');
    let ok = totp.verifyTotp(user.totpSecret, clean);
    if (!ok && /^[0-9A-Fa-f]{5}-?[0-9A-Fa-f]{5}$/.test(clean)) ok = (user.totpBackup || []).includes(totp.hashBackup(clean));
    if (!ok) return res.status(401).json({ ok: false, error: 'Feil kode' });
    delete user.totpSecret; delete user.totpEnabled; delete user.totpBackup; delete user.totpPending;
    await saveUser(user);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// GET /auth/2fa/status — {enabled, backupLeft}
app.get('/auth/2fa/status', requireAuth, async (req, res) => {
  const user = await loadUser(req.session.username);
  res.json({ ok: true, enabled: !!user?.totpEnabled, backupLeft: (user?.totpBackup || []).length });
});

// POST /auth/change-password — body: {username, oldPassword, newPassword}
app.post('/auth/change-password', authLimiter, async (req, res) => {
  try {
    const { username, oldPassword, newPassword } = req.body || {};
    if (!username || !oldPassword || !newPassword) return res.status(400).json({ ok: false, error: 'Alle felter påkrevd' });
    if (newPassword.length < 8) return res.status(400).json({ ok: false, error: 'Nytt passord må være minst 8 tegn' });
    const user = await loadUser(username);
    if (!user) return res.status(404).json({ ok: false, error: 'Bruker finnes ikke' });
    if (!verifyPassword(oldPassword, user.salt, user.passwordHash)) {
      return res.status(401).json({ ok: false, error: 'Feil gammelt passord' });
    }
    const { salt, hash } = hashPassword(newPassword);
    user.passwordHash = hash; user.salt = salt;
    if (user.readOnlyForLibraryKey) user.syncHash = koreader.syncHashFor(newPassword, salt);
    user.sessionsValidFrom = Date.now(); // logger ut alle andre enheter
    await saveUser(user);
    userCheckCache.delete(user.username.toLowerCase());
    koreader.forget();
    // Ny økt til enheten som byttet passord
    const isGuest = !!user.readOnlyForLibraryKey;
    const token = makeToken();
    const sessionData = { username: user.username, libraryKey: isGuest ? user.readOnlyForLibraryKey : user.libraryKey, readOnly: isGuest, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS };
    sessionStore.set(token, sessionData);
    await persistSession(token, sessionData);
    res.json({ ok: true, token });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /auth/logout — body: {token}
app.post('/auth/logout', async (req, res) => {
  const { token } = req.body || {};
  if (token) {
    sessionStore.delete(token);
    await deleteSessionR2(token);
  }
  res.json({ ok: true });
});

// GET /auth/verify — verifiser at token fortsatt er gyldig (overlever server-restart via R2)
app.get('/auth/verify', async (req, res) => {
  const token = req.headers['x-auth-token']; // ikke aksepter token i URL (logges i access-logs)
  if (!token) return res.status(401).json({ ok: false, error: 'Token mangler' });
  const session = await getSession(token);
  if (!session) return res.status(401).json({ ok: false, error: 'Ugyldig eller utløpt sesjon' });
  res.json({ ok: true, username: session.username, libraryKey: session.libraryKey, readOnly: session.readOnly || false });
});

// R2-nøkkel for gjeste-PIN-liste per eier
function guestListKey(ownerKey) {
  return `${ownerKey}/_guests.json`;
}

async function loadGuestList(ownerKey) {
  if (!r2) return [];
  try {
    const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: guestListKey(ownerKey) }));
    const chunks = [];
    for await (const chunk of data.Body) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch(e) { return []; }
}

async function saveGuestList(ownerKey, list) {
  if (!r2) return;
  await r2.send(new PutObjectCommand({
    Bucket: BUCKET, Key: guestListKey(ownerKey),
    Body: JSON.stringify(list), ContentType: 'application/json',
  }));
}

// Serve app
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (filePath.endsWith('manifest.json')) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
    } else if (filePath.endsWith('sw.js')) {
      // Service worker: alltid hent ny versjon så oppdateringer slår igjennom
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (/\/icons\//.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  }
}));
app.get('/', (req, res) => {
  const f = path.join(publicDir, 'bibliothek.html');
  if (fs.existsSync(f)) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(f);
  } else res.json({ status: 'ok', note: 'Place bibliothek.html in /public/' });
});

app.get('/health', (req, res) => {
  // Returner kun det absolutt nødvendige — ingen feature-flagg som avslører konfigurasjon
  res.json({ status: 'ok' });
});

async function loadLibrary(key) {
  if (!r2) return null;
  try {
    const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: `${key}/library.json` }));
    const chunks = [];
    for await (const chunk of data.Body) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch(e) { return null; }
}

async function saveLibrary(key, books, updatedAt) {
  if (!r2) return;
  const body = JSON.stringify({ books, updatedAt });
  await r2.send(new PutObjectCommand({
    Bucket: BUCKET, Key: `${key}/library.json`,
    Body: body, ContentType: 'application/json',
  })).catch(e => console.warn('R2 library save failed:', e.message));
  // Daglig snapshot (skriver bare hvis dagens ikke finnes — én pr. dag)
  try {
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const snapKey = `${key}/snapshots/library-${today}.json`;
    let exists = false;
    try {
      await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: snapKey }));
      exists = true;
    } catch(_) {}
    if (!exists) {
      await r2.send(new PutObjectCommand({
        Bucket: BUCKET, Key: snapKey,
        Body: body, ContentType: 'application/json',
      }));
    }
  } catch(e) { console.warn('snapshot failed:', e.message); }
}

// Biblioteket i minnet er fasit mens serveren kjører
async function getLibrary(key) {
  if (pinStore.has(key)) return pinStore.get(key);
  const data = await loadLibrary(key);
  if (data && !pinStore.has(key)) pinStore.set(key, data);
  return pinStore.get(key) || null;
}
async function putLibrary(key, books) {
  const updatedAt = new Date().toISOString();
  pinStore.set(key, { books, updatedAt });
  await saveLibrary(key, books, updatedAt);
  return updatedAt;
}

app.get('/library/:pin', requireLibraryAccess, async (req, res) => {
  const key = req.params.pin;
  let data = pinStore.get(key);
  if (!data) data = await loadLibrary(key);
  if (!data) return res.json({ ok: true, books: [], updatedAt: null });
  if (!pinStore.has(key)) pinStore.set(key, data);
  res.json({ ok: true, books: data.books, updatedAt: data.updatedAt });
});

app.put('/library/:pin', requireLibraryAccess, async (req, res) => {
  const key = req.params.pin;
  if (req.session.readOnly) return res.status(403).json({ ok: false, error: 'Gjestebrukere kan ikke endre biblioteket' });
  const { force } = req.body;
  let { books } = req.body;
  if (!Array.isArray(books)) return res.status(400).json({ ok: false, error: 'books must be array' });
  // Beskyttelse: avvis tom oppdatering hvis det allerede ligger bøker lagret
  if (books.length === 0 && !force) {
    let existing = pinStore.get(key);
    if (!existing) existing = await loadLibrary(key);
    const existingCount = existing?.books?.length || 0;
    if (existingCount > 0) {
      return res.status(409).json({
        ok: false, error: 'refusing_empty_overwrite',
        message: `Avviser tom lagring — eksisterende bibliotek har ${existingCount} bøker. Send force=true for å overskrive.`,
        existingCount,
      });
    }
  }
  // Beskyttelse: advar hvis bok-antall faller drastisk (50%+)
  if (!force && books.length > 0) {
    let existing = pinStore.get(key);
    if (!existing) existing = await loadLibrary(key);
    const existingCount = existing?.books?.length || 0;
    if (existingCount >= 5 && books.length < existingCount / 2) {
      return res.status(409).json({
        ok: false, error: 'refusing_drastic_shrink',
        message: `Avviser stor reduksjon (${existingCount} → ${books.length}). Send force=true for å overskrive.`,
        existingCount, newCount: books.length,
      });
    }
  }
  const stored = await getLibrary(key);
  let merged;
  ({ books, merged } = koreader.mergeProgress(books, stored?.books));
  const updatedAt = await putLibrary(key, books);
  res.json({ ok: true, updatedAt, merged });
  koreader.appProgress(key, stored?.books, books).catch(e => console.warn('fremdrift til Kindle:', e.message));
});

// List backups for a PIN
app.get('/backups/:pin', requireLibraryAccess, async (req, res) => {
  if (!r2) return res.status(503).json({ ok: false, error: 'R2 not configured' });
  const key = req.params.pin;
  const { ListObjectsV2Command } = require('@aws-sdk/client-s3');
  try {
    const list = await r2.send(new ListObjectsV2Command({
      Bucket: BUCKET, Prefix: `${key}/snapshots/`, MaxKeys: 100,
    }));
    const items = (list.Contents || []).map(o => ({
      key: o.Key,
      date: o.Key.match(/library-(\d{4}-\d{2}-\d{2})\.json$/)?.[1] || null,
      size: o.Size,
      updatedAt: o.LastModified,
    })).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    res.json({ ok: true, backups: items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Restore a backup as the active library
app.post('/library/:pin/restore', requireLibraryAccess, async (req, res) => {
  if (!r2) return res.status(503).json({ ok: false, error: 'R2 not configured' });
  const key = req.params.pin;
  const { snapshotKey } = req.body;
  if (!snapshotKey || !snapshotKey.startsWith(`${key}/snapshots/`)) {
    return res.status(400).json({ ok: false, error: 'invalid snapshotKey' });
  }
  if (req.session.readOnly) return res.status(403).json({ ok: false, error: 'Gjestebrukere kan ikke gjenopprette backup' });
  try {
    const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: snapshotKey }));
    const chunks = [];
    for await (const chunk of data.Body) chunks.push(chunk);
    const snap = JSON.parse(Buffer.concat(chunks).toString());
    const updatedAt = new Date().toISOString();
    pinStore.set(key, { books: snap.books || [], updatedAt });
    await saveLibrary(key, snap.books || [], updatedAt);
    res.json({ ok: true, restored: (snap.books || []).length, updatedAt });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /library/:pin/devices — hent Kindle-enheter
app.get('/library/:pin/devices', requireLibraryAccess, async (req, res) => {
  if (!r2) return res.json({ ok: true, devices: [] });
  const key = req.params.pin;
  try {
    const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: `${key}/devices.json` }));
    const chunks = [];
    for await (const chunk of data.Body) chunks.push(chunk);
    const json = JSON.parse(Buffer.concat(chunks).toString());
    res.json({ ok: true, devices: json.devices || [] });
  } catch(_) { res.json({ ok: true, devices: [] }); }
});

// PUT /library/:pin/devices — lagre Kindle-enheter
app.put('/library/:pin/devices', requireLibraryAccess, async (req, res) => {
  if (!r2) return res.status(503).json({ ok: false, error: 'R2 not configured' });
  if (req.session.readOnly) return res.status(403).json({ ok: false, error: 'Gjestebrukere kan ikke endre enheter' });
  const key = req.params.pin;
  const { devices } = req.body;
  if (!Array.isArray(devices)) return res.status(400).json({ ok: false, error: 'devices must be array' });
  try {
    await r2.send(new PutObjectCommand({
      Bucket: BUCKET, Key: `${key}/devices.json`,
      Body: JSON.stringify({ devices }), ContentType: 'application/json',
    }));
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ ok: false, error: e.message }); }
});

// R2 File upload - lagre epub permanent
app.post('/files/upload', requireAuth, upload.single('file'), async (req, res) => {
  if (!r2) return res.status(503).json({ ok: false, error: 'R2 not configured' });
  if (!req.file) return res.status(400).json({ ok: false, error: 'No file' });
  const { pin, bookId } = req.body;
  if (!pin || !bookId) return res.status(400).json({ ok: false, error: 'Missing pin or bookId' });
  if (pin !== req.session.libraryKey) return res.status(403).json({ ok: false, error: 'Ingen tilgang' });
  if (req.session.readOnly) return res.status(403).json({ ok: false, error: 'Gjestebrukere kan ikke laste opp filer' });

  const key = hashPin(pin) + '/' + bookId + '/' + req.file.originalname;
  try {
    await r2.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: req.file.buffer,
      ContentType: req.file.mimetype,
    }));
    res.json({ ok: true, key, fileName: req.file.originalname, size: req.file.size });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// R2 Get signed download URL
app.get('/files/url/:pin/:bookId/:fileName', requireAuth, async (req, res) => {
  if (!r2) return res.status(503).json({ ok: false, error: 'R2 not configured' });
  const { pin, bookId, fileName } = req.params;
  if (pin !== req.session.libraryKey) return res.status(403).json({ ok: false, error: 'Ingen tilgang' });
  const key = hashPin(pin) + '/' + bookId + '/' + fileName;
  try {
    const url = await getSignedUrl(r2, new GetObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn: 3600 });
    res.json({ ok: true, url });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// R2 Stream file directly (for Kindle sending and cover images)
// Cover images (.jpg/.png/.webp) are served without session auth — the pin hash in the URL
// provides path-level security; these are not sensitive files.
// All other files (epub, pdf, etc.) require a valid session.
app.get('/files/download/:pin/:bookId/:fileName', async (req, res) => {
  if (!r2) return res.status(503).json({ ok: false, error: 'R2 not configured' });
  const { pin, bookId, fileName } = req.params;
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const imageType = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
  const isImage = Object.hasOwn(imageType, ext);
  if (!isImage) {
    const token = req.headers['x-auth-token'];
    if (!token) return res.status(401).json({ ok: false, error: 'Innlogging påkrevd' });
    const session = await getSession(token);
    if (!session) return res.status(401).json({ ok: false, error: 'Ugyldig eller utløpt sesjon' });
    if (session.libraryKey !== pin) return res.status(403).json({ ok: false, error: 'Ingen tilgang' });
  }
  const key = hashPin(pin) + '/' + bookId + '/' + fileName;
  try {
    const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    // Typen styres av filendelsen, aldri av opplasteren — ellers kan HTML vises som side på vårt domene
    res.setHeader('Content-Type', isImage ? imageType[ext] : 'application/octet-stream');
    if (!isImage) res.setHeader('Content-Disposition', 'attachment; filename="' + fileName + '"');
    data.Body.pipe(res);
  } catch (err) {
    res.status(404).json({ ok: false, error: 'File not found' });
  }
});

// Vedlegg til Kindle med filnavn som RFC 2047 («=?UTF-8?B?…?=»), slik Gmail selv gjør det.
// Nodemailer bruker RFC 2231 (filename*=utf-8''…), som Amazon ikke dekoder → æøå ble ødelagt.
function kindleAttachment(filename, content, contentType) {
  const mimeFuncs = require('nodemailer/lib/mime-funcs');
  const ascii = /^[\x20-\x7e]*$/.test(filename);
  // Del i flere kodede ord (maks 75 tegn hver) og fold linjene mellom dem
  const encoded = ascii ? filename.replace(/"/g, '') : mimeFuncs.encodeWords(filename, 'B', 40, true).split(' ').join('\r\n ');
  const b64 = content.toString('base64').replace(/.{76}/g, '$&\r\n');
  return {
    raw: 'Content-Type: ' + (contentType || 'application/octet-stream') + ';\r\n name="' + encoded + '"\r\n' +
         'Content-Disposition: attachment;\r\n filename="' + encoded + '"\r\n' +
         'Content-Transfer-Encoding: base64\r\n\r\n' + b64,
  };
}

// Send to Kindle - hent fra R2 og send via Nodemailer (Gmail)
app.post('/send-to-kindle', requireAuth, costLimiter, upload.single('file'), async (req, res) => {
  try {
    const { toEmail, bookTitle, pin, bookId, fileName } = req.body;
    if (!toEmail) return res.status(400).json({ ok: false, error: 'No target email' });
    if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) {
      return res.status(503).json({ ok: false, error: 'E-post ikke konfigurert (GMAIL_USER / GMAIL_APP_PASSWORD mangler)' });
    }

    let fileBuffer, fileOriginalName, fileMime;

    if (req.file) {
      fileBuffer = req.file.buffer;
      fileOriginalName = req.file.originalname;
      fileMime = req.file.mimetype;
    } else if (r2 && pin && bookId && fileName) {
      if (pin !== req.session.libraryKey) return res.status(403).json({ ok: false, error: 'Ingen tilgang' });
      const key = hashPin(pin) + '/' + bookId + '/' + fileName;
      const data = await r2.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      const chunks = [];
      for await (const chunk of data.Body) chunks.push(chunk);
      fileBuffer = Buffer.concat(chunks);
      fileOriginalName = fileName;
      fileMime = data.ContentType || 'application/epub+zip';
    } else {
      return res.status(400).json({ ok: false, error: 'No file provided' });
    }

    // Filnavn fra boktittel, MED æøå (NFC, så macOS-dekomponerte tegn ikke blir rare)
    let attachmentName = (fileOriginalName || 'bok.epub').normalize('NFC');
    if (bookTitle && bookTitle.trim()) {
      const ext = (fileOriginalName.match(/\.[a-z0-9]+$/i) || ['.epub'])[0];
      const safe = bookTitle.normalize('NFC').trim()
        .replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').slice(0, 100);
      if (safe) attachmentName = safe + ext;
    }

    const nodemailer = require('nodemailer');
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD,
      },
    });

    await transporter.sendMail({
      from: process.env.GMAIL_USER,
      to: toEmail,
      subject: 'Convert',
      text: 'Bok sendt fra Bibliothek: ' + (bookTitle || fileOriginalName),
      attachments: [kindleAttachment(attachmentName, fileBuffer, fileMime)],
    });

    res.json({ ok: true, message: 'Sent to ' + toEmail });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// AI chat proxy (non-streaming fallback)
app.post('/ai-chat', requireAuth, costLimiter, async (req, res) => {
  try {
    const { systemPrompt, messages } = req.body;
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ ok: false, error: 'No API key' });
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 1024, system: systemPrompt, messages })
    });
    const data = await response.json();
    if (!response.ok) return res.status(response.status).json({ ok: false, error: data.error?.message || 'API error' });
    const text = data.content && data.content[0] && data.content[0].text;
    if (!text) return res.status(500).json({ ok: false, error: 'Empty response' });
    res.json({ ok: true, text });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── AI med websøk (Opus 5.5) — brukes til sammendrag og cover-søk ──
const bookFieldClean = v => (typeof v === 'string' || typeof v === 'number') ? String(v).trim().slice(0, 1500) : '';
function bookFacts(b) {
  const c = bookFieldClean;
  return [
    ['Tittel', c(b.title)], ['Forfatter', c(b.author)], ['Utgivelsesår', c(b.year)],
    ['Forlag', c(b.publisher)], ['ISBN', c(b.isbn)], ['Sjanger', c(b.genre)],
    ['Serie', c(b.series) + (c(b.seriesNum) ? ' #' + c(b.seriesNum) : '')],
    ['Forlagets beskrivelse', c(b.desc)],
  ].filter(([, v]) => v).map(([k, v]) => k + ': ' + v).join('\n');
}

// Returnerer { ok, text } eller { ok:false, status, error }. Teksten er det som kommer etter siste verktøykall.
async function askClaudeWithSearch(system, prompt, { maxSearches = 4, effort = 'medium' } = {}) {
  const baseBody = {
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    output_config: { effort },
    system,
    ...(maxSearches > 0 ? { tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: maxSearches }] } : {}),
  };
  const callApi = (messages, withFallback) => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01',
      ...(withFallback ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}),
    },
    body: JSON.stringify({ ...baseBody, messages, ...(withFallback ? { fallbacks: 'default' } : {}) }),
  });
  const messages = [{ role: 'user', content: prompt }];
  let withFallback = true;
  let data;
  const found = [];
  for (let round = 0; round < 3; round++) {
    let response = await callApi(messages, withFallback);
    if (response.status === 400 && withFallback) { withFallback = false; response = await callApi(messages, false); } // fallback-beta ikke tilgjengelig
    data = await response.json();
    if (!response.ok) {
      const error = data.error?.message || 'API error';
      console.error('[claude]', response.status, error);
      // Websøk ikke tilgjengelig for kontoen → prøv uten verktøy i stedet for å feile helt
      if (response.status === 400 && maxSearches > 0 && /web_search|tool/i.test(error)) {
        return askClaudeWithSearch(system, prompt, { maxSearches: 0, effort });
      }
      return { ok: false, status: response.status, error };
    }
    found.push(data.content || []);
    if (data.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: data.content }); // lang søkerunde — la modellen fortsette
  }
  if (data.stop_reason === 'refusal') return { ok: false, status: 502, error: 'AI avslo forespørselen' };
  const blocks = data.content || [];
  let lastTool = -1;
  blocks.forEach((c, i) => { if (c.type !== 'text') lastTool = i; });
  const text = blocks.slice(lastTool + 1).filter(c => c.type === 'text').map(c => c.text).join('').trim();
  if (!text) return { ok: false, status: 500, error: 'Tomt svar' };
  // Sidene søket faktisk fant (kan ligge nøstet)
  const urls = [];
  const walk = v => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') { if (v.type === 'web_search_result' && typeof v.url === 'string') urls.push(v.url); Object.values(v).forEach(walk); }
  };
  walk(found);
  return { ok: true, text, urls: [...new Set(urls)] };
}

// AI-sammendrag av én bok — websøk + metadata så den finner riktig bok (også norske/lite kjente titler)
app.post('/ai-book-summary', requireAuth, costLimiter, async (req, res) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ ok: false, error: 'No API key' });
    const b = req.body || {};
    if (!bookFieldClean(b.title)) return res.status(400).json({ ok: false, error: 'Tittel mangler' });
    const system = 'Du skriver korte bokomtaler for et personlig norsk e-bokbibliotek. Svar alltid på norsk bokmål.';
    const prompt =
      'Skriv et spoilerfritt sammendrag (3–4 setninger) av denne boken:\n\n' + bookFacts(b) + '\n\n' +
      'Finn først ut nøyaktig hvilken bok dette er — bruk websøk hvis du ikke kjenner den godt, og bruk forfatter, ISBN og år ' +
      'til å skille den fra andre bøker med lik eller lignende tittel. Tittelen kan være norsk oversettelse av en utenlandsk bok. ' +
      'Hvis du ikke finner boken sikkert, bygg på forlagets beskrivelse hvis den finnes, ellers svar kun: ' +
      '«Fant ikke nok informasjon om denne boken.» Ikke dikt opp handling. ' +
      'Skriv kun selve sammendraget, uten innledning, overskrift eller kildehenvisninger.';
    const r = await askClaudeWithSearch(system, prompt);
    if (!r.ok) return res.status(r.status).json({ ok: false, error: r.error });
    res.json({ ok: true, text: r.text });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const { fetchCoverImage, coversFromPages } = require('./covers');

// ── Omslagskilder som svarer pålitelig fra server ──
const normTitle = t => String(t || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();

// Nasjonalbiblioteket: har omslag for det meste som er utgitt i Norge (pliktavlevering), skarpe i 600px høyde
async function nbCovers(query, wantTitle) {
  try {
    const r = await fetch('https://api.nb.no/catalog/v1/items?size=6&filter=mediatype:b%C3%B8ker&q=' + encodeURIComponent(query), { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [];
    const j = await r.json();
    const want = wantTitle ? normTitle(wantTitle) : null;
    return (j._embedded?.items || []).map(it => {
      const l = it._links || {};
      const tpl = l.thumbnail_custom?.href;
      const url = tpl ? tpl.replace('{width},{height}', '0,600') : (l.thumbnail_large?.href || null);
      return url && { url, title: it.metadata?.title || '', source: 'Nasjonalbiblioteket' };
    }).filter(c => c && (!want || normTitle(c.title).startsWith(want) || want.startsWith(normTitle(c.title))));
  } catch (_) { return []; }
}

// Google svarer ikke uten nøkkel (kvoten for anonyme er 0). Gratis nøkkel: sett GOOGLE_BOOKS_KEY i Render
async function googleCovers(query) {
  if (!process.env.GOOGLE_BOOKS_KEY) return [];
  try {
    const j = await fetch('https://www.googleapis.com/books/v1/volumes?maxResults=3&q=' + encodeURIComponent(query) + '&key=' + process.env.GOOGLE_BOOKS_KEY, { signal: AbortSignal.timeout(6000) }).then(x => x.json());
    return (j.items || []).map(it => {
      const il = it.volumeInfo?.imageLinks; const t = il?.thumbnail || il?.smallThumbnail;
      return t && { url: t.replace(/^http:/, 'https:').replace(/&zoom=\d+/, '&zoom=1').replace(/&edge=curl/, ''), title: it.volumeInfo?.title || '', source: 'Google Books' };
    }).filter(Boolean);
  } catch (_) { return []; }
}

// AI-cover: Opus finner riktig utgave (ISBN) og boksider med websøk. Bildene hentes fra sidene (og:image, se covers.js)
// og på ISBN fra Cappelen Damm, Nasjonalbiblioteket, Google Books og Open Library. AI-en gjetter aldri bilde-URL-er.
app.post('/ai-cover', requireAuth, costLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    const title = bookFieldClean(b.title);
    if (!title) return res.status(400).json({ ok: false, error: 'Tittel mangler' });
    const author = bookFieldClean(b.author);
    // «Nesbø, Jo» → «Jo Nesbø»; etternavn brukes i søk
    const authorName = author.includes(',') ? author.split(',').map(x => x.trim()).reverse().join(' ') : author;
    const surname = author.includes(',') ? author.split(',')[0].trim() : author.split(' ').pop();
    const cleanIsbn = x => String(x || '').replace(/[^0-9Xx]/g, '');
    const knownIsbn = cleanIsbn(b.isbn);

    // AI-oppslag av ISBN kjører parallelt med de raske kildene
    const aiPromise = process.env.ANTHROPIC_API_KEY ? askClaudeWithSearch(
      'Du hjelper et personlig norsk e-bokbibliotek med å identifisere riktig bokutgave.',
      'Finn ISBN-13 og nettsider for denne boken:\n\n' + bookFacts({ ...b, author: authorName }) + '\n\n' +
      'Bruk websøk (f.eks. norli.no, forlagets side, goodreads.com, booksfromnorway.com, bokelskere.no). Tittelen kan være en norsk oversettelse eller ha skrivefeil. ' +
      'Ta med både e-bok- og papirutgavene på norsk hvis du finner dem, mest sannsynlige først, og originalutgaven sist hvis boken er oversatt. ' +
      'Under pages: inntil 6 adresser til siden for akkurat denne boken (ikke søkesider, serien eller forfatteren), norsk utgave først, helst norli.no og forlaget. ' +
      'Svar KUN med JSON: {"isbn": ["978…"], "title": "riktig tittel", "originalTitle": "…eller null", "pages": ["https://…"]}. ' +
      'Ikke dikt opp ISBN eller adresser. Finner du ingenting, svar {"isbn": [], "pages": []}.',
      { maxSearches: 4, effort: 'low' }
    ) : Promise.resolve({ ok: false, error: 'AI ikke konfigurert' });

    const quick = Promise.all([
      knownIsbn ? nbCovers('isbn:' + knownIsbn) : [],
      nbCovers(title + ' ' + surname, title),
      googleCovers('intitle:' + title + (surname ? ' inauthor:' + surname : '')),
    ]);

    const ai = await aiPromise;
    let aiIsbns = [], originalTitle = null, realTitle = null, pages = [], aiError = null;
    if (ai.ok) {
      try {
        const parsed = JSON.parse((ai.text.match(/\{[\s\S]*\}/) || ['{}'])[0]);
        aiIsbns = (parsed.isbn || []).map(cleanIsbn).filter(x => x.length === 13 || x.length === 10);
        realTitle = typeof parsed.title === 'string' ? parsed.title : null;
        pages = (parsed.pages || []).filter(x => typeof x === 'string');
        originalTitle = typeof parsed.originalTitle === 'string' ? parsed.originalTitle : null;
      } catch (_) { aiError = 'Kunne ikke tolke AI-svaret'; }
    } else aiError = ai.error;
    aiIsbns = [...new Set(aiIsbns.filter(x => x !== knownIsbn))].slice(0, 4);

    const fromPages = await coversFromPages([...pages, ...(ai.urls || [])], {
      titles: [title, realTitle].filter(Boolean), surname, isbns: [knownIsbn, ...aiIsbns].filter(x => x.length >= 10),
    });
    // Cappelen Damm har omslag direkte på ISBN (kvadratisk med ramme; beskjæres i appen)
    const damm = [knownIsbn, ...aiIsbns].filter(x => /^97882(02|04|525)/.test(x))
      .map(i => ({ url: 'https://leselove.no/api/images/products?sku=' + i, source: 'Cappelen Damm', square: true }));

    const byIsbn = await Promise.all(aiIsbns.map(async isbn => [
      ...(await nbCovers('isbn:' + isbn)),
      ...(await googleCovers('isbn:' + isbn)),
      { url: 'https://covers.openlibrary.org/b/isbn/' + isbn + '-L.jpg?default=false', source: 'Open Library' },
    ]));
    const [knownNb, titleNb, titleGoogle] = await quick;
    const extra = originalTitle ? await googleCovers('intitle:' + originalTitle + (surname ? ' inauthor:' + surname : '')) : [];

    // Rekkefølge: kjent ISBN, AI-ens ISBN-er, så tittelsøk
    const candidates = [...fromPages, ...damm, ...knownNb, ...byIsbn.flat(), ...titleNb, ...titleGoogle, ...extra];
    const uniq = [...new Map(candidates.map(c => [c.url, c])).values()].slice(0, 18);
    const images = await Promise.all(uniq.map(async c => ({ ...c, ...(await fetchCoverImage(c.url, c)) })));
    const seen = new Set();
    const covers = images.filter(c => c.data).filter(c => {
      const k = c.data.length + c.data.slice(-64);
      if (seen.has(k)) return false; seen.add(k); return true;
    }).slice(0, 6).map(c => ({ data: c.data, source: c.source, square: !!c.square }));

    console.log('[ai-cover]', JSON.stringify({ title, aiIsbns, aiError, pages: pages.length + (ai.urls || []).length, fromPages: fromPages.length, candidates: uniq.length, covers: covers.length }));
    res.json({ ok: true, covers, isbn: knownIsbn || aiIsbns[0] || null, aiError });
  } catch (err) {
    console.error('[ai-cover]', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// AI chat — streaming versjon (Server-Sent Events) for raskere oppfattet hastighet
app.post('/ai-chat-stream', requireAuth, costLimiter, async (req, res) => {
  try {
    const { systemPrompt, messages } = req.body;
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ ok: false, error: 'No API key' });
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        system: systemPrompt,
        messages,
        stream: true
      })
    });

    if (!upstream.ok) {
      const errBody = await upstream.text().catch(() => '');
      res.write('event: error\ndata: ' + JSON.stringify({ status: upstream.status, body: errBody.slice(0, 500) }) + '\n\n');
      res.end();
      return;
    }

    // upstream.body er Web ReadableStream i Node 18+ — bruk getReader-loop
    const reader = upstream.body.getReader();
    let aborted = false;
    req.on('close', () => { aborted = true; try { reader.cancel(); } catch(_) {} });

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (aborted) break;
        res.write(Buffer.from(value));
        if (typeof res.flush === 'function') res.flush();
      }
    } catch (e) {
      try { res.write('event: error\ndata: ' + JSON.stringify({ error: e.message }) + '\n\n'); } catch(_) {}
    } finally {
      res.end();
    }
  } catch (err) {
    try {
      res.write('event: error\ndata: ' + JSON.stringify({ error: err.message }) + '\n\n');
    } catch(_) {}
    res.end();
  }
});

// ebok.no series proxy (CORS workaround)
app.get('/series-proxy', requireAuth, async (req, res) => {
  const { title, author } = req.query;
  if (!title) return res.json({ ok: false });
  try {
    const q = encodeURIComponent((title + (author ? ' ' + author : '')).slice(0, 80));
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'nb-NO,nb;q=0.9,no;q=0.8',
    };

    // ebok.no book pages: /eboker/<category>/<slug>/ or /lydboker/<category>/<slug>/
    // Use ebok.no without www to skip an HTTP redirect hop
    const searchUrl = `https://ebok.no/search/?q=${q}`;
    const searchHtml = await fetch(searchUrl, { headers, redirect: 'follow' }).then(r => r.text());

    // Map ebok.no URL category slugs → app-genre buckets
    const slugToGenre = (slug) => {
      const s = (slug || '').toLowerCase();
      if (/krim|detektiv|mystikk|whodunit/.test(s)) return 'Krim';
      if (/thriller|spenning|suspense/.test(s))     return 'Thriller';
      if (/science[- ]?fiction|sci[- ]?fi|dystopi/.test(s)) return 'Sci-Fi';
      if (/fantasy|eventyr/.test(s))                return 'Fantasy';
      if (/biografi|memoar|selvbiografi/.test(s))   return 'Biografi';
      if (/humor|satir|komedi/.test(s))             return 'Humor';
      if (/sakprosa|historie|filosofi|samfunn|politikk|religion|psykologi|selvhjelp|kokebok|mat|reise|dokumentar|natur|helse|vitenskap|okonomi|business/.test(s)) return 'Sakprosa';
      if (/roman|skjonn|skjønn|novelle|fortelling|barn|ungdom|kjaerlighet|kjærlighet|romantikk|romanse/.test(s)) return 'Roman';
      return null;
    };

    const linkMatches = [...searchHtml.matchAll(/href="(\/(?:eboker|lydboker)\/([a-z0-9\-]+)\/[a-z0-9\-]+\/)"/gi)];
    const seenPaths = new Set();
    let firstGenre = null;
    for (const lm of linkMatches) {
      const path = lm[1];
      const categorySlug = lm[2];
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);
      if (!firstGenre) firstGenre = slugToGenre(categorySlug);
      if (seenPaths.size > 4) break;

      try {
        const pageHtml = await fetch('https://ebok.no' + path, { headers, redirect: 'follow' }).then(r => r.text());

        // Primary: dataLayer JS object embedded in page (most reliable)
        // Example: dataLayer = [{"author": "...", "series": "Torsdagsmordklubben", ...}];
        let series = null;
        const dlMatch = pageHtml.match(/dataLayer\s*=\s*\[\s*(\{[\s\S]*?\})\s*\]\s*;/);
        if (dlMatch) {
          try {
            const obj = JSON.parse(dlMatch[1]);
            if (obj.series && typeof obj.series === 'string') series = obj.series.trim();
          } catch(e) {}
        }

        // Fallback: parse "Serie" row in book_info table
        if (!series) {
          const seriesMatch =
            pageHtml.match(/<span[^>]*class="[^"]*coltable__th[^"]*"[^>]*>[Ss]erie<\/span>\s*<span[^>]*class="[^"]*coltable__td[^"]*"[^>]*>(?:<a[^>]*>)?([^<]{2,80})/i) ||
            pageHtml.match(/<th[^>]*>[Ss]erie<\/th>\s*<td[^>]*>(?:<a[^>]*>)?([^<]{2,80})/i);
          if (seriesMatch) series = seriesMatch[1].trim();
        }

        if (!series) continue;

        // Series number — only present in some book_info tables
        let seriesNum = null;
        const numMatch =
          pageHtml.match(/<span[^>]*class="[^"]*coltable__th[^"]*"[^>]*>Nummer i serie<\/span>\s*<span[^>]*class="[^"]*coltable__td[^"]*"[^>]*>\s*(\d+)/i) ||
          pageHtml.match(/<th[^>]*>Nummer i serie<\/th>\s*<td[^>]*>\s*(\d+)/i);
        if (numMatch) seriesNum = parseInt(numMatch[1]);

        const pageGenre = slugToGenre(path.split('/')[2]);
        return res.json({ ok: true, series, seriesNum, genre: pageGenre || firstGenre || null });
      } catch(e) { continue; }
    }
    res.json({ ok: true, series: null, genre: firstGenre || null });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// Passkeys (WebAuthn) — rask innlogging ved siden av passord+2FA
require('./passkeys')(app, { requireAuth, authLimiter, loadUser, saveUser, issueSession, primaryHost: PRIMARY_HOST });

// KOReader på Kindle: lesefremdrift og «Send til KOReader» — se koreader.js
const koreader = require('./koreader')(app, { r2, BUCKET, loadUser, saveUser, hashPassword, verifyPassword, getLibrary, putLibrary, requireAuth, loadGuestList, saveGuestList });

// OPDS-katalog for KOReader på Kindle (kun lesing) — se opds.js
require('./opds')(app, { r2, BUCKET, hashPin, loadUser, verifyPassword, loadLibrary, koreader });

const PORT = process.env.PORT || 3000;
// HOST=127.0.0.1 på hjemmeserveren: bare Cloudflare Tunnel på samme maskin slipper inn
app.listen(PORT, process.env.HOST || undefined, () => console.log('Bibliothek server on port ' + PORT));

// Passkeys (WebAuthn/FIDO2) for minebøker.no. Bruker @simplewebauthn/server (velprøvd).
// Passkey er en RASKERE innlogging ved siden av passord+2FA — erstatter dem ikke.
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

const CHALLENGE_MS = 5 * 60 * 1000;
const b64u = buf => Buffer.from(buf).toString('base64url');
const fromB64u = str => new Uint8Array(Buffer.from(str, 'base64url'));

module.exports = function mountPasskeys(app, { requireAuth, authLimiter, loadUser, saveUser, issueSession, primaryHost }) {
  // RP-ID = domenet. På minebøker.no er det punycode-formen xn--minebker-94a.no.
  const rpID = process.env.RP_ID || primaryHost || 'localhost';
  const rpName = 'minebøker.no';
  const expectedOrigin = process.env.RP_ORIGIN || (rpID === 'localhost' ? null : 'https://' + rpID);
  const originOf = req => expectedOrigin || ((req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host);

  const regChallenges = new Map();   // username -> { challenge, expiresAt }
  const loginChallenges = new Map(); // username -> { challenge, expiresAt }
  const put = (m, k, c) => { for (const [kk, v] of m) if (v.expiresAt < Date.now()) m.delete(kk); m.set(k, { challenge: c, expiresAt: Date.now() + CHALLENGE_MS }); };
  const take = (m, k) => { const v = m.get(k); m.delete(k); return v && v.expiresAt >= Date.now() ? v.challenge : null; };

  // ── Registrering (krever innlogging) ──
  app.post('/auth/passkey/register/options', requireAuth, authLimiter, async (req, res) => {
    try {
      const user = await loadUser(req.session.username);
      if (!user) return res.status(404).json({ ok: false, error: 'Bruker ikke funnet' });
      const opts = await generateRegistrationOptions({
        rpName, rpID,
        userName: user.username,
        userID: new TextEncoder().encode(user.username.toLowerCase()),
        attestationType: 'none',
        excludeCredentials: (user.passkeys || []).map(p => ({ id: p.id, transports: p.transports })),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      });
      put(regChallenges, user.username.toLowerCase(), opts.challenge);
      res.json({ ok: true, options: opts });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.post('/auth/passkey/register/verify', requireAuth, authLimiter, async (req, res) => {
    try {
      const user = await loadUser(req.session.username);
      if (!user) return res.status(404).json({ ok: false, error: 'Bruker ikke funnet' });
      const challenge = take(regChallenges, user.username.toLowerCase());
      if (!challenge) return res.status(400).json({ ok: false, error: 'Utløpt — prøv igjen' });
      const v = await verifyRegistrationResponse({
        response: req.body.response,
        expectedChallenge: challenge,
        expectedOrigin: originOf(req),
        expectedRPID: rpID,
        requireUserVerification: false,
      });
      if (!v.verified || !v.registrationInfo) return res.status(400).json({ ok: false, error: 'Kunne ikke bekrefte passkey' });
      const c = v.registrationInfo.credential;
      user.passkeys = user.passkeys || [];
      if (user.passkeys.some(p => p.id === c.id)) return res.status(409).json({ ok: false, error: 'Denne passkey-en er allerede registrert' });
      const name = String(req.body.name || '').trim().slice(0, 40) || 'Passkey';
      user.passkeys.push({ id: c.id, publicKey: b64u(c.publicKey), counter: c.counter || 0, transports: c.transports || [], name, created: new Date().toISOString() });
      await saveUser(user);
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });

  app.get('/auth/passkey/list', requireAuth, async (req, res) => {
    const user = await loadUser(req.session.username);
    res.json({ ok: true, passkeys: (user?.passkeys || []).map(p => ({ id: p.id, name: p.name, created: p.created })) });
  });

  app.delete('/auth/passkey/:id', requireAuth, authLimiter, async (req, res) => {
    try {
      const user = await loadUser(req.session.username);
      if (!user) return res.status(404).json({ ok: false, error: 'Bruker ikke funnet' });
      const before = (user.passkeys || []).length;
      user.passkeys = (user.passkeys || []).filter(p => p.id !== req.params.id);
      if (user.passkeys.length === before) return res.status(404).json({ ok: false, error: 'Fant ikke passkey' });
      await saveUser(user);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // ── Innlogging med passkey (erstatter passord+2FA for dette forsøket) ──
  app.post('/auth/passkey/login/options', authLimiter, async (req, res) => {
    try {
      const username = String(req.body?.username || '').trim();
      const user = username ? await loadUser(username) : null;
      // Svar likt enten brukeren finnes eller ikke (unngå enumerering): alltid utfordring
      const allow = (user?.passkeys || []).map(p => ({ id: p.id, transports: p.transports }));
      const opts = await generateAuthenticationOptions({ rpID, allowCredentials: allow, userVerification: 'preferred' });
      if (user && allow.length) put(loginChallenges, user.username.toLowerCase(), opts.challenge);
      res.json({ ok: true, options: opts });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.post('/auth/passkey/login/verify', authLimiter, async (req, res) => {
    try {
      const username = String(req.body?.username || '').trim();
      const user = username ? await loadUser(username) : null;
      const challenge = user ? take(loginChallenges, user.username.toLowerCase()) : null;
      if (!user || !challenge) return res.status(401).json({ ok: false, error: 'Ugyldig — prøv igjen' });
      const cred = (user.passkeys || []).find(p => p.id === req.body.response?.id);
      if (!cred) return res.status(401).json({ ok: false, error: 'Ukjent passkey' });
      const v = await verifyAuthenticationResponse({
        response: req.body.response,
        expectedChallenge: challenge,
        expectedOrigin: originOf(req),
        expectedRPID: rpID,
        requireUserVerification: false,
        credential: { id: cred.id, publicKey: fromB64u(cred.publicKey), counter: cred.counter, transports: cred.transports },
      });
      if (!v.verified) return res.status(401).json({ ok: false, error: 'Kunne ikke bekrefte passkey' });
      // Oppdater teller (beskytter mot klonede authenticatorer)
      cred.counter = v.authenticationInfo.newCounter;
      await saveUser(user);
      res.json(await issueSession(user));
    } catch (e) { res.status(401).json({ ok: false, error: e.message }); }
  });

  // Finnes det passkeys for dette brukernavnet? (for å vise/ skjule knappen)
  app.get('/auth/passkey/available/:username', async (req, res) => {
    const user = await loadUser(req.params.username);
    res.json({ ok: true, has: !!(user?.passkeys || []).length });
  });
};

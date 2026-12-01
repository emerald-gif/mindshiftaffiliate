// routes/session.js
// Cross-subdomain login relay (mindshiftbooks.shop <-> affiliate.mindshiftbooks.shop).
// Same HMAC-signed `ms_user` cookie, same Domain=.mindshiftbooks.shop, same secret as the
// main service — so a person signed in on either site is silently signed in on the other.
// USER_SESSION_SECRET MUST be identical on both Render services or the cookie won't validate.
const express = require('express');
const crypto = require('crypto');
const { admin, requireUser } = require('../lib/shared');

const router = express.Router();

const USER_SESSION_SECRET = process.env.USER_SESSION_SECRET || (() => {
  const s = crypto.randomBytes(32).toString('hex');
  console.warn('USER_SESSION_SECRET not set — using an ephemeral secret. Set the SAME value as the main service or cross-site login sync will not work.');
  return s;
})();
const USER_SESSION_MAX_AGE = 60 * 60 * 24 * 7; // 7 days, in seconds
const USER_SESSION_COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || '.mindshiftbooks.shop';

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

function mintUserSession(uid) {
  const expiry = Date.now() + USER_SESSION_MAX_AGE * 1000;
  const payload = `user|${uid}|${expiry}`;
  const sig = crypto.createHmac('sha256', USER_SESSION_SECRET).update(payload).digest('hex').slice(0, 32);
  return Buffer.from(`${payload}|${sig}`).toString('base64url');
}

function validateUserSession(token) {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    const parts = decoded.split('|');
    if (parts.length !== 4) return null;
    const [tag, uid, expiryStr, sig] = parts;
    if (tag !== 'user' || !uid) return null;
    const expected = crypto.createHmac('sha256', USER_SESSION_SECRET).update(`${tag}|${uid}|${expiryStr}`).digest('hex').slice(0, 32);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const expiry = Number(expiryStr);
    if (!Number.isFinite(expiry) || Date.now() > expiry) return null;
    return uid;
  } catch { return null; }
}

router.post('/api/session/sync', requireUser, (req, res) => {
  const token = mintUserSession(req.uid);
  res.setHeader('Set-Cookie', `ms_user=${token}; Domain=${USER_SESSION_COOKIE_DOMAIN}; HttpOnly; Secure; SameSite=Lax; Max-Age=${USER_SESSION_MAX_AGE}; Path=/`);
  res.json({ ok: true });
});

router.get('/api/session/status', async (req, res) => {
  const cookies = parseCookies(req);
  const uid = cookies.ms_user && validateUserSession(cookies.ms_user);
  if (!uid) return res.json({ loggedIn: false });
  try {
    const customToken = await admin.auth().createCustomToken(uid);
    return res.json({ loggedIn: true, customToken });
  } catch (err) {
    return res.json({ loggedIn: false });
  }
});

router.post('/api/session/clear', requireUser, async (req, res) => {
  res.setHeader('Set-Cookie', `ms_user=; Domain=${USER_SESSION_COOKIE_DOMAIN}; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Path=/`);
  try { await admin.auth().revokeRefreshTokens(req.uid); } catch (err) {}
  res.json({ ok: true });
});

module.exports = router;

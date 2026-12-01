// lib/admin-auth.js
// Same admin session scheme as the main service (HMAC-signed `ms_admin_d` cookie).
// The main service sets that cookie on Domain=.mindshiftbooks.shop, so this service can
// read it too. ADMIN_SESSION_SECRET and ADMIN_PASSWORD MUST match the main service.
const crypto = require('crypto');

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || null;
const ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || (() => {
  const s = crypto.randomBytes(32).toString('hex');
  console.warn('ADMIN_SESSION_SECRET not set — admin calls from the dashboard will be rejected. Set the SAME value as the main service.');
  return s;
})();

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

function validateAdminSession(token) {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    const parts = decoded.split('|');
    if (parts.length !== 3) return false;
    const [tag, expiryStr, sig] = parts;
    if (tag !== 'admin') return false;
    const expected = crypto.createHmac('sha256', ADMIN_SESSION_SECRET).update(`${tag}|${expiryStr}`).digest('hex').slice(0, 32);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
    const expiry = Number(expiryStr);
    return Number.isFinite(expiry) && Date.now() <= expiry;
  } catch { return false; }
}

function hasValidAdminSession(req) {
  if (!ADMIN_PASSWORD) return false;
  const cookies = parseCookies(req);
  return !!(cookies.ms_admin_d && validateAdminSession(cookies.ms_admin_d));
}

function requireAdminApi(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Admin dashboard not configured.' });
  if (hasValidAdminSession(req)) return next();
  return res.status(401).json({ error: 'Not authenticated' });
}

module.exports = { ADMIN_USER, requireAdminApi };

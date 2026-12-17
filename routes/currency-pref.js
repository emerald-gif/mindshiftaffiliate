// Shared by all three MindShift services (same Firebase project).
//   GET /api/currency/detect  country from the visitor's IP -> suggested currency (no login needed)
//   GET /api/currency/rate    NGN per 1 USD (cached)
//   GET/PUT /api/currency     the signed-in user's explicit override, saved on users/{uid}.currency
// Earnings are always stored in NGN; this only decides what people SEE, and which kind of bank account they get paid into.
const express = require('express');
const { admin, db, requireUser } = require('../lib/shared');
const router = express.Router();

const geoCache = new Map();
function clientIp(req) { return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().replace(/^::ffff:/, ''); }

async function countryOf(req) {
  const h = String(req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || req.headers['x-country-code'] || '').toUpperCase();
  if (/^[A-Z]{2}$/.test(h) && h !== 'XX' && h !== 'T1') return h;
  const ip = clientIp(req);
  if (!ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd)/i.test(ip)) return null;
  if (geoCache.has(ip)) return geoCache.get(ip);
  try {
    const r = await fetch('https://api.country.is/' + encodeURIComponent(ip), { signal: AbortSignal.timeout(2500) });
    const c = r.ok ? String((await r.json()).country || '').toUpperCase() : '';
    const v = /^[A-Z]{2}$/.test(c) ? c : null;
    if (geoCache.size > 5000) geoCache.clear();
    geoCache.set(ip, v);
    return v;
  } catch (e) { return null; }
}

router.get('/api/currency/detect', async (req, res) => {
  const country = await countryOf(req);
  res.set('Cache-Control', 'private, max-age=3600');
  res.json({ country, currency: country ? (country === 'NG' ? 'NGN' : 'USD') : null });
});

let rateCache = { r: 0, t: 0 };
async function getRate() {
  if (rateCache.r && Date.now() - rateCache.t < 6 * 3600 * 1000) return rateCache.r;
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(4000) });
    const n = (await r.json()).rates.NGN;
    if (n > 0) rateCache = { r: n, t: Date.now() };
  } catch (e) { /* keep the last good rate */ }
  return rateCache.r || 1500;
}
router.get('/api/currency/rate', async (req, res) => { res.set('Cache-Control', 'public, max-age=3600'); res.json({ rate: await getRate() }); });

router.get('/api/currency', requireUser, async (req, res) => {
  try { const u = (await db.collection('users').doc(req.uid).get()).data() || {}; res.json({ currency: u.currency === 'NGN' || u.currency === 'USD' ? u.currency : null }); }
  catch (e) { res.status(500).json({ error: 'Could not load your currency.' }); }
});
router.put('/api/currency', express.json({ limit: '2kb' }), requireUser, async (req, res) => {
  const c = (req.body || {}).currency;
  if (c !== 'NGN' && c !== 'USD') return res.status(400).json({ error: 'Choose NGN or USD.' });
  try { await db.collection('users').doc(req.uid).set({ currency: c }, { merge: true }); res.json({ currency: c }); }
  catch (e) { res.status(500).json({ error: 'Could not save your currency.' }); }
});

module.exports = router;
module.exports.getRate = getRate;

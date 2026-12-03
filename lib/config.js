// lib/config.js
// Settings + product catalog for the product-based affiliate model.
//
// The catalog (which books exist, prices, covers) lives in the MAIN service, so we ask it over
// HTTP (GET /api/affiliate/catalog) and cache the answer briefly. That endpoint already applies
// the admin eligibility + commission-rate controls, so "only enabled books appear" is decided in
// exactly one place.
const fetch = require('node-fetch');
const { db, PUBLIC_SITE_URL } = require('./shared');

const MAIN_SITE_URL = (PUBLIC_SITE_URL || 'https://mindshiftbooks.shop').replace(/\/$/, '');

let catalogCache = { at: 0, value: null };
let catalogInflight = null;

async function fetchCatalog() {
  if (catalogInflight) return catalogInflight;
  catalogInflight = (async () => {
    const res = await fetch(`${MAIN_SITE_URL}/api/affiliate/catalog`, { timeout: 15000 });
    if (!res.ok) throw new Error('catalog HTTP ' + res.status);
    const json = await res.json();
    catalogCache = { at: Date.now(), value: json };
    return json;
  })().finally(() => { catalogInflight = null; });
  return catalogInflight;
}

// Stale-while-revalidate: once we have a copy it is returned instantly; if it's older than a minute a
// refresh runs in the background. Only the very first call ever waits on the main site.
async function getCatalog() {
  if (catalogCache.value) {
    if (Date.now() - catalogCache.at > 60 * 1000) fetchCatalog().catch(() => {});
    return catalogCache.value;
  }
  return fetchCatalog();
}

// Warm the copy at boot and keep it (and the main service) awake, so the Products screen never waits on a cold start.
function startCatalogWarmer() {
  fetchCatalog().catch(e => console.warn('[catalog] warm-up failed:', e.message || e));
  setInterval(() => fetchCatalog().catch(() => {}), 4 * 60 * 1000).unref();
}

// Admin view: every eligible-type book INCLUDING ones switched off (not cached; admin screens are rare).
async function getCatalogAll() {
  const res = await fetch(`${MAIN_SITE_URL}/api/affiliate/catalog?all=1`, { timeout: 8000 });
  if (!res.ok) throw new Error('catalog HTTP ' + res.status);
  return res.json();
}

// Same knobs the main service reads (settings/affiliate doc), for display only.
async function getDisplaySettings() {
  let remote = {};
  try {
    const snap = await db.collection('settings').doc('affiliate').get();
    if (snap.exists) remote = snap.data() || {};
  } catch (e) { /* defaults */ }
  const c = await getCatalog().catch(() => null);
  return {
    attributionWindowDays: (c && c.attributionWindowDays) || remote.attributionWindowDays || 30,
    holdDays: (c && c.holdDays) || remote.commissionHoldDays || 7
  };
}

module.exports = { getCatalog, getCatalogAll, startCatalogWarmer, getDisplaySettings, MAIN_SITE_URL };

// routes/product-affiliate.js
// Product-based affiliate API (everything behind the new dashboard):
//   GET  /api/affiliate/products          eligible books (+ the affiliate's link for each, if made)
//   POST /api/affiliate/links             generate (or fetch) the unique link for affiliate + book
//   GET  /api/affiliate/overview          summary, 30-day performance, recent activity
//   GET  /api/affiliate/analytics         clicks / unique visitors / purchases / commission by range + book
//   GET  /api/affiliate/sales             attributed purchases (commission ledger)
//   GET  /api/affiliate/abandoned         attributed checkouts that didn't complete
//   GET  /api/affiliate/wallet            balances + payout threshold
//   GET  /api/affiliate/upcoming-payout   what is expected to become payable
//
// Attribution, commission creation, settlement and refunds happen in the MAIN service
// (server/affiliate-attribution.js); this service only reads that ledger.
//
// Privacy: nothing here returns customer email, phone, name, address or payment details, and the
// raw payment reference is never exposed (it can open the customer's receipt) — sales show a
// short derived id instead.
const express = require('express');
const crypto = require('crypto');
const { admin, db, requireUser, nextMondayISO, AFFILIATE_MIN_PAYOUT } = require('../lib/shared');
const { getCatalog, getDisplaySettings, MAIN_SITE_URL } = require('../lib/config');
const { notify } = require('../lib/notify');

const router = express.Router();
const FieldPath = admin.firestore.FieldPath;
const DAY_MS = 86400000;
const LAGOS_OFFSET_MS = 3600000;
const ABANDONED_AFTER_MS = 60 * 60 * 1000; // a started checkout counts as abandoned after 1 hour

const lagosDay = (ms = Date.now()) => new Date(ms + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
const tsMs = t => (t && t.toMillis ? t.toMillis() : 0);
const tsIso = t => (t && t.toDate ? t.toDate().toISOString() : null);
const clamp0 = n => Math.max(0, Number(n) || 0);

// The dashboard fires several requests at once; share one lookup between them for a few seconds.
const affCache = new Map();
async function loadAffiliate(req, res) {
  if (!db) { res.status(500).json({ error: 'Database unavailable' }); return null; }
  const hit = affCache.get(req.uid);
  if (hit && Date.now() - hit.at < 5000) return hit.promise;
  const promise = (async () => {
    const q = await db.collection('affiliates').where('uid', '==', req.uid).limit(1).get();
    if (q.empty) return null;
    const doc = q.docs[0];
    return { ref: doc.ref, code: doc.id, data: doc.data() };
  })();
  affCache.set(req.uid, { at: Date.now(), promise });
  const me = await promise;
  if (!me) { affCache.delete(req.uid); res.status(404).json({ error: 'You are not registered as an affiliate.' }); return null; }
  return me;
}

function wrap(handler, failMsg) {
  return async (req, res) => {
    try { await handler(req, res); }
    catch (err) {
      console.error(req.method, req.path, 'error', err);
      if (!res.headersSent) res.status(500).json({ error: failMsg });
    }
  };
}

// Newest-first list from a collection whose doc ids start with "<code>_<inverted timestamp>".
async function listByCode(collection, code, limit) {
  const snap = await db.collection(collection)
    .where(FieldPath.documentId(), '>=', code + '_')
    .where(FieldPath.documentId(), '<', code + '_\uf8ff')
    .limit(limit).get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

const SUSPENDED_MSG = 'Your affiliate account is suspended. If you think this is a mistake, contact contact@mindshiftbooks.shop.';
const isSuspended = (a) => (a.status || 'active') !== 'active';

const STATUS_LABEL = { pending: 'Pending', confirmed: 'Confirmed', cancelled: 'Cancelled', refunded: 'Refunded' };
function saleDto(c) {
  return {
    id: c.id,
    productId: c.productId,
    book: c.bookTitle || c.productId,
    date: tsIso(c.createdAt),
    reference: 'MS-' + crypto.createHash('sha1').update(String(c.orderReference || c.id)).digest('hex').slice(0, 8).toUpperCase(),
    saleAmount: c.saleAmount || 0,
    rate: c.rate || 0,
    commission: c.amount || 0,
    status: STATUS_LABEL[c.status] || 'Pending',
    availableOn: c.status === 'pending' ? tsIso(c.availableAt) : null,
    _raw: c
  };
}
const stripRaw = ({ _raw, ...rest }) => rest;

const PAYOUT_STATUS = { pending: 'Processing', processing: 'Processing', paid: 'Completed', completed: 'Completed', failed: 'Failed', reversed: 'Reversed' };
function payoutDto(id, p) {
  const bank = p.bank && p.bank.bankName ? p.bank.bankName : null;
  return {
    id,
    reference: 'PO-' + String(id).slice(0, 8).toUpperCase(),
    amount: p.amount || 0,
    method: bank ? `Bank transfer · ${bank}` : 'Bank transfer',
    status: PAYOUT_STATUS[p.status || 'pending'] || 'Processing',
    createdAt: tsIso(p.createdAt),
    paidAt: tsIso(p.paidAt)
  };
}
async function listPayouts(code, limit = 100) {
  const snap = await db.collection('payouts').where('affiliateCode', '==', code).limit(300).get().catch(() => null);
  if (!snap) return [];
  return snap.docs
    .map(d => ({ sort: tsMs(d.data().createdAt), dto: payoutDto(d.id, d.data()) }))
    .sort((a, b) => b.sort - a.sort).slice(0, limit).map(x => x.dto);
}

function walletOf(a) {
  const earned = Number(a.earned) || 0;
  const paidOut = Number(a.paidOut) || 0;
  const queued = clamp0(a.pendingPayout);
  const pendingCommission = clamp0(a.pendingCommission);
  const available = Math.max(0, earned - paidOut - queued);
  return {
    availableBalance: available,
    pendingCommission,
    totalEarned: earned,
    totalPaidOut: paidOut,
    queuedPayout: queued,
    minPayout: AFFILIATE_MIN_PAYOUT,
    remainingToMinimum: Math.max(0, AFFILIATE_MIN_PAYOUT - available),
    nextPayoutDate: nextMondayISO()
  };
}

// ── Per-day analytics ──────────────────────────────────────────────────────
function resolveRange(q, affiliateCreatedMs) {
  const key = String(q.range || '30d');
  const today = lagosDay();
  const dayMs = d => Date.parse(d + 'T00:00:00Z');
  const addDays = (d, n) => new Date(dayMs(d) + n * DAY_MS).toISOString().slice(0, 10);
  let from, to = today;
  if (key === '7d') from = addDays(today, -6);
  else if (key === '90d') from = addDays(today, -89);
  else if (key === 'all') from = lagosDay(affiliateCreatedMs || Date.now() - 365 * DAY_MS);
  else if (key === 'custom') {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    if (!re.test(q.from || '') || !re.test(q.to || '')) return { error: 'Pick a start and end date.' };
    from = q.from; to = q.to;
    if (from > to) return { error: 'The start date must be before the end date.' };
    if (to > today) to = today;
  } else { from = addDays(today, -29); }
  const span = Math.round((dayMs(to) - dayMs(from)) / DAY_MS) + 1;
  if (span > 731) { from = addDays(to, -730); }
  return { key: ['7d', '30d', '90d', 'all', 'custom'].includes(key) ? key : '30d', from, to, addDays, dayMs };
}

async function aggregate(code, range) {
  const snap = await db.collection('affiliateDaily')
    .where(FieldPath.documentId(), '>=', `${code}_${range.from}`)
    .where(FieldPath.documentId(), '<=', `${code}_${range.to}`).get();
  const byDay = {};
  const byProduct = {};
  const totals = { clicks: 0, uniques: 0, sales: 0, commission: 0 };
  snap.forEach(d => {
    const x = d.data();
    const day = x.date || d.id.slice(code.length + 1);
    const row = byDay[day] || (byDay[day] = { clicks: 0, uniques: 0, sales: 0, commission: 0 });
    Object.entries(x.byProduct || {}).forEach(([pid, v]) => {
      const clicks = clamp0(v.clicks), uniques = clamp0(v.uniques);
      const sales = Math.max(0, Number(v.sales) || 0), commission = Math.max(0, Number(v.commission) || 0);
      row.clicks += clicks; row.uniques += uniques; row.sales += sales; row.commission += commission;
      const p = byProduct[pid] || (byProduct[pid] = { clicks: 0, uniques: 0, sales: 0, commission: 0 });
      p.clicks += clicks; p.uniques += uniques; p.sales += sales; p.commission += commission;
      totals.clicks += clicks; totals.uniques += uniques; totals.sales += sales; totals.commission += commission;
    });
  });
  const series = [];
  for (let d = range.from; d <= range.to; d = range.addDays(d, 1)) {
    const r = byDay[d] || { clicks: 0, uniques: 0, sales: 0, commission: 0 };
    series.push({ d, clicks: r.clicks, sales: r.sales, commission: r.commission });
  }
  return { totals, byProduct, series };
}

const rate = (sales, clicks) => (clicks > 0 ? Math.min(100, Math.round((sales / clicks) * 1000) / 10) : 0);

// ── Products ───────────────────────────────────────────────────────────────
// Invitations: an author can invite one specific affiliate (by account email) to promote a book on special terms.
// No email is sent — the invite simply appears on that affiliate's Products screen (Accept / Decline).
const normEmail = e => String(e || '').trim().toLowerCase();
async function loadInvites(me, req) {
  const emails = [...new Set([normEmail(me.data.email), normEmail(req.userEmail)].filter(Boolean))];
  const out = [];
  for (const em of emails) {
    const snap = await db.collection('affiliateInvites').where('email', '==', em).limit(100).get();
    snap.forEach(d => { if (!out.some(x => x.id === d.id)) out.push({ id: d.id, ...d.data() }); });
  }
  return out.filter(i => ['pending', 'accepted'].includes(i.status));
}
async function bookForInvite(i) {
  const snap = await db.collection('authorBooks').doc(i.productId).get();
  if (!snap.exists) return null;
  const b = snap.data();
  if (b.status !== 'published') return null;
  const price = Math.round(Number(b.priceNGN) || 0);
  return {
    id: snap.id, title: b.title, author: b.authorName || 'MindShift Publishing', category: b.categoryLabel || 'Books',
    priceNGN: price, coverUrl: b.coverUrl || null, bookUrl: `${MAIN_SITE_URL}/review?id=${encodeURIComponent(snap.id)}`,
    commissionRate: i.commissionRate, commissionPerSale: Math.round(price * i.commissionRate)
  };
}

router.get('/api/affiliate/products', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  const [catalog, links, invitesRaw] = await Promise.all([
    getCatalog(), db.collection('affiliateLinks').where('affiliateCode', '==', me.code).get(), loadInvites(me, req)
  ]);
  const byProduct = {};
  links.forEach(d => { byProduct[d.data().productId] = { linkId: d.id, ...d.data() }; });
  const suspended = isSuspended(me.data);
  const acceptedBy = {};
  const pending = [];
  const invitedOnly = [];
  for (const i of invitesRaw) {
    const book = await bookForInvite(i);
    if (!book) continue;
    if (i.status === 'accepted' && i.affiliateCode === me.code) {
      acceptedBy[i.productId] = i;
      if (!(catalog.products || []).some(p => p.id === i.productId)) invitedOnly.push(book);
    } else if (i.status === 'pending') {
      pending.push({ id: i.id, authorName: i.authorName || book.author, createdAt: tsIso(i.createdAt), book });
    }
  }
  const shape = (p) => {
    const l = byProduct[p.id], inv = acceptedBy[p.id];
    const rateOverride = inv ? { commissionRate: inv.commissionRate, commissionPerSale: Math.round(p.priceNGN * inv.commissionRate) } : {};
    return { ...p, ...rateOverride, invited: !!inv, link: l && !suspended ? linkUrl(p.id, l.linkId) : null, linkId: l && !suspended ? l.linkId : null, clicks: l ? l.clicks || 0 : 0, sales: l ? l.sales || 0 : 0 };
  };
  res.json({
    suspended,
    attributionWindowDays: catalog.attributionWindowDays,
    invites: pending,
    products: (catalog.products || []).concat(invitedOnly).map(shape)
  });
}, 'Could not load the books right now. Please try again.'));

function linkUrl(productId, linkId) {
  return `${MAIN_SITE_URL}/review?id=${encodeURIComponent(productId)}&aff=${encodeURIComponent(linkId)}`;
}
// Deterministic: the same affiliate + book always map to the same link id (so generating twice is harmless).
function makeLinkId(code, productId) {
  return crypto.createHash('sha256').update(`${code}|${productId}`).digest('base64url').replace(/[-_]/g, '').slice(0, 10);
}
// Creates the affiliate's link for a book (or returns the existing one). With an accepted invite the link
// carries `inviteId`, which is what makes the special commission apply to its sales.
async function ensureLink(me, uid, productId, inviteId) {
  const linkId = makeLinkId(me.code, productId);
  const linkRef = db.collection('affiliateLinks').doc(linkId);
  try {
    await linkRef.create({
      linkId, affiliateCode: me.code, uid, productId, ...(inviteId ? { inviteId } : {}),
      clicks: 0, sales: 0, createdAt: admin.firestore.Timestamp.now()
    });
  } catch (e) {
    if (!(e.code === 6 || /already exists/i.test(e.message || ''))) throw e;
    if (inviteId) await linkRef.update({ inviteId });
  }
  return linkId;
}

router.post('/api/affiliate/links', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  if (isSuspended(me.data)) return res.status(403).json({ code: 'suspended', error: SUSPENDED_MSG });
  const productId = String((req.body && req.body.productId) || '').trim();
  const catalog = await getCatalog();
  let product = (catalog.products || []).find(p => p.id === productId);
  let inviteId = null;
  const inv = (await loadInvites(me, req)).find(i => i.productId === productId && i.status === 'accepted' && i.affiliateCode === me.code);
  if (inv) { inviteId = inv.id; product = (await bookForInvite(inv)) || product; }
  if (!product) return res.status(400).json({ error: 'That book is not available for affiliate promotion.' });
  const linkId = await ensureLink(me, req.uid, productId, inviteId);
  res.json({ linkId, productId, url: linkUrl(productId, linkId), product });
}, 'Could not create your link. Please try again.'));

// Accept / decline an invitation. Needs a verified email, since the invite is addressed to that email.
async function answerInvite(req, res, accept) {
  const me = await loadAffiliate(req, res); if (!me) return;
  if (isSuspended(me.data)) return res.status(403).json({ code: 'suspended', error: SUSPENDED_MSG });
  if (!req.emailVerified) return res.status(403).json({ error: 'Verify your email address first, then try again.' });
  const ref = db.collection('affiliateInvites').doc(String(req.params.id || ''));
  const snap = await ref.get();
  const i = snap.exists ? snap.data() : null;
  const mine = i && [normEmail(me.data.email), normEmail(req.userEmail)].includes(i.email);
  if (!mine || i.status !== 'pending') return res.status(404).json({ error: 'This invitation is no longer available.' });
  if (!accept) {
    await ref.update({ status: 'declined', respondedAt: admin.firestore.Timestamp.now() });
    if (i.authorUid) notify({ uid: i.authorUid, app: 'author', kind: 'invite', title: 'Invitation declined', body: `${i.email} declined your invitation for “${i.bookTitle}”.`, link: '#affiliate/invite' });
    return res.json({ ok: true });
  }
  const book = await bookForInvite(i);
  if (!book) return res.status(410).json({ error: 'This book is no longer available.' });
  await ref.update({ status: 'accepted', affiliateCode: me.code, acceptedAt: admin.firestore.Timestamp.now() });
  const linkId = await ensureLink(me, req.uid, i.productId, ref.id);
  if (i.authorUid) notify({ uid: i.authorUid, app: 'author', kind: 'invite', title: 'Invitation accepted', body: `${i.email} accepted your invitation for “${i.bookTitle}” at ${Math.round(i.commissionRate * 1000) / 10}%.`, link: '#affiliate/invite' });
  res.json({ ok: true, productId: i.productId, linkId, url: linkUrl(i.productId, linkId) });
}
router.post('/api/affiliate/invites/:id/accept', requireUser, wrap((req, res) => answerInvite(req, res, true), 'Could not accept the invitation.'));
router.post('/api/affiliate/invites/:id/decline', requireUser, wrap((req, res) => answerInvite(req, res, false), 'Could not decline the invitation.'));

// ── Analytics ──────────────────────────────────────────────────────────────
router.get('/api/affiliate/analytics', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  const range = resolveRange(req.query, tsMs(me.data.createdAt));
  if (range.error) return res.status(400).json({ error: range.error });
  const [{ totals, byProduct, series }, catalog] = await Promise.all([
    aggregate(me.code, range), getCatalog().catch(() => ({ products: [] }))
  ]);
  const meta = {};
  (catalog.products || []).forEach(p => { meta[p.id] = p; });
  const products = Object.entries(byProduct)
    .map(([pid, v]) => ({
      productId: pid,
      title: (meta[pid] && meta[pid].title) || pid,
      coverUrl: (meta[pid] && meta[pid].coverUrl) || null,
      clicks: v.clicks, sales: v.sales, earnings: v.commission
    }))
    .filter(p => p.clicks || p.sales || p.earnings)
    .sort((a, b) => b.earnings - a.earnings || b.sales - a.sales || b.clicks - a.clicks);
  res.json({
    range: { key: range.key, from: range.from, to: range.to },
    metrics: {
      totalClicks: totals.clicks,
      uniqueVisitors: totals.uniques,
      bookPurchases: totals.sales,
      conversionRate: rate(totals.sales, totals.clicks),
      totalCommission: totals.commission,
      avgCommissionPerSale: totals.sales > 0 ? Math.round(totals.commission / totals.sales) : 0
    },
    series, products
  });
}, 'Could not load your analytics. Please try again.'));

// ── Sales ──────────────────────────────────────────────────────────────────
router.get('/api/affiliate/sales', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  const rows = (await listByCode('affiliateCommissions', me.code, 100)).map(saleDto).map(stripRaw);
  res.json({ sales: rows });
}, 'Could not load your sales. Please try again.'));

router.get('/api/affiliate/abandoned', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  const rows = await listByCode('affiliateCheckouts', me.code, 150);
  const catalog = await getCatalog().catch(() => ({ products: [] }));
  const meta = {}; (catalog.products || []).forEach(p => { meta[p.id] = p; });
  const out = rows
    .filter(r => r.status === 'started')
    .map(r => ({
      id: r.id,
      productId: r.productId,
      product: (meta[r.productId] && meta[r.productId].title) || r.productId,
      startedAt: tsIso(r.startedAt),
      amount: r.amount || 0,
      status: Date.now() - tsMs(r.startedAt) >= ABANDONED_AFTER_MS ? 'Abandoned' : 'In progress'
    }))
    .slice(0, 100);
  res.json({ checkouts: out });
}, 'Could not load abandoned checkouts. Please try again.'));

// ── Overview ───────────────────────────────────────────────────────────────
router.get('/api/affiliate/overview', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  const a = me.data;
  const range = resolveRange({ range: '30d' });
  const [agg, ledger, payouts] = await Promise.all([
    aggregate(me.code, range),
    listByCode('affiliateCommissions', me.code, 20),
    listPayouts(me.code, 5)
  ]);
  const w = walletOf(a);
  const sales = ledger.map(saleDto);

  // "Commission activity": one event per state change, newest first.
  const events = [];
  ledger.forEach(c => {
    events.push({ at: tsMs(c.createdAt), kind: 'pending', book: c.bookTitle || c.productId, amount: c.amount || 0 });
    if (c.confirmedAt) events.push({ at: tsMs(c.confirmedAt), kind: 'confirmed', book: c.bookTitle || c.productId, amount: c.amount || 0 });
    if (c.reversedAt) events.push({ at: tsMs(c.reversedAt), kind: c.status, book: c.bookTitle || c.productId, amount: c.amount || 0 });
  });
  events.sort((x, y) => y.at - x.at);

  const legacy = a.legacySnapshot || null;
  res.json({
    name: a.name || '',
    summary: {
      availableBalance: w.availableBalance,
      totalEarnings: w.totalEarned,
      totalSales: Number(a.sales) || 0,
      totalPaidOut: w.totalPaidOut,
      pendingCommission: w.pendingCommission
    },
    performance: {
      periodDays: 30,
      totalClicks: agg.totals.clicks,
      bookPurchases: agg.totals.sales,
      conversionRate: rate(agg.totals.sales, agg.totals.clicks),
      series: agg.series
    },
    activity: {
      recentSales: sales.slice(0, 5).map(stripRaw),
      recentCommission: events.slice(0, 5).map(e => ({ ...e, at: new Date(e.at).toISOString() })),
      recentPayouts: payouts
    },
    legacy: legacy ? { earned: legacy.earned || 0, sales: legacy.sales || 0, paidOut: legacy.paidOut || 0 } : null
  });
}, 'Could not load your dashboard. Please try again.'));

// ── Wallet / payouts ───────────────────────────────────────────────────────
router.get('/api/affiliate/payouts', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  res.json({ payouts: await listPayouts(me.code, 100) });
}, 'Could not load your payout history. Please try again.'));

router.get('/api/affiliate/wallet', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  res.json({ wallet: walletOf(me.data), hasBank: !!(me.data.bank && me.data.bank.accountNumber) });
}, 'Could not load your wallet. Please try again.'));

router.get('/api/affiliate/upcoming-payout', requireUser, wrap(async (req, res) => {
  const me = await loadAffiliate(req, res); if (!me) return;
  const w = walletOf(me.data);
  const [ledger, settings] = await Promise.all([listByCode('affiliateCommissions', me.code, 100), getDisplaySettings()]);
  const pendingItems = ledger.filter(c => c.status === 'pending').slice(0, 50).map(c => ({
    book: c.bookTitle || c.productId, amount: c.amount || 0, availableOn: tsIso(c.availableAt)
  }));
  const reaches = w.availableBalance >= AFFILIATE_MIN_PAYOUT;
  res.json({
    nextPayoutDate: w.nextPayoutDate,
    minPayout: w.minPayout,
    nextPayoutAmount: reaches ? w.availableBalance : 0,
    confirmedCommissions: w.availableBalance,
    pendingCommissions: w.pendingCommission,
    queuedPayout: w.queuedPayout,
    payoutAmount: reaches ? w.availableBalance : 0,
    progress: Math.min(1, w.availableBalance / w.minPayout),
    remainingToMinimum: w.remainingToMinimum,
    holdDays: settings.holdDays,
    pendingItems
  });
}, 'Could not load your upcoming payout. Please try again.'));

// Public (no sign-in): books + commission info for the landing page's book grid and earnings calculator.
router.get('/api/affiliate/public-catalog', async (req, res) => {
  try {
    const c = await getCatalog();
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ products: c.products || [], attributionWindowDays: c.attributionWindowDays, holdDays: c.holdDays });
  } catch (e) {
    res.status(503).json({ error: 'Book details are unavailable right now.' });
  }
});

module.exports = router;
module.exports.helpers = { resolveRange, aggregate, lagosDay, tsIso, tsMs };

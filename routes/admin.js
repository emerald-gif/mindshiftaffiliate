// routes/admin.js
// Admin-only affiliate tools, moved from the main service: Affiliates tab data, payouts
// (list / generate / mark paid), affiliate broadcast (image upload / test / send) and the promo kit.
// Called by the main admin dashboard (mindshiftbooks.shop/admin) cross-origin, using the shared
// `ms_admin` cookie — hence the CORS block below, locked to the main site's origins.
const express = require('express');
const fetch = require('node-fetch');
const {
  admin, db,
  BREVO_API_KEY, BREVO_SENDER_NAME, BREVO_SENDER_EMAIL, PUBLIC_SITE_URL,
  extractImageBuffer, uploadBannerImageToCloudinary
} = require('../lib/shared');
const { ADMIN_USER, requireAdminApi } = require('../lib/admin-auth');
const { generateWeeklyPayouts } = require('../lib/payouts');

const router = express.Router();

const BREVO_AFFILIATE_BROADCAST_TEMPLATE_ID = Number(process.env.BREVO_AFFILIATE_BROADCAST_TEMPLATE_ID || 5); // one template for every affiliate announcement
const BREVO_PROMO_KIT_TEMPLATE_ID = 6; // fixed-content promo kit email — matches Brevo template #6

// Short-lived read cache for the Affiliates tab (3 min). Lives in this process only.
const _adminReadCache = new Map();
async function cachedAdminRead(key, ttlMs, fetcher) {
  const hit = _adminReadCache.get(key);
  const now = Date.now();
  if (hit && hit.expiresAt > now) return hit.data;
  try {
    const data = await fetcher();
    _adminReadCache.set(key, { data, expiresAt: now + ttlMs });
    return data;
  } catch (err) {
    if (hit) {
      console.error(`cachedAdminRead(${key}) failed, serving stale cache:`, err.message || err);
      return hit.data;
    }
    throw err;
  }
}

// CORS: only the main site's admin dashboard may call these, with its cookie.
const ALLOWED_ORIGINS = new Set([
  'https://mindshiftbooks.shop',
  'https://www.mindshiftbooks.shop'
]);
router.use('/api/admin', (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
router.use('/api/admin', requireAdminApi);

// The banner upload carries a base64 image, so it gets a bigger body limit than the global one.
// (server.js skips the global JSON parser for this one path.)
router.use('/api/admin/affiliate-broadcast/upload-image', express.json({ limit: '8mb' }));

// ---------------- email helpers ----------------
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Plain textarea text -> safe paragraph HTML for the template's bodyHtml
// slot. A blank line starts a new paragraph; single line breaks become <br>.
function textToParagraphs(text) {
  return String(text || '')
    .split(/\n\s*\n/)
    .map(block => block.trim())
    .filter(Boolean)
    .map(block => `<p style="margin:0 0 14px;">${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

// Sends the broadcast to one affiliate. `content` is the shared payload
// built once per broadcast; affiliateName/affiliateLink are per-recipient.
async function sendAffiliateBroadcastEmail(affiliate, content) {
  if (!BREVO_API_KEY || !affiliate.email) return { ok: false, error: 'Missing Brevo API key or recipient email.' };
  try {
    const emailRes = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': BREVO_API_KEY,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL },
        to: [{ email: affiliate.email, name: affiliate.name || undefined }],
        templateId: BREVO_AFFILIATE_BROADCAST_TEMPLATE_ID,
        params: {
          affiliateName: affiliate.name || 'there',
          affiliateLink: `${PUBLIC_SITE_URL}/?ref=${affiliate.code}`,
          ...content
        }
      })
    });
    if (!emailRes.ok) {
      const txt = await emailRes.text().catch(() => null);
      return { ok: false, error: `Brevo ${emailRes.status}: ${(txt || '').slice(0, 160)}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e.message || String(e)).slice(0, 160) };
  }
}

// ---------------- Affiliate promo kit (fixed-content asset drops) ----------------
// Unlike the generic broadcast above, a promo kit's content (copy angles,
// slide links) is fixed per campaign and lives in the Brevo template itself
// (template 6 — see promo-kit-template-6.html). Only per-recipient fields
// (name, tracking link, the 9 slide URLs which are the same for everyone
// but kept as params so they're easy to swap for the next campaign) are
// sent here.
const PROMO_KIT_ASSET_URLS = [
  'https://drive.google.com/file/d/1rU-eKj3uxqmdqfI8GmfVgC9OD9eU_xU3/view?usp=drivesdk',
  'https://drive.google.com/file/d/1ImSBSBHG8g4TCM0ZfZ4YQI1c06xsC5tq/view?usp=drivesdk',
  'https://drive.google.com/file/d/1bhjxpJq8x_I16AhzqNGLLozdvTNseQqA/view?usp=drivesdk',
  'https://drive.google.com/file/d/1E0--UVKC4Oq6U6Qs5HDUr2xd2wRufrIv/view?usp=drivesdk',
  'https://drive.google.com/file/d/1_VNJBeOnLlWQQsfLoixk25Mct7b4FoKq/view?usp=drivesdk',
  'https://drive.google.com/file/d/1vF3NlmbCj32H_pPEiqeMnHIVwz1v6J53/view?usp=drivesdk',
  'https://drive.google.com/file/d/1JVByoKIfsX7jVE-G2_5cgnEvFJQSkncH/view?usp=drivesdk',
  'https://drive.google.com/file/d/1ISp1dZZbf9KSvc5QA2ZQb4bXo5m1L6if/view?usp=drivesdk',
  'https://drive.google.com/file/d/16rWME3D8ULaVqZpT1fW6d5S3FBh4ycdH/view?usp=drivesdk'
];

async function sendAffiliatePromoKitEmail(affiliate) {
  if (!BREVO_API_KEY || !affiliate.email) return { ok: false, error: 'Missing Brevo API key or recipient email.' };
  try {
    const assetParams = {};
    PROMO_KIT_ASSET_URLS.forEach((url, i) => { assetParams[`asset${i + 1}Url`] = url; });
    const emailRes = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': BREVO_API_KEY,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL },
        to: [{ email: affiliate.email, name: affiliate.name || undefined }],
        templateId: BREVO_PROMO_KIT_TEMPLATE_ID,
        params: {
          name: affiliate.name || 'there',
          affiliateLink: `${PUBLIC_SITE_URL}/?ref=${affiliate.code}`,
          ...assetParams
        }
      })
    });
    if (!emailRes.ok) {
      const txt = await emailRes.text().catch(() => null);
      return { ok: false, error: `Brevo ${emailRes.status}: ${(txt || '').slice(0, 160)}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e.message || String(e)).slice(0, 160) };
  }
}

// Validates the admin's form input and shapes it into the params object
// every recipient's email will share. Returns { error } if invalid.
function buildBroadcastContent(body) {
  body = body || {};
  const headline = String(body.headline || '').trim().slice(0, 200);
  const bodyText = String(body.bodyText || '').trim().slice(0, 4000);
  if (!headline) return { error: 'Headline is required.' };
  if (!bodyText) return { error: 'Message is required.' };

  const clean = (v, max) => { const s = String(v || '').trim().slice(0, max); return s || undefined; };
  const content = {
    headline,
    bodyHtml: textToParagraphs(bodyText),
    accentColor: /^#[0-9a-fA-F]{6}$/.test(body.accentColor || '') ? body.accentColor : '#e60023',
    bannerImageUrl: clean(body.bannerImageUrl, 500), // hosted Cloudinary https:// link, set via the upload-image endpoint
    bannerImageAlt: clean(body.bannerImageAlt, 200),
    ctaText: clean(body.ctaText, 60),
    ctaLink: clean(body.ctaLink, 500),
    captionText: clean(body.captionText, 2000),
    asset1Label: clean(body.asset1Label, 60),
    asset1Url: clean(body.asset1Url, 500),
    asset2Label: clean(body.asset2Label, 60),
    asset2Url: clean(body.asset2Url, 500),
    asset3Label: clean(body.asset3Label, 60),
    asset3Url: clean(body.asset3Url, 500)
  };
  // A CTA button needs both a label and a link, or neither.
  if (content.ctaText && !content.ctaLink) return { error: 'Add a link for the CTA button, or clear the CTA text.' };
  return { content };
}

// GET /api/admin/affiliates — every affiliate, most-earned first, for the
// admin dashboard's Affiliates tab.
router.get('/api/admin/affiliates', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database unavailable' });
    // Full-collection read, growing toward 1,000+ affiliates — cache it
    // (short TTL since clicks/sales/payouts change during the day) instead
    // of re-reading every single affiliate doc on every dashboard/payout
    // page load.
    const affiliates = await cachedAdminRead('affiliates:all', 3 * 60 * 1000, async () => {
      const snap = await db.collection('affiliates').get();
      return snap.docs.map(d => {
        const a = d.data();
        const pendingPayout = a.pendingPayout || 0;
        return {
          code: d.id,
          name: a.name, email: a.email, phone: a.phone, platform: a.platform, handle: a.handle,
          status: a.status || 'active', broadcastOptOut: !!a.broadcastOptOut,
          bank: a.bank || null,
          clicks: a.clicks || 0, signups: a.signups || 0, sales: a.sales || 0,
          earned: a.earned || 0, paidOut: a.paidOut || 0, pendingPayout,
          outstanding: Math.max(0, (a.earned || 0) - (a.paidOut || 0)),
          availableBalance: Math.max(0, (a.earned || 0) - (a.paidOut || 0) - pendingPayout),
          createdAt: a.createdAt ? (a.createdAt.toDate ? a.createdAt.toDate().toISOString() : a.createdAt) : null
        };
      }).sort((a, b) => b.outstanding - a.outstanding);
    });
    return res.json({ affiliates });
  } catch (err) {
    console.error('/api/admin/affiliates error', err);
    return res.status(500).json({ error: 'Could not load affiliates' });
  }
});

router.get('/api/admin/payouts', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database unavailable' });
    const status = String(req.query.status || 'pending');
    // Sorted in JS rather than orderBy()+where() on different fields, so
    // this never needs a manually-created Firestore composite index.
    const snap = await db.collection('payouts').orderBy('createdAt', 'desc').limit(300).get();
    const filteredDocs = status === 'all' ? snap.docs : snap.docs.filter(d => (d.data().status || 'pending') === status);
    const payouts = filteredDocs.map(d => {
      const p = d.data();
      return {
        id: d.id,
        affiliateCode: p.affiliateCode,
        affiliateName: p.affiliateName,
        amount: p.amount || 0,
        bank: p.bank || null,
        status: p.status || 'pending',
        createdAt: p.createdAt ? (p.createdAt.toDate ? p.createdAt.toDate().toISOString() : p.createdAt) : null,
        paidAt: p.paidAt ? (p.paidAt.toDate ? p.paidAt.toDate().toISOString() : p.paidAt) : null,
        processedBy: p.processedBy || null
      };
    });
    return res.json({ payouts });
  } catch (err) {
    console.error('/api/admin/payouts error', err);
    return res.status(500).json({ error: 'Could not load payouts' });
  }
});

// POST /api/admin/payouts/generate — manually trigger this week's batch
// (the Monday check also runs this automatically; this is a fallback for
// when the server was asleep/restarting right at the scheduled time).
router.post('/api/admin/payouts/generate', async (req, res) => {
  try {
    const result = await generateWeeklyPayouts();
    return res.json({ ok: true, ...result });
  } catch (err) {
    console.error('/api/admin/payouts/generate error', err);
    return res.status(500).json({ error: 'Could not generate payouts' });
  }
});

// POST /api/admin/payouts/:id/mark-paid — call this ONLY after the admin
// has actually sent the bank transfer. Moves the payout from pending to
// paid, stamps who processed it and when, and settles the affiliate's
// balance: paidOut goes up, pendingPayout comes back down by the same
// amount, so the money isn't counted as "owed" anymore anywhere.
router.post('/api/admin/payouts/:id/mark-paid', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database unavailable' });
    const id = String(req.params.id || '');
    const ref = db.collection('payouts').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Payout not found' });
    const p = doc.data();
    if (p.status === 'paid') return res.json({ ok: true, alreadyPaid: true });

    const paidAt = admin.firestore.Timestamp.now();
    await ref.update({ status: 'paid', paidAt, processedBy: ADMIN_USER });
    await db.collection('affiliates').doc(p.affiliateCode).update({
      paidOut: admin.firestore.FieldValue.increment(p.amount || 0),
      pendingPayout: admin.firestore.FieldValue.increment(-(p.amount || 0))
    });
    _adminReadCache.delete('affiliates:all'); // admin just paid someone — next Affiliates tab load should show the real balance
    return res.json({ ok: true, paidAt: paidAt.toDate().toISOString(), processedBy: ADMIN_USER });
  } catch (err) {
    console.error('/api/admin/payouts/:id/mark-paid error', err);
    return res.status(500).json({ error: 'Could not update payout status' });
  }
});

// POST /api/admin/affiliate-broadcast/upload-image — takes the banner image
// the dashboard just read locally as a base64 data URI, hosts it on
// Cloudinary, and hands back a real https:// URL. This is what makes the
// image actually render (and be downloadable/long-press-savable) in the
// sent email — a data: URI embedded straight in the HTML gets stripped by
// Gmail and most other mail clients.
router.post('/api/admin/affiliate-broadcast/upload-image', async (req, res) => {
  try {
    const dataUrl = String((req.body && req.body.imageDataUrl) || '');
    if (!extractImageBuffer(dataUrl)) {
      return res.status(400).json({ error: 'Expected a JPG, PNG, WEBP, or GIF image.' });
    }
    const result = await uploadBannerImageToCloudinary(dataUrl);
    if (!result.ok) return res.status(502).json({ error: result.error || 'Upload failed.' });
    return res.json({ ok: true, url: result.url });
  } catch (err) {
    console.error('/api/admin/affiliate-broadcast/upload-image error', err);
    return res.status(500).json({ error: 'Could not upload image' });
  }
});

// POST /api/admin/affiliate-broadcast/test — sends the composed email to a
// single inbox (defaults to the store's own sender address) so it can be
// checked for real before it goes out to every affiliate.
router.post('/api/admin/affiliate-broadcast/test', async (req, res) => {
  try {
    const { content, error } = buildBroadcastContent(req.body);
    if (error) return res.status(400).json({ error });
    const testEmail = (String(req.body && req.body.testEmail || '').trim()) || BREVO_SENDER_EMAIL;
    const result = await sendAffiliateBroadcastEmail({ email: testEmail, name: 'Test', code: 'TESTCODE' }, content);
    if (!result.ok) return res.status(502).json({ error: result.error || 'Send failed.' });
    return res.json({ ok: true, sentTo: testEmail });
  } catch (err) {
    console.error('/api/admin/affiliate-broadcast/test error', err);
    return res.status(500).json({ error: 'Could not send test email' });
  }
});

// Shared by both the broadcast and promo-kit send endpoints: resolves who
// gets the email. recipientCode === 'all' (or omitted) sends to every
// active, non-opted-out affiliate; any other value is treated as one
// specific affiliate's code, so the admin can send a single test-in-context
// email — e.g. to re-send to one person whose first copy bounced — without
// blasting the whole list.
async function resolveBroadcastRecipients(recipientCode) {
  const snap = await db.collection('affiliates').get();
  const all = snap.docs.map(d => ({ code: d.id, ...d.data() }));
  if (recipientCode && recipientCode !== 'all') {
    const one = all.find(a => a.code === recipientCode);
    if (!one) return { error: `No affiliate found with code "${recipientCode}".` };
    if (!one.email) return { error: 'That affiliate has no email on file.' };
    return { recipients: [one] };
  }
  return { recipients: all.filter(a => a.email && a.status === 'active' && !a.broadcastOptOut) };
}

// POST /api/admin/affiliate-broadcast — sends to every active affiliate who
// hasn't opted out, or to a single affiliate when recipientCode is set.
// Sends in small batches with a short pause between them so a large list
// doesn't slam Brevo's rate limit all at once.
router.post('/api/admin/affiliate-broadcast', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database unavailable' });
    const { content, error } = buildBroadcastContent(req.body);
    if (error) return res.status(400).json({ error });

    const { recipients, error: recipientError } = await resolveBroadcastRecipients(req.body && req.body.recipientCode);
    if (recipientError) return res.status(400).json({ error: recipientError });

    if (!recipients.length) return res.json({ ok: true, sent: 0, failed: 0, total: 0 });

    const BATCH_SIZE = 5;
    let sent = 0;
    const failures = [];
    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      const batch = recipients.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(batch.map(a => sendAffiliateBroadcastEmail(a, content)));
      results.forEach((r, idx) => {
        if (r.ok) sent++; else failures.push({ email: batch[idx].email, error: r.error });
      });
      if (i + BATCH_SIZE < recipients.length) await new Promise(r => setTimeout(r, 400));
    }

    console.log(`Affiliate broadcast by ${ADMIN_USER}: ${sent}/${recipients.length} sent — "${content.headline}"`);
    return res.json({ ok: true, sent, failed: failures.length, total: recipients.length, failures: failures.slice(0, 10) });
  } catch (err) {
    console.error('/api/admin/affiliate-broadcast error', err);
    return res.status(500).json({ error: 'Could not send broadcast' });
  }
});

// POST /api/admin/promo-kit/send — sends the fixed-content "Wave 1" promo
// kit email (Brevo template 6). Body: { recipientCode: 'all' | '<code>' },
// or { testEmail: '...' } to send a single test copy to any inbox first.
router.post('/api/admin/promo-kit/send', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database unavailable' });

    const testEmail = String((req.body && req.body.testEmail) || '').trim();
    if (testEmail || (req.body && req.body.testEmail === '')) {
      const to = testEmail || BREVO_SENDER_EMAIL;
      const result = await sendAffiliatePromoKitEmail({ email: to, name: 'Test', code: 'TESTCODE' });
      if (!result.ok) return res.status(502).json({ error: result.error || 'Send failed.' });
      return res.json({ ok: true, sent: 1, failed: 0, total: 1, sentTo: to });
    }

    const { recipients, error: recipientError } = await resolveBroadcastRecipients(req.body && req.body.recipientCode);
    if (recipientError) return res.status(400).json({ error: recipientError });
    if (!recipients.length) return res.json({ ok: true, sent: 0, failed: 0, total: 0 });

    const BATCH_SIZE = 5;
    let sent = 0;
    const failures = [];
    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      const batch = recipients.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(batch.map(a => sendAffiliatePromoKitEmail(a)));
      results.forEach((r, idx) => {
        if (r.ok) sent++; else failures.push({ email: batch[idx].email, error: r.error });
      });
      if (i + BATCH_SIZE < recipients.length) await new Promise(r => setTimeout(r, 400));
    }

    console.log(`Promo kit send by ${ADMIN_USER}: ${sent}/${recipients.length} sent`);
    return res.json({ ok: true, sent, failed: failures.length, total: recipients.length, failures: failures.slice(0, 10) });
  } catch (err) {
    console.error('/api/admin/promo-kit/send error', err);
    return res.status(500).json({ error: 'Could not send promo kit email' });
  }
});

module.exports = router;

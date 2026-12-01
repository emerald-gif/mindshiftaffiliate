// routes/compat.js
// The shared auth.js (copied into public/) calls three more endpoints that belong to the MAIN
// app. Instead of dragging that logic over, the affiliate service answers them safely:
//
//  - POST /api/account/init  -> no-op. Anyone on the affiliate site already signed in on the
//                               main site (sign-in/sign-up live there), so their account exists.
//  - POST /api/me/timezone   -> no-op. The main site records timezones on its own pages.
//  - POST /api/track         -> writes the same `events` doc shape for page views only, so the
//                               admin dashboard's "affiliate ecosystem views" keep counting.
const express = require('express');
const { admin, db, requireUser } = require('../lib/shared');

const router = express.Router();

router.post('/api/account/init', requireUser, (req, res) => {
  res.json({ ok: true, isNewAccount: false });
});

router.post('/api/me/timezone', requireUser, (req, res) => {
  res.json({ ok: true });
});

router.post('/api/track', (req, res) => {
  res.status(204).end();   // analytics must never slow down or break the page
  if (!db) return;
  try {
    const { type, path: p, ref } = req.body || {};
    if (type !== 'page') return;   // clicks / whoami / product events are main-site concerns
    db.collection('events').add({
      type,
      path: typeof p === 'string' ? p.slice(0, 200) : null,
      productId: null,
      ref: typeof ref === 'string' ? ref.slice(0, 300) : null,
      createdAt: admin.firestore.Timestamp.now()
    }).catch(() => null);
  } catch { /* ignore malformed beacons */ }
});

module.exports = router;

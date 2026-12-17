// MindShift Books — Affiliate service
// Serves affiliate.mindshiftbooks.shop: the public affiliate pages + /api/affiliate/*.
// Talks to the SAME Firebase project / Firestore as the main app (collections: affiliates,
// payouts, users, my_order). Admin tooling and commission crediting stay in the main service.
require('dotenv').config();
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');

const MAIN_SITE_URL = (process.env.PUBLIC_URL || 'https://mindshiftbooks.shop').replace(/\/$/, '');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Same helmet settings as the main app: Firebase popup sign-in needs COOP off.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false
}));
app.use(compression());

// Health check for Render (also handy for an uptime pinger so the free instance stays warm).
app.get('/healthz', (req, res) => res.json({ ok: true }));

// The affiliate-broadcast banner upload carries a base64 image and parses its own (bigger) body
// inside routes/admin.js, so the small global parser skips that one path.
const smallJson = express.json({ limit: '100kb' });
app.use((req, res, next) => (req.path === '/api/admin/affiliate-broadcast/upload-image' ? next() : smallJson(req, res, next)));

app.use('/api/', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false
}));

// API routes
app.use(require('./routes/session'));
app.use(require('./routes/compat'));
app.use(require('./routes/affiliate'));
app.use(require('./routes/currency-pref'));
app.use(require('./routes/product-affiliate'));
app.use(require('./routes/notifications'));
require('./lib/config').startCatalogWarmer();
// Admin API for the main site's admin dashboard (CORS-locked + admin-cookie auth inside the router).
app.use(require('./routes/admin'));

// Pages. Served at both /dashboard and /affiliate/dashboard because the pages link both ways.
const PAGES = {
  '': 'affiliate.html',
  '/apply': 'affiliate-apply.html',
  '/dashboard': 'affiliate-dashboard.html'
};
Object.entries(PAGES).forEach(([route, file]) => {
  const send = (req, res) => res.sendFile(path.join(__dirname, 'public', file));
  app.get(route || '/', send);
  app.get('/affiliate' + route, send);
});

// Old pages now live inside the dashboard (hash views). Keep their URLs working.
//   /payout  -> Wallet      /readers -> Overview (customers are no longer "owned" by an affiliate)
const MOVED = { '/payout': '/affiliate/dashboard#wallet', '/readers': '/affiliate/dashboard#overview' };
Object.entries(MOVED).forEach(([from, to]) => {
  app.get(from, (req, res) => res.redirect(301, to));
  app.get('/affiliate' + from, (req, res) => res.redirect(301, to));
});

// Static assets (auth.js, theme.js, css, images). Pages above are explicit routes, so no index.
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: '5m' }));

// Anything else is a main-site page (/login, /signup, /books, /legal, /support...).
// Send the visitor there with the same path + query so no link on the affiliate site dead-ends.
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(404).end();
  return res.redirect(302, MAIN_SITE_URL + req.originalUrl);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Affiliate service listening on ${PORT}`));

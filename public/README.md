# MindShift Books — Affiliate service

Its own Render web service + its own GitHub repo, serving **affiliate.mindshiftbooks.shop**.
Uses the same Firebase project / Firestore as the main app.

## Product-based affiliate model (current)
Affiliates pick a book on **Products**, get a unique link per book (`/review?id=<book>&aff=<linkId>`), and earn
only when *that* book is bought. No permanent customer ownership; old `?ref=` links no longer attribute.

| Piece | Where |
|---|---|
| Dashboard (Overview, Products, Analytics, Sales, Abandoned Checkout, Wallet, Payouts, Upcoming Payout, Payout Settings) | `public/affiliate-dashboard.html` (hash views) |
| Dashboard API | `routes/product-affiliate.js`, `routes/affiliate.js` (`/me`, bank OTP) |
| Click tracking, checkout validation, commissions, settlement, refunds | **main repo** `server/affiliate-attribution.js` |

Commission lifecycle: **Pending** (on verified payment) -> **Confirmed** after the hold period (moves into `earned`, which the
existing payout run pays from) -> or **Refunded/Cancelled** (reversal). Config doc `settings/affiliate`:
`attributionWindowDays` (30), `commissionHoldDays` (7), `defaultCommissionRate` (0.15); per-book override in
`affiliateProducts/{bookId}` = `{ enabled, commissionRate }`. Until the admin UI exists, "ours" books are eligible at the default rate.
Refunds today: `POST /api/admin/affiliate/commissions/reverse` on the main service `{ reference, status: "refunded"|"cancelled" }`.

### Go-live order
1. Deploy the main service first (new endpoints + checkout changes). 2. Deploy this service; `PUBLIC_URL` must point at the main site (the catalog is fetched from it).

## What lives here
| Path | What it is |
|---|---|
| `server.js` | Express entry: pages, API mounting, static files, redirect-to-main fallback |
| `routes/affiliate.js` | `/api/affiliate/*` (apply, me, funnel, bank OTP, payouts) — moved from the main repo unchanged |
| `routes/session.js` | `/api/session/*` cross-site login relay (same cookie + secret as main) |
| `routes/compat.js` | Safe answers for the 3 calls the shared `auth.js` makes (`account/init`, `me/timezone`, `track`) |
| `lib/shared.js` | Firebase init, `requireUser`, Brevo sender, payout helpers |
| `public/` | The affiliate pages, `affiliate-glass.*`, plus copies of `auth.js`, `theme.js`, `theme.css`, logos/images |

## What stays in the MAIN service (on purpose, for now)
- Commission crediting inside `fulfillOrder` (writes `affiliates/{code}` on every sale)
- Click counting + signup attribution (`/api/track`, `/api/account/init` with `affCode`)
- All admin affiliate tooling: Affiliates tab, weekly payout generation, broadcast, promo kit, creator outreach CRM

They only touch Firestore, so they keep working with no changes.

## Deploy (Render)
1. Push this folder to a new GitHub repo (e.g. `mindshift-affiliate`).
2. Render → New → Web Service → pick the repo (or use the `render.yaml` blueprint).
3. Set env vars from `.env.example`. **`SERVICE_ACCOUNT_JSON` and `USER_SESSION_SECRET` must be copied exactly from the main service.**
4. Open `https://<your-service>.onrender.com/healthz` → `{"ok":true}`; then test `/affiliate/apply`.
5. Cut over the domain: remove `affiliate.mindshiftbooks.shop` from the MAIN Render service's custom domains, add it to this service, and point the DNS CNAME at the new `onrender.com` host.
6. Only after the domain works on the new service: clean up the main repo (below).

## Main repo cleanup (do AFTER step 5)
In `server.js`:
1. Delete line `app.use(require('./server/affiliate'));` (and its comment block above it).
2. Delete the five page routes `app.get('/affiliate' ...)`, `/affiliate/apply`, `/affiliate/dashboard`, `/affiliate/payout`, `/affiliate/readers`.
3. **Keep** the "Affiliate subdomain routing" middleware near the top — it 301s old `mindshiftbooks.shop/affiliate/*` links (and the post-login `returnTo=/affiliate/...` hop) to the subdomain.

Then delete from the main repo: `server/affiliate.js`, `public/affiliate*.html`, `public/payout.html`, `public/affiliate-glass.css`, `public/affiliate-glass.js`.
Leave `auth.js`, `theme.js`, `theme.css` and the images — the main site still uses them.

## Things to know
- **`auth.js` / `theme.js` / `theme.css` are now copies.** If you change them in the main repo, copy them here too.
- The main admin dashboard caches the affiliate list for 3 minutes; a brand-new affiliate may take up to 3 minutes to appear there (it used to be instant because it was one process).
- Free Render instances sleep when idle — the first affiliate dashboard load after a quiet spell will be slow.
- Both services read the same Firestore, so the 50k reads/day free quota is still shared; splitting servers does not raise it.

// public/auth.js
// Firebase auth (email/password + Google) for MindShift Books.
// Sign-in/sign-up now live on their own pages (/login, /signup) instead of a
// modal. This file handles: session state, the header nav slot (Sign In link
// vs My Account menu), and the "resume checkout after login" handoff so
// someone who tapped Proceed to Payment while signed out lands right back in
// their cart once they're signed in.

(function () {
  const FIREBASE_CONFIG = {
    apiKey: "AIzaSyDTn70s1_uIiSOR6lPLY_nKh8Ff1FViFCs",
    authDomain: "mindshiftbooks-c4451.firebaseapp.com",
    projectId: "mindshiftbooks-c4451",
    storageBucket: "mindshiftbooks-c4451.firebasestorage.app",
    messagingSenderId: "388697987853",
    appId: "1:388697987853:web:f023df9412c22285012e44",
    measurementId: "G-CHPJDQ4W08"
  };
  if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
  const auth = firebase.auth();

  // ---------------- Affiliate link capture (product-specific) ----------------
  // An affiliate link looks like /review?id=<book>&aff=<linkId>. It belongs to ONE affiliate and ONE
  // book: we record the click on the server, then remember (per book) which click led here, so the
  // checkout can send it along. Nothing here ties a *person* to an affiliate — there is no sign-up
  // attribution and no permanent ownership. A later click on the same book replaces the earlier one
  // ("last click wins"); a click on Book A never credits a purchase of Book B. The server re-checks
  // every claim at checkout (same book, attribution window, active affiliate).
  const AFF_ATTR_KEY = 'msb_aff_attr_v2';
  try { localStorage.removeItem('msb_aff_ref'); } catch (e) {}   // old permanent-referral key: retired

  function readAffAttr() {
    try {
      const o = JSON.parse(localStorage.getItem(AFF_ATTR_KEY) || '{}');
      return (o && typeof o === 'object') ? o : {};
    } catch (e) { return {}; }
  }
  function writeAffAttr(o) {
    try { localStorage.setItem(AFF_ATTR_KEY, JSON.stringify(o)); } catch (e) {}
  }
  function getVisitorId() {
    try {
      let vid = localStorage.getItem('msb_vid');
      if (!vid) {
        const a = new Uint8Array(12);
        (window.crypto || window.msCrypto).getRandomValues(a);
        vid = Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
        localStorage.setItem('msb_vid', vid);
      }
      return vid;
    } catch (e) { return null; }
  }

  (function captureAffLinkFromUrl() {
    try {
      const linkId = (new URLSearchParams(window.location.search).get('aff') || '').trim();
      if (!/^[A-Za-z0-9_-]{6,32}$/.test(linkId)) return;
      fetch('/api/aff/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ linkId, vid: getVisitorId() || undefined }),
        keepalive: true
      }).then(r => r.json()).then(d => {
        if (!d || !d.ok || !d.clickId || !d.productId) return;
        const m = readAffAttr();
        m[d.productId] = { linkId, clickId: d.clickId, ts: Date.now() };
        writeAffAttr(m);
      }).catch(() => {});
    } catch (e) {}
  })();

  // Used by the cart/checkout: the stored click (if any) for each book in the cart.
  window.MSBAffiliate = {
    getAttribution(productIds) {
      const m = readAffAttr();
      const cutoff = Date.now() - 400 * 86400000;   // housekeeping only; the real window is enforced server-side
      return (productIds || []).map(id => {
        const a = m[id];
        return (a && a.ts > cutoff) ? { productId: id, linkId: a.linkId, clickId: a.clickId } : null;
      }).filter(Boolean);
    }
  };

  // In-flight/completed guard. accountInitPromise is set *synchronously* the
  // moment a call starts (not after it resolves), so a second call arriving
  // before the first finishes reuses the same promise instead of firing a
  // duplicate /api/account/init request. Without this, initAccountOnServer()
  // gets called from more than one place for the same sign-up (the explicit
  // call in signUpEmail() *and* the onAuthStateChanged listener both fire),
  // and both used to race past the old "accountInitDone" check before either
  // had set it — causing two account/init calls, and two welcome emails.
  let accountInitPromise = null;

  // Set once initAccountOnServer's request resolves — redirectAfterAuth()
  // reads this to decide whether THIS sign-in was a brand-new account
  // (send to /welcome for onboarding) or a returning one (skip straight
  // to the store), instead of guessing from which page the request
  // started on.
  let lastAccountInit = null;

  function initAccountOnServer(name, username) {
    if (accountInitPromise) return accountInitPromise;
    accountInitPromise = (async () => {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch('/api/account/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ name: name || null, username: username || null })
        });
        lastAccountInit = res.ok ? await res.json().catch(() => null) : null;
      } catch (e) {
        // non-fatal — account page will retry on load. Clear the lock so a
        // genuine retry isn't permanently blocked by a failed attempt.
        accountInitPromise = null;
      }
    })();
    return accountInitPromise;
  }

  function friendlyAuthError(err) {
    const code = err && err.code;
    const map = {
      'auth/email-already-in-use': "That email already has an account — try signing in instead.",
      'auth/invalid-email': "That email address doesn't look right.",
      'auth/weak-password': 'Password should be at least 6 characters.',
      'auth/user-not-found': 'No account found with that email.',
      'auth/wrong-password': 'Incorrect password.',
      'auth/invalid-credential': 'Incorrect email or password.',
      'auth/too-many-requests': 'Too many attempts. Please wait a moment and try again.',
      'auth/popup-closed-by-user': 'Sign-in was cancelled.',
      'auth/cancelled-popup-request': 'Sign-in was cancelled.',
      'auth/expired-action-code': 'This reset link has expired. Please request a new one.',
      'auth/invalid-action-code': 'This reset link is invalid or has already been used. Please request a new one.',
      'auth/user-disabled': 'This account has been disabled. Contact support for help.'
    };
    return (code && map[code]) || (err && err.message) || 'Something went wrong. Please try again.';
  }

  // ---------------- Public sign-in / sign-up actions (used by /login, /signup) ----------------
  async function signInEmail(email, password) {
    await auth.signInWithEmailAndPassword(email, password);
    await initAccountOnServer(null);
  }

  async function signUpEmail(email, password, name, username) {
    const cred = await auth.createUserWithEmailAndPassword(email, password);
    if (name) await cred.user.updateProfile({ displayName: name });
    await initAccountOnServer(name || null, username || null);
  }

  // ---------------- Forgot / reset password ----------------
  // Firebase handles sending the email and generating the secure, single-use
  // link itself — nothing custom to build or maintain server-side. The `url`
  // below is where that link points once clicked; Firebase appends its own
  // `mode` and `oobCode` query params onto it automatically.
  async function sendResetEmail(email) {
    await auth.sendPasswordResetEmail(email, {
      url: window.location.origin + '/login'
    });
  }

  // Called on /reset-password with the oobCode pulled from the emailed
  // link's URL. Firebase validates the code (not expired, not already used)
  // and, on success, hands back the email it belongs to — this is what lets
  // the reset page show whose password is being reset without asking the
  // person to type their email again.
  async function verifyResetCode(oobCode) {
    return auth.verifyPasswordResetCode(oobCode);
  }

  async function completeReset(oobCode, newPassword) {
    await auth.confirmPasswordReset(oobCode, newPassword);
  }

  // Popup is now the primary path. Redirect requires shuttling the auth
  // result back from the authDomain (mindshiftbooks-c4451.firebaseapp.com)
  // into this site's storage (mindshiftbooks.shop) via a hidden iframe —
  // browsers that partition storage between top-level sites (Safari ITP,
  // Chrome storage partitioning, Brave, many Android in-app WebViews) block
  // that hand-off silently. Google's side completes fine, but the result
  // never reaches the app — no error, just a permanent stall on /login or
  // /signup. Popup talks back to the opener tab directly and doesn't hit
  // this. Redirect is kept only as a fallback for the embedded in-app
  // browsers (Instagram/TikTok/Facebook) that block popups outright.
  //
  // 'auth/popup-blocked' is NOT treated as a signal to fall back to
  // redirect: on a normal mobile browser it usually just means the
  // browser's popup blocker caught it (or the popup got closed before it
  // could report back), and routing that into redirect walks the user
  // straight into the storage-partitioning dead end above — the exact
  // "stuck on /login forever" bug. Only 'auth/operation-not-supported-in-
  // this-environment' (Firebase's own signal that popups genuinely can't
  // work here — the actual in-app-webview case) falls back to redirect.
  function isLikelyInAppWebview() {
    const ua = navigator.userAgent || '';
    return /Instagram|FBAN|FBAV|FB_IAB|Line\/|TikTok|MicroMessenger/i.test(ua);
  }

  // Popup, not redirect, is the right default even on mobile browsers.
  // Redirect has to shuttle the auth result back from the authDomain
  // (mindshiftbooks-c4451.firebaseapp.com) to this site (mindshiftbooks.shop)
  // through storage, and modern mobile Chrome partitions storage between
  // different sites — that hand-off gets silently dropped, which is the
  // "bounces back to /login and just sits there" stall confirmed on-device.
  // Popup instead talks straight back to the opener tab via postMessage, so
  // it isn't subject to that storage partitioning at all. Redirect is kept
  // only as a genuine last resort for in-app webviews that block popups
  // outright — and even there it can strand the user; see the stall
  // detector below.
  //
  // Shared by both signInGoogle() and signInFacebook() — same popup/redirect
  // tradeoffs and failure modes apply to any OAuth provider here, not just
  // Google, so this takes the provider instance and a label for messaging.
  async function signInWithProvider(provider, redirectFlagKey, providerLabel) {
    const box = document.getElementById('authError');

    if (isLikelyInAppWebview()) {
      try { sessionStorage.setItem(redirectFlagKey, '1'); } catch (e) {}
      return auth.signInWithRedirect(provider);
    }

    try {
      const result = await auth.signInWithPopup(provider);
      await initAccountOnServer(result.user.displayName || null);
      maybeLeaveAuthPage();
    } catch (err) {
      const code = err && err.code;
      if (code === 'auth/operation-not-supported-in-this-environment') {
        try { sessionStorage.setItem(redirectFlagKey, '1'); } catch (e) {}
        return auth.signInWithRedirect(provider);
      }
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        // Some mobile Chrome builds auto-close the popup tab right after
        // the account is picked — Firebase reports that as
        // 'popup-closed-by-user' even when sign-in actually completed on
        // the provider's side. Give onAuthStateChanged a brief window to
        // catch up before concluding the user genuinely cancelled; only
        // show an error if they're still signed out after that.
        setTimeout(() => {
          if (!auth.currentUser && box) {
            box.textContent = `The ${providerLabel} sign-in window closed before finishing. Please try again — and avoid switching apps or tabs while the ${providerLabel} screen is open.`;
            box.style.display = 'block';
          }
        }, 1200);
        return;
      }
      if (code === 'auth/popup-blocked') {
        if (box) {
          box.textContent = `Your browser blocked the ${providerLabel} sign-in popup. Please allow popups for this site and try again, or sign in with email below.`;
          box.style.display = 'block';
        }
        return;
      }
      if (code === 'auth/account-exists-with-different-credential') {
        if (box) {
          box.textContent = `That email is already linked to another sign-in method (e.g. Google or email/password). Sign in that way instead — you can link ${providerLabel} to it afterwards from your account page.`;
          box.style.display = 'block';
        }
        return;
      }
      if (box) { box.textContent = friendlyAuthError(err); box.style.display = 'block'; }
    }
  }

  async function signInGoogle() {
    const provider = new firebase.auth.GoogleAuthProvider();
    return signInWithProvider(provider, 'msb_google_redirect_pending', 'Google');
  }

  async function signInFacebook() {
    const provider = new firebase.auth.FacebookAuthProvider();
    // Ask for the email up front — Facebook doesn't always return it
    // otherwise, and we need it for order lookup / the welcome email.
    provider.addScope('email');
    return signInWithProvider(provider, 'msb_facebook_redirect_pending', 'Facebook');
  }

  function getReturnTo() {
    const params = new URLSearchParams(window.location.search);
    const rt = params.get('returnTo') || '';
    // Only same-site destinations: a relative path, or any page on mindshiftbooks.shop / its subdomains
    // (the affiliate site sends people here and expects to be sent back to itself).
    if (/^\/(?!\/)/.test(rt) || /^https:\/\/([a-z0-9-]+\.)*mindshiftbooks\.shop(\/|$|\?|#)/i.test(rt)) return rt;
    return '/home';
  }

  function redirectAfterAuth() {
    // After a brand-new sign-up, land on the one-time onboarding screen
    // (pick interests, confirm handle) instead of dropping straight into
    // the store. Gated on isNewAccount from the server response — not just
    // "did this start on /signup" — so a returning user whose Google
    // account happens to already exist never sees onboarding again, even
    // if they landed on /signup by mistake and signed in from there.
    // Falls back to the old path-based guess only if that response is
    // unavailable (e.g. the /api/account/init call itself failed).
    //
    // lastAccountInit lives in THIS page's in-memory closure only — it does
    // not survive the full navigation to /welcome, so isNewAccount and the
    // claimed username are passed along as query params rather than relied
    // on there.
    const isNew = lastAccountInit ? lastAccountInit.isNewAccount : (window.location.pathname === '/signup');
    if (isNew) {
      const uname = (lastAccountInit && lastAccountInit.username) || '';
      // Email + password sign-ups confirm their email with a 6-digit code first
      // (Google/Facebook emails already come verified).
      const fbUser = auth.currentUser;
      const pd = (fbUser && fbUser.providerData) || [];
      if (fbUser && !fbUser.emailVerified && pd.length && pd.every(x => x.providerId === 'password')) {
        window.location.href = '/verify-email?new=1&returnTo=' + encodeURIComponent(getReturnTo()) +
          (uname ? '&u=' + encodeURIComponent(uname) : '');
        return;
      }
      window.location.href = '/welcome?returnTo=' + encodeURIComponent(getReturnTo()) +
        (uname ? '&u=' + encodeURIComponent(uname) : '');
      return;
    }
    window.location.href = getReturnTo();
  }

  // Guards against redirecting twice — getRedirectResult() and
  // onAuthStateChanged() can both fire for the same sign-in.
  let authRedirectHandled = false;
  function maybeLeaveAuthPage() {
    if (authRedirectHandled) return;
    if (window.location.pathname === '/login' || window.location.pathname === '/signup') {
      authRedirectHandled = true;
      try {
        sessionStorage.removeItem('msb_google_redirect_pending');
        sessionStorage.removeItem('msb_facebook_redirect_pending');
      } catch (e) {}
      redirectAfterAuth();
    }
  }

  // Handles the bounce-back from signInWithRedirect (Google or Facebook).
  // Safe to call on every page — resolves to null if this load isn't a
  // redirect return.
  //
  // Known Firebase quirk: getRedirectResult() can resolve with result=null
  // even when sign-in actually succeeded (seen in some mobile/in-app
  // browsers where storage partitioning delays this promise past the
  // point the SDK already consumed the redirect). When that happens the user
  // gets stuck on the sign-up/sign-in page even though they're signed in.
  // onAuthStateChanged() below is the reliable fallback — it fires once the
  // SDK has actually finished processing auth state, redirect or not — so we
  // no longer rely on getRedirectResult() alone to send people onward.
  auth.getRedirectResult().then(async result => {
    if (result && result.user) {
      await initAccountOnServer(result.user.displayName || null);
      maybeLeaveAuthPage();
    }
  }).catch(err => {
    const box = document.getElementById('authError');
    if (box) { box.textContent = friendlyAuthError(err); box.style.display = 'block'; }
  });

  // Stall detector for the redirect path. If signInGoogle()/signInFacebook()
  // had to fall back to signInWithRedirect() (see above) and the storage
  // hand-off gets silently swallowed, the user lands back on /login or
  // /signup signed out with no error — otherwise a permanent, unexplained
  // stall. Give them an explicit way out instead.
  if (window.location.pathname === '/login' || window.location.pathname === '/signup') {
    let redirectPendingProvider = null;
    try {
      if (sessionStorage.getItem('msb_google_redirect_pending') === '1') redirectPendingProvider = 'Google';
      else if (sessionStorage.getItem('msb_facebook_redirect_pending') === '1') redirectPendingProvider = 'Facebook';
    } catch (e) {}
    if (redirectPendingProvider) {
      setTimeout(() => {
        if (authRedirectHandled) return; // it worked — we've already left the page
        try {
          sessionStorage.removeItem('msb_google_redirect_pending');
          sessionStorage.removeItem('msb_facebook_redirect_pending');
        } catch (e) {}
        const box = document.getElementById('authError');
        if (box) {
          box.textContent = `${redirectPendingProvider} sign-in didn't complete in this browser. Please try email/password below, or open this site in Chrome or Safari instead of an in-app browser.`;
          box.style.display = 'block';
        }
      }, 6000);
    }
  }

  // ---------------- Checkout gate ----------------
  // Called from main.js before letting someone pay. If signed out, remembers
  // that a checkout was in progress and sends them to /login; once signed in,
  // resumeCheckoutIfPending() (called after auth state resolves) picks it
  // back up automatically.
  function requireSignIn() {
    if (auth.currentUser) return true;
    try { sessionStorage.setItem('msb_resume_action', 'checkout'); } catch (e) {}
    window.location.href = '/login?returnTo=' + encodeURIComponent(window.location.pathname);
    return false;
  }

  function resumeCheckoutIfPending() {
    let pending = null;
    try { pending = sessionStorage.getItem('msb_resume_action'); } catch (e) {}
    if (pending === 'checkout' && auth.currentUser) {
      try { sessionStorage.removeItem('msb_resume_action'); } catch (e) {}
      if (typeof window.msbResumeCheckout === 'function') window.msbResumeCheckout();
    }
  }

  // ---------------- Header nav slot ----------------
  // Icon-only account button (matches the cart/wishlist icon buttons) —
  // avoids the "My Account ▾" text link crowding the header on narrow
  // screens and pushing the hamburger menu off-screen.
  const ACCOUNT_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="22" height="22"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>`;

  // The header account icon (sign-in / My Account dropdown) was removed: people reach Profile, Settings,
  // Log In and Log Out from the menu (sidebar-nav.js) instead. The empty slot is kept so pages
  // that still contain <span class="acct-nav-slot"> keep working, and anything left in it is cleared.
  function renderNavSlot(user) {
    document.querySelectorAll('.acct-nav-slot').forEach(slot => { slot.innerHTML = ''; });
  }

  // Minimal CSS for the nav slot + dropdown (pages don't need to define this themselves)
  const style = document.createElement('style');
  style.textContent = `
    .acct-nav-slot:empty{display:none;}
    .acct-menu{position:relative;display:inline-block;}
    .acct-icon-btn{color:var(--c-ink,#1e293b);}
    .acct-dropdown{position:absolute;right:0;top:calc(100% + 8px);background:var(--c-bg,#fff);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,0.15);min-width:180px;padding:8px;display:none;z-index:50;}
    .acct-dropdown.show{display:block;}
    .acct-dropdown a, .acct-dropdown button{display:block;width:100%;text-align:left;padding:9px 10px;border-radius:8px;border:none;background:none;font-size:0.85rem;font-weight:600;color:var(--c-sub,#334155);cursor:pointer;text-decoration:none;}
    .acct-dropdown a:hover, .acct-dropdown button:hover{background:var(--c-surface,#f1f5f9);}
    .acct-dropdown .acct-email{padding:8px 10px;font-size:0.72rem;color:var(--c-mute,#94a3b8);border-bottom:1px solid var(--c-line,#f1f5f9);margin-bottom:4px;font-weight:600;word-break:break-all;}
  `;
  document.head.appendChild(style);

  // ---------------- Auth-ready promise ----------------
  // onAuthStateChanged() fires exactly once for the *first* resolution of
  // sign-in state, and that can happen as early as a microtask right after
  // this script finishes running (e.g. when Firebase's cached persistence
  // resolves fast on a warm IndexedDB). Pages that gate their first render
  // on the 'msb-auth-changed' event race that: if the event fires before
  // their own <script> block (further down the page) has attached its
  // listener, it's lost forever and the page is stuck on its skeleton with
  // nothing left to unstick it. authReady sidesteps the race — it's a
  // promise that's safe to consume whether auth already resolved (resolves
  // next microtask) or hasn't yet (resolves when it does).
  let authStateKnown = false;
  let resolveAuthReady;
  const authReadyPromise = new Promise(resolve => { resolveAuthReady = resolve; });

  // ---------------- Cross-subdomain session relay ----------------
  // Firebase persists its session per-origin, so signing in on
  // mindshiftbooks.shop doesn't carry over to affiliate.mindshiftbooks.shop
  // in the same browser (and vice versa) — different origin, different
  // storage. These three functions close that gap using the ms_user relay
  // cookie minted by /api/session/sync (Domain=.mindshiftbooks.shop, so it's
  // readable on both origins) — see server.js for the full explanation.
  let crossDomainRestoreAttempted = false;

  // Called the moment onAuthStateChanged resolves with no user on THIS
  // origin. Checks whether the *other* origin is actually signed in, and if
  // so, silently restores a real session here too via a Firebase custom
  // token. Returns true if a restore was attempted — the caller should then
  // wait for the resulting onAuthStateChanged firing instead of treating
  // this resolution as a genuine sign-out.
  async function tryRestoreCrossDomainSession() {
    if (crossDomainRestoreAttempted) return false; // one attempt per page load — avoids looping if the restored sign-in doesn't stick
    crossDomainRestoreAttempted = true;
    try {
      const res = await fetch('/api/session/status');
      if (!res.ok) return false;
      const data = await res.json();
      if (!data.loggedIn || !data.customToken) return false;
      await auth.signInWithCustomToken(data.customToken);
      return true;
    } catch (e) {
      return false;
    }
  }

  // Called whenever onAuthStateChanged resolves WITH a user — plants/
  // refreshes the relay cookie so the other origin picks up the sign-in.
  // Fire-and-forget; nothing on this page waits on it.
  function syncCrossDomainSession(user) {
    return user.getIdToken()
      .then(token => {
        syncTimezone(user, token);
        return fetch('/api/session/sync', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, keepalive: true });
      })
      .catch(() => {});
  }

  // Tells the server this account's timezone once per device, so scheduled
  // emails can skip the person's night. Silent; failure just retries next visit.
  function syncTimezone(user, token) {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (!tz) return;
      const flag = 'msbTzSent:' + user.uid;
      if (localStorage.getItem(flag) === tz) return;
      fetch('/api/me/timezone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ tz })
      }).then(r => { if (r.ok) localStorage.setItem(flag, tz); }).catch(() => {});
    } catch (e) {}
  }

  // Called on sign-out. Clears the relay cookie server-side and revokes the
  // account's refresh tokens *before* signing out locally, so the other
  // origin's next load — or its next token refresh, if it's already open in
  // another tab — sees the sign-out too.
  async function signOutEverywhere() {
    try {
      if (auth.currentUser) {
        const token = await auth.currentUser.getIdToken();
        await fetch('/api/session/clear', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      }
    } catch (e) {
      // non-fatal — still sign out locally even if the relay cookie couldn't be reached
    }
    try { localStorage.setItem('msb_last_signed_in', '0'); localStorage.setItem('msb_aff_is_affiliate', '0'); } catch (e) {}
    return auth.signOut();
  }

  // Remembers the last-known sign-in state so pages that render before
  // Firebase has actually resolved (slow connection, or auth.js loading
  // late/after heavy SDK script tags) can show auth-only UI right away
  // instead of sitting hidden for however long the real check takes. This
  // is only ever a same-tab-load head start — the real onAuthStateChanged
  // result below still runs and corrects it if it's ever wrong.
  const LAST_SIGNED_IN_KEY = 'msb_last_signed_in';
  try {
    window.MSB_WAS_SIGNED_IN = localStorage.getItem(LAST_SIGNED_IN_KEY) === '1';
  } catch (e) { window.MSB_WAS_SIGNED_IN = false; }

  auth.onAuthStateChanged(async user => {
    if (!user && await tryRestoreCrossDomainSession()) return; // signInWithCustomToken() above re-fires this listener with the real user — let that call finish the job instead of reporting a false sign-out here.
    renderNavSlot(user);
    try { localStorage.setItem(LAST_SIGNED_IN_KEY, user ? '1' : '0'); } catch (e) {}
    if (user) {
      initAccountOnServer(user.displayName || null);
      const syncDone = syncCrossDomainSession(user);
      // Safety net for the getRedirectResult() quirk above: if we're on
      // /login or /signup and the SDK now says we're signed in, leave.
      // IMPORTANT: wait (max 3s) until the cross-site cookie is planted first. Leaving straight away
      // cancelled that request, so the affiliate site never saw the login and bounced back here in a loop.
      const onAuthPage = window.location.pathname === '/login' || window.location.pathname === '/signup';
      if (onAuthPage) { try { await Promise.race([syncDone, new Promise(r => setTimeout(r, 3000))]); } catch (e) {} }
      maybeLeaveAuthPage();
    }
    resumeCheckoutIfPending();
    authStateKnown = true;
    resolveAuthReady(user);
    window.dispatchEvent(new CustomEvent('msb-auth-changed', { detail: { user } }));
  });

  window.MSBAuth = {
    getUser: () => auth.currentUser,
    getIdToken: () => auth.currentUser ? auth.currentUser.getIdToken() : Promise.resolve(null),
    signOut: () => signOutEverywhere(),
    requireSignIn,
    signInEmail,
    signUpEmail,
    signInGoogle,
    signInFacebook,
    sendResetEmail,
    verifyResetCode,
    completeReset,
    friendlyAuthError,
    redirectAfterAuth,
    getReturnTo,
    // The username /api/account/init just claimed for THIS sign-up (auto-
    // generated for Google/Facebook, or the one typed on /signup) — read by
    // /welcome so it can show "you're @handle" without a second round trip.
    // Null until initAccountOnServer's request resolves.
    getLastAccountInit: () => lastAccountInit,
    isAuthStateKnown: () => authStateKnown,
    // Fires once, with the user (or null), whether auth already resolved
    // before this was called or resolves later. Use this instead of (or
    // alongside) the 'msb-auth-changed' event for a page's *first* render
    // decision — the event alone can be missed by late listeners.
    onAuthReady: (cb) => { authReadyPromise.then(cb); }
  };
})();

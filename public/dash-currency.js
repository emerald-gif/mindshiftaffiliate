/* MindShift dashboards — currency (v1). Earnings are stored in ₦; this decides what people SEE.
   Order of choice: the person's own override (saved on their account) > country from IP > time zone guess. */
(function () {
  'use strict';
  var KEY = 'msbCurrency', AUTO = 'msbCurrencyAuto', RK = 'msbRate';
  var rate = 1500, cur = 'NGN';
  function ls(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) {} return null; }
  function valid(c) { return c === 'NGN' || c === 'USD'; }
  function tz() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone === 'Africa/Lagos' ? 'NGN' : 'USD'; } catch (e) { return 'NGN'; } }
  function announce() { try { window.dispatchEvent(new CustomEvent('msb-currency-changed', { detail: cur })); } catch (e) {} }
  function token() { return window.MSBAuth && window.MSBAuth.getIdToken ? window.MSBAuth.getIdToken().catch(function () { return null; }) : Promise.resolve(null); }

  var saved = ls(KEY), auto = ls(AUTO);
  cur = valid(saved) ? saved : valid(auto) ? auto : tz();

  function fmt(ngn) {
    ngn = Number(ngn) || 0;
    if (cur === 'USD') return '$' + (ngn / rate).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return '\u20A6' + Math.round(ngn).toLocaleString('en-NG');
  }
  function set(c) {
    if (!valid(c)) return;
    var changed = c !== cur; cur = c; ls(KEY, c); lastSet = Date.now();
    token().then(function (t) { if (t) fetch('/api/currency', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: JSON.stringify({ currency: c }) }).catch(function () {}); });
    if (changed) announce();
  }

  // IP country (server side, so no third-party call from the browser)
  function runDetect() {
    fetch('/api/currency/detect').then(function (r) { return r.json(); }).then(function (d) {
      if (!valid(d.currency)) return; ls(AUTO, d.currency);
      if (!valid(ls(KEY)) && d.currency !== cur) { cur = d.currency; announce(); }
    }).catch(function () {});
  }
  if (!valid(saved)) runDetect();

  // Live rate
  try { var rc = JSON.parse(ls(RK)); if (rc && rc.r > 0) rate = rc.r; } catch (e) {}
  fetch('/api/currency/rate').then(function (r) { return r.json(); }).then(function (d) {
    if (d.rate > 0) { var was = rate; rate = d.rate; ls(RK, JSON.stringify({ r: rate, t: Date.now() })); if (cur === 'USD' && was !== rate) announce(); }
  }).catch(function () {});

  // Follow the account: an override made on any MindShift site applies here too (checked on load, on return to the tab, and every 20s).
  // Whose choice is stored here? A different account signing in on this device must not inherit the last person's choice.
  function uidOf(t) { try { var p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); return p.user_id || p.sub || ''; } catch (e) { return ''; } }
  var lastSet = 0;
  function doSync(tries) {
    if (Date.now() - lastSet < 10000) return;   // don't undo a change that is still being saved
    token().then(function (t) {
      if (!t) { if (tries < 40) setTimeout(function () { doSync(tries + 1); }, 500); return; }
      var uid = uidOf(t), owner = ls('msbCurrencyUid');
      if (uid && owner && owner !== uid) { try { localStorage.removeItem(KEY); } catch (e) {} var was0 = cur; cur = valid(ls(AUTO)) ? ls(AUTO) : tz(); if (cur !== was0) announce(); runDetect(); }
      if (uid) ls('msbCurrencyUid', uid);
      fetch('/api/currency', { headers: { Authorization: 'Bearer ' + t } }).then(function (r) { return r.json(); }).then(function (d) {
        if (Date.now() - lastSet < 10000) return;
        if (valid(d.currency)) { ls(KEY, d.currency); if (d.currency !== cur) { cur = d.currency; announce(); } }
        else if (valid(ls(KEY))) set(ls(KEY));   // this person's own earlier choice (made before it was saved to the account)
      }).catch(function () {});
    });
  }
  doSync(0);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) doSync(40); });
  window.addEventListener('focus', function () { doSync(40); });
  window.addEventListener('pageshow', function () { doSync(40); });
  setInterval(function () { if (!document.hidden) doSync(40); }, 20000);

  window.MSBCur = { get: function () { return cur; }, set: set, fmt: fmt, symbol: function () { return cur === 'USD' ? '$' : '\u20A6'; } };
})();

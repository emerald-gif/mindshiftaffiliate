// activity-mail.js — activity emails for MindShift Publishing (Brevo template 16) and the Affiliate program (Brevo template 15).
// ONE Brevo template per program, with conditional blocks keyed on isSale / isAvailable / … (same pattern as template 10).
// The same file lives in the main store (server/), the Affiliate service (lib/) and the Publishing service (lib/): it only needs ./shared.
//
// Who gets what is decided per person: each author / affiliate has `emailPrefs` ({ kind: true|false }) on their own doc
// (authors/{uid} · affiliates/{code}). CATALOG below is the single list of emails, with the default for each. `locked`
// emails (money moving, account/book status) are always sent and shown as "Always on".
// Never throws: a failed email must never break a sale, a payout or an approval.
const { db, BREVO_API_KEY, BREVO_SENDER_NAME, BREVO_SENDER_EMAIL } = require('./shared');
let fetchFn = global.fetch;   // Node 18+ has it; older Node uses node-fetch (already a dependency here)
if (!fetchFn) { try { fetchFn = require('node-fetch'); } catch (e) { /* no fetch available: emails are skipped */ } }

const TEMPLATE = {
  author: Number(process.env.BREVO_PUBLISHING_ACTIVITY_TEMPLATE_ID || 16),
  affiliate: Number(process.env.BREVO_AFFILIATE_ACTIVITY_TEMPLATE_ID || 15)
};
const SITE = (process.env.PUBLIC_URL || 'https://mindshiftbooks.shop').replace(/\/$/, '');
const BASE = {
  author: (process.env.PUBLISHING_URL || process.env.PUBLISHING_DASHBOARD_URL || SITE).replace(/\/$/, ''),
  affiliate: (process.env.AFFILIATE_URL || process.env.AFFILIATE_DASHBOARD_URL || SITE).replace(/\/$/, '')
};
const ACCENT = { author: '#4f46e5', affiliate: '#0f766e' };

// key · label · description · group · on = default when the person has never touched it · locked = can't be switched off
const CATALOG = {
  author: [
    { key: 'sale',          group: 'Sales',    title: 'Your book made a sale',        desc: 'Each time a reader buys one of your books, including sales through an affiliate.', on: true },
    { key: 'available',     group: 'Sales',    title: 'Earnings are available',       desc: 'When pending royalties finish their hold and can be withdrawn.', on: true },
    { key: 'refund',        group: 'Sales',    title: 'A sale was reversed',          desc: 'A refund or cancelled order takes a royalty back.', on: true },
    { key: 'payoutPaid',    group: 'Payouts',  title: 'Payout sent to your bank',     desc: 'Your payout was sent.', on: true },
    { key: 'payoutFailed',  group: 'Payouts',  title: 'Payout failed',                desc: 'A transfer did not go through.', on: true },
    { key: 'bookSubmitted', group: 'Your books', title: 'Book sent for review',       desc: 'A confirmation when you send a book for review.', on: false },
    { key: 'bookPublished', group: 'Your books', title: 'Book is on sale',            desc: 'When MindShift approves your book.', on: true },
    { key: 'changesNeeded', group: 'Your books', title: 'Changes needed',             desc: 'When MindShift sends a book back with a note.', on: true },
    { key: 'bookTakenDown', group: 'Your books', title: 'Book taken off sale',        desc: 'When a book is taken off sale.', on: true },
    { key: 'freeMilestone', group: 'Your books', title: 'Free book milestones',       desc: 'When a free book reaches its first download, then 10, 25, 50, 100 and so on.', on: true },
    { key: 'invitesOnHold', group: 'Your books', title: 'Affiliate invites on hold',  desc: 'When a book is priced again and its paused affiliate invites are waiting for you to resume them.', on: true }
  ],
  affiliate: [
    { key: 'sale',          group: 'Sales',    title: 'Your link made a sale',        desc: 'Each time someone buys through your link.', on: true },
    { key: 'available',     group: 'Sales',    title: 'Commission is available',      desc: 'When pending commission finishes its hold and can be withdrawn.', on: true },
    { key: 'refund',        group: 'Sales',    title: 'A commission was reversed',    desc: 'A refund or cancelled order takes a commission back.', on: true },
    { key: 'payoutPaid',    group: 'Payouts',  title: 'Payout sent to your bank',     desc: 'Your payout was sent.', on: true },
    { key: 'payoutFailed',  group: 'Payouts',  title: 'Payout failed',                desc: 'A transfer did not go through.', on: true },
    { key: 'invited',       group: 'Invites',  title: 'An author invited you',        desc: 'When an author invites you to sell their book.', on: true },
    { key: 'invitePaused',  group: 'Invites',  title: 'An invite was paused',         desc: 'When a book you promote becomes free, so it can’t earn commission.', on: true },
    { key: 'inviteResumed', group: 'Invites',  title: 'An invite is active again',    desc: 'When an author resumes a paused invite.', on: true }
  ]
};
const catItem = (app, kind) => (CATALOG[app] || []).find(x => x.key === kind) || null;
const isOn = (app, kind, prefs) => { const it = catItem(app, kind); if (!it) return false; if (it.locked) return true; return prefs && typeof prefs[kind] === 'boolean' ? prefs[kind] : it.on; };

const ngn = n => '₦' + Math.round(Number(n) || 0).toLocaleString('en-NG');
const clip = (s, n) => { s = String(s == null ? '' : s).trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };
const holdText = d => { d = Number(d); return !(d > 0) ? 'shortly' : d === 1 ? 'in about 24 hours' : `in ${d} days`; };   // 'Pending, available ___'
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const maskAcct = n => { n = String(n || '').replace(/\D/g, ''); return n.length >= 4 ? '••••' + n.slice(-4) : ''; };

// What each email says. `p` is whatever the call site knows; every field is optional.
const COPY = {
  author: {
    sale: p => ({ subject: `New sale: ${clip(p.title, 60)}`, headline: 'Your book made a sale', amount_label: 'You earned', amount: ngn(p.royalty),
      intro: p.affiliateName ? `Someone just bought “${clip(p.title, 80)}” through an affiliate.` : `Someone just bought “${clip(p.title, 80)}”.`,
      rows: [['Book', clip(p.title, 80)], ['Sale price', ngn(p.saleAmount)], p.affiliateCommission > 0 ? ['Affiliate commission', ngn(p.affiliateCommission)] : null,
        p.affiliateName ? ['Sold through', clip(p.affiliateName, 60)] : null, ['Status', p.holdText ? `Pending, available ${p.holdText}` : 'Pending']],
      cta_label: 'View your sales', path: '#sales' }),
    available: p => ({ subject: `${ngn(p.amount)} is now available`, headline: 'Your earnings are available', amount_label: 'Available to withdraw', amount: ngn(p.amount),
      intro: `${plural(p.count || 1, 'sale')} finished the hold period. The money is in your available balance and goes out with your next payout.`, rows: [], cta_label: 'Open your wallet', path: '#wallet' }),
    refund: p => ({ subject: `Sale ${p.status || 'reversed'}: ${clip(p.title || 'a book', 60)}`, headline: 'A sale was reversed', amount_label: 'Taken back', amount: ngn(p.amount),
      intro: `The order for “${clip(p.title || 'your book', 80)}” was ${p.status || 'reversed'}, so your royalty on it was removed.`, rows: [], cta_label: 'View your sales', path: '#sales' }),
    payoutPaid: p => ({ subject: `${ngn(p.amount)} was sent to your bank`, headline: 'Your payout was sent', amount_label: 'Payout', amount: ngn(p.amount),
      intro: 'The transfer has been sent. It can take a little while to show in your account.', rows: [p.bankName ? ['Bank', clip(p.bankName, 40) + (p.acct ? ' ' + p.acct : '')] : null, p.reference ? ['Reference', clip(p.reference, 40)] : null], cta_label: 'View payouts', path: '#payouts' }),
    payoutFailed: p => ({ subject: `Your ${ngn(p.amount)} payout didn’t go through`, headline: 'Your payout failed', amount_label: 'Back in your balance', amount: ngn(p.amount),
      intro: 'The transfer didn’t go through, and the money is back in your available balance. Please check your bank details so we can send it again.', rows: [], cta_label: 'Check bank details', path: '#settings' }),
    bookSubmitted: p => ({ subject: `We got “${clip(p.title, 60)}”`, headline: 'Your book is in review', amount_label: '', amount: '',
      intro: `“${clip(p.title, 80)}” was sent for review. We will email you when there’s news.`, rows: [], cta_label: 'View your books', path: '#books' }),
    bookPublished: p => ({ subject: `“${clip(p.title, 60)}” is on sale`, headline: 'Your book is on sale', amount_label: '', amount: '',
      intro: `MindShift approved “${clip(p.title, 80)}”. Readers can buy it now.`, rows: [], cta_label: 'View your books', path: '#books' }),
    changesNeeded: p => ({ subject: `Changes needed: ${clip(p.title || 'your book', 60)}`, headline: 'Changes needed', amount_label: '', amount: '',
      intro: `We sent “${clip(p.title || 'your book', 80)}” back so you can fix a few things.`, rows: p.note ? [['Note from MindShift', clip(p.note, 400)]] : [], cta_label: 'Open your book', path: '#books' }),
    freeMilestone: p => { const n = Number(p.count) || 1; return ({ subject: n === 1 ? `Your free book got its first download` : `“${clip(p.title, 50)}” reached ${n.toLocaleString('en-NG')} downloads`,
      headline: n === 1 ? 'First download!' : `${n.toLocaleString('en-NG')} downloads`, amount_label: 'Downloads', amount: n.toLocaleString('en-NG'),
      intro: n === 1 ? `Your free book “${clip(p.title, 80)}” was downloaded for the first time. Readers can now follow you and leave reviews.` : `Your free book “${clip(p.title, 80)}” has now been downloaded ${n.toLocaleString('en-NG')} times.`,
      rows: [], cta_label: 'View your books', path: '#books' }); },
    invitesOnHold: p => { const n = Number(p.count) || 1; return ({ subject: `${plural(n, 'affiliate invite')} on hold: ${clip(p.title, 50)}`, headline: 'Affiliate invites are on hold', amount_label: 'On hold', amount: String(n),
      intro: `“${clip(p.title, 80)}” is priced again. ${n === 1 ? 'An affiliate invite' : n + ' affiliate invites'} paused while it was free ${n === 1 ? 'is' : 'are'} waiting for you. Resume ${n === 1 ? 'it' : 'them'} so ${n === 1 ? 'that affiliate earns' : 'those affiliates earn'} commission again.`,
      rows: [], cta_label: 'Resume invites', path: '#affiliate' }); },
    bookTakenDown: p => ({ subject: `“${clip(p.title, 60)}” was taken off sale`, headline: 'Your book was taken off sale', amount_label: '', amount: '',
      intro: `“${clip(p.title, 80)}” is no longer on sale. Contact support if you have questions.`, rows: [], cta_label: 'View your books', path: '#books' })
  },
  affiliate: {
    sale: p => ({ subject: `Your link made a sale: ${clip(p.title, 50)}`, headline: 'Your link made a sale', amount_label: 'You earned', amount: ngn(p.commission),
      intro: `Someone bought “${clip(p.title, 80)}” through your link.`,
      rows: [['Book', clip(p.title, 80)], p.rate ? ['Your commission rate', Math.round(p.rate * 1000) / 10 + '%'] : null, ['Status', p.holdText ? `Pending, available ${p.holdText}` : 'Pending']],
      cta_label: 'View your sales', path: '#sales' }),
    available: p => ({ subject: `${ngn(p.amount)} commission is now available`, headline: 'Your commission is available', amount_label: 'Available to withdraw', amount: ngn(p.amount),
      intro: p.early ? `We confirmed your commission on “${clip(p.title, 80)}” early. It is in your available balance now and goes out with your next payout.`
        : `${plural(p.count || 1, 'sale')} finished the hold period. The money is in your available balance and goes out with your next payout.`, rows: [], cta_label: 'Open your wallet', path: '#wallet' }),
    refund: p => ({ subject: `Commission ${p.status || 'reversed'}: ${clip(p.title || 'a book', 50)}`, headline: 'A commission was reversed', amount_label: 'Taken back', amount: ngn(p.amount),
      intro: `The order for “${clip(p.title || 'a book', 80)}” was ${p.status || 'reversed'}, so your commission on it was removed.`, rows: [], cta_label: 'View your sales', path: '#sales' }),
    payoutPaid: p => ({ subject: `${ngn(p.amount)} was sent to your bank`, headline: 'Your payout was sent', amount_label: 'Payout', amount: ngn(p.amount),
      intro: 'The transfer has been sent. It can take a little while to show in your account.', rows: [p.bankName ? ['Bank', clip(p.bankName, 40) + (p.acct ? ' ' + p.acct : '')] : null, p.reference ? ['Reference', clip(p.reference, 40)] : null], cta_label: 'View payouts', path: '#payouts' }),
    payoutFailed: p => ({ subject: `Your ${ngn(p.amount)} payout didn’t go through`, headline: 'Your payout failed', amount_label: 'Back in your balance', amount: ngn(p.amount),
      intro: 'The transfer didn’t go through, and the money is back in your available balance. Please check your bank details so we can send it again.', rows: [], cta_label: 'Check bank details', path: '#settings' }),
    invitePaused: p => ({ subject: `Your invite for “${clip(p.title, 50)}” is paused`, headline: 'Your invite is paused', amount_label: '', amount: '',
      intro: `${clip(p.authorName || 'The author', 60)} made “${clip(p.title, 80)}” free, so it can’t earn commission. Your invite is paused. If the book is priced again and the author resumes it, you will earn again.`, rows: [], cta_label: 'View your products', path: '#products' }),
    inviteResumed: p => ({ subject: `Your invite for “${clip(p.title, 50)}” is active again`, headline: 'You can earn again', amount_label: p.rate ? 'Your commission' : '', amount: p.rate ? Math.round(p.rate * 1000) / 10 + '%' : '',
      intro: `${clip(p.authorName || 'The author', 60)} resumed your invite for “${clip(p.title, 80)}”. Sales through your link earn commission again.`, rows: [], cta_label: 'Open your products', path: '#products' }),
    invited: p => p.newAccount ? ({ subject: `${clip(p.authorName || 'An author', 40)} invited you to sell “${clip(p.title, 50)}” on MindShift`, headline: 'You’ve been invited to earn commission',
      amount_label: p.rate ? 'Your commission' : '', amount: p.rate ? Math.round(p.rate * 1000) / 10 + '%' : '',
      intro: `${clip(p.authorName || 'An author', 60)} invited you to promote “${clip(p.title, 80)}”. Create a free MindShift Affiliate account with this email address to accept. It takes a minute, and you earn on every sale through your link.`,
      rows: [['Book', clip(p.title, 80)]], cta_label: 'Create your affiliate account', path: '' })
    : ({ subject: `${clip(p.authorName || 'An author', 40)} invited you to sell “${clip(p.title, 50)}”`, headline: 'You’ve been invited', amount_label: p.rate ? 'Your commission' : '', amount: p.rate ? Math.round(p.rate * 1000) / 10 + '%' : '',
      intro: `${clip(p.authorName || 'An author', 60)} invited you to sell “${clip(p.title, 80)}” and earn commission on every sale through your link.`, rows: [], cta_label: 'See the invite', path: '#products' })
  }
};

// Build + send through Brevo. `extra` overrides template params (used for people who have no account yet).
async function deliver({ app, kind, params, email, name, extra, subjectPrefix, strict }) {
  if (!BREVO_API_KEY || !fetchFn) { if (strict) throw new Error('Brevo is not configured (BREVO_API_KEY missing).'); return false; }
  const c = COPY[app][kind](params || {});
  if (subjectPrefix) c.subject = subjectPrefix + c.subject;
  const rows = (c.rows || []).filter(Boolean).slice(0, 5);
  const p = {
    subject: c.subject,   // set the Brevo template's subject line to {{ params.subject }}
    first_name: String(name || '').trim().split(/\s+/)[0] || 'there',
    preview_text: clip(c.intro, 110), headline: c.headline, intro: c.intro, amount_label: c.amount_label || '', amount: c.amount || '',
    cta_label: c.cta_label, cta_url: BASE[app] + '/' + (c.path || ''), manage_url: BASE[app] + '/#email-settings',
    accent_color: ACCENT[app], kind, footer_note: ''
  };
  rows.forEach((r, i) => { p['row' + (i + 1) + '_label'] = r[0]; p['row' + (i + 1) + '_value'] = r[1]; });
  ['sale', 'available', 'refund', 'payoutPaid', 'payoutFailed', 'bookSubmitted', 'bookPublished', 'changesNeeded', 'bookTakenDown', 'invited', 'freeMilestone', 'invitesOnHold', 'invitePaused', 'inviteResumed'].forEach(k => { p['is' + k[0].toUpperCase() + k.slice(1)] = (k === kind); });
  Object.assign(p, extra || {});
  const r = await fetchFn('https://api.brevo.com/v3/smtp/email', {
    method: 'POST', headers: { accept: 'application/json', 'api-key': BREVO_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL }, to: [{ email, name: name || undefined }], subject: c.subject, templateId: TEMPLATE[app], params: p })
  });
  if (!r.ok) { const t = await r.text().catch(() => ''); console.warn('[activity-mail] Brevo', r.status, t); if (strict) throw new Error('Brevo ' + r.status + ': ' + t.slice(0, 220)); return false; }
  return true;
}

// Send one activity email to an existing author / affiliate, if their settings allow it.
// `id` = author uid (app 'author') or affiliate code (app 'affiliate'). Resolves true if sent. Never throws.
async function emailEvent({ app, id, kind, params }) {
  try {
    if (!db || !BREVO_API_KEY || !id || !catItem(app, kind)) return false;
    const snap = await db.collection(app === 'author' ? 'authors' : 'affiliates').doc(String(id)).get();
    if (!snap.exists) return false;
    const d = snap.data() || {};
    const email = String(d.email || '').trim();
    if (!email || !isOn(app, kind, d.emailPrefs)) return false;
    return await deliver({ app, kind, params, email, name: d.penName || d.name || '' });
  } catch (e) { console.warn('[activity-mail] failed', e && e.message || e); return false; }
}

// Send to a bare address: used only for an invitation to someone who has no account yet (so there are no settings to check).
async function emailTo({ app, to, kind, params }) {
  try {
    const email = String(to || '').trim();
    if (!catItem(app, kind) || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return false;
    return await deliver({ app, kind, params, email, name: '', extra: { footer_note: 'You are getting this one email because an author invited this address. If you don’t want it, just ignore it and nothing happens.' } });
  } catch (e) { console.warn('[activity-mail] failed', e && e.message || e); return false; }
}

// ---- admin email test page: sends sample emails to any inbox (never touches real users, ignores notification settings) ----
const SAMPLE_BOOK = 'The Psychology of Money';
const SAMPLES = {
  affiliate: {
    sale:         { title: SAMPLE_BOOK, commission: 1200, rate: 0.3, holdText: 'in 3 days' },
    available:    { amount: 3600, count: 3 },
    refund:       { title: SAMPLE_BOOK, amount: 1200, status: 'refunded' },
    payoutPaid:   { amount: 5000, bankName: 'GTBank', acct: '••••4821' },
    payoutFailed: { amount: 5000 },
    invited:      { title: SAMPLE_BOOK, authorName: 'Ada Obi', rate: 0.3 },
    inviteNew:    { title: SAMPLE_BOOK, authorName: 'Ada Obi', rate: 0.3, newAccount: true },
    confirmedEarly: { title: SAMPLE_BOOK, amount: 1200, count: 1, early: true },
    invitePaused:  { title: SAMPLE_BOOK, authorName: 'Ada Obi' },
    inviteResumed: { title: SAMPLE_BOOK, authorName: 'Ada Obi', rate: 0.3 }
  },
  author: {
    sale:             { title: SAMPLE_BOOK, saleAmount: 4000, royalty: 3600, holdText: 'in about 24 hours' },
    saleViaAffiliate: { title: SAMPLE_BOOK, saleAmount: 4000, royalty: 2520, affiliateCommission: 1200, affiliateName: 'Chidi Eze', holdText: 'in about 24 hours' },
    available:     { amount: 7200, count: 3 },
    refund:        { title: SAMPLE_BOOK, amount: 3600, status: 'refunded' },
    payoutPaid:    { amount: 12500, bankName: 'Access Bank', acct: '••••0293' },
    payoutFailed:  { amount: 12500 },
    bookSubmitted: { title: SAMPLE_BOOK },
    bookPublished: { title: SAMPLE_BOOK },
    changesNeeded: { title: SAMPLE_BOOK, note: 'Your cover image is low resolution. Please upload a sharper one and send the book again.' },
    bookTakenDown: { title: SAMPLE_BOOK },
    freeMilestone: { title: SAMPLE_BOOK, count: 50 },
    invitesOnHold: { title: SAMPLE_BOOK, count: 3 }
  }
};
// test = 'affiliate:sale' | 'author:saleViaAffiliate' | … | 'both:sale' (the same sale seen by the affiliate AND the author).
// Resolves the number of emails sent; throws with the real reason if Brevo refuses.
async function sendTest({ test, to }) {
  const email = String(to || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error('That email address doesn’t look right.');
  const one = async (app, key) => {
    const params = SAMPLES[app] && SAMPLES[app][key];
    if (!params) throw new Error('Unknown test: ' + app + ':' + key);
    const kind = key === 'saleViaAffiliate' ? 'sale' : key === 'inviteNew' || key === 'invited' ? 'invited' : key === 'confirmedEarly' ? 'available' : key;
    const extra = key === 'inviteNew' ? { footer_note: 'You are getting this one email because an author invited this address. If you don’t want it, just ignore it and nothing happens.' } : undefined;
    await deliver({ app, kind, params, email, name: app === 'author' ? 'Ada Obi' : 'Chidi Eze', extra, subjectPrefix: '[TEST] ', strict: true });
    return 1;
  };
  if (test === 'both:sale') return (await one('affiliate', 'sale')) + (await one('author', 'saleViaAffiliate'));
  const [app, key] = String(test || '').split(':');
  return one(app, key);
}

// ---- notification settings (what the dashboards show / save) ----
function prefsView(app, data) {
  const prefs = (data && data.emailPrefs) || {};
  return (CATALOG[app] || []).map(it => ({ key: it.key, group: it.group, title: it.title, desc: it.desc, locked: !!it.locked, on: isOn(app, it.key, prefs) }));
}
function cleanPrefs(app, body) {
  const out = {}; const src = (body && body.prefs) || {};
  (CATALOG[app] || []).forEach(it => { if (!it.locked && typeof src[it.key] === 'boolean') out[it.key] = src[it.key]; });
  return out;
}

module.exports = { sendTest, SAMPLES, emailEvent, emailTo, prefsView, cleanPrefs, isOn, holdText, CATALOG, ngn };

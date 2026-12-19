// lib/notify.js — in-app notifications for the Affiliate and MindShift Publishing dashboards.
// Same collection and shape as the main store's server/work-notify.js: workNotifications/{uid}_{invertedTime}_{rand}.
// `app` is 'author' or 'affiliate'. Never throws — a failed notice must not break a payout.
const crypto = require('crypto');
const { admin, db } = require('./shared');
const activityMail = require('./activity-mail');
const TS = admin.firestore.Timestamp;
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };
const ngn = (n) => '₦' + Math.round(n || 0).toLocaleString('en-NG');

async function notify({ uid, app, kind, title, body, link }) {
  if (!db || !uid || !app || !title) return;
  try {
    const inv = String(9999999999999 - Date.now()).padStart(13, '0');
    await db.collection('workNotifications').doc(`${uid}_${inv}_${crypto.randomBytes(3).toString('hex')}`).set({
      uid, app, kind: kind || 'info', title: clip(title, 120), body: clip(body, 240), link: link || null, read: false,
      createdAt: TS.now(), expireAt: TS.fromMillis(Date.now() + 90 * 86400000)
    });
  } catch (e) { console.warn('[notify] failed', e.message || e); }
}

// Who gets a payout notice: authors by uid, affiliates via their affiliate doc.
async function payoutRecipient(p) {
  if (p.kind === 'author') return p.authorUid ? { uid: p.authorUid, app: 'author' } : null;
  const a = await db.collection('affiliates').doc(p.affiliateCode).get();
  return a.exists && a.data().uid ? { uid: a.data().uid, app: 'affiliate' } : null;
}
const PAYOUT_COPY = {
  pending:    (amt) => ['info', `${amt} payout queued`, 'It will be sent to your bank account soon.'],
  processing: (amt) => ['info', `${amt} payout is being processed`, 'We’re sending the transfer to your bank account.'],
  paid:       (amt) => ['payout', `${amt} paid to your bank`, 'The transfer was sent. It can take a little while to show in your account.'],
  failed:     (amt) => ['alert', `${amt} payout failed`, 'The transfer didn’t go through. The money is back in your available balance — check your bank details.'],
  reversed:   (amt) => ['alert', `${amt} payout was reversed`, 'This payout was reversed. Contact support if you have questions.']
};
async function notifyPayout(p, status) {
  try {
    const r = await payoutRecipient(p); if (!r) return;
    const c = (PAYOUT_COPY[status] || PAYOUT_COPY.pending)(ngn(p.amount));
    await notify({ uid: r.uid, app: r.app, kind: c[0], title: c[1], body: c[2], link: '#payouts' });
    if (status === 'paid' || status === 'failed') {   // the email twin of the notice above (template 15 / 16; respects the person's settings)
      const isAuthor = p.kind === 'author', acct = String((p.bank && p.bank.accountNumber) || '').replace(/\D/g, '');
      activityMail.emailEvent({ app: isAuthor ? 'author' : 'affiliate', id: isAuthor ? p.authorUid : p.affiliateCode, kind: status === 'paid' ? 'payoutPaid' : 'payoutFailed',
        params: { amount: p.amount, bankName: p.bank && p.bank.bankName, acct: acct.length >= 4 ? '••••' + acct.slice(-4) : '' } });
    }
  } catch (e) { console.warn('[notify] payout notice failed', e.message || e); }
}

module.exports = { notify, notifyPayout, ngn };

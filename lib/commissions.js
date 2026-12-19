// lib/commissions.js
// Admin-side commission ledger actions (the main service creates + auto-confirms commissions;
// admins can reverse, flag, or confirm early from the dashboard). Every state change is a
// transaction that keeps three things in step: the commission doc, the affiliate's balances
// (earned / pendingCommission / sales) and the per-day analytics counters.
const { admin, db } = require('./shared');
const { notifyPayout } = require('./notify');
const activityMail = require('./activity-mail');   // template 15

const FV = admin.firestore.FieldValue;
const TS = admin.firestore.Timestamp;
const lagosDay = (ms = Date.now()) => new Date(ms + 3600000).toISOString().slice(0, 10);

class ActionError extends Error { constructor(msg, code = 400) { super(msg); this.code = code; } }

async function reverseCommission(id, newStatus, by) {
  if (!['refunded', 'cancelled'].includes(newStatus)) throw new ActionError('Status must be refunded or cancelled.');
  const ref = db.collection('affiliateCommissions').doc(id);
  let info = null;
  const out = await db.runTransaction(async t => {
    const snap = await t.get(ref);
    if (!snap.exists) throw new ActionError('Commission not found.', 404);
    const c = snap.data();
    if (c.status === 'refunded' || c.status === 'cancelled') return { unchanged: true, status: c.status };
    info = c;
    const wasConfirmed = c.status === 'confirmed';
    t.update(ref, { status: newStatus, reversedAt: TS.now(), reversedFrom: c.status, reversedBy: by || null, flagged: false });
    t.update(db.collection('affiliates').doc(c.affiliateCode), wasConfirmed
      ? { earned: FV.increment(-c.amount), sales: FV.increment(-1) }
      : { pendingCommission: FV.increment(-c.amount), sales: FV.increment(-1) });
    t.set(db.collection('affiliateDaily').doc(`${c.affiliateCode}_${c.day || lagosDay()}`), {
      byProduct: { [c.productId]: { sales: FV.increment(-1), commission: FV.increment(-c.amount) } }
    }, { merge: true });
    return { status: newStatus, reversedFrom: c.status };
  });
  if (info && !out.unchanged) activityMail.emailEvent({ app: 'affiliate', id: info.affiliateCode, kind: 'refund', params: { title: info.bookTitle, amount: info.amount, status: newStatus } });
  return out;
}

// Manual early confirmation (e.g. after a dispute is resolved in the affiliate's favour).
async function confirmCommission(id, by) {
  const ref = db.collection('affiliateCommissions').doc(id);
  let info = null;
  const out = await db.runTransaction(async t => {
    const snap = await t.get(ref);
    if (!snap.exists) throw new ActionError('Commission not found.', 404);
    const c = snap.data();
    info = c;
    if (c.status !== 'pending') throw new ActionError(`Only pending commissions can be confirmed (this one is ${c.status}).`, 409);
    t.update(ref, { status: 'confirmed', confirmedAt: TS.now(), confirmedBy: by || null, flagged: false });
    t.update(db.collection('affiliates').doc(c.affiliateCode), {
      earned: FV.increment(c.amount), pendingCommission: FV.increment(-c.amount)
    });
    return { status: 'confirmed' };
  });
  if (info) activityMail.emailEvent({ app: 'affiliate', id: info.affiliateCode, kind: 'available', params: { amount: info.amount, count: 1, title: info.bookTitle, early: true } });
  return out;
}

// Dispute / exception flag. A flagged pending commission is NOT auto-confirmed by the main service.
async function flagCommission(id, flagged, note, by) {
  const ref = db.collection('affiliateCommissions').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ActionError('Commission not found.', 404);
  await ref.update({
    flagged: !!flagged,
    adminNote: flagged ? String(note || '').trim().slice(0, 300) : FV.delete(),
    flaggedBy: flagged ? (by || null) : FV.delete(),
    flaggedAt: flagged ? TS.now() : FV.delete()
  });
  return { flagged: !!flagged };
}

// Payout lifecycle: pending -> processing -> paid | failed ; paid -> reversed.
// Balance effects: paid moves queued money into paidOut; failed releases it back to "available";
// reversed (after paid) takes it out of paidOut so the affiliate has it available again.
const TRANSITIONS = {
  processing: ['pending'],
  paid: ['pending', 'processing'],
  failed: ['pending', 'processing'],
  reversed: ['paid']
};
async function setPayoutStatus(id, newStatus, by) {
  if (!TRANSITIONS[newStatus]) throw new ActionError('Unknown payout status.');
  const ref = db.collection('payouts').doc(id);
  const result = await db.runTransaction(async t => {
    const snap = await t.get(ref);
    if (!snap.exists) throw new ActionError('Payout not found.', 404);
    const p = snap.data();
    const cur = p.status || 'pending';
    if (cur === newStatus) return { unchanged: true, status: cur };
    if (!TRANSITIONS[newStatus].includes(cur)) throw new ActionError(`A ${cur} payout can't be marked ${newStatus}.`, 409);
    const amt = p.amount || 0;
    // Author payouts (kind:'author') settle against authors/{uid}; everything else against affiliates/{code}.
    const affRef = p.kind === 'author' ? db.collection('authors').doc(p.authorUid) : db.collection('affiliates').doc(p.affiliateCode);
    const now = TS.now();
    if (newStatus === 'processing') {
      t.update(ref, { status: 'processing', processingAt: now, processedBy: by || null });
    } else if (newStatus === 'paid') {
      t.update(ref, { status: 'paid', paidAt: now, processedBy: by || null });
      t.update(affRef, { paidOut: FV.increment(amt), pendingPayout: FV.increment(-amt) });
    } else if (newStatus === 'failed') {
      t.update(ref, { status: 'failed', failedAt: now, processedBy: by || null });
      t.update(affRef, { pendingPayout: FV.increment(-amt) });
    } else {
      t.update(ref, { status: 'reversed', reversedAt: now, processedBy: by || null });
      t.update(affRef, { paidOut: FV.increment(-amt) });
    }
    return { status: newStatus, paidAt: newStatus === 'paid' ? now.toDate().toISOString() : null };
  });
  if (!result.unchanged) { const ps = await ref.get(); if (ps.exists) await notifyPayout(ps.data(), newStatus); }
  return result;
}

module.exports = { reverseCommission, confirmCommission, flagCommission, setPayoutStatus, ActionError };

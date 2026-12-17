// lib/payouts.js
// Weekly Monday payout batch — moved from the main service. Runs here now; the main service
// no longer has a scheduler. The "already ran this week" lock is a Firestore TRANSACTION so
// two ticks (or two instances) can never both generate the batch.
const { admin, db, lagosNow, AFFILIATE_MIN_PAYOUT } = require('./shared');
const { notify, ngn } = require('./notify');
const { getRate } = require('../routes/currency-pref');

const PAYOUT_TIMEZONE = 'Africa/Lagos';

// ISO week key (e.g. "2026-W08") used to make sure the Monday batch job
// only ever runs once per week, even if the server restarts multiple times
// on a Monday or the hourly check ticks more than once.
function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

// Scans every affiliate, queues a pending payout for anyone whose available
// balance (earned - paidOut - already-pending) has reached the ₦5,000
// minimum, and marks that amount as pending on their record so it isn't
// queued a second time next week. Safe to call more than once — affiliates
// already at ₦0 available are simply skipped.
async function generateWeeklyPayouts() {
  if (!db) return { generated: 0, totalAmount: 0 };
  const snap = await db.collection('affiliates').get();
  let generated = 0, totalAmount = 0; const queued = [];
  const batch = db.batch();
  const rate = await getRate();   // ₦ per $1, used only for payees with a US-dollar account
  const cash = (bank, amt) => bank && bank.currency === 'USD' ? { currency: 'USD', rate, amountUsd: Math.round(amt / rate * 100) / 100 } : { currency: 'NGN' };
  const now = admin.firestore.Timestamp.now();

  snap.docs.forEach(doc => {
    const a = doc.data();
    if ((a.status || 'active') !== 'active') return;   // suspended affiliates are not paid out until an admin reactivates them
    const earned = a.earned || 0;
    const paidOut = a.paidOut || 0;
    const pendingPayout = a.pendingPayout || 0;
    const available = earned - paidOut - pendingPayout;
    if (available < AFFILIATE_MIN_PAYOUT) return;
    // No bank details yet → don't queue (a queued payout also locks bank edits). Picked up once they add them.
    if (!a.bank || !a.bank.accountNumber) return;

    const payoutRef = db.collection('payouts').doc();
    batch.set(payoutRef, {
      affiliateCode: doc.id,
      affiliateName: a.name || 'Affiliate',
      amount: available,
      bank: a.bank || null,
      ...cash(a.bank, available),
      status: 'pending',
      createdAt: now
    });
    batch.update(doc.ref, {
      pendingPayout: admin.firestore.FieldValue.increment(available)
    });
    generated += 1;
    totalAmount += available;
    if (a.uid) queued.push({ uid: a.uid, app: 'affiliate', amount: available, usd: cash(a.bank, available).amountUsd });
  });

  // Authors (MindShift Publishing): same rules, same ₦ minimum, same `payouts` collection (kind:'author'),
  // so the admin pays authors and affiliates from one list.
  const authors = await db.collection('authors').get();
  authors.docs.forEach(doc => {
    const a = doc.data();
    if ((a.status || 'active') !== 'active') return;
    const available = (a.earned || 0) - (a.paidOut || 0) - (a.pendingPayout || 0);
    if (available < AFFILIATE_MIN_PAYOUT) return;
    if (!a.bank || !a.bank.accountNumber) return;
    batch.set(db.collection('payouts').doc(), {
      kind: 'author', authorUid: doc.id, affiliateCode: 'AUTHOR-' + doc.id.slice(0, 6).toUpperCase(),
      affiliateName: (a.penName || a.name || 'Author') + ' (Author)',
      amount: available, bank: a.bank, ...cash(a.bank, available), status: 'pending', createdAt: now
    });
    batch.update(doc.ref, { pendingPayout: admin.firestore.FieldValue.increment(available) });
    generated += 1;
    totalAmount += available;
    queued.push({ uid: doc.id, app: 'author', amount: available, usd: cash(a.bank, available).amountUsd });
  });

  if (generated > 0) await batch.commit();
  for (const q of queued) await notify({ uid: q.uid, app: q.app, kind: 'info', title: `${q.usd ? '$' + q.usd.toFixed(2) : ngn(q.amount)} payout queued`, body: 'Your balance reached the minimum. It will be sent to your bank account soon.', link: '#payouts' });
  return { generated, totalAmount };
}

// Hourly check: if it's Monday in Lagos and this week's batch hasn't run
// yet, run it. Backed by a Firestore doc (not just an in-memory flag) so a
// server restart on a Monday doesn't trigger a duplicate batch.
async function maybeRunWeeklyPayoutCheck() {
  if (!db) return;
  try {
    const now = lagosNow();
    if (now.getUTCDay() !== 1) return; // only Mondays (Lagos-shifted clock)
    const weekKey = isoWeekKey(now);
    const stateRef = db.collection('meta').doc('payoutSchedule');

    // Atomically claim this week. Only one caller can ever get `claimed === true`.
    let previousWeek = null;
    const claimed = await db.runTransaction(async tx => {
      const doc = await tx.get(stateRef);
      const data = doc.exists ? doc.data() : {};
      if (data.lastRunWeek === weekKey) return false;
      previousWeek = data.lastRunWeek || null;
      tx.set(stateRef, { lastRunWeek: weekKey, claimedAt: admin.firestore.Timestamp.now() }, { merge: true });
      return true;
    });
    if (!claimed) return;

    try {
      const result = await generateWeeklyPayouts();
      await stateRef.set({ lastRunAt: admin.firestore.Timestamp.now(), lastRunResult: result }, { merge: true });
      console.log('[payouts] Monday batch generated:', result);
    } catch (err) {
      // Release the claim so the next hourly tick retries instead of silently skipping the week.
      await stateRef.set({ lastRunWeek: previousWeek }, { merge: true }).catch(() => null);
      throw err;
    }
  } catch (err) {
    console.error('[payouts] weekly check failed', err);
  }
}

function startPayoutScheduler() {
  if (!db) return;
  maybeRunWeeklyPayoutCheck();                              // covers "service restarted mid-Monday"
  setInterval(maybeRunWeeklyPayoutCheck, 60 * 60 * 1000);   // then hourly
}

module.exports = { generateWeeklyPayouts, startPayoutScheduler };

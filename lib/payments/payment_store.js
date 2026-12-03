// ============================================================================
// lib/payments/payment_store.js  (Ed 2026-09-27)
// ----------------------------------------------------------------------------
// Production store for payment_lifecycle.js. Every state change goes through a
// migration-469 database function (row lock + compare-and-set); the GL entry is
// keyed 'stripe:pay:<payment id>' under a unique index, so each step can be
// retried and never duplicates.
//
// GL accounts come from community_account_roles (stripe_clearing, homeowner_ar),
// never from an account number in code. A community without both roles is
// 'blocked' for an operator, not guessed.
//
// Posting order (a credit is invisible until all three finish):
//   1. post_stripe_tenure_payment  -> tenure-stamped AR row in a DRAFT batch
//   2. journal entry               -> Dr stripe_clearing / Cr homeowner_ar
//   3. payment_commit_posting      -> commits the batch; the owner sees the credit
// Reversal (full refund / full chargeback) mirrors it, and the original payment
// stays on the ledger:
//   1. reverse_stripe_tenure_payment -> +amount reversal row (reverses_txn_id) in a DRAFT batch
//   2. journal entry 'stripe:rev:<id>' -> Dr homeowner_ar / Cr stripe_clearing
//   3. payment_commit_reversal      -> commits it and reopens the charges the payment paid
// Dates (Ed 2026-12-03, migration 646): the owner-ledger row (step 1: its transaction_date, the 209.0063
// application date and the receipt identity's payment_date) is the EFFECTIVE date, the Central date the
// homeowner submitted the payment (payments.submitted_at); the journal entry (step 2: posting_date) is the
// SETTLEMENT date. The engine commits the row with the entry in one transaction, ties it by amount to the
// receivable line (no direct AR line, no plug). A backdated receipt that crosses a month-end is handed to
// the existing interest-correction path (lib/accounting/interest_corrections.afterPosting).
// Known business blocks (period closed, missing account) mark the payment
// 'blocked' / review for an operator instead of throwing; anything unexpected
// throws so the webhook returns 500 and Stripe retries.
// ============================================================================
const { postJournalEntry } = require('../accounting/posting');
const { effectivePaymentDate } = require('./payment_lifecycle');

// PURE. Can a receipt effective on `eff` and booked on `gl` change interest already charged? Interest is
// computed on the balance at a prior month-end (or the run date, the 1st), so only a receipt whose
// effective date is in an earlier month than its booking, or is itself the 1st, can.
const crossesInterestCutoff = (eff, gl) => !!eff && !!gl && eff < gl && (eff.slice(0, 7) < gl.slice(0, 7) || eff.endsWith('-01'));
const missingFn = (e) => /PGRST202|could not find the function|does not exist/i.test(`${e && e.code} ${e && e.message}`);

const PAYMENT_ROLES = ['stripe_clearing', 'homeowner_ar'];

// notifier: lib/payments/payment_receipts.js createPaymentNotifier (receipts and
// the ACH "submitted" email). Default: the real one over lib/notifications/email.
function createPaymentStore({ supabase, stripeLib = null, legacy = {}, log = console, notifier = null }) {
  let _notifier = notifier;
  const notifierFor = () => {
    if (!_notifier) {
      const { createPaymentNotifier } = require('./payment_receipts');
      const { sendEmail } = require('../notifications/email');
      _notifier = createPaymentNotifier({ supabase, sendEmail, log });
    }
    return _notifier;
  };
  async function must(query, what) {
    const { data, error } = await query;
    if (error) throw new Error(`[payment_store] ${what} failed: ${error.message}`);
    return data;
  }
  async function rpc(fn, args) {
    const { data, error } = await supabase.rpc(fn, args);
    if (error) throw new Error(`[payment_store] ${fn} failed: ${error.message}`);
    return data;
  }
  // { stripe_clearing: account_id, homeowner_ar: account_id } for the roles that
  // point at an active, postable account in this community.
  async function accountsFor(communityId) {
    const roles = await must(supabase.from('community_account_roles').select('role, account_id')
      .eq('community_id', communityId).in('role', PAYMENT_ROLES), 'account roles');
    if (!roles.length) return {};
    const accts = await must(supabase.from('chart_of_accounts').select('id, community_id, is_active, is_summary')
      .in('id', roles.map((r) => r.account_id)), 'role accounts');
    const ok = new Set(accts.filter((a) => a.community_id === communityId && a.is_active && !a.is_summary).map((a) => a.id));
    return Object.fromEntries(roles.filter((r) => ok.has(r.account_id)).map((r) => [r.role, r.account_id]));
  }
  const missingRole = (accts) => PAYMENT_ROLES.find((r) => !accts[r]) || null;
  async function findJournal(communityId, ref) {
    const rows = await must(supabase.from('journal_entries').select('id, status')
      .eq('community_id', communityId).eq('source_reference', ref).limit(1), 'journal lookup');
    return rows[0] || null;
  }
  // Post (or find) the one journal entry for this reference.
  async function postOnce(communityId, ref, entry) {
    const found = await findJournal(communityId, ref);
    if (found) return { id: found.id, existed: true };
    try {
      const { entry: je } = await postJournalEntry({ community_id: communityId, source_module: 'payment_intake', source_reference: ref, ...entry });
      return { id: je.id, existed: false };
    } catch (e) {
      if (e.code === '23505' || /uq_journal_entries_stripe_ref|duplicate key/i.test(e.message || '')) {
        const again = await findJournal(communityId, ref);
        if (again) return { id: again.id, existed: true };
      }
      throw e;
    }
  }

  return {
    async claimEvent(event) {
      const obj = (event.data && event.data.object) || {};
      return rpc('stripe_event_claim', {
        p_event_id: event.id, p_type: event.type, p_livemode: !!event.livemode,
        p_account: event.account || null, p_object_id: obj.id || null, p_payload: event,
      });
    },
    async finishEvent(eventId, status, error, outcome) {
      await rpc('stripe_event_finish', { p_event_id: eventId, p_status: status, p_error: error, p_outcome: outcome });
    },
    settle: ({ group, session, paymentIntent, charge }) =>
      rpc('payment_settle', { p_group: group, p_session: session, p_payment_intent: paymentIntent, p_charge: charge }),
    // The homeowner's authorization time (migration 646), kept once: the earliest event wins.
    async recordSubmitted({ group, session, paymentIntent, submittedAt }) {
      const { data, error } = await supabase.rpc('payment_record_submitted', { p_group: group || null, p_session: session || null, p_payment_intent: paymentIntent || null, p_submitted_at: submittedAt });
      if (error) {
        if (missingFn(error)) { log.warn('[payments] payment_record_submitted is not deployed yet (migration 646); the settlement date stays the effective date'); return { action: 'unavailable' }; }
        throw new Error(`[payment_store] payment_record_submitted failed: ${error.message}`);
      }
      return data;
    },
    // ONE Kat objective per exception event (lib/payments/payment_exceptions.js).
    routeException: (ev) => require('./payment_exceptions').routePaymentException(supabase, ev),
    markProcessing: ({ group, session, paymentIntent }) =>
      rpc('payment_mark_processing', { p_group: group, p_session: session, p_payment_intent: paymentIntent }),
    markFailed: ({ group, session, paymentIntent, terminal, reason }) =>
      rpc('payment_mark_failed', { p_group: group, p_session: session, p_payment_intent: paymentIntent, p_terminal: terminal, p_reason: reason }),
    flagReview: (paymentId, reason) => rpc('payment_flag_review', { p_payment_id: paymentId, p_reason: reason }),

    async findAssessmentByIntent(paymentIntent) {
      if (!paymentIntent) return null;
      const rows = await must(supabase.from('payments').select('id, payment_group_id, amount_cents, fee_type')
        .eq('processor_payment_id', paymentIntent).eq('product_type', 'assessment_payment').not('payment_group_id', 'is', null), 'payment by intent');
      const a = rows.find((r) => r.fee_type === 'assessment');
      if (!a) return null;
      return { id: a.id, payment_group_id: a.payment_group_id, group_total_cents: rows.reduce((s, r) => s + Number(r.amount_cents || 0), 0) };
    },

    async postPayment(paymentId, { paymentDate }) {
      // '*': submitted_at exists only after migration 646; before it the settlement date is the effective date.
      const p = await must(supabase.from('payments').select('*').eq('id', paymentId).single(), 'payment');
      if (p.posting_state === 'posted' || p.posting_state === 'reversed') return { posting: 'already_posted' };
      if (p.settlement_state !== 'settled') throw new Error(`payment ${paymentId} is not settled (${p.settlement_state})`);

      const community = await must(supabase.from('communities').select('id, gl_cutover_date').eq('id', p.community_id).single(), 'community');
      const cutover = community.gl_cutover_date ? String(community.gl_cutover_date).slice(0, 10) : null;
      if (!cutover || cutover > paymentDate) {
        await rpc('payment_mark_posting', { p_payment_id: paymentId, p_state: 'not_applicable', p_note: 'Community is not on the live GL; its receivable is still kept outside Trusted.' });
        return { posting: 'not_applicable' };
      }

      const accts = await accountsFor(p.community_id);
      const missing = missingRole(accts);
      if (missing) {
        await rpc('payment_mark_posting', { p_payment_id: paymentId, p_state: 'blocked', p_note: `No active GL account is assigned the ${missing} role for this community` });
        log.error(`[payments] payment ${paymentId} settled but BLOCKED: no ${missing} account role`);
        return { posting: 'blocked', reason: 'missing_account_role', role: missing };
      }

      // Owner ledger = the submission date; GL = the settlement date (paymentDate).
      const ledgerDate = effectivePaymentDate({ submittedAt: p.submitted_at || null, settlementDate: paymentDate, cutoverDate: cutover });
      const ar = await rpc('post_stripe_tenure_payment', { p_payment_id: paymentId, p_payment_date: ledgerDate });
      // The confirmation number and both dates on the ledger line the homeowner and staff see. The row is
      // still in its DRAFT batch here (invisible until the entry commits it), so this is part of writing
      // it, not an edit of a posted record.
      if (ar && ar.payment_txn_id && ar.batch_status === 'draft') {
        const how = p.payment_method_type === 'card' ? 'card' : 'bank transfer';
        const { data: cur, error: re } = await supabase.from('homeowner_transactions').select('raw_row_jsonb').eq('id', ar.payment_txn_id).maybeSingle();
        if (re) log.warn(`[payments] payment ${paymentId}: ledger line not read back: ${re.message}`);
        const patch = { raw_row_jsonb: { ...((cur && cur.raw_row_jsonb) || {}), submitted_at: p.submitted_at || null, settled_on: paymentDate, effective_date: ledgerDate } };
        if (p.confirmation_number) patch.description = `Online payment (${how}), confirmation ${p.confirmation_number}`;
        const { error: de } = await supabase.from('homeowner_transactions').update(patch).eq('id', ar.payment_txn_id);
        if (de) log.warn(`[payments] payment ${paymentId}: confirmation number / dates not written to the ledger line: ${de.message}`);
      }
      const amount = Math.abs(Number(p.amount_cents));
      let je;
      try {
        je = await postOnce(p.community_id, `stripe:pay:${paymentId}`, {
          posting_date: paymentDate,
          description: p.confirmation_number ? `Online homeowner payment (Stripe), confirmation ${p.confirmation_number}` : 'Online homeowner payment (Stripe)',
          lines: [
            { account_id: accts.stripe_clearing, debit_cents: amount, credit_cents: 0, memo: 'Stripe payment awaiting payout' },
            // Control accounts (migration 599): the draft owner-ledger row is committed by the engine with this entry and
            // the receipt is classified at the owner level (receivable first, the rest prepaid).
            { account_id: accts.homeowner_ar, debit_cents: 0, credit_cents: amount, memo: 'Homeowner payment', property_id: p.property_id,
              ...(ar && ar.payment_txn_id && ar.batch_status === 'draft' ? { owner: { property_id: p.property_id, homeowner_transaction_id: ar.payment_txn_id, txn_type: 'payment', charge_category: 'payment', receipt: { source_system: 'stripe', source_reference: `stripe:pay:${paymentId}`, payment_date: ledgerDate } } } : {}) },
          ],
        });
      } catch (e) {
        if (e.code === 'period_closed' || /before.*cutover|cutover/i.test(e.message || '')) {
          await rpc('payment_mark_posting', { p_payment_id: paymentId, p_state: 'blocked', p_note: `GL not posted: ${e.message}` });
          log.error(`[payments] payment ${paymentId} settled but BLOCKED: ${e.message}`);
          return { posting: 'blocked', reason: e.message };
        }
        throw e;
      }
      const c = await rpc('payment_commit_posting', { p_payment_id: paymentId, p_journal_entry_id: je.id });
      // Interest already charged between submission and settlement: the existing correction path recalculates
      // the month on the ledger as it now stands and prepares the credit (never throws).
      let interest = null;
      if (crossesInterestCutoff(ledgerDate, paymentDate)) {
        interest = await require('../accounting/interest_corrections').afterPosting(supabase, { community_id: p.community_id,
          reason: `online payment ${p.confirmation_number || paymentId} cleared ${paymentDate}, effective ${ledgerDate}` });
      }
      return { posting: 'posted', journal_entry_id: je.id, homeowner_txn_id: c.homeowner_txn_id || ar.payment_txn_id, applied_cents: ar.applied_cents, unapplied_cents: ar.unapplied_cents,
        effective_date: ledgerDate, gl_date: paymentDate, ...(interest ? { interest_review: interest } : {}) };
    },

    // kind: 'refund' | 'chargeback'. Full reversals only; partials are flagged upstream.
    async reversePayment(paymentId, { kind, reason, reversalDate }) {
      const r = await rpc('reverse_stripe_tenure_payment', { p_payment_id: paymentId, p_kind: kind, p_reason: reason, p_reversal_date: reversalDate });
      if (r.action === 'review') return { action: 'review', payment_id: paymentId };
      if (r.already_reversed) return { action: 'already_reversed', payment_id: paymentId };
      const p = await must(supabase.from('payments').select('id, community_id, property_id, amount_cents').eq('id', paymentId).single(), 'payment');
      const amount = Math.abs(Number(p.amount_cents));
      const accts = await accountsFor(p.community_id);
      const missing = missingRole(accts);
      let je;
      try {
        if (missing) throw new Error(`no active GL account is assigned the ${missing} role`);
        je = await postOnce(p.community_id, `stripe:rev:${paymentId}`, {
          posting_date: reversalDate,
          description: `Online payment ${kind === 'chargeback' ? 'charged back' : 'refunded'} (${reason})`,
          lines: [
            { account_id: accts.homeowner_ar, debit_cents: amount, credit_cents: 0, memo: 'Homeowner payment reversed', property_id: p.property_id,
              ...(r && r.reversal_txn_id && r.batch_status === 'draft' ? { owner: { property_id: p.property_id, homeowner_transaction_id: r.reversal_txn_id, txn_type: 'charge', charge_category: kind === 'chargeback' ? 'chargeback' : 'payment_reversal' } } : {}) },
            { account_id: accts.stripe_clearing, debit_cents: 0, credit_cents: amount, memo: `Stripe ${reason}` },
          ],
        });
      } catch (e) {
        // The reversal row stays a draft (the owner's ledger still shows the payment),
        // so the books never disagree with each other; a person finishes it.
        await rpc('payment_flag_review', { p_payment_id: paymentId, p_reason: `Stripe ${kind} received but not posted (${e.message}); reversal drafted, needs GL` });
        log.error(`[payments] payment ${paymentId} ${kind} not posted: ${e.message}`);
        return { action: 'reversal_blocked', payment_id: paymentId, reason: e.message };
      }
      const c = await rpc('payment_commit_reversal', { p_payment_id: paymentId, p_journal_entry_id: je.id });
      return { action: 'reversed', payment_id: paymentId, reversal_journal_entry_id: je.id, reversal_txn_id: c.reversal_txn_id,
        applications_reversed: c.applications_reversed, reopened_cents: c.reopened_cents };
    },

    // Chargeback: Stripe debited the platform for the whole charge. Recover the
    // association's share (the assessment) from its connected account, so the
    // association is not left holding money the homeowner clawed back. Bedrock
    // absorbs its own fee portion and Stripe's dispute fee. A failure never
    // blocks the ledger reversal; it is flagged for a person.
    async recoverDisputedFunds(paymentId, { chargeId, disputeId }) {
      const p = await must(supabase.from('payments').select('id, amount_cents, connected_account_id').eq('id', paymentId).single(), 'payment');
      if (!p.connected_account_id) return { action: 'no_connected_account' };
      const r = stripeLib ? await stripeLib.recoverDisputedTransfer({ chargeId, amountCents: Math.abs(Number(p.amount_cents)), disputeId })
        : { ok: false, error: 'stripe not available' };
      if (!r.ok) {
        await rpc('payment_flag_review', { p_payment_id: paymentId, p_reason: `Chargeback ${disputeId}: association share not recovered from its Stripe account (${r.error}); reverse the transfer manually` });
        log.error(`[payments] dispute ${disputeId}: transfer recovery failed: ${r.error}`);
        return { action: 'recovery_failed', reason: r.error };
      }
      return { action: 'recovered', transfer_reversal_id: r.reversal_id, amount_cents: r.amount_cents };
    },

    // Homeowner emails (receipt on settle, "submitted" on ACH processing). Never throws.
    notifyPayment: (paymentId, kind) => notifierFor().notify(paymentId, kind),

    // payout.paid on an association's connected account: stage its components in
    // bank_rec_payouts (lib/payments/stripe_payouts.js). Posts nothing.
    stagePayout: (payout, accountId) => require('./stripe_payouts').stagePayout({ supabase, stripeLib, log }, payout, accountId),
    failPayout: (payout, accountId) => require('./stripe_payouts').failPayout({ supabase, log }, payout, accountId),

    legacyCheckoutCompleted: (obj, eventId) => (legacy.checkoutCompleted ? legacy.checkoutCompleted(obj, eventId) : null),
    legacyPaymentFailed: (obj, eventId) => (legacy.paymentFailed ? legacy.paymentFailed(obj, eventId) : null),
    legacyChargeRefunded: (obj, eventId) => (legacy.chargeRefunded ? legacy.chargeRefunded(obj, eventId) : null),
    accountUpdated: (obj) => (legacy.accountUpdated ? legacy.accountUpdated(obj) : null),

    // Live $1 verification (lib/payments/live_verification.js): once the payment
    // has settled and posted, refund it through the one refund path. Idempotent:
    // Stripe dedupes on the key, and an already-refunded row is left alone.
    // A refund that fails is flagged for review, never retried in a loop.
    async refundLiveVerification({ group }) {
      if (!group) return { action: 'no_group' };
      const rows = await must(supabase.from('payments').select('*')
        .eq('payment_group_id', group).eq('product_type', 'assessment_payment'), 'verification payment');
      const a = rows.find((r) => r.fee_type === 'assessment');
      if (!a) return { action: 'not_found' };
      if (a.initiated_by !== 'live_verification') return { action: 'not_a_verification' };
      if (a.status === 'refunded' || a.status === 'partially_refunded') return { action: 'already_refunded', payment_id: a.id };
      if (a.status !== 'succeeded') return { action: 'not_settled', payment_id: a.id, status: a.status };
      const { refundPaymentRow } = require('./refund_payment');
      const r = await refundPaymentRow({ supabase, stripeLib }, a, {
        reason: 'requested_by_customer', idempotencyKey: `live-verify-refund-${group}`,
      });
      await audit('live_verification_refund', a, r.ok ? `refund ${r.refund_id} ${r.status}` : `refund FAILED: ${r.error}`);
      if (!r.ok) {
        log.error(`[payments] live verification ${group}: refund failed (${r.error}); flagged for review`);
        await rpc('payment_flag_review', { p_payment_id: a.id, p_reason: `Live $1 verification: automatic refund failed (${r.error}). Refund it from /admin/payments.` });
        return { action: 'refund_failed', payment_id: a.id, error: r.error };
      }
      return { action: 'refunded', payment_id: a.id, refund_id: r.refund_id };
    },
  };

  async function audit(action, payment, notes) {
    const { error } = await supabase.from('portal_audit_log').insert({
      action, resource_type: 'property', resource_id: payment.property_id || null,
      performed_by: 'system:live_verification', notes: `community ${payment.community_id}; group ${payment.payment_group_id}; ${notes}`,
    });
    if (error) log.warn(`[payments] audit ${action} not recorded: ${error.message}`);
  }
}

module.exports = { createPaymentStore, PAYMENT_ROLES, crossesInterestCutoff };

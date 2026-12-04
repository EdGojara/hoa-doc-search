// ============================================================================
// api/portal_account.js  (Ed 2026-12-01, My Account & Payments)
// ----------------------------------------------------------------------------
// The homeowner "My Account & Payments" routes, mounted on the /api/portal
// router by api/portal.js with that router's own gates:
//
//   GET /api/portal/account                      the page's data (JSON)
//   GET /api/portal/account/statement            the account statement (PDF)
//   GET /api/portal/account/receipt/:paymentId   a printable payment receipt
//   POST /api/portal/account/payment-problem     report a problem with a payment (Kat objective + ack)
//
// Access, on every request:
//   * assertOwnerLikeRole: a signed-in portal user; renters refused.
//   * resolveScopedProperty: only lots on the user's unrevoked grants, on an
//     association whose portal is open, that lib/portal/owner_access says the
//     user still owns (a former owner gets nothing for a sold lot). A
//     property_id the user is not authorized for is refused with 403, never
//     swapped silently for another lot.
//   * lib/portal/financial_access: balances off for the association = nothing
//     financial (fail-closed); payments off = mailed-check instructions only.
//   * applyConnectedAccountCheck: the same Pay decision as the portal home.
// The page computes nothing; lib/portal/account_view.js reads the
// authoritative ledger. Online payment is /portal/pay only.
// ============================================================================
'use strict';

const { safeErrorMessage } = require('./_safe_error');

function mountAccountRoutes(router, { supabase, assertOwnerLikeRole, resolveScopedProperty, applyConnectedAccountCheck, noActivityZeroBalance, paymentAccessForLot }) {
  // The caller's lot for this request, or a response already sent.
  async function scopedLot(req, res) {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return null;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') { res.status(403).json({ error: scoped.error }); return null; }
    const asked = String((req.query && req.query.property_id) || '').trim();
    const prop = scoped.property;
    if (asked && (!prop || String(prop.id) !== asked)) {
      res.status(403).json({ error: 'property_not_available', detail: 'This property is not on your account.' });
      return null;
    }
    if (!prop) { res.json({ property: null, properties: [], portal_closed: !!scoped.portalClosed }); return null; }
    const FA = require('../lib/portal/financial_access');
    const access = await FA.financialAccessFor(supabase, prop.community_id);
    return { user: roleCheck.user, mimic: roleCheck.mimic || null, scoped, prop, access, FA };
  }

  router.get('/account', async (req, res) => {
    try {
      const s = await scopedLot(req, res);
      if (!s) return;
      const { prop, access } = s;
      if (access.payments) {
        const { data: sc, error: scErr } = await supabase.from('communities').select('name, hoa_legal_name, stripe_connected_account_id').eq('id', prop.community_id).maybeSingle();
        if (scErr || !sc) { access.payments = false; access.reason = 'stripe_not_ready'; }
        else await applyConnectedAccountCheck(access, sc, '/account');
      }
      let legalHold = { ok: true, hold: null };
      if (access.balance) legalHold = await require('../lib/payments/legal_hold').legalHoldFor(supabase, prop.id);
      const view = await require('../lib/portal/account_view').accountView(supabase, {
        user: s.user, prop, properties: s.scoped.allProperties && s.scoped.allProperties.length ? s.scoped.allProperties : [prop],
        access, zero: noActivityZeroBalance(prop, access), legalHold,
        // The Make a Payment button: the same answer as the Pay page (lib/payments/homeowner_checkout.paymentAccess).
        payAccess: paymentAccessForLot ? await paymentAccessForLot(s.user, s.mimic, prop.id) : null,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(view);
    } catch (err) {
      console.error('[portal/account] failed:', err.message);
      res.status(500).json({ error: safeErrorMessage(err) });
    }
  });

  router.get('/account/statement', async (req, res) => {
    try {
      const s = await scopedLot(req, res);
      if (!s) return;
      if (!s.access.balance) return res.status(403).json({ error: 'balance_not_available', reason: s.access.reason, detail: s.FA.HIDDEN_REASON });
      const LH = require('../lib/payments/legal_hold');
      const lh = await LH.legalHoldFor(supabase, s.prop.id);
      if (!lh.ok) return res.status(503).json({ error: 'statement_unavailable' });
      if (lh.hold) return res.status(403).json({ error: 'account_with_counsel', detail: LH.legalHoldRefusal(lh.hold).legal_hold.message });
      let html;
      try { html = await require('../lib/portal/account_view').statementHtml(supabase, s.prop.id); }
      catch (e) {
        console.error('[portal/account] statement refused:', e.message);
        return res.status(409).json({ error: 'statement_unavailable', detail: 'Your statement is being reviewed and cannot be downloaded right now. Please contact us.' });
      }
      const pdf = await require('../lib/collections/notices').renderPdf(html);
      const day = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename="Account-Statement-${day}.pdf"`);
      res.setHeader('Cache-Control', 'no-store');
      res.end(pdf);
    } catch (err) {
      console.error('[portal/account] statement failed:', err.message);
      res.status(500).json({ error: safeErrorMessage(err) });
    }
  });

  // POST /api/portal/account/payment-problem  (Ed's payment terms 6.1-6.4, 2026-12-03)
  // body: { property_id, payment_id?, problem_type, description, contact_phone? }
  // A homeowner reports an error with one of their payments. Offered only where online payments are on for
  // the association (the launch hold keeps it hidden until then). ONE Kat objective per report (a resubmit the
  // same day for the same payment and problem attaches nothing new), the payment linked only if it is the
  // caller's own; an acknowledgment goes to the caller's email. Nothing is refunded or changed from here.
  router.post('/account/payment-problem', require('express').json({ limit: '8kb' }), async (req, res) => {
    try {
      const s = await scopedLot(req, res);
      if (!s) return;
      // Only the homeowner (or board member owning the lot) files a report; staff viewing as a homeowner do not.
      if (s.mimic || !['homeowner', 'board_member'].includes(s.user.role)) return res.status(403).json({ error: 'homeowner_only' });
      if (!s.access.payments) return res.status(403).json({ error: 'payments_not_available', reason: s.access.reason || null });
      const b = req.body || {};
      const PX = require('../lib/payments/payment_exceptions');
      const problem = String(b.problem_type || '');
      if (!PX.REPORT_TYPES[problem]) return res.status(400).json({ error: 'problem_type_required', allowed: Object.keys(PX.REPORT_TYPES) });
      const description = String(b.description || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
      if (description.length < 10) return res.status(400).json({ error: 'description_required', detail: 'Tell us what happened in a sentence or two.' });
      // Never keep a full card or bank number (the form warns; this enforces it): 12+ digit runs are masked.
      const safe = PX.maskAccountNumbers(description);
      let payment = null;
      if (b.payment_id) {
        const { data: p, error } = await supabase.from('payments').select('id, property_id, contact_id, portal_user_id, product_type, fee_type, initiated_by, confirmation_number, amount_cents, settled_at, created_at')
          .eq('id', String(b.payment_id)).maybeSingle();
        if (error) throw error;
        const AV = require('../lib/portal/account_view');
        if (!p || !(AV.isOwnPayment ? AV.isOwnPayment(p, s.user, s.prop.id) : String(p.property_id) === String(s.prop.id))) return res.status(404).json({ error: 'payment_not_found' });
        payment = p;
      }
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
      const phone = String(b.contact_phone || '').replace(/[^\d+()\s.-]/g, '').slice(0, 30) || null;
      const r = await PX.routePaymentException(supabase, { kind: 'homeowner_report', ref: `portal:${s.user.id}:${payment ? payment.id : 'none'}:${problem}:${day}`, channel: 'portal', problem_type: problem,
        payment_id: payment ? payment.id : null, community_id: s.prop.community_id, reason: safe,
        reporter: { portal_user_id: s.user.id, contact_id: s.user.contact_id || null, email: s.user.email || null, phone, property_id: s.prop.id } });
      let ack = null;
      if (r.action === 'opened' && s.user.email) {
        // Homeowner-facing wording states only what the approved payment terms (6.1-6.4) say: received, we will
        // follow up as appropriate (terms 6.4 as approved 12/3), notify your bank for a debit or charge error, never send full card or
        // bank details. No internal deadline, routing or procedure (Ed's disclosure standard 2026-12-03); Kat's
        // internal response target lives on the objective only.
        const what = { incorrect_amount: 'an incorrect payment amount', duplicate: 'a duplicate payment', unauthorized: 'an unauthorized payment',
          misapplied: 'a payment not credited correctly to your account', other: 'a payment problem' }[problem];
        const chargeError = ['incorrect_amount', 'duplicate', 'unauthorized'].includes(problem);
        const text = `We received your report of ${what}${payment && payment.confirmation_number ? ` (confirmation ${payment.confirmation_number})` : ''} for ${s.prop.street_address || 'your property'}.\n\nWe will follow up as appropriate. You do not need to send it again.${chargeError ? '\n\nIf the error involves a charge to your bank account or card, you should also notify your bank or card issuer within its reporting period.' : ''}\n\nPlease do not send full card numbers, bank account credentials or passwords by email.\n\nBedrock Association Management`;
        const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;">${text.split('\n\n').map((x) => `<p>${x.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`).join('')}</div>`;
        const sent = await require('../lib/notifications/email').sendEmail({ to: s.user.email, subject: 'We received your payment report', html, text, communityId: s.prop.community_id,
          idempotencyKey: `payment-report-ack-${r.objective_id}`, tags: [{ name: 'module', value: 'assessment_payment' }, { name: 'event', value: 'payment_report_ack' }] });
        ack = sent && sent.ok ? 'sent' : `not_sent: ${(sent && (sent.error || sent.reason)) || 'unknown'}`;
        await require('../lib/team/objectives').appendEvent(supabase, r.objective_id, { actor: 'system', kind: 'note', summary: `Homeowner acknowledgment ${ack} to ${s.user.email}` });
        if (sent && sent.ok) {
          const { error: ie } = await supabase.from('interactions').insert({ community_id: s.prop.community_id, property_id: s.prop.id, contact_id: s.user.contact_id || null,
            type: 'email_outbound', direction: 'outbound', delivery_method: 'email', status: 'sent', sent_at: new Date().toISOString(), subject: 'We received your payment report', content: text,
            notes: `Acknowledgment of a payment problem report (objective ${r.objective_id})`, original_external_id: sent.vendor_message_id || null });
          if (ie) console.warn('[portal/account] payment report ack sent; interaction log failed:', ie.message);
        }
      }
      res.json({ ok: true, received: true, already_reported: r.action !== 'opened', acknowledgment: ack ? (ack === 'sent' ? 'emailed' : 'not_emailed') : null });
    } catch (err) {
      console.error('[portal/account] payment problem report failed:', err.message);
      res.status(500).json({ error: safeErrorMessage(err) });
    }
  });

  router.get('/account/receipt/:paymentId', async (req, res) => {
    try {
      const s = await scopedLot(req, res);
      if (!s) return;
      if (!s.access.balance) return res.status(403).json({ error: 'balance_not_available', reason: s.access.reason });
      const html = await require('../lib/portal/account_view').receiptHtml(supabase, s.user, s.prop.id, req.params.paymentId);
      if (!html) return res.status(404).json({ error: 'receipt_not_found' });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(html);
    } catch (err) {
      console.error('[portal/account] receipt failed:', err.message);
      res.status(500).json({ error: safeErrorMessage(err) });
    }
  });
}

module.exports = { mountAccountRoutes };

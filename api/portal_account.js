// ============================================================================
// api/portal_account.js  (Ed 2026-12-01, My Account & Payments)
// ----------------------------------------------------------------------------
// The homeowner "My Account & Payments" routes, mounted on the /api/portal
// router by api/portal.js with that router's own gates:
//
//   GET /api/portal/account                      the page's data (JSON)
//   GET /api/portal/account/statement            the account statement (PDF)
//   GET /api/portal/account/receipt/:paymentId   a printable payment receipt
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

function mountAccountRoutes(router, { supabase, assertOwnerLikeRole, resolveScopedProperty, applyConnectedAccountCheck, noActivityZeroBalance }) {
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
    return { user: roleCheck.user, scoped, prop, access, FA };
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

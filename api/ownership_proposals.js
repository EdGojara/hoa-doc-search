// ============================================================================
// Ownership Change Proposals API
// ----------------------------------------------------------------------------
// Mounted at /api/ownership-proposals.
//
// Endpoints:
//   GET  /                  — queue list (filterable by community/status/age)
//   GET  /:id               — single proposal detail
//   POST /:id/approve       — approve + transition ownership atomically (RPC)
//   POST /:id/reject        — reject with reason (RPC)
//
// Per project_property_data_architecture + Task #28: ownership transitions
// from Vantaca imports get queued here for staff review. Staff approves
// from this queue; the approve_ownership_proposal() RPC handles closing
// the old ownership row + opening the new one + linking contact in one
// atomic transaction.
// ============================================================================

const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');
const TP = require('../lib/accounting/transfer_proration');
const SALE = require('../lib/home_sales/closing_sale');

const router = express.Router();

// ============================================================================
// GET /api/ownership-proposals
// Query: community_id?, status? (pending|approved|rejected|all), q? (search)
// ============================================================================
router.get('/', async (req, res) => {
  try {
    let q = supabase
      .from('v_ownership_proposals_queue')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false });

    const status = req.query.status || 'pending';
    if (status !== 'all') q = q.eq('status', status);
    if (req.query.community_id) q = q.eq('community_id', req.query.community_id);
    if (req.query.q) {
      const like = `%${String(req.query.q).replace(/[%_]/g, '')}%`;
      q = q.or(`street_address.ilike.${like},current_owner_name.ilike.${like},proposed_owner_name.ilike.${like},vantaca_account_id.ilike.${like}`);
    }

    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const offset = parseInt(req.query.offset, 10) || 0;
    q = q.range(offset, offset + limit - 1);

    const { data, count, error } = await q;
    if (error) throw error;
    res.json({ items: data || [], total: count || 0, limit, offset });
  } catch (err) {
    console.error('[ownership-proposals] list failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// Owner transfer package (Ed 2026-11-26): every completed builder closing pending in one
// community, approved with ONE owner click instead of lot by lot. Read: what each transfer posts
// (the same proration Ownership Review shows) plus the buyer's capitalization fee, the totals and
// the excluded transfers with their reasons. Execute: the signed-in owner's approval of exactly
// that package (fingerprint), run through the existing transfer path and Kat's journal-entry run.
// ============================================================================
const TPKG = require('../lib/home_sales/transfer_package');
const { requireOwner } = require('./_require_admin');
const UUID_RE = /^[0-9a-f-]{36}$/i;

router.get('/package', async (req, res) => {
  try {
    if (!(await requireOwner(req, res))) return;
    if (!UUID_RE.test(String(req.query.community_id || ''))) return res.status(400).json({ error: 'community_id_required' });
    res.json(await TPKG.buildPackage(supabase, { communityId: req.query.community_id }));
  } catch (err) {
    console.error('[ownership-proposals] package failed:', err.message);
    res.status(err.code === 'too_many' ? 409 : 500).json({ error: err.code === 'too_many' ? err.message : safeErrorMessage(err) });
  }
});

router.post('/package/execute', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    const b = req.body || {};
    if (!UUID_RE.test(String(b.community_id || ''))) return res.status(400).json({ error: 'community_id_required' });
    if (!/^[0-9a-f]{64}$/.test(String(b.fingerprint || ''))) return res.status(400).json({ error: 'fingerprint_required' });
    // The signed-in owner's session is the approval (never a chat instruction or a script).
    const out = await TPKG.executePackage(supabase, { communityId: b.community_id, fingerprint: b.fingerprint, owner: { user_id: u.user && u.user.id, email: u.email } });
    res.json(out);
    require('../lib/onboarding/resume').resumeAfter({ reason: 'ownership transfer package approved' });
  } catch (err) {
    if (['stale_package', 'empty', 'approval_required'].includes(err.code)) return res.status(409).json({ error: err.message, code: err.code, package: err.package || null });
    console.error('[ownership-proposals] package execute failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// Batch approval in Ownership Review (Ed 2026-12-01: "give me the ability to review and approve all
// five together"). The signed-in owner only. /batch/summary is read-only: what each approval will do.
// /batch/approve takes the owner's ONE confirmation of exactly the rows shown (batch_fingerprint) and
// applies each through approve_ownership_proposal with its own authorization record
// (lib/home_sales/transfer_batch). One failure is reported and never blocks the others.
// Registered before /:id routes so 'batch' is never read as a proposal id.
// ============================================================================
const BATCH = require('../lib/home_sales/transfer_batch');
const batchErr = (res, err, what) => {
  if (['empty', 'too_many', 'bad_id'].includes(err.code)) return res.status(400).json({ error: err.message, code: err.code });
  if (['stale_batch', 'approval_required'].includes(err.code)) return res.status(409).json({ error: err.message, code: err.code, summary: err.summary || null });
  console.error(`[ownership-proposals] batch ${what} failed:`, err.message);
  return res.status(500).json({ error: safeErrorMessage(err) });
};
router.post('/batch/summary', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    if (!(await requireOwner(req, res))) return;
    res.json(await BATCH.summarize(supabase, (req.body || {}).ids));
  } catch (err) { batchErr(res, err, 'summary'); }
});
router.post('/batch/approve', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    const b = req.body || {};
    if (!/^[0-9a-f]{64}$/.test(String(b.batch_fingerprint || ''))) return res.status(400).json({ error: 'batch_fingerprint_required' });
    // The signed-in owner's session is the approval (never a chat instruction, a script or an AI identity).
    const out = await BATCH.approveBatch(supabase, { ids: b.ids, batchFingerprint: b.batch_fingerprint, owner: { user_id: u.user && u.user.id, email: u.email } });
    res.json(out);
    require('../lib/onboarding/resume').resumeAfter({ reason: 'ownership transfers approved (batch)' });
  } catch (err) { batchErr(res, err, 'approve'); }
});

// ============================================================================
// Owner-of-record corrections (migrations 626 / 630, Ed 2026-12-01): a record that named the wrong owner from
// the start, corrected without a sale. The signed-in owner sees each open request (who is named before and
// after, the evidence, whether it is still current) and approves exactly what was shown; it then executes at
// once through the database apply function with Reese as executor (lib/home_sales/owner_of_record). Every
// refusal stays in the database. Registered before /:id routes so 'owner-of-record' is never read as an id.
// ============================================================================
const OOR = require('../lib/home_sales/owner_of_record');
router.get('/owner-of-record/pending', async (req, res) => {
  try {
    if (!(await requireOwner(req, res))) return;
    res.json({ requests: await OOR.listPending(supabase) });
  } catch (err) {
    console.error('[ownership-proposals] owner-of-record pending failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});
router.post('/owner-of-record/:authId/approve', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    const fp = String((req.body || {}).fingerprint || '');
    if (!/^[0-9a-f]{64}$/.test(fp)) return res.status(400).json({ error: 'fingerprint_required' });
    // The signed-in owner's session is the approval (never a chat instruction, a script or an AI identity).
    const out = await OOR.approveInApp(supabase, { authorizationId: req.params.authId, fingerprint: fp, owner: { user_id: u.user && u.user.id, email: u.email } });
    if (!out.ok) {
      console.warn('[ownership-proposals] owner-of-record correction not applied:', JSON.stringify({ request: req.params.authId, error: out.error }));
      return res.status(409).json({ error: out.error, code: 'not_applied', result: out });
    }
    res.json(out);
  } catch (err) {
    if (['bad_id', 'not_found'].includes(err.code)) return res.status(400).json({ error: err.message, code: err.code });
    if (['stale', 'approval_required', 'refused'].includes(err.code)) return res.status(409).json({ error: err.message, code: err.code });
    console.error('[ownership-proposals] owner-of-record approve failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/ownership-proposals/:id
// ============================================================================
router.get('/:id', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('v_ownership_proposals_queue')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'not_found' });
    res.json(data);
  } catch (err) {
    console.error('[ownership-proposals] detail failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/ownership-proposals/:id/approve
// Body: { reviewed_by: required, settlement_date: required (YYYY-MM-DD), notes }
// Calls approve_ownership_proposal (mig 459), the one transfer path: seller
// ownership + tenure end settlement - 1, buyer gets a new tenure from the
// settlement date, all atomic. The DB refuses bad dates / stale sellers /
// re-approval; its message is returned as-is (409) so staff can act on it.
// ============================================================================
router.post('/:id/approve', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const { reviewed_by, notes, settlement_date } = req.body || {};
    if (!reviewed_by || !String(reviewed_by).trim()) return res.status(400).json({ error: 'reviewed_by_required' });
    if (!settlement_date || !/^\d{4}-\d{2}-\d{2}$/.test(String(settlement_date))) {
      return res.status(400).json({ error: 'settlement_date_required' });
    }

    // Assessment proration (issue #94, Still Creek / Lennar only): shown and
    // confirmed before the transfer runs. Other transfers pass straight through.
    const { data: pend, error: pErr } = await supabase.from('ownership_change_proposals')
      .select('property_id, proposed_owner_name, status, effective_start_date, created_by_principal').eq('id', req.params.id).maybeSingle();
    if (pErr) throw pErr;
    // A transfer an AI teammate prepared (migration 627) is approved by the signed-in owner, as exactly
    // what was shown (its fingerprint), with its own authorization record (lib/home_sales/transfer_batch).
    if (pend && pend.status === 'pending' && String(pend.created_by_principal || '').startsWith('ai-team:')) {
      const u = await requireOwner(req, res); if (!u) return;
      if (String(settlement_date) !== String(pend.effective_start_date || '').slice(0, 10)) {
        return res.status(409).json({ error: `The prepared settlement date is ${String(pend.effective_start_date || '').slice(0, 10)}, from the evidence. Reject the proposal if the date is wrong, and Reese prepares it again.` });
      }
      const sum = await BATCH.summarize(supabase, [req.params.id]);
      const row = sum.rows[0];
      if (row.blocked) return res.status(409).json({ error: row.blocked });
      if (String((req.body || {}).fingerprint || '') !== row.fingerprint) return res.status(409).json({ error: 'The proposal changed since it was shown; review it again.', code: 'stale' });
      if (row.proration && row.proration.applies) {
        const g = await TP.gateTransferProration(supabase, { propertyId: row.property_id, sellerTenureId: row.seller_tenure_id, settlementDate: row.settlement_date, buyerName: row.buyer,
          confirmed: (req.body || {}).proration_confirmed, blockedAck: (req.body || {}).proration_blocked_ack });
        if (!g.proceed) return res.status(g.status).json(g.body);
      }
      const out = await BATCH.approveOne(supabase, { row, owner: { user_id: u.user && u.user.id, email: u.email }, notes: notes || null });
      if (!out.ok) return res.status(409).json({ error: out.error || 'not approved' });
      res.json({ ...out, settlement_date: row.settlement_date, transfer_exceptions: undefined, transfer_exceptions_count: out.transfer_exceptions || 0 });
      require('../lib/onboarding/resume').resumeAfter({ reason: 'ownership change approved' });
      return;
    }
    let prorationGate = null;
    if (pend && pend.status === 'pending') {
      const { data: openT, error: tErr } = await supabase.from('ownership_tenures').select('id')
        .eq('property_id', pend.property_id).eq('kind', 'owner').is('end_date', null).maybeSingle();
      if (tErr) throw tErr;
      if (openT) {
        prorationGate = await TP.gateTransferProration(supabase, {
          propertyId: pend.property_id, sellerTenureId: openT.id, settlementDate: settlement_date,
          buyerName: pend.proposed_owner_name, confirmed: (req.body || {}).proration_confirmed, blockedAck: (req.body || {}).proration_blocked_ack,
        });
        if (!prorationGate.proceed) return res.status(prorationGate.status).json(prorationGate.body);
      }
    }

    const { data, error } = await supabase.rpc('approve_ownership_proposal', {
      p_proposal_id: req.params.id,
      p_reviewed_by: String(reviewed_by).trim(),
      p_notes: notes || null,
      p_settlement_date: settlement_date,
    });
    if (error) {
      // A refused transfer (P0001 raised by the function) is a business answer, not an outage.
      if (error.code === 'P0001') return res.status(409).json({ error: error.message });
      throw error;
    }
    // Ownership ended: the seller's portal grants on this lot are revoked (Ed 2026-12-01).
    await require('../lib/portal/owner_access').revokeAfterTransfer(supabase, req.params.id, 'ownership-proposals approve');
    const proration = await TP.afterTransfer(supabase, prorationGate, { proposalId: req.params.id, postedBy: String(reviewed_by).trim() });
    // Recorded in Home Sales: a closing approved here had no sale row for the transfer to close, so it
    // never reached the Sales list (Ed 2026-11-30). The transfer stands even if this write fails; the
    // backfill (scripts/backfill_transfer_sales.js) records it on its next run.
    let homeSale = data && data.home_sale_id ? { action: 'already', sale_id: data.home_sale_id } : null;
    if (!homeSale) {
      try { homeSale = await SALE.ensureSaleForTransfer(supabase, { proposalId: req.params.id, recordedBy: String(reviewed_by).trim(), origin: 'Recorded from the transfer approved in Ownership Review' }); }
      catch (e) { console.error('[ownership-proposals] sale row not recorded (transfer stands):', e.message); homeSale = { action: 'pending', error: safeErrorMessage(e) }; }
    }
    res.json({ ...data, proration, home_sale: homeSale });
    require('../lib/onboarding/resume').resumeAfter({ reason: 'ownership change approved' });
  } catch (err) {
    console.error('[ownership-proposals] approve failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/ownership-proposals/:id/reject
// Body: { reviewed_by: required, notes: required (reason) }
// ============================================================================
router.post('/:id/reject', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const { reviewed_by, notes } = req.body || {};
    if (!reviewed_by) return res.status(400).json({ error: 'reviewed_by_required' });
    if (!notes) return res.status(400).json({ error: 'rejection_reason_required' });

    const { data, error } = await supabase.rpc('reject_ownership_proposal', {
      p_proposal_id: req.params.id,
      p_reviewed_by: reviewed_by,
      p_notes: notes,
    });
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('[ownership-proposals] reject failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

module.exports = { router };

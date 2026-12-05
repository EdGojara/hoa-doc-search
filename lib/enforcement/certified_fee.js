// ============================================================================
// lib/enforcement/certified_fee.js  (Ed 2026-08-27)
// ----------------------------------------------------------------------------
// When a homeowner gets a CERTIFIED letter, charge their account per the fee
// schedule — a pass-through to Bedrock: Dr 1300 A/R / Cr 2300 Accrued Liability
// (via ar_engine.createCharge + the 'certified_violation' charge type, mig 394).
//
// Idempotent per certified letter (source_reference = the mail-piece id), so a
// re-send or a re-run never double-charges. Gated to communities with
// certified_fee_autopost=true and to letters mailed on/after CERTIFIED_FEE_START.
//
// VIOLATION certifieds only for now — they live in letter_mail_pieces with
// stage_at_send in ('certified_209','fine_assessed'). COLLECTIONS certifieds go
// through a separate channel (not in letter_mail_pieces); once Ed sets
// communities.certified_collection_fee_cents and we wire that send path, add a
// postCertifiedCollectionFee twin here.
// ============================================================================
const { createCharge } = require('../accounting/ar_engine');

const CERTIFIED_FEE_START = '2026-08-01';
const CERTIFIED_STAGES = new Set(['certified_209', 'fine_assessed']);

// Decide-and-optionally-post the violation certified fee for one mail piece.
// piece: { id, community_id, property_id, stage_at_send, delivery_method, status, mailed_at, created_at }
// Returns { posted|skipped|would_post, reason?, amount_cents?, charge_id?, ... }.
async function postCertifiedViolationFee(supabase, piece, { postedByUserId = null, dryRun = false } = {}) {
  if (!piece || !piece.id) return { skipped: true, reason: 'no_piece' };
  if (!CERTIFIED_STAGES.has(piece.stage_at_send)) return { skipped: true, reason: 'not_certified_stage' };
  if (!piece.property_id) return { skipped: true, reason: 'no_property' };
  // Charged only for a letter that actually went by certified mail and whose
  // mailing was confirmed (Ed 2026-10-23): a courtesy letter mislabeled certified,
  // or a printed letter that was held, is never billed.
  if (piece.delivery_method !== undefined && !['certified_mail', 'certified_return_receipt'].includes(piece.delivery_method)) return { skipped: true, reason: 'not_certified_mail' };
  if (piece.status !== undefined && ['queued', 'cancelled', 'failed_to_send'].includes(piece.status)) return { skipped: true, reason: 'not_confirmed_mailed' };
  if (!piece.mailed_at) return { skipped: true, reason: 'not_confirmed_mailed' };

  const mailed = String(piece.mailed_at).slice(0, 10);
  if (!mailed || mailed < CERTIFIED_FEE_START) return { skipped: true, reason: 'before_start_date', mailed };

  const { data: comm, error: ce } = await supabase
    .from('communities')
    .select('name, certified_fee_autopost, letter_fee_certified_209_cents')
    .eq('id', piece.community_id).maybeSingle();
  if (ce) throw ce;
  if (!comm) return { skipped: true, reason: 'community_not_found' };
  if (!comm.certified_fee_autopost) return { skipped: true, reason: 'autopost_disabled', community: comm.name };
  const amount = comm.letter_fee_certified_209_cents || 0;
  if (amount <= 0) return { skipped: true, reason: 'fee_zero', community: comm.name };

  // Idempotency: one fee per certified letter. Key on the interaction (the
  // letter itself) — stable across a re-batch/re-print of the same letter.
  const sourceRef = 'interaction:' + (piece.interaction_id || piece.id);
  const { data: existing, error: ee } = await supabase
    .from('ar_charges').select('id')
    .eq('community_id', piece.community_id)
    .eq('source_module', 'certified_letter_fee')
    .eq('source_reference', sourceRef).limit(1);
  if (ee) throw ee;
  if (existing && existing.length) return { skipped: true, reason: 'already_charged', charge_id: existing[0].id, amount_cents: amount };
  // Since the control-account engine (migration 599) the fee is the entry and its owner-ledger row; no ar_charges row.
  const { data: posted, error: pe } = await supabase.from('journal_entries').select('id').eq('community_id', piece.community_id)
    .eq('source_module', 'certified_letter_fee').eq('source_reference', sourceRef).neq('status', 'voided').limit(1);
  if (pe) throw pe;
  if (posted && posted.length) return { skipped: true, reason: 'already_charged', journal_entry_id: posted[0].id, amount_cents: amount };

  if (dryRun) return { would_post: true, amount_cents: amount, community: comm.name, property_id: piece.property_id, mailed };

  const res = await createCharge({
    community_id: piece.community_id,
    property_id: piece.property_id,
    charge_type_code: 'certified_violation',
    amount_cents: amount,
    charge_date: mailed,
    due_date: mailed,
    description: `Certified letter (violation) mailed ${mailed}`,
    source_module: 'certified_letter_fee',
    source_reference: sourceRef,
    posted_by_user_id: postedByUserId,
  });
  // The owner's ledger (Ed 2026-11-25). A community on the homeowner_transactions ledger (every
  // community except one running its charges on the ar_engine) reads owner balances, statements
  // and the AR tie-out from that ledger, not from ar_charges. Without this line the fee sat in
  // GL 1300 but on no owner's account (Waterview, Canyon Gate, Still Creek: $35 per letter).
  let ledger = null;
  // The engine wrote the owner-ledger row with the entry (one transaction).
  if (res.charge && res.charge.ledger) return { posted: true, amount_cents: amount, community: comm.name, charge_id: res.charge.id, journal_entry_id: res.journal_entry.id, owner_ledger: { id: res.charge.id } };
  try {
    if (await onHomeownerLedger(supabase, piece.community_id)) {
      const { postHomeownerCharge } = require('../accounting/homeowner_charge');
      const row = await postHomeownerCharge(supabase, { communityId: piece.community_id, propertyId: piece.property_id, transactionDate: mailed,
        description: `Certified letter (violation) mailed ${mailed}`, chargeCategory: 'certified_letter', amountCents: amount,
        notes: `${res.journal_entry.reference || ''} certified letter fee`.trim(),
        raw: { source: 'certified_letter_fee', source_reference: sourceRef, journal_entry_id: res.journal_entry.id, journal_entry_reference: res.journal_entry.reference || null, ar_charge_id: res.charge.id } });
      ledger = { id: (row && row.chargeId) || null };
    }
  } catch (e) {
    // The GL entry is posted; a missing owner line is an AR tie-out difference someone must see.
    console.error('[certified-fee] owner ledger line failed', { community_id: piece.community_id, property_id: piece.property_id, journal_entry_id: res.journal_entry.id, error: e.message });
    ledger = { error: e.message };
  }
  return { posted: true, amount_cents: amount, community: comm.name, charge_id: res.charge.id, journal_entry_id: res.journal_entry.id, owner_ledger: ledger };
}

// A community keeps owner balances on the homeowner_transactions ledger unless it runs its charges
// on the ar_engine (ar_charges other than these certified fees, which were written there everywhere).
async function onHomeownerLedger(supabase, communityId) {
  const { data, error } = await supabase.from('ar_charges').select('id').eq('community_id', communityId).neq('source_module', 'certified_letter_fee').limit(1);
  if (error) throw error;
  return !(data && data.length);
}

// Sweep every certified violation letter and post the fee for any that lack one.
// Idempotent (per-piece via postCertifiedViolationFee) — safe to run repeatedly.
// This is BOTH the backfill and the ongoing mechanism (call it after a mail
// batch, and/or on a daily cron). dryRun returns the same summary without posting.
// One sweep at a time in this process: two sweeps racing each other each saw
// "not yet charged" and both posted (5326 Still Meadow and 7919 Caribou Valley
// were each charged twice, 57 ms apart, on 2026-10-23). Not a unique index on
// ar_charges: createCharge posts the journal entry first, so a refused insert
// would strand a GL entry.
let _sweepChain = Promise.resolve();
function sweepCertifiedViolationFees(supabase, opts = {}) {
  const run = _sweepChain.then(() => _sweep(supabase, opts));
  _sweepChain = run.catch(() => {});
  return run;
}
async function _sweep(supabase, { communityIds = null, dryRun = false, postedByUserId = null } = {}) {
  const { data: comms, error: ce } = await supabase
    .from('communities').select('id, name').eq('certified_fee_autopost', true);
  if (ce) throw ce;
  let enabled = (comms || []);
  if (communityIds) enabled = enabled.filter((c) => communityIds.includes(c.id));
  // FORMER CLIENTS (Ed 2026-12-04, lib/community/lifecycle): no fee is posted for pieces in a community whose
  // financial work has stopped or that Bedrock no longer manages. The pieces themselves stay on file.
  const LC = require('../community/lifecycle');
  const allowed = [];
  for (const c of enabled) {
    const lc = await LC.canDo('financials', c.id);
    if (lc.allowed) allowed.push(c); else console.warn(`[certified_fee] sweep skips community_id=${c.id}: ${lc.reason}`);
  }
  enabled = allowed;
  const enabledIds = enabled.map((c) => c.id);
  const summary = { dryRun, pieces: 0, posting: 0, already: 0, skipped: 0, total_cents: 0, by_community: {}, samples: [] };
  if (!enabledIds.length) return summary;

  // All certified-stage pieces for the enabled communities (paginated, ordered).
  let pieces = []; let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('letter_mail_pieces')
      .select('id, interaction_id, community_id, property_id, stage_at_send, delivery_method, status, mailed_at, created_at')
      .in('community_id', enabledIds)
      .in('stage_at_send', ['certified_209', 'fine_assessed'])
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    pieces = pieces.concat(data || []);
    if (!data || data.length < 1000) break;
    from += 1000;
  }
  summary.pieces = pieces.length;

  for (const p of pieces) {
    const r = await postCertifiedViolationFee(supabase, p, { postedByUserId, dryRun });
    if (r.posted || r.would_post) {
      summary.posting += 1;
      summary.total_cents += (r.amount_cents || 0);
      const key = r.community || p.community_id;
      summary.by_community[key] = (summary.by_community[key] || 0) + 1;
      if (summary.samples.length < 15) {
        summary.samples.push({ community: r.community, property_id: p.property_id, mailed: String(p.mailed_at || p.created_at || '').slice(0, 10), amount: (r.amount_cents || 0) / 100 });
      }
    } else if (r.reason === 'already_charged') {
      summary.already += 1;
    } else {
      summary.skipped += 1;
    }
  }
  return summary;
}

module.exports = { postCertifiedViolationFee, sweepCertifiedViolationFees, CERTIFIED_FEE_START, CERTIFIED_STAGES };

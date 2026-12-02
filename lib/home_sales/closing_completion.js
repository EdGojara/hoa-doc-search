// ============================================================================
// lib/home_sales/closing_completion.js  (Ed 2026-11-28: "processed, not simply another report")
// ----------------------------------------------------------------------------
// Reese OWNS every scanned closing packet from filing to the bank; Kat does its accounting; Tessa
// sends the owner's request; Amanda oversees. One function moves a packet forward, by event (a
// filing, a package request, the owner's authorization, the transfer, a check stage change),
// never by polling:
//
//   advance(supabase, documentId) -> { stage, done, blocked_reason, next_action, notice }
//
// Stages (each read from the record that proves it, never stored as a claim):
//   filed              the packet is on file (library_documents, kind closing_packet)
//   package_requested  an owner authorization request (closing_packages) lists its transfer
//   authorized         the owner approved that request
//   executed           the transfer is approved (ownership moved at the settlement date) and the
//                      closing is recorded in Home Sales (home_sales points at the packet)
//   checks_deposited   every Association check of the packet is deposited (Check Receipts)
//   reconciled         every Association check cleared the bank
// done = reconciled AND the buyer's capitalization fee is posted (or none is configured).
//
// What advance() itself does (record-keeping and preparation only; it never posts, deposits,
// approves or sends):
//   * a transfer already approved without its sale row gets it (closing_sale.recordExecutedClosing)
//   * a single closing check that pays both the seller's and the buyer's accounts gets its split
//     allocation PREPARED (Check Receipts setAllocation; recorded only under the owner's
//     authorization, lib/authorization/check_allocations)
//   * Reese's objective is refreshed (closing_packets.trackPacket; accountable reese)
//   * when the closing is recorded, a notice to the person who scanned the packet is STAGED on the
//     objective (subject_refs.notice). The internal send gate belongs to the shared AI-team build
//     (lib/team/work_requests.js): it calls advance() and sends the notice it returns. This module
//     never sends anything.
// ============================================================================
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
const ymd = (d) => String(d || '').slice(0, 10);
const usd = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
const fmtDay = (d) => { const [y, m, dd] = ymd(d).split('-').map(Number); return y ? `${m}/${dd}/${y}` : ''; };

const STAGES = ['filed', 'package_requested', 'authorized', 'executed', 'checks_deposited', 'reconciled'];
const STAGE_LABEL = { filed: 'filed, not recorded', package_requested: 'in a closing package awaiting the owner', authorized: 'authorized, not yet carried out',
  executed: 'recorded', checks_deposited: 'recorded, checks deposited', reconciled: 'recorded and reconciled' };
const isAssocCheck = (c) => c && (c.classification === 'ASSOCIATION_PAYMENT' || (/association|hoa/i.test(String(c.payee || '')) && !/bedrock/i.test(String(c.payee || ''))));

// PURE. facts = { notes, recorded, proposal, authorization, receipts, capitalization, scanned_by }
//   proposal       { id, status } of the transfer for the packet's lot and settlement date, or null
//   authorization  { id, status, subject } of the latest closing-package request listing it, or null
//   receipts       the packet's Check Receipts [{ check_number, amount_cents, status }]
//   capitalization { status: posted|prepared|missing|not_configured|already, run_id? }
function stageOf(facts) {
  const f = facts || {}; const n = f.notes || {};
  const assoc = (n.checks || []).filter((c) => isAssocCheck(c) && Number(c.amount_cents) > 0);
  const receipts = f.receipts || [];
  const stageOfCheck = (c) => { const r = receipts.find((x) => String(x.check_number || '') === String(c.check_number || '') && Number(x.amount_cents) === Number(c.amount_cents)); return r ? r.status : null; };
  const executed = !!(f.proposal && f.proposal.status === 'approved');
  const recorded = !!f.recorded;
  let stage;
  if (!executed && !recorded) {
    const a = f.authorization;
    stage = a && a.status === 'authorized' ? 'authorized' : (a && a.status === 'requested' ? 'package_requested' : 'filed');
  } else {
    const st = assoc.map(stageOfCheck);
    if (assoc.length && st.every((s) => ['reconciled', 'voided'].includes(s))) stage = 'reconciled';
    else if (assoc.length && st.every((s) => ['deposited', 'reconciled', 'voided'].includes(s))) stage = 'checks_deposited';
    else if (!assoc.length) stage = 'reconciled';
    else stage = 'executed';
  }
  const cap = (f.capitalization && f.capitalization.status) || null;
  const capDone = !cap || ['posted', 'already', 'not_configured', 'not_applicable'].includes(cap);
  const steps = []; let blocked = null;
  if (!n.property_id) { steps.push('Reese matches the packet to its lot'); blocked = 'the packet is not matched to a lot'; }
  else if (!executed && !recorded) {
    if (!f.proposal) { steps.push(`Reese records the closing in Home Sales with the settlement date ${n.closing_date || '(not read)'}`); blocked = 'no transfer is on file for this lot and settlement date'; }
    else if (stage === 'filed') steps.push('Reese includes the transfer in the next closing package; Tessa sends the owner the request');
    else if (stage === 'package_requested') { steps.push('waiting for the owner\'s reply to the closing package request'); blocked = `awaiting the owner: ${f.authorization.subject || 'closing package request'}`; }
    else if (stage === 'authorized') steps.push('Kat and Reese carry out the authorized package');
  }
  if ((executed || recorded) && !recorded) steps.push('Reese records the closing in Home Sales (the transfer is done; the sale row is missing)');
  if (executed || recorded) {
    if (cap === 'missing') { steps.push('Kat prepares the buyer\'s capitalization fee'); blocked = blocked || 'capitalization fee not prepared'; }
    if (cap === 'prepared') { steps.push(`the buyer's capitalization fee waits for the owner's authorization (Kat's run ${String(f.capitalization.run_id || '').slice(0, 8)})`); blocked = blocked || 'capitalization fee awaiting the owner'; }
    for (const c of assoc) {
      const s = stageOfCheck(c);
      if (!s || ['scanned', 'matched', 'exception'].includes(s)) { steps.push(`Kat records check #${c.check_number || '?'} ${usd(c.amount_cents)} through Check Receipts once the owner authorizes it (split: check_receipt_allocations; one account: check_receipt_records)`); blocked = blocked || 'a closing check is not recorded'; }
      else if (s === 'recorded') { steps.push(`check #${c.check_number || '?'} ${usd(c.amount_cents)}: the deposit is made in Check Receipts, Deposits (counts only on the bank's confirmation)`); blocked = blocked || 'a recorded check is not deposited'; }
      else if (s === 'deposited') steps.push(`Kat reconciles check #${c.check_number || '?'} to the bank line`);
    }
  }
  const done = stage === 'reconciled' && recorded && capDone;
  return { stage, label: STAGE_LABEL[stage], done, blocked_reason: done ? null : blocked, next_action: done ? 'Closing recorded, accounting posted and every Association check cleared the bank.' : steps.join('; ') };
}

// PURE: the notice to the person who scanned the packet, once the closing is recorded.
function noticeFor(facts, st) {
  const n = (facts && facts.notes) || {};
  if (!facts || !facts.recorded) return null;
  return {
    kind: 'closing_recorded', document_id: facts.document_id || null,
    to: { user_id: facts.scanned_by || null, role: 'closing_packet_scanner' },
    subject: `Closing recorded: ${n.property_address || 'the lot'}${n.closing_date ? ` (settled ${fmtDay(n.closing_date)})` : ''}`.slice(0, 200),
    text: [`The closing packet you scanned for ${n.property_address || 'this lot'} is recorded in Home Sales: ownership moved to the buyer on the ${fmtDay(n.closing_date)} settlement date.`,
      st && !st.done && st.next_action ? `Still open: ${st.next_action}.` : 'Its accounting is posted and its checks cleared the bank.', 'Reese'].join('\n\n'),
  };
}

// Facts for one packet, from the records that prove each stage. Read only.
async function loadFacts(supabase, documentId) {
  const CP = require('./closing_packets');
  const row = await CP.loadPacketSubject(supabase, documentId, { withClosing: false });
  if (!row) return null;
  const n = row.notes || {};
  const out = { document_id: documentId, community_id: row.community_id, notes: n, recorded: row.recorded, receipts: row.receipts || [], proposal: null, authorization: null, capitalization: null, scanned_by: null };
  const doc = await must(supabase.from('library_documents').select('uploaded_by').eq('id', documentId).maybeSingle(), 'packet');
  out.scanned_by = (doc && doc.uploaded_by) || null;
  if (!n.property_id || !n.closing_date) return out;
  const props = await must(supabase.from('ownership_change_proposals').select('id, status, property_id, effective_start_date, seller_tenure_id, buyer_tenure_id, proposed_owner_name, evidence')
    .eq('property_id', n.property_id).eq('effective_start_date', ymd(n.closing_date)).in('status', ['pending', 'approved']).limit(5), 'transfer');
  out.proposal = props.find((p) => p.status === 'approved') || props[0] || null;
  if (!out.proposal) return out;
  const auth = await must(supabase.from('owner_authorizations').select('id, status, subject, requested_at').eq('scope', 'closing_packages').contains('items', JSON.stringify([{ proposal_id: out.proposal.id }]))
    .order('requested_at', { ascending: false }).limit(1), 'closing package request');
  out.authorization = auth[0] || null;
  if (out.proposal.status === 'approved') out.capitalization = await capitalizationStatus(supabase, { communityId: row.community_id, proposal: out.proposal });
  return out;
}

// The buyer's capitalization fee for a completed transfer: posted, prepared in Kat's queue, missing.
async function capitalizationStatus(supabase, { communityId, proposal }) {
  // A historical conversion correction owes no capitalization fee (Ed 2026-12-02).
  if (require('./conversion').isConversionCorrection(proposal)) return { status: 'not_applicable' };
  const TPKG = require('./transfer_package');
  const CS = require('../accounting/closing_statement');
  const cap = await CS.loadCapitalization(supabase, communityId);
  if (!cap.configured) return { status: 'not_configured' };
  const already = await TPKG.capitalizationAlready(supabase, { communityId, propertyId: proposal.property_id, proposalId: proposal.id, settlementDate: ymd(proposal.effective_start_date) });
  if (already) return { status: 'posted', note: already };
  const id = TPKG.capItemId(proposal.id);
  const runs = await must(supabase.from('accounting_runs').select('id, status, preview').eq('community_id', communityId).eq('process', 'journal_entry').in('status', ['prepared', 'approved', 'held', 'failed'])
    .order('created_at', { ascending: false }).limit(200), 'journal entry runs');
  const run = runs.find((r) => ((r.preview && r.preview.submitted) || []).some((i) => i.id === id));
  return run ? { status: 'prepared', run_id: run.id, run_status: run.status } : { status: 'missing' };
}

// A tenure's balance on the converted ledger (committed batches): charges less payments.
async function tenureBalance(supabase, tenureId) {
  const rows = await must(supabase.from('homeowner_transactions').select('amount_cents, transaction_upload_batches!inner(status)').eq('tenure_id', tenureId).eq('transaction_upload_batches.status', 'committed').limit(2000), 'tenure ledger');
  return (rows || []).reduce((t, r) => t + Number(r.amount_cents || 0), 0);
}

// PURE: the split of ONE closing check between the seller's and the buyer's accounts, from what the
// ledger says each owes: the seller's open balance first (the title company pays the seller's
// balance from the proceeds), then the buyer's capitalization fee, then the buyer's assessment.
// Returns { lines } (2 to 3 lines) or { single: true } when the check pays one account only.
function planCheckAllocation({ check, propertyId, documentId, sellerTenureId, buyerTenureId, sellerOpenCents, capitalizationCents }) {
  const amt = Number(check && check.amount_cents);
  if (!(amt > 0) || !sellerTenureId || !buyerTenureId) return { single: true, reason: 'no check amount or no completed transfer' };
  const memo = String((check && check.memo) || '').slice(0, 300);
  // Split only what the settlement statement says: the check names the seller's balance among what it pays.
  if (Number(sellerOpenCents || 0) > 0 && !/seller/i.test(memo)) return { single: true, reason: "the check memo does not say it pays the seller's balance; a person decides the split" };
  const basis = (what) => `${what}; closing check #${check.check_number || '?'}${memo ? `, memo "${memo}"` : ''}`.slice(0, 1000);
  const seller = Math.max(0, Math.min(Number(sellerOpenCents || 0), amt));
  let rest = amt - seller;
  const cap = Math.max(0, Math.min(Number(capitalizationCents || 0), rest)); rest -= cap;
  const lines = [];
  if (seller > 0) lines.push({ kind: 'owner_account', property_id: propertyId, tenure_id: sellerTenureId, funding_party: 'seller', purpose: 'assessment', amount_cents: seller, basis: basis("The seller's open balance on its own account, paid by the title company at closing"), evidence_document_id: documentId });
  if (cap > 0) lines.push({ kind: 'owner_account', property_id: propertyId, tenure_id: buyerTenureId, funding_party: 'buyer', purpose: 'capitalization_fee', amount_cents: cap, basis: basis("The buyer's capitalization fee, collected at closing"), evidence_document_id: documentId });
  if (rest > 0) lines.push({ kind: 'owner_account', property_id: propertyId, tenure_id: buyerTenureId, funding_party: 'buyer', purpose: 'assessment', amount_cents: rest, basis: basis("The buyer's prorated assessment, collected at closing"), evidence_document_id: documentId });
  if (lines.length < 2) return { single: true, reason: 'the check pays one account only', tenure_id: lines[0] ? lines[0].tenure_id : null };
  return { lines };
}

// Kat PREPARES the split of a single closing check after the transfer (never records it).
async function prepareCheckAllocation(supabase, facts, { dryRun = false } = {}) {
  const n = facts.notes || {};
  const assoc = (n.checks || []).filter((c) => isAssocCheck(c) && Number(c.amount_cents) > 0);
  if (assoc.length !== 1 || !facts.proposal || facts.proposal.status !== 'approved') return { status: 'not_applicable' };
  const c = assoc[0];
  const rc = (facts.receipts || []).find((r) => String(r.check_number || '') === String(c.check_number || '') && Number(r.amount_cents) === Number(c.amount_cents));
  if (!rc) return { status: 'not_applicable', reason: 'the check is not in Check Receipts' };
  if (!['scanned', 'matched', 'exception'].includes(rc.status)) return { status: 'not_applicable', reason: `the check is ${rc.status}` };
  const CR = require('../payments/check_receipts');
  if ((await CR.allocationLines(supabase, rc.id)).length) return { status: 'already_prepared', receipt_id: rc.id };
  // The same check already in Check Receipts another way (e.g. a seller payoff prepared at record-closing): a person decides.
  const twins = await must(supabase.from('homeowner_check_receipts').select('id').eq('community_id', facts.community_id).eq('check_number', c.check_number).eq('amount_cents', Number(c.amount_cents)).neq('status', 'voided').limit(5), 'same check');
  if (twins.some((x) => x.id !== rc.id)) return { status: 'needs_person', receipt_id: rc.id, reason: 'the same check is in Check Receipts more than once' };
  const CS = require('../accounting/closing_statement');
  const cap = await CS.loadCapitalization(supabase, facts.community_id);
  const plan = planCheckAllocation({ check: c, propertyId: n.property_id, documentId: facts.document_id, sellerTenureId: facts.proposal.seller_tenure_id, buyerTenureId: facts.proposal.buyer_tenure_id,
    sellerOpenCents: await tenureBalance(supabase, facts.proposal.seller_tenure_id), capitalizationCents: cap.configured ? cap.amount_cents : 0 });
  if (plan.single) {
    // One account (e.g. a resale's capitalization-fee check to the buyer): Kat matches it to the buyer's
    // account so it can be requested through the single-check record path (lib/authorization/check_records,
    // scope check_receipt_records, migration 590). Matching posts nothing; recording waits for the owner.
    const out = { status: 'single_account', receipt_id: rc.id, reason: plan.reason, record_path: 'check_receipt_records (lib/authorization/check_records)' };
    if (plan.tenure_id && plan.tenure_id === facts.proposal.buyer_tenure_id && rc.status === 'scanned' && !dryRun) {
      const m = await CR.confirmMatch(supabase, rc.id, { property_id: n.property_id, tenure_id: plan.tenure_id, note: 'Closing check from the scanned closing packet; pays the buyer account', actor: 'Kat Reed (AI accounting manager), closing follow-through' });
      out.matched = m && m.status;
    }
    return out;
  }
  if (dryRun) return { status: 'would_prepare', receipt_id: rc.id, lines: plan.lines };
  await CR.setAllocation(supabase, rc.id, { lines: plan.lines, actor: 'Kat Reed (AI accounting manager), closing follow-through' });
  return { status: 'prepared', receipt_id: rc.id, lines: plan.lines };
}

/**
 * Move one packet forward. Called on every event that can change its stage (filing, package
 * request, authorization, transfer, check stage change) and by the shared build's send gate.
 * Returns { stage, label, done, blocked_reason, next_action, notice, actions } or null (not a packet).
 */
async function advance(supabase, documentId, { wakeReason = 'closing_packet_event', dryRun = false } = {}) {
  let facts = await loadFacts(supabase, documentId);
  if (!facts) return null;
  const actions = [];
  // A transfer approved without its sale row: record it (record-keeping, no posting).
  if (facts.proposal && facts.proposal.status === 'approved' && !facts.recorded) {
    const r = await require('./closing_sale').recordExecutedClosing(supabase, { documentId, dryRun });
    actions.push({ action: 'record_sale', result: r.action, sale_id: r.sale_id || null, proposal_id: r.proposal_id || null, reason: r.reason || null });
    if (r.action === 'created') facts = await loadFacts(supabase, documentId);
  }
  // A single closing check that pays the seller and the buyer: Kat prepares its split.
  if (facts.proposal && facts.proposal.status === 'approved') {
    try { actions.push({ action: 'prepare_check_allocation', ...(await prepareCheckAllocation(supabase, facts, { dryRun })) }); }
    catch (e) { actions.push({ action: 'prepare_check_allocation', status: 'failed', error: e.message }); console.warn('[closing-completion] check allocation not prepared', JSON.stringify({ documentId, error: e.message })); }
  }
  const st = stageOf(facts);
  const notice = noticeFor(facts, st);
  let objective = null;
  if (!dryRun) objective = await require('./closing_packets').trackPacket(supabase, documentId, wakeReason);
  return { document_id: documentId, ...st, notice, actions, objective };
}

// Amanda's oversight: every outstanding closing (an open packet objective) with its stage.
async function outstandingClosings(supabase, { communityId = null, limit = 100 } = {}) {
  let q = supabase.from('objectives').select('title, next_action, accountable_persona, subject_refs, community:community_id(name)').like('subject_key', 'closing%:%')
    .in('status', ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human']).order('last_activity_at', { ascending: false }).limit(limit);
  if (communityId) q = q.eq('community_id', communityId);
  const rows = await must(q, 'outstanding closings');
  return rows.map((o) => ({ title: o.title, stage: (o.subject_refs || {}).stage || null, accountable: o.accountable_persona, community: o.community && o.community.name, next_action: o.next_action }));
}

module.exports = { advance, stageOf, noticeFor, loadFacts, capitalizationStatus, planCheckAllocation, prepareCheckAllocation, outstandingClosings, STAGES, STAGE_LABEL };

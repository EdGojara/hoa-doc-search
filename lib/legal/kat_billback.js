// ============================================================================
// lib/legal/kat_billback.js  (Ed 2026-12-02: Kat prepares an attorney invoice's owner bill-back for his review)
// ----------------------------------------------------------------------------
// Ed: "Kat should also prepare the attorney fee bill-back for invoice 280595 for my review, verifying the
// individual owner allocations and avoiding duplicate charges."
//
// The existing path only (Legal Invoice Review): the legal team (lib/legal/team.runLegalTeam: Emma confirms the AP
// record, Amanda researches each owner line, Kat verifies the treatment) keeps the review draft current; Ed's
// Approve Treatment (lib/legal/treatment.approveTreatment) is the only thing that posts the bill-back. On top of
// the team's own checks Kat verifies, per owner line:
//   identity    the allocation's lot is in the invoice's association, has an account number, and is the address
//               the invoice line names (association + property_id + account number, never a house number alone)
//   amount      the owner allocations of the line add up to the line
//   duplicates  the owner ledger has no attorney charge naming this invoice, no same-amount attorney charge on the
//               lot since the invoice date, and no live bill-back posting of this invoice
// Nothing here posts, approves or sends.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const usd = (c) => `$${(Number(c) / 100).toFixed(2)}`;
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };

/** PURE: the address an attorney line names ("Keller, Jerry G. - 19711 Bluff Canyon Way" -> "19711 Bluff Canyon Way"). */
function lineAddress(text) { const m = /(\d{3,6}\s+[A-Za-z][A-Za-z .'-]+)$/.exec(String(text || '').trim()); return m ? m[1].trim() : null; }

async function findInvoice(supabase, { community_id = null, invoice_number }) {
  let q = supabase.from('ap_invoices').select('id, community_id, vendor_invoice_number, invoice_date, total_cents, status').eq('vendor_invoice_number', String(invoice_number).trim());
  if (community_id) q = q.eq('community_id', community_id);
  const rows = await must(q.limit(3), 'ap invoice');
  return rows.length === 1 ? rows[0] : null;
}

/**
 * Prepare (refresh) the bill-back of one attorney invoice for the owner's Approve Treatment.
 * -> { ok, invoice, review_id, revision, lines: [...], owner_total_cents, ready, issues, kat_state }
 */
async function prepareBillback(supabase, { community_id = null, invoice_number, deps = {} }) {
  const inv = await findInvoice(supabase, { community_id, invoice_number });
  if (!inv) return { ok: false, error: 'invoice_not_found', detail: `no single AP invoice ${invoice_number}${community_id ? ' in that association' : ''}` };
  const team = await (deps.runLegalTeam || require('./team').runLegalTeam)(supabase, inv.id, { trigger: 'kat_charge_request' });
  if (team.skipped) return { ok: false, error: team.skipped, detail: team.reason || null };
  const R = require('./review_data');
  const d = await (deps.loadInvoice || R.loadInvoice)(supabase, inv.id);
  const lines = []; const issues = [];
  const props = new Map();
  const pids = [...new Set(((d.saved && d.saved.items) || []).flatMap((it) => (it.allocations || []).map((a) => a.property_id)).filter(Boolean))];
  if (pids.length) for (const p of await must(supabase.from('properties').select('id, community_id, street_address, trusted_account_number').in('id', pids), 'properties')) props.set(p.id, p);
  const OC = require('../accounting/owner_charges');
  for (const it of (d.saved && d.saved.items) || []) {
    const owner = (it.allocations || []).filter((a) => a.classification === 'homeowner_recoverable');
    const named = lineAddress(it.source_text);
    const line = { item_id: it.id, text: short(it.source_text, 160), amount_cents: Number(it.amount_cents), classification: (it.allocations || []).map((a) => a.classification).join(', ') || 'unallocated', owners: [] };
    for (const a of owner) {
      const p = props.get(a.property_id);
      const o = { property_id: a.property_id, allocation_id: a.id || null, amount_cents: Number(a.amount_cents), address: p && p.street_address, account_number: p && p.trusted_account_number, problems: [] };
      if (!p || p.community_id !== inv.community_id) o.problems.push('the lot is not in this association');
      else {
        if (!p.trusted_account_number) o.problems.push('no account number on file');
        if (named && !OC.sameStreet(named, p.street_address)) o.problems.push(`the invoice line names ${named}, the allocation is ${p.street_address}`);
        const prior = await must(supabase.from('homeowner_transactions').select('id, transaction_date, amount_cents, description').eq('property_id', a.property_id).in('charge_category', ['attorney_fee', 'attorney_fee_other'])
          .or(`description.ilike.%${String(inv.vendor_invoice_number).replace(/[%,()]/g, '')}%,and(amount_cents.eq.${Number(a.amount_cents)},transaction_date.gte.${String(inv.invoice_date).slice(0, 10)})`).limit(5), 'owner ledger');
        for (const r of prior) o.problems.push(`possible duplicate: owner ledger row ${r.id} ${usd(r.amount_cents)} on ${String(r.transaction_date).slice(0, 10)} (${short(r.description, 80)})`);
      }
      line.owners.push(o);
    }
    const alloc = owner.reduce((t, a) => t + Number(a.amount_cents), 0);
    if (owner.length && alloc !== Number(it.amount_cents) && !(it.allocations || []).some((a) => a.classification !== 'homeowner_recoverable')) line.problems = [`owner allocations ${usd(alloc)} do not equal the line ${usd(it.amount_cents)}`];
    for (const o of line.owners) for (const p of o.problems) issues.push(`${o.address || o.property_id}: ${p}`);
    for (const p of line.problems || []) issues.push(`${line.text}: ${p}`);
    lines.push(line);
  }
  const live = await must(supabase.from('legal_invoice_postings').select('id, status').eq('ap_invoice_id', inv.id).in('status', ['pending', 'posted']), 'bill-back postings').catch(() => []);
  if ((live || []).length) issues.push(`invoice ${inv.vendor_invoice_number} already has ${live.length} bill-back posting(s); nothing is charged twice`);
  const ownerTotal = lines.reduce((t, l) => t + l.owners.reduce((s, o) => s + o.amount_cents, 0), 0);
  const kat = team.kat || {};
  if (kat.issues && kat.issues.length) issues.push(...kat.issues.map((x) => short(typeof x === 'string' ? x : (x.text || JSON.stringify(x)), 200)));
  // Partial approval (Ed 2026-12-04): what posts now vs what is held, from the same plan Approve Treatment uses.
  const plan = await (deps.planTreatment || require('./treatment').planTreatment)(supabase, d);
  const held = (plan.held || []).map((h) => ({ item: h.item, allocation_id: h.allocation_id, property_id: h.property_id, amount_cents: h.amount_cents, reason: h.reason }));
  const heldIds = new Set(held.map((h) => h.allocation_id));
  for (const l of lines) for (const o of l.owners) if (o.allocation_id && heldIds.has(o.allocation_id)) o.held = true;
  // An identity or duplicate problem on an owner that is about to post still stops the approval; one on a held owner does not.
  const postingIds = new Set((plan.postings || []).map((x) => x.allocation_id));
  const tag = (o) => `${o.address || o.property_id}: `;
  const owners = lines.flatMap((l) => l.owners);
  const heldTags = owners.filter((o) => o.held).map(tag), postingTags = owners.filter((o) => postingIds.has(o.allocation_id)).map(tag);
  const postableIssues = issues.filter((x) => !heldTags.some((t) => x.startsWith(t)) || postingTags.some((t) => x.startsWith(t)));
  return { ok: true, invoice: { id: inv.id, number: inv.vendor_invoice_number, date: inv.invoice_date, total_cents: inv.total_cents, community_id: inv.community_id }, review_id: d.saved && d.saved.review ? d.saved.review.id : null,
    revision: d.saved && d.saved.review ? d.saved.review.revision : null, lines, owner_lines: lines.reduce((t, l) => t + l.owners.length, 0), owner_total_cents: ownerTotal,
    postable: plan.postable || null, postable_total_cents: plan.postable ? plan.postable.homeowner_cents : 0, held, held_total_cents: held.reduce((t, h) => t + h.amount_cents, 0),
    plan_ready: !!plan.ready, blocking: plan.blocking || [],
    ready: !!plan.ready && (plan.postings || []).length > 0 && !!kat.ready_for_owner_approval && !postableIssues.length, kat_state: kat.state || null, issues: [...new Set(issues)].slice(0, 40),
    approval: 'Ed approves the treatment in Legal Invoice Review (Approve Treatment); only then does the bill-back post. Held charges stay association expense until resolved.' };
}

/**
 * Kat's evaluation of a bankruptcy on ONE owner allocation (Ed 2026-12-04: "a dismissed bankruptcy should not automatically
 * prevent billing. Have Kat evaluate the actual circumstances and applicable restrictions."). Recorded on the allocation as
 * evidence kind 'kat_bankruptcy_evaluation'. Only a DISMISSED case with the conclusion 'permitted' (and a written basis)
 * makes the charge postable; an active case (automatic stay) stays held whatever is recorded. Nothing posts here: the
 * charge posts at Approve Treatment (or, on an approved review, at the next approval once migration 652 is applied).
 *   evaluation = { status: 'dismissed' | 'discharged' | 'active', conclusion: 'permitted' | 'not_permitted', basis, restrictions, charge_category }
 */
async function recordBankruptcyEvaluation(supabase, { ap_invoice_id, allocation_id, evaluation = {}, deps = {} }) {
  const KAT = require('./team').KAT;
  const R = require('./review_data');
  const S = require('./review_suggest');
  const d = await (deps.loadInvoice || R.loadInvoice)(supabase, ap_invoice_id);
  if (!d || !d.saved || !d.saved.review) return { ok: false, error: 'no_review' };
  const e = { status: evaluation.status, conclusion: evaluation.conclusion, basis: String(evaluation.basis || '').trim(), restrictions: evaluation.restrictions || null };
  if (!['dismissed', 'discharged', 'active'].includes(e.status)) return { ok: false, error: 'status_required', detail: 'status is dismissed, discharged or active' };
  if (!['permitted', 'not_permitted'].includes(e.conclusion)) return { ok: false, error: 'conclusion_required' };
  if (e.basis.length < 20) return { ok: false, error: 'basis_required', detail: 'state the circumstances and the restrictions considered' };
  let target = null;
  for (const it of d.saved.items || []) for (const a of it.allocations || []) if (a.id === allocation_id) target = a;
  if (!target || !target.property_id) return { ok: false, error: 'allocation_not_found' };
  const permitted = e.status === 'dismissed' && e.conclusion === 'permitted';
  if (e.status === 'active' && e.conclusion === 'permitted') return { ok: false, error: 'active_bankruptcy', detail: 'an active bankruptcy (automatic stay) stays held; no owner charge' };
  const category = evaluation.charge_category || target.charge_category || (/Work type: deed restriction/i.test(String(target.note || '')) ? 'attorney_fee_other' : /Work type: collections/i.test(String(target.note || '')) ? 'attorney_fee' : null);
  if (permitted && !category) return { ok: false, error: 'charge_category_required' };
  const classification = permitted ? 'homeowner_recoverable' : target.classification === 'homeowner_recoverable' ? 'needs_review' : target.classification;
  const note = `Kat (AI): bankruptcy ${e.status}; ${permitted ? 'charge permitted' : 'charge not permitted'}: ${e.basis}`.slice(0, 1000);
  const evidence = Object.assign({ kind: 'kat_bankruptcy_evaluation', agent: KAT, at: new Date().toISOString().slice(0, 10) }, e);
  if (d.saved.review.status === 'approved') {
    const r = await supabase.rpc('legal_review_resolve_held', { p_ap_invoice_id: ap_invoice_id, p_allocation_id: allocation_id, p_actor: KAT, p_classification: classification,
      p_charge_category: permitted ? category : null, p_evidence: evidence, p_note: note });
    if (r.error && /legal_review_resolve_held|schema cache|does not exist/i.test(r.error.message || '')) return { ok: false, error: 'migration_pending', detail: 'Recording an evaluation on an approved review needs migration 652.' };
    if (r.error) throw r.error;
    return r.data && r.data.ok ? { ok: true, approved_review: true, permitted, allocation_id } : { ok: false, error: (r.data && r.data.error) || 'resolve_failed' };
  }
  const items = d.saved.items.map((it) => ({ source_line_ids: it.source_line_ids, matter_ref: it.matter_ref, service_date: it.service_date_source === 'staff' ? it.service_date : null,
    allocations: it.allocations.map((a) => {
      const det = (a.evidence || []).find((x) => x && x.kind === 'agent_determination');
      const keep = { amount_cents: a.amount_cents, classification: a.classification, property_id: a.property_id || null, charge_category: a.charge_category || null, note: a.note || null,
        confirmed: (a.evidence || []).some((x) => x.kind === 'staff_confirmed' && !/(claude|ai-review|-ai@)/i.test(String(x.value || ''))),
        determination: det ? Object.assign({ basis: det.basis, at: det.at }, det.resolves ? { resolves: det.resolves } : {}) : null,
        bankruptcy_evaluation: S.katBankruptcyEvaluation(a) };
      if (a.id !== allocation_id) return keep;
      return Object.assign(keep, { classification, charge_category: permitted ? category : null, note: `${note}${a.note ? ` | ${a.note}` : ''}`.slice(0, 1000), bankruptcy_evaluation: e });
    }) }));
  const built = R.buildDraft(d, { items }, KAT);
  if (built.errors) return { ok: false, error: 'draft_invalid', detail: built.errors.slice(0, 5) };
  const rec = built.reconciliation;
  const { data, error } = await supabase.rpc('legal_review_save_draft', {
    p_ap_invoice_id: d.invoice.id, p_community_id: d.invoice.community_id, p_base_revision: d.saved.review.revision, p_actor: KAT, p_items: built.items,
    p_summary: { items: built.items.length, invoice_total_cents: rec.invoice_total_cents, allocated_cents: rec.allocated_cents, reconciled: rec.reconciled, prepared_by: 'Kat (AI): bankruptcy evaluation' },
  });
  if (error) throw error;
  if (!data || !data.ok) return { ok: false, error: (data && data.error) || 'save_failed' };
  return { ok: true, revision: data.revision, permitted, allocation_id };
}

/** PURE: the owner allocation of one lot on a prepared bill-back. */
function allocationFor(prep, propertyId) {
  for (const l of (prep && prep.lines) || []) for (const o of l.owners) if (o.property_id === propertyId) return { ...o, line: l.text };
  return null;
}

module.exports = { lineAddress, findInvoice, prepareBillback, allocationFor, recordBankruptcyEvaluation };

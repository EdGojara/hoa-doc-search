// ============================================================================
// lib/legal/kat_bankruptcy_evaluation.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed: "a dismissed bankruptcy should not automatically prevent billing. Have Kat evaluate the actual circumstances
// and applicable restrictions." Kat records her evaluation on the one owner allocation; lib/legal/review_suggest
// triageItem decides what it clears (a dismissed case, conclusion permitted, written basis; never an active case);
// lib/legal/treatment buildPlan posts or holds that allocation alone. Nothing here posts.
// ============================================================================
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

module.exports = { recordBankruptcyEvaluation };

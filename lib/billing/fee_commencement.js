// ============================================================================
// lib/billing/fee_commencement.js  (Ed 2026-11-29: management fees begin at a triggering event)
// ----------------------------------------------------------------------------
// Ed (August Meadows): no Bedrock management fees until the first home closes to an individual homeowner, not a
// builder; nothing accrued or invoiced for the period before it. The rule lives where it was recorded,
// communities.profile.management_fee_trigger, now with a structured commencement:
//   { rule, ed_words, ...,                       (as recorded)
//     trigger: 'first_individual_owner_closing', the event that starts the fees
//     fees_commence_on: 'YYYY-MM-DD' | null,     the confirmed date (null = not occurred: NO fees)
//     confirmed_by, confirmed_at, confirmation_evidence }
// The legacy field first_homeowner_closing_date is read as the date when fees_commence_on is absent.
// A community with no management_fee_trigger is not gated (fees as the contract says).
//
// Honored by the Bedrock fee invoice (api/billing.js draft and generate: the fixed management-fee invoice),
// posting a Bedrock invoice into the association's AP (lib/billing/post_fee_to_ap.js), and Kat's recurring-
// expense review (no "missing management fee" accrual before the date). A closing to an individual (home_sales)
// proposes the date; Kat confirms it (confirm()), never automatically.
// ============================================================================
const day = (d) => (d ? String(d).slice(0, 10) : null);
const TRIGGERS = new Set(['first_individual_owner_closing', 'date']);
const BUILDER_WORDS = /\b(homes?|builders?|building|llc|l\.l\.c|inc|ltd|lp|l\.p|corp|corporation|company|co|development|developers?|construction|communities|partners|properties|holdings|trust|title)\b/i;

/** PURE: the commencement of a community's fees from its profile. */
function commencement(profile) {
  const t = profile && profile.management_fee_trigger;
  if (!t) return { gated: false };
  const on = day(t.fees_commence_on) || day(t.first_homeowner_closing_date) || null;
  return { gated: true, trigger: TRIGGERS.has(t.trigger) ? t.trigger : 'first_individual_owner_closing', fees_commence_on: on, rule: t.rule || null, confirmed_by: t.confirmed_by || null };
}

/**
 * PURE: how much of a service period's management fees may be billed or accrued.
 * -> { allowed: true, factor: 1 } | { allowed: false, factor: 0, reason } | { allowed: true, factor: <1, partial: true, from }
 * A period that ends before the date, or any period while the date is unset: nothing. A period that starts on or
 * after it: in full. The period containing it: the days from the date on (never a day before it).
 */
function feesForPeriod(c, periodStart, periodEnd) {
  if (!c || !c.gated) return { allowed: true, factor: 1 };
  const S = day(periodStart); const E = day(periodEnd);
  if (!c.fees_commence_on) return { allowed: false, factor: 0, reason: `management fees have not commenced: ${c.rule || 'the triggering event has not occurred'} (no commencement date is recorded)` };
  const on = c.fees_commence_on;
  if (E < on) return { allowed: false, factor: 0, reason: `management fees commence ${on}; this period ends ${E}` };
  if (S >= on) return { allowed: true, factor: 1 };
  const days = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5) + 1;
  return { allowed: true, factor: days(on, E) / days(S, E), partial: true, from: on, text: `management fees commence ${on}: ${days(on, E)} of ${days(S, E)} days of this period` };
}

/** PURE: apply the commencement to fee lines ({ qty, unit_price, amount }); returns { lines, gate }. */
function applyToLines(lines, gate, money = (n) => Math.round(Number(n) * 100) / 100) {
  if (!gate || gate.factor === 1) return { lines, gate };
  if (!gate.allowed) return { lines: [], gate };
  return { lines: lines.map((l) => ({ ...l, unit_price: money(Number(l.unit_price) * gate.factor), amount: money(Number(l.amount) * gate.factor), description: `${l.description} (from ${gate.from})` })), gate };
}

async function forCommunity(supabase, communityId) {
  const { data, error } = await supabase.from('communities').select('profile').eq('id', communityId).limit(1);
  if (error) throw new Error(`community profile: ${error.message}`);
  const row = Array.isArray(data) ? data[0] : data;
  return commencement((row && row.profile) || {});
}

/** PURE: does a buyer look like an individual homeowner (not a builder, developer or entity)? */
const isIndividual = (name) => !!String(name || '').trim() && !BUILDER_WORDS.test(String(name));

/** Read-only: the earliest recorded closing to an individual, proposed for Kat to confirm (never written here). */
async function propose(supabase, communityId) {
  const c = await forCommunity(supabase, communityId);
  if (!c.gated) return { gated: false };
  const { data, error } = await supabase.from('home_sales').select('id, property_id, closing_date, buyer_name, status, source_document_id').eq('community_id', communityId).not('closing_date', 'is', null).order('closing_date').limit(500);
  if (error) throw new Error(`home sales: ${error.message}`);
  const hits = (data || []).filter((h) => isIndividual(h.buyer_name));
  const first = hits[0] || null;
  return { gated: true, fees_commence_on: c.fees_commence_on, proposal: first ? { date: day(first.closing_date), home_sale_id: first.id, property_id: first.property_id, source_document_id: first.source_document_id || null,
    text: `first recorded closing to an individual buyer on ${day(first.closing_date)} (home sale ${first.id}); confirm it to start the management fees` } : null,
    skipped: (data || []).filter((h) => !isIndividual(h.buyer_name)).map((h) => ({ home_sale_id: h.id, closing_date: day(h.closing_date), why: h.buyer_name ? 'the buyer reads as a builder or entity' : 'no buyer name' })) };
}

/** Kat confirms the commencement date (a recorded configuration change with its evidence); nothing is billed here. */
async function confirm(supabase, communityId, { date, actor, evidence }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw Object.assign(new Error('the commencement date (YYYY-MM-DD) is required'), { code: 'invalid_input' });
  if (!String(actor || '').trim()) throw Object.assign(new Error('who confirms it is required'), { code: 'invalid_input' });
  if (!evidence || typeof evidence !== 'object' || !Object.keys(evidence).length) throw Object.assign(new Error('the evidence (the closing to an individual) is required'), { code: 'invalid_input' });
  const { data, error } = await supabase.from('communities').select('profile').eq('id', communityId).single();
  if (error) throw new Error(`community profile: ${error.message}`);
  const p = data.profile || {}; const t = p.management_fee_trigger;
  if (!t) throw Object.assign(new Error('this community has no management-fee trigger to confirm'), { code: 'invalid_state' });
  if (t.fees_commence_on && t.fees_commence_on !== date) throw Object.assign(new Error(`management fees already commence ${t.fees_commence_on}; a different date is the owner's change`), { code: 'invalid_state' });
  const next = { ...p, management_fee_trigger: { ...t, trigger: t.trigger || 'first_individual_owner_closing', fees_commence_on: date, first_homeowner_closing_date: t.first_homeowner_closing_date || date, confirmed_by: String(actor).trim(), confirmed_at: new Date().toISOString(), confirmation_evidence: evidence } };
  const { error: ue } = await supabase.from('communities').update({ profile: next }).eq('id', communityId);
  if (ue) throw new Error(`community profile update: ${ue.message}`);
  return next.management_fee_trigger;
}

module.exports = { commencement, feesForPeriod, applyToLines, forCommunity, propose, confirm, isIndividual };

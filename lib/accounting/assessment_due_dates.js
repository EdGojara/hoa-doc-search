// ============================================================================
// lib/accounting/assessment_due_dates.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// THE applicable due date of an annual assessment, for every consumer:
//   assessment billing (each charge's due_date), the statement and its coupon, the homeowner
//   portal (My Account, the upcoming-assessment line), delinquency and late fees, and the
//   interest engine (which reads the charge's recorded due_date).
// Ed: "Use the governing-document due dates for each section of Canyon Gate ... The assessment
// statements, coupons, homeowner portal, delinquency calculations and interest engine must all use
// the same applicable due date. Do not change historical charges or due dates automatically."
//
// Source of truth: migration 633. assessment_due_date_rules (per association, or per section, with the
// provision quoted) and property_assessment_sections (each lot's section from its county record). The
// SQL function assessment_due_date(property, fiscal_year) and resolve() below apply the SAME rule:
//   the lot's section rule, else the association-wide rule (section NULL), the latest whose
//   effective_from_year <= the fiscal year; none -> null.
// An association with no rules is not configured: callers keep their own date (unchanged behavior).
// An association WITH rules and a lot that resolves to null: callers refuse for that lot, never guess.
// Read only. Nothing here writes.
// ============================================================================
'use strict';
const { fetchAllQuery } = require('../db/fetch_all');

const MISSING = /assessment_due_date_rules|property_assessment_sections|does not exist|schema cache|PGRST20[25]/i;
const pad = (n) => String(n).padStart(2, '0');

/** PURE. The due date (YYYY-MM-DD) for a lot, or null. rules: rows of assessment_due_date_rules for its association. */
function resolve(rules, section, fiscalYear) {
  const y = Number(fiscalYear);
  if (!Number.isInteger(y)) return null;
  const ok = (rules || []).filter((r) => Number(r.effective_from_year) <= y && (r.section == null || (section != null && String(r.section) === String(section))));
  if (!ok.length) return null;
  ok.sort((a, b) => (a.section == null) - (b.section == null) || Number(b.effective_from_year) - Number(a.effective_from_year));
  const r = ok[0];
  return { due_date: `${y}-${pad(r.due_month)}-${pad(r.due_day)}`, rule_id: r.id || null, section: r.section == null ? null : String(r.section), provision: r.provision || null };
}

/**
 * The association's due dates for a fiscal year.
 * -> { configured, rules, forProperty(id) -> { due_date, section, rule_id, provision } | null }
 * configured=false (no rules, or migration 633 not applied): every caller keeps its existing date.
 */
// A statement run asks once per lot: the association's rules and sections are read once per client, association
// and year for a minute (read-only configuration; a new rule is seen within a minute).
const CACHE = new WeakMap(); const TTL_MS = 60 * 1000;
async function dueDatesFor(supabase, { communityId, fiscalYear }) {
  const key = `${communityId}|${fiscalYear}`;
  const m = (supabase && typeof supabase === 'object') ? (CACHE.get(supabase) || (CACHE.set(supabase, new Map()), CACHE.get(supabase))) : null;
  const hit = m && m.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = await loadDueDates(supabase, { communityId, fiscalYear });
  if (m) m.set(key, { at: Date.now(), value });
  return value;
}
async function loadDueDates(supabase, { communityId, fiscalYear }) {
  const none = { configured: false, rules: [], forProperty: () => null, sections: new Map() };
  if (!communityId) return none;
  const { data: rules, error } = await supabase.from('assessment_due_date_rules')
    .select('id, community_id, section, due_month, due_day, effective_from_year, provision, source_library_document_id').eq('community_id', communityId).limit(500);
  if (error) { if (MISSING.test(error.message || '')) return none; throw new Error(`due-date rules: ${error.message}`); }
  if (!rules || !rules.length) return none;
  const needSections = rules.some((r) => r.section != null);
  const sections = new Map();
  if (needSections) {
    const rows = await fetchAllQuery(() => supabase.from('property_assessment_sections').select('property_id, section').eq('community_id', communityId), { orderBy: 'property_id' });
    for (const s of rows) sections.set(s.property_id, String(s.section));
  }
  return { configured: true, rules, sections, forProperty: (propertyId) => { const r = resolve(rules, sections.get(propertyId) ?? null, fiscalYear); return r ? { ...r, section: sections.get(propertyId) ?? null } : null; } };
}

/** One lot. -> { configured, due_date|null, section, provision } */
async function dueDateFor(supabase, { communityId, propertyId, fiscalYear }) {
  const d = await dueDatesFor(supabase, { communityId, fiscalYear });
  if (!d.configured) return { configured: false, due_date: null };
  const r = d.forProperty(propertyId);
  return { configured: true, due_date: r ? r.due_date : null, section: r ? r.section : (d.sections.get(propertyId) ?? null), provision: r ? r.provision : null, rule_id: r ? r.rule_id : null };
}

module.exports = { resolve, dueDatesFor, dueDateFor };

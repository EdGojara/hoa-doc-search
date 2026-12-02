// Reserve plan inputs (Ed 2026-10-11). The calculation itself lives in
// public/js/reserve_plan_core.js so the budget editor and the proposed-budget
// statement / PDF run the same code; this module only loads what it needs.
'use strict';

const core = require('../../public/js/reserve_plan_core');

// Planned capital projects for (community, fiscal year). Before migration 512 the
// GL account / timing / review columns do not exist: projects are read without
// them (columns_ready false) and cannot be saved with a GL account yet.
async function loadReservePlanProjects(supabase, { community_id, fiscal_year }) {
  const base = (cols) => supabase.from('reserve_budget_items').select(cols)
    .eq('community_id', community_id).eq('fiscal_year', Number(fiscal_year))
    .order('sort_order', { ascending: true }).order('created_at', { ascending: true }).limit(500);
  let r = await base('id, project_name, category, planned_amount_cents, note, sort_order, account_id, planned_month, review_status');
  let columns_ready = true;
  if (r.error && /account_id|planned_month|review_status|does not exist|schema cache/i.test(r.error.message || '')) {
    columns_ready = false;
    r = await base('id, project_name, category, planned_amount_cents, note, sort_order');
  }
  if (r.error) throw new Error(`reserve_budget_items: ${r.error.message}`);
  const projects = (r.data || []).map((p) => withoutUnsupportedStatus({ ...p, account_id: p.account_id || null, planned_month: p.planned_month || null, review_status: p.review_status || 'planned' }));
  // Once any project carries a GL account the year's plan is project-based: the saved
  // reserve expense lines are derived from the projects, not independent amounts.
  return { projects, columns_ready, plan_saved: projects.some((p) => p.account_id) };
}

// Ed 2026-12-02: never classify a project as deferred (or carried over) because evidence of completion was not
// located; a reserve study, historical budget or vendor proposal does not establish that work remains outstanding.
// A project's status is completed / contracted / planned / deferred / unverified from evidence (lib/statements/
// REPORTING_STANDARD.md). A deferral or 'nothing paid' claim in a project's name or note is not evidence: it is
// removed from what prints and the project is marked status_unverified, so the claim never reaches a report.
const DEFERRAL_CLAIM = /\s*\((?:deferred|carried (?:over|forward))[^)]*\)|\b(?:deferred|carried (?:over|forward)) from (?:19|20)\d{2}\b|\bno deposit has been paid\.?/gi;
function withoutUnsupportedStatus(p) {
  if (p.review_status === 'deferred') return p;   // an evidence-backed status, if the schema ever records one
  const hit = DEFERRAL_CLAIM.test(`${p.project_name || ''} ${p.note || ''}`); DEFERRAL_CLAIM.lastIndex = 0;
  if (!hit) return p;
  const clean = (s) => String(s || '').replace(DEFERRAL_CLAIM, '').replace(/\s{2,}/g, ' ').replace(/\s+([.,;])/g, '$1').trim();
  return { ...p, project_name: clean(p.project_name), note: clean(p.note), status_unverified: true, removed_claim: true };
}

module.exports = { withoutUnsupportedStatus, loadReservePlanProjects, computeReservePlan: core.computeReservePlan, transferIntoReserve: core.transferIntoReserve, monthLabel: core.monthLabel };

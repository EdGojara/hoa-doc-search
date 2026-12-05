// ============================================================================
// lib/acc/portal_view.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// WHAT A HOMEOWNER SEES OF THEIR ARCHITECTURAL APPLICATIONS, from the ONE case
// record (acc_decisions, via lib/acc/address_cases) that Annie, the ACC queue
// and Homeowner 360 use. Before this, the portal read community_applications,
// so a case that came in by email never showed in the portal, and a portal row
// that was decided through another door said "In review" forever.
//
// Homeowner-facing rules:
//   * no reference or case numbers (Ed 2026-12-04);
//   * only applications from this owner's tenure: a prior owner's applications
//     and correspondence are theirs, not the buyer's;
//   * plain status words, never internal stages (gates, holds, routes).
// A portal submission not yet on a case (the review is still running, or the
// intake failed and staff will file it) shows as "Received", so a homeowner
// never sees their submission vanish.
// ============================================================================
const { accCasesForAddress } = require('./address_cases');
const { normalizeAddress } = require('../entity_resolution');

const canon = (a) => { try { return normalizeAddress(a).canonical || null; } catch (_) { return null; } };
const day = (iso) => (iso ? String(iso).slice(0, 10) : null);

/** Pure: one acc_decisions case (with its effective decision) -> the homeowner's view. */
function homeownerCaseView(row = {}) {
  const st = String(row.status || '');
  const dt = String((row.effective && row.effective.decision_type) || row.decision_type || '');
  let status = 'in_review'; let label = 'In review';
  if (st === 'awaiting_info') { status = 'info_requested'; label = 'Information requested'; }
  if (st === 'decided') {
    if (dt === 'approved') { status = 'approved'; label = 'Approved'; }
    else if (dt === 'approved_with_conditions') { status = 'approved'; label = 'Approved with conditions'; }
    else if (dt === 'denied') { status = 'denied'; label = 'Not approved'; }
    else { status = 'closed'; label = 'Closed'; }
  }
  const decided = st === 'decided';
  return {
    id: row.id,
    project: row.project_summary || 'Architectural request',
    status, status_label: label,
    submitted_at: row.received_at || row.created_at || null,
    decided_at: decided ? ((row.effective && row.effective.finalized_at) || row.decided_at || null) : null,
    letter_available: decided && ['approved', 'denied'].includes(status),
    open: !decided,
  };
}

/** Pure: a portal submission not yet on a case. */
function receivedView(app = {}) {
  const d = app.application_data || {};
  const text = String(d.description || d.project_description || '').replace(/\s+/g, ' ').trim();
  return {
    id: null, portal_application_id: app.id,
    project: text ? (text.length > 90 ? text.slice(0, 87) + '...' : text) : 'Architectural request',
    status: 'received', status_label: 'Received',
    submitted_at: app.submitted_at || app.created_at || null, decided_at: null, letter_available: false, open: true,
  };
}

// The current owner's tenure start for the lot (null when unknown: then nothing
// is hidden by date, but the lot scope still applies).
async function ownerSince(supabase, propertyId) {
  if (!propertyId) return null;
  const { data, error } = await supabase.from('ownership_tenures')
    .select('start_date').eq('property_id', propertyId).eq('kind', 'owner').is('end_date', null)
    .order('start_date', { ascending: false }).limit(1);
  if (error) { console.warn('[acc portal_view] tenure read failed:', error.message); return null; }
  return (data && data[0] && data[0].start_date) || null;
}

/**
 * The lot's applications for the signed-in owner. property: { id, community_id, street_address }.
 * Throws on a case-read error (an unreadable record must never look like "none").
 */
async function applicationsForLot(supabase, property, { since = undefined } = {}) {
  if (!property || !property.community_id || !property.street_address) return [];
  const from = since === undefined ? await ownerSince(supabase, property.id) : since;
  const inTenure = (iso) => !from || !iso || day(iso) >= day(from);
  const cases = await accCasesForAddress(supabase, { communityId: property.community_id, address: property.street_address, select: 'received_at' });
  const views = cases.filter((c) => inTenure(c.received_at || c.created_at)).map(homeownerCaseView);

  // Portal submissions still waiting for their case.
  const target = canon(property.street_address);
  const { data: apps, error } = await supabase.from('community_applications')
    .select('id, property_address, application_data, submitted_at, created_at, final_status, acc_decision_id, service_type')
    .eq('community_id', property.community_id).is('acc_decision_id', null)
    .not('final_status', 'in', '(withdrawn,closed,draft)')
    .order('submitted_at', { ascending: false }).limit(50);
  if (error) throw new Error(`portal applications read failed: ${error.message}`);
  for (const a of apps || []) {
    if (!/arc/i.test(a.service_type || '') || canon(a.property_address) !== target) continue;
    if (!inTenure(a.submitted_at || a.created_at)) continue;
    views.push(receivedView(a));
  }
  return views.sort((a, b) => String(b.submitted_at || '').localeCompare(String(a.submitted_at || '')));
}

/**
 * The decision letter in effect for one of this lot's decided applications: the
 * letter that states the decision and any conditions attached to it. Only a case
 * this owner can see on this lot (applicationsForLot: lot + tenure), and only once
 * a letter exists. A revised decision serves the latest sealed letter; a case
 * decided before sealed records serves its stored letter.
 * -> { pdf: Buffer } | null (not this owner's case, or no letter). Throws on a read error.
 */
async function decisionLetterFor(supabase, property, caseId, deps = {}) {
  if (!caseId) return null;
  const visible = deps.visible || await applicationsForLot(supabase, property);
  const v = visible.find((a) => a.id === caseId);
  if (!v || !v.letter_available) return null;
  const { data: dec, error } = await supabase.from('acc_decisions')
    .select('id, community_id, status, finalization_id, letter_pdf_storage_path').eq('id', caseId).maybeSingle();
  if (error) throw new Error(`case read failed: ${error.message}`);
  if (!dec || dec.status !== 'decided' || dec.community_id !== property.community_id) return null;
  const sealed = await (deps.sealedArtifact || require('./finalized').sealedArtifact)(supabase, dec, 'letter');
  if (sealed) return { pdf: sealed };
  if (!dec.letter_pdf_storage_path) return null;
  const { data: blob, error: dErr } = await supabase.storage.from('documents').download(dec.letter_pdf_storage_path);
  if (dErr || !blob) throw new Error(`decision letter not found (${dErr ? dErr.message : 'empty'})`);
  return { pdf: Buffer.from(await blob.arrayBuffer()) };
}

module.exports = { applicationsForLot, homeownerCaseView, receivedView, ownerSince, decisionLetterFor };

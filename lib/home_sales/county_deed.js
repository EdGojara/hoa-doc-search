// ============================================================================
// lib/home_sales/county_deed.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Reese reviews a recorded deed named on a statement mailing hold and resolves the hold
// herself. Ed 12/1: "have Reese obtain and review recorded deed <instrument>. If it confirms
// our existing ownership records, she can resolve the document hold under her existing
// authority. If there is an ownership discrepancy, reclassify it as an ownership hold
// reserved for me."
//
// SOURCES (public only; no login, no CAPTCHA, no contact with anyone):
//   clerk       Fort Bend County Clerk Official Public Records (ccweb.co.fort-bend.tx.us, the
//               link on the county's Online Record Search page). Its robots.txt is
//               "User-agent: * / Disallow: /", so trustEd NEVER fetches it automatically. The
//               deed IMAGE and the clerk's grantor/grantee index are therefore not obtained
//               here; that is a stated capability gap, not a silent omission.
//   fbcad_roll  the Fort Bend Central Appraisal District roll record for the parcel (public
//               bulk download from fbcad.org, robots allows it), as already loaded into trustEd:
//                 ownership_start_date_corrections (migration 553): instrument, deed date, CAD
//                   reference, property number, roll file SHA-256, source URL, and the fact
//                   that the county owner name agreed with ours for THIS ownership period;
//                 appraisal_records (migration 122): the county owner name, acquisition date.
//               The roll names the deed's GRANTEE as the owner of record; it carries no grantor.
//
// THE LOT is resolved by association + property id + account number (the hold's own, and the
// association's account index must map that account to that property). Never by house number.
//
// OUTCOMES
//   match         instrument on the roll for this parcel, the current ownership period agrees
//                 with the deed date, the owner name agrees (now, or verified for this same
//                 period by migration 553), and the lot has a current owner contact.
//                 -> Reese releases a routine hold through statement_hold_release with her
//                    review audit event as the evidence (validated by the database against the
//                    lot). A restricted or owner-reserved hold, or one with release requirements
//                    (migration 638), is NOT hers to release: she satisfies what she can and
//                    leaves the release to the owner.
//   discrepancy   any of those disagrees -> statement_hold_reclassify to 'ownership', reserved
//                 for the owner, resolution owner Ed (stricter only; the database enforces it).
//   unverifiable  no county record for that instrument on this lot -> nothing changes; the
//                 finding is recorded.
//
// The county record Reese relied on is stored as a library_documents row (category
// 'county_record', internal only, never indexed) with the source URL, retrieval time and
// SHA-256, linked to the lot. Every step is an AI audit event under Reese's own identity
// (migration 617: actor_persona 'reese', authority_class 'statement_hold_review'), with
// provenance 'teammate_independent' (migration 631).
// Record ownership: association_record (ownership evidence for the lot).
// ============================================================================
const crypto = require('crypto');

const PERSONA = 'reese';
const ACTOR = 'Reese Calloway (AI resale and closings)';
const BY = { who: ACTOR, provenance: 'teammate_independent' };
const AUTHORITY_CLASS = 'statement_hold_review';
const CATEGORY = 'county_record';
const RESTRICTED = new Set(['legal', 'counsel_review', 'ownership', 'owner_decision']);
const CLERK = Object.freeze({
  name: 'Fort Bend County Clerk Official Public Records',
  url: 'https://ccweb.co.fort-bend.tx.us/',
  search_page: 'https://fortbendcountytx.gov/government/departments/county-clerk/online-record-search',
  automated: false,
  why: 'the clerk\'s site robots.txt disallows every automated agent (User-agent: * Disallow: /); trustEd does not fetch it. The deed image and the clerk\'s grantor index need a person (or a purchased copy).',
});
const SETTLEMENT_WINDOW_DAYS = 60;   // a closing settles before (or on) the day its deed is recorded

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const day = (d) => (d ? String(d).slice(0, 10) : null);
const digits = (s) => String(s == null ? '' : s).replace(/\D/g, '');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PURE: the instrument number a hold's reason names ("recorded deed 2023017640"), or null. */
function instrumentFromReason(reason) {
  const m = String(reason || '').match(/(?:deed|instrument)[^0-9]{0,30}(\d{7,14})/i);
  return m ? m[1] : null;
}

/** PURE: county dates come as 'YYYY-MM-DD' or 'Feb 24 2023 12:00AM'. */
function isoDate(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s.replace(/\s+\d{1,2}:\d{2}(AM|PM)$/i, ''));
  return Number.isNaN(d.getTime()) ? null : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

// ---------------------------------------------------------------- names (PURE)
const NOISE = new Set(['ETUX', 'ETVIR', 'ET', 'UX', 'VIR', 'AL', 'AND', 'THE', 'JR', 'SR', 'II', 'III', 'IV', 'MR', 'MRS', 'MS', 'DR', 'TR', 'TRUSTEE', 'TRUSTEES', 'LIVING', 'REVOCABLE', 'FAMILY', 'EST', 'ESTATE', 'OF']);
function nameTokens(s) {
  return String(s || '').toUpperCase().replace(/&/g, ' ').replace(/[^A-Z0-9 ]+/g, ' ').split(/\s+/).filter((t) => t.length >= 2 && !NOISE.has(t));
}
/** 'match' (some owner's first AND last name are on the county name), 'partial' (a surname only), 'differs', or null (nothing to compare). */
function compareNames(countyName, owners) {
  const c = new Set(nameTokens(countyName));
  const people = (owners || []).map((o) => nameTokens(o)).filter((t) => t.length);
  if (!c.size || !people.length) return null;
  if (people.some((t) => t.length >= 2 && c.has(t[0]) && c.has(t[t.length - 1]))) return 'match';
  if (people.some((t) => t.length === 1 && c.has(t[0]))) return 'match';
  if (people.some((t) => t.some((x) => x.length >= 3 && c.has(x)))) return 'partial';
  return 'differs';
}

// ---------------------------------------------------------------- the decision (PURE)
/**
 * compare({ instrument, roll, current }) ->
 *   { outcome: 'match'|'discrepancy'|'unverifiable', checks: [{ check, result, detail }], problems: [] }
 * roll    { instrument, deed_date, owner_name, verified_tenure_id, verified_owner_name_at } (null = no county record)
 * current { tenure_id, start_date, start_date_basis, owners: [full_name], contact_ids: [], mailing: bool }
 */
function compare({ instrument, roll, current }) {
  const checks = []; const problems = [];
  const add = (check, result, detail) => { checks.push({ check, result, detail }); if (result === 'differs') problems.push(detail); };
  if (!roll) {
    add('county_record', 'missing', `no county record for instrument ${instrument} on this lot`);
    return { outcome: 'unverifiable', checks, problems };
  }
  if (roll.instrument && digits(roll.instrument) !== digits(instrument)) {
    add('instrument', 'differs', `the county roll lists instrument ${roll.instrument} for this parcel, not ${instrument}`);
  } else if (roll.instrument) add('instrument', 'match', `the county roll lists instrument ${instrument} for this parcel`);
  else add('instrument', 'missing', 'the county roll record carries no instrument number');

  const deed = isoDate(roll.deed_date);
  if (!current || !current.tenure_id) add('ownership_period', 'differs', 'trustEd has no current ownership period for this lot');
  else if (!deed) add('ownership_period', 'missing', 'the county record has no deed date');
  else if (roll.verified_tenure_id && roll.verified_tenure_id === current.tenure_id) add('ownership_period', 'match', `the current ownership period is the one the county deed of ${deed} was matched to`);
  else if (!current.start_date) add('ownership_period', 'missing', `the current ownership period has no start date to compare with the deed date ${deed}`);
  else {
    const gap = daysBetween(day(current.start_date), deed);   // deed recorded this many days after the period began
    if (gap === 0 || (gap > 0 && gap <= SETTLEMENT_WINDOW_DAYS)) add('ownership_period', 'match', `the current ownership period began ${day(current.start_date)}; the deed was recorded ${deed}`);
    else add('ownership_period', 'differs', `the current ownership period began ${day(current.start_date)} but the deed was recorded ${deed}`);
  }

  const n = compareNames(roll.owner_name, current && current.owners);
  if (n === 'match') add('owner_name', 'match', 'the county owner (grantee of record) agrees with the trustEd owner');
  else if (n === 'partial') add('owner_name', 'differs', 'the county owner shares only a surname with the trustEd owner');
  else if (n === 'differs') add('owner_name', 'differs', 'the county owner (grantee of record) is not the trustEd owner');
  else if (roll.verified_tenure_id && current && roll.verified_tenure_id === current.tenure_id) add('owner_name', 'match', `the county owner name agreed with the trustEd owner for this ownership period (verified ${roll.verified_owner_name_at || 'at the county reconciliation'})`);
  else add('owner_name', 'missing', 'no county owner name to compare');

  if (!current || !(current.contact_ids || []).length) add('owner_contact', 'differs', 'the lot has no current owner contact');
  else if (!current.mailing) add('owner_contact', 'missing', 'the current owner contact has no mailing address');
  else add('owner_contact', 'match', 'the current owner contact has a mailing address');

  if (problems.length) return { outcome: 'discrepancy', checks, problems };
  const need = ['instrument', 'ownership_period', 'owner_name', 'owner_contact'];
  const allMatch = need.every((k) => checks.some((c) => c.check === k && c.result === 'match'));
  return { outcome: allMatch ? 'match' : 'unverifiable', checks, problems };
}

// ---------------------------------------------------------------- reads
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

/** The hold's lot, by association + property id + account number. Throws lot_identity on any disagreement. */
async function resolveLot(supabase, hold, deps = {}) {
  if (!hold || !hold.community_id || !UUID.test(String(hold.property_id || '')) || !String(hold.account_number || '').trim()) {
    throw Object.assign(new Error('the hold does not name an association, a property and an account'), { code: 'lot_identity' });
  }
  const SR = deps.statementRuns || require('../statements/statement_runs');
  const idx = await SR.accountIndex(supabase, hold.community_id);
  const row = idx.get(String(hold.account_number).trim());
  if (!row) throw Object.assign(new Error(`account ${hold.account_number} is not a current account of this association`), { code: 'lot_identity' });
  if (row.property_id !== hold.property_id) throw Object.assign(new Error(`account ${hold.account_number} belongs to a different lot than the hold names`), { code: 'lot_identity' });
  return { community_id: hold.community_id, property_id: hold.property_id, account_number: String(hold.account_number).trim() };
}

/** trustEd's current owner, ownership period and contact for the lot. */
async function currentOwnership(supabase, property_id) {
  const ten = await must(supabase.from('ownership_tenures').select('id, start_date, start_date_basis, end_date, kind').eq('property_id', property_id).eq('kind', 'owner').is('end_date', null), 'ownership period');
  const own = await must(supabase.from('property_ownerships').select('id, contact_id, start_date, is_primary, tenure_id').eq('property_id', property_id).is('end_date', null), 'ownerships');
  const ids = [...new Set((own || []).map((o) => o.contact_id).filter(Boolean))];
  const contacts = ids.length ? await must(supabase.from('contacts').select('id, full_name, mailing_address, mailing_street').in('id', ids), 'owner contacts') : [];
  const t = (ten || []).length === 1 ? ten[0] : null;
  return {
    tenure_id: t ? t.id : null, tenure_count: (ten || []).length, start_date: t ? day(t.start_date) : null, start_date_basis: t ? t.start_date_basis || null : null,
    owners: contacts.map((c) => c.full_name).filter(Boolean), contact_ids: ids,
    mailing: contacts.some((c) => String(c.mailing_street || c.mailing_address || '').trim().length > 0),
  };
}

/** The county (FBCAD roll) record for this instrument on this lot, from what trustEd already holds. */
async function countyRecord(supabase, { property_id, instrument }) {
  const sources = [];
  let roll = null;
  const corr = await must(supabase.from('ownership_start_date_corrections').select('id, tenure_id, action, reason, corrected_start_date, evidence, created_at').eq('property_id', property_id), 'county reconciliation');
  for (const c of corr || []) {
    const ev = c.evidence || {};
    if (!ev.instrument) continue;
    const certified = (ev.checked || []).find((x) => x && x.roll === ev.roll) || (ev.checked || [])[0] || {};
    sources.push({ system: 'ownership_start_date_corrections', ref: c.id, roll: ev.roll || null, file: certified.file || null, source_url: certified.source_url || 'https://www.fbcad.org/', file_sha256: certified.dbf_sha256 || null, retrieved_at: certified.retrieved_at || null });
    if (digits(ev.instrument) === digits(instrument) || !roll) {
      roll = {
        instrument: String(ev.instrument), deed_date: ev.deed_date || null, cad_reference: ev.cad_reference || null, property_number: ev.property_number || null, roll: ev.roll || null,
        owner_name: null,
        verified_tenure_id: c.reason === 'county_deed_date' && digits(ev.instrument) === digits(instrument) ? c.tenure_id : null,
        verified_owner_name_at: c.reason === 'county_deed_date' ? day(c.created_at) : null,
        source: sources[sources.length - 1],
      };
    }
  }
  const app = await must(supabase.from('appraisal_records').select('id, county_source, parcel_number, owner_name_appraisal, acquisition_date, pull_date, source_filename, raw_extraction').eq('property_id', property_id).eq('county_source', 'FBCAD').order('pull_date', { ascending: false }).limit(1), 'appraisal record');
  const a = (app || [])[0];
  if (a) {
    const raw = JSON.stringify(a.raw_extraction || {});
    const names = raw.includes(digits(instrument));
    sources.push({ system: 'appraisal_records', ref: a.id, roll: `FBCAD ${day(a.pull_date)}`, file: a.source_filename || null, source_url: 'https://www.fbcad.org/', instrument_on_record: names });
    if (!roll) roll = { instrument: names ? String(instrument) : null, deed_date: a.acquisition_date || null, cad_reference: a.parcel_number || null, owner_name: a.owner_name_appraisal || null, verified_tenure_id: null, source: sources[sources.length - 1] };
    else if (!roll.owner_name && a.owner_name_appraisal) roll.owner_name = a.owner_name_appraisal;
  }
  return { roll, sources };
}

// ---------------------------------------------------------------- store the record Reese relied on
/** Canonical bytes of the county record (no retrieval time inside, so the same record hashes the same). */
function recordBytes({ instrument, lot, roll, sources }) {
  const doc = {
    kind: 'county_deed_record', county: 'Fort Bend County, Texas', instrument,
    lot: { community_id: lot.community_id, property_id: lot.property_id, account_number: lot.account_number },
    grantee_of_record: roll ? roll.owner_name || null : null, grantor: null,
    recording_date: roll ? isoDate(roll.deed_date) : null,
    parcel: roll ? { cad_reference: roll.cad_reference || null, property_number: roll.property_number || null, roll: roll.roll || null, instrument_on_roll: roll.instrument || null } : null,
    sources, clerk: CLERK,
  };
  return Buffer.from(JSON.stringify(doc, null, 2), 'utf8');
}

async function storeRecord(supabase, { lot, instrument, buffer, retrievedAt, managementCompanyId }) {
  const hash = sha256(buffer);
  const found = await must(supabase.from('library_documents').select('id, community_id').eq('file_hash', hash).limit(1), 'record lookup');
  if (found && found[0]) {
    if (found[0].community_id !== lot.community_id) throw Object.assign(new Error('this record is already filed under a different association'), { code: 'cross_community' });
    return { document_id: found[0].id, sha256: hash, created: false };
  }
  const path = `county_records/${lot.community_id}/${hash}.json`;
  const up = await supabase.storage.from('documents').upload(path, buffer, { contentType: 'application/json', upsert: false });
  if (up && up.error && !/exists|duplicate/i.test(up.error.message || '')) throw new Error(`storage upload: ${up.error.message}`);
  const notes = { kind: 'county_deed_record', property_id: lot.property_id, account_number: lot.account_number, instrument, sha256: hash, retrieved_at: retrievedAt, retrieved_by: ACTOR, provenance: BY.provenance, source_url: 'https://www.fbcad.org/', clerk_image: 'not obtained (clerk robots.txt disallows automated access)' };
  const row = await must(supabase.from('library_documents').insert({
    management_company_id: managementCompanyId || require('../company').BEDROCK_MGMT_CO_ID, community_id: lot.community_id, category: CATEGORY,
    title: `County record: deed instrument ${instrument} (account ${lot.account_number})`.slice(0, 300),
    file_name_original: `deed-${instrument}-county-record.json`, file_name_normalized: `deed-${instrument}-county-record.json`,
    file_path: path, file_hash: hash, file_size_bytes: buffer.length, status: 'current', member_scope: 'internal_only', index_status: null, uploaded_by: null,
    extraction_notes: JSON.stringify(notes), notes: 'County ownership record retrieved by Reese (AI teammate) for a statement hold review. Internal only; not indexed.',
  }).select('id').single(), 'record insert');
  await must(supabase.from('document_extracted_fields').insert({ document_id: row.id, fields: { evidence_kinds: ['county_deed_record'], links: { property_ids: [lot.property_id] }, sources: [{ system: 'fbcad_roll', ref: instrument }], uses: [{ at: retrievedAt, by: ACTOR, purpose: 'statement hold review', provenance: BY.provenance }] } }), 'record links');
  return { document_id: row.id, sha256: hash, created: true };
}

// ---------------------------------------------------------------- the review
/**
 * reviewDeedHold(supabase, { hold_id, instrument?, dryRun?, now?, deps? }) ->
 *   { outcome, action, hold_id, lot, instrument, grantor, grantee, recording_date, checks, document, audit_event_ids, gaps }
 * action: 'released' | 'reclassified' | 'requirement_satisfied' | 'left_for_owner' | 'left_unchanged' | 'would_*' (dry run)
 */
async function reviewDeedHold(supabase, { hold_id, instrument = null, dryRun = false, now = new Date(), deps = {} } = {}) {
  const SR = deps.statementRuns || require('../statements/statement_runs');
  const A = deps.audit || require('../audit/record_event');
  if (!UUID.test(String(hold_id || ''))) throw Object.assign(new Error('hold_id is required'), { code: 'invalid_input' });
  const holds = await must(supabase.from('statement_mail_holds').select('*').eq('id', hold_id).limit(1), 'hold');
  const hold = (holds || [])[0];
  if (!hold) throw Object.assign(new Error('no such hold'), { code: 'not_found' });
  if (hold.status !== 'active') return { outcome: null, action: 'left_unchanged', hold_id, note: `the hold is already ${hold.status}` };
  const named = instrumentFromReason(hold.reason);
  const inst = digits(instrument || named);
  if (!inst) throw Object.assign(new Error('the hold names no recorded deed instrument'), { code: 'invalid_input' });
  if (named && digits(named) !== inst) throw Object.assign(new Error(`the hold names instrument ${named}, not ${inst}`), { code: 'invalid_input' });

  const lot = await resolveLot(supabase, hold, deps);
  const current = await currentOwnership(supabase, lot.property_id);
  const { roll, sources } = await countyRecord(supabase, { property_id: lot.property_id, instrument: inst });
  const cmp = compare({ instrument: inst, roll, current });
  const gaps = [`Deed image and clerk index not obtained: ${CLERK.why}`, 'Grantor: the appraisal roll names only the owner of record (grantee); it carries no grantor.'];
  const restricted = RESTRICTED.has(hold.reason_category) || !!hold.reserved_for_owner;
  const reqs = ((await SR.requirementsFor(supabase, [hold.id])) || {})[hold.id] || [];
  const result = { outcome: cmp.outcome, hold_id, lot, instrument: inst, grantor: null, grantee: roll ? roll.owner_name || null : null, recording_date: roll ? isoDate(roll.deed_date) : null,
    checks: cmp.checks, problems: cmp.problems, restricted, requirements: reqs.map((r) => ({ id: r.id, label: r.label, status: r.status })), gaps, audit_event_ids: [] };

  const plan = cmp.outcome === 'match' ? (reqs.length || restricted ? 'left_for_owner' : 'released')
    : cmp.outcome === 'discrepancy' ? (hold.reason_category === 'ownership' && hold.reserved_for_owner ? 'left_for_owner' : 'reclassified') : 'left_unchanged';
  if (dryRun) return { ...result, action: `would_${plan}`, dry_run: true };

  const retrievedAt = new Date(now).toISOString();
  const doc = await storeRecord(supabase, { lot, instrument: inst, buffer: recordBytes({ instrument: inst, lot, roll, sources }), retrievedAt, managementCompanyId: deps.managementCompanyId });
  result.document = { library_document_id: doc.document_id, sha256: doc.sha256, retrieved_at: retrievedAt, source_url: 'https://www.fbcad.org/', created: doc.created };

  const instruction = 'Ed 2026-12-01: have Reese obtain and review the recorded deed; if it confirms our ownership records she resolves the document hold under her existing authority; if there is an ownership discrepancy, reclassify it as an ownership hold reserved for Ed.';
  const ev = await A.recordAiAuditEvent(supabase, {
    community_id: lot.community_id, actor_persona: PERSONA, actor_name: ACTOR, authority_class: AUTHORITY_CLASS,
    entity_type: 'property', entity_id: lot.property_id, action: 'county_deed_reviewed',
    reason: `Reviewed recorded deed ${inst} for account ${lot.account_number}: ${cmp.outcome}${cmp.problems.length ? ` (${cmp.problems.join('; ')})` : ''}.`.slice(0, 900),
    new_value: { outcome: cmp.outcome, recording_date: result.recording_date, checks: cmp.checks },
    evidence: { provenance: BY.provenance, hold_id, instrument: inst, library_document_id: doc.document_id, sha256: doc.sha256, retrieved_at: retrievedAt, sources, gaps, instruction },
    idempotency_key: `county-deed:${hold_id}:${inst}:${doc.sha256.slice(0, 16)}`,
  });
  result.audit_event_ids.push(ev.id);

  let action = plan;
  if (plan === 'released') {
    await SR.releaseHold(supabase, { hold_id, evidence_type: 'audit_event', evidence_id: ev.id, by: BY,
      reason: `Recorded deed ${inst} (recorded ${result.recording_date}) confirms the ownership on record for account ${lot.account_number}; county record filed as document ${doc.document_id}.` });
  } else if (plan === 'left_for_owner' && cmp.outcome === 'match') {
    for (const r of reqs.filter((x) => x.status === 'open')) {
      const s = r.spec || {};
      if (!(s.types || []).includes('audit_event') || (s.actor_persona && s.actor_persona !== PERSONA) || s.contact_id || s.id) continue;
      try { await SR.satisfyRequirement(supabase, { requirement_id: r.id, evidence_type: 'audit_event', evidence_id: ev.id, by: BY }); action = 'requirement_satisfied'; } catch (_) { /* the database decides; an unmet spec stays open */ }
    }
  } else if (plan === 'reclassified') {
    await SR.reclassifyHold(supabase, { hold_id, category: 'ownership', reserved_for_owner: true, resolution_owner: 'Ed',
      why: `Recorded deed ${inst} does not confirm the ownership on record: ${cmp.problems.join('; ')}. Reserved for Ed per his 12/1 instruction.`.slice(0, 900), by: BY });
  }
  if (action !== 'left_unchanged') {
    const e2 = await A.recordAiAuditEvent(supabase, {
      community_id: lot.community_id, actor_persona: PERSONA, actor_name: ACTOR, authority_class: AUTHORITY_CLASS,
      entity_type: 'statement_mail_hold', entity_id: hold_id, action: { released: 'released_on_recorded_deed', reclassified: 'reclassified_ownership_reserved', requirement_satisfied: 'requirement_satisfied_by_deed_review', left_for_owner: 'left_for_owner' }[action],
      reason: action === 'released' ? `Hold on account ${lot.account_number} released: recorded deed ${inst} confirms the ownership on record.`
        : action === 'reclassified' ? `Hold on account ${lot.account_number} reclassified to an ownership hold reserved for Ed: ${cmp.problems.join('; ')}`.slice(0, 900)
        : `Recorded deed ${inst} confirms the ownership on record, but this hold ${restricted ? 'is restricted' : 'has release requirements'}: only the owner releases it.`,
      evidence: { provenance: BY.provenance, review_audit_event_id: ev.id, library_document_id: doc.document_id, sha256: doc.sha256 },
      idempotency_key: `county-deed-act:${hold_id}:${action}:${doc.sha256.slice(0, 16)}`,
    });
    result.audit_event_ids.push(e2.id);
  }
  return { ...result, action };
}

/** The active holds whose reason names a recorded deed instrument (Reese's queue). */
async function deedHolds(supabase) {
  const rows = await must(supabase.from('statement_mail_holds').select('id, reason, status').eq('status', 'active').limit(2000), 'holds');
  return (rows || []).filter((h) => instrumentFromReason(h.reason));
}

/** Reese's business-day sweep: review every active recorded-deed hold. One failure never stops the rest. */
async function reviewDeedHolds(supabase, { logger = console, deps = {} } = {}) {
  const out = { reviewed: 0, results: [], errors: [] };
  for (const h of await deedHolds(supabase)) {
    try { const r = await reviewDeedHold(supabase, { hold_id: h.id, deps }); out.reviewed += 1; out.results.push({ hold_id: h.id, outcome: r.outcome, action: r.action }); }
    catch (e) { out.errors.push({ hold_id: h.id, error: e.message }); }
  }
  if (out.errors.length) logger.error(`[county_deed] ${out.errors.length} deed hold(s) not reviewed: ${JSON.stringify(out.errors.slice(0, 5))}`);
  return out;
}

module.exports = { reviewDeedHold, reviewDeedHolds, deedHolds, compare, compareNames, instrumentFromReason, isoDate, resolveLot, currentOwnership, countyRecord, recordBytes, CLERK, BY, PERSONA, AUTHORITY_CLASS };

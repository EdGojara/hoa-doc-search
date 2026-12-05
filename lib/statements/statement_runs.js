// ============================================================================
// lib/statements/statement_runs.js  (Ed 2026-12-01, migration 629)
// ----------------------------------------------------------------------------
// The assessment statement mailing inside trustEd. Ed 12/1: "Keep unresolved ownership,
// address, legal and other exception accounts held individually ... Have production Amanda
// coordinate the final mailing through the authorized workflow ... Bring me the final
// association-by-association release counts, dollar totals, exceptions and approval
// package. Do not mail until I approve the final package."
//
//   holds      statement_mail_holds: one row per held lot (reason, category, who resolves
//              it, source, provenance). Recorded by staff, by a teammate (Amanda), or by an
//              import of a named file with its SHA-256. Released once, with a reason.
//   configs    statement_batch_configs: the batch inputs per association and year (rate,
//              due date, notice, disclosure, insert page, counsel lists). A change is a new row.
//   runs       statement_runs: request -> build (lib/statements/annual_batch, the same build as
//              the command line) -> built files in the private statement-runs bucket with
//              SHA-256 -> APPROVED only by the owner (DB guard: his signed-in account, this exact
//              manifest, no hold changed after the build) -> RELEASED for mailing only after.
//   package    the approval package: per association, release counts, totals, holds and
//              exceptions by reason, verification, interest not included, approval state.
//
// Nothing here mails, emails, sends a bank file, posts a charge or changes a balance.
// ============================================================================

const crypto = require('crypto');
const B = require('./annual_batch');
const BS = require('./batch_selection');

const BUCKET = 'statement-runs';
const FONT_OBJECT = '_config/ocr-a.ttf';
const CATEGORIES = ['ownership', 'address', 'legal', 'counsel_review', 'owner_decision', 'data_correction', 'other'];
const PROVENANCE = new Set(require('../provenance').PROVENANCE);   // the one definition (lib/provenance, migration 631)
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const cents = (d) => Math.round(Number(String(d || '0').replace(/[$,]/g, '')) * 100) || 0;

async function must(q, what) { const { data, error } = await q; if (error) throw Object.assign(new Error(`${what}: ${error.message}`), { code: error.code }); return data; }
// by = { who, provenance }. A signed-in person acting in the app is named by email and carries NO AI provenance (null);
// an AI teammate or Claude Code always states one (work_provenance, migration 631).
const isEmail = (s) => /^[^@\s]+@[^@\s]+$/.test(String(s || ''));
function assertBy(by) {
  if (!by || !String(by.who || '').trim()) throw Object.assign(new Error('say who is doing this: { who, provenance }'), { code: 'provenance_required' });
  if (by.provenance == null) { if (!isEmail(by.who)) throw Object.assign(new Error('only a signed-in person (named by email) acts without an AI provenance'), { code: 'provenance_required' }); return by; }
  if (!PROVENANCE.has(by.provenance)) throw Object.assign(new Error('unknown provenance'), { code: 'provenance_required' });
  if (/claude/i.test(by.who) !== /^claude_code/.test(by.provenance)) throw Object.assign(new Error('Claude Code work must carry a claude_code provenance, and only Claude Code work may'), { code: 'provenance_mismatch' });
  return by;
}

// Migration 629 applied? (the routes answer 503 with this until it is)
async function ready(supabase) {
  const { error } = await supabase.from('statement_runs').select('id').limit(1);
  return !error;
}

// ---------------------------------------------------------------- holds
async function activeHolds(supabase, community_id, fiscal_year = null) {
  const rows = await must(supabase.from('statement_mail_holds').select('*').eq('community_id', community_id).eq('status', 'active').order('created_at'), 'holds');
  return rows.filter((h) => h.fiscal_year == null || fiscal_year == null || Number(h.fiscal_year) === Number(fiscal_year));
}
const holdReasonText = (h) => `${h.reason_category.replace(/_/g, ' ')}: ${h.reason} (resolves: ${h.resolution_owner})`;
function holdsMap(holds) { return new Map(holds.map((h) => [String(h.account_number), holdReasonText(h)])); }

async function addHold(supabase, { community_id, account_number, fiscal_year = null, reason_category, reason, resolution_owner, by, source = 'staff', property_id = null, reserved_for_owner = false }) {
  assertBy(by);
  if (!CATEGORIES.includes(reason_category)) throw Object.assign(new Error(`reason_category must be one of ${CATEGORIES.join(', ')}`), { code: 'invalid_input' });
  if (String(reason || '').trim().length < 8) throw Object.assign(new Error('a hold needs a reason (8 characters or more)'), { code: 'invalid_input' });
  if (!String(resolution_owner || '').trim()) throw Object.assign(new Error('a hold needs the person who resolves it'), { code: 'invalid_input' });
  const acct = String(account_number || '').trim();
  const lot = await findAccount(supabase, community_id, acct);
  if (!lot) throw Object.assign(new Error(`account ${acct} is not a current account in this association`), { code: 'not_found' });
  const row = { community_id, property_id: property_id || lot.property_id, account_number: acct, fiscal_year, ...(reserved_for_owner ? { reserved_for_owner: true } : {}), reason_category, reason: String(reason).trim(), resolution_owner: String(resolution_owner).trim(), source, created_by: by.who, created_provenance: by.provenance };
  const { data, error } = await supabase.from('statement_mail_holds').insert(row).select('*').single();
  if (error && /uq_statement_mail_holds_active|duplicate key/.test(error.message)) return { existing: true, hold: (await activeHolds(supabase, community_id, fiscal_year)).find((h) => h.account_number === acct) };
  if (error) throw new Error(`hold: ${error.message}`);
  return { hold: data };
}

// Release (Ed 2026-12-01, migration 636): only with EVIDENCE that the issue is resolved, validated by the database
// against the lot (statement_hold_release). Evidence types: email, audit_event, document, owner_of_record_correction,
// owner_of_record_correction_set, ownership_transfer, accounting_run, owner_authorization; and owner_in_app (the
// owner releasing it himself, signed in). Counsel, legal, ownership, owner-decision and owner-reserved holds release
// only on the owner's approval; the database refuses anything else.
const EVIDENCE_TYPES = ['email', 'audit_event', 'document', 'owner_of_record_correction', 'owner_of_record_correction_set', 'ownership_transfer', 'accounting_run', 'owner_authorization', 'owner_in_app'];
// Release requirements (Ed 2026-12-01, migration 638): a hold may carry a set of required evidence that the database
// enforces at release (every item satisfied with validated evidence, or waived by the owner, plus the owner's own
// release). Added by anyone accountable (stricter only); satisfied with evidence; waived only by the owner.
async function addRequirement(supabase, { hold_id, label, spec, by }) {
  assertBy(by);
  const { data, error } = await supabase.rpc('statement_hold_requirement_add', { p_hold: hold_id, p_label: label, p_spec: spec, p_by: by.who, p_provenance: by.provenance || null });
  if (error) throw Object.assign(new Error(error.message), { code: 'requirement_refused' });
  return Array.isArray(data) ? data[0] : data;
}
async function satisfyRequirement(supabase, { requirement_id, evidence_type, evidence_id, by }) {
  assertBy(by);
  const { data, error } = await supabase.rpc('statement_hold_requirement_satisfy', { p_req: requirement_id, p_type: evidence_type, p_id: String(evidence_id || '').trim(), p_by: by.who, p_provenance: by.provenance || null });
  if (error) throw Object.assign(new Error(error.message), { code: 'requirement_refused' });
  return Array.isArray(data) ? data[0] : data;
}
async function waiveRequirement(supabase, { requirement_id, owner_user_id, reason }) {
  const { data, error } = await supabase.rpc('statement_hold_requirement_waive', { p_req: requirement_id, p_owner_user_id: owner_user_id, p_reason: reason });
  if (error) throw Object.assign(new Error(error.message), { code: error.code === '42501' ? 'owner_only' : 'requirement_refused' });
  return Array.isArray(data) ? data[0] : data;
}
async function requirementsFor(supabase, holdIds) {
  if (!holdIds.length) return {};
  const { data, error } = await supabase.from('statement_hold_requirements').select('id, hold_id, label, spec, status, created_by, created_provenance, satisfied_evidence, satisfied_by, satisfied_provenance, satisfied_at, waived_reason, waived_at').in('hold_id', holdIds).order('created_at');
  if (error) return {};   // before migration 638: no requirements
  const out = {};
  for (const r of data || []) (out[r.hold_id] = out[r.hold_id] || []).push(r);
  return out;
}

// Reserve a hold for the owner (Ed 2026-12-01, migration 636): the hold then releases only on his approval. One-way
// (the database never lets a reservation be removed). Recorded with who and why in record_provenance_notes.
async function reserveHoldForOwner(supabase, { hold_id, why, by }) {
  assertBy(by);
  if (String(why || '').trim().length < 8) throw Object.assign(new Error('say why the hold is reserved for the owner'), { code: 'invalid_input' });
  const rows = await must(supabase.from('statement_mail_holds').update({ reserved_for_owner: true }).eq('id', hold_id).eq('status', 'active').select('id, account_number, reason_category, reserved_for_owner'), 'reserve hold');
  if (!rows.length) throw Object.assign(new Error('no active hold with that id'), { code: 'not_found' });
  const what = `Hold on account ${rows[0].account_number} reserved for the owner's approval by ${by.who}: ${String(why).trim()}`;
  // An AI teammate or Claude Code: a provenance note; a signed-in person: an audit event under their own account.
  const note = by.provenance
    ? await require('../provenance').appendNote(supabase, { subject_table: 'statement_mail_holds', subject_id: hold_id, provenance: by.provenance, note: what, evidence: { action: 'reserved_for_owner', by: by.who }, author: by.who })
    : await require('../audit/record_event').recordAuditEvent(supabase, { actor_user_id: by.user_id, actor_name: by.who, entity_type: 'statement_mail_hold', entity_id: hold_id, action: 'reserved_for_owner', reason: what });
  return { hold: rows[0], note };
}

// Reclassify a hold (Ed 2026-12-01, migration 637): only toward stricter, through statement_hold_reclassify (the
// original reason is kept and the correction appended; the history is kept on the hold).
async function reclassifyHold(supabase, { hold_id, category, reserved_for_owner = false, resolution_owner, why, by }) {
  assertBy(by);
  if (!CATEGORIES.includes(category)) throw Object.assign(new Error(`category must be one of ${CATEGORIES.join(', ')}`), { code: 'invalid_input' });
  const { data, error } = await supabase.rpc('statement_hold_reclassify', { p_hold: hold_id, p_category: category, p_reserved_for_owner: !!reserved_for_owner, p_resolution_owner: resolution_owner, p_why: why, p_by: by.who, p_provenance: by.provenance || null });
  if (error) throw Object.assign(new Error(error.message), { code: error.code === '42501' ? 'stricter_only' : 'reclassify_refused' });
  return { hold: Array.isArray(data) ? data[0] : data };
}

// supporting: further evidence [{ type, id }] each checked against the lot (statement_hold_evidence_check) and cited in
// the release. A hold RESERVED for the owner needs it on his own release (Ed 2026-12-01: e.g. the applied ownership
// correction AND the corrected mailing addresses), so one approval alone never stands in for every fix.
async function releaseHold(supabase, { hold_id, reason, evidence_type, evidence_id, by, supporting = [] }) {
  assertBy(by);
  if (String(reason || '').trim().length < 8) throw Object.assign(new Error('say how the issue was resolved (8 characters or more)'), { code: 'invalid_input' });
  if (!EVIDENCE_TYPES.includes(evidence_type) || !String(evidence_id || '').trim()) throw Object.assign(new Error(`a release needs evidence that the issue is resolved: evidence_type (${EVIDENCE_TYPES.join(', ')}) and evidence_id`), { code: 'evidence_required' });
  if (evidence_type === 'owner_in_app' && !(Array.isArray(supporting) && supporting.length)) {
    const { data: hrow, error: he } = await supabase.from('statement_mail_holds').select('id, reserved_for_owner').eq('id', hold_id).maybeSingle();
    if (he) throw new Error(`hold: ${he.message}`);
    if (hrow && hrow.reserved_for_owner) throw Object.assign(new Error('this hold is reserved for the owner: cite the evidence that every issue on it is resolved (supporting: the applied correction, the corrected mailing addresses)'), { code: 'evidence_required' });
  }
  const cited = [];
  for (const x of supporting || []) {
    const { data: chk, error: ce } = await supabase.rpc('statement_hold_evidence_check', { p_hold: hold_id, p_type: x && x.type, p_id: x && String(x.id || '') });
    if (ce) throw new Error(`evidence check: ${ce.message}`);
    const c = Array.isArray(chk) ? chk[0] : chk;
    if (c && c.problem) throw Object.assign(new Error(`supporting evidence refused: ${c.problem}`), { code: 'release_refused' });
    cited.push(`${x.type} ${x.id}`);
  }
  if (cited.length) reason = `${String(reason).trim()} (evidence: ${cited.join('; ')})`;
  if (!EVIDENCE_TYPES.includes(evidence_type) || !String(evidence_id || '').trim()) throw Object.assign(new Error(`a release needs evidence that the issue is resolved: evidence_type (${EVIDENCE_TYPES.join(', ')}) and evidence_id`), { code: 'evidence_required' });
  const { data, error } = await supabase.rpc('statement_hold_release', { p_hold: hold_id, p_evidence_type: evidence_type, p_evidence_id: String(evidence_id).trim(), p_released_by: by.who, p_provenance: by.provenance || null, p_reason: String(reason).trim() });
  if (error) throw Object.assign(new Error(error.message), { code: error.code === '42501' ? 'owner_approval_required' : error.code === 'P0002' ? 'not_found' : 'release_refused' });
  return { hold: Array.isArray(data) ? data[0] : data };
}

// The remittance account numbers of the association's current lots (the number on the coupon and in the holds lists).
async function accountIndex(supabase, community_id) {
  const { fetchAllQuery } = require('../db/fetch_all');
  const LBX = require('../payments/lockbox');
  const { data: comm } = await supabase.from('communities').select('name').eq('id', community_id).maybeSingle();
  const lb = LBX.lockboxFor(comm && comm.name);
  const owners = await fetchAllQuery(() => supabase.from('v_current_property_owners').select('property_id, vantaca_account_id, trusted_account_number').eq('community_id', community_id), { orderBy: 'property_id' });
  const idx = new Map();
  for (const o of owners) { const n = String(LBX.remittanceNumber(o, lb) || ''); if (n) idx.set(n, o); for (const k of [o.vantaca_account_id, o.trusted_account_number]) if (k) idx.set(String(k), o); }
  return idx;
}
async function findAccount(supabase, community_id, acct) { return (await accountIndex(supabase, community_id)).get(String(acct)) || null; }

// Auditable import of an existing held list ("account,reason" per line; # comments). Every row carries the file name,
// its SHA-256 and one import batch id; the importer is whoever runs it (by). Rows already held are skipped; accounts
// not in the association are refused as a whole (a typo must never silently release someone).
async function importHolds(supabase, { community_id, fiscal_year = null, text, source_file, reason_category, resolution_owner, by, categorize = null }) {
  assertBy(by);
  if (!String(source_file || '').trim()) throw Object.assign(new Error('source_file is required'), { code: 'invalid_input' });
  const list = B.parseAccountList(text);
  if (!list.size) throw Object.assign(new Error('the list has no accounts'), { code: 'invalid_input' });
  const idx = await accountIndex(supabase, community_id);
  const unknown = [...list.keys()].filter((a) => !idx.has(a));
  if (unknown.length) throw Object.assign(new Error(`not current accounts in this association: ${unknown.join(', ')}`), { code: 'invalid_input' });
  const file_sha = sha256(Buffer.from(String(text), 'utf8'));
  const batch = crypto.randomUUID();
  const have = new Set((await activeHolds(supabase, community_id, fiscal_year)).map((h) => h.account_number));
  const rows = [];
  for (const [acct, reason] of list) {
    if (have.has(acct)) continue;
    const cat = (categorize && categorize(reason)) || reason_category;
    if (!CATEGORIES.includes(cat)) throw Object.assign(new Error(`no valid category for ${acct} (${reason})`), { code: 'invalid_input' });
    rows.push({ community_id, property_id: idx.get(acct).property_id, account_number: acct, fiscal_year, reason_category: cat, reason: String(reason).trim().length >= 8 ? String(reason).trim() : `held: ${reason}`,
      resolution_owner, source: 'import', source_file, source_sha256: file_sha, import_batch_id: batch, created_by: by.who, created_provenance: by.provenance });
  }
  if (rows.length) await must(supabase.from('statement_mail_holds').insert(rows).select('id'), 'import holds');
  return { imported: rows.length, already_held: list.size - rows.length, import_batch_id: rows.length ? batch : null, source_sha256: file_sha };
}

// A hold's category from its words (the import's default suggestion; the importer can override per list).
function categorize(reason) {
  const r = String(reason || '').toLowerCase();
  if (/owner(ship)? mapping|transfer|record owner|ownership/.test(r)) return 'ownership';
  if (/address|mailing/.test(r)) return 'address';
  if (/counsel to confirm|deed-restriction|counsel/.test(r)) return 'counsel_review';
  if (/legal|attorney|lien|nonsuit|payoff|bankrupt/.test(r)) return 'legal';
  if (/ed open decision|ed hold|owner decision|approve/.test(r)) return 'owner_decision';
  if (/name|document|correct/.test(r)) return 'data_correction';
  return 'other';
}

// ---------------------------------------------------------------- configs
async function activeConfig(supabase, community_id, fiscal_year) {
  const rows = await must(supabase.from('statement_batch_configs').select('*').eq('community_id', community_id).eq('fiscal_year', fiscal_year).eq('status', 'active').limit(1), 'config');
  return rows[0] || null;
}
const CONFIG_KEYS = ['rate_cents', 'due_date', 'activity_from', 'notice_text', 'disclosure', 'disclosure_approved', 'announcement', 'announcement_approved', 'counsel_add', 'counsel_firms', 'legal_fee_signoff', 'office_remit', 'rate_approval'];
async function saveConfig(supabase, { community_id, fiscal_year, params, note = null, by }) {
  assertBy(by);
  const clean = Object.fromEntries(Object.entries(params || {}).filter(([k]) => CONFIG_KEYS.includes(k)));
  if (!(Number(clean.rate_cents) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(String(clean.due_date || ''))) throw Object.assign(new Error('a batch config needs rate_cents and due_date'), { code: 'invalid_input' });
  // One active row per association-year: the old row is superseded (naming the new row's id) before the new one is inserted.
  const prev = await activeConfig(supabase, community_id, fiscal_year);
  const id = crypto.randomUUID();
  if (prev) await must(supabase.from('statement_batch_configs').update({ status: 'superseded', superseded_at: new Date().toISOString(), superseded_by_id: id }).eq('id', prev.id).eq('status', 'active').select('id'), 'supersede config');
  const config = await must(supabase.from('statement_batch_configs').insert({ id, community_id, fiscal_year, params: clean, note, created_by: by.who, provenance: by.provenance }).select('*').single(), 'config');
  return { config, superseded: prev ? prev.id : null };
}

// ---------------------------------------------------------------- runs
// Request a run. A built (unapproved) final run for the same association-year is superseded by the new request; an
// approved one is not (the owner approved exactly that build; a new build after approval needs him to see it again,
// so it is refused here and the package says so).
// Ed 2026-12-02: "I want to be able to initiate the final statement runs when we are ready ... Do not generate final
// runs using incomplete balances or unapproved assessment rates ... do not generate full association statement packages
// ... yet." So a FINAL run is requested only by the owner himself, signed in, and only when finalRunGate passes (Kat's
// balance-cutoff confirmation for that cutoff, and a verified rate approval). Anyone else builds a SAMPLE PREVIEW: a few
// lots (1 to 25), never approvable.
// Batches (Ed 2026-12-04, migration 653): every final run is a numbered BATCH of the association-year. batch = { rule,
// property_ids, number }: rule zero_balance_clear (the first batch), property_list (named lots) or all_remaining (the
// default: every lot not yet issued). The lots are selected here and frozen into the run's inputs; a lot issued in a live
// batch is never selected again. The number defaults to the next after the approved and released batches; a built,
// unapproved run of that number is superseded (a rebuild); an approved or released batch number is never reused.
async function requestRun(supabase, { community_id, fiscal_year, mode = 'final', balance_cutoff, by, sample = null, batch = null }) {
  assertBy(by);
  if (!['final', 'preview'].includes(mode)) throw Object.assign(new Error('mode must be final or preview'), { code: 'invalid_input' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(balance_cutoff || ''))) throw Object.assign(new Error('balance_cutoff (YYYY-MM-DD) is required'), { code: 'invalid_input' });
  const cfg = await activeConfig(supabase, community_id, fiscal_year);
  if (!cfg) throw Object.assign(new Error(`no ${fiscal_year} statement batch config for this association; staff record it first (rate, due date, notice, insert)`), { code: 'config_missing' });
  let samplePreview = null; let batchParams = null;
  if (mode === 'preview') {
    const ids = Array.isArray(sample && sample.property_ids) ? sample.property_ids.map(String).filter(Boolean) : [];
    const count = Number(sample && sample.count) || (ids.length ? 0 : 5);
    if (ids.length > 25 || count > 25) throw Object.assign(new Error('a sample preview takes at most 25 lots'), { code: 'invalid_input' });
    samplePreview = ids.length ? { property_ids: ids } : { count };
  }
  if (mode === 'final') {
    const { OWNER_EMAIL } = require('../auth/owner_email');
    if (by.provenance != null || String(by.who || '').toLowerCase() !== OWNER_EMAIL) throw Object.assign(new Error('a final statement run is initiated only by the owner, signed in (Statement Runs); others build a sample preview'), { code: 'owner_only' });
    const live = await must(supabase.from('statement_runs').select('id, status, batch_number').eq('community_id', community_id).eq('fiscal_year', fiscal_year).eq('mode', 'final').in('status', ['requested', 'building', 'built', 'approved', 'released']), 'open runs');
    // One build at a time per association-year: the next batch's selection depends on what the current one issues.
    const busy = live.find((r) => ['requested', 'building'].includes(r.status));
    if (busy) return { existing: true, run_id: busy.id, status: busy.status, batch_number: busy.batch_number };
    const settled = live.filter((r) => ['approved', 'released'].includes(r.status)).map((r) => Number(r.batch_number) || 1);
    const number = batch && batch.number != null ? Number(batch.number) : (settled.length ? Math.max(...settled) : 0) + 1;
    if (!Number.isInteger(number) || number < 1) throw Object.assign(new Error('a batch number is a whole number from 1'), { code: 'invalid_input' });
    if (settled.includes(number)) throw Object.assign(new Error(`batch ${number} is already approved for this association and year; request the next batch`), { code: 'batch_taken' });
    const rebuild = live.filter((r) => r.status === 'built' && Number(r.batch_number) === number);
    const sel = await BS.selectLots(supabase, { community_id, fiscal_year, cutoff: balance_cutoff, rule: (batch && batch.rule) || 'all_remaining', property_ids: batch && batch.property_ids, ignoreRunIds: rebuild.map((r) => r.id) });
    const problems = await finalRunGate(supabase, { community_id, fiscal_year, balance_cutoff, params: cfg.params || {}, lots: new Set(sel.property_ids) });
    if (problems.length) throw Object.assign(new Error(`not ready for a final run: ${problems.join('; ')}`), { code: 'final_gate' });
    if (!sel.property_ids.length) throw Object.assign(new Error(`no lots qualify for this batch (${JSON.stringify(sel.counts)})`), { code: 'batch_empty' });
    for (const r of rebuild) await must(supabase.from('statement_runs').update({ status: 'superseded' }).eq('id', r.id).eq('status', 'built').select('id'), 'supersede run');
    batchParams = { number, rule: sel.rule, property_ids: sel.property_ids, counts: sel.counts, already_issued_before: sel.already_issued, selected_at: new Date().toISOString() };
  }
  const params = samplePreview ? { ...cfg.params, sample_preview: samplePreview } : batchParams ? { ...cfg.params, batch: batchParams } : cfg.params;
  const run = await must(supabase.from('statement_runs').insert({ community_id, fiscal_year, mode, balance_cutoff, config_id: cfg.id, params, ...(batchParams ? { batch_number: batchParams.number } : {}), requested_by: by.who, provenance: by.provenance, executor: by.executor || by.who }).select('*').single(), 'request run');
  return { run, ...(batchParams ? { batch: { number: batchParams.number, rule: batchParams.rule, lots: batchParams.property_ids.length, counts: batchParams.counts } } : {}) };
}

// ---------------------------------------------------------------- the final-run gate (Ed 2026-12-02)
// A final run needs (1) a VERIFIED rate approval recorded on the batch config: params.rate_approval { type, id } naming
// the record that shows the rate was approved (a library document such as minutes or a signed resolution, an email, or
// an owner authorization event), and that record must exist; and (2) Kat's balance-cutoff confirmation for this
// association and year at exactly this cutoff (lib/accounting/balance_cutoff, objective balance_cutoff:<id>:<year>):
// receipts processed, approved adjustments and interest posted, nothing open. -> [] when ready, else the problems.
const RATE_EVIDENCE = { document: 'library_documents', email: 'email_messages', authorization_event: 'authorization_events' };
// The rate approval may also be recorded on the confirmed rate itself (Ed 2026-12-02): an append-only rate-approval note
// (record_provenance_notes, subject community_assessment_rate_history:<rate row id>, evidence.kind 'rate_approval') naming
// what shows the board or owner approved it. Rate history rows are never rewritten.
async function rateApprovalNote(supabase, { community_id, fiscal_year }) {
  if (!community_id || !fiscal_year) return null;
  const { data: rh, error } = await supabase.from('community_assessment_rate_history').select('id').eq('community_id', community_id).eq('fiscal_year', Number(fiscal_year)).eq('owner_class', 'homeowner').limit(2);
  if (error || !rh || rh.length !== 1) return null;
  const { data: notes, error: ne } = await supabase.from('record_provenance_notes').select('id, note, evidence, created_at').eq('subject_table', 'community_assessment_rate_history').eq('subject_id', String(rh[0].id)).order('created_at', { ascending: false }).limit(20);
  if (ne) return null;
  const n = (notes || []).find((x) => x.evidence && x.evidence.kind === 'rate_approval' && Array.isArray(x.evidence.sources) && x.evidence.sources.length);
  return n ? { id: n.id, rate_history_id: rh[0].id, note: n.note, approved_by_body: n.evidence.approved_by_body || null } : null;
}
async function rateApprovalProblem(supabase, params, where = {}) {
  const linked = await rateApprovalNote(supabase, where);
  if (linked) return null;
  const ev = params && params.rate_approval;
  if (!ev || !RATE_EVIDENCE[ev.type] || !String(ev.id || '').trim()) return 'rate approval unverified: record the approval (minutes, signed resolution, email or owner authorization) on the batch config';
  const { data, error } = await supabase.from(RATE_EVIDENCE[ev.type]).select('id').eq('id', String(ev.id)).limit(1);
  if (error) return `rate approval evidence could not be read (${error.message})`;
  if (!(data || []).length) return `rate approval evidence ${ev.type} ${ev.id} does not exist`;
  return null;
}
async function cutoffConfirmation(supabase, { community_id, fiscal_year }) {
  try { const BC = require('../accounting/balance_cutoff'); if (BC && typeof BC.readCutoff === 'function') return await BC.readCutoff(supabase, { community_id, fiscal_year }); }
  catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
  const { data, error } = await supabase.from('objectives').select('id, status, subject_refs').eq('subject_key', `balance_cutoff:${community_id}:${fiscal_year}`).order('updated_at', { ascending: false }).limit(1);
  if (error || !data || !data[0]) return null;
  const bc = (data[0].subject_refs || {}).balance_cutoff;
  return bc ? { ...bc, objective_id: data[0].id } : null;
}
// Batch-scoped (Ed 2026-12-04, "Do not wait for all accounting issues to be resolved"): with lots (the batch's
// property ids), Kat's cutoff check must be at exactly this cutoff, and an open item blocks only when it could touch a
// lot in the batch: it names a batch lot, its accounting run names one, or it cannot be tied to particular lots.
async function finalRunGate(supabase, { community_id, fiscal_year, balance_cutoff, params, lots = null }) {
  const problems = [];
  let late = [];
  const rp = await rateApprovalProblem(supabase, params, { community_id, fiscal_year });
  if (rp) problems.push(rp);
  const c = await cutoffConfirmation(supabase, { community_id, fiscal_year });
  if (!c || (c.state !== 'confirmed' && !(lots && c.state === 'not_ready'))) problems.push('the balance cutoff is not confirmed by Kat (receipts processed, approved adjustments and interest posted)');
  else if (String(c.cutoff_date) !== String(balance_cutoff)) problems.push(`Kat ${c.state === 'confirmed' ? 'confirmed' : 'checked'} the balance cutoff ${c.cutoff_date}, not ${balance_cutoff}`);
  else if (c.confirmed_at && (late = await recordedAfterConfirmation(supabase, { community_id, cutoff: balance_cutoff, confirmed_at: c.confirmed_at, lots })).length) {
    problems.push(`${late.length} owner-ledger entr${late.length === 1 ? 'y' : 'ies'} dated on or before ${balance_cutoff} ${late.length === 1 ? 'was' : 'were'} recorded after Kat confirmed the cutoff${lots ? ' (on lots in this batch)' : ''}; Kat re-confirms the cutoff`);
  }
  else if ((c.open_items || []).length) {
    if (!lots) problems.push(`the cutoff confirmation lists ${c.open_items.length} open item(s)`);
    else {
      const touching = await openItemsTouching(supabase, c.open_items, lots);
      if (touching.length) problems.push(`${touching.length} open cutoff item(s) could touch lots in this batch: ${touching.map((i) => i.text || i.code).join('; ').slice(0, 1500)}`);
    }
  }
  // A batch also re-runs Kat's cutoff check NOW (Ed 2026-12-04): a saved confirmation predates whatever arrived since
  // (a bank deposit with no posted receipts can be any lot's prepayment). Not saved; only what could touch the batch's
  // lots blocks it. Fails closed if the check cannot run.
  if (lots && !problems.length) {
    try {
      const live = await hooks.liveCutoff(supabase, { community_id, cutoff_date: balance_cutoff });
      const touching = await openItemsTouching(supabase, live.open_items || [], lots);
      if (touching.length) problems.push(`Kat's cutoff check run now finds ${touching.length} item(s) that could touch lots in this batch: ${touching.map((i) => i.text || i.code).join('; ').slice(0, 1500)}`);
    } catch (e) { problems.push(`the cutoff could not be re-checked now (${e.message})`); }
  }
  return problems;
}
// The live cutoff check (Kat's evaluator, read-only). Replaceable in tests.
const hooks = {
  liveCutoff: async (supabase, { community_id, cutoff_date }) => {
    const BC = require('../accounting/balance_cutoff');
    return BC.evaluate({ cutoff_date, ...(await BC.facts(supabase, { community_id, cutoff_date })) });
  },
};
/** Owner-ledger entries dated on or before the cutoff but recorded after Kat confirmed it (a stale confirmation). With lots,
 * only entries on those lots count. */
async function recordedAfterConfirmation(supabase, { community_id, cutoff, confirmed_at, lots = null }) {
  const { fetchAllQuery } = require('../db/fetch_all');
  const rows = await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, property_id').eq('community_id', community_id).lte('transaction_date', cutoff).gt('created_at', confirmed_at));
  return lots ? rows.filter((r) => lots.has(String(r.property_id))) : rows;
}
/** The open cutoff items that could touch any of `lots` (a Set of property ids). */
async function openItemsTouching(supabase, items, lots) {
  const runIds = [...new Set(items.filter((i) => !i.property_id && i.run_id).map((i) => String(i.run_id)))];
  const runText = {};
  if (runIds.length) for (const r of await must(supabase.from('accounting_runs').select('id, preview').in('id', runIds), 'cutoff runs')) runText[r.id] = JSON.stringify(r.preview || {});
  return items.filter((i) => {
    if (i.property_id) return lots.has(String(i.property_id));
    if (i.run_id && runText[i.run_id] != null) { for (const p of lots) if (runText[i.run_id].includes(p)) return true; return false; }
    return true;   // not tied to particular lots: it could touch any of them
  });
}

async function fontDataUri(supabase) {
  const fs = require('fs');
  const p = process.env.OCR_A_FONT_PATH;
  if (p) { try { return 'data:font/ttf;base64,' + fs.readFileSync(p).toString('base64'); } catch (_) { /* fall through */ } }
  const { data, error } = await supabase.storage.from(BUCKET).download(FONT_OBJECT);
  if (error || !data) return null;
  return 'data:font/ttf;base64,' + Buffer.from(await data.arrayBuffer()).toString('base64');
}

// Is a licensed OCR-A font available to THIS process (the environment path, else the storage object)? Without it a
// final build is refused, so a request then waits for the local renderer (scripts/render_statement_run_local.js), which
// executes the same run with the licensed font on the owner's computer (Ed 2026-12-02).
async function fontAvailable(supabase) {
  const p = process.env.OCR_A_FONT_PATH;
  if (p) { try { if (require('fs').existsSync(p)) return true; } catch (_) { /* fall through */ } }
  try { const { data } = await supabase.storage.from(BUCKET).list('_config', { limit: 20 }); return (data || []).some((f) => f.name === FONT_OBJECT.split('/').pop()); } catch (_) { return false; }
}

// Build a requested run (the server runs this in the background after the request). Writes only the run row and the
// files in the private bucket. verify (optional, the local renderer): called with the built files before anything is
// uploaded; a returned problem fails the run with that reason and nothing is uploaded.
async function executeRun(supabase, run_id, { browser = null, verify = null } = {}) {
  const started = await must(supabase.from('statement_runs').update({ status: 'building', started_at: new Date().toISOString() }).eq('id', run_id).eq('status', 'requested').select('*'), 'start run');
  if (!started.length) return { skipped: 'not a requested run' };
  const run = started[0];
  try {
    const P = run.params || {};
    if (P.layout_of) return await executeLayoutReissue(supabase, run, { browser, verify });
    const holds = await activeHolds(supabase, run.community_id, run.fiscal_year);
    const font = await fontDataUri(supabase);
    const o = { community_id: run.community_id, year: String(run.fiscal_year), 'rate-cents': String(P.rate_cents), due: P.due_date, cutoff: run.balance_cutoff,
      ...(P.activity_from ? { 'activity-from': P.activity_from } : {}), ...(P.notice_text ? { 'notice-text': P.notice_text } : {}),
      ...(P.disclosure ? { disclosure: P.disclosure, 'disclosure-approved': P.disclosure_approved || '' } : {}), ...(P.office_remit ? { 'office-remit': true } : {}), ...(run.mode === 'preview' ? { preview: true } : {}),
      ...(run.mode === 'preview' && P.sample_preview ? { 'sample-preview': P.sample_preview } : {}) };
    const ctx = { config: { id: run.config_id || null, params: P }, announcementRaw: P.announcement || null, counselAdd: new Map(Object.entries(P.counsel_add || {})), firms: P.counsel_firms || null,
      signoff: new Set((P.legal_fee_signoff || []).map(String)), defer: holdsMap(holds), ocrFontDataUri: () => font, browser,
      ...(run.mode === 'final' && P.batch ? { lots: new Set(P.batch.property_ids.map(String)), batchRule: P.batch.rule } : {}) };
    const r = await B.buildBatch(supabase, o, ctx);
    const snapshot = holds.map((h) => ({ id: h.id, account_number: h.account_number, category: h.reason_category, reason: h.reason, resolution_owner: h.resolution_owner, created_at: h.created_at }));
    if (r.blocked) {
      await must(supabase.from('statement_runs').update({ status: 'blocked', error: r.blocked.blockers.join(' | ').slice(0, 4000), summary: r.blocked, holds_snapshot: snapshot }).eq('id', run_id).select('id'), 'block run');
      return { status: 'blocked', blockers: r.blocked.blockers };
    }
    if (typeof verify === 'function') {
      const problem = await verify(r.files, r.summary);
      if (problem) {
        await must(supabase.from('statement_runs').update({ status: 'failed', error: `verification refused the build: ${String(problem)}`.slice(0, 4000), holds_snapshot: snapshot }).eq('id', run_id).eq('status', 'building').select('id'), 'refuse run');
        return { status: 'failed', error: String(problem) };
      }
    }
    // Each lot of a final batch, recorded before the run is marked built (migration 653: a lot is issued in one live
    // batch only; the database refuses a duplicate, which fails this build instead of issuing it twice).
    if (run.mode === 'final') await recordLots(supabase, run, r.files);
    const files = {};
    for (const [name, body] of Object.entries(r.files)) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const path = `runs/${run_id}/${name}`;
      const type = name.endsWith('.pdf') ? 'application/pdf' : name.endsWith('.csv') ? 'text/csv' : name.endsWith('.json') ? 'application/json' : 'text/html';
      const { error: ue } = await supabase.storage.from(BUCKET).upload(path, buf, { contentType: type, upsert: false });
      if (ue) throw new Error(`upload ${name}: ${ue.message}`);
      files[name] = { path, sha256: sha256(buf), bytes: buf.length };
    }
    const manifest = Object.keys(files).find((n) => n.endsWith('_manifest.csv'));
    await must(supabase.from('statement_runs').update({ status: 'built', built_at: new Date().toISOString(), summary: r.summary, verification: r.summary.verification, files, manifest_sha256: files[manifest].sha256, holds_snapshot: snapshot })
      .eq('id', run_id).eq('status', 'building').select('id'), 'finish run');
    return { status: 'built', statements: r.summary.statements, total: r.summary.total_pay_this_amount };
  } catch (e) {
    await supabase.from('statement_runs').update({ status: 'failed', error: String(e.message).slice(0, 4000) }).eq('id', run_id).eq('status', 'building');   // retires its lot rows (653)
    console.error('[statement_runs] build failed', JSON.stringify({ run_id, error: e.message }));
    return { status: 'failed', error: e.message };
  }
}

// A layout reissue (lib/statements/layout_reissue): the withdrawn source run's own files, restyled and proven
// text-identical page by page; the same lots, balances, cutoff, account numbers and manifest. Holds placed on a batch
// lot since the original build are listed separately in summary.layout_reissue.new_holds for the owner.
async function executeLayoutReissue(supabase, run, { browser = null, verify = null } = {}) {
  const LR = require('./layout_reissue');
  const src = await must(supabase.from('statement_runs').select('id, community_id, fiscal_year, mode, status, balance_cutoff, batch_number, config_id, withdrawn_at, files, summary, verification, manifest_sha256, approved_manifest_sha256, holds_snapshot')
    .eq('id', run.params.layout_of).single(), 'source run');
  const same = src.community_id === run.community_id && src.fiscal_year === run.fiscal_year && src.mode === 'final' && String(src.balance_cutoff) === String(run.balance_cutoff) && (src.batch_number || 1) === (run.batch_number || 1);
  if (!same || src.status !== 'superseded' || !src.withdrawn_at) throw new Error('the source of a layout reissue must be a withdrawn final run of the same association, year, cutoff and batch');
  if (!src.approved_manifest_sha256 || src.approved_manifest_sha256 !== src.manifest_sha256) throw new Error('the source run was never approved on its manifest; only an approved document is reissued');
  const srcFiles = {};
  for (const [name, f] of Object.entries(src.files || {})) {
    const { data, error } = await supabase.storage.from(BUCKET).download(f.path);
    if (error) throw new Error(`download ${name}: ${error.message}`);
    const buf = Buffer.from(await data.arrayBuffer());
    if (f.sha256 && sha256(buf) !== f.sha256) throw new Error(`${name} does not match its recorded SHA-256; the original is not reissued`);
    srcFiles[name] = buf;
  }
  const AS = require('./assessment_statement');
  const ownBrowser = !browser;
  const br = browser || await require('puppeteer').launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
  let out;
  try { out = await LR.rebuild({ srcFiles, browser: br, statementCss: AS.STATEMENT_CSS, announceCss: AS.ANNOUNCE_CSS }); } finally { if (ownBrowser) await br.close(); }
  const recName = Object.keys(srcFiles).find((n) => n.endsWith('_statements.json'));
  const lots = recName ? lotRows(run, JSON.parse(srcFiles[recName].toString('utf8'))) : [];
  const holds = await activeHolds(supabase, run.community_id, run.fiscal_year);
  const added = LR.newHolds(holds, src.holds_snapshot, lots);
  const layout = { source_run_id: src.id, source_manifest_sha256: src.manifest_sha256, ...out.report, new_holds: added, reissued_at: new Date().toISOString() };
  const files = { ...out.files, [`${out.report.pdf.replace(/\.pdf$/, '')}_layout.json`]: Buffer.from(JSON.stringify(layout, null, 2)) };
  const summary = { ...(src.summary || {}), layout_reissue: layout };
  const snapshot = holds.map((h) => ({ id: h.id, account_number: h.account_number, category: h.reason_category, reason: h.reason, resolution_owner: h.resolution_owner, created_at: h.created_at }));
  if (typeof verify === 'function') {
    const problem = await verify(files, summary);
    if (problem) {
      await must(supabase.from('statement_runs').update({ status: 'failed', error: `verification refused the build: ${String(problem)}`.slice(0, 4000), holds_snapshot: snapshot }).eq('id', run.id).eq('status', 'building').select('id'), 'refuse run');
      return { status: 'failed', error: String(problem) };
    }
  }
  await recordLots(supabase, run, files);
  const stored = {};
  for (const [name, buf] of Object.entries(files)) {
    const path = `runs/${run.id}/${name}`;
    const type = name.endsWith('.pdf') ? 'application/pdf' : name.endsWith('.csv') ? 'text/csv' : name.endsWith('.json') ? 'application/json' : 'text/html';
    const { error: ue } = await supabase.storage.from(BUCKET).upload(path, buf, { contentType: type, upsert: false });
    if (ue) throw new Error(`upload ${name}: ${ue.message}`);
    stored[name] = { path, sha256: sha256(buf), bytes: buf.length };
  }
  const manifest = Object.keys(stored).find((n) => n.endsWith('_manifest.csv'));
  if (stored[manifest].sha256 !== src.manifest_sha256) throw new Error('the manifest changed; a layout reissue never changes it');
  await must(supabase.from('statement_runs').update({ status: 'built', built_at: new Date().toISOString(), summary, verification: src.verification, files: stored, manifest_sha256: stored[manifest].sha256, holds_snapshot: snapshot })
    .eq('id', run.id).eq('status', 'building').select('id'), 'finish run');
  return { status: 'built', layout_reissue_of: src.id, statements: summary.statements, total: summary.total_pay_this_amount, pages: out.report.pages, new_holds: added.length };
}

function lotRows(run, records) {
  return (records.lots || []).filter((l) => l.property_id).map((l) => ({ run_id: run.id, community_id: run.community_id, fiscal_year: run.fiscal_year, batch_number: run.batch_number || 1,
    property_id: l.property_id, account_number: l.remittance_account_number || null, status: l.status === 'mailed' ? 'issued' : l.status, reason: l.reason || null,
    seq: l.seq, pdf_first_page: l.pdf_pages ? l.pdf_pages.first : null, pdf_last_page: l.pdf_pages ? l.pdf_pages.last : null,
    prior_balance_cents: l.prior_balance_cents, assessment_cents: l.assessment_cents, pay_this_amount_cents: l.pay_this_amount_cents }));
}
async function recordLots(supabase, run, files) {
  const name = Object.keys(files).find((n) => n.endsWith('_statements.json'));
  if (!name) throw new Error('the build has no per-lot records file; nothing can be issued without it');
  const rows = lotRows(run, JSON.parse(Buffer.isBuffer(files[name]) ? files[name].toString('utf8') : files[name]));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('statement_run_lots').insert(rows.slice(i, i + 500));
    if (error) throw new Error(/uq_statement_run_lots_issued_once|duplicate key/.test(error.message) ? `a lot in this batch was already issued in another batch: ${error.message}` : `lot records: ${error.message}`);
  }
  return rows.length;
}

// ---------------------------------------------------------------- approval package
// Per association: the latest final run for the year (and its status), release counts and totals, holds by category,
// counsel holds and exceptions, the verification, the interest runs not included, and whether it can be approved now.
async function approvalPackage(supabase, { fiscal_year }) {
  // '*': reads the batch, printed and mailed columns once migration 653 is applied, and still reads before it.
  const runs = await must(supabase.from('statement_runs').select('*')
    .eq('fiscal_year', fiscal_year).eq('mode', 'final').neq('status', 'superseded').order('created_at', { ascending: false }), 'runs');
  const comms = await must(supabase.from('communities').select('id, name'), 'communities');
  const name = Object.fromEntries(comms.map((c) => [c.id, c.name]));
  // The latest run of each batch of each association (Ed 2026-12-04: batches).
  const latest = new Map();
  for (const r of runs) { const k = `${r.community_id}:${r.batch_number || 1}`; if (!latest.has(k)) latest.set(k, r); }
  const out = [];
  for (const r of latest.values()) {
    const cid = r.community_id;
    const holds = await activeHolds(supabase, cid, fiscal_year);
    // Every hold, outstanding and released, with its evidence and release attribution (Ed 2026-12-01).
    const allRaw = (await must(supabase.from('statement_mail_holds').select('*').eq('community_id', cid).order('created_at'), 'all holds'))
      .filter((h) => h.fiscal_year == null || Number(h.fiscal_year) === Number(fiscal_year));
    const reqs = await requirementsFor(supabase, allRaw.map((h) => h.id));
    const allHolds = allRaw
      .map((h) => ({ id: h.id, account: h.account_number, status: h.status, category: h.reason_category, restricted: ['legal', 'counsel_review', 'ownership', 'owner_decision'].includes(h.reason_category) || !!h.reserved_for_owner,
        reason: h.reason, resolution_owner: h.resolution_owner, assigned_to: h.assigned_to || null, follow_up_due: h.follow_up_due || null, recorded_by: h.created_by, recorded_provenance: h.created_provenance, source: h.source_file || h.source,
        reserved_for_owner: !!h.reserved_for_owner,
        requirements: (reqs[h.id] || []).map((r) => ({ id: r.id, label: r.label, status: r.status, accepts: (r.spec || {}).types || [], evidence: r.satisfied_evidence, satisfied_by: r.satisfied_by, satisfied_provenance: r.satisfied_provenance, waived_reason: r.waived_reason, added_by: r.created_by })),
        released: h.status === 'released' ? { at: h.released_at, by: h.released_by, provenance: h.released_provenance, how: h.release_reason, evidence: h.release_evidence } : null }));
    const changedAfter = r.built_at ? (await must(supabase.from('statement_mail_holds').select('id, created_at, released_at').eq('community_id', cid), 'holds changed'))
      .filter((h) => (h.created_at > r.built_at) || (h.released_at && h.released_at > r.built_at)).length : 0;
    const byCat = {};
    for (const h of holds) byCat[h.reason_category] = (byCat[h.reason_category] || 0) + 1;
    const S = r.summary || {};
    // A layout reissue shows its withdrawn original (kept for audit, never for printing) and any hold placed on one of
    // its lots since the original build, separately, for the owner before release (Ed 2026-12-04).
    let layout = null;
    if ((r.params || {}).layout_of) {
      const { data: src } = await supabase.from('statement_runs').select('id, approved_at, approved_by_email, released_at, released_by, release_note, withdrawn_at, withdrawn_by_email, withdraw_reason, manifest_sha256, files').eq('id', r.params.layout_of).maybeSingle();
      const L = S.layout_reissue || {};
      layout = { source_run_id: r.params.layout_of, reason: r.params.layout_reason || null, same_manifest: !!(src && r.manifest_sha256 && src.manifest_sha256 === r.manifest_sha256),
        pages: L.pages ?? null, text_identical_pages: L.text_identical_pages ?? null, old_pdf_sha256: L.old_pdf_sha256 || null, new_pdf_sha256: L.new_pdf_sha256 || null, new_holds: L.new_holds || [],
        original: src ? { approved: src.approved_at ? { at: src.approved_at, by: src.approved_by_email } : null, released: src.released_at ? { at: src.released_at, by: src.released_by, note: src.release_note } : null,
          withdrawn: { at: src.withdrawn_at, by: src.withdrawn_by_email, reason: src.withdraw_reason }, files: Object.keys(src.files || {}) } : null };
    }
    let register = null;
    try { register = await require('./mailing_register').register(supabase, { community_id: cid, fiscal_year }); } catch (e) { register = { error: e.message }; }
    out.push({
      community_id: cid, community: name[cid] || cid, run_id: r.id, status: r.status, balance_cutoff: r.balance_cutoff,
      batch: { number: r.batch_number || 1, rule: ((r.params || {}).batch || {}).rule || null, lots: (((r.params || {}).batch || {}).property_ids || []).length || null, counts: ((r.params || {}).batch || {}).counts || null },
      requested_by: r.requested_by, provenance: r.provenance, built_at: r.built_at, error: r.error || null,
      release: { statements: S.statements ?? null, total_pay_this_amount: S.total_pay_this_amount ?? null, total_prior_balance: S.total_prior_balance ?? null, assessment_per_lot: S.assessment_per_lot ?? null, due_date: S.due_date ?? null },
      held: { mailing_holds: S.deferred ?? holds.length, holds_by_category: byCat, counsel_hold: S.counsel_hold ?? null, exceptions: S.exceptions ?? null, held_pay_this_amount: S.held_pay_this_amount ?? null },
      detail: { deferred: S.deferred_detail || [], counsel: S.counsel_hold_detail || [], exceptions: S.exceptions_detail || [] },
      holds: { outstanding: allHolds.filter((h) => h.status === 'active'), released: allHolds.filter((h) => h.status === 'released') },
      verification: r.verification || null, warnings: S.warnings || [],
      holds_changed_since_build: changedAfter,
      register,
      can_approve: r.status === 'built' && changedAfter === 0 && !!(r.verification && r.verification.reconciles) && !!(register && register.reconciliation && register.reconciliation.reconciled),
      approved: r.approved_at ? { at: r.approved_at, by: r.approved_by_email } : null,
      released: r.released_at ? { at: r.released_at, by: r.released_by, note: r.release_note || null } : null,
      printed: r.printed_at ? { at: r.printed_at, by: r.printed_by } : null,
      mailed: r.mailed_at ? { at: r.mailed_at, by: r.mailed_by } : null,
      files: Object.keys(r.files || {}),
      layout_reissue: layout,
    });
  }
  out.sort((a, b) => a.community.localeCompare(b.community) || a.batch.number - b.batch.number);
  const tot = out.reduce((t, x) => ({ statements: t.statements + Number(x.release.statements || 0), cents: t.cents + cents(x.release.total_pay_this_amount) }), { statements: 0, cents: 0 });
  return { fiscal_year, associations: out, totals: { statements: tot.statements, total_pay_this_amount: (tot.cents / 100).toFixed(2) }, mailing: 'Nothing mails until the owner approves each association\'s run here; then Amanda coordinates the mailing and records the release.' };
}

// The owner's approval of one built final run (the database checks it is his signed-in account, this exact manifest,
// and that no hold changed after the build).
async function approveRun(supabase, { run_id, user_id, email, note = null }) {
  const run = await must(supabase.from('statement_runs').select('id, status, mode, manifest_sha256, community_id, fiscal_year').eq('id', run_id).single(), 'run');
  if (run.status !== 'built' || run.mode !== 'final') throw Object.assign(new Error(`run is ${run.mode} ${run.status}; only a built final run is approved`), { code: 'invalid_state' });
  // The master mailing register must reconcile before a batch is approved (Ed 2026-12-04): every lot in exactly one
  // state, no lot with two original statements, no statement for a lot outside the association.
  const reg = await require('./mailing_register').register(supabase, { community_id: run.community_id, fiscal_year: run.fiscal_year });
  if (!reg.reconciliation.reconciled) throw Object.assign(new Error(`the mailing register does not reconcile: ${reg.reconciliation.text}`), { code: 'register_not_reconciled' });
  const rows = await must(supabase.from('statement_runs').update({ status: 'approved', approved_by_user_id: user_id, approved_by_email: email, approved_manifest_sha256: run.manifest_sha256, approval_note: note })
    .eq('id', run_id).eq('status', 'built').select('id, status, approved_at'), 'approve');
  return rows[0];
}

// The owner withdraws an approved or released run that nothing was printed or mailed from, and the same document is
// reissued with the current statement layout (Ed 2026-12-04, every association: "For a formatting-only correction,
// preserve the original approved accounting data, cutoff date, account numbers and property list. Do not recalculate
// balances or change the batch population."). Migration 656 enforces who, the reason and the unprinted state. The
// reissue is a new final run of the same batch, cutoff and config whose params name the source (layout_of); it is built
// from the source's own files (executeLayoutReissue) and needs the owner's approval again. A run already withdrawn
// without a reissue gets one (a retry after a failed request). -> { withdrawn, run (requested), of_lots }
async function withdrawAndRebuild(supabase, { run_id, user_id, email, reason }) {
  if (String(reason || '').trim().length < 5) throw Object.assign(new Error('state why the run is withdrawn'), { code: 'invalid_input' });
  const cols = 'id, status, mode, community_id, fiscal_year, balance_cutoff, batch_number, config_id, params, printed_at, mailed_at, withdrawn_at, approved_manifest_sha256, manifest_sha256';
  const old = await must(supabase.from('statement_runs').select(cols).eq('id', run_id).single(), 'run');
  if (old.printed_at || old.mailed_at) throw Object.assign(new Error('this run is recorded as printed or mailed; it is never withdrawn (record a reprint or corrected statement instead)'), { code: 'already_printed' });
  const retry = old.status === 'superseded' && old.withdrawn_at;
  if (old.mode !== 'final' || (!retry && !['approved', 'released'].includes(old.status))) throw Object.assign(new Error(`run is ${old.mode} ${old.status}; only an approved or released final run is withdrawn`), { code: 'invalid_state' });
  if (!old.approved_manifest_sha256) throw Object.assign(new Error('the run was never approved; rebuild it from Build instead'), { code: 'invalid_state' });
  const ids = ((old.params || {}).batch || {}).property_ids || [];
  const others = await must(supabase.from('statement_runs').select('id, status, params').eq('community_id', old.community_id).eq('fiscal_year', old.fiscal_year).eq('mode', 'final')
    .in('status', ['requested', 'building', 'built', 'approved', 'released']), 'open runs');
  const prior = others.find((r) => (r.params || {}).layout_of === old.id);
  if (prior) return { withdrawn: old, run: prior, existing: true, of_lots: ids.length };
  const busy = others.find((r) => ['requested', 'building'].includes(r.status));
  if (busy) throw Object.assign(new Error('another statement run of this association is being built; withdraw after it finishes'), { code: 'invalid_state' });
  let withdrawn = old;
  if (!retry) {
    const rows = await must(supabase.from('statement_runs').update({ status: 'superseded', withdrawn_by_user_id: user_id, withdrawn_by_email: email, withdraw_reason: String(reason).trim() })
      .eq('id', run_id).in('status', ['approved', 'released']).is('printed_at', null).is('mailed_at', null).select('id, status, withdrawn_at'), 'withdraw');
    if (!rows.length) throw Object.assign(new Error('the run changed meanwhile; nothing was withdrawn'), { code: 'invalid_state' });
    withdrawn = rows[0];
  }
  const params = { ...(old.params || {}), layout_of: old.id, layout_reason: String(reason).trim() };
  const run = await must(supabase.from('statement_runs').insert({ community_id: old.community_id, fiscal_year: old.fiscal_year, mode: 'final', balance_cutoff: old.balance_cutoff, config_id: old.config_id,
    params, batch_number: old.batch_number || 1, requested_by: email, provenance: null, executor: `staff:${email}` }).select('*').single(), 'request layout reissue');
  return { withdrawn, run, existing: false, of_lots: ids.length };
}

// Mailing released (Amanda or staff record it once the owner approved): the run is handed to print and mail. Recorded
// only; nothing is sent from here.
async function releaseRun(supabase, { run_id, by, note = null }) {
  assertBy(by);
  const rows = await must(supabase.from('statement_runs').update({ status: 'released', released_by: by.who, released_provenance: by.provenance, release_note: note })
    .eq('id', run_id).eq('status', 'approved').select('id, status, released_at'), 'release');
  if (!rows.length) throw Object.assign(new Error('only a run the owner approved can be released for mailing'), { code: 'not_approved' });
  return rows[0];
}

// Printing and mailing, recorded separately and once each (Ed 2026-12-04; migration 653 enforces the order:
// released -> printed -> mailed). Recorded only; nothing is sent from here.
async function recordPrinted(supabase, { run_id, by, note = null }) {
  assertBy(by);
  const rows = await must(supabase.from('statement_runs').update({ printed_at: new Date().toISOString(), printed_by: by.who, printed_provenance: by.provenance, print_note: note })
    .eq('id', run_id).eq('status', 'released').is('printed_at', null).select('id, status, printed_at'), 'printed');
  if (!rows.length) throw Object.assign(new Error('only a run released for mailing, not yet recorded as printed, can be recorded as printed'), { code: 'invalid_state' });
  return rows[0];
}
async function recordMailed(supabase, { run_id, by, note = null }) {
  assertBy(by);
  const rows = await must(supabase.from('statement_runs').update({ mailed_at: new Date().toISOString(), mailed_by: by.who, mailed_provenance: by.provenance, mail_note: note })
    .eq('id', run_id).eq('status', 'released').not('printed_at', 'is', null).is('mailed_at', null).select('id, status, mailed_at'), 'mailed');
  if (!rows.length) throw Object.assign(new Error('only a printed run, not yet recorded as mailed, can be recorded as mailed'), { code: 'invalid_state' });
  return rows[0];
}

// A withdrawn run's statement documents are kept for audit and never served for printing or mailing: only the owner
// opens them, as an audit copy (Ed 2026-12-04). Its data files (manifest, records) stay readable.
async function signedUrl(supabase, run_id, name, { audit = false, owner = false } = {}) {
  const run = await must(supabase.from('statement_runs').select('files, status, withdrawn_at').eq('id', run_id).single(), 'run');
  const f = (run.files || {})[name];
  if (!f) throw Object.assign(new Error('no such file on this run'), { code: 'not_found' });
  if (run.withdrawn_at && /\.(pdf|html)$/i.test(name) && !(audit && owner)) throw Object.assign(new Error('this run was withdrawn; its statements are not for printing or mailing (the owner can open an audit copy)'), { code: 'withdrawn' });
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(f.path, 600);
  if (error) throw new Error(`signed url: ${error.message}`);
  return data.signedUrl;
}

module.exports = { withdrawAndRebuild, executeLayoutReissue, rateApprovalNote, finalRunGate, rateApprovalProblem, cutoffConfirmation, fontAvailable, addRequirement, satisfyRequirement, waiveRequirement, requirementsFor, reserveHoldForOwner, reclassifyHold, EVIDENCE_TYPES, BUCKET, CATEGORIES, ready, activeHolds, holdsMap, addHold, releaseHold, importHolds, categorize, activeConfig, saveConfig, requestRun, executeRun, approvalPackage, approveRun, releaseRun, recordPrinted, recordMailed, recordLots, lotRows, openItemsTouching, recordedAfterConfirmation, hooks, signedUrl, assertBy, accountIndex };

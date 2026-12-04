// ============================================================================
// lib/statements/mailing_register.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed: "make sure we have a permanent master mailing register covering every lot in the association. Each lot should
// receive exactly one original 2027 assessment statement, regardless of how many batches we generate ... see at any
// time how many lots are awaiting statements, approved, printed, mailed or on hold. After each batch, reconcile these
// counts to the association's total lot count so we can identify any omissions or duplicates. Any necessary reprint
// or corrected statement should be separately identified and tracked. Use the batch infrastructure we just built. Do
// not create a parallel tracking system."
//
// The register is READ from the batch records, never kept separately:
//   the lots          properties of the association not excluded (the association's lot count)
//   what was issued   statement_run_lots (migration 653): one row per lot per built batch; a lot is issued in at most
//                     one live batch (unique index), and an approved batch's lots are never retired (trigger)
//   batch state       statement_runs: approved_at, printed_at, mailed_at (each recorded once, in order)
//   holds             statement_mail_holds active for the year
//   reissues          statement_reissues (migration 655): reprints and corrected statements, apart from originals
//
// Every lot is in exactly one state, so the states add up to the lot count; anything that does not (a lot issued twice,
// a statement issued for a lot that is not one of the association's lots) is listed as a reconciliation problem.
// Read-only.
// ============================================================================

const { fetchAllQuery } = require('../db/fetch_all');

const STATES = ['awaiting', 'on_hold', 'in_batch_unapproved', 'approved', 'printed', 'mailed'];
const LABEL = { awaiting: 'Awaiting a statement', on_hold: 'On hold', in_batch_unapproved: 'In a batch awaiting approval', approved: 'Approved, not printed', printed: 'Printed, not mailed', mailed: 'Mailed' };

async function all(q, what, orderBy = 'id') {
  try { return await fetchAllQuery(q, { orderBy }); } catch (e) { throw Object.assign(new Error(`${what}: ${e.message}`), { code: e.code }); }
}
const missingTable = (e) => /does not exist|schema cache|42P01/i.test(String((e && e.message) || '') + String((e && e.code) || ''));

/**
 * PURE. The state of one lot from its live issued row (with its run) and whether it has an active hold.
 * issued: { run: { approved_at, printed_at, mailed_at } } | null
 */
function lotState(issued, held) {
  if (issued) {
    const r = issued.run || {};
    if (r.mailed_at) return 'mailed';
    if (r.printed_at) return 'printed';
    if (r.approved_at) return 'approved';
    return 'in_batch_unapproved';
  }
  return held ? 'on_hold' : 'awaiting';
}

/**
 * PURE. The register from the facts.
 * lots: [{ id, account_number?, street_address? }]; lotRows: statement_run_lots rows (active) with run; holds: property ids;
 * reissues: statement_reissues rows.
 */
function build({ lots = [], lotRows = [], holds = new Set(), reissues = [] }) {
  const lotIds = new Set(lots.map((l) => String(l.id)));
  const issuedBy = new Map();
  const duplicates = [];
  const orphans = [];
  const heldInBatch = new Map();
  for (const r of lotRows) {
    if (!r.active) continue;
    const p = String(r.property_id);
    if (r.status !== 'issued') { heldInBatch.set(p, r); continue; }
    if (!lotIds.has(p)) orphans.push({ property_id: p, batch_number: r.batch_number, run_id: r.run_id });
    if (issuedBy.has(p)) duplicates.push({ property_id: p, batches: [issuedBy.get(p).batch_number, r.batch_number] });
    else issuedBy.set(p, r);
  }
  const counts = Object.fromEntries(STATES.map((s) => [s, 0]));
  const byLot = [];
  for (const l of lots) {
    const p = String(l.id);
    const iss = issuedBy.get(p) || null;
    const st = lotState(iss, holds.has(p) || heldInBatch.has(p));
    counts[st]++;
    byLot.push({ property_id: p, state: st, batch_number: iss ? iss.batch_number : null, run_id: iss ? iss.run_id : null });
  }
  const batches = new Map();
  for (const r of lotRows.filter((x) => x.active)) {
    const b = batches.get(r.batch_number) || { batch_number: r.batch_number, run_id: r.run_id, issued: 0, held_or_exception: 0, approved_at: (r.run || {}).approved_at || null, printed_at: (r.run || {}).printed_at || null, mailed_at: (r.run || {}).mailed_at || null, run_status: (r.run || {}).status || null };
    if (r.status === 'issued') b.issued++; else b.held_or_exception++;
    batches.set(r.batch_number, b);
  }
  const reissueCounts = { reprint: 0, corrected: 0, printed: 0, mailed: 0, open: 0 };
  for (const x of reissues) { reissueCounts[x.kind] = (reissueCounts[x.kind] || 0) + 1; if (x.mailed_at) reissueCounts.mailed++; else if (x.printed_at) reissueCounts.printed++; else reissueCounts.open++; }
  const accounted = STATES.reduce((t, s) => t + counts[s], 0);
  const originals_issued = issuedBy.size;
  const reconciled = accounted === lots.length && !duplicates.length && !orphans.length;
  return {
    total_lots: lots.length, counts, labels: LABEL, originals_issued,
    reconciliation: { reconciled, accounted, total_lots: lots.length, duplicates, orphans,
      text: reconciled ? `All ${lots.length} lots accounted for: ${STATES.map((s) => `${counts[s]} ${LABEL[s].toLowerCase()}`).join(', ')}. No lot has more than one original statement.`
        : `NOT reconciled: ${duplicates.length} lot(s) with two original statements, ${orphans.length} statement(s) for lots not in the association, ${accounted} of ${lots.length} lots accounted for.` },
    batches: [...batches.values()].sort((a, b) => a.batch_number - b.batch_number),
    reissues: reissueCounts,
    lots: byLot,
  };
}

/** The register for an association-year. opts.detail: include the per-lot list. */
async function register(supabase, { community_id, fiscal_year, detail = false }) {
  const year = Number(fiscal_year);
  const lots = await all(() => supabase.from('properties').select('id').eq('community_id', community_id).is('excluded_at', null), 'lots');
  const rows = await all(() => supabase.from('statement_run_lots').select('id, run_id, property_id, batch_number, status, active, account_number')
    .eq('community_id', community_id).eq('fiscal_year', year).eq('active', true), 'batch lots');
  const runIds = [...new Set(rows.map((r) => r.run_id))];
  const runs = new Map();
  for (let i = 0; i < runIds.length; i += 100) {
    const { data, error } = await supabase.from('statement_runs').select('id, status, approved_at, printed_at, mailed_at').in('id', runIds.slice(i, i + 100));
    if (error) throw new Error(`runs: ${error.message}`);
    for (const r of data || []) runs.set(r.id, r);
  }
  for (const r of rows) r.run = runs.get(r.run_id) || null;
  const SR = require('./statement_runs');
  const holds = new Set((await SR.activeHolds(supabase, community_id, year)).map((h) => String(h.property_id)).filter(Boolean));
  let reissues = [];
  {
    const { data, error } = await supabase.from('statement_reissues').select('id, kind, printed_at, mailed_at, property_id').eq('community_id', community_id).eq('fiscal_year', year);
    if (error && !missingTable(error)) throw new Error(`reissues: ${error.message}`);
    reissues = data || [];
  }
  const out = build({ lots, lotRows: rows, holds, reissues });
  if (!detail) delete out.lots;
  return { community_id, fiscal_year: year, ...out };
}

// ---- Reprints and corrected statements (migration 655): never a second original ------------------------------------
const reissueErr = (m, code = 'reissue_refused') => Object.assign(new Error(m), { code });

/**
 * Record that a lot's statement must be reprinted or corrected. The original must be issued in an approved batch.
 * -> the reissue row, with the original's batch and PDF pages (a reprint prints those pages of the batch file).
 */
async function recordReissue(supabase, { community_id, fiscal_year, account_number = null, property_id = null, kind, reason, by }) {
  const { assertBy } = require('./statement_runs');
  assertBy(by);
  if (!['reprint', 'corrected'].includes(kind)) throw reissueErr('kind must be reprint or corrected', 'invalid_input');
  if (String(reason || '').trim().length < 8) throw reissueErr('a reprint or correction needs a reason (8 characters or more)', 'invalid_input');
  let q = supabase.from('statement_run_lots').select('id, run_id, property_id, account_number, batch_number, pdf_first_page, pdf_last_page')
    .eq('community_id', community_id).eq('fiscal_year', Number(fiscal_year)).eq('status', 'issued').eq('active', true);
  if (property_id) q = q.eq('property_id', property_id); else if (account_number) q = q.eq('account_number', String(account_number).trim()); else throw reissueErr('name the lot (account number)', 'invalid_input');
  const { data: lots, error } = await q;
  if (error) throw new Error(`original statement: ${error.message}`);
  if (!lots || lots.length !== 1) throw reissueErr(lots && lots.length ? 'more than one original matches; name the lot by property' : 'this lot has no original statement issued yet; it belongs in a batch, not a reprint');
  const lot = lots[0];
  const { data: run, error: rErr } = await supabase.from('statement_runs').select('id, approved_at').eq('id', lot.run_id).maybeSingle();
  if (rErr) throw new Error(`batch: ${rErr.message}`);
  if (!run || !run.approved_at) throw reissueErr(`batch ${lot.batch_number} is not approved yet; correct the batch before approval instead`);
  const { data: row, error: iErr } = await supabase.from('statement_reissues').insert({ original_lot_id: lot.id, community_id, fiscal_year: Number(fiscal_year), property_id: lot.property_id, account_number: lot.account_number,
    kind, reason: String(reason).trim(), requested_by: by.who, requested_provenance: by.provenance || null }).select('*').single();
  if (iErr) throw Object.assign(new Error(`reissue: ${iErr.message}`), { code: iErr.code });
  return { ...row, original: { batch_number: lot.batch_number, run_id: lot.run_id, pdf_first_page: lot.pdf_first_page, pdf_last_page: lot.pdf_last_page } };
}

/** Printed, then mailed, each recorded once (the database enforces the order and once-only). */
async function recordReissueStep(supabase, { id, step, by }) {
  const { assertBy } = require('./statement_runs');
  assertBy(by);
  if (!['printed', 'mailed'].includes(step)) throw reissueErr('step must be printed or mailed', 'invalid_input');
  const patch = step === 'printed' ? { printed_at: new Date().toISOString(), printed_by: by.who } : { mailed_at: new Date().toISOString(), mailed_by: by.who };
  let q = supabase.from('statement_reissues').update(patch).eq('id', id).is(`${step}_at`, null);
  if (step === 'mailed') q = q.not('printed_at', 'is', null);
  const { data, error } = await q.select('*');
  if (error) throw Object.assign(new Error(`reissue ${step}: ${error.message}`), { code: error.code });
  if (!data || !data.length) throw reissueErr(step === 'mailed' ? 'a reissue is recorded as mailed once, after it is printed' : 'this reissue is already recorded as printed');
  return data[0];
}

async function listReissues(supabase, { community_id, fiscal_year }) {
  const { data, error } = await supabase.from('statement_reissues').select('*').eq('community_id', community_id).eq('fiscal_year', Number(fiscal_year)).order('created_at');
  if (error) { if (missingTable(error)) return { ready: false, reissues: [] }; throw new Error(`reissues: ${error.message}`); }
  return { ready: true, reissues: data || [] };
}

module.exports = { STATES, LABEL, lotState, build, register, recordReissue, recordReissueStep, listReissues };

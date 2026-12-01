// ============================================================================
// lib/accounting/correct_entry.js
// ----------------------------------------------------------------------------
// A POSTED journal entry is permanent. Its lines are never deleted or
// rewritten by an application workflow, in an open period or a closed one
// (Ed 2026-10-09). A posted entry that is wrong is corrected by an explicit
// correcting entry: a reversal of the live entry (posting.js voidJournalEntry,
// linked by reverses_je_id), plus a replacement when the workflow re-posts.
// The link (invoice, original entry, corrected entry, correcting entry,
// replacement, actor, time, reason) is recorded as DATA in
// journal_entry_corrections (migration 503), never only in a memo.
//
// THE SCAR (2026-09-28/29, Lakes of Pine Forest). Re-coding four unpaid
// Barker Cypress MUD bills ran "delete lines; delete header" inside a
// try/catch. supabase-js returns { error } and never throws: the lines went,
// the header delete was refused by the FK from the conversion neutralization
// (CONV-LPF-20260731-NEUT-*.reverses_je_id), nobody saw it, and the bills were
// re-posted. JE-2026-00169..00172 have had no lines since.
//
// voidLiveEntry() decides WHICH entry comes off the books, by reversal only:
//   0. a conversion opening entry (source_module 'opening_entry'), or an entry
//      more than one bill points at       -> refused (never reversed for one bill)
//   1. already voided                      -> nothing to reverse
//   2. the entry is itself a reversal      -> refused
//   3. fully reversed by another entry (a conversion NEUT) -> never reversed a
//      second time. If the conversion re-posted it (CONV-*-REPOST-*), the
//      re-post is the live entry and is reversed instead.
//      A partial reversal is refused.
//   4. otherwise                           -> reversed. For an uncommitted
//      (unpaid) bill whose entry sits in an open, post-cutover period the
//      reversal is dated the entry's own date, so that month carries the bill
//      once; otherwise it is dated today (voidJournalEntry's default).
// Every failure throws an Error with .code and a staff-safe .detail (also
// .userMessage, which safeErrorMessage shows as-is). Callers stop on a throw.
// ============================================================================

const OPEN = ['open', 'reopened'];
const CONV_NEUT = /^CONV-.*-NEUT-/;
const CONV_REPOST = /^CONV-.*-REPOST-/;
const KINDS = ['ap_recode', 'ap_line_recode', 'ap_hold_prior_periods', 'ap_vendor_change'];   // ap_vendor_change: migration 621

function fail(code, detail, extra) {
  return Object.assign(new Error(code), { code, detail, userMessage: detail }, extra || {});
}

// Posted entries whose reverses_je_id points at this one.
async function findReversals(supabase, journalEntryId) {
  const { data, error } = await supabase.from('journal_entries')
    .select('id, reference, status, total_debits_cents')
    .eq('reverses_je_id', journalEntryId);
  if (error) throw fail('reversal_lookup_failed', `Could not check whether this entry was already reversed (${error.message}). Nothing was changed.`);
  return data || [];
}

/**
 * Take a posted entry's effect off the books by reversal. Never deletes.
 * @returns {Promise<{mode:'voided'|'already_voided'|'already_reversed', reference, corrected_je_id?, reversal_je_id?, reversal_reference?, note?}>}
 */
async function voidLiveEntry(o) {
  const { supabase, journal_entry_id, void_reason, uncommitted = false, posted_by_user_id } = o || {};
  if (!supabase) throw fail('supabase_required', 'Internal error: no database client.');
  if (!journal_entry_id) throw fail('journal_entry_id_required', 'Internal error: no journal entry given.');
  if (!void_reason) throw fail('void_reason_required', 'Internal error: a correction needs a reason. Nothing was changed.');
  const voidJE = o.voidJournalEntry || require('./posting').voidJournalEntry;

  const { data: je, error: jeErr } = await supabase.from('journal_entries')
    .select('id, community_id, period_id, reference, posting_date, status, reverses_je_id, total_debits_cents, source_module')
    .eq('id', journal_entry_id).maybeSingle();
  if (jeErr) throw fail('entry_lookup_failed', `Could not read the posted entry (${jeErr.message}). Nothing was changed.`);
  if (!je) throw fail('entry_not_found', 'The posted entry this bill points at could not be found. Nothing was changed.');
  const ref = je.reference;

  // NEVER reverse an entry that is not this one bill's own accrual (Ed 2026-10-09).
  // A conversion opening AP bill points at the community's opening entry
  // (CONV-<code>-OPEN-<fund>), which carries the WHOLE opening trial balance
  // (Canyon Gate: 74 lines, $1.26M, 12 bills). Re-coding one attached bill must
  // not take the whole opening balance off the books. Same for any entry more
  // than one bill points at: reversing it reverses the other bills too.
  if (je.source_module === 'opening_entry') {
    throw fail('opening_entry_not_recodable', `${ref} is the conversion's opening-balance entry; it carries the community's whole opening balance, not just this bill. Conversion opening AP must be corrected through an opening-balance correction, not by re-coding the bill. Nothing was changed.`);
  }
  {
    const { data: sharers, error: shErr } = await supabase.from('ap_invoices').select('id').eq('posting_journal_entry_id', je.id).limit(3);
    if (shErr) throw fail('entry_sharing_lookup_failed', `Could not check which bills ${ref} posts (${shErr.message}). Nothing was changed.`);
    if ((sharers || []).length > 1) {
      throw fail('entry_shared_by_bills', `${ref} posts more than one bill; reversing it would take the other bills off the books too. Correct it through an opening-balance or journal correction, not by re-coding one bill. Nothing was changed.`);
    }
  }

  if (je.status === 'voided') return { mode: 'already_voided', reference: ref, corrected_je_id: je.id };
  if (je.reverses_je_id) {
    throw fail('entry_is_a_reversal', `${ref} is itself a reversal of another entry. Reversing it would bring that entry back onto the books, so nothing was changed.`);
  }

  const reversals = (await findReversals(supabase, je.id)).filter((r) => r.status === 'posted');
  if (reversals.length) {
    const reversed = reversals.reduce((t, r) => t + Number(r.total_debits_cents || 0), 0);
    const names = reversals.map((r) => r.reference).join(', ');
    if (reversed !== Number(je.total_debits_cents || 0)) {
      throw fail('entry_partially_reversed', `${ref} is partly reversed by ${names}; what remains of it can't be determined safely. Nothing was changed.`);
    }
    // A conversion that neutralized an entry may also have re-posted it on the
    // cutover date; then the re-post is the live entry. (Same rule as
    // lib/accounting/ap_as_of.js uses for an invoice's effective date.)
    if (reversals.some((r) => CONV_NEUT.test(r.reference || ''))) {
      const { data: reposts, error: rpErr } = await supabase.from('journal_entries')
        .select('id, reference, status').eq('source_reference', je.id);
      if (rpErr) throw fail('repost_lookup_failed', `Could not check for a conversion re-post of ${ref} (${rpErr.message}). Nothing was changed.`);
      const live = (reposts || []).filter((r) => CONV_REPOST.test(r.reference || '') && r.status !== 'voided');
      if (live.length > 1) throw fail('entry_reposted_twice', `${ref} has more than one conversion re-post (${live.map((r) => r.reference).join(', ')}). Nothing was changed.`);
      if (live.length === 1) {
        const out = await voidLiveEntry({ ...o, journal_entry_id: live[0].id });
        return { ...out, note: `${ref} was neutralized by ${names} and re-posted as ${live[0].reference}; the re-post was reversed.` };
      }
    }
    return { mode: 'already_reversed', reference: ref, corrected_je_id: je.id, reversal_reference: names, note: `${ref} was already reversed by ${names}; left as it is.` };
  }

  // Same-date reversal only for an uncommitted bill in an open, post-cutover period.
  const { data: period, error: pErr } = await supabase.from('accounting_periods')
    .select('id, status').eq('id', je.period_id).maybeSingle();
  if (pErr) throw fail('period_lookup_failed', `Could not read the accounting period of ${ref} (${pErr.message}). Nothing was changed.`);
  const { getGlCutoverDate } = require('./cutover');
  let cutover;
  try { cutover = await getGlCutoverDate(supabase, je.community_id); }
  catch (e) { throw fail('cutover_lookup_failed', `Could not read the community's GL cutover date (${e.message}). Nothing was changed.`); }
  const postingDay = String(je.posting_date).slice(0, 10);
  const sameDay = uncommitted && !!period && OPEN.includes(period.status) && !(cutover && postingDay < cutover);

  let out;
  try { out = await voidJE({ journal_entry_id: je.id, void_reason, posted_by_user_id, reversal_date: sameDay ? postingDay : undefined }); }
  catch (e) { throw fail('reversal_failed', `Could not reverse ${ref} (${e.message}). Nothing was changed.`); }
  const rev = (out && out.reversal_entry) || {};
  return { mode: 'voided', reference: ref, corrected_je_id: je.id, reversal_je_id: rev.id || null, reversal_reference: rev.reference || null };
}

// The correction log must be writable BEFORE anything posts; otherwise a
// correction would land on the books with no record of who and why.
async function assertCorrectionLogReady(supabase) {
  const { error } = await supabase.from('journal_entry_corrections').select('id').limit(1);
  if (error) {
    throw fail('correction_log_unavailable', `Changing a posted entry needs the correction log (migration 503), which is not available (${error.message}). Nothing was changed.`);
  }
}

/**
 * Record the link as data. Append-only (migration 503 refuses UPDATE/DELETE).
 * Returns null on success, or a staff-safe warning string when the entries
 * posted but the link could not be written (logged CRITICAL with every id).
 */
async function recordCorrection(supabase, r) {
  if (!KINDS.includes(r.kind)) throw fail('invalid_correction_kind', `Internal error: unknown correction kind ${r.kind}.`);
  const row = {
    community_id: r.community_id,
    invoice_id: r.invoice_id || null,
    original_je_id: r.original_je_id,
    corrected_je_id: r.corrected_je_id || r.original_je_id,
    correcting_je_id: r.correcting_je_id || null,
    replacement_je_id: r.replacement_je_id || null,
    kind: r.kind,
    actor_user_id: r.actor_user_id || null,
    actor_name: r.actor_name || 'Staff',
    reason: String(r.reason || '').slice(0, 2000),
  };
  const { error } = await supabase.from('journal_entry_corrections').insert(row);
  if (!error) return null;
  console.error('[correct_entry] CRITICAL: correction posted but its link could not be recorded:', JSON.stringify(row), error.message);
  return 'The correction posted, but its audit link (who, why, which entries) could not be saved. Tell Ed; the details are in the server log.';
}

// Plain-English sentence for the invoice's audit trail.
function describeCorrection(v, replacementRef) {
  if (!v) return '';
  const what = v.mode === 'voided'
    ? `${v.reference} reversed by ${v.reversal_reference || 'a reversal'}`
    : v.mode === 'already_reversed' ? `${v.reference} was already reversed by ${v.reversal_reference}` : `${v.reference} was already voided`;
  return `Original entry kept; ${what}${replacementRef ? `; replacement ${replacementRef} posted` : ''}.`;
}

// ---- The bill keeps its own state across a correction (Ed 2026-11-30) ----
// Reversing a bill's accrual (gl_void_entry, migration 609) also VOIDS an unpaid bill whose posting it
// reverses: right for "void this bill", wrong for a re-code, where a replacement accrual follows. A re-coded
// bill sat voided with a live, correct replacement and could not be approved or paid (Canyon Gate, 11/30).
// So every route that reverses and re-posts captures the bill's state BEFORE the reversal and hands it to the
// replacement accrual, which sets it back through the engine (gl_post_entry ap.updates) in the SAME
// transaction as the new entry: no window where the bill is voided, and no direct status write (the
// control-account guard refuses one, rightly).
const KEPT_STATES = ['awaiting_approval', 'approved', 'on_hold', 'disputed', 'conversion_review'];

/** PURE: the ap_invoices fields the replacement accrual sets, from the bill as read before the reversal. */
function keptInvoiceState(inv, extra = {}) {
  if (!inv || !inv.status) throw fail('invoice_state_unknown', 'Internal error: the bill was not read before the correction. Nothing was changed.');
  const set = { ...extra };
  if (KEPT_STATES.includes(inv.status)) Object.assign(set, { status: inv.status, voided_at: null, voided_reason: null });
  return set;
}

/**
 * After the replacement posted: confirm the bill holds what was set. Where the engine did not apply it (an
 * association not on the engine, whose bill a reversal never voids), the fields are written directly;
 * on the engine a direct write of a guarded field is refused, so a difference left is reported, never hidden.
 * @returns {Promise<string|null>} a staff-safe warning, or null when the bill matches.
 */
async function ensureInvoiceState(supabase, invoiceId, want) {
  const keys = Object.keys(want || {});
  if (!keys.length) return null;
  const read = async () => { const { data, error } = await supabase.from('ap_invoices').select(keys.join(', ')).eq('id', invoiceId).maybeSingle(); if (error) throw error; return data || {}; };
  const differs = (row) => keys.filter((k) => (row[k] == null ? null : String(row[k])) !== (want[k] == null ? null : String(want[k])));
  try {
    let off = differs(await read());
    if (!off.length) return null;
    const patch = Object.fromEntries(off.map((k) => [k, want[k]]));
    const { error } = await supabase.from('ap_invoices').update(patch).eq('id', invoiceId);
    if (error) console.error('[correct_entry] bill state could not be set after the correction:', invoiceId, JSON.stringify(patch), error.message);
    off = differs(await read());
    if (!off.length) return null;
    console.error('[correct_entry] CRITICAL: bill state differs after the correction:', invoiceId, off.join(', '));
    return `The entries posted, but the bill's ${off.join(', ')} could not be set back. Tell Ed; the details are in the server log.`;
  } catch (e) {
    console.error('[correct_entry] bill state check failed:', invoiceId, e.message);
    return 'The entries posted, but the bill could not be re-read to confirm its status. Re-check it.';
  }
}

module.exports = { keptInvoiceState, ensureInvoiceState, KEPT_STATES, voidLiveEntry, findReversals, assertCorrectionLogReady, recordCorrection, describeCorrection, CORRECTION_KINDS: KINDS };

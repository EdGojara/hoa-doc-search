// ============================================================================
// lib/banking/rec_records.js  (Ed 2026-11-28)
// ----------------------------------------------------------------------------
// The two records the bank reconciliation completion standard needs from a
// person (both append-only, migration 601). Nothing here posts or changes the GL.
//
//   recordInvestigation   Kat's investigation of a stale reconciling item: the
//                         item's identity (monthly_rec.itemKey), the conclusion,
//                         the note and the evidence. Required before a month with
//                         stale items is reconciled; 'entry_to_correct' moves the
//                         item to "GL entries to correct".
//   recordCorrectionLink  the link of a correcting entry posted OUTSIDE an
//                         accounting run to the entry it corrects
//                         (journal_entry_corrections kind recorded_correction_link).
//                         A run's correction uses the run path (journal entry run
//                         item corrects_journal_entry_id / link_correction, kind
//                         run_correction). A named actor, the reason and the
//                         evidence are required; both entries are named by the
//                         person and must offset on at least one account. Never
//                         inferred from an amount.
// ============================================================================

const day = (d) => String(d || '').slice(0, 10);
const CONCLUSIONS = ['outstanding_confirmed', 'void_reissue_pending', 'escheat_pending', 'entry_to_correct', 'other'];
const CATEGORIES = ['outstanding_check', 'deposit_in_transit', 'bank_only', 'gl_only'];
const bad = (msg) => Object.assign(new Error(msg), { code: 'invalid_input' });

// PURE: the investigation row, or throws with the reason.
function investigationRow({ community_id, bank_account_id, item, period_end, conclusion, note, evidence, investigated_by, investigated_by_user_id = null }) {
  if (!community_id || !bank_account_id) throw bad('community and bank account are required');
  if (!item || !CATEGORIES.includes(item.category)) throw bad(`the item must be one of ${CATEGORIES.join(', ')}`);
  const key = item.item_key || require('./monthly_rec').itemKey(item);
  if (!/^(gl|opening|bank):/.test(key)) throw bad('the item has no identity');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day(period_end))) throw bad('period_end (YYYY-MM-DD) is required');
  if (!CONCLUSIONS.includes(conclusion)) throw bad(`conclusion must be one of ${CONCLUSIONS.join(', ')}`);
  if (String(note || '').trim().length < 10) throw bad('the note (what was found) is required');
  if (String(evidence || '').trim().length < 5) throw bad('the evidence (what it was checked against) is required');
  if (!String(investigated_by || '').trim()) throw bad('who investigated is required');
  return { community_id, bank_account_id, item_key: key, period_end: day(period_end), category: item.category, amount_cents: Number(item.amount_cents), item_date: item.date_ref ? day(item.date_ref) : null,
    gl_ref: item.gl_ref || null, bank_transaction_id: item.category === 'bank_only' ? (item.bank_transaction_id || null) : null, conclusion, note: String(note).trim(), evidence: String(evidence).trim(),
    investigated_by: String(investigated_by).trim(), investigated_by_user_id };
}

async function recordInvestigation(supabase, args) {
  const row = investigationRow(args);
  const { data, error } = await supabase.from('bank_rec_item_investigations').insert(row).select('id, item_key, investigated_at').single();
  if (error) { console.error('[rec_records] investigation insert failed', JSON.stringify({ bank_account_id: row.bank_account_id, item_key: row.item_key, error: error.message })); throw new Error(`investigation: ${error.message}`); }
  return data;
}

// Net (debit - credit) per account for an entry's lines; the accounts where two entries offset.
const netBy = (lines) => { const m = {}; for (const l of lines || []) { const k = String(l.account_id || l.account_number); m[k] = (m[k] || 0) + Number(l.debit_cents || 0) - Number(l.credit_cents || 0); } return m; };
function offsetAccounts(correctedLines, correctingLines) { const a = netBy(correctedLines); const b = netBy(correctingLines); return Object.keys(a).filter((k) => a[k] !== 0 && b[k] === -a[k]); }

// PURE: refuses anything but two named, posted entries of the community that offset.
function validateCorrectionLink({ community_id, correcting, corrected, actor_name, reason, evidence, existing = null }) {
  if (!correcting || !corrected) throw bad('both the correcting entry and the entry it corrects must be named (by id) and be entries of this community');
  for (const x of [correcting, corrected]) if (x.je.community_id !== community_id) throw bad(`${x.je.reference} is not an entry of this community`);
  if (correcting.je.id === corrected.je.id) throw bad('an entry cannot correct itself');
  for (const x of [correcting, corrected]) if (x.je.status !== 'posted') throw bad(`${x.je.reference} is ${x.je.status}; only posted entries are linked`);
  if (correcting.je.reverses_je_id) throw bad(`${correcting.je.reference} is a reversal; the reversal chain already links it`);
  if (!String(actor_name || '').trim()) throw bad('the actor (who records the link) is required');
  if (String(reason || '').trim().length < 10) throw bad('the reason is required');
  if (String(evidence || '').trim().length < 10) throw bad('the evidence (why one entry corrects the other) is required');
  if (existing && existing.corrected_je_id !== corrected.je.id) throw bad(`${correcting.je.reference} is already recorded as the correction of another entry; one correcting entry corrects one entry`);
  const off = offsetAccounts(corrected.lines, correcting.lines);
  if (!off.length) throw bad(`${correcting.je.reference} does not offset ${corrected.je.reference} on any account (opposite and equal); not linked`);
  return off;
}

async function recordCorrectionLink(supabase, { community_id, correcting_je_id, corrected_je_id, actor_name, actor_user_id = null, reason, evidence }) {
  const must = async (q, what) => { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; };
  const load = async (id) => {
    if (!id) return null;
    const je = (await must(supabase.from('journal_entries').select('id, community_id, reference, posting_date, status, reverses_je_id').eq('id', id).limit(1), 'entry'))[0];
    if (!je) return null;
    return { je, lines: await must(supabase.from('journal_entry_lines').select('account_id, debit_cents, credit_cents').eq('journal_entry_id', id), 'entry lines') };
  };
  const correcting = await load(correcting_je_id); const corrected = await load(corrected_je_id);
  const existing = correcting ? (await must(supabase.from('journal_entry_corrections').select('id, corrected_je_id, kind').eq('correcting_je_id', correcting_je_id).limit(1), 'existing link'))[0] || null : null;
  const off = validateCorrectionLink({ community_id, correcting, corrected, actor_name, reason, evidence, existing });
  if (existing) return { id: existing.id, already: true, kind: existing.kind };
  const rows = await must(supabase.from('journal_entry_corrections').insert({ community_id, original_je_id: corrected.je.id, corrected_je_id: corrected.je.id, correcting_je_id: correcting.je.id, kind: 'recorded_correction_link',
    actor_user_id, actor_name: String(actor_name).trim().slice(0, 300), reason: String(reason).trim().slice(0, 2000), evidence: String(evidence).trim().slice(0, 4000) }).select('id'), 'correction link');
  return { id: rows[0].id, correcting_reference: correcting.je.reference, corrected_reference: corrected.je.reference, offsets_on: off.length };
}

module.exports = { investigationRow, recordInvestigation, validateCorrectionLink, recordCorrectionLink, offsetAccounts, CONCLUSIONS };

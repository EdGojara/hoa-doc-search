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
//   recordOpeningItemLink the link of ONE posted correcting book line on the
//                         bank account's cash account to the OPENING reconciling
//                         item it closes (bank_rec_opening_item_links, migration
//                         606): the item's identity (opening:<check>:<amount>:<date>),
//                         the line, a named actor, the reason, the evidence, and
//                         optionally the investigation that concluded the item was
//                         an entry to correct and the opening exception it resolves.
//                         The line and the item must be opposite and equal; the
//                         database checks it again. Never inferred from an amount.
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

// PURE: the link row, or throws with the reason. bank_account = { id, community_id, gl_account_number, opening_position },
// line = { id, journal_entry_id, debit_cents, credit_cents, account_number }, je = { id, community_id, status, reference }.
const OPENING_KEY_RE = /^opening:(\d*):(-?\d+):(\d{4}-\d{2}-\d{2})$/;
function openingItemLinkRow({ community_id, bank_account, je, line, opening_item_key, actor_name, actor_user_id = null, reason, evidence, investigation = null, resolves_opening_exception = null }) {
  if (!community_id || !bank_account || bank_account.community_id !== community_id) throw bad('the bank account must be an account of this community');
  const m = OPENING_KEY_RE.exec(String(opening_item_key || ''));
  if (!m) throw bad("opening_item_key must be the opening item's identity (opening:<check>:<amount>:<date>)");
  const amount = Number(m[2]); const date = m[3];
  if (!amount) throw bad('the opening item has no amount');
  const keys = require('./monthly_rec').openingItemKeys(bank_account.opening_position || {});
  if (!keys.includes(opening_item_key)) throw bad(`the opening position of this bank account has no item ${opening_item_key}`);
  if (!je || je.community_id !== community_id) throw bad('the correcting entry must be an entry of this community');
  if (je.status !== 'posted') throw bad(`${je.reference} is ${je.status}; only a posted entry's line is linked`);
  if (!line || line.journal_entry_id !== je.id) throw bad('the line must be a line of the correcting entry');
  if (String(line.account_number) !== String(bank_account.gl_account_number)) throw bad(`the line is not on the bank account's cash account (${bank_account.gl_account_number})`);
  const cash = Number(line.debit_cents || 0) - Number(line.credit_cents || 0);
  if (!cash || cash !== -amount) throw bad(`the line (${cash}) and the opening item (${amount}) are not opposite and equal; not linked`);
  if (!String(actor_name || '').trim()) throw bad('the actor (who records the link) is required');
  if (String(reason || '').trim().length < 10) throw bad('the reason is required');
  if (String(evidence || '').trim().length < 10) throw bad('the evidence (why the line closes the item) is required');
  if (investigation && investigation.item_key !== opening_item_key) throw bad('the named investigation is not of this opening item');
  if (resolves_opening_exception) {
    const x = ((bank_account.opening_position || {}).opening_exceptions || []).find((y) => y && y.code === resolves_opening_exception);
    if (!x || Math.abs(Number(x.amount_cents)) !== Math.abs(amount)) throw bad(`the opening position has no exception ${resolves_opening_exception} of that amount`);
  }
  return { community_id, bank_account_id: bank_account.id, opening_item_key, opening_amount_cents: amount, opening_item_date: date, journal_entry_id: je.id, journal_entry_line_id: line.id, line_cash_cents: cash,
    resolves_opening_exception: resolves_opening_exception || null, investigation_id: investigation ? investigation.id : null,
    actor_name: String(actor_name).trim().slice(0, 300), actor_user_id, reason: String(reason).trim().slice(0, 2000), evidence: String(evidence).trim().slice(0, 4000) };
}

async function recordOpeningItemLink(supabase, { bank_account_id, journal_entry_line_id, opening_item_key, actor_name, actor_user_id = null, reason, evidence, investigation_id = null, resolves_opening_exception = null }) {
  const must = async (q, what) => { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; };
  if (!bank_account_id || !journal_entry_line_id) throw bad('the bank account and the correcting line are required');
  const ba = (await must(supabase.from('bank_accounts').select('id, community_id, gl_account_number, opening_position').eq('id', bank_account_id).limit(1), 'bank account'))[0];
  if (!ba) throw bad('bank account not found');
  const ln = (await must(supabase.from('journal_entry_lines').select('id, journal_entry_id, debit_cents, credit_cents, chart_of_accounts(account_number, community_id)').eq('id', journal_entry_line_id).limit(1), 'line'))[0];
  if (!ln) throw bad('the correcting line was not found');
  const je = (await must(supabase.from('journal_entries').select('id, community_id, status, reference').eq('id', ln.journal_entry_id).limit(1), 'entry'))[0];
  const coa = ln.chart_of_accounts || {};
  const line = { id: ln.id, journal_entry_id: ln.journal_entry_id, debit_cents: ln.debit_cents, credit_cents: ln.credit_cents, account_number: coa.community_id === ba.community_id ? coa.account_number : null };
  const investigation = investigation_id ? (await must(supabase.from('bank_rec_item_investigations').select('id, item_key, bank_account_id, conclusion').eq('id', investigation_id).eq('bank_account_id', ba.id).limit(1), 'investigation'))[0] || null : null;
  if (investigation_id && !investigation) throw bad('the named investigation was not found for this bank account');
  const existing = (await must(supabase.from('bank_rec_opening_item_links').select('id, opening_item_key, journal_entry_line_id').eq('bank_account_id', ba.id).eq('opening_item_key', String(opening_item_key || '')).limit(1), 'existing link'))[0] || null;
  if (existing) {
    if (existing.journal_entry_line_id === journal_entry_line_id) return { id: existing.id, already: true };
    throw bad(`${opening_item_key} is already closed by another recorded line; one line closes one opening item`);
  }
  const row = openingItemLinkRow({ community_id: ba.community_id, bank_account: ba, je, line, opening_item_key, actor_name, actor_user_id, reason, evidence, investigation, resolves_opening_exception });
  const { data, error } = await supabase.from('bank_rec_opening_item_links').insert(row).select('id').single();
  if (error) { console.error('[rec_records] opening item link insert failed', JSON.stringify({ bank_account_id: ba.id, opening_item_key, error: error.message })); throw new Error(`opening item link: ${error.message}`); }
  return { id: data.id, opening_item_key, correcting_reference: je.reference, amount_cents: row.line_cash_cents };
}

module.exports = { investigationRow, recordInvestigation, validateCorrectionLink, recordCorrectionLink, offsetAccounts, openingItemLinkRow, recordOpeningItemLink, CONCLUSIONS };

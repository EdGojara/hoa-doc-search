// ============================================================================
// lib/accounting/journal_entry_runs.js  (Ed 2026-11-01: Kat prepares ordinary journal entries)
// ----------------------------------------------------------------------------
// Ed: "Kat must be able to prepare ordinary journal entries herself ... saved as a draft,
// not posted ... an authorized human can review, approve, and post that exact entry."
//
// Kat prepares the items (date, accounts by number, debits, credits, description and the
// evidence the entry rests on); this module VALIDATES them against the GL. They wait in
// Kat's queue as an accounting run (process 'journal_entry', migration 558). The owner
// approves each entry by name (authenticated in-app approval, lib/accounting/monthly_runs);
// only then does it post, through the ordinary posting code (lib/accounting/posting), as
// a NEW entry citing its run and evidence. After posting, Kat reads the entry back and
// records each account's balance, so the next step can rely on the ledger as posted.
//
// Refused (blocking exceptions), never silently adjusted:
//   - an account that is missing or inactive, a line with both or neither side, an
//     unbalanced entry, fewer than two lines
//   - a posting date before the GL cutover (the converted period is certified)
//   - an entry without its evidence (the basis for it)
// The item id is the idempotency key (source_reference KATJE:<community>:<id>): a
// corrected entry resubmitted under the same id posts once, never twice.
//
// A homeowner charge or credit (Ed 2026-11-03: Kat completes owner charges instead of asking
// staff to key them): an item may carry homeowner: { property_id, charge_category }. The entry's
// one 1300 line is then the owner's charge (debit) or credit (credit) and, when the owner
// approves, the same amount posts to that lot's owner ledger (lib/accounting/homeowner_charge,
// the one sanctioned helper), dated the entry date and carrying the same source reference.
//
// Voiding a SYSTEM ERROR (Ed 2026-11-03): a posting trustEd generated in error (a certified fee
// for a letter never mailed) is voided, not reversed as a second legitimate transaction. An item
// may carry void_journal_entry_id (no lines). Allowed only for a system-generated posting
// (SYSTEM_GENERATED) still posted, in an OPEN period, whose linked owner charges are open and
// unpaid. On approval the ordinary void runs (posting.voidJournalEntry: the original becomes
// 'voided' naming its reversal, dated the original's own date so the pair nets to zero in that
// month and reports hide it; je_status.dropSameMonthVoidPairs) and each linked charge is marked
// voided (balance 0, excluded from the owner's balance). Nothing is deleted: the voided entry,
// its reversal and the voided charge are the internal audit record. A LEGITIMATE transaction
// that needs adjusting is not voided here; it gets a reversal or credit entry instead.
//
// Linking a CORRECTION to the entry it corrects (2026-11-28, mig 588): an error corrected by an
// ordinary entry (not a void, so no reverses_je_id) left the bank reconciliation showing the
// original's cash line and the correction's opposite cash line as perpetual in/out items. An entry
// item may name corrects_journal_entry_id: on approval, right after it posts, the link row
// (journal_entry_corrections) is written citing the run and item. An item with link_correction:
// { correcting_journal_entry_id, corrected_journal_entry_id } (no lines) links two entries ALREADY in
// the GL: nothing posts, the link is written on the owner's approval of that item. Both must be
// posted entries of this community that offset on at least one account (opposite and equal); the
// reconciliation still pairs them only on its own cash account. Posted entries are never edited.
//
// CONTROL ACCOUNTS (Ed 2026-11-28, migrations 599 / 600): "No direct journal entries are permitted to these
// accounts, whether initiated by a human, an AI employee, an import or an automated process. Standing
// authority does not override this control." An item's line on a homeowner control account (1300, 2400,
// 1310, 2410: gl_control_accounts) is refused at preparation with the way to do it instead, unless it is the
// one owner line of a homeowner item (posted as owner activity: the engine classifies it receivable /
// prepaid and writes the owner-ledger row in the same transaction) or a correction of a pre-engine line that
// has no owner detail (corrects_line_id). An AP control line names its invoice (ap_invoice_id).
// Subsidiary-ledger procedures an item may carry instead of lines:
//   owner_items:      owner events (signed amounts) with their offset lines; the engine maps the accounts
//   classifications:  moves within an owner's balance between positions (receivable <-> prepaid, former
//                     accounts), from owner detail; no change to any owner's balance
//   attach_owner_row: the owner-ledger row of an EXISTING control line that has none (the GL is already right)
// A classification-only item may be dated the conversion date (the day before the GL cutover): it corrects
// the conversion's AR / prepaid presentation and moves no money.
//
// Voiding a LINELESS HEADER (2026-11-29, migration 615): a posted header with NO lines has no GL effect, so
// close check GL-02 blocks its period and the ordinary void has nothing to reverse. An item may carry
// void_lineless_journal_entry_id (no lines) with its evidence: on approval the engine
// (posting.voidLinelessJournalEntry -> gl_void_lineless_entry) marks it voided with no reversal, recording the
// reason, the actor and the evidence. Refused at preparation and again in the database when the entry has any
// line, subsidiary detail, AP / AR or other link, or sits in a closed period. Already voided = nothing to do.
//
// A POLICY FEE CORRECTION (Ed 2026-12-03, lib/accounting/policy_fee_corrections): a homeowner credit item carrying
// policy_correction { original_transaction_id, property_id, account_number, policy_document_id, section, quote } is
// checked against every gate of that module when the run is prepared AND again right before it posts (postApproved
// re-validates from the submitted items); its lines must be exactly the computed correction. Only an item that passes
// carries proposal.policy_correction (the class policy_fee_correction); any other homeowner credit stays a restricted
// homeowner credit. After it posts, the correction log row (journal_entry_corrections kind policy_fee_correction,
// migration 649) links it to the original entry and charge, the policy and the computed amounts.
// ============================================================================
const day = (d) => String(d || '').slice(0, 10);
const money = (c) => { const n = Number(c || 0) / 100; const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; };
const srcRef = (community_id, id) => `KATJE:${community_id}:${id}`;
// Postings trustEd generates itself (never keyed by a person): only these can be voided as a system error.
const SYSTEM_GENERATED = new Set(['certified_letter_fee', 'collection_fee', 'late_fee', 'interest', 'assessment_billing', 'recognition']);

function voidProposal(facts, it, bad) {
  const t = (facts.voidTargets || {})[it.void_journal_entry_id];
  if (!t) { bad('the entry to void is not in this community'); return null; }
  const je = t.je;
  if (je.status === 'voided') return { id: it.id, label: it.label || je.reference, already: true, void_journal: { journal_entry_id: je.id, reference: je.reference }, evidence: it.evidence, entries: [], amount_cents: 0 };
  if (je.status !== 'posted') { bad(`${je.reference} is ${je.status}; only a posted entry is voided`); return null; }
  if (!SYSTEM_GENERATED.has(je.source_module)) { bad(`${je.reference} was not generated by trustEd (${je.source_module}); a legitimate transaction is corrected with a reversal or credit, not voided`); return null; }
  if (t.period_open !== true) { bad(`${je.reference} is dated ${day(je.posting_date)} in a period that is not open; post a reversal or credit in an open period instead`); return null; }
  if (!it.evidence || String(it.evidence.basis || '').trim().length < 10) { bad('the evidence (why this posting is a system error) is required'); return null; }
  const bad1 = t.charges.find((c) => c.status !== 'open' || Number(c.balance_remaining_cents) !== Number(c.original_amount_cents));
  if (bad1) { bad(`linked charge ${String(bad1.id).slice(0, 8)} is ${bad1.status} with ${money(bad1.balance_remaining_cents)} open; a paid charge is credited, not voided`); return null; }
  const amt = t.lines.reduce((s, l) => s + Number(l.debit_cents || 0), 0);
  return { id: it.id, label: it.label || `Void ${je.reference}`, amount_cents: amt, evidence: it.evidence, source_reference: null,
    void_journal: { journal_entry_id: je.id, reference: je.reference, posting_date: day(je.posting_date), source_module: je.source_module, description: je.description,
      charges: t.charges.map((c) => ({ id: c.id, amount_cents: Number(c.original_amount_cents), description: c.description, charge_date: c.charge_date })),
      ledger_rows: (t.ledger_rows || []).map((r) => ({ id: r.id, property_id: r.property_id, amount_cents: Number(r.amount_cents), charge_category: r.charge_category })) },
    entries: [{ posting_date: day(je.posting_date), description: `VOID ${je.reference}: ${je.description || ''}`, lines: t.lines.map((l) => ({ account_number: l.account_number, debit_cents: Number(l.credit_cents || 0), credit_cents: Number(l.debit_cents || 0), memo: 'Void (system error)' })) }],
    verification: { text: `Voids ${je.reference} (${je.source_module}, ${day(je.posting_date)}, ${money(amt)}) and ${t.charges.length} linked owner charge(s); the pair nets to zero in ${day(je.posting_date).slice(0, 7)} and is hidden from reports.` } };
}

// A posted header with no lines (no GL effect): voided without a reversal (migration 615). The blockers come from
// the database (gl_lineless_void_blockers), the same check the void itself runs, so preparation and posting agree.
function linelessProposal(facts, it, bad) {
  if (facts.linelessReady === false) { bad('voiding a header with no lines needs migration 615 (gl_void_lineless_entry), which is not applied'); return null; }
  const t = (facts.linelessTargets || {})[it.void_lineless_journal_entry_id];
  if (!t) { bad('the entry to void is not in this community'); return null; }
  const je = t.je;
  const base = { id: it.id, evidence: it.evidence, entries: [], amount_cents: 0, effects: {}, source_reference: null };
  if (je.status === 'voided') return { ...base, label: it.label || je.reference, already: true, void_lineless: { journal_entry_id: je.id, reference: je.reference } };
  if (je.status !== 'posted') { bad(`${je.reference} is ${je.status}; only a posted entry is voided`); return null; }
  if (Number(t.line_count) > 0) { bad(`${je.reference} has ${t.line_count} line(s), so it moves the GL; it is voided with its reversal, not as a lineless header`); return null; }
  if ((t.blockers || []).length) { bad(t.blockers.join('; ')); return null; }
  if (!it.evidence || String(it.evidence.basis || '').trim().length < 10) { bad('the evidence (why this header has no GL effect and may be voided) is required'); return null; }
  if (String(it.void_reason || '').trim() && String(it.void_reason).trim().length < 10) { bad('a void reason, when given, is 10+ characters'); return null; }
  return { ...base, label: it.label || `Void ${je.reference} (header with no lines)`,
    void_lineless: { journal_entry_id: je.id, reference: je.reference, posting_date: day(je.posting_date), source_module: je.source_module, description: je.description,
      header_debits_cents: Number(je.total_debits_cents || 0), void_reason: String(it.void_reason || '').trim() || null },
    verification: { text: `Voids ${je.reference} (${je.source_module}, ${day(je.posting_date)}): a header with no lines (header total ${money(je.total_debits_cents)}), so the GL does not change and no reversal is written. GL-02 then stops counting it.` } };
}

// The OWNER-LEDGER side of a posting trustEd already made (Ed 2026-11-25): a certified-letter fee
// posted Dr 1300 / Cr 2300 (and its ar_charges row) but never wrote the owner's ledger line, so the
// owner ledger runs $35 short of GL 1300 per letter. An item with ledger_for_journal_entry_id adds
// only that line: no new GL entry (the GL is already right), the amount and lot taken from the
// entry's own 1300 line, refused if the entry is not a posted system-generated posting or if the
// owner ledger already carries it.
function ledgerProposal(facts, it, bad) {
  const t = (facts.ledgerTargets || {})[it.ledger_for_journal_entry_id];
  if (!t) { bad('the entry is not in this community'); return null; }
  const je = t.je;
  if (je.status !== 'posted') { bad(`${je.reference} is ${je.status}; only a posted entry gets its owner-ledger line`); return null; }
  if (!SYSTEM_GENERATED.has(je.source_module)) { bad(`${je.reference} was not generated by trustEd (${je.source_module})`); return null; }
  if (!it.evidence || String(it.evidence.basis || '').trim().length < 10) { bad('the evidence (why the owner ledger is missing this line) is required'); return null; }
  const h = it.homeowner || {};
  const prop = (facts.properties || {})[h.property_id];
  if (!prop) { bad('the homeowner lot is not in this community'); return null; }
  if (!String(h.charge_category || '').trim()) { bad('the charge category is required'); return null; }
  const ar = t.lines.filter((l) => String(l.account_number) === '1300');
  if (ar.length !== 1 || !(Number(ar[0].debit_cents) > 0) || Number(ar[0].credit_cents)) { bad(`${je.reference} does not have exactly one 1300 debit (an owner charge)`); return null; }
  const amt = Number(ar[0].debit_cents);
  const lot = ar[0].property_id || (t.charges[0] && t.charges[0].property_id) || null;
  if (lot && lot !== h.property_id) { bad(`${je.reference} charges a different lot`); return null; }
  const ref = srcRef(facts.community_id, it.id);
  return { id: it.id, label: it.label || `Owner ledger: ${je.reference}`, amount_cents: amt, evidence: it.evidence, effects: {}, entries: [], source_reference: ref,
    already: t.ledger_rows.length > 0 || undefined,
    ledger_only: { journal_entry_id: je.id, reference: je.reference, posting_date: day(je.posting_date), description: je.description },
    homeowner: { property_id: h.property_id, address: prop.street_address, charge_category: String(h.charge_category), kind: 'charge', amount_cents: amt },
    verification: { text: `Owner ledger only: charge ${money(amt)} on ${prop.street_address}, dated ${day(je.posting_date)}, for ${je.reference}. No GL entry: ${je.reference} already carries Dr 1300 ${money(amt)}.` } };
}

// The OWNER-LEDGER row of an EXISTING control line that has none (Ed 2026-11-28, control accounts): the GL is
// already right; the engine writes the row and its detail (gl_attach_owner_row), bounded by the line's
// unsupported remainder. A native charge the row mirrors (ar_charge_id) is linked to it, so ar_charges is never
// a second balance source.
function attachProposal(facts, it, bad) {
  const a = it.attach_owner_row || {};
  const t = (facts.attachTargets || {})[a.journal_entry_line_id];
  if (!t) { bad('the line is not a control-account line of this community'); return null; }
  if (!(facts.properties || {})[a.property_id]) { bad('the homeowner lot is not in this community'); return null; }
  if (!it.evidence || String(it.evidence.basis || '').trim().length < 10) { bad('the evidence (why the owner ledger is missing this row) is required'); return null; }
  const amt = Number(a.amount_cents);
  if (!Number.isInteger(amt) || !amt || Math.sign(amt) !== Math.sign(t.unsupported_cents) || Math.abs(amt) > Math.abs(t.unsupported_cents)) { bad(`${t.reference} carries ${money(t.unsupported_cents)} without owner detail; ${money(amt)} cannot be attached`); return null; }
  return { id: it.id, label: it.label || `Owner ledger: ${t.reference}`, amount_cents: Math.abs(amt), evidence: it.evidence, effects: {}, entries: [], source_reference: null,
    attach_owner_row: { journal_entry_line_id: a.journal_entry_line_id, reference: t.reference, property_id: a.property_id, tenure_id: a.tenure_id || null, amount_cents: amt, charge_category: a.charge_category || null, txn_type: a.txn_type || null, ar_charge_id: a.ar_charge_id || null, transaction_date: a.transaction_date || t.posting_date },
    verification: { text: `Owner ledger only, no GL change: ${money(amt)} on ${(facts.properties[a.property_id] || {}).street_address || 'the lot'} for ${t.reference} (${t.account}); the line then carries its subsidiary detail.` } };
}

// Net (debit - credit) per account number for an entry's lines; the accounts where two entries offset.
function netByAccount(lines) { const m = {}; for (const l of lines || []) { const a = String(l.account_number); m[a] = (m[a] || 0) + Number(l.debit_cents || 0) - Number(l.credit_cents || 0); } return m; }
function offsets(aLines, bLines) {
  const a = netByAccount(aLines); const b = netByAccount(bLines);
  return Object.keys(a).filter((k) => a[k] !== 0 && b[k] === -a[k]).sort().map((k) => ({ account_number: k, corrected_cents: a[k] }));
}

const ACCOUNT_TYPES = { asset: 'debit', liability: 'credit', equity: 'credit', revenue: 'credit', expense: 'debit' };
/** PURE: an account addition item -> the proposal the owner approves (any account type), or null with the reason. */
function additionProposal(facts, it, bad) {
  const a = it.add_account || {};
  const n = String(a.account_number || '').trim(); const name = String(a.account_name || '').trim();
  const type = String(a.account_type || '').trim(); const nb = String(a.normal_balance || ACCOUNT_TYPES[type] || '').trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z.-]{1,19}$/.test(n)) { bad('an account addition needs an account number'); return null; }
  if (name.length < 3) { bad('an account addition needs an account name'); return null; }
  if (!ACCOUNT_TYPES[type]) { bad(`account type ${type || '(none)'} is not one of ${Object.keys(ACCOUNT_TYPES).join(', ')}`); return null; }
  if (!['debit', 'credit'].includes(nb)) { bad('the normal balance is debit or credit'); return null; }
  if (nb !== ACCOUNT_TYPES[type] && !a.contra) { bad(`a ${type} account's normal balance is ${ACCOUNT_TYPES[type]} (mark a contra account contra: true)`); return null; }
  const fund = String(a.fund_code || '').trim();
  if (!fund) { bad('an account addition names its fund (fund_code)'); return null; }
  if (!(facts.funds || {})[fund]) { bad(`fund ${fund} does not exist for this community`); return null; }
  if (!it.evidence || String(it.evidence.basis || '').trim().length < 10) { bad('the evidence (why the account is added) is required'); return null; }
  if (a.bs_role && !require('./bs_categories').CATS[a.bs_role]) { bad(`balance-sheet role ${a.bs_role} is not one of ${Object.keys(require('./bs_categories').CATS).join(', ')}`); return null; }
  const have = (facts.accounts || {})[n];
  if (have && !have.pending_addition) {
    if (have.account_type === type && (!have.account_name || String(have.account_name).trim().toLowerCase() === name.toLowerCase())) return { id: it.id, kind: 'account_addition', account_number: n, account_name: name, account_type: type, already: true, text: `GL ${n} ${name} already exists` };
    bad(`GL ${n} already exists as ${have.account_name || ''} (${have.account_type}); an addition never changes an existing account`); return null;
  }
  return { id: it.id, kind: 'account_addition', account_number: n, account_name: name, account_type: type, account_subtype: a.account_subtype || null, normal_balance: nb, fund_code: fund, bs_role: a.bs_role || null, contra: !!a.contra,
    evidence: it.evidence, text: `Add GL ${n} ${name} (${fund} fund ${type}, normal ${nb} balance)${a.bs_role ? `, presented under ${require('./bs_categories').CATS[a.bs_role].name}` : ''}. ${String(it.evidence.basis).slice(0, 400)} No existing account, balance or mapping changes; the owner approves it (never standing authority).` };
}

/** PURE: the item's lines exactly reverse the neutralization, account by account, and each control-account line
 *  names the neutralization line it corrects (corrects_line_id on the same account). */
function mirrorsNeutralization(targetLines, itemLines, facts) {
  if (!itemLines.length) return false;
  const a = netByAccount(targetLines); const b = netByAccount(itemLines);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] || 0) + (b[k] || 0) !== 0) return false;
  const ctl = facts.control || {};
  for (const l of itemLines) {
    const acct = (facts.accounts || {})[l.account_number];
    if (acct && ctl[acct.id]) { const t = targetLines.find((x) => x.id === l.corrects_line_id); if (!t || String(t.account_number) !== String(l.account_number)) return false; }
  }
  return true;
}

// A correction link between two entries already in the GL (no posting).
function linkProposal(facts, it, bad) {
  const lc = it.link_correction || {};
  if (facts.correctionLogReady === false) { bad('the correction log needs migration 588 (kind run_correction), which is not applied; nothing can be linked yet'); return null; }
  const T = facts.correctionTargets || {};
  const a = T[lc.corrected_journal_entry_id]; const b = T[lc.correcting_journal_entry_id];
  if (!a || !b) { bad('both the correcting entry and the entry it corrects must be entries of this community'); return null; }
  if (a.je.id === b.je.id) { bad('an entry cannot correct itself'); return null; }
  for (const t of [a, b]) if (t.je.status !== 'posted') { bad(`${t.je.reference} is ${t.je.status}; only posted entries are linked`); return null; }
  if (b.je.reverses_je_id) { bad(`${b.je.reference} is a reversal (reverses_je_id); the reversal chain already links it`); return null; }
  if (!it.evidence || String(it.evidence.basis || '').trim().length < 10) { bad('the evidence (why one entry corrects the other) is required'); return null; }
  const off = offsets(a.lines, b.lines);
  if (!off.length) { bad(`${b.je.reference} does not offset ${a.je.reference} on any account (opposite and equal); not linked`); return null; }
  const taken = (facts.linkedCorrecting || {})[b.je.id];
  if (taken && taken !== a.je.id) { bad(`${b.je.reference} is already recorded as the correction of another entry; one correcting entry corrects one entry`); return null; }
  const amt = Math.abs(off[0].corrected_cents);
  return { id: it.id, label: it.label || `Link ${b.je.reference} as the correction of ${a.je.reference}`, amount_cents: amt, evidence: it.evidence, effects: {}, entries: [], source_reference: null,
    already: taken === a.je.id || undefined,
    link_correction: { correcting_journal_entry_id: b.je.id, correcting_reference: b.je.reference, corrected_journal_entry_id: a.je.id, corrected_reference: a.je.reference, offsets: off },
    verification: { text: `Link only, no GL change: ${b.je.reference} (${day(b.je.posting_date)}) corrects ${a.je.reference} (${day(a.je.posting_date)}); they offset on ${off.map((o) => `${o.account_number} ${money(Math.abs(o.corrected_cents))}`).join(', ')}. The bank reconciliation then treats the pair as internal on that cash account.` } };
}

/**
 * PURE. Validate Kat's items against the facts and build the proposals.
 * facts = { community_id, cutover_date, accounts: {number: {id, account_type, is_active}}, posted_refs: Set }
 * items = [{ id, label, posting_date, description, lines: [{account_number, debit_cents, credit_cents, memo}], evidence: {basis, source} }]
 */
function buildProposals(facts, items) {
  const out = []; const exceptions = []; const ids = new Set();
  // Account additions first (any account type, 2026-11-29): the owner approves them with the run (restricted class
  // chart_of_accounts_change, never standing authority), and the run's entries may use the account they add.
  const additions = [];
  for (const it of (items || []).filter((x) => x && x.add_account)) {
    const bad = (text) => exceptions.push({ code: 'invalid_item', item_id: it.id, severity: 'blocking', text: `${it.label || it.id}: ${text}` });
    if (!it.id || ids.has(it.id)) { bad('each entry needs a unique id'); continue; }
    ids.add(it.id);
    const v = additionProposal(facts, it, bad);
    if (v) { additions.push(v); if (!v.already) facts = { ...facts, accounts: { ...facts.accounts, [v.account_number]: { id: null, account_number: v.account_number, account_type: v.account_type, is_active: true, pending_addition: v.id } } }; }
  }
  for (const it of items || []) {
    if (it && it.add_account) continue;
    const bad = (text) => exceptions.push({ code: 'invalid_item', item_id: it.id, severity: 'blocking', text: `${it.label || it.id}: ${text}` });
    if (!it.id || ids.has(it.id)) { bad('each entry needs a unique id'); continue; }
    ids.add(it.id);
    if (it.void_journal_entry_id) { const v = voidProposal(facts, it, bad); if (v) out.push(v); continue; }
    if (it.void_lineless_journal_entry_id) { const v = linelessProposal(facts, it, bad); if (v) out.push(v); continue; }
    if (it.ledger_for_journal_entry_id) { const v = ledgerProposal(facts, it, bad); if (v) out.push(v); continue; }
    if (it.link_correction) { const v = linkProposal(facts, it, bad); if (v) out.push(v); continue; }
    if (it.attach_owner_row) { const v = attachProposal(facts, it, bad); if (v) out.push(v); continue; }
    const pd = day(it.posting_date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pd)) { bad('a posting date is required'); continue; }
    const classOnly = Array.isArray(it.classifications) && it.classifications.length > 0 && !(it.lines || []).length && !(it.owner_items || []).length;
    const convDay = facts.cutover_date ? new Date(Date.parse(`${facts.cutover_date}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10) : null;
    // The one pre-cutover correction: the exact reversal of a conversion neutralization of an entry that never had lines
    // (the zero-total-header defect), dated the neutralization's own date, so the converted balances are restored there.
    const nt = it.corrects_journal_entry_id && (facts.correctionTargets || {})[it.corrects_journal_entry_id];
    const reversesLineless = !!(nt && nt.neutralizes_lineless && pd === day(nt.je.posting_date) && mirrorsNeutralization(nt.lines, it.lines || [], facts));
    if (facts.cutover_date && pd < facts.cutover_date && !(classOnly && pd === convDay) && !reversesLineless) { bad(`${pd} is before the GL cutover (${facts.cutover_date})`); continue; }
    if (!String(it.description || '').trim()) { bad('a description is required'); continue; }
    if (!it.evidence || String(it.evidence.basis || '').trim().length < 10) { bad('the evidence (the basis for the entry) is required'); continue; }
    const lines = Array.isArray(it.lines) ? it.lines : [];
    const oitems = Array.isArray(it.owner_items) ? it.owner_items : [];
    const cls = Array.isArray(it.classifications) ? it.classifications : [];
    if (lines.length + oitems.length + cls.length * 2 < 2) { bad('an entry needs at least two lines'); continue; }
    let dr = 0, cr = 0, lineErr = null;
    const ctl = facts.control || {};
    for (const [i, l] of lines.entries()) {
      const a = facts.accounts[l.account_number];
      const d = Number(l.debit_cents || 0), c = Number(l.credit_cents || 0);
      if (!a) { lineErr = `line ${i + 1}: GL ${l.account_number} does not exist`; break; }
      const pos = ctl[a.id];
      // Accrued / prepaid expense control accounts (migration 609): the line names its accrual item or schedule.
      if (pos === 'accrued_expense' && !l.corrects_line_id) {
        const ac = l.accrual || {};
        if (!(ac.item_id || ac.new)) { lineErr = `line ${i + 1}: GL ${l.account_number} is accrued expenses, supported by the accrual subsidiary ledger; the line must name its accrual item (accrual.item_id) or create one (accrual.new: vendor, expense account, service period, basis).`; break; }
        if (ac.new && (!ac.new.vendor_id || !(ac.new.expense_account_number || ac.new.expense_account_id) || !ac.new.service_period_start || !ac.new.service_period_end || !(ac.new.basis && ac.new.basis.method))) { lineErr = `line ${i + 1}: a new accrual names its vendor, expense account, service period and basis (method and support).`; break; }
      } else if (pos === 'prepaid_expense' && !l.corrects_line_id) {
        if (!(l.prepaid && l.prepaid.schedule_id)) { lineErr = `line ${i + 1}: GL ${l.account_number} is prepaid expenses, supported by its recognition schedules; the line must name its schedule (prepaid.schedule_id).`; break; }
      } else if (pos && pos !== 'payable' && !l.corrects_line_id && !(it.homeowner && pos === 'receivable')) {
        lineErr = `line ${i + 1}: GL ${l.account_number} is a control account supported by the homeowner subsidiary ledger; no direct journal entry is permitted (standing authority does not override this). Post the owner activity instead (homeowner / owner_items), or a classification within the owner's balance.`; break;
      }
      if (pos === 'payable' && !l.ap_invoice_id && !l.corrects_line_id) { lineErr = `line ${i + 1}: GL ${l.account_number} is accounts payable, supported by the AP subsidiary ledger; the line must name its invoice (ap_invoice_id).`; break; }
      if (a.is_active === false) { lineErr = `line ${i + 1}: GL ${l.account_number} is inactive`; break; }
      if (l.fund_code && !(facts.funds || {})[l.fund_code]) { lineErr = `line ${i + 1}: fund ${l.fund_code} does not exist for this community`; break; }
      if (!Number.isInteger(d) || !Number.isInteger(c) || d < 0 || c < 0 || (d > 0) === (c > 0)) { lineErr = `line ${i + 1}: exactly one of debit or credit, a positive number of cents`; break; }
      dr += d; cr += c;
    }
    if (lineErr) { bad(lineErr); continue; }
    for (const [i, o] of oitems.entries()) {
      const a = Number(o.amount_cents);
      if (!(facts.properties || {})[o.property_id]) { lineErr = `owner item ${i + 1}: the lot is not in this community`; break; }
      if (!Number.isInteger(a) || !a) { lineErr = `owner item ${i + 1}: a signed amount in cents (charge positive, receipt or credit negative)`; break; }
      if (!String(o.charge_category || '').trim()) { lineErr = `owner item ${i + 1}: the charge category is required`; break; }
      if (a > 0) dr += a; else cr += -a;
    }
    for (const [i, c] of cls.entries()) {
      const a = Number(c.amount_cents);
      if (!c.tenure_id || !c.debit_position || !c.credit_position || c.debit_position === c.credit_position || !Number.isInteger(a) || a <= 0) { lineErr = `classification ${i + 1}: an owner account, two different positions and a positive amount`; break; }
      dr += a; cr += a;
    }
    if (lineErr) { bad(lineErr); continue; }
    if (dr !== cr) { bad(`debits ${money(dr)} do not equal credits ${money(cr)}`); continue; }
    let owner = null;
    if (it.homeowner) {
      const prop = (facts.properties || {})[it.homeowner.property_id];
      const ar = lines.filter((l) => String(l.account_number) === '1300');
      if (!prop) { bad('the homeowner lot is not in this community'); continue; }
      if (ar.length !== 1) { bad('a homeowner entry needs exactly one 1300 line (the owner charge or credit)'); continue; }
      if (!String(it.homeowner.charge_category || '').trim()) { bad('a homeowner entry needs its charge category'); continue; }
      const d1300 = Number(ar[0].debit_cents || 0), c1300 = Number(ar[0].credit_cents || 0);
      owner = { property_id: it.homeowner.property_id, address: prop.street_address, charge_category: String(it.homeowner.charge_category), kind: d1300 > 0 ? 'charge' : 'credit', amount_cents: d1300 || c1300 };
      // A receipt carries its source identity (Vantaca receipt / payout reference, check number + deposit date, bank line):
      // the engine refuses a receipt without one and a second posting of the same one (migration 599).
      if (owner.charge_category === 'payment' && owner.kind === 'credit') {
        const r = it.homeowner.receipt || {};
        if (facts.controlInstalled && Object.keys(facts.control || {}).length && !(String(r.source_system || '').trim() && String(r.source_reference || '').trim())) { bad('a homeowner receipt needs its source identity (homeowner.receipt: source_system and source_reference)'); continue; }
        if (r.source_system) owner.receipt = { source_system: String(r.source_system), source_reference: String(r.source_reference), payment_date: r.payment_date || null, account_ref: r.account_ref || null };
      }
      // An interest correction names the month it corrects and the owner it belongs to (lib/accounting/interest_corrections).
      if (it.homeowner.corrects_month) {
        if (owner.charge_category !== 'interest' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(it.homeowner.corrects_month)) || !it.homeowner.tenure_id) { bad('an interest correction needs the interest category, the month (YYYY-MM) and the owner'); continue; }
        owner.corrects_month = String(it.homeowner.corrects_month); owner.tenure_id = it.homeowner.tenure_id;
      }
    }
    let policy = null;
    if (it.policy_correction) {
      const g = (facts.policyGates || {})[it.id];
      if (!owner || owner.kind !== 'credit') { bad('a policy fee correction is a credit to the owner\'s receivable (one 1300 credit line)'); continue; }
      if (!g) { bad('the policy fee correction was not checked against its gates'); continue; }
      if (!g.ok) { bad(`policy fee correction refused: ${g.problems.join('; ')}`); continue; }
      const want = require('./policy_fee_corrections').itemFor(g.computed);
      const sig = (ls) => (ls || []).map((l) => `${l.account_number}:${Number(l.debit_cents || 0)}:${Number(l.credit_cents || 0)}`).sort().join('|');
      if (it.id !== want.id || sig(lines) !== sig(want.lines) || owner.property_id !== g.computed.property_id || owner.charge_category !== g.computed.fee_category || pd !== day(g.computed.posting_date)) {
        bad(`the policy fee correction must be exactly the computed correction (${money(g.computed.correction_cents)} = ${money(g.computed.original_cents)} - ${money(g.computed.cap_cents)}, item ${want.id}, dated ${g.computed.posting_date})`); continue;
      }
      policy = { ...g.computed, gate: 'passed' };
    }
    let corrects = null;
    if (it.corrects_journal_entry_id) {
      // Refused BEFORE anything posts: otherwise the entry would post and its link fail.
      if (facts.correctionLogReady === false) { bad('the correction log needs migration 588 (kind run_correction), which is not applied; the correction would post without its link'); continue; }
      const t = (facts.correctionTargets || {})[it.corrects_journal_entry_id];
      if (!t) { bad('the entry this corrects is not in this community'); continue; }
      if (t.je.status !== 'posted') { bad(`${t.je.reference} is ${t.je.status}; only a posted entry is corrected`); continue; }
      const off = offsets(t.lines, lines);
      if (!off.length) { bad(`this entry does not offset ${t.je.reference} on any account (opposite and equal), so it is not its correction`); continue; }
      corrects = { journal_entry_id: t.je.id, reference: t.je.reference, offsets: off };
    }
    const ref = srcRef(facts.community_id, it.id);
    const effects = {};
    for (const l of lines) effects[l.account_number] = (effects[l.account_number] || 0) + Number(l.debit_cents || 0) - Number(l.credit_cents || 0);
    for (const o of oitems) { const k = String(facts.receivable_number || '1300'); effects[k] = (effects[k] || 0) + Number(o.amount_cents); }
    // Activity of an earlier period posted now (migration 509 / 610): a correction of a pre-cutover error posts at
    // the first open date and says which period it belongs to; it must end before the posting date.
    let ppt = null;
    if (it.prior_period_through) {
      ppt = day(it.prior_period_through);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ppt) || ppt >= pd) { bad(`prior_period_through ${it.prior_period_through} must be a date before the posting date ${pd}`); continue; }
    }
    const entry = { posting_date: pd, description: String(it.description).trim(), source_reference: ref, ...(ppt ? { prior_period_through: ppt } : {}),
      lines: lines.map((l) => ({ account_number: String(l.account_number), debit_cents: Number(l.debit_cents || 0), credit_cents: Number(l.credit_cents || 0), memo: l.memo || null, ...(l.fund_code ? { fund_code: String(l.fund_code) } : {}),
        ...(l.ap_invoice_id ? { ap_invoice_id: l.ap_invoice_id } : {}), ...(l.corrects_line_id ? { corrects_line_id: l.corrects_line_id } : {}),
        ...(l.accrual ? { accrual: l.accrual } : {}), ...(l.prepaid ? { prepaid: l.prepaid } : {}) })),
      ...(oitems.length ? { owner_items: oitems.map((o) => ({ property_id: o.property_id, tenure_id: o.tenure_id || null, amount_cents: Number(o.amount_cents), charge_category: String(o.charge_category), txn_type: o.txn_type || null, description: o.description || null, due_date: o.due_date || null, receipt: o.receipt || null })) } : {}),
      ...(cls.length ? { classifications: cls.map((c) => ({ tenure_id: c.tenure_id, property_id: c.property_id || null, debit_position: c.debit_position, credit_position: c.credit_position, amount_cents: Number(c.amount_cents), memo: c.memo || null })) } : {}) };
    out.push({ id: it.id, label: it.label || it.description, amount_cents: dr, evidence: it.evidence, effects, entries: [entry], source_reference: ref,
      already: facts.posted_refs.has(ref) || undefined, homeowner: owner || undefined, corrects: corrects || undefined, policy_correction: policy || undefined,
      verification: { text: `Balanced: ${money(dr)} debits = ${money(cr)} credits, dated ${pd}.${owner ? ` Owner ledger: ${owner.kind} ${money(owner.amount_cents)} on ${owner.address}.` : ''}${corrects ? ` Corrects ${corrects.reference} (offsets on ${corrects.offsets.map((o) => o.account_number).join(', ')}); linked on posting.` : ''}` } });
  }
  const live = out.filter((p) => !p.already);
  return { items: out, additions, exceptions, totals: { proposals: live.length, additions: additions.filter((a) => !a.already).length, already_posted: out.length - live.length, amount_cents: live.reduce((t, p) => t + p.amount_cents, 0) } };
}

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

async function loadFacts(supabase, { community_id, items }) {
  const nums = [...new Set((items || []).flatMap((i) => [...(i.lines || []).map((l) => String(l.account_number)), ...(i.add_account ? [String(i.add_account.account_number || '')] : [])]).filter(Boolean))];
  const coa = nums.length ? await must(supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, is_active').eq('community_id', community_id).in('account_number', nums), 'accounts') : [];
  const refs = (items || []).map((i) => srcRef(community_id, i.id));
  // A line may name its fund (fund_code) when an entry moves money between funds through one configured
  // interfund-transfer account (Ed 2026-11-17, LOPF Savings -> Reserve via 4015): that account's line on the
  // receiving fund's side is posted in that fund. Otherwise a line takes its account's fund, as before.
  const fundRows = (items || []).some((i) => i.add_account || (i.lines || []).some((l) => l.fund_code)) ? await must(supabase.from('account_funds').select('id, fund_code').eq('community_id', community_id), 'funds') : [];
  // Chunked (Ed 2026-11-17): one .in() over a few hundred long references exceeds the request URL limit and
  // the whole prepare failed ("fetch failed") on a 243-entry Waterview receipts run.
  const posted = [];
  for (let i = 0; i < refs.length; i += 50) posted.push(...await must(supabase.from('journal_entries').select('source_reference').eq('community_id', community_id).in('source_reference', refs.slice(i, i + 50)).neq('status', 'voided'), 'posted refs'));
  const vids = [...new Set((items || []).map((i) => i.void_journal_entry_id).filter(Boolean))];
  const voidTargets = {};
  for (const id of vids) {
    const je = (await must(supabase.from('journal_entries').select('id, community_id, reference, posting_date, status, source_module, description').eq('community_id', community_id).eq('id', id).limit(1), 'void target'))[0];
    if (!je) continue;
    const lines = (await must(supabase.from('journal_entry_lines').select('debit_cents, credit_cents, chart_of_accounts(account_number)').eq('journal_entry_id', id), 'void lines')).map((l) => ({ account_number: l.chart_of_accounts && l.chart_of_accounts.account_number, debit_cents: l.debit_cents, credit_cents: l.credit_cents }));
    const charges = await must(supabase.from('ar_charges').select('id, status, original_amount_cents, balance_remaining_cents, description, charge_date').eq('community_id', community_id).eq('posting_journal_entry_id', id), 'void charges');
    const per = await must(supabase.from('accounting_periods').select('status').eq('community_id', community_id).lte('period_start', day(je.posting_date)).gte('period_end', day(je.posting_date)).limit(1), 'void period');
    // owner-ledger lines written for this posting (certified fees since 2026-11-25): offset on void
    const ledger_rows = await must(supabase.from('homeowner_transactions').select('id, property_id, amount_cents, txn_type, charge_category').eq('community_id', community_id).contains('raw_row_jsonb', { journal_entry_id: id }).eq('txn_type', 'charge'), 'void ledger rows');
    voidTargets[id] = { je, lines, charges, ledger_rows, period_open: !per.length || ['open', 'reopened'].includes(per[0].status) };
  }
  // Lineless headers to void (migration 615): the entry, its line count and the database's blockers.
  const nlids = [...new Set((items || []).map((i) => i.void_lineless_journal_entry_id).filter(Boolean))];
  const linelessTargets = {}; let linelessReady;
  for (const id of nlids) {
    const je = (await must(supabase.from('journal_entries').select('id, community_id, reference, posting_date, status, source_module, description, total_debits_cents').eq('community_id', community_id).eq('id', id).limit(1), 'lineless target'))[0];
    if (!je) continue;
    const { count, error: lce } = await supabase.from('journal_entry_lines').select('id', { count: 'exact', head: true }).eq('journal_entry_id', id);
    if (lce) throw new Error(`lineless target lines: ${lce.message}`);
    let blockers = [];
    if (je.status !== 'voided') {
      const { data: b, error: be } = await supabase.rpc('gl_lineless_void_blockers', { p_je: id });
      if (be) {
        if (/gl_lineless_void_blockers/.test(be.message || '') && /(does not exist|could not find|schema cache)/i.test(be.message || '')) { linelessReady = false; console.warn('[journal_entry_runs] lineless void not installed (migration 615):', be.message); }
        else throw new Error(`lineless void blockers: ${be.message}`);
      } else blockers = Array.isArray(b) ? b : [];
    }
    linelessTargets[id] = { je, line_count: count || 0, blockers };
  }
  const lids = [...new Set((items || []).map((i) => i.ledger_for_journal_entry_id).filter(Boolean))];
  const ledgerTargets = {};
  for (const id of lids) {
    const je = (await must(supabase.from('journal_entries').select('id, community_id, reference, posting_date, status, source_module, description').eq('community_id', community_id).eq('id', id).limit(1), 'ledger target'))[0];
    if (!je) continue;
    const lines = (await must(supabase.from('journal_entry_lines').select('debit_cents, credit_cents, property_id, chart_of_accounts(account_number)').eq('journal_entry_id', id), 'ledger target lines'))
      .map((l) => ({ account_number: l.chart_of_accounts && l.chart_of_accounts.account_number, debit_cents: l.debit_cents, credit_cents: l.credit_cents, property_id: l.property_id }));
    const charges = await must(supabase.from('ar_charges').select('id, property_id, original_amount_cents').eq('community_id', community_id).eq('posting_journal_entry_id', id), 'ledger target charges');
    const ledger_rows = await must(supabase.from('homeowner_transactions').select('id').eq('community_id', community_id).contains('raw_row_jsonb', { journal_entry_id: id }).limit(1), 'ledger target rows');
    ledgerTargets[id] = { je, lines, charges, ledger_rows };
  }
  // Correction targets (corrects_journal_entry_id / link_correction) and the links already written.
  const cids = [...new Set((items || []).flatMap((i) => [i.corrects_journal_entry_id, i.link_correction && i.link_correction.corrected_journal_entry_id, i.link_correction && i.link_correction.correcting_journal_entry_id]).filter(Boolean))];
  const correctionTargets = {}; const linkedCorrecting = {};
  for (const id of cids) {
    const je = (await must(supabase.from('journal_entries').select('id, community_id, reference, posting_date, status, reverses_je_id, description').eq('community_id', community_id).eq('id', id).limit(1), 'correction target'))[0];
    if (!je) continue;
    const lines = (await must(supabase.from('journal_entry_lines').select('id, debit_cents, credit_cents, chart_of_accounts(account_number)').eq('journal_entry_id', id), 'correction target lines'))
      .map((l) => ({ id: l.id, account_number: l.chart_of_accounts && l.chart_of_accounts.account_number, debit_cents: l.debit_cents, credit_cents: l.credit_cents }));
    // A conversion neutralization (CONV-*-NEUT-*) of an entry that has no lines reversed lines the GL never had.
    let neutralizes_lineless = false;
    if (/^CONV-.*-NEUT-/.test(je.reference || '') && je.reverses_je_id) {
      const { count, error: oe } = await supabase.from('journal_entry_lines').select('id', { count: 'exact', head: true }).eq('journal_entry_id', je.reverses_je_id);
      if (oe) throw new Error(`neutralized entry lines: ${oe.message}`);
      neutralizes_lineless = count === 0;
    }
    correctionTargets[id] = { je, lines, neutralizes_lineless };
  }
  // Migration 588 adds the run columns; before it, a run_correction row cannot be written.
  let correctionLogReady;
  if (cids.length) { const { error: ce } = await supabase.from('journal_entry_corrections').select('accounting_run_id').limit(1); correctionLogReady = !ce; if (ce) console.warn('[journal_entry_runs] correction log not ready (migration 588):', ce.message); }
  if (cids.length && correctionLogReady) for (const r of await must(supabase.from('journal_entry_corrections').select('correcting_je_id, corrected_je_id').eq('community_id', community_id).in('correcting_je_id', cids).limit(500), 'correction links')) linkedCorrecting[r.correcting_je_id] = r.corrected_je_id;
  // Control accounts (migration 599): account id -> position; before 599, none (the legacy rules apply).
  // Before 599 the same accounts are derived from the roles and chart (as 599 seeds them), so a direct line to a
  // homeowner control account is refused at preparation either way; controlInstalled says whether the engine posts.
  const control = {}; let receivable_number = '1300'; let controlInstalled = false;
  { const { data: ca, error: cae } = await supabase.from('gl_control_accounts').select('account_id, position, chart_of_accounts(account_number)').eq('community_id', community_id);
    if (!cae) { controlInstalled = true; for (const r of ca || []) { control[r.account_id] = r.position; if (r.position === 'receivable' && r.chart_of_accounts) receivable_number = r.chart_of_accounts.account_number; } }
    else {
      try { const reg = await require('./subledger_control').loadRegistry(supabase, community_id); for (const [id, pos] of Object.entries(reg.byAccount)) if (pos !== 'payable') control[id] = pos; if (reg.numbers.receivable) receivable_number = reg.numbers.receivable; }
      catch (e) { console.warn('[journal_entry_runs] control accounts could not be derived:', e.message); }
    } }
  // Lines an attach_owner_row item names: their unsupported remainder (line less its detail and corrections).
  const attachTargets = {};
  for (const lid of [...new Set((items || []).map((i) => i.attach_owner_row && i.attach_owner_row.journal_entry_line_id).filter(Boolean))]) {
    const l = (await must(supabase.from('journal_entry_lines').select('id, account_id, debit_cents, credit_cents, property_id, journal_entries!inner(community_id, reference, posting_date, status), chart_of_accounts(account_number)').eq('id', lid).eq('journal_entries.community_id', community_id).limit(1), 'attach line'))[0];
    if (!l || !control[l.account_id] || control[l.account_id] === 'payable') continue;
    const det = await must(supabase.from('gl_subledger_details').select('amount_cents').eq('journal_entry_line_id', lid), 'attach detail');
    const cor = await must(supabase.from('gl_subledger_details').select('amount_cents').eq('corrects_line_id', lid).eq('kind', 'unsupported_correction'), 'attach corrections');
    attachTargets[lid] = { reference: l.journal_entries.reference, posting_date: day(l.journal_entries.posting_date), account: l.chart_of_accounts && l.chart_of_accounts.account_number,
      unsupported_cents: Number(l.debit_cents) - Number(l.credit_cents) - det.reduce((t, d) => t + Number(d.amount_cents), 0) + cor.reduce((t, d) => t + Number(d.amount_cents), 0) };
  }
  const pids = [...new Set((items || []).flatMap((i) => [i.homeowner && i.homeowner.property_id, i.attach_owner_row && i.attach_owner_row.property_id, ...((i.owner_items || []).map((o) => o.property_id))]).filter(Boolean))];
  const props = [];
  for (let i = 0; i < pids.length; i += 100) props.push(...await must(supabase.from('properties').select('id, street_address').eq('community_id', community_id).in('id', pids.slice(i, i + 100)), 'properties'));
  // Policy fee corrections (lib/accounting/policy_fee_corrections): every gate, on the books as they stand now.
  const policyGates = {};
  for (const it of (items || []).filter((i) => i && i.policy_correction && i.id)) {
    const PFC = require('./policy_fee_corrections');
    const c = it.policy_correction;
    const ev = await PFC.evaluate(supabase, { community_id, original_transaction_id: c.original_transaction_id, property_id: c.property_id, account_number: c.account_number, policy_document_id: c.policy_document_id || null,
      section: c.section, quote: c.quote, correction_cents: c.correction_cents != null ? Number(c.correction_cents) : null }, { posting_date: day(it.posting_date), selfReference: srcRef(community_id, it.id) });
    policyGates[it.id] = { ok: ev.ok, problems: ev.problems, computed: ev.computed };
  }
  const { getGlCutoverDate } = require('./cutover');
  return { policyGates, community_id, cutover_date: await getGlCutoverDate(supabase, community_id), accounts: Object.fromEntries(coa.map((a) => [a.account_number, a])), posted_refs: new Set(posted.map((p) => p.source_reference)), funds: Object.fromEntries(fundRows.map((f) => [f.fund_code, f.id])),
    properties: Object.fromEntries(props.map((p) => [p.id, p])), voidTargets, linelessTargets, linelessReady, ledgerTargets, correctionTargets, linkedCorrecting, correctionLogReady, control, controlInstalled, receivable_number, attachTargets };
}

async function preview(supabase, { community_id, items }) {
  if (!Array.isArray(items) || !items.length) throw Object.assign(new Error('a journal entry run needs items'), { code: 'invalid_input' });
  return { ...buildProposals(await loadFacts(supabase, { community_id, items }), items), submitted: items };
}

// Each account's posted balance (debits - credits, all dates), read after posting.
async function balances(supabase, community_id, numbers) {
  const coa = await must(supabase.from('chart_of_accounts').select('id, account_number').eq('community_id', community_id).in('account_number', numbers), 'accounts');
  const out = {};
  for (const a of coa) {
    const rows = await require('../db/fetch_all').fetchAllQuery(() => supabase.from('journal_entry_lines').select('id, debit_cents, credit_cents, journal_entries!inner(status)')
      .eq('account_id', a.id).eq('journal_entries.status', 'posted'), { orderBy: 'id' });
    out[a.account_number] = rows.reduce((t, r) => t + Number(r.debit_cents || 0) - Number(r.credit_cents || 0), 0);
  }
  return out;
}

// The run's writer of journal_entry_corrections (kind run_correction, migs 503 + 588): called only
// from postApproved, on the owner's approval of the item. One row per correcting entry (503's unique
// index): a retry finds its own row; a row linking that entry to a DIFFERENT entry is refused.
async function writeCorrectionLink(supabase, { community_id, correcting_je_id, corrected_je_id, run, item, approver }) {
  const seen = await must(supabase.from('journal_entry_corrections').select('id, corrected_je_id').eq('correcting_je_id', correcting_je_id).limit(1), 'correction link idempotency');
  if (seen.length) {
    if (seen[0].corrected_je_id === corrected_je_id) return { id: seen[0].id, already: true };
    throw Object.assign(new Error(`the correcting entry is already recorded as correcting another entry (${seen[0].corrected_je_id}); not linked twice`), { code: 'blocked' });
  }
  const ev = item.evidence || {};
  const rows = await must(supabase.from('journal_entry_corrections').insert({ community_id, original_je_id: corrected_je_id, corrected_je_id, correcting_je_id, kind: 'run_correction',
    accounting_run_id: run.id, run_item_id: String(item.id), actor_name: `Kat Reed (AI accounting manager); approved by ${approver || 'the owner'}`.slice(0, 300),
    reason: `${ev.basis || ''}${ev.source ? ` Source: ${ev.source}.` : ''}`.trim().slice(0, 2000) }).select('id'), 'correction link');
  return { id: rows[0].id };
}

// The correction log row of a posted policy fee correction (kind policy_fee_correction, migration 649): once per
// correcting entry; the database re-checks the amounts, the document's association and the original entry.
async function writePolicyLink(supabase, { community_id, correcting_je_id, run, item, approver }) {
  const pc = item.policy_correction;
  const seen = await must(supabase.from('journal_entry_corrections').select('id, corrected_je_id').eq('correcting_je_id', correcting_je_id).limit(1), 'policy correction idempotency');
  if (seen.length) {
    if (seen[0].corrected_je_id === pc.original_je_id) return { id: seen[0].id, already: true };
    throw Object.assign(new Error(`the correcting entry is already recorded as correcting another entry (${seen[0].corrected_je_id}); not linked twice`), { code: 'blocked' });
  }
  const ev = item.evidence || {};
  const rows = await must(supabase.from('journal_entry_corrections').insert({ community_id, original_je_id: pc.original_je_id, corrected_je_id: pc.original_je_id, correcting_je_id, kind: 'policy_fee_correction',
    accounting_run_id: run.id, run_item_id: String(item.id), property_id: pc.property_id, original_txn_id: pc.original_txn_id, policy_document_id: pc.policy_document_id, policy_section: pc.policy_section,
    original_amount_cents: pc.original_cents, policy_cap_cents: pc.cap_cents, correction_cents: pc.correction_cents, instrument: pc.instrument,
    actor_name: `Kat Reed (AI accounting manager); ${approver || 'approved'}`.slice(0, 300),
    reason: `${ev.basis || ''}${ev.source ? ` Source: ${ev.source}.` : ''}`.trim().slice(0, 2000) }).select('id'), 'policy correction link');
  return { id: rows[0].id };
}

async function postApproved(supabase, run, { include, approver, approval }) {
  const P = require('./posting');
  const pv = run.preview || {};
  const all = [...(pv.items || []), ...(pv.additions || [])];
  const unknown = include.filter((id) => !all.some((p) => p.id === id));
  if (unknown.length) throw Object.assign(new Error(`not entries of this run: ${unknown.join(', ')}`), { code: 'invalid_input' });
  const inc = new Set(include);
  // Re-validate against the GL as it stands now, and post exactly what was prepared.
  const fresh = buildProposals(await loadFacts(supabase, { community_id: run.community_id, items: pv.submitted || [] }), pv.submitted || []);
  const blocking = fresh.exceptions.filter((e) => !e.item_id || inc.has(e.item_id));
  if (blocking.length) throw Object.assign(new Error(`cannot post: ${blocking.map((b) => b.text).join(' ')}`), { code: 'blocked' });
  const out = [];
  // Account additions (restricted class chart_of_accounts_change): only the owner's recorded approval adds an
  // account (in-app, owner chat or email authorization), never standing authority; then the entries that use it.
  const adds = (fresh.additions || []).filter((a) => inc.has(a.id));
  const usesPending = fresh.items.filter((x) => inc.has(x.id)).flatMap((x) => (x.entries || []).flatMap((e) => e.lines || [])).map((l) => String(l.account_number))
    .filter((n) => (fresh.additions || []).some((a) => !a.already && a.account_number === n && !inc.has(a.id)));
  if (usesPending.length) throw Object.assign(new Error(`GL ${[...new Set(usesPending)].join(', ')} is added by this run; approve its addition with the entries that use it`), { code: 'blocked' });
  if (adds.some((a) => !a.already) && !(approval && ['in_app', 'owner_authorization', 'owner_grant'].includes(approval.channel))) {
    throw Object.assign(new Error('adding an account is the owner\'s decision (chart_of_accounts_change): it needs the owner\'s recorded approval, never standing authority'), { code: 'approval_required' });
  }
  if (adds.length) {
    const FUNDS = Object.fromEntries((await must(supabase.from('account_funds').select('id, fund_code').eq('community_id', run.community_id), 'funds')).map((f) => [f.fund_code, f.id]));
    for (const a of adds) {
      const have = await must(supabase.from('chart_of_accounts').select('id').eq('community_id', run.community_id).eq('account_number', a.account_number), 'account check');
      if (have.length || a.already) { out.push({ id: a.id, account_number: a.account_number, already: true }); continue; }
      const row = await must(supabase.from('chart_of_accounts').insert({ community_id: run.community_id, fund_id: FUNDS[a.fund_code], account_number: a.account_number, account_name: a.account_name, account_type: a.account_type,
        account_subtype: a.account_subtype || null, normal_balance: a.normal_balance, is_active: true, is_summary: false, description: `Added by run ${run.id}; ${require('../authorization/standing_rules').approvalNote(approver, approval, { lower: true })}`.slice(0, 500) }).select('id').single(), 'add account');
      let mapped = null;
      if (a.bs_role) {
        const BS = require('./bs_categories');
        const cat = await BS.ensureCategory(supabase, run.community_id, a.bs_role, approver);
        const { error: me } = await supabase.rpc('set_account_report_category', { p_community_id: run.community_id, p_account_ids: [row.id], p_category_id: cat.id, p_actor: approver, p_statement: 'balance_sheet' });
        if (me) throw Object.assign(new Error(`GL ${a.account_number} was added but its balance-sheet mapping failed: ${me.message}`), { partial: [...out, { id: a.id, account_id: row.id }] });
        mapped = cat.name;
      }
      out.push({ id: a.id, account_id: row.id, account_number: a.account_number, added: true, balance_sheet_category: mapped });
    }
  }
  const coa = await must(supabase.from('chart_of_accounts').select('id, account_number').eq('community_id', run.community_id).limit(2000), 'accounts');
  const A = Object.fromEntries(coa.map((a) => [a.account_number, a.id]));
  const FUND = Object.fromEntries((await must(supabase.from('account_funds').select('id, fund_code').eq('community_id', run.community_id), 'funds')).map((f) => [f.fund_code, f.id]));
  const FCT = await loadFacts(supabase, { community_id: run.community_id, items: [] });   // migration 599 registry
  const CTL = FCT.control;
  const engineOn = FCT.controlInstalled === true && Object.keys(CTL).length > 0;
  for (const it of fresh.items.filter((x) => inc.has(x.id))) {
    if (it.void_journal) {
      if (it.already) { out.push({ id: it.id, reference: it.void_journal.reference, already_voided: true }); continue; }
      const vr = await P.voidJournalEntry({ journal_entry_id: it.void_journal.journal_entry_id, reversal_date: it.void_journal.posting_date, posted_by_user_id: (approval && approval.user_id) || null,
        void_reason: (`System error: ${(it.evidence && it.evidence.basis) || ''}`).slice(0, 500) + ` Prepared by Kat (run ${run.id}); ${require('../authorization/standing_rules').approvalNote(approver, approval, { lower: true })}.` });
      if (vr && Array.isArray(vr.ledger_offsets)) {
        // The engine voided the entry, its native charges and its owner-ledger rows in one transaction.
        out.push({ id: it.id, reference: it.void_journal.reference, voided: true, reversal_reference: vr.reversal_entry ? vr.reversal_entry.reference : null, voided_charges: it.void_journal.charges.map((c) => c.id), ledger_offsets: vr.ledger_offsets });
        continue;
      }
      const voidedCharges = [];
      for (const c of it.void_journal.charges) {
        const v = await must(supabase.from('ar_charges').update({ status: 'voided', balance_remaining_cents: 0 }).eq('id', c.id).eq('status', 'open').eq('balance_remaining_cents', c.amount_cents).select('id'), 'void charge');
        if (!v.length) throw Object.assign(new Error(`charge ${c.id} changed before it could be voided; ${it.void_journal.reference} is voided, review the charge`), { code: 'blocked' });
        voidedCharges.push(c.id);
      }
      // An owner-ledger line written for the voided posting gets its offsetting credit (once).
      const offsets = [];
      for (const lr of (it.void_journal.ledger_rows || [])) {
        const done = await must(supabase.from('homeowner_transactions').select('id').eq('community_id', run.community_id).contains('raw_row_jsonb', { voids_ledger_row_id: lr.id }).limit(1), 'void ledger idempotency');
        if (done.length) continue;
        const H = require('./homeowner_charge');
        const row = await H.postHomeownerCredit(supabase, { communityId: run.community_id, propertyId: lr.property_id, transactionDate: it.void_journal.posting_date, description: `Void ${it.void_journal.reference}: ${it.void_journal.description || ''}`.slice(0, 200),
          chargeCategory: lr.charge_category || 'adjustment', amountCents: lr.amount_cents, notes: `Voided as a system error; prepared by Kat (run ${run.id}); ${require('../authorization/standing_rules').approvalNote(approver, approval, { lower: true })}`,
          raw: { source: 'kat_journal_entry', source_reference: `${srcRef(run.community_id, it.id)}:void`, run_id: run.id, voids_journal_entry_id: it.void_journal.journal_entry_id, voids_ledger_row_id: lr.id } });
        offsets.push((row && row.chargeId) || lr.id);
      }
      out.push({ id: it.id, reference: it.void_journal.reference, voided: true, reversal_reference: vr && vr.reversal_entry ? vr.reversal_entry.reference : null, voided_charges: voidedCharges, ledger_offsets: offsets });
      continue;
    }
    if (it.void_lineless) {
      // A header with no lines: the engine voids it with no reversal (refused again in the database if it changed).
      const vl = it.void_lineless;
      if (it.already) { out.push({ id: it.id, reference: vl.reference, already_voided: true }); continue; }
      const note = require('../authorization/standing_rules').approvalNote(approver, approval, { lower: true });
      const ev = it.evidence || {};
      const r = await P.voidLinelessJournalEntry({ journal_entry_id: vl.journal_entry_id, community_id: run.community_id, posted_by_user_id: (approval && approval.user_id) || null,
        void_reason: `${vl.void_reason || `Header with no lines (no GL effect): ${ev.basis || ''}`}`.slice(0, 1500) + ` Prepared by Kat (run ${run.id}); ${note}.`,
        evidence: { ...ev, run_id: run.id, item_id: it.id }, actor: `Kat Reed (AI accounting manager), run ${run.id}; ${note}`.slice(0, 300) });
      out.push({ id: it.id, reference: vl.reference, voided: true, lineless: true, reversal_reference: null, already_voided: r.already || undefined, audit_id: r.audit_id });
      continue;
    }
    if (it.attach_owner_row) {
      // The engine writes the owner row and its detail against the existing line (bounded; once).
      const a = it.attach_owner_row;
      const { data, error } = await supabase.rpc('gl_attach_owner_row', { p: { journal_entry_line_id: a.journal_entry_line_id, property_id: a.property_id, tenure_id: a.tenure_id, amount_cents: a.amount_cents,
        charge_category: a.charge_category, txn_type: a.txn_type, ar_charge_id: a.ar_charge_id, transaction_date: a.transaction_date, created_by: `kat:run:${run.id}`,
        evidence: { basis: (it.evidence && it.evidence.basis) || '', source: (it.evidence && it.evidence.source) || null, run_id: run.id, item_id: it.id, approval: require('../authorization/standing_rules').approvalNote(approver, approval, { lower: true }) },
        raw: { source: 'kat_journal_entry', run_id: run.id, item_id: it.id } } });
      if (error) throw Object.assign(new Error(`${a.reference}: ${error.message}`), { code: 'blocked' });
      out.push({ id: it.id, reference: a.reference, attached_owner_row: data });
      continue;
    }
    if (it.link_correction) {
      const lc = it.link_correction;
      const w = await writeCorrectionLink(supabase, { community_id: run.community_id, correcting_je_id: lc.correcting_journal_entry_id, corrected_je_id: lc.corrected_journal_entry_id, run, item: it, approver });
      out.push({ id: it.id, reference: lc.correcting_reference, linked_correction: { corrects: lc.corrected_reference, link_id: w.id, already: w.already || undefined } });
      continue;
    }
    if (it.ledger_only) {
      // Owner-ledger line only, for a posting already in the GL; once per entry (a retry does not double it).
      const lj = it.ledger_only;
      const seen = await must(supabase.from('homeowner_transactions').select('id').eq('community_id', run.community_id).contains('raw_row_jsonb', { journal_entry_id: lj.journal_entry_id }).limit(1), 'owner idempotency');
      if (seen.length) { out.push({ id: it.id, reference: lj.reference, already: true, owner_ledger: { id: seen[0].id, already: true } }); continue; }
      if (engineOn) {
        // Engine installed: the owner row is attached to the entry's 1300 line with its detail.
        const l = (await must(supabase.from('journal_entry_lines').select('id, debit_cents, chart_of_accounts!inner(account_number)').eq('journal_entry_id', lj.journal_entry_id).gt('debit_cents', 0).limit(5), 'ledger-only line'))
          .find((x) => x.chart_of_accounts && String(x.chart_of_accounts.account_number) === '1300');
        if (!l) throw Object.assign(new Error(`${lj.reference} has no 1300 debit line`), { code: 'blocked' });
        const { data, error } = await supabase.rpc('gl_attach_owner_row', { p: { journal_entry_line_id: l.id, property_id: it.homeowner.property_id, amount_cents: it.homeowner.amount_cents, charge_category: it.homeowner.charge_category,
          transaction_date: lj.posting_date, created_by: `kat:run:${run.id}`, evidence: { basis: (it.evidence && it.evidence.basis) || '', run_id: run.id, item_id: it.id }, raw: { source: 'kat_journal_entry', source_reference: it.source_reference, run_id: run.id } } });
        if (error) throw Object.assign(new Error(`${lj.reference}: ${error.message}`), { code: 'blocked' });
        out.push({ id: it.id, reference: lj.reference, ledger_only: true, owner_ledger: { id: data.homeowner_transaction_id, kind: 'charge', amount_cents: it.homeowner.amount_cents } });
        continue;
      }
      const H = require('./homeowner_charge');
      const row = await H.postHomeownerCharge(supabase, { communityId: run.community_id, propertyId: it.homeowner.property_id, transactionDate: lj.posting_date, description: String(lj.description || it.label).slice(0, 200),
        chargeCategory: it.homeowner.charge_category, amountCents: it.homeowner.amount_cents, notes: `${lj.reference} (already in the GL); prepared by Kat (run ${run.id}); ${require('../authorization/standing_rules').approvalNote(approver, approval, { lower: true })}`,
        raw: { source: 'kat_journal_entry', source_reference: it.source_reference, run_id: run.id, journal_entry_id: lj.journal_entry_id, journal_entry_reference: lj.reference, ledger_only: true } });
      out.push({ id: it.id, reference: lj.reference, ledger_only: true, owner_ledger: { id: (row && row.chargeId) || null, kind: 'charge', amount_cents: it.homeowner.amount_cents } });
      continue;
    }
    const e = it.entries[0];
    const prior = await must(supabase.from('journal_entries').select('id, reference').eq('community_id', run.community_id).eq('source_reference', e.source_reference).neq('status', 'voided').limit(1), 'idempotency');
    if (prior.length) {
      // A retry after a partial failure: the entry posted but its correction link may not have.
      const lk = it.corrects ? await writeCorrectionLink(supabase, { community_id: run.community_id, correcting_je_id: prior[0].id, corrected_je_id: it.corrects.journal_entry_id, run, item: it, approver }) : null;
      const pl = it.policy_correction ? await writePolicyLink(supabase, { community_id: run.community_id, correcting_je_id: prior[0].id, run, item: it, approver }) : null;
      out.push({ id: it.id, reference: prior[0].reference, already: true, ...(lk ? { corrects: { reference: it.corrects.reference, link_id: lk.id } } : {}), ...(pl ? { policy_correction: { link_id: pl.id, corrects: it.policy_correction.original_reference } } : {}) }); continue;
    }
    const ev = it.evidence || {};
    const notes = `Prepared by Kat (run ${run.id}). ${ev.basis}${ev.source ? ` Source: ${ev.source}.` : ''} ${require('../authorization/standing_rules').approvalNote(approver, approval)}.`;
    // Control accounts: the homeowner item's 1300 line is owner activity (the engine classifies it and writes the
    // owner row with it); owner_items and classifications go to the engine as they are.
    const ownerOf = (l) => (engineOn && it.homeowner && CTL[A[l.account_number]] === 'receivable' ? { property_id: it.homeowner.property_id, tenure_id: it.homeowner.tenure_id || null, charge_category: it.homeowner.charge_category,
      txn_type: it.homeowner.kind === 'charge' ? 'charge' : (it.homeowner.charge_category === 'payment' ? 'payment' : 'adjustment'), description: e.description.slice(0, 200), receipt: it.homeowner.receipt || null,
      raw: { source: 'kat_journal_entry', source_reference: e.source_reference, run_id: run.id, ...(it.homeowner.corrects_month ? { corrects_month: it.homeowner.corrects_month } : {}) } } : null);
    const r = await P.postJournalEntry({ community_id: run.community_id, posting_date: e.posting_date, ...(e.prior_period_through ? { prior_period_through: e.prior_period_through } : {}), source_module: 'manual', source_reference: e.source_reference, description: e.description, notes, created_by: `kat:run:${run.id}`,
      posted_by_user_id: (approval && approval.user_id) || null,
      lines: e.lines.map((l) => ({ account_id: A[l.account_number], debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo, ...(l.fund_code ? { fund_id: FUND[l.fund_code] } : {}),
        ...(l.ap_invoice_id ? { ap_invoice_id: l.ap_invoice_id } : {}), ...(l.corrects_line_id ? { corrects_line_id: l.corrects_line_id, evidence: it.evidence || null } : {}), ...(ownerOf(l) ? { owner: ownerOf(l) } : {}),
        // accrued / prepaid expense detail (migration 609); a new accrual's expense account is named by number in the run
        ...(l.accrual ? { accrual: l.accrual.new ? { ...l.accrual, kind: l.accrual.kind || 'accrual', new: { ...l.accrual.new, expense_account_id: l.accrual.new.expense_account_id || A[l.accrual.new.expense_account_number], basis: { ...l.accrual.new.basis, run_id: run.id, item_id: it.id } } } : l.accrual } : {}),
        ...(l.prepaid ? { prepaid: l.prepaid } : {}),
        // before 599: the homeowner item's one receivable line is its owner activity (owner row written after, as today)
        ...(!engineOn && it.homeowner && CTL[A[l.account_number]] === 'receivable' ? { owner_legacy: true } : {}) })),
      owner_items: (e.owner_items || []).map((o) => ({ ...o, raw: { source: 'kat_journal_entry', source_reference: e.source_reference, run_id: run.id } })),
      classifications: (e.classifications || []).map((c) => ({ ...c, evidence: { basis: (it.evidence && it.evidence.basis) || '', run_id: run.id, item_id: it.id } })) });
    // Kat reads the posted entry back: its lines must be exactly the prepared ones.
    const posted = await must(supabase.from('journal_entry_lines').select('account_id, debit_cents, credit_cents').eq('journal_entry_id', r.entry.id), 'read back');
    const key = (l) => `${l.account_id}:${Number(l.debit_cents || 0)}:${Number(l.credit_cents || 0)}`;
    const derived = (pos) => !!pos && !['payable', 'accrued_expense', 'prepaid_expense'].includes(pos);
    const want = e.lines.filter((l) => !(engineOn && derived(CTL[A[l.account_number]]) && !l.corrects_line_id)).map((l) => key({ account_id: A[l.account_number], debit_cents: l.debit_cents, credit_cents: l.credit_cents })).sort();
    const got = posted.filter((l) => !(engineOn && derived(CTL[l.account_id]) && !e.lines.some((x) => x.corrects_line_id && A[x.account_number] === l.account_id))).map(key).sort();
    let ownerLine = null;
    if (it.homeowner && engineOn) {
      const row = (r.owner_rows || [])[0];
      ownerLine = row ? { id: row.homeowner_transaction_id, kind: it.homeowner.kind, amount_cents: it.homeowner.amount_cents, receivable_cents: row.receivable_cents, prepaid_cents: row.prepaid_cents } : null;
    } else if (it.homeowner) {
      // The owner-ledger side, once per source reference (a retry after a partial failure does not double it).
      const seen = await must(supabase.from('homeowner_transactions').select('id').eq('community_id', run.community_id).eq('property_id', it.homeowner.property_id).contains('raw_row_jsonb', { source_reference: e.source_reference }).limit(1), 'owner idempotency');
      if (seen.length) ownerLine = { id: seen[0].id, already: true };
      else {
        const H = require('./homeowner_charge');
        const o = { communityId: run.community_id, propertyId: it.homeowner.property_id, transactionDate: e.posting_date, description: e.description.slice(0, 200), chargeCategory: it.homeowner.charge_category,
          amountCents: it.homeowner.amount_cents, notes: `${r.entry.reference}; prepared by Kat (run ${run.id}); ${require('../authorization/standing_rules').approvalNote(approver, approval, { lower: true })}`,
          ...(it.homeowner.tenure_id ? { tenureId: it.homeowner.tenure_id } : {}),
          raw: { source: 'kat_journal_entry', source_reference: e.source_reference, run_id: run.id, journal_entry_id: r.entry.id, journal_entry_reference: r.entry.reference, ...(it.homeowner.corrects_month ? { corrects_month: it.homeowner.corrects_month } : {}) } };
        const row = it.homeowner.kind === 'charge' ? await H.postHomeownerCharge(supabase, o) : await H.postHomeownerCredit(supabase, o);
        ownerLine = { id: (row && row.chargeId) || null, kind: it.homeowner.kind, amount_cents: it.homeowner.amount_cents };
      }
    }
    const link = it.corrects ? await writeCorrectionLink(supabase, { community_id: run.community_id, correcting_je_id: r.entry.id, corrected_je_id: it.corrects.journal_entry_id, run, item: it, approver }) : null;
    const plink = it.policy_correction ? await writePolicyLink(supabase, { community_id: run.community_id, correcting_je_id: r.entry.id, run, item: it, approver }) : null;
    out.push({ id: it.id, reference: r.entry.reference, journal_entry_id: r.entry.id, posted_as_prepared: JSON.stringify(want) === JSON.stringify(got), owner_ledger: ownerLine || undefined,
      ...(link ? { corrects: { reference: it.corrects.reference, link_id: link.id } } : {}), ...(plink ? { policy_correction: { link_id: plink.id, corrects: it.policy_correction.original_reference } } : {}) });
  }
  const touched = [...new Set(fresh.items.filter((x) => inc.has(x.id) && x.entries.length).flatMap((x) => x.entries[0].lines.map((l) => l.account_number)).filter(Boolean))];
  return { posted: out, entries: out.filter((o) => o.reference).map((o) => ({ reference: o.reference })),
    balances_after: touched.length ? await balances(supabase, run.community_id, touched) : {},
    not_approved: all.filter((p) => !inc.has(p.id)).map((p) => p.id) };
}

module.exports = { mirrorsNeutralization, buildProposals, preview, postApproved, srcRef, SYSTEM_GENERATED, offsets, writeCorrectionLink, writePolicyLink };

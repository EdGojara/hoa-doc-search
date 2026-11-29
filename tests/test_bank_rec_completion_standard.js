// tests/test_bank_rec_completion_standard.js  (Ed 2026-11-28)
// The bank reconciliation completion standard in lib/banking/monthly_rec.reconcileAccountMonth:
// 'reconciled' only for a genuine completed reconciliation; a $0.00 difference reached any other way
// "balances, not reconciled" with the reasons. One check per rule, plus carry-forward from the
// stored prior month, the standard report, the stored-item read, the unlinked-correction report and
// the two person-supplied records. Synthetic fixtures only (no real names, addresses or amounts).
const assert = require('assert');
const M = require('../lib/banking/monthly_rec');
const { decideStanding } = require('../lib/banking/rec_standing');
const R = require('../lib/banking/rec_records');
const { renderWorkpaperHtml } = require('../lib/banking/rec_workpaper');

const tests = []; const check = (n, fn) => tests.push([n, fn]);
let n = 0;
const gl = (date, amt, memo, ref, extra = {}) => ({ id: `g${++n}`, je_id: extra.je_id || `je-${ref}`, reference: ref, posting_date: date, amount_cents: amt, memo, description: extra.description || memo, source_module: extra.source_module || 'ap', reverses_je_id: extra.reverses_je_id || null, posted_at: extra.posted_at || null, created_at: extra.posted_at || null });
const bk = (imp, date, amt, desc, chk = null) => ({ id: `b${++n}`, bank_statement_import_id: imp, posting_date: date, amount_cents: amt, description: desc, check_number: chk, transaction_type: chk ? 'check' : null });
const stmt = (id, start, end, begin, lines) => ({ id, statement_period_start: start, statement_period_end: end, beginning_balance_cents: begin, ending_balance_cents: begin + lines.reduce((t, x) => t + x.amount_cents, 0) });

const account = { id: 'ba1', label: 'Operating 0001', gl_account_number: '1000' };
const opening = { source: 'Synthetic 7/31 bank reconciliation', as_of_date: '2026-07-31', bank_balance_cents: 100000,
  outstanding_checks: [{ check_number: '501', amount_cents: 5000, issue_date: '2026-07-20', payee: 'Vendor A' }],
  deposits_in_transit: [{ amount_cents: 3000, date: '2026-07-31', description: 'Owner check' }] };
const settings = { stale_check_days: 90, stale_deposit_days: 10, match_window_days: 45 };

// ---- August: one bank fee not in the GL, check 602 and a deposit outstanding at 8/31
const OPEN = gl('2026-07-31', 98000, 'Opening balance', 'JE-OPEN', { source_module: 'opening_entry' });
const C601 = gl('2026-08-05', -10000, 'AP payment check #601', 'JE-601');
const C602 = gl('2026-08-20', -2000, 'AP payment check #602', 'JE-602');
const DEP = gl('2026-08-28', 4000, 'Owner check deposit', 'JE-DEP', { source_module: 'payment_intake' });
const augBank = [bk('i8', '2026-08-02', 3000, 'REMOTE DEPOSIT'), bk('i8', '2026-08-07', -10000, 'Check 601', '601'), bk('i8', '2026-08-15', -1500, 'ACCOUNT ANALYSIS SERVICE CHARGE')];
const s8 = stmt('i8', '2026-08-01', '2026-08-31', 100000, augBank);
const augGl = [OPEN, C601, C602, DEP];
const aug = (over = {}) => M.reconcileAccountMonth({ account, period_start: '2026-08-01', period_end: '2026-08-31', opening, statements: [s8], bankTxns: augBank, glLines: augGl, settings, ...over });
const cat = (r, c) => r.items.filter((i) => i.category === c);

// a clean August: the fee recorded on its bank date
const FEE = gl('2026-08-15', -1500, 'Bank service charge', 'JE-FEE', { source_module: 'bank_reconciliation' });

check('1. a genuine completed reconciliation is reconciled', () => {
  const r = aug({ glLines: [...augGl, FEE] });
  assert.strictEqual(r.status, 'reconciled', JSON.stringify(r.completion.reasons));
  assert.strictEqual(r.totals.unresolved_difference_cents, 0);
  assert.deepStrictEqual(r.completion.reasons, []);
});

check('2. opening position: no source document, no bank balance, or an unresolved opening exception is not supported', () => {
  for (const op of [{ ...opening, source: '' }, { ...opening, opening_exceptions: [{ code: 'x', text: 'Book exceeds GL by $25.00; cause not established', status: 'unresolved', amount_cents: 2500 }] }]) {
    const r = aug({ glLines: [...augGl, FEE], opening: op });
    assert.strictEqual(r.status, 'in_progress');
    assert.ok(r.completion.reasons.some((x) => /^opening position not supported/.test(x)), JSON.stringify(r.completion.reasons));
  }
  const resolved = aug({ glLines: [...augGl, FEE], opening: { ...opening, opening_exceptions: [{ text: 'explained', status: 'resolved' }] } });
  assert.strictEqual(resolved.status, 'reconciled');
});

check('2b. an artificial opening item (an "UNRESOLVED opening difference", not a check) is a GL entry to correct, never matched', () => {
  const op = { ...opening, outstanding_checks: [...opening.outstanding_checks, { check_number: 'OPENING-DIFF-25', amount_cents: 25, issue_date: '2026-07-31', payee: 'UNRESOLVED opening difference; not a check' }] };
  // a $0.25 bank debit with check number 25 must not clear it (normChk("OPENING-DIFF-25") is "25")
  const bank = [...augBank, bk('i8', '2026-08-30', -25, 'Check 25', '25')];
  const r = aug({ glLines: [{ ...OPEN, amount_cents: 97975 }, C601, C602, DEP, FEE], opening: op, bankTxns: bank, statements: [stmt('i8', '2026-08-01', '2026-08-31', 100000, bank)] });
  assert.ok(cat(r, 'bank_only').some((i) => i.amount_cents === -25), 'the artificial item is never matched');
  const r2 = aug({ glLines: [{ ...OPEN, amount_cents: 97975 }, C601, C602, DEP, FEE], opening: op });
  const g = cat(r2, 'gl_only');
  assert.deepStrictEqual(g.map((i) => [i.amount_cents, i.match_method]), [[-25, 'artificial_opening_item']]);
  assert.ok(!cat(r2, 'outstanding_check').some((i) => i.amount_cents === -25));
  assert.notStrictEqual(r2.status, 'reconciled');
});

check('3. unrecorded bank activity: balances (difference $0.00), not reconciled; the unresolved difference shows it', () => {
  const r = aug();
  assert.strictEqual(r.totals.difference_cents, 0);
  assert.strictEqual(r.status, 'in_progress');
  assert.strictEqual(r.status_label, 'Balances, not reconciled');
  assert.strictEqual(r.totals.unresolved_difference_cents, -1500);
  assert.ok(r.completion.reasons.some((x) => /1 bank transaction not recorded in the GL/.test(x)));
  assert.strictEqual(r.standard.unrecorded_bank_activity.length, 1);
});

check('4. an unpaired reversing entry is never a deposit in transit; the entry it names is not an outstanding check', () => {
  const dup = gl('2026-08-22', -800, 'Cash disbursement', 'JE-2026-00100');
  const rev = gl('2026-08-23', 800, 'Reverse duplicate cash disbursement JE-2026-00100; the draft is recorded by JE-2026-00101', 'JE-2026-00110');
  const r = aug({ glLines: [...augGl, FEE, dup, rev] });
  const g = cat(r, 'gl_only');
  assert.deepStrictEqual(g.map((i) => [i.gl_ref, i.match_method]).sort(), [['JE-2026-00100', 'corrected_by_unlinked_entry'], ['JE-2026-00110', 'correcting_entry_unpaired']]);
  assert.ok(!cat(r, 'deposit_in_transit').some((i) => i.gl_ref === 'JE-2026-00110'));
  assert.strictEqual(r.totals.difference_cents, 0);
  assert.strictEqual(r.status, 'in_progress');
  // explicit link: paired BEFORE matching, internal, reconciled
  const linked = aug({ glLines: [...augGl, FEE, dup, rev], corrections: [{ correcting_je_id: rev.je_id, corrected_je_id: dup.je_id }] });
  assert.strictEqual(linked.status, 'reconciled', JSON.stringify(linked.completion.reasons));
  assert.strictEqual(linked.totals.correction_pairs, 1);
});

check('4b. a restoring entry carried as a deposit in transit is a GL entry to correct', () => {
  const r = aug({ glLines: [...augGl, FEE, gl('2026-08-18', 1000, 'Restore Operating cash: check #1003 already in the 7/31 opening position, JE-2026-00190 duplicate', 'JE-2026-00449')] });
  assert.deepStrictEqual(cat(r, 'gl_only').map((i) => i.match_method), ['correcting_entry_unpaired']);
  assert.ok(/restoring entry of JE-2026-00190/.test(cat(r, 'gl_only')[0].operator_notes));
});

check('5. a cross-entity entry is an erroneous GL entry to correct, not an outstanding item', () => {
  const r = aug({ glLines: [...augGl, FEE, gl('2026-08-12', 2034, 'Online order paid by Other Association 9999, not this association', 'JE-X1')] });
  assert.deepStrictEqual(cat(r, 'gl_only').map((i) => [i.gl_ref, i.match_method]), [['JE-X1', 'erroneous_entry']]);
  assert.ok(r.standard.gl_entries_to_correct.some((i) => i.gl_ref === 'JE-X1'));
  assert.ok(r.completion.reasons.some((x) => /GL cash entry to correct or link/.test(x)));
});

check('6. a manual adjustment other than a documented bank error blocks; a documented one does not', () => {
  const bank = [...augBank.slice(0, 1), bk('i8', '2026-08-07', -10004, 'Check 601', '601'), augBank[2]];
  const s = stmt('i8', '2026-08-01', '2026-08-31', 100000, bank);
  const run = (codings) => M.reconcileAccountMonth({ account, period_start: '2026-08-01', period_end: '2026-08-31', opening, statements: [s], bankTxns: bank, glLines: [...augGl, FEE], settings, codings });
  const und = run([]);
  assert.strictEqual(und.status, 'in_progress');
  assert.strictEqual(und.totals.unresolved_difference_cents, -4, 'an undetermined variance does not adjust the bank; it is unresolved');
  assert.ok(und.standard.gl_entries_to_correct.some((i) => i.match_method === 'check_number_variance'));
  assert.ok(und.completion.reasons.some((x) => /not a documented bank error/.test(x)));
  const doc = run([{ bank_transaction_id: bank[1].id, bank_error: true, expected_cents: 10000, basis: 'Check image: written for 100.00' }]);
  assert.strictEqual(doc.status, 'reconciled', JSON.stringify(doc.completion.reasons));
  assert.strictEqual(doc.standard.documented_bank_errors.length, 1);
  assert.strictEqual(doc.totals.unresolved_difference_cents, 0);
  // a book correction of the variance (same check, exactly the difference) resolves it
  const fixd = M.reconcileAccountMonth({ account, period_start: '2026-08-01', period_end: '2026-08-31', opening, statements: [s], bankTxns: bank, glLines: [...augGl, FEE, gl('2026-08-30', -4, 'Correct check #601 amount', 'JE-601C')], settings });
  assert.strictEqual(fixd.status, 'reconciled', JSON.stringify(fixd.completion.reasons));
});

check('7. a stale item needs Kat\'s recorded investigation (note and evidence), within the validity window', () => {
  const STALE = gl('2026-08-03', 700, 'Owner check deposit', 'JE-ST', { source_module: 'payment_intake' });
  const base = { glLines: [...augGl, FEE, STALE] };
  const none = aug(base);
  assert.ok(none.exceptions.some((e) => e.code === 'stale_deposit' && e.severity === 'open'));
  assert.strictEqual(none.status, 'in_progress');
  assert.ok(none.completion.reasons.some((x) => /stale outstanding item with no recorded investigation/.test(x)));
  const key = M.itemKey({ category: 'deposit_in_transit', gl_ref: 'JE-ST', amount_cents: 700 });
  const inv = { item_key: key, conclusion: 'outstanding_confirmed', note: 'Deposit slip located; bank confirms item in process', evidence: 'Bank email 9/02', investigated_by: 'Kat', investigated_at: '2026-09-02T10:00:00Z' };
  const ok = aug({ ...base, investigations: [inv] });
  assert.strictEqual(ok.status, 'reconciled', JSON.stringify(ok.completion.reasons));
  assert.ok(/Investigated 2026-09-02/.test(cat(ok, 'deposit_in_transit').find((i) => i.gl_ref === 'JE-ST').operator_notes));
  assert.strictEqual(aug({ ...base, investigations: [{ ...inv, evidence: ' ' }] }).status, 'in_progress', 'no evidence, no investigation');
  assert.strictEqual(aug({ ...base, investigations: [{ ...inv, investigated_at: '2026-05-01T00:00:00Z' }] }).status, 'in_progress', 'too old');
  const wrong = aug({ ...base, investigations: [{ ...inv, conclusion: 'entry_to_correct', note: 'Recorded twice; the deposit is already in JE-DEP' }] });
  assert.deepStrictEqual(cat(wrong, 'gl_only').map((i) => i.match_method), ['investigated_entry_to_correct']);
});

check('8. difference $0.00 is required (does not balance)', () => {
  const r = aug({ glLines: [...augGl, FEE], statements: [{ ...s8, ending_balance_cents: s8.ending_balance_cents }], bankTxns: [...augBank] });
  assert.strictEqual(r.status, 'reconciled');
  const off = aug({ glLines: [...augGl, FEE], bankTxns: [...augBank, bk('i8', '2026-08-30', -1, 'ROUNDING')] });
  assert.strictEqual(off.status, 'blocked', 'an incomplete statement blocks');
});

// ---- carry-forward: September starts from the STORED August
const augStored = (() => { const r = aug(); return { period_end: '2026-08-31', status: 'in_progress', bank_ending_balance_cents: r.totals.bank_ending_cents, gl_ending_balance_cents: r.totals.gl_ending_cents,
  reconciled_balance_cents: r.totals.adjusted_bank_cents, difference_cents: r.totals.difference_cents, prepared_at: '2026-09-05T12:00:00Z', statement_period_end: '2026-08-31', items: r.items }; })();
const sepBank = [bk('i9', '2026-09-02', 4000, 'REMOTE DEPOSIT'), bk('i9', '2026-09-03', -2000, 'Check 602', '602'), bk('i9', '2026-09-10', -5000, 'Check 501', '501')];
const s9 = stmt('i9', '2026-09-01', '2026-09-30', s8.ending_balance_cents, sepBank);
const C603 = gl('2026-09-20', -700, 'AP payment check #603', 'JE-603');
const FEE_LATE = gl('2026-08-15', -1500, 'Bank service charge', 'JE-FEE', { source_module: 'bank_reconciliation', posted_at: '2026-09-10T09:00:00Z' });
const sep = (over = {}) => M.reconcileAccountMonth({ account, period_start: '2026-09-01', period_end: '2026-09-30', opening, statements: [s8, s9], bankTxns: [...augBank, ...sepBank], glLines: [...augGl, FEE_LATE, C603], settings, prior: augStored, ...over });

check('9. carry-forward: prior beginning balance, carried items clear with their identity and original date', () => {
  const r = sep();
  assert.strictEqual(r.standard.basis, 'prior_reconciliation');
  assert.strictEqual(r.standard.beginning_reconciled_balance_cents, augStored.reconciled_balance_cents);
  assert.strictEqual(r.status, 'reconciled', JSON.stringify(r.completion.reasons));
  const c = r.standard.cleared_this_month;
  assert.ok(c.some((x) => x.ref === 'opening 2026-07-31' && x.date === '2026-07-20' && x.cleared === '2026-09-10'), JSON.stringify(c));
  assert.ok(c.some((x) => x.ref === 'JE-602' && x.date === '2026-08-20'));
  assert.ok(c.some((x) => x.ref === 'JE-DEP' && x.date === '2026-08-28'));
  assert.ok(c.some((x) => x.kind === 'recorded_in_gl'), 'the carried bank fee was recorded');
  assert.ok(r.exceptions.some((e) => e.code === 'prior_month_recorded' && e.severity === 'info'));
  assert.ok(r.exceptions.some((e) => e.code === 'prior_gl_changed' && e.severity === 'info'), 'GL moved only by recording the carried bank item');
  assert.deepStrictEqual(cat(r, 'outstanding_check').map((i) => i.gl_ref), ['JE-603']);
});

check('10. carry-forward: a carried item no longer in the GL, or an unexplained entry posted into the stored month, is named', () => {
  const gone = sep({ glLines: [OPEN, C601, DEP, FEE_LATE, C603], bankTxns: [...augBank, ...sepBank] });
  assert.ok(gone.exceptions.some((e) => e.code === 'outstanding_item_not_in_gl' && e.gl_ref === 'JE-602'), JSON.stringify(gone.exceptions.map((e) => e.code)));
  assert.notStrictEqual(gone.status, 'reconciled');
  const drift = sep({ glLines: [...augGl, FEE_LATE, C603, gl('2026-08-29', 500, 'Misc deposit', 'JE-LATE', { posted_at: '2026-09-12T09:00:00Z' })] });
  assert.ok(drift.exceptions.some((e) => e.code === 'prior_month_changed' && e.gl_ref === 'JE-LATE' && e.severity === 'open'));
  assert.ok(drift.exceptions.some((e) => e.code === 'prior_gl_changed' && e.severity === 'open'));
  assert.ok(drift.completion.reasons.some((x) => /^carry-forward:/.test(x)));
});

check('11. carry-forward: no stored prior month, or a statement that does not chain from it', () => {
  const none = sep({ prior: null });
  assert.ok(none.exceptions.some((e) => e.code === 'prior_month_not_stored'));
  assert.strictEqual(none.status, 'in_progress');
  assert.strictEqual(none.standard.basis, 'recomputed');
  const gap = sep({ prior: { ...augStored, bank_ending_balance_cents: augStored.bank_ending_balance_cents + 1 } });
  assert.strictEqual(gap.status, 'blocked');
  assert.ok(gap.exceptions.some((e) => e.code === 'statement_gap' && /stored 2026-08-31 reconciliation/.test(e.text)));
});

check('12. carry-forward: a carried reversing entry stored as a deposit in transit is reclassified; a documented bank error carries', () => {
  const rev = gl('2026-08-23', 800, 'Reverse duplicate cash disbursement JE-2026-00100', 'JE-2026-00110');
  const prior = { ...augStored, items: [...augStored.items, { category: 'deposit_in_transit', amount_cents: 800, date_ref: '2026-08-23', description: rev.memo, gl_ref: 'JE-2026-00110' },
    { category: 'manual_adjustment', amount_cents: 400, date_ref: '2026-08-15', description: 'Check 590: written 42.25, cleared 42.21', check_number: '590', bank_transaction_id: 'bx', gl_ref: 'JE-590', match_method: 'confirmed_bank_error', operator_notes: 'Confirmed bank error: check image' }] };
  const r = sep({ prior, glLines: [...augGl, FEE_LATE, C603, rev] });
  assert.deepStrictEqual(cat(r, 'gl_only').map((i) => [i.gl_ref, i.match_method, i.date_ref]), [['JE-2026-00110', 'correcting_entry_unpaired', '2026-08-23']]);
  assert.ok(r.standard.documented_bank_errors.some((i) => i.check_number === '590'));
});

// ---- stored reads and reports
check('13. storedItemFailures and decideStanding: a stored "reconciled" that fails the standard is not reconciled', () => {
  const f = M.storedItemFailures([{ category: 'deposit_in_transit', description: 'Reverse duplicate cash disbursement JE-2026-00001' }, { category: 'outstanding_check', description: 'Check 125', operator_notes: 'STALE: outstanding 369 days.' },
    { category: 'manual_adjustment', match_method: 'check_number_variance' }, { category: 'bank_only' }, { category: 'outstanding_check', description: 'Check 126', operator_notes: 'STALE: outstanding 99 days. Investigated 2026-11-02 by Kat: confirmed' }]);
  assert.strictEqual(f.length, 4, JSON.stringify(f));
  const d = decideStanding({ status: 'reconciled', difference_cents: 0 }, { gl_now_cents: 1, gl_saved_cents: 1, standard_failures: f });
  assert.strictEqual(d.standing, 'unreconciled');
  assert.strictEqual(decideStanding({ status: 'reconciled', difference_cents: 0 }, { gl_now_cents: 1, gl_saved_cents: 1, standard_failures: [] }).standing, 'reconciled');
  assert.ok(decideStanding({ status: 'in_progress', difference_cents: 0 }, { standard_failures: [] }).reasons.some((x) => /balances, not reconciled/.test(x)));
});

check('14. the standard report carries exactly Ed\'s fields and the two blocking lists', () => {
  const s = aug().standard;
  for (const k of ['beginning_reconciled_balance_cents', 'ending_bank_statement_balance_cents', 'deposits_in_transit', 'outstanding_checks', 'documented_bank_errors', 'adjusted_bank_balance_cents', 'ending_gl_balance_cents', 'unresolved_difference_cents', 'unrecorded_bank_activity', 'gl_entries_to_correct'])
    assert.ok(k in s, k);
  assert.strictEqual(s.beginning_reconciled_balance_cents, 100000 + 3000 - 5000);
  assert.strictEqual(s.adjusted_bank_balance_cents - s.ending_gl_balance_cents, s.unresolved_difference_cents);
  const txt = M.reportText(aug());
  for (const w of ['Beginning reconciled balance', 'Ending bank statement balance', 'Deposits in transit', 'Outstanding checks and disbursements', 'Documented bank errors', 'Adjusted bank balance', 'Ending posted GL balance', 'Unresolved difference', 'Unrecorded bank activity', 'Unexplained or erroneous GL entries', 'Balances, not reconciled'])
    assert.ok(txt.includes(w), w);
  assert.ok(!/—/.test(txt));
  const html = renderWorkpaperHtml({ community: { name: 'Sample' }, account: { account_nickname: 'Op' }, reconciliation: {}, period_start: '2026-08-01', period_end: '2026-08-31', source: 'current', standing: 'unreconciled', standing_label: 'Unreconciled', standing_reasons: ['x'],
    statement: null, totals: {}, outstanding_checks: [], deposits_in_transit: [], bank_only: [], adjustments: [], gl_only: [], matched: [], exceptions_open: [], exceptions_documented: [], receipts: [], people: {}, versions: [], history: [], attention: { bank_not_in_gl: [], gl_not_on_bank: [], other: [] }, standard: s });
  for (const w of ['Reconciliation standard', 'Beginning reconciled balance', 'Unresolved difference', 'Blocking: unrecorded bank activity', 'Blocking: unexplained or erroneous GL entries']) assert.ok(html.includes(w), w);
});

check('15. unlinkedCorrections names the entry corrected (slash lists too), never pairs on amount', () => {
  const lines = [gl('2026-08-12', -20034, 'Cash disbursement', 'JE-2026-00229'), gl('2026-08-12', 20034, 'Order paid by Other Association, not this one', 'JE-2026-00426', { description: 'Correction: order belongs to another association (corrects JE-2026-00228/00229)' }),
    gl('2026-08-13', 5000, 'Owner payment', 'JE-2026-00500'), gl('2026-08-14', -5000, 'Cash disbursement', 'JE-2026-00501')];
  const u = M.unlinkedCorrections(lines, []);
  assert.strictEqual(u.length, 1, JSON.stringify(u));
  assert.deepStrictEqual([u[0].correcting_reference, u[0].corrected_reference, u[0].offsets_here], ['JE-2026-00426', 'JE-2026-00229', true]);
  assert.deepStrictEqual(u[0].names, ['JE-2026-00228', 'JE-2026-00229']);
  assert.strictEqual(M.unlinkedCorrections(lines, [{ correcting_je_id: 'je-JE-2026-00426', corrected_je_id: 'je-JE-2026-00229' }]).length, 0, 'a linked correction is not listed');
});

check('16. records: an investigation needs a note and evidence; a correction link needs an actor, reason, evidence and an offset', () => {
  const item = { category: 'outstanding_check', amount_cents: -4584, date_ref: '2025-10-27', gl_ref: 'opening 2026-07-31', check_number: '125' };
  const row = R.investigationRow({ community_id: 'c', bank_account_id: 'b', item, period_end: '2026-10-31', conclusion: 'void_reissue_pending', note: 'Payee says the check was never received', evidence: 'Call log 10/30', investigated_by: 'Kat' });
  assert.strictEqual(row.item_key, 'opening:125:-4584:2025-10-27');
  assert.throws(() => R.investigationRow({ ...row, item, note: 'short' }), /note/);
  assert.throws(() => R.investigationRow({ community_id: 'c', bank_account_id: 'b', item, period_end: '2026-10-31', conclusion: 'void_reissue_pending', note: 'Payee says never received', evidence: '', investigated_by: 'Kat' }), /evidence/);
  const je = (id, extra = {}) => ({ je: { id, community_id: 'c', reference: `JE-${id}`, status: 'posted', reverses_je_id: null, ...extra } });
  const corrected = { ...je('a'), lines: [{ account_id: '1000', debit_cents: 0, credit_cents: 20034 }, { account_id: '2000', debit_cents: 20034, credit_cents: 0 }] };
  const correcting = { ...je('b'), lines: [{ account_id: '1000', debit_cents: 20034, credit_cents: 0 }, { account_id: '5720', debit_cents: 0, credit_cents: 20034 }] };
  const ok = { community_id: 'c', correcting, corrected, actor_name: 'Kat Reed (AI accounting manager)', reason: 'Order belongs to the other association', evidence: 'Order confirmation shows the other association as buyer and payer' };
  assert.deepStrictEqual(R.validateCorrectionLink(ok), ['1000']);
  assert.throws(() => R.validateCorrectionLink({ ...ok, evidence: '' }), /evidence/);
  assert.throws(() => R.validateCorrectionLink({ ...ok, actor_name: ' ' }), /actor/);
  assert.throws(() => R.validateCorrectionLink({ ...ok, correcting: { ...correcting, lines: [{ account_id: '1000', debit_cents: 100, credit_cents: 0 }] } }), /does not offset/);
  assert.throws(() => R.validateCorrectionLink({ ...ok, correcting: { ...correcting, je: { ...correcting.je, reverses_je_id: 'a' } } }), /reversal/);
  assert.throws(() => R.validateCorrectionLink({ ...ok, corrected: { ...corrected, je: { ...corrected.je, community_id: 'other' } } }), /not an entry of this community/);
  assert.throws(() => R.validateCorrectionLink({ ...ok, existing: { corrected_je_id: 'z' } }), /already recorded/);
});

check('17. carry-forward: a stored month that never computed is no basis; a later linked correction of a carried item is documented', () => {
  const bad = sep({ prior: { ...augStored, difference_cents: null } });
  assert.ok(bad.exceptions.some((e) => e.code === 'prior_month_not_stored' && /no computed adjusted bank balance/.test(e.text)));
  assert.strictEqual(bad.standard.basis, 'recomputed');
  // check 602 (outstanding in the stored August) turns out to be a duplicate; the correction is dated 8/20, posted later, linked
  const fix = gl('2026-08-20', 2000, 'Reverse duplicate check JE-602', 'JE-602R', { posted_at: '2026-09-15T09:00:00Z' });
  const sepNo602 = sepBank.filter((t) => t.check_number !== '602');
  const s9b = stmt('i9', '2026-09-01', '2026-09-30', s8.ending_balance_cents, sepNo602);
  const r = sep({ glLines: [...augGl, FEE_LATE, C603, fix], statements: [s8, s9b], bankTxns: [...augBank, ...sepNo602], corrections: [{ correcting_je_id: fix.je_id, corrected_je_id: C602.je_id }] });
  assert.ok(r.exceptions.some((e) => e.code === 'prior_month_corrected' && e.severity === 'info'), JSON.stringify(r.exceptions.map((e) => [e.code, e.severity])));
  assert.ok(r.exceptions.some((e) => e.code === 'prior_gl_changed' && e.severity === 'info'));
  assert.strictEqual(r.status, 'reconciled', JSON.stringify(r.completion.reasons));
  assert.ok(r.voided_since_prior.some((v) => v.ref === 'JE-602' && v.kind === 'correction'), JSON.stringify(r.voided_since_prior));
});

let pass = 0, fail = 0;
for (const [name, fn] of tests) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

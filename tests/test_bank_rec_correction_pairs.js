// tests/test_bank_rec_correction_pairs.js  (2026-11-28, mig 588)
// A CORRECTION entry (an ordinary owner-authorized entry, no reverses_je_id) that undoes another
// entry's cash line pairs with it in the monthly bank reconciliation ONLY through the explicit link
// (journal_entry_corrections) and only when, on the cash account reconciled, the two are opposite
// and equal. Never on amount alone. Also: the journal entry run validates and writes the link, and
// journal_entry_runs is the only writer of the link table.
// Synthetic fixtures only (no real names, addresses or amounts).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { reconcileAccountMonth, pairCorrections, reportText } = require('../lib/banking/monthly_rec');
const J = require('../lib/accounting/journal_entry_runs');

const tests = []; const check = (n, fn) => tests.push([n, fn]);

// ---- engine fixture: opening tied at 7/31, one real August check, one early-booked receipt + its correction
const account = { id: 'ba1', label: 'Operating 0001', gl_account_number: '1000' };
const opening = { source: 'Synthetic 7/31 bank reconciliation (test fixture)', as_of_date: '2026-07-31', bank_balance_cents: 500000, outstanding_checks: [], deposits_in_transit: [] };
const settings = { stale_check_days: 90, stale_deposit_days: 10, match_window_days: 45 };
const gl = (id, je, date, amt, memo, extra = {}) => ({ id, je_id: je, reference: `JE-${je}`, posting_date: date, amount_cents: amt, memo, description: memo, source_module: extra.source_module || 'manual', reverses_je_id: extra.reverses_je_id || null });
const OPEN = gl('l0', 'open', '2026-07-31', 500000, 'Opening balance', { source_module: 'opening_entry' });
const CHECK = gl('l1', 'chk', '2026-08-10', -20000, 'AP payment check #2001', { source_module: 'ap' });
const ORIG = gl('l2', 'orig', '2026-08-04', 12345, 'Closing payoff: check 9001 applied to seller account', { source_module: 'payment_intake' });
const CORR = gl('l3', 'corr', '2026-08-04', -12345, 'Reverse the Operating Cash debit; check held in Undeposited Funds');
const s8 = { id: 'imp8', statement_period_start: '2026-08-01', statement_period_end: '2026-08-31', beginning_balance_cents: 500000, ending_balance_cents: 480000 };
const bankAug = [{ id: 'b1', bank_statement_import_id: 'imp8', posting_date: '2026-08-12', amount_cents: -20000, description: 'Check 2001', check_number: '2001', transaction_type: 'check' }];
const LINK = { correcting_je_id: 'corr', corrected_je_id: 'orig' };
const aug = (over = {}) => reconcileAccountMonth({ account, period_start: '2026-08-01', period_end: '2026-08-31', opening, statements: [s8], bankTxns: bankAug, glLines: [OPEN, CHECK, ORIG, CORR], settings, ...over });
const openItems = (r) => r.items.filter((i) => ['deposit_in_transit', 'outstanding_check'].includes(i.category));

check('linked correction + original: both internal, no deposit in transit or outstanding item, ties to $0.00', () => {
  const r = aug({ corrections: [LINK] });
  assert.strictEqual(r.totals.difference_cents, 0);
  assert.deepStrictEqual(openItems(r), []);
  assert.strictEqual(r.totals.correction_pairs, 1);
  assert.deepStrictEqual(r.correction_pairs.map((p) => [p.corrected_ref, p.correcting_ref, p.amount_cents]), [['JE-orig', 'JE-corr', 12345]]);
  assert.ok(!r.exceptions.some((e) => /stale/i.test(e.code || '') || /12[,.]?345|123\.45/.test(e.text || '')), JSON.stringify(r.exceptions));
});

check('without the link: the reversing entry is a GL entry to correct or link (never an outstanding check); balances, not reconciled', () => {
  const r = aug();
  assert.strictEqual(r.totals.difference_cents, 0);
  assert.deepStrictEqual(openItems(r).map((i) => i.amount_cents), [12345]);
  const g = r.items.filter((i) => i.category === 'gl_only');
  assert.deepStrictEqual(g.map((i) => [i.gl_ref, i.amount_cents, i.match_method]), [['JE-corr', -12345, 'correcting_entry_unpaired']]);
  assert.strictEqual(r.totals.correction_pairs, 0);
  assert.strictEqual(r.status, 'in_progress');
  assert.ok(r.completion.reasons.some((x) => /GL cash entry to correct or link/.test(x)), JSON.stringify(r.completion.reasons));
});

check('never on amount alone: an unlinked opposite-and-equal entry is not paired', () => {
  const r = aug({ corrections: [{ correcting_je_id: 'corr', corrected_je_id: 'somewhere-else' }] });
  assert.strictEqual(openItems(r).length + r.items.filter((i) => i.category === 'gl_only').length, 2);
  assert.strictEqual(r.totals.correction_pairs, 0);
});

check('a link whose two entries do not offset on this account is not paired, and is reported (info)', () => {
  const partial = { ...CORR, amount_cents: -10000 };
  const r = reconcileAccountMonth({ account, period_start: '2026-08-01', period_end: '2026-08-31', opening, statements: [{ ...s8, ending_balance_cents: 480000 }], bankTxns: bankAug, glLines: [OPEN, CHECK, ORIG, partial], settings, corrections: [LINK] });
  assert.strictEqual(r.totals.correction_pairs, 0);
  assert.strictEqual(openItems(r).length + r.items.filter((i) => i.category === 'gl_only').length, 2);
  const e = r.exceptions.find((x) => x.code === 'correction_not_offsetting');
  assert.ok(e && e.severity === 'info', JSON.stringify(r.exceptions));
});

check('a link whose correcting entry has no line on this cash account pairs nothing', () => {
  const r = reconcileAccountMonth({ account, period_start: '2026-08-01', period_end: '2026-08-31', opening, statements: [{ ...s8, ending_balance_cents: 480000 }], bankTxns: bankAug, glLines: [OPEN, CHECK, ORIG], settings, corrections: [LINK] });
  assert.strictEqual(r.totals.correction_pairs, 0);
  assert.deepStrictEqual(openItems(r).map((i) => i.amount_cents), [12345]);
});

check('a correction posted in a later month: in transit at the prior month-end, then reported as corrected', () => {
  const lateCorr = { ...CORR, posting_date: '2026-09-15' };
  const s9 = { id: 'imp9', statement_period_start: '2026-09-01', statement_period_end: '2026-09-30', beginning_balance_cents: 480000, ending_balance_cents: 480000 };
  const glLines = [OPEN, CHECK, ORIG, lateCorr];
  const a = reconcileAccountMonth({ account, period_start: '2026-08-01', period_end: '2026-08-31', opening, statements: [s8], bankTxns: bankAug, glLines, settings, corrections: [LINK] });
  assert.deepStrictEqual(openItems(a).map((i) => i.amount_cents), [12345], 'August: the original is still in transit (the correction is not yet booked)');
  const sep = reconcileAccountMonth({ account, period_start: '2026-09-01', period_end: '2026-09-30', opening, statements: [s8, s9], bankTxns: bankAug, glLines, settings, corrections: [LINK] });
  assert.strictEqual(sep.totals.difference_cents, 0);
  assert.deepStrictEqual(openItems(sep), []);
  assert.deepStrictEqual(sep.voided_since_prior.map((v) => [v.ref, v.reversal_ref, v.kind]), [['JE-orig', 'JE-corr', 'correction']]);
  assert.ok(/corrected by JE-corr/.test(reportText(sep)));
});

check('a reversal pair is still paired by reverses_je_id, and a correction link cannot re-pair it', () => {
  const v = gl('l4', 'v', '2026-08-20', -3000, 'check #2002'); const vr = gl('l5', 'vr', '2026-08-22', 3000, 'Reversal', { reverses_je_id: 'v' });
  const r = aug({ glLines: [OPEN, CHECK, ORIG, CORR, v, vr], corrections: [LINK, { correcting_je_id: 'vr', corrected_je_id: 'orig' }] });
  assert.strictEqual(r.totals.internal_pairs, 2);
  assert.strictEqual(r.totals.correction_pairs, 1);
  assert.deepStrictEqual(openItems(r), []);
});

check('pairCorrections: empty/malformed links are ignored', () => {
  const internal = new Set();
  const out = pairCorrections([ORIG, CORR].map((l) => ({ ...l })), [null, {}, { correcting_je_id: 'corr' }, { correcting_je_id: 'corr', corrected_je_id: 'corr' }], internal);
  assert.strictEqual(out.pairs.length, 0); assert.strictEqual(internal.size, 0);
  assert.strictEqual(pairCorrections([], undefined, new Set()).pairs.length, 0);
});

// ---- journal entry runs: the link is validated when prepared and written on approval
const facts = (over = {}) => ({ community_id: 'c1', cutover_date: '2026-08-01', posted_refs: new Set(),
  accounts: { 1000: { id: 'a1000', is_active: true }, 1020: { id: 'a1020', is_active: true }, 1300: { id: 'a1300', is_active: true } },
  correctionTargets: {
    jeA: { je: { id: 'jeA', reference: 'JE-A', posting_date: '2026-08-04', status: 'posted', reverses_je_id: null }, lines: [{ account_number: '1000', debit_cents: 12345, credit_cents: 0 }, { account_number: '1300', debit_cents: 0, credit_cents: 12345 }] },
    jeB: { je: { id: 'jeB', reference: 'JE-B', posting_date: '2026-08-04', status: 'posted', reverses_je_id: null }, lines: [{ account_number: '1020', debit_cents: 12345, credit_cents: 0 }, { account_number: '1000', debit_cents: 0, credit_cents: 12345 }] },
    jeV: { je: { id: 'jeV', reference: 'JE-V', posting_date: '2026-08-04', status: 'voided', reverses_je_id: null }, lines: [] },
    jeR: { je: { id: 'jeR', reference: 'JE-R', posting_date: '2026-08-04', status: 'posted', reverses_je_id: 'jeA' }, lines: [{ account_number: '1000', debit_cents: 0, credit_cents: 12345 }, { account_number: '1300', debit_cents: 12345, credit_cents: 0 }] },
  }, linkedCorrecting: {}, ...over });
const ev = { basis: 'The original debited Operating Cash before the check was deposited.', source: 'synthetic' };
const corrItem = (over = {}) => ({ id: 'fix-1', posting_date: '2026-08-04', description: 'Correct JE-A: check held in Undeposited Funds', evidence: ev,
  lines: [{ account_number: '1020', debit_cents: 12345 }, { account_number: '1000', credit_cents: 12345 }], corrects_journal_entry_id: 'jeA', ...over });

check('run item corrects_journal_entry_id: validated and carried on the proposal', () => {
  const r = J.buildProposals(facts(), [corrItem()]);
  assert.deepStrictEqual(r.exceptions, []);
  assert.strictEqual(r.items[0].corrects.journal_entry_id, 'jeA');
  assert.deepStrictEqual(r.items[0].corrects.offsets, [{ account_number: '1000', corrected_cents: 12345 }]);
  assert.ok(/Corrects JE-A/.test(r.items[0].verification.text));
});

check('run item corrects_journal_entry_id: refused when not in the community, not posted, or not offsetting', () => {
  const codes = (it) => J.buildProposals(facts(), [it]).exceptions.map((e) => e.text).join(' | ');
  assert.ok(/not in this community/.test(codes(corrItem({ corrects_journal_entry_id: 'nope' }))));
  assert.ok(/voided; only a posted entry/.test(codes(corrItem({ corrects_journal_entry_id: 'jeV' }))));
  assert.ok(/does not offset JE-A/.test(codes(corrItem({ lines: [{ account_number: '1020', debit_cents: 100 }, { account_number: '1000', credit_cents: 100 }] }))));
});

check('link_correction item (both already in the GL): link only, no entries, offsets named', () => {
  const r = J.buildProposals(facts(), [{ id: 'link-1', link_correction: { correcting_journal_entry_id: 'jeB', corrected_journal_entry_id: 'jeA' }, evidence: ev }]);
  assert.deepStrictEqual(r.exceptions, []);
  const p = r.items[0];
  assert.deepStrictEqual(p.entries, []);
  assert.strictEqual(p.amount_cents, 12345);
  assert.strictEqual(p.link_correction.correcting_reference, 'JE-B');
  assert.ok(/Link only, no GL change/.test(p.verification.text));
  const again = J.buildProposals(facts({ linkedCorrecting: { jeB: 'jeA' } }), [{ id: 'link-1', link_correction: { correcting_journal_entry_id: 'jeB', corrected_journal_entry_id: 'jeA' }, evidence: ev }]);
  assert.strictEqual(again.items[0].already, true);
  assert.strictEqual(again.totals.proposals, 0);
  const other = J.buildProposals(facts({ linkedCorrecting: { jeB: 'jeZ' } }), [{ id: 'link-1', link_correction: { correcting_journal_entry_id: 'jeB', corrected_journal_entry_id: 'jeA' }, evidence: ev }]);
  assert.ok(/already recorded as the correction of another entry/.test(other.exceptions.map((e) => e.text).join(' ')));
});

check('link_correction refused: missing entry, self, not posted, a reversal, no evidence, not offsetting', () => {
  const t = (lc, e = ev) => J.buildProposals(facts(), [{ id: 'x', link_correction: lc, evidence: e }]).exceptions.map((x) => x.text).join(' | ');
  assert.ok(/must be entries of this community/.test(t({ correcting_journal_entry_id: 'jeB', corrected_journal_entry_id: 'nope' })));
  assert.ok(/cannot correct itself/.test(t({ correcting_journal_entry_id: 'jeA', corrected_journal_entry_id: 'jeA' })));
  assert.ok(/only posted entries are linked/.test(t({ correcting_journal_entry_id: 'jeV', corrected_journal_entry_id: 'jeA' })));
  assert.ok(/is a reversal/.test(t({ correcting_journal_entry_id: 'jeR', corrected_journal_entry_id: 'jeA' })));
  assert.ok(/evidence/.test(t({ correcting_journal_entry_id: 'jeB', corrected_journal_entry_id: 'jeA' }, { basis: 'short' })));
  const f2 = facts(); f2.correctionTargets.jeN = { je: { id: 'jeN', reference: 'JE-N', posting_date: '2026-08-05', status: 'posted', reverses_je_id: null }, lines: [{ account_number: '1020', debit_cents: 500, credit_cents: 0 }, { account_number: '1000', debit_cents: 0, credit_cents: 500 }] };
  assert.ok(/does not offset JE-A/.test(J.buildProposals(f2, [{ id: 'x', link_correction: { correcting_journal_entry_id: 'jeN', corrected_journal_entry_id: 'jeA' }, evidence: ev }]).exceptions.map((x) => x.text).join(' | ')));
});

check('writeCorrectionLink: one run_correction row citing run + item + reason, idempotent, never re-pointed', async () => {
  const rows = [];
  const sb = { from: (t) => { assert.strictEqual(t, 'journal_entry_corrections'); const f = {}; const q = {
    select() { return q; }, eq(k, v) { f[k] = v; return q; }, limit() { return Promise.resolve({ data: rows.filter((r) => r.correcting_je_id === f.correcting_je_id), error: null }); },
    insert(row) { return { select: () => { const r = { id: `link${rows.length + 1}`, ...row }; rows.push(r); return Promise.resolve({ data: [{ id: r.id }], error: null }); } }; } }; return q; } };
  const args = { community_id: 'c1', correcting_je_id: 'jeB', corrected_je_id: 'jeA', run: { id: 'run1' }, item: { id: 'fix-1', evidence: ev }, approver: 'owner' };
  const w1 = await J.writeCorrectionLink(sb, args);
  const w2 = await J.writeCorrectionLink(sb, args);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(w1.id, 'link1'); assert.strictEqual(w2.already, true);
  const r = rows[0];
  assert.deepStrictEqual([r.kind, r.original_je_id, r.corrected_je_id, r.correcting_je_id, r.accounting_run_id, r.run_item_id], ['run_correction', 'jeA', 'jeA', 'jeB', 'run1', 'fix-1']);
  assert.ok(r.reason.startsWith(ev.basis)); assert.ok(r.actor_name.length > 0);
  await assert.rejects(() => J.writeCorrectionLink(sb, { ...args, corrected_je_id: 'jeZ' }), /already recorded as correcting another entry/);
  assert.strictEqual(rows.length, 1);
});

check('before migration 588: correction and link items are refused before anything posts', () => {
  const f = facts({ correctionLogReady: false });
  const a = J.buildProposals(f, [corrItem()]);
  const b = J.buildProposals(f, [{ id: 'link-1', link_correction: { correcting_journal_entry_id: 'jeB', corrected_journal_entry_id: 'jeA' }, evidence: ev }]);
  for (const r of [a, b]) { assert.strictEqual(r.items.length, 0); assert.ok(/migration 588/.test(r.exceptions.map((e) => e.text).join(' '))); assert.strictEqual(r.exceptions[0].severity, 'blocking'); }
  assert.strictEqual(J.buildProposals(f, [corrItem({ corrects_journal_entry_id: undefined })]).exceptions.length, 0, 'an ordinary entry is unaffected');
});

check('postApproved writes the link only after the correction posts (and on a retry), and for link_correction items', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'accounting', 'journal_entry_runs.js'), 'utf8');
  const body = src.slice(src.indexOf('async function postApproved('));
  assert.ok(body.indexOf('P.postJournalEntry(') < body.indexOf('correcting_je_id: r.entry.id'), 'link written after posting, with the new entry id');
  assert.ok(/if \(it\.link_correction\)[\s\S]{0,300}writeCorrectionLink/.test(body));
  assert.ok(/if \(prior\.length\)[\s\S]{0,400}writeCorrectionLink/.test(body));
});

check('writers: run_correction rows only from journal_entry_runs; only it, correct_entry and rec_records (recorded links) insert the table', () => {
  const writers = []; const runKind = [];
  const root = path.join(__dirname, '..');
  const rel = (p) => path.relative(root, p).replace(/\\/g, '/');
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) {
    if (['node_modules', '.git', 'tests', 'migrations'].includes(f.name)) continue;
    const p = path.join(d, f.name);
    if (f.isDirectory()) walk(p);
    else if (/\.js$/.test(f.name)) {
      const s = fs.readFileSync(p, 'utf8');
      if (/from\(['"]journal_entry_corrections['"]\)\.(insert|update|upsert|delete)\(/.test(s)) writers.push(rel(p));
      if (/kind: 'run_correction'/.test(s)) runKind.push(rel(p));
    }
  } };
  walk(root);
  // rec_records writes only kind recorded_correction_link (a correction posted outside a run, mig 601).
  assert.deepStrictEqual(writers.sort(), ['lib/accounting/correct_entry.js', 'lib/accounting/journal_entry_runs.js', 'lib/banking/rec_records.js']);
  assert.deepStrictEqual(runKind, ['lib/accounting/journal_entry_runs.js']);
});

check('migration 588: extends 503 (no new table), kind run_correction, run FK, no UPDATE/DELETE grant', () => {
  const m = fs.readFileSync(path.join(__dirname, '..', 'migrations', '588_journal_entry_corrections.sql'), 'utf8');
  assert.ok(!/CREATE TABLE/i.test(m));
  assert.ok(/'run_correction'\)\);/.test(m));
  assert.ok(/REFERENCES accounting_runs\(id\) ON DELETE RESTRICT/.test(m));
  assert.ok(!/GRANT[^;]*(UPDATE|DELETE)[^;]*journal_entry_corrections/.test(m));
  assert.ok(/^BEGIN;/m.test(m) && /^COMMIT;/m.test(m));
});

(async () => {
  let pass = 0, fail = 0;
  for (const [n, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + n); } catch (e) { fail++; console.log('  ✗ ' + n + ' :: ' + e.message); } }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();

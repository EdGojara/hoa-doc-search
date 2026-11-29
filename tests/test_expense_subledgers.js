// tests/test_expense_subledgers.js — accrued and prepaid expense subsidiary ledgers (Ed 2026-11-29, migration 609)
// on SYNTHETIC fixtures (the repo is public). Offline: the pure rules, the writers' line rewriting, the cutoff
// proposals, the close controls and Kat's monitor finding. The database side is the 599 e2e (609 block).
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const X = require('../lib/accounting/expense_subledgers');
const EP = require('../lib/accounting/expense_postings');
const C = require('../lib/accounting/cutoff_adjustments');
const { _test: CT } = require('../lib/close/controls');
const MON = require('../lib/accounting/subledger_monitor');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

const A = (id, n, type, name, fund = 'f1') => ({ id, account_number: n, account_type: type, account_name: name, fund_id: fund, is_summary: false, is_active: true });
const coa = [A('acc', '2100', 'liability', 'Accrued Expenses'), A('pass', '2300', 'liability', 'Accrued Liabilities - Pass-through'), A('pre', '1410', 'asset', 'Prepaid Expenses'), A('pins', '1400', 'asset', 'Prepaid Insurance'),
  A('hpre', '2400', 'liability', 'Prepaid Assessments'), A('lawn', '5200', 'expense', 'Landscape'), A('ins', '5600', 'expense', 'Insurance'), A('cash', '1000', 'asset', 'Operating Cash'), A('ap', '2000', 'liability', 'Accounts Payable')];

console.log('accounts');
{
  const c = X.candidateAccounts(coa, { hpre: 'prepaid', ap: 'payable' }, new Set());
  const nums = c.map((a) => a.account_number).sort();
  check('accrued 2100 and prepaid 1400 / 1410 are expense subledgers; the 2300 pass-through and the homeowner 2400 are not', JSON.stringify(nums) === JSON.stringify(['1400', '1410', '2100']), JSON.stringify(nums));
  const c2 = X.candidateAccounts([A('am', '2110', 'liability', 'Accrued Expenses')], {}, new Set(['am']));
  check('an account carrying a homeowner role is never an expense subledger, even unregistered', c2.length === 0);
}

// ---- a ledger: a cutoff accrual of invoice INV1 and its reversal; a prepaid schedule with its expenditure and one
// recognition; a conversion opening prepaid balance equal to its schedules; an unsupported manual accrual.
let n = 0;
const line = (je, acct, net, ref, date, extra = {}) => ({ id: `l${++n}`, journal_entry_id: je, line_number: n, account_id: acct, fund_id: null, memo: null, vendor_id: null, net, posting_date: date,
  je: { id: je, reference: ref, posting_date: date, status: 'posted', source_module: extra.module || 'manual', source_reference: extra.src || null, reverses_je_id: extra.reverses || null, description: extra.desc || ref } });
const F = () => {
  n = 0;
  const lines = [
    line('jA', 'acc', -50000, 'JE-A', '2026-08-31', { src: 'cutoff:11111111-0000-4000-8000-000000000001:accrue' }),
    line('jR', 'acc', 50000, 'JE-R', '2026-09-01', { src: 'cutoff:11111111-0000-4000-8000-000000000001:reverse', reverses: 'jA' }),
    line('jP', 'pre', 120000, 'JE-P', '2026-08-15', { module: 'ap_invoice' }),
    line('jQ', 'pre', -40000, 'JE-Q', '2026-08-31', { module: 'recognition' }),
    line('jO', 'pins', 90000, 'CONV-OPEN', '2026-07-31', { module: 'opening_entry' }),
    line('jM', 'acc', -7000, 'JE-M', '2026-09-30', { desc: 'Accrue the porter' }),
  ];
  return { community_id: 'c', coa, accounts: X.candidateAccounts(coa, { hpre: 'prepaid' }), registryByAccount: {}, lines,
    siblings: [{ id: 's1', journal_entry_id: 'jA', account_id: 'lawn', debit_cents: 50000, credit_cents: 0 }, { id: 's2', journal_entry_id: 'jR', account_id: 'lawn', debit_cents: 0, credit_cents: 50000 }],
    details: [], items: [],
    schedules: [{ id: 'sP', description: 'Policy', status: 'active', schedule_type: 'prepaid_expense', recognize_amount_cents: 120000, balance_account_id: 'pre', source_journal_entry_id: 'jP', period_start: '2026-08-01', period_end: '2026-10-31', term_months: 3 },
      { id: 'sC1', description: 'Conv 1', status: 'active', schedule_type: 'prepaid_expense', recognize_amount_cents: 60000, balance_account_id: 'pins', source_type: 'conversion_balance' },
      { id: 'sC2', description: 'Conv 2', status: 'active', schedule_type: 'prepaid_expense', recognize_amount_cents: 30000, balance_account_id: 'pins', source_type: 'conversion_balance' }],
    postings: [{ id: 'rp1', schedule_id: 'sP', period_month: '2026-08-01', journal_entry_id: 'jQ', amount_cents: 40000, kind: 'recognition' }],
    periods: [], invoices: [{ id: '11111111-0000-4000-8000-000000000001', vendor_id: 'v1', vendor_invoice_number: 'INV1', service_period_start: '2026-08-01', service_period_end: '2026-08-31', posting_journal_entry_id: 'jX' }],
    vendorBills: [], vendors: [{ id: 'v1', name: 'Lawn Co' }], funds: [{ id: 'f1', fund_code: 'OPR' }] };
};

console.log('exact history links; everything else is an exception');
{
  const f = F(); const p = X.historyLinkPlan(f);
  const by = (ref) => p.links.filter((k) => k.reference === ref);
  check('the cutoff accrual opens an item from its invoice (vendor, expense account, service period, basis)', by('JE-A').length === 1 && by('JE-A')[0].new_item.vendor_id === 'v1' && by('JE-A')[0].new_item.expense_account_id === 'lawn'
    && by('JE-A')[0].new_item.service_period_start === '2026-08-01' && by('JE-A')[0].new_item.basis.method === 'invoice' && by('JE-A')[0].amount_cents === -50000);
  check('its reversal clears that item against the invoice', by('JE-R').length === 1 && by('JE-R')[0].kind === 'accrual_invoice' && by('JE-R')[0].item_key === by('JE-A')[0].new_item.key && by('JE-R')[0].ap_invoice_id === '11111111-0000-4000-8000-000000000001');
  check('the schedule\'s source entry is its expenditure; the recognition entry is its recognition', by('JE-P')[0].kind === 'prepaid_expenditure' && by('JE-P')[0].recognition_schedule_id === 'sP' && by('JE-Q')[0].kind === 'prepaid_recognition');
  check('a conversion opening balance equal to its schedules is split across them', by('CONV-OPEN').length === 2 && by('CONV-OPEN').reduce((t, k) => t + k.amount_cents, 0) === 90000);
  check('a manual accrual with no structured vendor / period / basis is an exception, never linked', p.exceptions.length === 1 && p.exceptions[0].reference === 'JE-M' && /no accrual item supports/.test(p.exceptions[0].why));
  const f2 = F(); f2.schedules = f2.schedules.filter((s) => s.id !== 'sC2');
  check('a conversion balance that does not equal its schedules is an exception (no partial link)', X.historyLinkPlan(f2).exceptions.some((e) => e.reference === 'CONV-OPEN'));
  const f3 = F(); f3.invoices = [];
  check('a cutoff accrual whose invoice is unknown is an exception', X.historyLinkPlan(f3).exceptions.some((e) => e.reference === 'JE-A'));
}

console.log('the invariant by account and fund, aging and stale');
{
  const f = F(); const plan = X.historyLinkPlan(f);
  const aug = X.invariant(f, '2026-08-31', { plan });
  check('with the exact links the accrued and prepaid ledgers tie the GL at 8/31', aug.accrued.ties && aug.prepaid.ties && aug.accrued.gl_cents === -50000 && aug.prepaid.gl_cents === 120000 - 40000 + 90000, JSON.stringify({ a: aug.accrued, p: aug.prepaid }));
  const sep = X.invariant(f, '2026-09-30', { plan });
  check('at 9/30 the unsupported manual accrual is the difference, named by entry', !sep.accrued.ties && sep.accrued.gl_cents - sep.accrued.subledger_cents === -7000 && sep.unsupported_lines.some((u) => u.reference === 'JE-M'));
  const it = aug.items[0];
  check('the item shows original, applications, open balance and age', it.original_cents === 50000 && it.open_cents === 50000 && it.applications.length === 1 && it.age_days === 0);
  check('cleared by its invoice on 9/1, the item is closed', sep.items.find((i) => i.vendor_id === 'v1').open_cents === 0);
  const s = aug.schedules.find((x) => x.id === 'sP');
  check('the schedule shows the original expenditure, recognized and unamortized', s.total_cents === 120000 && s.unamortized_cents === 80000 && s.postings.length === 2);
  check('the prepaid schedules do not change anything without the links (recorded detail only: nothing ties yet)', !X.invariant(f, '2026-08-31').prepaid.ties);
  // stale: an item still open long after its period, or after its bill was booked
  const g = F(); g.lines = g.lines.filter((l) => l.je.reference !== 'JE-R');
  const gp = X.historyLinkPlan(g);
  const late = X.invariant(g, '2026-12-31', { plan: gp });
  check('an accrual open 122 days after its service period is stale', late.stale_items.length === 1 && /open 122 days/.test(late.stale_items[0].stale_reason));
  g.vendorBills = [{ id: 'b9', vendor_id: 'v1', posting_journal_entry_id: 'jZ', status: 'approved', service_period_start: '2026-08-01', service_period_end: '2026-08-31', journal_entries: { posting_date: '2026-09-10', status: 'posted' } }];
  const settled = X.invariant(g, '2026-09-15', { plan: gp });
  check('an accrual still open after an invoice for the same vendor and period was booked is stale (settled, not cleared)', settled.stale_items.length === 1 && /invoice for the same vendor/.test(settled.stale_items[0].stale_reason));
  check('as of a date BEFORE that bill was booked, the accrual is not stale (the as-of date governs)', X.invariant(g, '2026-09-05', { plan: gp }).stale_items.length === 0);
  g.vendorBills = [{ ...g.vendorBills[0], status: 'voided', voided_at: '2026-09-12T15:00:00Z', journal_entries: { posting_date: '2026-09-10', status: 'voided', void_reversal_je_id: 'jV', void_reversal: { posting_date: '2026-09-12' } } }];
  check('a bill booked then voided settles the accrual only between its booking and its void', X.invariant(g, '2026-09-11', { plan: gp }).stale_items.length === 1 && X.invariant(g, '2026-09-15', { plan: gp }).stale_items.length === 0);
  check('billBookedAt: no posting entry read is never "booked"', !X.billBookedAt({ posting_journal_entry_id: 'x' }, '2026-12-31'));
  const dd = X.drilldown(f, 'acc', '2026-09-30', { plan });
  check('drill-down: the account\'s items, postings and the line without detail', dd.items.length === 1 && dd.postings.length === 3 && dd.unsupported_lines.length === 1 && dd.by_fund.length === 1);
}

console.log('a one-month cutoff deferral released by its reversal is not a draft to approve (PPD-02)');
{
  const f = F();
  f.lines = [line('jD', 'pre', 217487, 'JE-D', '2026-10-31', { src: 'cutoff:22222222-0000-4000-8000-000000000002:defer' }),
    line('jV', 'pre', -217487, 'JE-V', '2026-11-01', { src: 'cutoff:22222222-0000-4000-8000-000000000002:reverse-defer', reverses: 'jD' })];
  f.schedules = [{ id: 'sD', description: 'Pool November billed in October', status: 'draft', schedule_type: 'prepaid_expense', recognize_amount_cents: 217487, balance_account_id: 'pre', source_journal_entry_id: 'jD', source_type: 'manual', term_months: 1 }];
  f.postings = [];
  f.details = [{ journal_entry_line_id: f.lines[0].id, position: 'prepaid_expense', kind: 'prepaid_expenditure', recognition_schedule_id: 'sD', amount_cents: 217487 },
    { journal_entry_line_id: f.lines[1].id, position: 'prepaid_expense', kind: 'reversal', recognition_schedule_id: 'sD', amount_cents: -217487 }];
  const at = X.invariant(f, '2026-10-31'); const s1 = at.schedules.find((x) => x.id === 'sD');
  check('at the deferral month end the draft holds the balance but is released by its own reversal: no flag', s1.unamortized_cents === 217487 && !s1.flags.length && s1.released_by && s1.released_by[0].reference === 'JE-V', JSON.stringify(s1));
  f.details = f.details.slice(0, 1);
  const open = X.invariant(f, '2026-10-31').schedules.find((x) => x.id === 'sD');
  check('without a linked release the draft holding a balance is still flagged', open.flags.length === 1 && !open.released_by);
}

console.log('the invoice clears its accrual (never the expense twice)');
{
  const items = [{ id: 'it1', account_id: 'acc', vendor_id: 'v1', expense_account_id: 'lawn', service_period_start: '2026-08-01', service_period_end: '2026-08-31', open_cents: 50000 }];
  const r = EP.clearingLines({ lines: [{ account_id: 'lawn', debit_cents: 51000, credit_cents: 0, memo: 'Invoice 7', vendor_id: 'v1' }], items, invoice_id: 'inv7', service_period_start: '2026-08-01', service_period_end: '2026-08-31' });
  check('above the estimate: Dr accrued $500.00 (clearing the item) + Dr expense $10.00 difference', r.lines.length === 2 && r.lines[0].account_id === 'acc' && r.lines[0].debit_cents === 50000 && r.lines[0].accrual.kind === 'accrual_invoice' && r.lines[0].accrual.ap_invoice_id === 'inv7'
    && r.lines[1].account_id === 'lawn' && r.lines[1].debit_cents === 1000 && r.cleared[0].difference_cents === 1000);
  const lo = EP.clearingLines({ lines: [{ account_id: 'lawn', debit_cents: 48000, credit_cents: 0 }], items, invoice_id: 'inv7', service_period_start: '2026-08-01', service_period_end: '2026-08-31' });
  check('below the estimate: the item is cleared in full and the $20.00 difference is credited to expense', lo.lines[0].debit_cents === 50000 && lo.lines[1].credit_cents === 2000 && lo.lines.reduce((t, l) => t + l.debit_cents - l.credit_cents, 0) === 48000);
  const two = EP.clearingLines({ lines: [{ account_id: 'lawn', debit_cents: 50000, credit_cents: 0 }], items: [...items, { ...items[0], id: 'it2' }], invoice_id: 'inv7', service_period_start: '2026-08-01', service_period_end: '2026-08-31' });
  check('two possible accruals: nothing cleared, flagged for review (never a guess)', two.cleared.length === 0 && two.review.length === 1 && two.lines[0].account_id === 'lawn');
  const np = EP.clearingLines({ lines: [{ account_id: 'lawn', debit_cents: 50000, credit_cents: 0 }], items, invoice_id: 'inv7', invoice_date: '2026-09-05' });
  check('a bill with no service period is not matched (flagged)', np.cleared.length === 0 && np.review.length === 1);
  const other = EP.clearingLines({ lines: [{ account_id: 'ins', debit_cents: 50000, credit_cents: 0 }], items, invoice_id: 'inv7', service_period_start: '2026-08-01', service_period_end: '2026-08-31' });
  check('another expense account is not this accrual', other.cleared.length === 0 && !other.review.length);
}

(async () => {
  console.log('a prepaid line needs its schedule');
  {
    const sb = { from(t) { const b = { select() { return b; }, eq() { return b; }, in() { return b; }, limit() { return b; }, maybeSingle: async () => ({ data: { id: 'pre', account_number: '1410' }, error: null }),
      insert(row) { b._row = row; return b; }, single: async () => ({ data: { id: 'sNew', status: 'draft', ...b._row }, error: null }),
      then(res) { return Promise.resolve(t === 'gl_control_accounts' ? { data: [{ account_id: 'pre', position: 'prepaid_expense' }], error: null } : { data: [], error: null }).then(res); } }; return b; } };
    let e = null; try { await EP.invoiceExpenseLines(sb, { id: 'i', community_id: 'c', vendor_id: 'v', invoice_date: '2026-09-01' }, [{ account_id: 'pre', debit_cents: 120000, credit_cents: 0, recognition_account_id: 'ins' }]); } catch (x) { e = x; }
    check('a bill coded to a prepaid control account without its coverage period is refused', e && /prepaid_needs_coverage/.test(e.message));
    const ok = await EP.invoiceExpenseLines(sb, { id: 'i', community_id: 'c', vendor_id: 'v', invoice_date: '2026-09-01', service_period_start: '2026-09-01', service_period_end: '2027-08-31' }, [{ account_id: 'pre', debit_cents: 120000, credit_cents: 0, recognition_account_id: 'ins' }]);
    check('with its coverage, a draft schedule is recorded and the line names it', ok.lines[0].prepaid.schedule_id === 'sNew' && ok.schedules[0].term_months === 12 && ok.schedules[0].status === 'draft');
  }

  console.log('cutoff runs and Kat\'s estimates');
  {
    const bill = { id: 'b1', vendor_id: 'v1', vendor: 'Lawn Co', invoice_number: '77', invoice_date: '2026-10-03', service_period_start: '2026-09-01', service_period_end: '2026-09-30', total_cents: 60000, status: 'approved' };
    const accounts = [['2100', 'Accrued Expenses', 'liability'], ['5200', 'Landscape', 'expense'], ['5300', 'Pool', 'expense'], ['1410', 'Prepaid Expenses', 'asset'], ['2000', 'Accounts Payable', 'liability']].map(([account_number, account_name, account_type]) => ({ account_number, account_name, account_type, fund_code: 'OPR', is_active: true }));
    const base = { period: { period_start: '2026-09-01', period_end: '2026-09-30' }, accounts, already: new Set(), schedules_for: new Set(), prepaid_bills: [], late_bills: [bill],
      invoices: { b1: { original: { id: 'jo', reference: 'JE-O', posting_date: '2026-10-03', status: 'posted', lines: [{ account_number: '5200', account_type: 'expense', debit_cents: 40000, credit_cents: 0 }, { account_number: '5300', account_type: 'expense', debit_cents: 20000, credit_cents: 0 }, { account_number: '2000', account_type: 'liability', debit_cents: 0, credit_cents: 60000 }] } } } };
    const unreg = C.buildProposals(base);
    check('not yet a control account: the accrual and its reversal are unchanged (one accrued line each)', unreg.items[0].entries[0].lines.filter((l) => l.account_number === '2100').length === 1 && !unreg.items[0].entries[0].lines.some((l) => l.accrual_new));
    const reg = C.buildProposals({ ...base, registered_accrued: new Set(['2100']) });
    const acc = reg.items[0].entries[0]; const rev = reg.items[0].entries[1];
    check('a control account: one accrual item per expense account (vendor, account, service period, basis = the invoice)', acc.lines.filter((l) => l.accrual_new).length === 2 && acc.lines.find((l) => l.accrual_new && l.accrual_new.expense_account_number === '5200').credit_cents === 40000
      && acc.lines.every((l) => !l.accrual_new || (l.accrual_new.vendor_id === 'v1' && l.accrual_new.basis.method === 'invoice' && l.accrual_new.service_period_start === '2026-09-01')));
    check('...and the reversal clears each item against the bill; still balanced and mirrored', rev.lines.filter((l) => l.accrual_clear && l.accrual_clear.ap_invoice_id === 'b1').length === 2 && reg.items[0].verification.reversal_mirrors_accrual
      && [acc, rev].every((e) => e.lines.reduce((t, l) => t + l.debit_cents - l.credit_cents, 0) === 0));
    const miss = { ...base, late_bills: [], missing_expenses: [{ kind: 'MISSING', severity: 'BLOCK', vendor_id: 'v2', vendor: 'Pool Co', account_number: '5300', amount_cents: 0, expected_cents: 80000, basis: 'contract 1234abcd $800.00/month', resolution: 'accrual_needed' }] };
    const e1 = C.buildProposals(miss).items.find((i) => i.kind === 'estimate_accrual');
    check('a missing recurring expense (no bill, no draft) is accrued from its contract, with its basis; reversed on the 1st while not a control account', e1 && e1.amount_cents === 80000 && e1.evidence.basis.method === 'contract' && e1.entries.length === 2 && e1.entries[1].posting_date === '2026-10-01');
    const e2 = C.buildProposals({ ...miss, registered_accrued: new Set(['2100']) }).items.find((i) => i.kind === 'estimate_accrual');
    check('...a control account: it stays open as an accrual item until its invoice or draft clears it (no reversal)', e2.entries.length === 1 && e2.entries[0].lines.find((l) => l.accrual_new).accrual_new.basis.control === 'EXP-01');
    const e3 = C.buildProposals({ ...miss, missing_expenses: [{ ...miss.missing_expenses[0], severity: 'WARNING', expected_cents: 50000, amount_cents: 20000, basis: 'billed in 6 of the last 6 months, median $500.00' }] }).items.find((i) => i.kind === 'estimate_accrual');
    check('a history-based estimate accrues only what is not booked yet (median $500.00 less $200.00 booked)', e3.amount_cents === 30000 && e3.evidence.basis.method === 'history_median');
  }

  console.log('close controls and Kat\'s monitor');
  {
    const f = F(); const plan = X.historyLinkPlan(f);
    const L = { trial: { href: '/accounting.html?community_id=c&view=trial' } };
    const tr = CT.expenseSubledgerControls ? null : null;
    const ctl = require('../lib/close/controls');
    const exp = { invariant: X.invariant(f, '2026-09-30'), exceptions: plan.exceptions, exact_links: plan.links.length, summary: '' };
    const rs = ctl.evaluateClose({ community: { id: 'c' }, facts: { period_end: '2026-09-30', trial: {}, entries: [] }, expense_subledgers: exp }).results.filter((r) => /^(ACC|PPD)-/.test(r.code));
    check('not yet control accounts: the untied ledgers are a transition WARNING naming what is unsupported (never a pass)', rs.find((r) => r.code === 'ACC-01').status === 'WARNING' && rs.find((r) => r.code === 'PPD-01').status === 'WARNING' && /without subsidiary detail/.test(rs.find((r) => r.code === 'ACC-01').explanation), JSON.stringify(rs.map((r) => [r.code, r.status])));
    check('the exceptions are listed for Kat (ACC-03), never plugged', rs.find((r) => r.code === 'ACC-03') && /never plug/.test(rs.find((r) => r.code === 'ACC-03').action));
    const g = F(); g.accounts = g.accounts.map((a) => ({ ...a, registered: true }));
    const regInv = X.invariant(g, '2026-09-30');
    const rs2 = ctl.evaluateClose({ community: { id: 'c' }, facts: { period_end: '2026-09-30', trial: {}, entries: [] }, expense_subledgers: { invariant: regInv, exceptions: [], exact_links: 0 } }).results.filter((r) => /^(ACC|PPD)-01$/.test(r.code));
    check('registered control accounts out of tie are a BLOCK', rs2.every((r) => r.status === 'BLOCK'));
    check('Kat\'s monitor: a registered account out of tie is a critical finding; an unregistered one is not', MON.expenseFinding(regInv).bad && !MON.expenseFinding(X.invariant(f, '2026-09-30')).bad);
    const tied = X.invariant(f, '2026-08-31', { plan });
    check('a tie is a PASS', ctl.evaluateClose({ community: { id: 'c' }, facts: { period_end: '2026-08-31', trial: {}, entries: [] }, expense_subledgers: { invariant: tied, exceptions: [], exact_links: 0 } }).results.filter((r) => /^(ACC|PPD)-01$/.test(r.code)).every((r) => r.status === 'PASS'));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

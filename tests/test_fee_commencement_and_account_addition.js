// tests/test_fee_commencement_and_account_addition.js (Ed 2026-11-29). Offline, synthetic fixtures.
//   1. an owner-approved account addition of ANY type in a journal-entry run (restricted: owner approval only)
//   2. the management-fee commencement trigger (no fees before the date, none while it is unset)
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const fs = require('fs');
const J = require('../lib/accounting/journal_entry_runs');
const ST = require('../lib/authorization/standing');
const FC = require('../lib/billing/fee_commencement');
const RE = require('../lib/close/recurring_expense');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

console.log('1. account additions in a journal-entry run');
const facts = { community_id: 'c', cutover_date: null, accounts: { 2110: { id: 'a2110', account_number: '2110', account_name: 'Prepaid Assessments', account_type: 'liability', is_active: true } }, posted_refs: new Set(), control: { a2110: 'prepaid' }, controlInstalled: true, funds: { OPR: 'f1' } };
const add = { id: 'add-2205', label: 'Add GL 2205', add_account: { account_number: '2205', account_name: 'Unearned Income', account_type: 'liability', normal_balance: 'credit', fund_code: 'OPR', bs_role: 'deferred' }, evidence: { basis: 'the owner approved a deferred-revenue account', source: 'owner chat' } };
const reclass = { id: 'rcl', posting_date: '2026-06-30', description: 'Reclassify unearned income', evidence: { basis: 'unearned share of a paid assessment is deferred revenue', source: 'JE-1' },
  lines: [{ account_number: '2110', debit_cents: 10000, credit_cents: 0, corrects_line_id: 'L1' }, { account_number: '2205', debit_cents: 0, credit_cents: 10000 }] };
const r = J.buildProposals(facts, [add, reclass]);
check('an addition of any type (here a liability) becomes a proposal the owner approves', !r.exceptions.length && r.additions.length === 1 && r.additions[0].account_type === 'liability' && r.additions[0].normal_balance === 'credit' && /never standing authority/.test(r.additions[0].text), JSON.stringify(r.exceptions));
check('the run\'s entry may use the account the run adds', r.items.length === 1 && r.items[0].entries[0].lines.some((l) => l.account_number === '2205'));
check('without the addition, the same entry is refused (the account does not exist)', /2205 does not exist/.test(JSON.stringify(J.buildProposals(facts, [reclass]).exceptions)));
for (const t of ['asset', 'equity', 'revenue', 'expense']) check(`a ${t} account can be added`, !J.buildProposals(facts, [{ ...add, id: `a-${t}`, add_account: { ...add.add_account, account_number: '9' + t.length + '00', account_type: t, normal_balance: undefined, bs_role: undefined } }]).exceptions.length);
const refused = (o, re) => re.test(JSON.stringify(J.buildProposals(facts, [{ ...add, add_account: { ...add.add_account, ...o } }]).exceptions));
check('an unknown account type is refused', refused({ account_type: 'stuff' }, /not one of/));
check('a normal balance against the type is refused unless marked contra', refused({ normal_balance: 'debit' }, /contra/) && !J.buildProposals(facts, [{ ...add, add_account: { ...add.add_account, normal_balance: 'debit', contra: true } }]).exceptions.length);
check('a fund that does not exist is refused', refused({ fund_code: 'XYZ' }, /fund XYZ/));
check('an existing account number of another kind is never changed', refused({ account_number: '2110' }, /already exists/));
check('an addition needs its evidence', /evidence/.test(JSON.stringify(J.buildProposals(facts, [{ ...add, evidence: {} }]).exceptions)));
const units = ST.runUnits({ process: 'journal_entry', preview: r });
check('the addition is the restricted class chart_of_accounts_change (always the owner, never standing authority)', units.find((u) => u.id === 'add-2205').cls === 'chart_of_accounts_change' && ST.RULES.isRestricted('chart_of_accounts_change'));
const d = ST.RULES.decide({ authority: { id: 'x', action_class: 'journal_entry', executes: true }, classes: units.map((u) => u.cls), covered: () => true });
check('standing authority escalates a run that adds an account', d.decision === 'escalate' && d.reasons[0].code === 'restricted_class');
const src = fs.readFileSync(require.resolve('../lib/accounting/journal_entry_runs'), 'utf8');
check('posting refuses an addition unless the owner\'s recorded approval (in-app, owner authorization, owner grant) executes it', /\['in_app', 'owner_authorization', 'owner_grant'\]\.includes\(approval\.channel\)/.test(src) && /never standing authority'\), \{ code: 'approval_required' \}/.test(src));

console.log('2. management-fee commencement');
const rec = { rule: 'first closing to an individual homeowner', first_homeowner_closing_date: null };
check('a community with no trigger is not gated', FC.feesForPeriod(FC.commencement({}), '2026-12-01', '2026-12-31').factor === 1);
const unset = FC.commencement({ management_fee_trigger: rec });
check('while the date is unset: no fees at all', unset.gated && !FC.feesForPeriod(unset, '2026-12-01', '2026-12-31').allowed && /not commenced/.test(FC.feesForPeriod(unset, '2026-12-01', '2026-12-31').reason));
const on = FC.commencement({ management_fee_trigger: { ...rec, fees_commence_on: '2027-03-11' } });
check('a period ending before the date: nothing', !FC.feesForPeriod(on, '2027-02-01', '2027-02-28').allowed);
const mar = FC.feesForPeriod(on, '2027-03-01', '2027-03-31');
check('the month containing the date: the days from the date on (21 of 31)', mar.allowed && mar.partial && Math.abs(mar.factor - 21 / 31) < 1e-9);
check('a month after the date: in full', FC.feesForPeriod(on, '2027-04-01', '2027-04-30').factor === 1);
check('the recorded first_homeowner_closing_date is honored when no fees_commence_on', FC.commencement({ management_fee_trigger: { ...rec, first_homeowner_closing_date: '2027-05-02' } }).fees_commence_on === '2027-05-02');
const lines = [{ description: 'Base fee', qty: 1, unit_price: 300, amount: 300 }, { description: 'Technology fee', qty: 1, unit_price: 100, amount: 100 }];
check('no lines before commencement; prorated lines in the commencement month', FC.applyToLines(lines, FC.feesForPeriod(unset, '2026-12-01', '2026-12-31')).lines.length === 0
  && FC.applyToLines(lines, mar).lines[0].amount === Math.round(300 * 21 / 31 * 100) / 100);
check('a builder or entity buyer is not an individual homeowner; a person is', !FC.isIndividual('DRB Group Texas LLC') && !FC.isIndividual('Perry Homes') && FC.isIndividual('Jordan and Casey Rivera') && !FC.isIndividual(''));
const bill = fs.readFileSync(require.resolve('../api/billing'), 'utf8'); const ap = fs.readFileSync(require.resolve('../lib/billing/post_fee_to_ap'), 'utf8');
check('the billing run honors it: the fixed invoice is refused (409), never zero-billed, and auto-generation skips it', /management_fees_not_commenced/.test(bill) && /if \(!gate\.allowed\) return \{ notCommenced: true/.test(bill) && /if \(!gate\.allowed\) return \[\];/.test(bill));
check('a management-fee invoice before commencement never reaches the association\'s AP', /reason: 'management_fees_not_commenced'/.test(ap));
// Kat's recurring-expense review: a contracted Bedrock fee is not "missing" before commencement
const base = { period_start: '2026-12-01', period_end: '2026-12-31', lines: [], vendors: { b: 'Bedrock Association Management' }, open_invoices: [], bank_drafts: [], accruals: { entries: [], releases: [] },
  contracts: [{ id: 'k1', vendor_id: 'b', status: 'active', effective_date: '2025-07-01', auto_renews: true, periodic_amount: 400, periodic_frequency: 'monthly' }] };
const before = RE.analyzeRecurringExpenses(base);
const gated = RE.analyzeRecurringExpenses({ ...base, fees_not_commenced_vendor_ids: ['b'], fee_commencement_reason: 'no commencement date' });
check('without the gate a contracted Bedrock fee is MISSING (Kat would accrue it)', before.findings.some((f) => f.kind === 'MISSING' && f.vendor_id === 'b'), JSON.stringify(before.findings));
check('before commencement it is never missing (nothing accrued)', !gated.findings.some((f) => f.kind === 'MISSING'));
const booked = RE.analyzeRecurringExpenses({ ...base, fees_not_commenced_vendor_ids: ['b'], lines: [{ id: 'l1', je_id: 'j1', reference: 'JE-9', posting_date: '2026-12-05', vendor_id: 'b', account_number: '6100', account_name: 'Management Fees', amount_cents: 40000, source_module: 'ap_invoice', status: 'posted' }] });
check('a fee booked before commencement is reported to be reversed', booked.findings.some((f) => f.vendor_id === 'b' && /have not commenced/.test(f.text)), JSON.stringify(booked.findings.map((f) => f.text)));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

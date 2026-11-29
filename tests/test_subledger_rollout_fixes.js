// tests/test_subledger_rollout_fixes.js — defects from Kat's subledger rollout after 609 (2026-11-29). Offline.
//   4. a conversion owner with no tenure record ('vantaca:<account>') is linked without an invalid tenure id, and
//      the invariant reads its owner from the owner row
//   6. the correction of a conversion neutralization of an entry that never had lines: the exact mirror, dated
//      the neutralization's date, each control line naming the line it corrects; anything else is refused
// (1 is the 599 e2e 612 block + scripts/check_definer_writers.js; 2 is test_ap_as_of; 3 and 5 test_expense_subledgers.)
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const SC = require('../lib/accounting/subledger_control');
const NC = require('../lib/accounting/neutralization_corrections');
const J = require('../lib/accounting/journal_entry_runs');
const DW = require('../scripts/check_definer_writers');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

(async () => {
  console.log('4. conversion owners without a tenure record');
  const T = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  check('a tenure id is sent as is', SC.linkPayload({ tenure_id: T, amount_cents: 1 }).tenure_id === T);
  check('a conversion owner key is never sent as a tenure id (the database takes the owner row\'s)', SC.linkPayload({ tenure_id: 'vantaca:10516917', amount_cents: 1 }).tenure_id === null);
  check('the rest of the link is unchanged', SC.linkPayload({ tenure_id: 'vantaca:1', journal_entry_line_id: 'l', homeowner_transaction_id: 'h', amount_cents: 5, kind: 'history_link' }).homeowner_transaction_id === 'h');
  const facts = {
    registry: { byAccount: { ar: 'receivable', pp: 'prepaid' }, byPosition: { receivable: 'ar', prepaid: 'pp' }, numbers: { receivable: '1300', prepaid: '2400' } },
    tenures: [], rows: [{ id: 'r1', owner: 'vantaca:10516917', property_id: null, tenure_id: null, transaction_date: '2026-07-31', amount_cents: 5000, due_date: null }],
    lines: [{ id: 'l1', account_id: 'ar', net: 5000, posting_date: '2026-07-31', je: { reference: 'CONV-OPEN' } }],
    details: [{ journal_entry_line_id: 'l1', position: 'receivable', tenure_id: null, homeowner_transaction_id: 'r1', amount_cents: 5000, kind: 'history_link' }],
  };
  const r = await SC.invariant(null, 'c', '2026-08-31', { facts, apInvoices: false });
  check('a recorded link with no tenure belongs to its owner row\'s owner: no owner-level difference, nothing unsupported', !r.owner_exceptions.some((e) => e.owner_difference_cents) && !r.unsupported_lines.length && r.ar.ties, JSON.stringify({ ex: r.owner_exceptions, ar: r.ar }));

  console.log('6. neutralization of an entry that never had lines');
  const neut = { id: 'n1', reference: 'CONV-LPF-20260731-NEUT-JE-2026-00171', posting_date: '2026-07-28' };
  const original = { id: 'o1', reference: 'JE-2026-00171', posting_date: '2026-07-28', total_debits_cents: 27525 };
  const nl = [{ id: 'x1', account_number: '5205', debit_cents: 0, credit_cents: 11075 }, { id: 'x2', account_number: '5205', debit_cents: 11075, credit_cents: 0 }, { id: 'x3', account_number: '5205', debit_cents: 0, credit_cents: 4475 },
    { id: 'x4', account_number: '5890', debit_cents: 0, credit_cents: 2975 }, { id: 'x5', account_number: '5205', debit_cents: 0, credit_cents: 9000 }, { id: 'x6', account_number: '2000', debit_cents: 16450, credit_cents: 0, control: true }];
  const it = NC.correctionItem({ neut, original, lines: nl });
  check('the correction is dated the neutralization\'s date and names the entry it corrects', it.posting_date === '2026-07-28' && it.corrects_journal_entry_id === 'n1');
  check('it reverses every line: Cr AP 164.50 (naming the AP line it corrects), Dr 5205 and 5890', it.lines.find((l) => l.account_number === '2000').credit_cents === 16450 && it.lines.find((l) => l.account_number === '2000').corrects_line_id === 'x6'
    && it.lines.filter((l) => l.account_number === '5890')[0].debit_cents === 2975 && it.lines.filter((l) => !l.corrects_line_id).every((l) => l.account_number !== '2000'));
  check('the evidence says why: the entry had no lines, the neutralization reversed lines the GL never had', /has no journal lines/.test(it.evidence.basis) && it.evidence.source === 'journal_entry:n1');
  const facts6 = { community_id: 'c', cutover_date: '2026-08-01', accounts: { 2000: { id: 'ap', is_active: true }, 5205: { id: 'e1', is_active: true }, 5890: { id: 'e2', is_active: true } }, posted_refs: new Set(), control: { ap: 'payable' }, controlInstalled: true,
    correctionLogReady: true, correctionTargets: { n1: { je: { ...neut, status: 'posted' }, lines: nl.map(({ control, ...l }) => l), neutralizes_lineless: true } } };
  const ok = J.buildProposals(facts6, [it]);
  check('Kat\'s run accepts it before the cutover: the exact mirror of a lineless neutralization, linked to it', !ok.exceptions.length && ok.items.length === 1 && ok.items[0].corrects && ok.items[0].corrects.reference === neut.reference, JSON.stringify(ok.exceptions));
  const off = JSON.parse(JSON.stringify(it)); off.lines[2].debit_cents -= 100; off.lines.find((l) => l.account_number === '5890').debit_cents += 100;   // 1.00 moved from 5205 to 5890
  check('an entry that does not mirror the neutralization account by account is refused before the cutover', /before the GL cutover/.test(JSON.stringify(J.buildProposals(facts6, [off]).exceptions)));
  const nolink = JSON.parse(JSON.stringify(it)); delete nolink.lines.find((l) => l.account_number === '2000').corrects_line_id;
  check('an AP line that does not name the line it corrects is refused', J.buildProposals(facts6, [nolink]).exceptions.length > 0);
  const moved = { ...it, posting_date: '2026-07-31' };
  check('dated other than the neutralization\'s own date: refused before the cutover', /before the GL cutover/.test(JSON.stringify(J.buildProposals(facts6, [moved]).exceptions)));
  const notLineless = { ...facts6, correctionTargets: { n1: { ...facts6.correctionTargets.n1, neutralizes_lineless: false } } };
  check('a neutralization of an entry that HAD lines is not this correction (refused before the cutover)', /before the GL cutover/.test(JSON.stringify(J.buildProposals(notLineless, [it]).exceptions)));
  const ppt = J.buildProposals({ ...facts6, cutover_date: '2026-07-01' }, [{ ...it, posting_date: '2026-08-01', prior_period_through: '2026-07-31' }]);
  check('a run entry can carry prior_period_through (dated after the posting it precedes)', ppt.items[0] && ppt.items[0].entries[0].prior_period_through === '2026-07-31', JSON.stringify(ppt.exceptions));
  check('prior_period_through on or after the posting date is refused', /prior_period_through/.test(JSON.stringify(J.buildProposals({ ...facts6, cutover_date: '2026-07-01' }, [{ ...it, posting_date: '2026-08-01', prior_period_through: '2026-08-01' }]).exceptions)));

  console.log('1. engine-table writers run as their owner');
  const bad = DW.scan([{ name: '900_x.sql', sql: "CREATE OR REPLACE FUNCTION f_x(p jsonb) RETURNS void LANGUAGE plpgsql AS $fn$ BEGIN INSERT INTO gl_subledger_details (id) VALUES (gen_random_uuid()); END $fn$;" }]);
  check('a writer of gl_subledger_details without SECURITY DEFINER fails the check', bad.length === 1 && bad[0].name === 'f_x');
  const fixed = DW.scan([{ name: '900_x.sql', sql: "CREATE OR REPLACE FUNCTION f_x(p jsonb) RETURNS void LANGUAGE plpgsql AS $fn$ BEGIN INSERT INTO gl_subledger_details (id) VALUES (gen_random_uuid()); END $fn$;" }, { name: '901_y.sql', sql: 'ALTER FUNCTION f_x(jsonb) SECURITY DEFINER;' }]);
  check('a later ALTER FUNCTION ... SECURITY DEFINER satisfies it', fixed.length === 0);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

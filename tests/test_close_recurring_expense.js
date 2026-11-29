// tests/test_close_recurring_expense.js  (Ed 2026-11-28: recurring expense completeness)
// EXP-01 / EXP-02 in the month-end close, on SYNTHETIC fixtures only (the repo is public):
// missing (open bill / bank draft / accrual), duplicates (email vs AP path, void-and-replace,
// same service period across months), fluctuation against contract and magnitude-aware
// history, miscoding by the vendor's dominant account AT THIS AMOUNT, wrong period,
// unreleased accruals, multi-month allocation; superseded history as baseline only; no
// record citing itself; vendor attribution; the read path end to end on a fake database.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const RX = require('../lib/close/recurring_expense');
const { evaluateClose, _test: CT } = require('../lib/close/controls');
const { vendorSearchTerms } = require('../lib/accounting/gl_classifier');

let pass = 0; let fail = 0;
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`); } };

// ------------------------------------------------------------------ synthetic fixture
const V = { LAND: 'v-land', POOL: 'v-pool', POWER: 'v-power', SEC: 'v-sec', STAR: 'v-star', PORTER: 'v-porter', SWIM: 'v-swim', INS: 'v-ins', GATE: 'v-gate', ALARM: 'v-alarm' };
const VENDORS = { [V.LAND]: 'Greenway Landscaping LLC', [V.POOL]: 'Bluewater Pools', [V.POWER]: 'Volt Electric Co', [V.SEC]: 'Shield Security Inc', [V.STAR]: 'Star Guard Patrol',
  [V.PORTER]: 'Porter Services', [V.SWIM]: 'Splash Pros', [V.INS]: 'Harbor Insurance', [V.GATE]: 'Gatekeeper Systems', [V.ALARM]: 'Alarm Watch' };
const NAMES = { 5115: 'Electricity', 5200: 'Landscape Maintenance', 5250: 'Security Patrol', 5300: 'Pool Management', 5370: 'Splash Pad Repairs', 5600: 'Insurance', 5770: 'Gate Access', 5857: 'Porter', 5900: 'Miscellaneous' };
const HIST = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'];
const POWER = [120000, 145000, 98000, 160000, 110000, 135000, 150000, 125000, 140000, 130000];
let seq = 0;
const L = (o) => {
  seq += 1;
  return { id: `l${seq}`, je_id: o.je || `je${seq}`, reference: o.ref || `JE-${String(seq).padStart(5, '0')}`, posting_date: o.date, status: o.status || 'posted',
    void_reversal_je_id: o.void_rev || null, reverses_je_id: o.reverses || null, source_module: o.module || 'ap_invoice', source_reference: o.sref || null,
    account_number: String(o.acct), account_name: NAMES[o.acct] || null, amount_cents: o.cents, memo: o.memo || null, description: o.desc || null,
    vendor_id: o.vendor === undefined ? null : o.vendor, ap_invoice_id: o.inv || null, invoice_number: o.invno || null,
    service_period_start: o.period ? o.period[0] : null, service_period_end: o.period ? o.period[1] : null, intake_method: o.intake || null };
};
const contracts = () => [
  { id: 'c-land-0001', vendor_id: V.LAND, status: 'active', effective_date: '2025-01-01', end_date: '2027-12-31', auto_renews: false, periodic_amount: 5000, periodic_frequency: 'monthly', rate_schedule: [], one_time_fees: [], escalator_kind: 'none', forecast_account_number: '5200' },
  { id: 'c-sec-00001', vendor_id: V.SEC, status: 'active', effective_date: '2026-10-01', end_date: '2027-09-30', auto_renews: true, periodic_amount: 16000, periodic_frequency: 'monthly', rate_schedule: [], one_time_fees: [], escalator_kind: 'cap_pct', escalator_pct: 3, forecast_account_number: '5250' },
  { id: 'c-star-0001', vendor_id: V.STAR, status: 'expired', effective_date: '2024-10-01', end_date: '2026-09-30', auto_renews: false, periodic_amount: 15000, periodic_frequency: 'monthly', rate_schedule: [], one_time_fees: [], escalator_kind: 'none', forecast_account_number: '5250' },
];
function base() {
  seq = 0;
  const lines = [];
  HIST.forEach((m, i) => {
    lines.push(L({ date: `${m}-05`, acct: 5200, cents: 500000, vendor: V.LAND, inv: `inv-land-${m}`, period: [`${m}-01`, `${m}-28`] }));
    lines.push(L({ date: `${m}-10`, acct: 5300, cents: 80000, vendor: V.POOL }));
    lines.push(L({ date: `${m}-20`, acct: 5115, cents: POWER[i], vendor: V.POWER }));
    lines.push(L({ date: `${m}-08`, acct: 5857, cents: 100000, vendor: V.PORTER, module: 'bank_reconciliation', memo: 'Porter pay' }));
    lines.push(L({ date: `${m}-22`, acct: 5857, cents: 100000, vendor: V.PORTER, module: 'bank_reconciliation', memo: 'Porter pay' }));
    if (m <= '2026-09') lines.push(L({ date: `${m}-15`, acct: 5250, cents: 1500000, vendor: V.STAR }));
  });
  lines.push(L({ date: '2026-10-15', acct: 5250, cents: 1600000, vendor: V.SEC }));
  // November (the close month)
  lines.push(L({ date: '2026-11-05', acct: 5200, cents: 500000, vendor: V.LAND, inv: 'inv-land-nov', invno: 'GL-1101', period: ['2026-11-01', '2026-11-30'] }));
  lines.push(L({ date: '2026-11-10', acct: 5300, cents: 80000, vendor: V.POOL }));
  lines.push(L({ date: '2026-11-20', acct: 5115, cents: 132000, vendor: V.POWER, inv: 'inv-pow-nov', invno: 'VE-77', period: ['2026-10-15', '2026-11-14'], intake: 'mail_scan' }));
  lines.push(L({ date: '2026-11-15', acct: 5250, cents: 1600000, vendor: V.SEC }));
  lines.push(L({ date: '2026-11-07', acct: 5857, cents: 100000, vendor: V.PORTER, module: 'bank_reconciliation', memo: 'Porter pay' }));
  lines.push(L({ date: '2026-11-21', acct: 5857, cents: 100000, vendor: V.PORTER, module: 'bank_reconciliation', memo: 'Porter pay' }));
  return { period_start: '2026-11-01', period_end: '2026-11-30', lines, vendors: { ...VENDORS }, contracts: contracts(), open_invoices: [], bank_drafts: [], accruals: { entries: [], releases: [] }, deferred_invoice_ids: [], deferred_je_ids: [] };
}
const run = (facts) => RX.analyzeRecurringExpenses(facts);
const kinds = (r, k) => r.findings.filter((x) => x.kind === k);
const drop = (facts, pred) => ({ ...facts, lines: facts.lines.filter((l) => !pred(l)) });
const nov = (l) => l.posting_date >= '2026-11-01';
const L1 = { trial: {}, je: {}, bills: {} };
const exp = (facts) => CT.expenseControls(facts, { period_end: facts.period_end || '2026-11-30' }, L1);
const by = (rs, code) => rs.find((r) => r.code === code) || {};

console.log('a conversion re-post nets against the void reversal of its original (not a duplicate)');
{
  const ORIG = '57171f83-0000-4000-8000-000000000121';
  const withPair = (rev) => { const f = base(); f.lines.push(
    L({ date: '2026-11-01', acct: 5900, cents: 10000, vendor: V.GATE, module: 'manual', ref: 'CONV-X-20260731-REPOST-JE-2026-00121', sref: ORIG, period: ['2026-11-01', '2026-11-30'] }),
    L({ date: '2026-11-01', acct: 5900, cents: 10000, vendor: V.GATE, inv: 'inv-gate-nov', period: ['2026-11-01', '2026-11-30'] }));
    if (rev) f.lines.push(L({ date: '2026-11-30', acct: 5900, cents: -10000, vendor: V.GATE, module: 'reversal', reverses: ORIG, sref: ORIG }));
    return f; };
  check('without the reversal, the re-post and the bill ARE a duplicate', kinds(run(withPair(false)), 'DUPLICATE').length === 1);
  const r = run(withPair(true));
  check('with the void reversal of the original in the month, no duplicate', kinds(r, 'DUPLICATE').length === 0, JSON.stringify(kinds(r, 'DUPLICATE').map((x) => x.text)));
  const notRepost = withPair(true); notRepost.lines.find((l) => /REPOST/.test(l.reference)).reference = 'JE-2026-00999';
  check('an ordinary entry that merely names the same source is not netted (the re-post reference is required)', kinds(run(notRepost), 'DUPLICATE').length === 1);
}

console.log('a clean month');
{
  const r = run(base());
  check('every contracted and recurring line agrees: no findings', r.findings.length === 0, JSON.stringify(r.findings.map((x) => [x.kind, x.vendor, x.text])));
  const cs = exp(base());
  check('EXP-01 and EXP-02 PASS and say what was reviewed', by(cs, 'EXP-01').status === 'PASS' && by(cs, 'EXP-02').status === 'PASS' && /reviewed against 2 contracts and 10 months of history/.test(by(cs, 'EXP-01').explanation), by(cs, 'EXP-01').explanation);
  check('weekly porter pay ($1,000 twice a month, every month) is not a duplicate', kinds(r, 'DUPLICATE').length === 0);
  check('a vendor whose contract ended (Star Guard, 9/30) is not expected in November', !r.findings.some((x) => x.vendor_id === V.STAR));
  check('deterministic: the same facts give identical findings', JSON.stringify(run(base())) === JSON.stringify(r));
}

console.log('MISSING');
{
  const f = drop(base(), (l) => nov(l) && l.vendor_id === V.LAND);
  const m = kinds(run(f), 'MISSING')[0] || {};
  check('a contracted expense absent from the month is MISSING and BLOCKs, expecting the contract amount', m.severity === 'BLOCK' && m.expected_cents === 500000 && m.resolution === 'accrual_needed' && /contract c-land-0/.test(m.text), JSON.stringify(m));
  check('with no bill and no draft it says to accrue the estimate dated the month end', /accrue an estimated \$5,000\.00 dated 2026-11-30/.test(m.text));
  const c = by(exp(f), 'EXP-01');
  check('EXP-01 BLOCK with the expected amount', c.status === 'BLOCK' && c.amount_cents === 500000 && /Missing: Greenway Landscaping LLC is under contract/.test(c.explanation));
  const withBill = { ...f, open_invoices: [{ id: 'inv-open', vendor_id: V.LAND, invoice_number: 'GL-1101', invoice_date: '2026-11-28', service_period_start: '2026-11-01', service_period_end: '2026-11-30', total_cents: 500000, status: 'pending_approval', posting_date: null }] };
  const mb = kinds(run(withBill), 'MISSING')[0] || {};
  check('an unbooked AP invoice for the month is named: "open AP invoice"', mb.resolution === 'open_ap_invoice' && /#GL-1101 \$5,000\.00 \(pending_approval\)/.test(mb.text) && mb.refs[0] === 'inv-open');
  const booked = { ...f, open_invoices: [{ ...withBill.open_invoices[0], posting_date: '2026-12-03', status: 'approved' }] };
  check('a bill booked after the month end still counts as missing from the month', (kinds(run(booked), 'MISSING')[0] || {}).resolution === 'open_ap_invoice' && /booked 2026-12-03/.test(kinds(run(booked), 'MISSING')[0].text));
  const withDraft = { ...f, bank_drafts: [{ id: 'bt-1', posting_date: '2026-11-09', amount_cents: -500000, description: 'GREENWAY LANDSCAPING ACH', vendor_id: V.LAND }] };
  const md = kinds(run(withDraft), 'MISSING')[0] || {};
  check('a bank draft with no expense booked is named: "bank draft without expense"', md.resolution === 'bank_draft_without_expense' && /2026-11-09 \$5,000\.00/.test(md.text));
  const h = kinds(run(drop(base(), (l) => nov(l) && l.vendor_id === V.POOL)), 'MISSING')[0] || {};
  check('a monthly vendor with no contract missing from the month is a WARNING (history basis named)', h.severity === 'WARNING' && h.expected_cents === 80000 && /billed in 10 of the last 10 months, median \$800\.00/.test(h.basis));
  check('...and EXP-01 is a WARNING, not a BLOCK', by(exp(drop(base(), (l) => nov(l) && l.vendor_id === V.POOL)), 'EXP-01').status === 'WARNING');
  const sup = base(); sup.lines = sup.lines.map((l) => (nov(l) && l.vendor_id === V.LAND ? { ...l, status: 'superseded' } : l));
  check('a superseded entry dated in the close month never satisfies the month (still MISSING)', kinds(run(sup), 'MISSING').some((x) => x.vendor_id === V.LAND));
  const rec = base();
  rec.vendors['v-sec-bills'] = 'Shield Security - South Region';
  rec.lines = rec.lines.map((l) => (l.vendor_id === V.SEC ? { ...l, vendor_id: 'v-sec-bills' } : l));
  check('a contract under one vendor record and bills under another ("Shield Security Inc" / "Shield Security - South Region") is one vendor: not MISSING',
    !run(rec).findings.length && RX.canonicalVendorMap(rec.vendors)['v-sec-bills'] === RX.canonicalVendorMap(rec.vendors)[V.SEC], JSON.stringify(run(rec).findings.map((x) => x.text)));
  check('vendor records are never merged on one shared word', RX.canonicalVendorMap({ a: 'Gexa Energy', b: 'Gexa Solar', c: 'Gexa' }).b === 'b' && RX.canonicalVendorMap({ a: 'Gexa Energy', b: 'Gexa Solar', c: 'Gexa' }).c === 'c');
  const repl = base();
  repl.contracts.push({ id: 'c-pool-new', vendor_id: 'v-pool-2', status: 'active', effective_date: '2026-10-01', end_date: '2027-09-30', auto_renews: false, periodic_amount: 900, periodic_frequency: 'monthly', rate_schedule: [], one_time_fees: [], escalator_kind: 'none', forecast_account_number: '5300' });
  repl.vendors['v-pool-2'] = 'Crystal Clear Aquatics';
  repl.lines = repl.lines.filter((l) => !(nov(l) && l.vendor_id === V.POOL));
  repl.lines.push(L({ date: '2026-10-20', acct: 5300, cents: 90000, vendor: 'v-pool-2' }), L({ date: '2026-11-20', acct: 5300, cents: 90000, vendor: 'v-pool-2' }));
  check('a vendor replaced by a new contract on the same account (from 10/1) is not expected from its history', !kinds(run(repl), 'MISSING').length, JSON.stringify(run(repl).findings.map((x) => x.text)));
  const miscoded = base(); miscoded.lines = miscoded.lines.map((l) => (nov(l) && l.vendor_id === V.POOL ? { ...l, account_number: '5900', account_name: 'Miscellaneous' } : l));
  const mr = run(miscoded);
  check('a monthly bill coded to the wrong account is not MISSING (it is MISCODED)', !kinds(mr, 'MISSING').length && (kinds(mr, 'MISCODED')[0] || {}).expected_account === '5300', JSON.stringify(mr.findings.map((x) => [x.kind, x.text])));
}

console.log('DUPLICATE');
{
  const f = base();
  f.lines.push(L({ date: '2026-11-24', acct: 5115, cents: 132000, vendor: V.POWER, inv: 'inv-pow-nov-email', invno: 'VE-77A', period: ['2026-10-15', '2026-11-14'], intake: 'email' }));
  const d = kinds(run(f), 'DUPLICATE')[0] || {};
  check('same vendor + amount + service period twice is a DUPLICATE and BLOCKs', d.severity === 'BLOCK' && d.amount_cents === 132000 && /the same service period \(2026-10-15 to 2026-11-14\)/.test(d.text), JSON.stringify(d));
  check('the email path vs the AP path is named, with both entries', /mail_scan bill/.test(d.text) && /email bill/.test(d.text) && d.refs.length === 2 && /came in by two paths/.test(d.resolution));
  check('the duplicated month is not also reported as a fluctuation', !kinds(run(f), 'FLUCTUATION').length);
  check('EXP-01 BLOCK', by(exp(f), 'EXP-01').status === 'BLOCK');
  const g = base();
  const orig = g.lines.find((l) => nov(l) && l.vendor_id === V.LAND);
  Object.assign(orig, { status: 'voided', void_reversal_je_id: 'je-rev-dec', invoice_number: 'DM-224', ap_invoice_id: 'inv-dm-224', service_period_start: null, service_period_end: null });
  g.lines.push(L({ date: '2026-11-18', acct: 5200, cents: 500000, vendor: V.LAND, inv: 'inv-118', invno: '118', module: 'ap_invoice' }));
  const vd = kinds(run(g), 'DUPLICATE')[0] || {};
  check('void-and-replace with the void\'s reversal dated after the month: the month carries both (DUPLICATE)', vd.severity === 'BLOCK' && /one replacing the other/.test(vd.text) && /Date the void's reversal/.test(vd.resolution), JSON.stringify(vd));
  const g2 = base(); const o2 = g2.lines.find((l) => nov(l) && l.vendor_id === V.LAND);
  Object.assign(o2, { status: 'voided', void_reversal_je_id: 'je-rev-nov' });
  g2.lines.push(L({ je: 'je-rev-nov', date: '2026-11-19', acct: 5200, cents: -500000, vendor: V.LAND, module: 'reversal', reverses: o2.je_id }));
  g2.lines.push(L({ date: '2026-11-19', acct: 5200, cents: 500000, vendor: V.LAND, inv: 'inv-118', invno: '118' }));
  check('void-and-replace with the reversal inside the month: no duplicate, no finding', run(g2).findings.length === 0, JSON.stringify(run(g2).findings.map((x) => x.text)));
  const x = base();
  x.lines.push(L({ date: '2026-10-21', acct: 5115, cents: 132000, vendor: V.POWER, inv: 'inv-pow-oct-dup', invno: 'VE-77-OLD', period: ['2026-10-15', '2026-11-14'] }));
  const xd = kinds(run(x), 'DUPLICATE')[0] || {};
  check('the same service period already booked in an earlier month is a DUPLICATE', xd.severity === 'BLOCK' && /already booked 2026-10-21/.test(xd.text));
  const once = base(); once.lines.push(L({ date: '2026-11-25', acct: 5300, cents: 80000, vendor: V.POOL }));
  check('a once-a-month vendor charged the same amount twice with no period or invoice number is a DUPLICATE', (kinds(run(once), 'DUPLICATE')[0] || {}).vendor_id === V.POOL);
}

console.log('a record never cites itself');
{
  // November's late bill for October service, accrued in October by Kat's cutoff correction
  // and reversed in November: the accrual IS this bill, so it is not a prior booking of it.
  const f = base();
  f.lines.push(L({ date: '2026-10-31', acct: 5200, cents: 30000, vendor: V.LAND, module: 'manual', sref: 'cutoff:00000000-0000-4000-8000-00000000a001:accrue', inv: '00000000-0000-4000-8000-00000000a001', period: ['2026-10-01', '2026-10-31'] }));
  f.lines.push(L({ date: '2026-11-01', acct: 5200, cents: -30000, vendor: V.LAND, module: 'manual', sref: 'cutoff:00000000-0000-4000-8000-00000000a001:reverse' }));
  f.lines.push(L({ date: '2026-11-04', acct: 5200, cents: 30000, vendor: V.LAND, inv: '00000000-0000-4000-8000-00000000a001', invno: 'GL-EXTRA', period: ['2026-10-01', '2026-10-31'] }));
  const r = run(f);
  check('the bill\'s own accrual is not read as an earlier booking (no DUPLICATE)', !kinds(r, 'DUPLICATE').length, JSON.stringify(r.findings.map((x) => x.text)));
  check('the corrected bill is not flagged WRONG_PERIOD', !kinds(r, 'WRONG_PERIOD').length);
  const unc = drop(f, (l) => /cutoff:/.test(l.source_reference || ''));
  check('without the correction the same bill IS a wrong-period booking', kinds(run(unc), 'WRONG_PERIOD').some((x) => /GL-EXTRA|Greenway/.test(x.text)));
  // A baseline built from the close-month bill's own prior-month accrual must not vouch for it.
  const g = base();
  const inv = '00000000-0000-4000-8000-00000000b002';
  g.lines = g.lines.filter((l) => !(l.vendor_id === V.POOL));
  g.lines.push(L({ date: '2026-08-31', acct: 5300, cents: 80000, vendor: V.POOL, module: 'manual', sref: `cutoff:${inv}:accrue`, inv }));
  g.lines.push(L({ date: '2026-09-30', acct: 5300, cents: 80000, vendor: V.POOL, module: 'manual', sref: `cutoff:${inv}:accrue`, inv }));
  g.lines.push(L({ date: '2026-10-31', acct: 5300, cents: 80000, vendor: V.POOL, module: 'manual', sref: `cutoff:${inv}:accrue`, inv }));
  g.lines.push(L({ date: '2026-11-10', acct: 5900, cents: 80000, vendor: V.POOL, inv }));
  const gr = run(g);
  check('history made only of the bill\'s own records gives no baseline (no MISCODED / FLUCTUATION from itself)', !gr.findings.some((x) => x.vendor_id === V.POOL), JSON.stringify(gr.findings.map((x) => x.text)));
}

console.log('superseded pre-conversion history: baseline only');
{
  const f = base();
  // Every prior POOL month exists twice: the counted entry and the superseded Vantaca daily entry.
  for (const m of HIST) f.lines.push(L({ date: `${m}-01`, acct: 5300, cents: 80000, vendor: V.POOL, status: 'superseded', module: 'vantaca_import', memo: 'Bluewater Pools - monthly service' }));
  check('where a month has both, the counted entry governs (no doubled baseline, no false fluctuation)', !run(f).findings.some((x) => x.vendor_id === V.POOL), JSON.stringify(run(f).findings.map((x) => x.text)));
  const g = base();
  g.lines = g.lines.map((l) => (l.vendor_id === V.POOL && l.posting_date < '2026-08-01' ? { ...l, status: 'superseded', module: 'vantaca_import', source_module: 'vantaca_import' } : l));
  const gm = drop(g, (l) => nov(l) && l.vendor_id === V.POOL);
  const r = run(gm);
  const m = kinds(r, 'MISSING')[0] || {};
  check('superseded months count as history: Jan-Jul prior-system + Aug-Oct counted = a monthly vendor', m.vendor_id === V.POOL && /10 of the last 10 months/.test(m.basis) && r.superseded_months.join(',') === '2026-01,2026-02,2026-03,2026-04,2026-05,2026-06,2026-07', JSON.stringify([m, r.superseded_months]));
  check('EXP-01 says prior-system history is the baseline only', /prior-system history for 2026-01.*used as the baseline only/.test(by(exp(g), 'EXP-01').explanation));
  const o = base(); o.lines.push(L({ date: '2026-07-31', acct: 5200, cents: 3500000, vendor: V.ALARM, module: 'opening_entry' }));
  check('the conversion opening YTD lump is never history (no expectation from it)', !run(o).findings.some((x) => x.vendor_id === V.ALARM));
}

console.log('FLUCTUATION');
{
  const f = base(); f.lines.find((l) => nov(l) && l.vendor_id === V.LAND).amount_cents = 650000;
  const x = kinds(run(f), 'FLUCTUATION')[0] || {};
  check('$6,500 against a $5,000 monthly contract is a FLUCTUATION (WARNING), basis the contract', x.severity === 'WARNING' && x.expected_cents === 500000 && /over by \$1,500\.00/.test(x.text) && /contract c-land/.test(x.basis));
  const s = base(); s.lines.find((l) => nov(l) && l.vendor_id === V.LAND).amount_cents = 505000;
  check('$50 over the contract is within materiality: no finding', !run(s).findings.length);
  const p = base(); p.lines.find((l) => nov(l) && l.vendor_id === V.POOL).amount_cents = 240000;
  const px = kinds(run(p), 'FLUCTUATION')[0] || {};
  check('three times the trailing median is a FLUCTUATION against history', px.vendor_id === V.POOL && px.expected_cents === 80000 && /median of 10 prior months/.test(px.basis));
  const v1 = base(); v1.lines.find((l) => nov(l) && l.vendor_id === V.POWER).amount_cents = 170000;
  check('a volatile utility inside its own spread is not flagged (magnitude-aware band)', !run(v1).findings.length, JSON.stringify(run(v1).findings.map((y) => y.text)));
  const v2 = base(); v2.lines.find((l) => nov(l) && l.vendor_id === V.POWER).amount_cents = 230000;
  check('...but well outside it is', (kinds(run(v2), 'FLUCTUATION')[0] || {}).vendor_id === V.POWER);
  check('EXP-02 WARNING, never a BLOCK', by(exp(v2), 'EXP-02').status === 'WARNING' && by(exp(v2), 'EXP-01').status === 'PASS');
}

console.log('MISCODED: count the votes, weigh the magnitude');
{
  const f = base();
  HIST.forEach((m, i) => {
    f.lines.push(L({ date: `${m}-03`, acct: 5300, cents: 819000, vendor: V.SWIM }));
    if (i < 9) { f.lines.push(L({ date: `${m}-12`, acct: 5370, cents: 45000 + i * 1000, vendor: V.SWIM })); f.lines.push(L({ date: `${m}-26`, acct: 5370, cents: 52500 + i * 1500, vendor: V.SWIM })); }
  });
  f.lines.push(L({ date: '2026-11-03', acct: 5370, cents: 1106487, vendor: V.SWIM }));
  const r = run(f);
  const mc = kinds(r, 'MISCODED').find((x) => x.vendor_id === V.SWIM) || {};
  check('an $11,064.87 management bill coded to the small-repair account is MISCODED to 5300, though repairs outvote it 18-10', mc.expected_account === '5300' && mc.account_number === '5370' && /10 of 10 prior Splash Pros entries of a similar amount/.test(mc.text), JSON.stringify(r.findings.map((x) => [x.kind, x.text])));
  const g = base();
  HIST.forEach((m, i) => { g.lines.push(L({ date: `${m}-03`, acct: 5300, cents: 819000, vendor: V.SWIM })); if (i < 9) { g.lines.push(L({ date: `${m}-12`, acct: 5370, cents: 45000 + i * 1000, vendor: V.SWIM })); g.lines.push(L({ date: `${m}-26`, acct: 5370, cents: 52500 + i * 1500, vendor: V.SWIM })); } });
  g.lines.push(L({ date: '2026-11-03', acct: 5300, cents: 819000, vendor: V.SWIM }));
  g.lines.push(L({ date: '2026-11-12', acct: 5370, cents: 50000, vendor: V.SWIM }));
  check('a $500 repair in the repair account and the management fee in 5300: no MISCODED', !kinds(run(g), 'MISCODED').length, JSON.stringify(kinds(run(g), 'MISCODED').map((x) => x.text)));
  const c = base(); c.lines.find((l) => nov(l) && l.vendor_id === V.SEC).account_number = '5900';
  const cm = kinds(run(c), 'MISCODED')[0] || {};
  check('a single-account contracted vendor coded away from the contract\'s account is MISCODED (the contract governs)', cm.expected_account === '5250' && /the contract's account is 5250/.test(cm.text), JSON.stringify(cm));
}

console.log('WRONG PERIOD, ALLOCATION, UNRELEASED ACCRUAL');
{
  const f = base();
  f.lines.push(L({ date: '2026-11-02', acct: 5115, cents: 166609, vendor: V.POWER, inv: 'inv-pow-aug', invno: 'VE-55', period: ['2026-08-12', '2026-09-11'] }));
  const w = kinds(run(f), 'WRONG_PERIOD')[0] || {};
  check('a bill for August-September service booked in November is WRONG_PERIOD, with the accrue-and-reverse fix', w.vendor_id === V.POWER && /before November 2026/.test(w.text) && /Accrue it in September 2026/.test(w.resolution), JSON.stringify(w));
  const memo = base();
  memo.lines.push(L({ date: '2026-11-04', acct: 5857, cents: 200000, vendor: V.PORTER, module: 'bank_reconciliation', memo: 'Porter pay 10/05/2026 - 10/18/2026' }));
  check('a memo service period counts too: porter pay for an October fortnight drafted in November is WRONG_PERIOD', kinds(run(memo), 'WRONG_PERIOD').some((x) => x.vendor_id === V.PORTER && /2026-10-05 to 2026-10-18/.test(x.text)));
  const straddle = base();
  straddle.lines.push(L({ date: '2026-11-04', acct: 5857, cents: 200000, vendor: V.PORTER, module: 'bank_reconciliation', memo: 'Porter pay 10/19/2026 - 11/01/2026' }));
  check('a fortnight ending on the 1st of the month is not called wrong-period', !kinds(run(straddle), 'WRONG_PERIOD').length);
  const a = base();
  a.lines.push(L({ date: '2026-11-12', acct: 5600, cents: 18250709, vendor: V.INS, inv: 'inv-ins-2027', invno: 'CL-2027', period: ['2027-01-01', '2027-12-31'] }));
  a.lines.push(L({ date: '2026-11-14', acct: 5770, cents: 675155, vendor: V.GATE, memo: 'Gatekeeper Systems - Annual Service for 03/01/2026 - 02/28/2027' }));
  const al = kinds(run(a), 'ALLOCATION');
  const ins = al.find((x) => x.vendor_id === V.INS) || {}; const gate = al.find((x) => x.vendor_id === V.GATE) || {};
  check('next year\'s annual assessment expensed in November: ALLOCATION, all of it to prepaid', /covers 2027-01-01 to 2027-12-31 \(12 months\)/.test(ins.text) && /Move \$182,507\.09 to prepaid at 2026-11-30/.test(ins.resolution), JSON.stringify(ins));
  check('an annual subscription read from the memo (3/1/26-2/28/27): 9 months stay in expense, 3 go to prepaid', /Move \$1,687\.88 to prepaid/.test(gate.resolution) && /\$5,063\.67 for the 9 months through November 2026 stays in expense/.test(gate.resolution), JSON.stringify(gate));
  check('the annual charges are not also called fluctuations or wrong-period', !kinds(run(a), 'FLUCTUATION').length && !kinds(run(a), 'WRONG_PERIOD').length);
  const lv = base();
  lv.lines.push(L({ je: 'je-clma', date: '2026-11-17', acct: 5890, cents: 5000, vendor: V.INS, inv: 'inv-clma', memo: '09-30-2026 Opening Balance - Prior Activity' }));
  lv.lines.push(L({ je: 'je-clma', date: '2026-11-17', acct: 5890, cents: 18250709, vendor: V.INS, inv: 'inv-clma', memo: '01-01-2027 Member Assessment - Annual Charges' }));
  const lvr = run(lv);
  const lva = kinds(lvr, 'ALLOCATION')[0] || {};
  check('one bill, two lines: next year\'s annual charge (dated in its line) is ALLOCATION over 2027, judged apart from the balance forward', lva.amount_cents === 18250709 && /2027-01-01 to 2027-12-31/.test(lva.text) && /Move \$182,507\.09 to prepaid/.test(lva.resolution), JSON.stringify(lvr.findings.map((x) => x.text)));
  check('...and the $50 balance-forward line is under the wrong-period floor', !kinds(lvr, 'WRONG_PERIOD').length);
  const def = { ...a, deferred_invoice_ids: ['inv-ins-2027'] };
  check('a bill already deferred to prepaid is not flagged', !kinds(run(def), 'ALLOCATION').some((x) => x.vendor_id === V.INS));
  const ct = base(); ct.contracts.push({ id: 'c-gate-0001', vendor_id: V.GATE, status: 'active', effective_date: '2023-03-01', end_date: null, auto_renews: true, periodic_amount: 6751.55, periodic_frequency: 'annual', rate_schedule: [], one_time_fees: [], escalator_kind: 'none' });
  ct.lines.push(L({ date: '2026-11-14', acct: 5770, cents: 675155, vendor: V.GATE, memo: 'Gatekeeper annual' }));
  check('no service period but the amount is the annual contract: ALLOCATION over 12 months', /matches the annual contract amount \$6,751\.55/.test((kinds(run(ct), 'ALLOCATION')[0] || {}).text || ''));
  const cyc = base();
  check('a 30-day utility cycle straddling month end is ordinary billing, not ALLOCATION', !kinds(run(cyc), 'ALLOCATION').length);

  const u = base();
  u.accruals = { entries: [
    { je_id: 'acc-sep', reference: 'ACCR-0930', posting_date: '2026-09-30', amount_cents: 45136, memo: 'Alarm monitoring estimate', vendor_id: V.ALARM },
    { je_id: 'acc-oct', reference: 'ACCR-1031', posting_date: '2026-10-31', amount_cents: 80000, memo: 'Bluewater estimate', vendor_id: V.POOL },
    { je_id: 'acc-oct2', reference: 'ACCR-1031B', posting_date: '2026-10-31', amount_cents: 12000, source_reference: 'cutoff:00000000-0000-4000-8000-00000000c003:accrue', vendor_id: V.LAND },
    { je_id: 'acc-oct3', reference: 'ACCR-1031C', posting_date: '2026-10-31', amount_cents: 999, vendor_id: null, memo: 'Misc' },
    { je_id: 'acc-nov', reference: 'ACCR-1130', posting_date: '2026-11-30', amount_cents: 1627116, vendor_id: V.SEC },
  ], releases: [
    { je_id: 'rel-1', reference: 'REV-1101', posting_date: '2026-11-01', amount_cents: 12000, source_reference: 'cutoff:00000000-0000-4000-8000-00000000c003:reverse', vendor_id: V.LAND },
    { je_id: 'rel-2', reference: 'REV-1102', posting_date: '2026-11-02', amount_cents: 999, reverses_je_id: 'acc-oct3' },
  ] };
  const ur = kinds(run(u), 'UNRELEASED_ACCRUAL');
  check('a September accrual still open at November end is UNRELEASED_ACCRUAL', ur.some((x) => x.refs[0] === 'ACCR-0930' && /not reversed through 2026-11-30/.test(x.text)));
  check('an October accrual whose bill is now booked says the expense is counted twice', ur.some((x) => x.refs[0] === 'ACCR-1031' && /counted twice/.test(x.text)));
  check('accruals paired with their reversal (by source reference or reverses link) are released; this month\'s accrual is not stale', ur.length === 2, JSON.stringify(ur.map((x) => x.refs)));
}

console.log('vendor attribution and service periods');
{
  const vendors = { a: 'Bedrock Association Management LLC', b: 'Gexa Energy, LP', c: 'Gexa Solar', d: 'Earthcare Landscaping' };
  const ls = [
    { je_id: 'j1', account_number: '5030', memo: '2603CG - Bedrock Association Management LLC - Website Maintenance' },
    { je_id: 'j2', account_number: '5115', memo: 'GEXA ENERGY ELECTRIC 3142881 2026-10-02' },
    { je_id: 'j3', account_number: '5115', memo: 'Gexa payment' },
    { je_id: 'j4', account_number: '5200', vendor_id: 'd' },
    { je_id: 'j5', account_number: '5200', reverses_je_id: 'j4', memo: 'Reversal of JE-1' },
    { je_id: 'j6', account_number: '5200', memo: 'no vendor named here' },
    { je_id: 'j7', account_number: '5200' },
    { je_id: 'j8', account_number: '5200', source_reference: 'cutoff:00000000-0000-4000-8000-00000000d004:accrue' },
  ];
  const out = RX.attributeVendors(ls, { vendors, invoices_by_je: { j7: { id: 'i7', vendor_id: 'd' } }, invoices: { '00000000-0000-4000-8000-00000000d004': { vendor_id: 'a' } } }, vendorSearchTerms);
  check('a Vantaca memo names the vendor (memo attribution)', out[0].vendor_id === 'a' && out[0].vendor_attribution === 'memo');
  check('a bank-draft description matches the vendor\'s core name', out[1].vendor_id === 'b');
  check('a bare first word shared by two vendors is ambiguous: no guess', out[2].vendor_id == null);
  check('a reversal inherits the vendor of the entry it reverses', out[4].vendor_id === 'd' && out[4].vendor_attribution === 'reversed_entry');
  check('no vendor in the text: unattributed', out[5].vendor_id == null);
  check('a bill\'s posting entry carries the bill\'s vendor; a cutoff entry carries its bill\'s vendor', out[6].vendor_id === 'd' && out[6].vendor_attribution === 'bill' && out[7].vendor_id === 'a' && out[7].vendor_attribution === 'cutoff_entry');
  const sp = RX.memoServicePeriod;
  check('memo periods: "03/01/2026 - 02/28/2027", "8-12-26 to 9-11-26", ISO "to"', JSON.stringify(sp('Annual Service for 03/01/2026 - 02/28/2027')) === JSON.stringify({ start: '2026-03-01', end: '2027-02-28', source: 'memo' })
    && sp('Gexa cycle 8-12-26 to 9-11-26').start === '2026-08-12' && sp('service 2026-08-01 to 2026-08-31').end === '2026-08-31');
  check('two unrelated dates are not a service period', sp('Paid 10/02/2026 for invoice dated 09/15/2026') === null && sp('GEXA ENERGY 2026-10-02') === null);
  const un = base(); un.lines.push(L({ date: '2026-11-09', acct: 5900, cents: 4321, vendor: null, memo: 'unknown' }));
  const ur = run(un);
  check('lines with no vendor are counted as unattributed and named in EXP-01, not silently dropped', ur.unattributed.lines === 1 && ur.unattributed.cents === 4321 && /1 line \(\$43\.21\) carry no vendor/.test(by(exp(un), 'EXP-01').explanation));
}

console.log('the close checklist');
{
  const CID = '00000000-0000-0000-0000-0000000000c1';
  const input = (expenses) => ({ community: { id: CID }, facts: { period_start: '2026-11-01', period_end: '2026-11-30', counted_lines: 1, fingerprint: 'f', through_debits_cents: 0, through_credits_cents: 0, period_debits_cents: 0, period_credits_cents: 0 },
    bank: {}, ar: { reconciliation: { tied: true, difference_cents: 0 } }, ap: {}, recognition: {}, conversion: {}, sources: {}, expenses });
  const ev = evaluateClose(input(base()));
  check('evaluateClose carries EXP-01 and EXP-02 for every community (no per-community code)', ev.results.some((r) => r.code === 'EXP-01') && ev.results.some((r) => r.code === 'EXP-02'));
  check('a failed read is an EXP-01 BLOCK naming the error, never "nothing missing"', by(evaluateClose(input({ error: 'journal_entry_lines: timeout' })).results, 'EXP-01').status === 'BLOCK');
  check('older facts without the expense review add no EXP rows (legacy runs unchanged)', !evaluateClose(input(undefined)).results.some((r) => /^EXP-/.test(r.code)));
  const h1 = by(exp(drop(base(), (l) => nov(l) && l.vendor_id === V.LAND)), 'EXP-01').evidence_hash;
  const moved = drop(base(), (l) => nov(l) && l.vendor_id === V.LAND); moved.contracts[0].periodic_amount = 5100;
  check('an override binds to the evidence: a changed expected amount moves the hash', h1 !== by(exp(moved), 'EXP-01').evidence_hash);
  check('the same evidence gives the same hash', h1 === by(exp(drop(base(), (l) => nov(l) && l.vendor_id === V.LAND)), 'EXP-01').evidence_hash);
}

// ------------------------------------------------------------------ the read path, end to end
// A small in-memory PostgREST stand-in: enough of the query builder for the gather.
function fakeDb(tables) {
  const get = (row, col) => col.split('.').reduce((o, k) => (o == null ? undefined : o[k]), row);
  const like = (pat) => new RegExp(`^${pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`);
  return {
    from(t) {
      const fs = []; let lim = null; let rng = null;
      const q = {
        select() { return q; }, order() { return q; },
        eq(c, v) { fs.push((r) => get(r, c) === v); return q; }, neq(c, v) { fs.push((r) => get(r, c) !== v); return q; },
        in(c, vs) { fs.push((r) => vs.includes(get(r, c))); return q; },
        gte(c, v) { fs.push((r) => get(r, c) != null && String(get(r, c)) >= String(v)); return q; }, lte(c, v) { fs.push((r) => get(r, c) != null && String(get(r, c)) <= String(v)); return q; },
        lt(c, v) { fs.push((r) => get(r, c) != null && get(r, c) < v); return q; },
        like(c, p) { fs.push((r) => like(p).test(String(get(r, c) || ''))); return q; },
        not(c, op, v) { if (op === 'is' && v === null) fs.push((r) => get(r, c) != null); return q; },
        limit(n) { lim = n; return q; }, range(a, b) { rng = [a, b]; return q; },
        then(res, rej) {
          let rows = (tables[t] || []).filter((r) => fs.every((f) => f(r)));
          if (rng) rows = rows.slice(rng[0], rng[1] + 1); else if (lim) rows = rows.slice(0, lim);
          return Promise.resolve({ data: rows, error: null }).then(res, rej);
        },
      };
      return q;
    },
  };
}
(async () => {
  console.log('the read path (fake database)');
  const CID = 'c-1';
  const coa = [['a5200', '5200', 'Landscape Maintenance', 'expense'], ['a5300', '5300', 'Pool Management', 'expense'], ['a5250', '5250', 'Security Patrol', 'expense'], ['a2100', '2100', 'Accrued Expenses', 'liability'], ['a5780', '5780', 'Alarm Monitoring', 'expense'], ['a1300', '1300', 'Accounts Receivable', 'asset'], ['a2000', '2000', 'Accounts Payable', 'liability']]
    .map(([id, n, nm, t]) => ({ id, community_id: CID, account_number: n, account_name: nm, account_type: t, is_active: true }));
  const je = {}; const lines = []; let n = 0;
  const add = (date, acct, cents, o = {}) => {
    n += 1; const id = o.je || `je-${n}`;
    je[id] = je[id] || { id, community_id: CID, reference: o.ref || `JE-${n}`, description: o.desc || null, posting_date: date, status: o.status || 'posted', void_reversal_je_id: null, reverses_je_id: o.reverses || null, source_module: o.module || 'ap_invoice', source_reference: o.sref || null };
    lines.push({ id: `ln-${n}`, journal_entry_id: id, account_id: acct, debit_cents: cents > 0 ? cents : 0, credit_cents: cents < 0 ? -cents : 0, memo: o.memo || null, vendor_id: o.vendor || null, journal_entries: je[id] });
  };
  // Jan-Jul: superseded prior-system daily entries, vendor only in the memo.
  for (const m of ['01', '02', '03', '04', '05', '06', '07']) {
    add(`2026-${m}-01`, 'a5200', 500000, { status: 'superseded', module: 'vantaca_import', memo: `26${m}XX - Greenway Landscaping - Monthly Maintenance`, desc: 'Daily activity (migrated)' });
    add(`2026-${m}-03`, 'a5300', 80000, { status: 'superseded', module: 'vantaca_import', memo: 'Bluewater Pools monthly' });
  }
  add('2026-07-31', 'a5300', 560000, { module: 'opening_entry', memo: 'Opening YTD' });
  const invs = [];
  for (const m of ['08', '09', '10']) {
    add(`2026-${m}-05`, 'a5200', 500000, { je: `je-land-${m}`, vendor: 'v-land' });
    add(`2026-${m}-05`, 'a2000', -500000, { je: `je-land-${m}`, vendor: 'v-land' });
    invs.push({ id: `inv-${m}`, community_id: CID, vendor_id: 'v-land', vendor_invoice_number: `GL-${m}`, invoice_date: `2026-${m}-05`, service_period_start: `2026-${m}-01`, service_period_end: `2026-${m}-28`, total_cents: 500000, status: 'paid', posting_journal_entry_id: `je-land-${m}`, intake_method: 'email' });
    add(`2026-${m}-03`, 'a5300', 80000, { module: 'bank_reconciliation', memo: `BLUEWATER POOLS ACH 2026-${m}-03` });
  }
  // November: Greenway not booked (an unposted bill is in AP); the pool draft cleared but no expense;
  // Shield (contract from 10/1) booked; a September accrual never reversed.
  invs.push({ id: 'inv-nov', community_id: CID, vendor_id: 'v-land', vendor_invoice_number: 'GL-11', invoice_date: '2026-11-28', service_period_start: '2026-11-01', service_period_end: '2026-11-30', total_cents: 500000, status: 'pending_approval', posting_journal_entry_id: null, intake_method: 'email' });
  add('2026-10-15', 'a5250', 1600000, { vendor: 'v-sec' }); add('2026-11-15', 'a5250', 1600000, { vendor: 'v-sec' });
  add('2026-09-30', 'a5780', 45136, { je: 'je-accr', module: 'manual', memo: 'Accrue Alarm Watch September', ref: 'ACCR-0930' });
  add('2026-09-30', 'a2100', -45136, { je: 'je-accr', module: 'manual', memo: 'Accrue Alarm Watch September', ref: 'ACCR-0930' });
  // A homeowner pass-through fee held in an "accrued" liability is not an expense accrual.
  add('2026-09-12', 'a1300', 3500, { je: 'je-fee', module: 'certified_letter_fee', memo: 'Certified letter mailed' });
  add('2026-09-12', 'a2100', -3500, { je: 'je-fee', module: 'certified_letter_fee', memo: 'Certified letter mailed' });
  const tables = {
    chart_of_accounts: coa, journal_entry_lines: lines, journal_entries: Object.values(je), ap_invoices: invs,
    recognition_schedules: [], recognition_postings: [],
    vendor_contracts: [{ id: 'c-land-0001', community_id: CID, vendor_id: 'v-land', status: 'active', effective_date: '2025-01-01', end_date: '2027-12-31', auto_renews: false, periodic_amount: 5000, periodic_frequency: 'monthly', rate_schedule: [], one_time_fees: [], escalator_kind: 'none', forecast_account_id: 'a5200' },
      { id: 'c-sec-00001', community_id: CID, vendor_id: 'v-sec', status: 'active', effective_date: '2026-10-01', end_date: '2027-09-30', auto_renews: true, periodic_amount: 16000, periodic_frequency: 'monthly', rate_schedule: [], one_time_fees: [], escalator_kind: 'none', forecast_account_id: 'a5250' }],
    vendors: [{ id: 'v-land', name: 'Greenway Landscaping LLC' }, { id: 'v-pool', name: 'Bluewater Pools' }, { id: 'v-sec', name: 'Shield Security Inc' }, { id: 'v-alarm', name: 'Alarm Watch' }],
    bank_statement_transactions: [{ id: 'bt-1', posting_date: '2026-11-03', amount_cents: -80000, description: 'BLUEWATER POOLS ACH', bank_statement_imports: { community_id: CID } },
      { id: 'bt-2', posting_date: '2026-11-04', amount_cents: 250000, description: 'DEPOSIT', bank_statement_imports: { community_id: CID } }],
  };
  // The vendor list for memo matching is the community's own: Bluewater is referenced only by a
  // bank draft, so the gather must still know it. Tie it in through a contract-free AP history row.
  tables.ap_invoices.push({ id: 'inv-pool-old', community_id: CID, vendor_id: 'v-pool', vendor_invoice_number: 'BW-1', invoice_date: '2026-06-03', service_period_start: null, service_period_end: null, total_cents: 0, status: 'paid', posting_journal_entry_id: null, intake_method: null });
  tables.ap_invoices.push({ id: 'inv-alarm-old', community_id: CID, vendor_id: 'v-alarm', vendor_invoice_number: 'AW-1', invoice_date: '2026-05-03', service_period_start: null, service_period_end: null, total_cents: 0, status: 'paid', posting_journal_entry_id: null, intake_method: null });
  const facts = await RX.gatherRecurringExpenses(fakeDb(tables), CID, { id: 'p-nov', period_start: '2026-11-01', period_end: '2026-11-30' });
  const r = RX.analyzeRecurringExpenses(facts);
  const land = r.findings.find((x) => x.vendor_id === 'v-land' && x.kind === 'MISSING') || {};
  const pool = r.findings.find((x) => x.vendor_id === 'v-pool' && x.kind === 'MISSING') || {};
  check('superseded Vantaca history is attributed by memo and used as the baseline', facts.lines.some((l) => l.status === 'superseded' && l.vendor_id === 'v-land' && l.vendor_attribution === 'memo') && r.superseded_months.length === 7, JSON.stringify(r.superseded_months));
  check('bank-reconciliation expense lines with no vendor id are attributed from the draft description', facts.lines.some((l) => l.source_module === 'bank_reconciliation' && l.vendor_id === 'v-pool'));
  check('Greenway (contracted) not booked, its bill waiting in AP: MISSING BLOCK naming the open invoice', land.severity === 'BLOCK' && land.resolution === 'open_ap_invoice' && /#GL-11/.test(land.text), JSON.stringify(land));
  check('Bluewater (history) drafted with no expense: MISSING WARNING naming the bank draft', pool.severity === 'WARNING' && pool.resolution === 'bank_draft_without_expense' && /BLUEWATER POOLS ACH/.test(pool.text), JSON.stringify(pool));
  check('the September accrual never reversed is found on the accrued-expenses account, attributed by memo', r.findings.some((x) => x.kind === 'UNRELEASED_ACCRUAL' && x.vendor_id === 'v-alarm' && x.amount_cents === 45136));
  check('a pass-through fee credited to the accrued liability (no expense) is not an accrual', r.findings.filter((x) => x.kind === 'UNRELEASED_ACCRUAL').length === 1, JSON.stringify(r.findings.filter((x) => x.kind === 'UNRELEASED_ACCRUAL').map((x) => x.text)));
  check('the opening YTD lump never becomes history', !r.findings.some((x) => x.kind === 'FLUCTUATION'));
  check('a deposit is never read as a vendor draft', facts.bank_drafts.length === 1);
  check('Shield (contract from 10/1, booked) has no finding', !r.findings.some((x) => x.vendor_id === 'v-sec'), JSON.stringify(r.findings.filter((x) => x.vendor_id === 'v-sec')));
  const bad = { from() { const q = { select: () => q, eq: () => q, in: () => q, order: () => q, range: () => q, gte: () => q, lte: () => q, neq: () => q, limit: () => q, then: (res) => Promise.resolve({ data: null, error: { message: 'boom' } }).then(res) }; return q; } };
  const G = require('../lib/close/gather');
  const ge = await G._parts.gatherExpenses(bad, CID, { id: 'p', period_start: '2026-11-01', period_end: '2026-11-30' });
  check('a failed read in the gather returns { error } (EXP-01 then BLOCKs)', ge && /boom/.test(ge.error));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

// tests/test_recognition_schedule_standing.js — Kat's standing authority to approve a supported draft recognition /
// amortization schedule (Ed 2026-11-29). Offline: every condition (unmet -> Amanda's review), the existing draft -> active
// transition with Kat's standing label, and no authority / over the limit -> escalate (stays a draft).
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const RA = require('../lib/authorization/recognition_approvals');
const ST = require('../lib/authorization/standing');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

const sched = (o = {}) => ({ id: 's1', community_id: 'c', schedule_type: 'prepaid_expense', description: 'Insurance 2026-2027', status: 'draft', recognize_amount_cents: 1200000, start_month: '2026-11-01', term_months: 12,
  monthly_amount_cents: 100000, period_start: '2026-11-01', period_end: '2027-10-31', source_type: 'ap_invoice', source_id: 'inv1', source_document_id: 'doc1', source_journal_entry_id: null,
  balance_account_id: 'a1400', recognition_account_id: 'a5605', ...o });
const months = (n = 12, each = 100000, start = 11) => Array.from({ length: n }, (_, k) => { const m = ((start - 1 + k) % 12) + 1; const y = 2026 + Math.floor((start - 1 + k) / 12); return { period_month: `${y}-${String(m).padStart(2, '0')}-01`, scheduled_cents: each }; });
const facts = (o = {}) => ({ schedule: sched(), periods: months(), balance: { id: 'a1400', community_id: 'c', account_number: '1400', account_type: 'asset', is_active: true },
  recognition: { id: 'a5605', community_id: 'c', account_number: '5605', account_type: 'expense', is_active: true }, invoice: { id: 'inv1', community_id: 'c', total_cents: 1200000, status: 'approved' }, sourceEntry: null, closed: [], ...o });
const C = (o) => RA.scheduleChecks(facts(o));
const unmet = (o, re) => C(o).unmet.some((t) => re.test(t));

console.log('conditions');
check('a supported draft meets every condition', !C().problems.length && !C().unmet.length, JSON.stringify(C()));
check('no source document, entry or invoice: review', unmet({ schedule: sched({ source_type: 'manual', source_id: null, source_document_id: null }) }, /no source document/));
check('no coverage period: review', unmet({ schedule: sched({ period_end: null }) }, /coverage period/));
check('months that do not sum to the total: review', unmet({ periods: [...months(11), { period_month: '2027-10-01', scheduled_cents: 99999 }] }, /sum to/));
check('a month missing from the term: review', unmet({ periods: months(11, 1200000 / 11 | 0) }, /11 monthly periods for a 12-month term|sum to/));
check('a prepaid drawn from a liability account: review', unmet({ balance: { id: 'a1400', community_id: 'c', account_number: '2205', account_type: 'liability' } }, /not asset/));
check('a prepaid recognized into revenue: review', unmet({ recognition: { id: 'a5605', community_id: 'c', account_number: '4000', account_type: 'revenue' } }, /not expense/));
check('deferred revenue needs a liability and a revenue account', (() => { const f = facts({ schedule: sched({ schedule_type: 'deferred_revenue' }) }); const r = RA.scheduleChecks(f); return r.unmet.some((t) => /not liability/.test(t)) && r.unmet.some((t) => /not revenue/.test(t)); })());
check('an amount that differs from the source invoice: review', unmet({ invoice: { id: 'inv1', community_id: 'c', total_cents: 1250000, status: 'approved' } }, /source invoice is \$12,500\.00/));
check('a voided source invoice: review', unmet({ invoice: { id: 'inv1', community_id: 'c', total_cents: 1200000, status: 'voided' } }, /voided/));
check('a source entry that moves the balance account by the total passes', !C({ schedule: sched({ source_type: 'manual', source_id: null, source_journal_entry_id: 'je1' }), sourceEntry: { status: 'posted', balance_debit_cents: 1200000, balance_credit_cents: 0 } }).unmet.length);
check('a source entry that moves it by a different amount: review', unmet({ schedule: sched({ source_type: 'manual', source_id: null, source_journal_entry_id: 'je1' }), sourceEntry: { status: 'posted', balance_debit_cents: 600000, balance_credit_cents: 0 } }, /moves the balance account/));
check('a document-only source cannot be amount-matched: review', unmet({ schedule: sched({ source_type: 'manual', source_id: null }) }, /document only/));
check('a start month in a closed period: review', unmet({ closed: ['2026-11-01 is in a closed period (books closed through 2026-11-30)'] }, /start month 2026-11-01 is in a closed period/));
check('a schedule that is not a draft is refused (nothing to approve)', C({ schedule: sched({ status: 'active' }) }).problems.some((p) => /not a draft/.test(p)));

// ---- through the standing channel -------------------------------------------------------------
function db(T, log) {
  return { rpc: async () => ({ data: null, error: null }), from(t) {
    let rows = (T[t] || []).slice(); let upd = null; let ins = null;
    const b = { select() { return b; }, limit() { return b; }, order() { return b; }, gte() { return b; }, in(k, v) { rows = rows.filter((r) => v.includes(r[k])); return b; },
      eq(k, v) { rows = rows.filter((r) => r[k] === v); return b; }, is(k, v) { rows = rows.filter((r) => (r[k] == null) === (v == null)); return b; },
      lte(k, v) { rows = rows.filter((r) => String(r[k]) <= v); return b; },
      update(p) { upd = p; return b; }, insert(p) { ins = p; return b; },
      then(res, rej) {
        if (upd) { for (const r of rows) Object.assign(r, upd); log.push({ t, update: upd, n: rows.length }); }
        if (ins) { log.push({ t, insert: ins }); return Promise.resolve({ data: [].concat(ins), error: null }).then(res, rej); }
        return Promise.resolve({ data: rows, error: null }).then(res, rej);
      } };
    return b;
  } };
}
const AUTH = { id: 'da-rsa', persona: 'kat', action_class: 'recognition_schedule_approve', version: 1, executes: true, scope_all_communities: true, per_transaction_cents: 25000000, per_day_cents: 100000000, conditions: { materiality_cents: 25000000 } };
const world = (o = {}) => ({ delegated_authorities: o.auth === null ? [{ ...AUTH, action_class: 'recognition', id: 'da-r' }] : [AUTH], authorization_events: [],
  recognition_schedules: [sched(o.sched || {})], recognition_schedule_periods: months().map((p) => ({ ...p, schedule_id: 's1' })),
  chart_of_accounts: [{ id: 'a1400', community_id: 'c', account_number: '1400', account_type: 'asset', is_active: true }, { id: 'a5605', community_id: 'c', account_number: '5605', account_type: 'expense', is_active: true }],
  ap_invoices: [{ id: 'inv1', community_id: 'c', total_cents: o.invoice_cents || 1200000, status: 'approved' }], accounting_periods: [{ community_id: 'c', period_start: '2026-11-01', period_end: '2026-11-30', status: 'open' }] });

(async () => {
  console.log('standing');
  let log = []; let T = world();
  const ok = await ST.authorize({ supabase: db(T, log), persona: 'kat', action_class: 'recognition_schedule_approve', items: ['s1'], evidence: {} });
  const u = log.find((x) => x.t === 'recognition_schedules' && x.update);
  check('a supported draft is approved under the standing authority', ok.decision === 'execute' && ok.results[0].ok, JSON.stringify(ok));
  check('through the existing transition: draft -> active, approved_by is Kat under authority <id>, approved_at set', u && u.n === 1 && u.update.status === 'active' && /^Kat Reed \(AI accounting manager\) under standing authority da-rsa \(recognition_schedule_approve v1\)$/.test(u.update.approved_by) && !!u.update.approved_at && T.recognition_schedules[0].status === 'active', JSON.stringify(u));
  check('the execution is recorded on the authorization ledger under the authority', log.some((x) => x.t === 'authorization_events' && [].concat(x.insert)[0].delegated_authority_id === 'da-rsa'));
  log = []; T = world({ invoice_cents: 1250000 });
  const rv = await ST.authorize({ supabase: db(T, log), persona: 'kat', action_class: 'recognition_schedule_approve', items: ['s1'], evidence: {}, dryRun: true });
  check('an unmet condition goes to Amanda\'s review, nothing approved', rv.decision === 'review' && rv.results[0].reasons.some((r) => r.code === 'schedule_condition') && T.recognition_schedules[0].status === 'draft', JSON.stringify(rv));
  log = []; T = world({ auth: null });
  const na = await ST.authorize({ supabase: db(T, log), persona: 'kat', action_class: 'recognition_schedule_approve', items: ['s1'], evidence: {} });
  check('before the policy grants the class: escalate, nothing approved (her recognition class does not cover it)', na.decision === 'escalate' && na.results[0].reasons[0].code === 'no_standing_authority' && T.recognition_schedules[0].status === 'draft', JSON.stringify(na));
  log = []; T = world({ sched: { recognize_amount_cents: 30000000, monthly_amount_cents: 2500000 }, invoice_cents: 30000000 });
  T.recognition_schedule_periods = months(12, 2500000).map((p) => ({ ...p, schedule_id: 's1' }));
  const ol = await ST.authorize({ supabase: db(T, log), persona: 'kat', action_class: 'recognition_schedule_approve', items: ['s1'], evidence: {} });
  check('over the per-transaction limit: escalate, stays a draft', ol.decision === 'escalate' && ol.results[0].reasons[0].code === 'over_limit' && T.recognition_schedules[0].status === 'draft', JSON.stringify(ol));
  log = []; T = world({ sched: { status: 'active' } });
  const ac = await ST.authorize({ supabase: db(T, log), persona: 'kat', action_class: 'recognition_schedule_approve', items: ['s1'], evidence: {} });
  check('an active schedule is refused', ac.decision === 'refuse' && !log.some((x) => x.update));
  check('the class is not restricted and is not a payment or bill-approval class', !ST.RULES.isRestricted('recognition_schedule_approve') && ST.RULES.isRestricted('payment_release'));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

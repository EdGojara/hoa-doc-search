// The recognition balance control compares each balance account with the sum of the unposted months of
// EVERY active schedule on it (an annual deferral plus each transfer's proration share one 2205).
const assert = require('assert');
const MR = require('../lib/accounting/monthly_runs');
function fake(t) {
  return { from(name) {
    const st = { name, f: {} };
    const q = { select() { return q; }, eq(k, v) { st.f[k] = v; return q; }, order() { return q; }, lte() { return q; }, gte() { return q; }, limit() { return q; }, maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      range(a, b) { return Promise.resolve({ data: (t[name] || []).filter((r) => Object.entries(st.f).every(([k, v]) => r[k] === undefined || r[k] === v)).slice(a, b + 1), error: null }); },
      then(res, rej) { return Promise.resolve({ data: (t[name] || []).filter((r) => Object.entries(st.f).every(([k, v]) => r[k] === undefined || r[k] === v)), error: null }).then(res, rej); } };
    return q; }, rpc() { return Promise.resolve({ data: null, error: null }); } };
}
const posted = { status: 'posted', void_reversal_je_id: null };
const sched = (id, type = 'deferred_revenue') => ({ id, description: id, schedule_type: type, balance_account_number: '2205', balance_account_id: 'acct', recognition_account_id: 'r', period_start: '2026-08-01', status: 'active', community_id: 'c' });
const per = (sid, m, c) => ({ schedule_id: sid, period_month: m, scheduled_cents: c });
(async () => {
  let pass = 0;
  const base = { recognition_schedules: [sched('annual'), sched('prorate')], recognition_schedule_periods: [per('annual', '2026-12-01', 10000), per('prorate', '2026-12-01', 250)], recognition_postings: [] };
  const ok = await MR.previewRecognition(fake({ ...base, journal_entry_lines: [{ account_id: 'acct', debit_cents: 0, credit_cents: 10250, journal_entries: posted }] }), { community_id: 'c', period_month: '2026-08-01' });
  assert.deepStrictEqual(ok.exceptions.filter((e) => e.code === 'balance_mismatch'), []); pass++;
  const bad = await MR.previewRecognition(fake({ ...base, journal_entry_lines: [{ account_id: 'acct', debit_cents: 0, credit_cents: 10000, journal_entries: posted }] }), { community_id: 'c', period_month: '2026-08-01' });
  const m = bad.exceptions.filter((e) => e.code === 'balance_mismatch');
  assert.strictEqual(m.length, 1); assert.deepStrictEqual(m[0].schedule_ids, ['annual', 'prorate']); assert(/2 active schedules have 102\.50/.test(m[0].text)); pass++;
  console.log(`${pass} passed, 0 failed`);
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });

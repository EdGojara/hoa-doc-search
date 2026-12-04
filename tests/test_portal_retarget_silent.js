#!/usr/bin/env node
// tests/test_portal_retarget_silent.js  (Ed 2026-12-04, "Has an account under another email")
// An untouched silent account follows the owner record's email when added to the pilot; any account someone used,
// was emailed at, or whose new address another account holds is still refused. No database.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = require('../lib/portal/retarget_silent');
const { SILENT_CREATE_MARK } = require('../lib/portal/invite_roster');

let passed = 0; let failed = 0;
const tests = [];
const t = (n, f) => tests.push([n, f]);
const acct = (o = {}) => ({ id: 'u1', email: 'old.owner@example.test', contact_id: 'c1', status: 'invited', invited_by: SILENT_CREATE_MARK, first_login_at: null, last_login_at: null, ...o });

t('untouched silent account may follow the owner email', () => assert.ok(R.canRetarget(acct(), 'current.owner@example.test').ok));
t('an account someone signed in to is refused', () => assert.strictEqual(R.canRetarget(acct({ first_login_at: '2026-12-01' }), 'current.owner@example.test').why, 'account_has_been_used'));
t('an account that was emailed (re-marked) is refused', () => assert.strictEqual(R.canRetarget(acct({ invited_by: 'pilot' }), 'current.owner@example.test').why, 'account_was_emailed_or_made_by_staff'));
t('a revoked or active account is refused', () => { assert.strictEqual(R.canRetarget(acct({ status: 'revoked' }), 'current.owner@example.test').why, 'account_revoked'); assert.strictEqual(R.canRetarget(acct({ status: 'active' }), 'current.owner@example.test').why, 'account_active'); });
t('an address another account holds is refused', () => assert.strictEqual(R.canRetarget(acct(), 'current.owner@example.test', [{ id: 'u9' }]).why, 'email_has_other_portal_account'));
t('a blank or malformed address is refused', () => { assert.strictEqual(R.canRetarget(acct(), '').why, 'no_usable_email'); assert.strictEqual(R.canRetarget(acct(), 'not-an-email').why, 'no_usable_email'); });

function fakeDb(rows) {
  const log = [];
  return { log, from(table) {
    const f = []; let op = 'select'; let payload = null;
    const q = { select() { return q; }, eq(c, v) { f.push(['eq', c, v]); return q; }, is(c, v) { f.push(['eq', c, v]); return q; }, ilike(c, v) { f.push(['ilike', c, v]); return q; },
      update(p) { op = 'update'; payload = p; return q; }, insert(p) { log.push({ table, insert: p }); return Promise.resolve({ error: null }); },
      maybeSingle() { return run().then((r) => ({ data: r.data[0] || null, error: null })); }, then(a, b) { return run().then(a, b); } };
    const ok = (r) => f.every(([k, c, v]) => (k === 'ilike' ? String(r[c] || '').toLowerCase() === String(v).toLowerCase() : c === 'management_company_id' ? true : r[c] === v));
    async function run() { const hit = (rows[table] || []).filter(ok); if (op === 'update') { hit.forEach((r) => Object.assign(r, payload)); log.push({ table, update: payload, ids: hit.map((r) => r.id) }); } return { data: hit, error: null }; }
    return q;
  } };
}
t('the write repoints the account and audits old -> new', async () => {
  const db = fakeDb({ portal_users: [acct()] });
  const r = await R.retargetUntouchedAccount(db, { contactId: 'c1', email: 'Current.Owner@Example.test', performedBy: 'ed' });
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.to, 'current.owner@example.test');
  const audit = db.log.find((l) => l.table === 'portal_audit_log');
  assert.ok(audit && /old.owner@example.test -> current.owner@example.test/.test(audit.insert.notes) && audit.insert.action === 'user_email_retargeted');
});
t('nothing is written when another account holds the address', async () => {
  const db = fakeDb({ portal_users: [acct(), { id: 'u9', email: 'current.owner@example.test', contact_id: 'c9' }] });
  const r = await R.retargetUntouchedAccount(db, { contactId: 'c1', email: 'current.owner@example.test' });
  assert.strictEqual(r.why, 'email_has_other_portal_account'); assert.ok(!db.log.some((l) => l.update));
});
t('the pilot route retargets only on the other-email skip and reports it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'api/portal_admin.js'), 'utf8');
  assert.ok(/skip\.reason === 'portal_account_other_email'[\s\S]{0,400}retargetUntouchedAccount/.test(src));
  assert.ok(/email_updated: retargeted/.test(src));
});

(async () => {
  for (const [n, f] of tests) { try { await f(); passed++; console.log('  ok  ', n); } catch (e) { failed++; console.log('  FAIL', n, '\n       ', e.message); } }
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();

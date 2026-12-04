#!/usr/bin/env node
// tests/test_print_handoff.js  (Ed 2026-12-04: "have Amanda send it to Martha")
// Amanda's note to the staff member who prints: only for a released final run, only to active staff the owner named,
// fixed text with no internal ids or em dashes, a receipt before the send, never sent twice, verified in Sent Items.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const H = require('../lib/statements/print_handoff');

let passed = 0; let failed = 0; const tests = [];
const t = (n, f) => tests.push([n, f]);
const RUN = '11111111-1111-4111-8111-111111111111';

function fakeDb(over = {}) {
  const tables = {
    user_profiles: [{ email: 'printer.person@bedrocktx.com', role: 'staff', is_active: true, full_name: 'Pat Printer' }],
    statement_runs: [{ id: RUN, community_id: 'c1', mode: 'final', status: 'released', batch_number: 1, released_at: '2026-12-04T23:15:17Z', files: { 'Example_2027_annual.pdf': {}, 'Example_2027_annual.html': {} } }],
    communities: [{ id: 'c1', name: 'Example Estates' }],
    statement_run_lots: [{ run_id: RUN, property_id: 'p1' }, { run_id: RUN, property_id: 'p2' }],
    outbound_email_drafts: [],
    ...over,
  };
  const log = [];
  return { log, tables, from(table) {
    const f = []; let op = 'select'; let payload = null; let head = false;
    const rows = () => (tables[table] || []).filter((r) => f.every((g) => g(r)));
    const q = {
      select(_c, o) { if (o && o.head) head = true; return q; }, eq(c, v) { f.push((r) => r[c] === v); return q; }, ilike(c, v) { f.push((r) => String(r[c]).toLowerCase() === String(v).toLowerCase()); return q; },
      limit() { return q; }, insert(p) { op = 'insert'; payload = p; return q; }, update(p) { op = 'update'; payload = p; return q; },
      single() { return run().then((r) => ({ data: r.data[0] || null, error: r.error })); }, maybeSingle() { return run().then((r) => ({ data: r.data[0] || null, error: null })); },
      then(a, b) { return run().then(a, b); },
    };
    async function run() {
      if (op === 'insert') { const row = { id: `r${(tables[table] || []).length + 1}`, ...payload }; (tables[table] = tables[table] || []).push(row); log.push({ table, insert: payload }); return { data: [row], error: null }; }
      if (op === 'update') { const hit = rows(); hit.forEach((r) => Object.assign(r, payload)); log.push({ table, update: payload }); return { data: hit, error: null }; }
      const d = rows(); return { data: d, count: d.length, error: null };
    }
    return q;
  } };
}
const ins = (o = {}) => ({ persona: 'amanda', instruction: 'have Amanda send it to Pat', params: { run_id: RUN, to: 'printer.person@bedrocktx.com' }, objective_id: 'o1', ...o });
const deps = (sent) => ({ authority: { id: 'auth1' }, verifyTries: 1, graphSend: { AMANDA_MAILBOX: 'amanda@bedrocktx.com', sendAs: async (m) => { sent.push(m); return { sent: true, internetMessageId: '<m1>' }; } },
  sentProof: async () => ({ found: true, sentDateTime: '2026-12-04T23:30:00Z', internetMessageId: '<m1>', subject: 's', to: ['printer.person@bedrocktx.com'], cc: [], attachments: [] }) });

t('the note: count, file, where to print, record printed; no em dash or ids', () => {
  const n = H.compose({ firstName: 'Pat', community: 'Example Estates', batchNumber: 1, statements: 801, fileName: 'Example_2027_annual.pdf' });
  assert.ok(/Hi Pat,/.test(n.text) && /801 statements/.test(n.text) && /Example_2027_annual\.pdf/.test(n.text) && /Record printed/.test(n.text));
  assert.ok(!/—/.test(n.text) && !/[0-9a-f]{8}-[0-9a-f]{4}/.test(n.text));
});
t('named in the words: first name or address', () => {
  assert.ok(H.namedInWords('have Amanda send it to Pat', { email: 'x@bedrocktx.com', fullName: 'Pat Printer' }));
  assert.ok(!H.namedInWords('have Amanda send it', { email: 'x@bedrocktx.com', fullName: 'Pat Printer' }));
});
t('sends once from Amanda, receipt first, verified', async () => {
  const db = fakeDb(); const sent = [];
  const r = await H.handoff(db, ins(), deps(sent));
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].from, 'amanda@bedrocktx.com'); assert.strictEqual(sent[0].to, 'printer.person@bedrocktx.com');
  assert.ok(/2 statements/.test(sent[0].text));
  const i = db.log.findIndex((l) => l.insert); assert.ok(i >= 0 && db.tables.outbound_email_drafts[0].status === 'sent');
  const again = await H.handoff(db, ins(), deps(sent));
  assert.ok(again.ok && again.already); assert.strictEqual(sent.length, 1, 'never sent twice');
});
t('waits while the run is not released', async () => {
  const db = fakeDb({ statement_runs: [{ id: RUN, community_id: 'c1', mode: 'final', status: 'approved', released_at: null, files: {} }] }); const sent = [];
  const r = await H.handoff(db, ins(), deps(sent)); assert.ok(!r.ok && /not approved and released/.test(r.wait) && r.retry); assert.strictEqual(sent.length, 0);
});
t('refuses a recipient the owner did not name, or who is not active staff', async () => {
  const sent = [];
  let r = await H.handoff(fakeDb(), ins({ instruction: 'send the statements' }), deps(sent)); assert.ok(/not named/.test(r.error));
  r = await H.handoff(fakeDb(), ins({ params: { run_id: RUN, to: 'someone@example.com' }, instruction: 'send to someone@example.com' }), deps(sent)); assert.ok(/outside Bedrock/.test(r.error));
  r = await H.handoff(fakeDb(), ins({ persona: 'kat' }), deps(sent)); assert.ok(/Amanda/.test(r.error));
  assert.strictEqual(sent.length, 0);
});
t('a failed send attempt is never retried automatically', async () => {
  const db = fakeDb(); const sent = [];
  const d = deps(sent); d.sentProof = async () => ({ found: false });
  const r = await H.handoff(db, ins(), d); assert.ok(!r.ok && r.retry === false);
  const r2 = await H.handoff(db, ins(), deps(sent)); assert.ok(!r2.ok && /never resent/.test(r2.wait)); assert.strictEqual(sent.length, 1);
});

(async () => {
  for (const [n, f] of tests) { try { await f(); passed++; console.log('  ok  ', n); } catch (e) { failed++; console.log('  FAIL', n, '\n       ', e.message); } }
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();

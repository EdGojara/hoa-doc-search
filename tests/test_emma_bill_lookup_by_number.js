// tests/test_emma_bill_lookup_by_number.js  (Ed 2026-12-01)
// Celina asked Emma to "unvoid INV-RS-BK-1180 and 10697" (Canyon Gate). Both bills were in Payables, voided by
// a re-code. find_ap_invoice dropped voided bills (and compared the number only among the 25 newest), so Emma
// asked Celina for vendor names or amounts, and the follow-up sweep asked again a day after both bills were
// restored. Regression: a bill is found by its number (letters and dashes too) within its association, any
// status; an ask for a bill the records hold is dropped; a follow-up is never sent when the records hold it.
// Synthetic data only. Offline: no network, no model, no database.
const assert = require('assert');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';

const P = require('../lib/lookups/principal');
const IA = require('../lib/team/inbox_answer');
const WR = require('../lib/team/work_requests');
const WT = require('../lib/team/work_tools');

let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);

// ---- an in-memory Supabase (same shape as tests/test_requests_waiting_on_sender.js) -----------------
// ---- an in-memory Supabase (filters eq / in / neq / is / ilike / gt / gte / lte / lt / json paths / contains) --
function getPath(row, col) {
  if (!col.includes('->')) return col.includes('.') ? col.split('.').reduce((o, k) => (o == null ? o : o[k]), row) : row[col];
  const parts = col.split(/->>?/);
  let v = row[parts[0]];
  for (const k of parts.slice(1)) v = v == null ? v : v[k];
  return v == null ? null : (col.includes('->>') ? String(v) : v);
}
const contains = (a, b) => { if (b == null || typeof b !== 'object') return a === b; if (Array.isArray(b)) return Array.isArray(a) && b.every((x) => a.includes(x)); return a && typeof a === 'object' && Object.keys(b).every((k) => contains(a[k], b[k])); };
function memDb(tables = {}, { notNull = {} } = {}) {
  const t = (n) => (tables[n] = tables[n] || []);
  let seq = 0;
  function from(name) {
    const filters = []; let op = 'select'; let payload = null; let single = null; let lim = null;
    const b = {};
    const add = (f) => { filters.push(f); return b; };
    b.select = () => b; b.order = () => b; b.range = () => b; b.or = () => b;
    b.limit = (n) => { lim = n; return b; };
    b.eq = (c, v) => add((r) => String(getPath(r, c)) === String(v));
    b.neq = (c, v) => add((r) => String(getPath(r, c)) !== String(v));
    b.in = (c, vs) => add((r) => vs.map(String).includes(String(getPath(r, c))));
    b.is = (c, v) => add((r) => (v === null ? getPath(r, c) == null : getPath(r, c) === v));
    b.not = (c, o, v) => add((r) => (o === 'is' && v === null ? getPath(r, c) != null : true));
    b.ilike = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i'); return add((r) => re.test(String(getPath(r, c) || ''))); };
    b.gt = (c, v) => add((r) => String(getPath(r, c)) > String(v));
    b.gte = (c, v) => add((r) => String(getPath(r, c)) >= String(v));
    b.lte = (c, v) => add((r) => String(getPath(r, c)) <= String(v));
    b.lt = (c, v) => add((r) => String(getPath(r, c)) < String(v));
    b.contains = (c, v) => add((r) => contains(r[c], v));
    b.insert = (row) => { op = 'insert'; payload = row; return b; };
    b.update = (row) => { op = 'update'; payload = row; return b; };
    b.single = () => { single = 'one'; return b; };
    b.maybeSingle = () => { single = 'maybe'; return b; };
    b.then = (res, rej) => {
      let out;
      if (op === 'insert') {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: r.id || `id-${name}-${++seq}`, created_at: new Date().toISOString(), ...r }));
        const missing = (notNull[name] || []).filter((c) => rows.some((r) => r[c] == null));
        if (missing.length) out = { data: null, error: { code: '23502', message: `null value in column "${missing[0]}" of relation "${name}" violates not-null constraint` } };
        else { t(name).push(...rows); out = { data: single ? rows[0] : rows, error: null }; }
      } else {
        let rows = t(name).filter((r) => filters.every((f) => f(r)));
        if (op === 'update') { for (const r of rows) Object.assign(r, JSON.parse(JSON.stringify(payload))); }
        if (lim != null) rows = rows.slice(0, lim);
        out = { data: single ? (rows[0] || null) : rows, error: single === 'one' && !rows[0] ? { message: 'not found' } : null };
      }
      return Promise.resolve(out).then(res, rej);
    };
    return b;
  }
  return { from, tables, rpc: async () => ({ data: null, error: { message: 'no rpc' } }), storage: { from: () => ({ upload: async () => ({ error: null }) }) } };
}

const CID = '33333333-3333-4333-8333-333333333333';
const OTHER = '55555555-5555-4555-8555-555555555555';
const EMMA = 'emma@bedrocktx.com';
const bill = (over) => ({ community_id: CID, invoice_date: '2026-11-01', due_date: '2026-12-01', total_cents: 10000, amount_paid_cents: 0, status: 'awaiting_approval', is_ach_autopay: false, posting_journal_entry_id: 'je', account_number: null, voided_reason: null, vendors: { id: 'v', name: 'Some Vendor', auto_pay_ach: false }, ...over });
// 30 newer bills first, so the two asked about are NOT among the 25 the general listing returns.
const filler = Array.from({ length: 30 }, (_, i) => bill({ id: `f-${i}`, vendor_invoice_number: `F${1000 + i}`, invoice_date: `2026-11-${String(20 + (i % 9)).padStart(2, '0')}` }));
const BAKERS = bill({ id: 'e77a6e52-0000-4000-8000-000000000001', vendor_invoice_number: 'INV-RS-BK-1180', invoice_date: '2026-11-18', due_date: '2026-12-18', total_cents: 62785, status: 'voided', voided_reason: 'Line 2 re-coded 5770 -> 5455', vendors: { id: 'vb', name: 'Bakers Safe & Lock Co Inc.', auto_pay_ach: false } });
const AEGIS = bill({ id: '660242bc-0000-4000-8000-000000000002', vendor_invoice_number: '10697', invoice_date: '2026-11-15', due_date: '2026-12-16', total_cents: 15665, status: 'voided', voided_reason: 'Re-coded 5330 -> 5310', vendors: { id: 'va', name: 'Aegis Aquatics, LLC', auto_pay_ach: false } });
const ELSEWHERE = bill({ id: 'x-1', community_id: OTHER, vendor_invoice_number: '10697', total_cents: 999 });
const MUD = bill({ id: 'm-1', vendor_invoice_number: '31965158', account_number: '391951', total_cents: 50725, status: 'paid' });
const apDb = (over = {}) => memDb({ ap_invoices: [...filler, BAKERS, AEGIS, ELSEWHERE, MUD].map((r) => ({ ...r })), user_profiles: [{ id: 'u-1', email: 'cdeleon@bedrocktx.com', role: 'staff', is_active: true, full_name: 'Celina Deleon' }], ...over });
const ctxFor = (db) => ({ supabase: db, principal: P.staffPrincipal({ user_id: 'u', verified: true }), asker: { email: 'cdeleon@bedrocktx.com' } });
const withCommunity = async (fn) => { const L = require('../lib/lookups'); const keep = L.resolveCommunity; L.resolveCommunity = async () => ({ community: { id: CID, name: 'Canyon Gate at Cinco Ranch' } }); try { return await fn(); } finally { L.resolveCommunity = keep; } };
const ASKS = [
  { item: 'Vendor name or amount for INV-RS-BK-1180', why: 'No invoice found under this number for Canyon Gate; needed to locate the correct record' },
  { item: 'Vendor name or amount for invoice 10697', why: 'No invoice found under this number for Canyon Gate; needed to locate the correct record' },
];
const mail = (over = {}) => ({ id: 'e1', mailbox: EMMA, direction: 'inbound', classification: 'internal', conversation_id: 'conv-cg', internet_message_id: '<imid-cg>', graph_id: 'g1', sender_email: 'cdeleon@bedrocktx.com', sender_name: 'Celina Deleon', subject: 'Invoices - Canyon Gate', body_full: 'Please unvoid the following invoices\nINV-RS-BK-1180\n10697', has_attachments: false, community_id: CID, received_at: '2026-11-30T16:20:10Z', ...over });
const engineOut = (work, answer = 'x') => ({ ok: true, kind: 'work_request', answer, evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 2, work, work_steps: [], work_records: {}, corpus: '' });
const engineDeps = (over = {}) => ({ anthropic: {}, thread: { messages: [], attachment_sources: [] }, recipients: async () => ({ to: [], cc: [] }), resume: null, ...over });

check('bill numbers in free text: letters and dashes kept, dates and amounts ignored', () => {
  assert.deepStrictEqual(WR.billNumbersIn('Please unvoid the following invoices\nINV-RS-BK-1180\n10697'), ['INV-RS-BK-1180', '10697']);
  assert.deepStrictEqual(WR.billNumbersIn('invoice #10697 for $156.65 dated 11/30/2026 (2026-11-30)'), ['10697']);
  assert.strictEqual(WT.billNo('inv rs bk 1180'), WT.billNo('INV-RS-BK-1180'));
  assert.strictEqual(WT.billNo('0010697'), '10697');
});

check('find_ap_invoice: an alphanumeric invoice number is found in its association even when the bill is voided and older than the 25 newest', async () => {
  const db = apDb();
  await withCommunity(async () => {
    const out = await WT.runWorkTool('find_ap_invoice', ctxFor(db), { community: 'Canyon Gate', invoice_number: 'INV-RS-BK-1180' });
    assert.strictEqual(out.ok, true, JSON.stringify(out));
    assert.strictEqual(out.invoices.length, 1, JSON.stringify(out));
    const b = out.invoices[0];
    assert.strictEqual(b.vendor, 'Bakers Safe & Lock Co Inc.'); assert.strictEqual(b.amount, 627.85); assert.strictEqual(b.status, 'voided');
    assert.ok(/re-coded/.test(b.voided_reason)); assert.strictEqual(b.exact_number_match, true);
    assert.deepStrictEqual(out.records, { ap_invoice_ids: [BAKERS.id] });
    assert.ok(/never ask the requester for its vendor or amount/.test(out.note));
    const spaced = await WT.runWorkTool('find_ap_invoice', ctxFor(db), { community: 'Canyon Gate', invoice_number: 'inv rs bk 1180' });
    assert.strictEqual(spaced.invoices.length, 1, 'the same bill however it is typed');
    const aegis = await WT.runWorkTool('find_ap_invoice', ctxFor(db), { community: 'Canyon Gate', invoice_number: '#10697', vendor: 'wrong guess' });
    assert.deepStrictEqual(aegis.invoices.map((i) => i.invoice_id), [AEGIS.id], 'the number wins over a wrong vendor guess; never another association');
    const acct = await WT.runWorkTool('find_ap_invoice', ctxFor(db), { community: 'Canyon Gate', invoice_number: '391951' });
    assert.deepStrictEqual(acct.invoices.map((i) => [i.invoice_id, i.matched_on]), [[MUD.id, 'account_number']], 'an account number finds the bill too');
    const none = await WT.runWorkTool('find_ap_invoice', ctxFor(db), { community: 'Canyon Gate', invoice_number: 'ZZ-404' });
    assert.strictEqual(none.invoices.length, 0); assert.ok(/voided bills included/.test(none.note));
  });
});

check('asking: an ask for a bill the records hold is dropped, and the engine re-runs with the bill from Payables (no question to the requester)', async () => {
  const db = apDb({ email_messages: [mail()] });
  const prompts = [];
  const answer = async (a) => { prompts.push(a.question); return prompts.length === 1
    ? engineOut({ status: 'needs_info', missing: ASKS, done: [] }, 'I could not find them.')
    : engineOut({ status: 'blocked', blocker: { what: 'restore', why: 'a correction', needs: 'Kat' }, done: [] }, 'Both bills are in Payables, voided by a re-code; Kat restores them.'); };
  const d = await IA.answerInbound({ supabase: db, persona: 'emma', email: mail(), deps: engineDeps({ answer }) });
  assert.strictEqual(prompts.length, 2, 'researched again with the records in hand');
  assert.ok(/ALREADY IN TRUSTED/.test(prompts[1]) && /Payables: Bakers Safe & Lock Co Inc\. invoice INV-RS-BK-1180, \$627\.85, status voided/.test(prompts[1]) && /Payables: Aegis Aquatics, LLC invoice 10697, \$156\.65/.test(prompts[1]), prompts[1]);
  assert.ok(!/Vendor name or amount/.test(d.body), d.body);
  const r = db.tables.objectives[0].subject_refs.request;
  assert.notStrictEqual(r.state, 'waiting_on_sender', 'nothing is asked of Celina');
});

async function waiting(db, items = ASKS) {
  const o = await WR.openRequest(db, { owner: 'emma', requester: { email: 'cdeleon@bedrocktx.com', name: 'Celina Deleon', kind: 'staff' }, thread: { ...mail(), id: null }, community: { id: CID }, summary: 'Invoices - Canyon Gate: Please unvoid the following invoices INV-RS-BK-1180 10697' });
  db.tables.objectives.find((x) => x.id === o.objective.id).community_id = CID;
  await WR.transition(db, o.objective.id, 'waiting_on_sender', { asked: WR.askedBlock(items, { now: '2026-11-30T16:20:31.000Z' }), blocker: { what: 'x' } });
  return db.tables.objectives.find((x) => x.id === o.objective.id);
}

check('follow-up: never sent when the records now hold the asked-for bills; the request resumes from the records', async () => {
  const db = apDb({ email_messages: [mail()] });
  for (const b of db.tables.ap_invoices.filter((x) => [BAKERS.id, AEGIS.id].includes(x.id))) b.status = 'awaiting_approval';   // restored 11/30
  const o = await waiting(db);
  const sends = []; const resumed = [];
  const t = await WR.followUpWaiting(db, { now: new Date('2026-12-01T18:06:00Z'), deps: { handleInternal: async (a) => { sends.push(a); return { action: 'sent' }; }, resume: async (a) => { resumed.push(a); return { resumed: true }; } } });
  assert.strictEqual(sends.length, 0, 'no follow-up email'); assert.strictEqual(t.followups_sent, 0); assert.strictEqual(t.records_found, 1);
  assert.strictEqual(resumed.length, 1);
  assert.ok(/INV-RS-BK-1180, \$627\.85, status awaiting_approval/.test(resumed[0].record) && /10697, \$156\.65, status awaiting_approval/.test(resumed[0].record), resumed[0].record);
  assert.ok(db.tables.objective_events.some((e) => e.objective_id === o.id && /Follow-up not sent: the records already hold/.test(e.summary)));
});

check('follow-up: when the resume cannot run, the request goes back to the owner\'s open work (no email); an ask the records do not answer is still followed up', async () => {
  const db = apDb({ email_messages: [mail()] });
  const o = await waiting(db);
  const sends = [];
  const send = async (a) => { sends.push(a); return { action: 'sent' }; };
  await WR.followUpWaiting(db, { now: new Date('2026-12-01T18:06:00Z'), deps: { handleInternal: send, resume: async () => ({ resumed: false, reason: 'original message not found' }) } });
  assert.strictEqual(sends.length, 0);
  assert.strictEqual(o.subject_refs.request.state, 'received'); assert.strictEqual(o.status, 'open');
  const db2 = apDb({ email_messages: [mail()] });
  await waiting(db2, [{ item: 'the W-9 for the new vendor', why: 'not on file' }]);
  const t2 = await WR.followUpWaiting(db2, { now: new Date('2026-12-01T18:06:00Z'), deps: { handleInternal: send } });
  assert.strictEqual(t2.followups_sent, 1); assert.strictEqual(sends.length, 1);
});

check('resume on a record: the original message is found by its Internet message id when the request has no row id', async () => {
  const db = apDb({ email_messages: [mail()] });
  const o = await waiting(db);
  const r = await IA.resumeOnRecord({ supabase: db, objective: o, record: 'Payables: both bills awaiting approval', deps: engineDeps({ answer: async () => engineOut({ status: 'blocked', blocker: { what: 'x', why: 'y', needs: 'z' }, done: [] }, 'Both are awaiting approval, as you asked.'), handleInternal: async () => ({ action: 'sent' }) }) });
  assert.notStrictEqual(r.reason, 'original message not found', JSON.stringify(r));
  assert.strictEqual(r.resumed, true, JSON.stringify(r));
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e.message}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${queue.length} passed`);
  process.exit(failed ? 1 : 0);
})();

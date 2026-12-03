#!/usr/bin/env node
// Reese's deterministic closing follow-through and the stale-check referrals to Kat (Ed 2026-12-02,
// lib/team/reese_backlog). Synthetic data only. No network.
const assert = require('assert');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
require('../lib/lookups/principal').assertCommunity = () => true;
const RB = require('../lib/team/reese_backlog');

const C = '00000000-0000-4000-8000-0000000000c1';
const P = '00000000-0000-4000-8000-0000000000a1';
const PKT = '00000000-0000-4000-8000-0000000000d1';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeDb(tables) {
  let seq = 0;
  const get = (r, k) => k.split('->').map((p) => p.replace(/^>/, '')).reduce((o, p) => (o == null ? undefined : o[p]), r);
  const like = (v, pat) => new RegExp('^' + String(pat).split('%').map((y) => y.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's').test(String(v == null ? '' : v));
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => { const x = get(r, k); if (op === 'eq') return String(x) === String(v); if (op === 'is') return x == null; if (op === 'in') return v.includes(x); if (op === 'like') return like(x, v); if (op === 'lte') return x != null && String(x) <= String(v); return true; });
    const exec = (one) => {
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') { const row = { id: uid(900 + ++seq), ...st.row }; t.push(row); return { data: one ? row : [row], error: null }; }
      if (st.op === 'update') { const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(st.patch)))); return { data: one ? hit[0] || null : hit, error: null }; }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim); return { data: one ? rows[0] || null : rows, error: null };
    };
    const q = { select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, neq() { return q; }, gte() { return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; }, like(k, v) { st.f.push([k, 'like', v]); return q; }, ilike(k, v) { st.f.push([k, 'like', v]); return q; }, lte(k, v) { st.f.push([k, 'lte', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); }, then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); } };
    return q;
  };
  return { from, tables, rpc: async () => ({ data: true, error: null }) };
}

const packet = { kind: 'closing_packet', property_id: P, closing_date: '2099-01-15', checks: [
  { check_number: '5001', amount_cents: 90000, check_date: '2099-01-15', payee: 'Example Creek HOA', memo: 'dues and working capital', classification: 'ASSOCIATION_PAYMENT' },
  { check_number: '5002', amount_cents: 35000, check_date: '2099-01-15', payee: 'Bedrock Association Management', memo: 'transfer fee', classification: 'BEDROCK_FEE' } ] };

check('the follow-through prepares the Association check and asks Kat ONCE, naming the Bedrock fee for Bedrock\'s own handling', async () => {
  const t = { library_documents: [{ id: PKT, community_id: C, extraction_notes: JSON.stringify(packet) }], homeowner_check_receipts: [], objectives: [], objective_events: [], properties: [] };
  const db = fakeDb(t);
  const calls = [];
  const runWorkTool = async (name, ctx, input) => {
    calls.push([name, input, ctx.principal.user_id]);
    if (name === 'prepare_closing_check_receipts') { t.homeowner_check_receipts.push({ id: uid(70), front_document_id: input.packet_document_id, check_number: '5001', amount_cents: 90000, status: 'scanned' }); return { ok: true }; }
    if (name === 'request_kat_accounting') { const id = uid(80); t.objectives.push({ id, subject_key: `reese_accounting:${P}:x`, status: 'open', title: input.summary, next_action: input.summary, subject_refs: { receipt_ids: input.receipt_ids } }); return { ok: true, objective_id: id }; }
    return { ok: false };
  };
  const a = await RB.closingFollowThrough(db, { propertyId: P, communityId: C, deps: { runWorkTool } });
  assert.deepStrictEqual(calls.map((c) => c[0]), ['prepare_closing_check_receipts', 'request_kat_accounting']);
  assert.ok(calls.every((c) => c[2] === 'ai-team:reese'), 'Reese\'s own principal, no person\'s session');
  const kat = calls[1][1];
  assert.deepStrictEqual(kat.receipt_ids, [uid(70)]); assert.ok(/#5001 \$900\.00/.test(kat.summary));
  assert.ok(/#5002 \$350\.00 payable to Bedrock is Bedrock's management transfer fee: Bedrock's own receipt handling, never the owner ledger/.test(kat.treatment));
  assert.deepStrictEqual(a.kat_requests, [uid(80)]);
  await RB.closingFollowThrough(db, { propertyId: P, communityId: C, deps: { runWorkTool } });
  assert.strictEqual(calls.length, 2, 'prepared once, Kat asked once');
});

check('12/3 (8022): a message with no association still hands the check to Kat, under the lot\'s own association', async () => {
  const t = { library_documents: [{ id: PKT, community_id: C, extraction_notes: JSON.stringify(packet) }], homeowner_check_receipts: [{ id: uid(71), front_document_id: PKT, check_number: '5001', amount_cents: 90000, status: 'scanned' }], objectives: [], objective_events: [], properties: [{ id: P, community_id: C }] };
  const db = fakeDb(t);
  const scopes = [];
  const runWorkTool = async (name, ctx, input) => { scopes.push([name, [...ctx.principal.communities]]); if (name === 'request_kat_accounting') return { ok: true, objective_id: uid(81) }; return { ok: true }; };
  const a = await RB.closingFollowThrough(db, { propertyId: P, communityId: null, deps: { runWorkTool } });
  assert.deepStrictEqual(scopes.filter((s) => s[0] === 'request_kat_accounting'), [['request_kat_accounting', [C]]], JSON.stringify(scopes));
  assert.deepStrictEqual(a.kat_requests, [uid(81)]);
});

check('each stale check is referred to Kat once, worded "no deposit evidence located; deposit not established either way", never "not deposited"', async () => {
  const t = { objectives: [] };
  const db = fakeDb(t);
  const asked = [];
  const runWorkTool = async (name, ctx, input) => { asked.push(input); t.objectives.push({ id: uid(81), subject_key: `reese_accounting:${P}:y`, status: 'open', title: input.summary, next_action: input.summary, subject_refs: {} }); return { ok: true, objective_id: uid(81) }; };
  const c = { check_number: '7001', amount_cents: 90000, void_on: '2098-10-30', receipt_id: null, packet_id: PKT, community_id: C, lot: { property_id: P, lot_identity: '1 Example Way, Example Creek, property_id x, account 9900000001' },
    ladder: { rung: 'documented', rungs: { documented: [{ table: 'library_documents', id: PKT }], located: [], deposited: [], cleared: [], posted: [] } } };
  const r = await RB.referStaleCheck(db, c, { deps: { runWorkTool } });
  assert.ok(r.referred);
  const s = `${asked[0].summary} ${asked[0].treatment}`;
  assert.ok(/no deposit evidence located; deposit not established either way/.test(s));
  assert.ok(!/\bnot deposited\b/.test(s)); assert.ok(/combined deposits and the deposit detail/.test(s));
  const again = await RB.referStaleCheck(db, c, { deps: { runWorkTool } });
  assert.ok(again.existing); assert.strictEqual(asked.length, 1);
  // A referral made earlier under another wording (naming the check) is not duplicated either.
  const t2 = { objectives: [{ id: 'old', subject_key: `reese_accounting:${P}:z`, status: 'open', title: 'Check #7001 for review', next_action: 'x', subject_refs: {} }] };
  assert.ok((await RB.referStaleCheck(fakeDb(t2), c, { deps: { runWorkTool } })).existing);
});

check('the stale-check pass refers every stale check, not only the ones Reese works this pass', async () => {
  const t = { homeowner_check_receipts: [], homeowner_check_deposits: [], homeowner_receipt_identities: [], bank_rec_deposits: [], bank_statement_transactions: [], audit_events: [], objective_events: [], home_sales: [],
    objectives: [1, 2, 3, 4].map((i) => ({ id: `closing-${i}`, subject_key: `closing:${uid(i)}:2098-08-01`, owner_persona: 'reese', status: 'open', created_at: String(i), subject_refs: { packet_ids: [uid(500 + i)] } })),
    library_documents: [1, 2, 3, 4].map((i) => ({ id: uid(500 + i), community_id: C, uploaded_at: '2098-08-02', extraction_notes: JSON.stringify({ kind: 'closing_packet', property_id: uid(i), closing_date: '2098-08-01', checks: [{ check_number: `70${i}`, amount_cents: 10000 * i, check_date: `2098-0${i + 4}-01`, payee: 'Example Creek HOA', classification: 'ASSOCIATION_PAYMENT' }] }) })),
    properties: [1, 2, 3, 4].map((i) => ({ id: uid(i), street_address: `${i} Example Way`, community_id: C, trusted_account_number: `990000000${i}`, communities: { name: 'Example Creek' } })) };
  const db = fakeDb(t);
  const referred = [];
  const stale = await RB.staleCheckClosings(db, { now: new Date('2099-01-25T12:00:00Z'), deps: { refreshClosing: async (_s, { propertyId }) => ({ objective_id: `closing-${Number(propertyId.slice(-2))}` }), referStaleCheck: async (_s, c) => { referred.push(c.check_number); return { referred: true }; } } });
  assert.strictEqual(stale.length, 4); assert.deepStrictEqual(referred.sort(), ['701', '702', '703', '704']);
});

check('a backlog run cut off by a deploy is picked up again after 30 minutes', async () => {
  const old = new Date(Date.now() - 45 * 60000).toISOString(); const fresh = new Date().toISOString();
  const t = { objectives: [
    { id: 'a', subject_key: 'held_reply:reese:a', status: 'open', priority: 'normal', community_id: C, created_at: '1', subject_refs: { held_kind: 'backlog', email_id: uid(1), backlog_run: { status: 'running', started_at: old } } },
    { id: 'b', subject_key: 'held_reply:reese:b', status: 'open', priority: 'normal', community_id: C, created_at: '2', subject_refs: { held_kind: 'backlog', email_id: uid(2), backlog_run: { status: 'running', started_at: fresh } } },
    { id: 'c', subject_key: 'held_reply:reese:c', status: 'open', priority: 'normal', community_id: C, created_at: '3', subject_refs: { held_kind: 'backlog', email_id: uid(3), backlog_run: { status: 'done', rule: RB.NEEDS_REPLY_RULE } } } ],
    email_messages: [1, 2, 3].map((i) => ({ id: uid(i), received_at: `2099-01-0${i}`, has_attachments: false, community_id: C })) };
  const c = await RB.backlogCandidates(fakeDb(t));
  assert.deepStrictEqual(c.map((x) => x.objective_id), ['a']);
  // A message decided "no reply" under the earlier needs-reply rule is decided again once under the current rule.
  t.objectives[2].subject_refs.backlog_run = { status: 'done', decision: 'already_addressed' };
  assert.deepStrictEqual((await RB.backlogCandidates(fakeDb(t))).map((x) => x.objective_id).sort(), ['a', 'c']);
  t.objectives[2].subject_refs.backlog_run = { status: 'done', decision: 'already_addressed', rule: RB.NEEDS_REPLY_RULE };
  assert.deepStrictEqual((await RB.backlogCandidates(fakeDb(t))).map((x) => x.objective_id), ['a']);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();

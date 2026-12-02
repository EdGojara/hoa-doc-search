// Completion needs evidence (Ed 2026-12-02, permanent standard) and a teammate's correction request. Invented data only.
const assert = require('assert');
const C = require('../lib/team/completion_claims');
const IR = require('../lib/amanda/internal_replies');
const CR = require('../lib/team/correction_request');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

const UUID = '0718c8d3-1111-2222-3333-444455556666';

(async () => {
  console.log('completion needs evidence');

  await check('a claim that someone completed an action, with no record in the evidence, is caught (the 12/2 "Reese has applied" failure)', async () => {
    for (const d of ['Hi Martha, Reese has applied the $350.00 transfer fee check.', 'I posted the charge today.', 'The payment was deposited on 11/27.', 'Kat has recorded the receipt.', 'Emma paid the invoice this morning.', 'The check has been voided.'])
      assert.strictEqual(C.unverifiedClaims(d, '').length, 1, d);
    // the engine's own narrative is not a record
    assert.strictEqual(C.unverifiedClaims('Reese has applied the $350 check.', 'Done: Reese applied the $350 transfer fee check (clean to apply).').length, 1);
  });

  await check('a claim with a matching record (an id with the action or a completed status) passes', async () => {
    assert.deepStrictEqual(C.unverifiedClaims('Reese has applied the $350.00 check.', `Check receipt ${UUID} status posted for check #620695`), []);
    assert.deepStrictEqual(C.unverifiedClaims('Kat sent the statements to Ed.', 'Sent Items message <SA1PR18MB9276@namprd18.prod.outlook.com> sent 12/2'), []);
    assert.deepStrictEqual(C.unverifiedClaims('The payment was deposited on 11/27.', `Bank line ${UUID} deposited 11/27`), []);
  });

  await check('a quoted statement (the one a correction retracts) is not a claim; a negative record is not evidence', async () => {
    assert.deepStrictEqual(C.unverifiedClaims('I need to correct my earlier statement that "Reese has applied the $350.00 transfer fee check." That was incorrect.', ''), []);
    assert.strictEqual(C.unverifiedClaims('Reese has applied the $350.00 check.', 'Check receipts: no row for check 620695 has been recorded.').length, 1);
    assert.deepStrictEqual(C.unverifiedClaims('As of 12/2/2026 1:50 PM CT, neither Lennar Title check for 8022 Serene Meadow Lane has been recorded.', ''), []);
    assert.strictEqual(C.unverifiedClaims('No problem, Kat has posted it.', '').length, 1);
    assert.deepStrictEqual(C.unverifiedClaims('My earlier statement that Reese has applied the $350.00 transfer fee check was incorrect.', ''), []);
  });

  await check('negated, conditional and future statements are not claims', async () => {
    for (const d of ['My earlier message was incorrect: the $350 check has not been applied yet.', 'Reese will confirm once it is recorded.', 'Once Kat has posted it, she will let you know.', 'It needs to be filed before Friday.', 'I have attached the file.', 'Nothing has been posted to the ledger.'])
      assert.deepStrictEqual(C.unverifiedClaims(d, ''), [], d);
  });

  await check('every teammate send applies it: the internal gate holds an unverified completion claim before the send check', async () => {
    const db = { from: () => { const api = { select: () => api, eq: () => api, ilike: () => api, gte: () => api, limit: () => api, single: () => Promise.resolve({ data: { extracted: {} }, error: null }), maybeSingle: () => Promise.resolve({ data: null, error: null }), update: () => api, insert: () => api, then: (res) => Promise.resolve({ data: [{ email: 'staffer@bedrocktx.com', role: 'staff', is_active: true }], count: 0, error: null }).then(res) }; return api; } };
    let checked = 0;
    const inbound = { id: 'm1', mailbox: 'amanda-test@bedrocktx.com', direction: 'inbound', classification: 'internal', sender_email: 'staffer@bedrocktx.com', sender_name: 'Pat Staffer', subject: 'Re: check', body_full: 'Did the check post?', conversation_id: 'c1', internet_message_id: '<x@y>' };
    const r = await IR.handleInternal({ supabase: db, inbound, draft: { body: 'Hi Pat, Reese has applied the $350.00 check.', persona: 'amanda' }, env: {}, deps: { graphSend: { AMANDA_MAILBOX: 'amanda-test@bedrocktx.com' }, aiMailboxes: new Set(), route: { kind: 'internal' }, thread: { current: { quoted: [] }, messages: [] }, sendCheck: async () => { checked++; return { ok: true, needs_reply: true, issues: [] }; }, heldReplies: { recordHeld: async () => ({}) }, dryRun: true } });
    assert.strictEqual(r.action, 'review'); assert.ok(/unverified_completion_claim/.test(r.reasons[0])); assert.strictEqual(checked, 0);
  });

  await check('a correction is one request: Bedrock-only cc, the facts verified, runs once through the internal gate in the same thread', async () => {
    const rows = { email_messages: { id: 'm1', mailbox: require('../lib/email/graph_send').AMANDA_MAILBOX, direction: 'inbound', sender_email: 'staffer@bedrocktx.com', sender_name: 'Pat Staffer', subject: 'Re: 8022', conversation_id: 'c1' } };
    let refs = null;
    const db = { from: (t) => { const st = {}; const api = { select: () => api, eq: (c, v) => { if (c === 'subject_refs->correction->>state') st.cas = v; return api; }, in: () => api, limit: () => api,
      maybeSingle: () => Promise.resolve({ data: t === 'objectives' ? { id: 'obj1', owner_persona: 'amanda', status: 'open', subject_refs: refs } : rows[t] || null, error: null }),
      single: () => Promise.resolve({ data: { id: 'obj1' }, error: null }),
      insert: (row) => { if (t === 'objectives') refs = row.subject_refs; return api; },
      update: (p) => { if (p.subject_refs) refs = p.subject_refs; st.upd = true; return api; },
      then: (res) => Promise.resolve(st.upd ? { data: [{ id: 'obj1' }], error: null } : { data: [], error: null }).then(res) }; return api; } };
    assert.ok((await CR.requestCorrection(db, { inboundId: 'm1', cc: ['someone@example.com'], wrongStatement: 'x', verifiedStatus: 'y', evidence: 'z', requestedBy: 'r', ownerWords: 'w' })).error);
    const q = await CR.requestCorrection(db, { inboundId: 'm1', cc: ['reese@bedrocktx.com'], wrongStatement: 'Reese has applied the $350.00 transfer fee check', verifiedStatus: 'No check receipt or ledger row exists for check #620695.', evidence: 'homeowner_check_receipts: none for 620695', requestedBy: 'Claude Code on owner instruction', ownerWords: 'Have Amanda correct her statement' });
    assert.ok(q.objective_id, JSON.stringify(q));
    const calls = [];
    const r = await CR.runOne(db, 'obj1', { draft: async () => ({ body: 'Hi Pat, my earlier note was incorrect: the $350 check has not been applied yet. Reese owns the closing and will confirm once it is recorded.' }),
      handleInternal: async (a) => { calls.push(a); return { action: 'sent', result: { status: 'sent' } }; } });
    assert.strictEqual(r.state, 'sent'); assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].draft.cc, ['reese@bedrocktx.com']); assert.strictEqual(calls[0].claimSuffix, 'correction:obj1');
    assert.ok(/VERIFIED STATUS/.test(calls[0].draft.evidence)); assert.strictEqual(calls[0].deps.initiatedBy, 'claude_code');
    const again = await CR.runOne(db, 'obj1', { handleInternal: async () => { throw new Error('second send'); } });
    assert.notStrictEqual(again.state, 'sent');   // never twice
  });

  if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nall completion-evidence tests passed');
})();

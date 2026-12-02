// A teammate delivers a finished report package (Ed 2026-12-02, lib/team/report_delivery). Invented data only.
const assert = require('assert');
const crypto = require('crypto');
const RD = require('../lib/team/report_delivery');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

const OWNER = require('../lib/auth/owner_email').OWNER_EMAIL;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const FILES = { 'Statements.pdf': Buffer.from('%PDF statements'), 'Budget.pdf': Buffer.from('%PDF budget'), 'Budget.xlsx': Buffer.from('xlsx-bytes'), 'Summary.pdf': Buffer.from('%PDF summary') };
const docs = () => Object.entries(FILES).map(([name, buf]) => ({ storage_path: `reports/x/${name}`, name, mime: /xlsx$/.test(name) ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf', size: buf.length, sha256: sha(buf) }));

function fakeDb({ staff = [] } = {}) {
  const inserts = []; const updates = [];
  const from = (table) => {
    const st = { table, filters: [] };
    const api = {
      select() { return api; }, eq(c, v) { st.filters.push([c, v]); return api; }, ilike(c, v) { st.filters.push([c, v]); return api; }, in() { return api; }, like() { return api; }, order() { return api; }, limit() { return api; }, is() { return api; },
      insert(row) { inserts.push([table, row]); st.insert = row; return api; },
      update(p) { updates.push([table, p]); st.update = p; return api; },
      single() { return Promise.resolve({ data: { id: `${table}-${inserts.length}` }, error: null }); },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      then(res, rej) {
        if (table === 'user_profiles') { const e = (st.filters.find((f) => f[0] === 'email') || [])[1]; return Promise.resolve({ data: staff.filter((u) => u.email === e), error: null }).then(res, rej); }
        if (table === 'objectives' && st.update) return Promise.resolve({ data: [{ id: 'obj1', subject_refs: st.update.subject_refs }], error: null }).then(res, rej);
        return Promise.resolve({ data: [], error: null }).then(res, rej);
      },
    };
    return api;
  };
  return { from, inserts, updates };
}
const storage = (files = FILES) => ({ from: () => ({ download: async (p) => { const n = p.split('/').pop(); return files[n] ? { data: { arrayBuffer: async () => files[n] }, error: null } : { data: null, error: { message: 'missing' } }; } }) });
const obj = (state = 'drafting', extra = {}) => ({ id: 'obj1', owner_persona: 'kat', subject_refs: { kind: 'report_delivery', delivery: { state, persona: 'kat', to: OWNER, title: 'Waterview 10/31 statements and 2027 proposed budget', documents: docs(), requested_by: 'Claude Code on owner instruction', owner_words: 'have Kat ... email them to me', trigger_provenance: 'claude_code_assisted', requested_at: new Date().toISOString(), ...extra } } });
const COVER = { subject: 'Waterview: 10/31 statements, 2027 proposed budget and summary', body: 'Hi Ed,\n\nAttached are the four final documents. Through 10/31 operating income was $100 and expenses $80. The 2027 budget assumes the current rate. No material open items are stated.', figures: ['income $100 (Statements.pdf)'] };
function deps(o = {}) {
  const sent = [];
  return {
    sent, storage: storage(), authority: { id: 'auth-kat', persona: 'kat', action_class: 'routine_correspondence', version: 1, granted_via: '631' },
    graphSend: { personaMailbox: () => 'kat-test@bedrocktx.com', AMANDA_MAILBOX: 'a@bedrocktx.com' },
    draftCover: async () => COVER, sendCheck: async () => ({ ok: true, needs_reply: true, issues: [] }),
    sendAs: async (a) => { sent.push(a); return { sent: true, internetMessageId: '<m1@x>' }; },
    sentProof: async () => ({ found: true, id: 'g1', internetMessageId: '<m1@x>', sentDateTime: '2026-12-02T15:00:00Z', subject: COVER.subject, to: [OWNER], cc: [], attachments: Object.entries(FILES).map(([name, b]) => ({ name, size: b.length + 300 })) }),
    verifyDelayMs: 0, ...o,
  };
}

(async () => {
  console.log('report delivery (a teammate delivers a finished package)');

  await check('recipient: the owner or active Bedrock staff, one address, never outside Bedrock', async () => {
    const db = fakeDb({ staff: [{ email: 'pat@bedrocktx.com', role: 'staff', is_active: true }] });
    assert.strictEqual((await RD.recipientAllowed(db, OWNER)).ok, true);
    assert.strictEqual((await RD.recipientAllowed(db, 'pat@bedrocktx.com')).ok, true);
    for (const bad of ['president@someboard.org', 'board@example.com', `${OWNER}, pat@bedrocktx.com`, 'former@bedrocktx.com', '']) assert.strictEqual((await RD.recipientAllowed(db, bad)).ok, false, bad);
  });

  await check('a request needs stored documents with SHA-256, at most four, and a named requester', async () => {
    const db = fakeDb();
    assert.ok((await RD.requestDelivery(db, { to: OWNER, title: 'x', documents: [{ storage_path: 'a', name: 'a.pdf' }], requestedBy: 'r' })).error);
    assert.ok((await RD.requestDelivery(db, { to: 'board@example.com', title: 'x', documents: docs(), requestedBy: 'r' })).error);
    assert.ok((await RD.requestDelivery(db, { to: OWNER, title: 'x', documents: [...docs(), ...docs()], requestedBy: 'r' })).error);
  });

  await check('delivery: reviewed, checked, sent from her own mailbox with all four files, verified in Sent Items, audited', async () => {
    const db = fakeDb(); const d = deps();
    const r = await RD.deliver(db, obj(), d);
    assert.strictEqual(r.state, 'verified', JSON.stringify(r));
    assert.strictEqual(d.sent.length, 1);
    assert.strictEqual(d.sent[0].from, 'kat-test@bedrocktx.com');
    assert.strictEqual(d.sent[0].to, OWNER);
    assert.ok(!d.sent[0].cc);
    assert.deepStrictEqual(d.sent[0].attachments.map((a) => a.name).sort(), Object.keys(FILES).sort());
    assert.ok(d.sent[0].text.includes('Prepared by Kat Reed | Accounting Manager / Bedrock Association Management | trustEd'));
    assert.ok(!/claude/i.test(d.sent[0].text));
    const receipt = db.inserts.find(([t, row]) => t === 'outbound_email_drafts')[1];
    assert.strictEqual(receipt.status, 'send_requested');   // written before the send
    assert.strictEqual(receipt.provenance, 'teammate_independent');
    assert.strictEqual(receipt.policy.trigger_provenance, 'claude_code_assisted');
    const audit = db.inserts.find(([t]) => t === 'audit_events')[1];
    assert.strictEqual(audit.actor_persona, 'kat'); assert.strictEqual(audit.delegated_authority_id, 'auth-kat'); assert.strictEqual(audit.provenance, 'teammate_independent');
  });

  await check('a changed or missing file, a tool name in the draft, a commitment, or a failed send check holds it: nothing sent', async () => {
    const changed = { ...FILES, 'Budget.xlsx': Buffer.from('different') };
    for (const [why, o] of [['changed file', { storage: storage(changed) }], ['missing file', { storage: storage({ 'Budget.pdf': FILES['Budget.pdf'] }) }],
      ['tool name', { draftCover: async () => ({ ...COVER, body: COVER.body + ' Prepared with Claude.' }) }],
      ['commitment', { draftCover: async () => ({ ...COVER, body: 'Hi Ed, I have approved the payment to the vendor.' }) }],
      ['send check', { sendCheck: async () => ({ ok: false, needs_reply: true, issues: ['states a figure the documents do not show'] }) }],
      ['no authority', { authority: null }]]) {
      const d = deps(o);
      const r = await RD.deliver(fakeDb(), obj(), d);
      assert.strictEqual(r.state, 'held', why); assert.strictEqual(d.sent.length, 0, why);
    }
  });

  await check('a file missing on the sent message is reported, never resent; a request mid-send is only verified', async () => {
    const d = deps({ sentProof: async () => ({ found: true, id: 'g1', internetMessageId: '<m1@x>', sentDateTime: 't', subject: COVER.subject, to: [OWNER], cc: [], attachments: [{ name: 'Budget.pdf', size: 1 }] }) });
    const r = await RD.deliver(fakeDb(), obj(), d);
    assert.strictEqual(r.state, 'sent_incomplete'); assert.strictEqual(d.sent.length, 1);
    const d2 = deps();
    const db = fakeDb();
    const orig = db.from; db.from = (t) => { const a = orig(t); if (t === 'objectives') { const then = a.then; a.then = (res, rej) => (a.__list ? Promise.resolve({ data: [obj('sending', { receipt_id: 'r1', subject: COVER.subject })], error: null }).then(res, rej) : then(res, rej)); a.like = () => { a.__list = true; return a; }; } return a; };
    const out = await RD.runPending(db, d2);
    assert.strictEqual(d2.sent.length, 0);   // never a second send
    assert.strictEqual(out.delivered, 1);
  });

  await check('the cover-note prompt asks for results, budget assumptions and open items from the documents only, and no tool names', async () => {
    const p = RD.draftPrompt({ t: { name: 'Kat Reed', title: 'Accounting Manager' }, d: obj().subject_refs.delivery, ownerWords: 'x' });
    assert.ok(/financial results/.test(p) && /budget assumptions/.test(p) && /outstanding accounting issues/.test(p) && /ONLY figures/.test(p) && /Never mention software, tools, AI/.test(p));
  });

  if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nall report delivery tests passed');
})();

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
    pdfText: async (b) => `TEXT OF ${b.toString()}: Total fund balance 1,603,975.98 and operating income 100 for the period shown here.`,
    consistencyReview: async () => ({ ok: true, issues: [] }),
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

  await check('Kat validates the GENERATED documents: a blank summary over non-zero detail, a cross-file contradiction or an unreadable PDF holds it', async () => {
    const D = '–';
    const blank = `PROPOSED 2027 BUDGET SUMMARY\nTotal revenue${D}${D}${D}${D}${D}\nAssessments${D}${D}${D}${D}${D}\nDETAIL\nAssessments720,165.00720,165.00\nTotal revenue1,013,994.001,013,994.00`;
    assert.ok(RD.zeroSummaryIssues([{ name: 'Budget.pdf', text: blank }]).length >= 2);
    assert.strictEqual(RD.zeroSummaryIssues([{ name: 'Budget.pdf', text: `Total revenue${D}${D}${D}` }, { name: 'Budget.xlsx', workbook: [{ label: 'total revenue', nonzero: true }] }]).length, 1);
    assert.deepStrictEqual(RD.zeroSummaryIssues([{ name: 'Budget.pdf', text: `Other revenue${D}${D}${D}\nTotal revenue720,165.00720,165.00` }]), []);   // a real zero line is fine
    assert.deepStrictEqual(RD.zeroSummaryIssues([{ name: 'Statements.pdf', text: `Reserve & investment accounts${D}222,860.53${D}222,860.53` }]), []);
    for (const [why, o] of [['zero summary', { pdfText: async (b) => (b.toString().includes('budget') ? blank : 'Statements text long enough for review purposes, total fund balance 1,603,975.98.') }],
      ['contradiction', { consistencyReview: async () => ({ ok: false, issues: ['Summary.pdf total fund balance 1,603,976 vs Statements.pdf 1,503,976'] }) }],
      ['review failed', { consistencyReview: async () => ({ ok: false, issues: ['document review failed: timeout'] }) }],
      ['unreadable pdf', { pdfText: async () => null }]]) {
      const d = deps(o);
      const r = await RD.deliver(fakeDb(), obj(), d);
      assert.strictEqual(r.state, 'held', why); assert.strictEqual(d.sent.length, 0, why);
      assert.ok(r.reasons.some((x) => /^document (check|review)|could not be read/.test(x)), `${why}: ${r.reasons}`);
    }
  });

  await check('the send check sees the text of every attached PDF, not only the workbook', async () => {
    let seen = null;
    const d = deps({ sendCheck: async (a) => { seen = a; return { ok: true, needs_reply: true, issues: [] }; } });
    await RD.deliver(fakeDb(), obj(), d);
    for (const n of ['Statements.pdf', 'Budget.pdf', 'Summary.pdf']) assert.ok(seen.evidence.includes(`===== ${n}`), n);
    assert.ok(seen.evidence.includes('TEXT OF %PDF statements'));
    assert.ok(seen.evidenceMax >= 40000);
    const IR = require('../lib/amanda/internal_replies');
    const long = 'A'.repeat(20000) + 'TAIL';
    assert.ok(IR.checkPrompt({ inbound: { subject: 's' }, thread: '', draft: 'x', evidence: long, evidenceMax: 45000 }).includes('TAIL'));
    assert.ok(!IR.checkPrompt({ inbound: { subject: 's' }, thread: '', draft: 'x', evidence: long }).includes('TAIL'));   // the default is unchanged
  });

  await check('supersede refuses a request it cannot find (nothing written)', async () => {
    const db = fakeDb();
    const r = await RD.supersedeRequest(db, 'nope', { documents: docs(), requestedBy: 'r', reason: 'v3' });
    assert.ok(r.error); assert.strictEqual(db.updates.length, 0);
  });

  await check('the drafter reads every text block through the shared JSON reader and retries ONE unreadable answer', async () => {
    const t = { name: 'Kat Reed', first: 'Kat', title: 'Accounting Manager' };
    const d = obj().subject_refs.delivery;
    const files = [{ name: 'Summary.pdf', mime: 'application/pdf', buf: Buffer.from('%PDF x') }];
    const answers = [{ content: [], stop_reason: 'end_turn' }, { content: [{ type: 'text', text: 'Here it is:\n{"subject":"S","body":"Hi Ed,\nAttached are the files.","figures_used":["a"]}' }] }];
    let calls = 0;
    const client = { messages: { create: async (req) => { calls++; assert.strictEqual(req.max_tokens, 3000); return answers.shift(); } } };
    const r = await RD.draftCover({ t, d, files, ownerWords: 'x' }, { client });
    assert.strictEqual(calls, 2); assert.strictEqual(r.attempts, 2); assert.ok(/Attached are the files/.test(r.body));
    let n = 0;
    const bad = { messages: { create: async () => { n++; return { content: [{ type: 'text', text: 'no json here' }] }; } } };
    const e = await RD.draftCover({ t, d, files, ownerWords: 'x' }, { client: bad });
    assert.ok(e.error && /unreadable twice/.test(e.error)); assert.strictEqual(n, 2);   // never a third call
  });

  await check('the consistency review asks the workbook to agree with the PDF line for line', async () => {
    let prompt = '';
    const client = { messages: { create: async (req) => { prompt = req.messages[0].content; return { content: [{ type: 'text', text: '{"consistent": true, "issues": []}' }] }; } } };
    const r = await RD.consistencyReview([{ name: 'Budget.pdf', text: 'x' }, { name: 'Budget.xlsx', workbookText: 'y' }], { client });
    assert.strictEqual(r.ok, true); assert.ok(/workbook must agree with the PDF line for line/.test(prompt));
  });

  await check('the request can govern the note: instructions lead the prompt; a required word missing or an excluded word present holds it', async () => {
    const cover = { instructions: 'DRAFT designation; 2026 results and reserve position only; no 2027 budget content', must_include: ['DRAFT'], must_not_mention: ['2027'] };
    const o = obj('drafting', { context: { cover } });
    const p = RD.draftPrompt({ t: { name: 'Kat Reed', title: 'Accounting Manager' }, d: o.subject_refs.delivery, ownerWords: 'x' });
    assert.ok(/WHAT THE NOTE COVERS/.test(p) && /must contain the exact text "DRAFT"/.test(p) && /must not mention "2027"/.test(p));
    const ok = deps({ draftCover: async () => ({ ...COVER, subject: 'DRAFT: Waterview 10/31 statements', body: 'Hi Ed,\n\nAttached is the DRAFT 10/31 package. Through 10/31 the operating deficit was $166,328.' }) });
    assert.strictEqual((await RD.deliver(fakeDb(), obj('drafting', { context: { cover } }), ok)).state, 'verified');
    for (const body of ['Hi Ed, attached are the 10/31 statements.', 'Hi Ed, the DRAFT statements; the 2027 budget keeps $615.']) {
      const d = deps({ draftCover: async () => ({ ...COVER, subject: 'Waterview 10/31', body }) });
      const r = await RD.deliver(fakeDb(), obj('drafting', { context: { cover } }), d);
      assert.strictEqual(r.state, 'held', body); assert.strictEqual(d.sent.length, 0);
    }
  });

  await check('the consistency review reads the JSON through the shared reader, retries ONE truncated answer, and never passes an unreadable one', async () => {
    const docs2 = [{ name: 'A.pdf', text: 'x' }];
    const answers = [{ content: [{ type: 'text', text: 'Let me compare the documents carefully. First the balance sheet' }], stop_reason: 'max_tokens' }, { content: [{ type: 'text', text: '{"consistent": true, "issues": []}' }] }];
    let calls = 0;
    const r = await RD.consistencyReview(docs2, { client: { messages: { create: async (req) => { calls++; assert.strictEqual(req.max_tokens, 3000); return answers.shift(); } } } });
    assert.deepStrictEqual([r.ok, r.attempts, calls], [true, 2, 2]);
    let n = 0;
    const bad = await RD.consistencyReview(docs2, { client: { messages: { create: async () => { n++; return { content: [{ type: 'text', text: 'analysis without an answer' }], stop_reason: 'max_tokens' }; } } } });
    assert.strictEqual(bad.ok, false); assert.ok(/unreadable twice/.test(bad.issues[0])); assert.strictEqual(n, 2);
    const contra = await RD.consistencyReview(docs2, { client: { messages: { create: async () => ({ content: [{ type: 'text', text: '{"consistent": false, "issues": ["A.pdf vs B.pdf"]}' }] }) } } });
    assert.strictEqual(contra.ok, false);
  });

  await check('the cover-note prompt asks for results, budget assumptions and open items from the documents only, and no tool names', async () => {
    const p = RD.draftPrompt({ t: { name: 'Kat Reed', title: 'Accounting Manager' }, d: obj().subject_refs.delivery, ownerWords: 'x' });
    assert.ok(/financial results/.test(p) && /budget assumptions/.test(p) && /outstanding accounting issues/.test(p) && /ONLY figures/.test(p) && /Never mention software, tools, AI/.test(p));
  });

  if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nall report delivery tests passed');
})();

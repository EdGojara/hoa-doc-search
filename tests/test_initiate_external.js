// Owner-instructed outside message (Ed 2026-12-03: "Have Amanda send Francis's email now through her existing
// authorized sending workflow."). lib/team/initiate_external: refused without a verified owner instruction, refused
// for a protected (Bedrock) mailbox, held on the disclosure scan, audit written on a send. In-memory database only;
// no model, no Graph.
const assert = require('assert');
const IE = require('../lib/team/initiate_external');
const OI = require('../lib/team/owner_instructions');

let failed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

function fakeDb() {
  const tables = { outbound_email_drafts: [], audit_events: [] };
  let n = 0;
  const q = (table) => {
    const st = { filters: [], op: 'select', row: null, patch: null };
    const rows = () => (tables[table] || (tables[table] = [])).filter((r) => st.filters.every(([k, v]) => r[k] === v));
    const api = {
      select() { return api; }, limit() { return api; }, order() { return api; }, is() { return api; },
      eq(k, v) { st.filters.push([k, v]); return api; },
      insert(row) { st.op = 'insert'; st.row = row; return api; },
      update(p) { st.op = 'update'; st.patch = p; return api; },
      single() { return api.then((r) => r); },
      then(res, rej) {
        let out;
        if (st.op === 'insert') { const r = { id: `id-${++n}`, ...st.row }; tables[table].push(r); out = { data: { id: r.id }, error: null }; }
        else if (st.op === 'update') { const rs = rows(); rs.forEach((r) => Object.assign(r, st.patch)); out = { data: rs, error: null }; }
        else out = { data: rows(), error: null };
        return Promise.resolve(out).then(res, rej);
      },
    };
    return api;
  };
  return { from: q, tables };
}

const SHA = 'a'.repeat(64);
const ED = "Have Amanda send Francis's email now through her existing authorized sending workflow.";
function ins(over = {}) {
  return {
    kind: 'owner_instruction', action: 'external_message', persona: 'amanda', objective_id: 'obj-1', title: 'Stripe question',
    request: 'Ask Francis whether our platform may charge a 3.75% payment service fee on credit and debit cards through Connect application fees. We are launching tonight.',
    instruction: ED, instructions: [{ instruction: ED, source: { channel: 'owner_chat', session_id: 's1', message_uuid: 'm1', line_sha256: SHA } }],
    source: { channel: 'owner_chat', session_id: 's1', message_uuid: 'm1', line_sha256: SHA }, provenance: 'claude_code_assisted', constraints: ['Do not Cc Ed.'],
    params: { to: 'fballesteros@sales.stripe.com', recipient_name: 'Francis Ballesteros', role_class: 'vendor_general', subject: 'Re: Stripe || BedRock' },
    ...over,
  };
}
const graph = (calls) => ({ AMANDA_MAILBOX: 'amandaalbright@bedrocktx.com', ED_MAILBOX: 'egojara@bedrocktx.com', personaMailbox: () => 'x@bedrocktx.com',
  sendAs: async (m) => { calls.push(m); return { sent: true, internetMessageId: '<abc@x>' }; } });
const authority = { id: 'auth-1', action_class: 'routine_correspondence', version: 1, granted_via: 'migration 631' };
const okCheck = async () => ({ ok: true, needs_reply: true, issues: [] });
const deps = (calls, over = {}) => ({ graphSend: graph(calls), authority, sendCheck: okCheck, verifyDelayMs: 0,
  draft: async () => ({ subject: 'Re: Stripe || BedRock', body: 'Hi Francis,\n\nCould you confirm whether our platform can charge a 3.75% payment service fee on credit and debit card payments through Connect application fees? We are launching tonight, so a quick answer would help.\n\nThank you,\nAmanda' }),
  sentProof: async () => ({ found: true, id: 'graph-id-1', internetMessageId: '<abc@x>', sentDateTime: '2026-12-04T00:00:00Z', subject: 'Re: Stripe || BedRock', to: ['fballesteros@sales.stripe.com'], cc: [] }),
  ...over });

t('refused without a verified owner instruction (no source hash)', async () => {
  const db = fakeDb(); const calls = [];
  const bad = ins({ instructions: [{ instruction: ED, source: { channel: 'owner_chat', session_id: 's1', message_uuid: 'm1' } }] });
  const r = await IE.initiate(db, bad, deps(calls));
  assert.strictEqual(r.ok, false); assert.ok(r.refused); assert.match(r.error, /verified source/);
  assert.strictEqual(calls.length, 0); assert.strictEqual(db.tables.outbound_email_drafts.length, 0);
});

t('refused when not an owner instruction at all (her own initiative)', async () => {
  const db = fakeDb(); const calls = [];
  const r = await IE.initiate(db, ins({ kind: 'teammate_idea' }), deps(calls));
  assert.ok(r.refused); assert.strictEqual(calls.length, 0);
});

t('refused when Ed\'s words do not name the recipient', async () => {
  const db = fakeDb(); const calls = [];
  const r = await IE.initiate(db, ins({ params: { ...ins().params, to: 'someone@vendor.com', recipient_name: 'Pat Smith' } }), deps(calls));
  assert.ok(r.refused); assert.match(r.error, /do not name the recipient/); assert.strictEqual(calls.length, 0);
});

t('refused for a protected mailbox: a Bedrock staff, owner or archive recipient', async () => {
  for (const to of ['mbravo@bedrocktx.com', 'egojara@bedrocktx.com', 'archive1emails@bedrocktx.com']) {
    const db = fakeDb(); const calls = [];
    const r = await IE.initiate(db, ins({ params: { ...ins().params, to, recipient_name: 'Francis' } }), deps(calls));
    assert.ok(r.refused, to); assert.match(r.error, /protected mailbox/); assert.strictEqual(calls.length, 0);
  }
  assert.throws(() => IE.validateSpec({ persona: 'amanda', params: { ...ins().params, to: 'mbravo@bedrocktx.com' } }), /Bedrock mailbox/);
});

t('refused with a Cc, outside her role class, or without her authority', async () => {
  const calls = [];
  assert.ok((await IE.initiate(fakeDb(), ins({ params: { ...ins().params, cc: 'egojara@bedrocktx.com' } }), deps(calls))).refused);
  assert.ok((await IE.initiate(fakeDb(), ins({ params: { ...ins().params, role_class: 'homeowner' } }), deps(calls))).refused);
  assert.ok((await IE.initiate(fakeDb(), ins(), deps(calls, { authority: null }))).refused);
  assert.strictEqual(calls.length, 0);
});

t('disclosure scan holds the message: staged for a person, nothing sent', async () => {
  const db = fakeDb(); const calls = [];
  const r = await IE.initiate(db, ins(), deps(calls, { draft: async () => ({ subject: 'Re: Stripe || BedRock', body: 'Hi Francis,\n\nGiven Stripe\'s processing fees and our margins, can we charge 3.75%?\n\nThank you,\nAmanda' }) }));
  assert.strictEqual(r.ok, false); assert.ok(r.held); assert.ok(r.reasons.some((x) => /disclosure_/.test(x)), r.reasons.join(','));
  assert.strictEqual(calls.length, 0);
  const staged = db.tables.outbound_email_drafts;
  assert.strictEqual(staged.length, 1); assert.strictEqual(staged[0].status, 'draft'); assert.strictEqual(db.tables.audit_events.length, 0);
});

t('send check failure holds; a held draft is never redrafted', async () => {
  const db = fakeDb(); const calls = [];
  const r = await IE.initiate(db, ins(), deps(calls, { sendCheck: async () => ({ ok: false, needs_reply: true, issues: ['commits'] }) }));
  assert.ok(r.held); assert.strictEqual(calls.length, 0);
  const again = await IE.initiate(db, ins(), deps(calls));
  assert.ok(again.held); assert.strictEqual(calls.length, 0);
});

t('sends from her own mailbox, signed, one recipient, no Cc; receipt verified; audit written; never twice', async () => {
  const db = fakeDb(); const calls = [];
  const r = await IE.initiate(db, ins(), deps(calls));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].from, 'amandaalbright@bedrocktx.com'); assert.strictEqual(calls[0].to, 'fballesteros@sales.stripe.com');
  assert.ok(!calls[0].cc); assert.ok(/cid:headshot/.test(calls[0].html), 'branded signature');
  const rc = db.tables.outbound_email_drafts[0];
  assert.strictEqual(rc.status, 'sent'); assert.strictEqual(rc.sent_internet_message_id, '<abc@x>'); assert.strictEqual(rc.provenance, 'teammate_independent');
  assert.strictEqual(rc.policy.trigger.provenance, 'claude_code_assisted');
  const a = db.tables.audit_events;
  assert.strictEqual(a.length, 1); assert.strictEqual(a[0].action, 'email_initiated_under_standing_authority'); assert.strictEqual(a[0].actor_persona, 'amanda');
  assert.strictEqual(a[0].delegated_authority_id, 'auth-1'); assert.strictEqual(a[0].actor_user_id, null);
  assert.strictEqual(r.sent.graph_message_id, 'graph-id-1');
  const again = await IE.initiate(db, ins(), deps(calls));
  assert.ok(again.already); assert.strictEqual(calls.length, 1, 'never sent twice');
});

t('Cc: only the owner, only when his recorded words ask to be copied', async () => {
  const COPY = 'Send the email to Francis at Stripe immediately. Copy me on the email.';
  const withCopy = (cc) => ins({ instruction: COPY, instructions: [{ instruction: COPY, source: { channel: 'owner_chat', session_id: 's1', message_uuid: 'm2', line_sha256: SHA } }], params: { ...ins().params, cc } });
  let calls = []; let db = fakeDb();
  const r = await IE.initiate(db, withCopy('egojara@bedrocktx.com'), deps(calls));
  assert.strictEqual(r.ok, true, JSON.stringify(r)); assert.strictEqual(calls[0].cc, 'egojara@bedrocktx.com'); assert.strictEqual(db.tables.outbound_email_drafts[0].cc, 'egojara@bedrocktx.com');
  calls = [];
  assert.ok((await IE.initiate(fakeDb(), withCopy('mbravo@bedrocktx.com'), deps(calls))).refused);
  assert.ok((await IE.initiate(fakeDb(), withCopy('someone@vendor.com'), deps(calls))).refused);
  assert.ok((await IE.initiate(fakeDb(), ins({ params: { ...ins().params, cc: 'egojara@bedrocktx.com' } }), deps(calls))).refused, 'not asked -> refused');
  assert.strictEqual(calls.length, 0);
  assert.throws(() => IE.validateSpec({ persona: 'amanda', params: { ...ins().params, cc: 'mbravo@bedrocktx.com' } }), /only Cc/);
});

t('owner_instructions knows the action and validates its spec at record time', async () => {
  assert.ok(OI.ACTIONS.external_message);
  assert.doesNotThrow(() => IE.validateSpec({ persona: 'amanda', params: ins().params }));
  // Claire holds routine homeowner correspondence since Ed 2026-12-04 (migration 658); Miranda (enforcement) holds none.
  assert.throws(() => IE.validateSpec({ persona: 'miranda', params: ins().params }), /role/);
  assert.throws(() => IE.validateSpec({ persona: 'amanda', params: { ...ins().params, role_class: '' } }), /role_class/);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log('  ok  ', name); } catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();

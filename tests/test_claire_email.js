// Claire answers homeowner email (Ed 2026-12-04: "Extend Claire's routine correspondence authority to homeowner
// emails as originally authorized, using the same safeguards as portal correspondence."). lib/comms/claire_email:
// the portal's safeguards, identity by own address, sensitivity, then the shared gate. No model, no Graph.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://placeholder.invalid';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'placeholder';
const assert = require('assert');
// lib/comms/release stand-in (Ed 2026-12-04 release gate): community 'c-real' is a real association not yet released.
const REL_PATH = require.resolve('../lib/comms/release');
require.cache[REL_PATH] = { id: REL_PATH, filename: REL_PATH, loaded: true, exports: {
  released: async (id) => (id === 'c-real' ? { released: false, why: 'not_released' } : { released: true, why: 'released' }), releasedEverywhere: () => false,
} };
const CE = require('../lib/comms/claire_email');

let failed = 0; const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const CLAIRE = require('../lib/email/graph_send').personaMailbox('claire');

const inb = (over = {}) => ({ id: 'e-1', direction: 'inbound', mailbox: CLAIRE, classification: 'homeowner_request', community_id: 'c-1',
  resolved_contact_id: 'k-1', resolved_property_id: 'p-1', identified_by_email: true, sender_email: 'owner@example.com',
  subject: 'Pool hours', body_full: 'When does the pool open for the season?', has_attachments: false, ...over });
const dr = (over = {}) => ({ subject: 'Re: Pool hours', body: 'Hi Pat,\n\nThe pool opens Memorial Day weekend.\n\nClaire', status: 'pending', drafted_as: 'claire', generic_drafter: true, ...over });

function db() {
  const updates = [];
  return { updates, from: (table) => {
    const api = { select: () => api, eq: () => api, maybeSingle: async () => ({ data: table === 'properties' ? { street_address: '101 Oak Lane' } : null, error: null }),
      update: (patch) => { updates.push({ table, patch }); return { eq: async () => ({ error: null }) }; } };
    return api;
  } };
}
function deps(over = {}) {
  const held = []; const gate = [];
  return { held, gate, d: {
    lifecycle: { canDo: async (_action, id) => ({ allowed: id !== 'c-gone' }) },
    correspondence: { enabled: () => true, loadAuthority: async () => ({ id: 'auth-claire' }) },
    heldReplies: { recordHeld: async (_s, a) => { held.push(a); return {}; } },
    drv: { findOpenCaseForProperty: async () => null, looksLikeDrvResponse: () => false },
    internalReplies: { handleExternal: async (a) => { gate.push(a); return { action: 'sent', reasons: [] }; } },
    ...over,
  } };
}

t('eligible: only Claire\'s mailbox, a homeowner request, a pending draft written by Claire\'s engine', () => {
  assert.ok(CE.eligible({ inbound: inb(), draft: dr() }));
  assert.ok(!CE.eligible({ inbound: inb({ mailbox: 'someone@bedrocktx.com' }), draft: dr() }));
  assert.ok(!CE.eligible({ inbound: inb({ classification: 'vendor_general' }), draft: dr() }));
  assert.ok(!CE.eligible({ inbound: inb(), draft: dr({ drafted_as: 'miranda' }) }));
  assert.ok(!CE.eligible({ inbound: inb(), draft: dr({ body: '  ' }) }));
  assert.ok(!CE.eligible({ inbound: inb({ direction: 'outbound' }), draft: dr() }));
  assert.ok(!CE.eligible({ inbound: inb(), draft: null }));
});

t('routine and identified: through the shared gate as Claire, not as a generic draft', async () => {
  const x = deps();
  const r = await CE.respond(db(), { inbound: inb(), draft: dr(), deps: x.d });
  assert.strictEqual(r.action, 'sent'); assert.strictEqual(x.gate.length, 1);
  assert.strictEqual(x.gate[0].draft.persona, 'claire'); assert.strictEqual(x.gate[0].draft.generic_drafter, false);
  assert.strictEqual(x.held.length, 0);
});

t('before migration 658 (no authority) or with the switch off: nothing runs, no item, as before', async () => {
  let x = deps({ correspondence: { enabled: () => true, loadAuthority: async () => null } });
  let r = await CE.respond(db(), { inbound: inb({ has_attachments: true }), draft: dr(), deps: x.d });
  assert.deepStrictEqual(r.reasons, ['routine_correspondence_not_granted']); assert.strictEqual(x.held.length, 0); assert.strictEqual(x.gate.length, 0);
  x = deps({ correspondence: { enabled: () => false, loadAuthority: async () => ({ id: 'a' }) } });
  r = await CE.respond(db(), { inbound: inb(), draft: dr(), deps: x.d });
  assert.deepStrictEqual(r.reasons, ['routine_correspondence_off']); assert.strictEqual(x.held.length, 0);
});

t('before release: a real association gets no automatic reply and no item', async () => {
  const x = deps();
  const r = await CE.respond(db(), { inbound: inb({ community_id: 'c-real' }), draft: dr(), deps: x.d });
  assert.deepStrictEqual(r.reasons, ['not_released']); assert.strictEqual(x.gate.length, 0); assert.strictEqual(x.held.length, 0);
});

t('former client association: nothing, no item', async () => {
  const x = deps();
  const r = await CE.respond(db(), { inbound: inb({ community_id: 'c-gone' }), draft: dr(), deps: x.d });
  assert.deepStrictEqual(r.reasons, ['former_client']); assert.strictEqual(x.gate.length, 0); assert.strictEqual(x.held.length, 0);
});

t('asked for a person: no send, high priority, Amanda item', async () => {
  const x = deps(); const d = db();
  const r = await CE.respond(d, { inbound: inb({ body_full: 'Can I please talk to a real person about this?' }), draft: dr(), deps: x.d });
  assert.strictEqual(r.action, 'person'); assert.strictEqual(x.gate.length, 0); assert.strictEqual(x.held.length, 1);
  assert.ok(d.updates.some((u) => u.patch.priority === 'high'));
});

t('attachments, legal, open violation: drafted for a person, never sent', async () => {
  for (const [over, depOver] of [[{ has_attachments: true }, {}], [{ classification: 'homeowner_request' }, { drv: { findOpenCaseForProperty: async () => ({ id: 'v' }), looksLikeDrvResponse: () => true } }]]) {
    const x = deps(depOver);
    const r = await CE.respond(db(), { inbound: inb(over), draft: dr(), deps: x.d });
    assert.strictEqual(r.action, 'person'); assert.strictEqual(x.gate.length, 0); assert.strictEqual(x.held.length, 1);
  }
  const x = deps({ drv: { findOpenCaseForProperty: async () => { throw new Error('db down'); }, looksLikeDrvResponse: () => true } });
  assert.strictEqual((await CE.respond(db(), { inbound: inb(), draft: dr(), deps: x.d })).action, 'person', 'a failed case check fails closed');
});

t('sender not matched by their own address on file: a person answers', async () => {
  const x = deps();
  const r = await CE.respond(db(), { inbound: inb({ identified_by_email: false }), draft: dr(), deps: x.d });
  assert.deepStrictEqual(r.reasons, ['sender_not_identified']); assert.strictEqual(x.gate.length, 0); assert.strictEqual(x.held.length, 1);
});

t('a sensitive reply (money, another owner\'s address) is held for a person', async () => {
  for (const body of ['Hi Pat,\n\nYour balance is $425.00 and late fees apply.\n\nClaire', 'Hi Pat,\n\nYour neighbor at 205 Elm Street said so.\n\nClaire']) {
    const x = deps();
    const r = await CE.respond(db(), { inbound: inb(), draft: dr({ body }), deps: x.d });
    assert.strictEqual(r.action, 'held', body); assert.ok(r.reasons.some((s) => /^sensitive:/.test(s))); assert.strictEqual(x.gate.length, 0);
  }
});

t('gate did not run (authority not granted): held item so nothing waits unseen; never throws', async () => {
  let x = deps({ internalReplies: { handleExternal: async () => ({ action: 'skipped', reasons: ['routine_correspondence_not_granted'] }) } });
  let r = await CE.respond(db(), { inbound: inb(), draft: dr(), deps: x.d });
  assert.strictEqual(r.action, 'skipped'); assert.strictEqual(x.held.length, 1); assert.match(x.held[0].reasons[0], /not_granted/);
  x = deps({ internalReplies: { handleExternal: async () => { throw new Error('boom'); } } });
  r = await CE.respond(db(), { inbound: inb(), draft: dr(), deps: x.d });
  assert.strictEqual(r.action, 'skipped'); assert.strictEqual(x.held.length, 1);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log('  ok  ', name); } catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();

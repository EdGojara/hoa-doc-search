// owner_chat chain check: a mid-turn delivery stamped minutes later passes; beyond the window it is refused.
const assert = require('assert');
const OC = require('../lib/authorization/owner_chat');
const S = 'session-abc-123';
const line = (uuid, parent, ts, type = 'assistant', content = 'ok') => ({ raw: JSON.stringify({ uuid, ts }), json: { type, uuid, parentUuid: parent, timestamp: ts, sessionId: S, isSidechain: false, userType: 'external', origin: type === 'user' ? { kind: 'human' } : undefined, message: { role: type === 'user' ? 'user' : 'assistant', content: type === 'user' ? content : [{ type: 'text', text: content }] } } });
const now = new Date('2026-11-29T00:30:00Z');
const build = (skewMin) => [
  line('00000000-0000-4000-8000-000000000001', null, '2026-11-29T00:00:00Z', 'user', 'start'),
  line('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', new Date(Date.parse('2026-11-29T00:01:00Z') + skewMin * 60e3).toISOString(), 'user', 'a note delivered mid-turn'),
  line('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', '2026-11-29T00:01:00Z', 'assistant', 'question: approve REQ12345?'),
  line('00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000003', '2026-11-29T00:10:00Z', 'user', 'Approved REQ12345 for the accounts.'),
];
const v = (skew) => OC.verifyLine(build(skew), { sessionId: S, messageUuid: '00000000-0000-4000-8000-000000000004', quote: 'Approved REQ12345', scope: { items: ['REQ12345'] }, now, maxAgeHours: 24 });
assert.ok(!v(2).problems.some((p) => /back in time/.test(p)), 'a parent stamped 2 minutes later (mid-turn delivery) passes: ' + JSON.stringify(v(2).problems));
assert.ok(v(30).problems.some((p) => /back in time/.test(p)), 'a parent 30 minutes later is still refused');
assert.strictEqual(OC.CHAIN_SKEW_MS, 15 * 60 * 1000);
console.log('all 3 passed');

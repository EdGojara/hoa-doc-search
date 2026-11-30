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

// Ed 2026-11-29: a queued delivery stamped with its QUEUE time (hours earlier) passes only with the harness's own
// enqueue + remove records; without them it is refused.
{
  const U = (n) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
  const L = (i, json) => ({ raw: JSON.stringify(json), index: i, json });
  const prompt = '<agent-message from="x">report</agent-message>';
  const base = (withEnq, withRemove, removeLate = false) => {
    const rows = [
      L(0, { type: 'user', uuid: U(1), parentUuid: null, timestamp: '2026-11-29T05:00:00Z', sessionId: S, isSidechain: false, userType: 'external', origin: { kind: 'human' }, message: { role: 'user', content: 'start' } }),
    ];
    if (withEnq) rows.push(L(1, { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-29T05:18:02.636Z', sessionId: S, content: prompt }));
    rows.push(L(2, { type: 'assistant', uuid: U(2), parentUuid: U(1), timestamp: '2026-11-29T15:49:50Z', sessionId: S, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }));
    rows.push(L(3, { type: 'attachment', uuid: U(3), parentUuid: U(2), timestamp: '2026-11-29T05:18:02.634Z', sessionId: S, isSidechain: false, attachment: { type: 'queued_command', prompt } }));
    if (withRemove) rows.push(L(4, { type: 'queue-operation', operation: 'remove', timestamp: removeLate ? '2026-11-29T17:00:00Z' : '2026-11-29T15:49:50.590Z', sessionId: S }));
    rows.push(L(5, { type: 'assistant', uuid: U(4), parentUuid: U(3), timestamp: '2026-11-29T15:50:00Z', sessionId: S, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'question: approve REQ12345?' }] } }));
    rows.push(L(6, { type: 'user', uuid: U(5), parentUuid: U(4), timestamp: '2026-11-29T15:55:00Z', sessionId: S, isSidechain: false, userType: 'external', origin: { kind: 'human' }, message: { role: 'user', content: 'Approved REQ12345 for the accounts.' } }));
    return rows;
  };
  const vq = (rows) => OC.verifyLine(rows, { sessionId: S, messageUuid: U(5), quote: 'Approved REQ12345', scope: { items: ['REQ12345'] }, now: new Date('2026-11-29T16:00:00Z'), maxAgeHours: 24 });
  assert.ok(!vq(base(true, true)).problems.some((p) => /back in time/.test(p)), 'a verified queued delivery passes: ' + JSON.stringify(vq(base(true, true)).problems));
  assert.ok(vq(base(false, true)).problems.some((p) => /back in time/.test(p)), 'no enqueue record: refused');
  assert.ok(vq(base(true, false)).problems.some((p) => /back in time/.test(p)), 'no remove (delivery) record: refused');
  assert.ok(vq(base(true, true, true)).problems.some((p) => /back in time/.test(p)), 'a delivery record far from the parent: refused');
  const forged = base(true, true); forged[3].json.attachment = { type: 'queued_command', prompt: 'something else' };
  assert.ok(vq(forged).problems.some((p) => /back in time/.test(p)), 'enqueue content must match exactly');
}
console.log('all 8 passed');

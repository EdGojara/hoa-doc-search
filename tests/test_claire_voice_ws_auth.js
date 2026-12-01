// tests/test_claire_voice_ws_auth.js  (Ed 2026-12-01 containment)
// The two Claire voice WebSockets decide who may open them on the SERVER, through the
// same door as /api/claire (lib/claire/scope.resolveVisitor):
//   /api/claire-live/stream  staff only; a named community must be within the staff scope.
//                            Before this it opened for anyone and read any association's
//                            documents and profile from ?community=<id>.
//   /api/claire/stt-stream   any signed-in visitor (it spends Deepgram minutes).
const assert = require('assert');
const path = require('path');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
process.env.GPT_LIVE_ENABLED = 'true';

let passed = 0; let failed = 0;
const queue = [];
function check(name, fn) { queue.push([name, fn]); }

// Stub the visitor door and the live voice provider so nothing leaves the process.
let VISITOR = null; let lastReq = null;
const scopePath = require.resolve('../lib/claire/scope');
const realScope = require('../lib/claire/scope');
require.cache[scopePath].exports = { ...realScope, resolveVisitor: async (req) => { lastReq = req; return VISITOR; } };
let STARTED = 0;
const bridgePath = require.resolve('../lib/voice/live_bridge');
require.cache[bridgePath] = { id: bridgePath, filename: bridgePath, loaded: true, exports: { LiveClaireSession: class { constructor(o) { this.o = o; } async start() { STARTED += 1; } sendAudio() {} close() {} } } };

const live = require('../lib/voice/claire_live_ws');
const stt = require('../lib/voice/claire_stt_ws');

function fakeWs() {
  const ws = { readyState: 1, sent: [], closed: null, handlers: {} };
  ws.send = (m) => ws.sent.push(JSON.parse(m));
  ws.close = (code, reason) => { ws.closed = { code, reason }; ws.readyState = 3; };
  ws.on = (ev, fn) => { ws.handlers[ev] = fn; };
  return ws;
}
const req = (url, headers = {}) => ({ url, headers });
const CID_A = '11111111-1111-4111-8111-111111111111';

check('claire-live: an anonymous socket is refused before any voice session or record read', async () => {
  VISITOR = null; STARTED = 0;
  const ws = fakeWs();
  await live.handleClaireLiveWs(ws, req(`/api/claire-live/stream?community=${CID_A}`));
  assert.strictEqual(ws.closed && ws.closed.code, 1008);
  assert.ok(!ws.sent.some((m) => m.type === 'ready'), 'never ready');
  assert.strictEqual(STARTED, 0, 'no voice session started');
});

check('claire-live: a homeowner (or a staff view-as of one) is refused, even for their own community', async () => {
  VISITOR = { role: 'homeowner', communityIds: [CID_A], propertyId: 'p', portalUserId: 'u' }; STARTED = 0;
  const ws = fakeWs();
  await live.handleClaireLiveWs(ws, req(`/api/claire-live/stream?community=${CID_A}`));
  assert.strictEqual(ws.closed && ws.closed.code, 1008);
  assert.strictEqual(STARTED, 0);
});

check('claire-live: a board member is refused', async () => {
  VISITOR = { role: 'board', communityIds: [CID_A] }; STARTED = 0;
  const ws = fakeWs();
  await live.handleClaireLiveWs(ws, req('/api/claire-live/stream'));
  assert.strictEqual(ws.closed && ws.closed.code, 1008);
  assert.strictEqual(STARTED, 0);
});

check('claire-live: the staff access token offered as a subprotocol reaches the visitor door as a Bearer header', async () => {
  VISITOR = null; lastReq = null;
  const ws = fakeWs();
  await live.handleClaireLiveWs(ws, req('/api/claire-live/stream', { 'sec-websocket-protocol': 'claire-live, bearer.abc.def.ghi' }));
  assert.strictEqual(lastReq.headers.authorization, 'Bearer abc.def.ghi');
  assert.strictEqual(live.bearerFromProtocols(req('/', {})), null);
});

check('claire-live: the upgrade answers with the plain protocol, never echoing the token', () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(/handleProtocols:[^\n]*protocols\.has\('claire-live'\) \? 'claire-live'/.test(src), 'server selects claire-live');
  assert.ok(/!x\.startsWith\('bearer\.'\)/.test(src), 'a bearer protocol is never selected');
});

check('stt-stream: an anonymous socket is refused before Deepgram is opened', async () => {
  VISITOR = null;
  const ws = fakeWs();
  await stt.handleClaireSttWs(ws, req('/api/claire/stt-stream'));
  assert.strictEqual(ws.closed && ws.closed.code, 1008);
  assert.ok(!ws.sent.some((m) => m.type === 'ready'));
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed += 1; console.log(`  PASS  ${name}`); }
    catch (e) { failed += 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

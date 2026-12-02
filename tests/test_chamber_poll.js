#!/usr/bin/env node
// Portal chamber polling (Ed 2026-12-02, DB workload rec 3): stop on an expired session, back off on errors, poll only
// around a meeting, pause a hidden tab. Synthetic only.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const CP = require('../public/js/chamber-poll.js');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const NOW = Date.parse('2026-12-02T18:00:00Z');
const at = (min) => new Date(NOW + min * 60000).toISOString();

check('an expired session (401 or 403) stops polling', () => {
  assert.deepStrictEqual(CP.nextDelay({ httpStatus: 401 }, { now: NOW }), { stop: 'signed_out' });
  assert.deepStrictEqual(CP.nextDelay({ httpStatus: 403 }, { profile: 'chamber', now: NOW }), { stop: 'signed_out' });
});
check('errors back off (double each time) and then stop', () => {
  assert.strictEqual(CP.nextDelay({ errors: 1 }, { profile: 'chamber', now: NOW }).delay, 6000);
  assert.strictEqual(CP.nextDelay({ errors: 2 }, { profile: 'chamber', now: NOW }).delay, 12000);
  assert.strictEqual(CP.nextDelay({ errors: 3 }, { profile: 'chamber', now: NOW }).delay, 24000);
  assert.deepStrictEqual(CP.nextDelay({ errors: 4 }, { profile: 'chamber', now: NOW }), { stop: 'errors' });
});
check('no meeting, or an ended one: no polling', () => {
  assert.ok(CP.nextDelay({ broadcast: null }, { now: NOW }).stop);
  assert.ok(CP.nextDelay({ broadcast: { status: 'ended' } }, { now: NOW }).stop);
});
check('a meeting days away: one wake-up an hour before it, no polling until then', () => {
  assert.deepStrictEqual(CP.nextDelay({ broadcast: { status: 'scheduled', scheduled_at: at(3 * 24 * 60) } }, { now: NOW }), { wakeAt: NOW + (3 * 24 * 60 - 60) * 60000 });
});
check('within the hour before a scheduled start (or after it, until it goes live): a 60 s banner check, 15 s on the chamber page', () => {
  assert.strictEqual(CP.nextDelay({ broadcast: { status: 'scheduled', scheduled_at: at(30) } }, { now: NOW }).delay, 60000);
  assert.strictEqual(CP.nextDelay({ broadcast: { status: 'scheduled', scheduled_at: at(-20) } }, { profile: 'chamber', now: NOW }).delay, 15000);
});
check('live: the chamber page follows the meeting (6 s); the portal banner checks each minute', () => {
  assert.strictEqual(CP.nextDelay({ broadcast: { status: 'live' } }, { profile: 'chamber', now: NOW }).delay, 6000);
  assert.strictEqual(CP.nextDelay({ broadcast: { status: 'live' } }, { now: NOW }).delay, 60000);
});
check('driver: a hidden tab makes no request until it is visible again; a 401 stops it for good', async () => {
  const listeners = {}; const doc = { visibilityState: 'hidden', addEventListener: (e, f) => { listeners[e] = f; } };
  let fetches = 0; let signedOut = 0; const timers = { set: () => 1, clear: () => {} };
  const p = CP.startChamberPoll({ doc, timers, fetchState: async () => { fetches += 1; return { httpStatus: 401 }; }, render: () => {}, onSignedOut: () => { signedOut += 1; } });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(fetches, 0, 'nothing while hidden');
  doc.visibilityState = 'visible'; listeners.visibilitychange(); await new Promise((r) => setImmediate(r));
  assert.strictEqual(fetches, 1); assert.strictEqual(signedOut, 1);
  listeners.visibilitychange(); await new Promise((r) => setImmediate(r));
  assert.strictEqual(fetches, 1, 'stopped after the expired session');
  p.stop();
});
check('wired: both portal pages use the shared poll schedule and no fixed interval on the chamber endpoint', () => {
  const portal = fs.readFileSync(path.join(__dirname, '..', 'public/portal.html'), 'utf8');
  const chamber = fs.readFileSync(path.join(__dirname, '..', 'public/portal-chamber.html'), 'utf8');
  assert.ok(/<script src="\/js\/chamber-poll\.js"><\/script>/.test(portal) && /ChamberPoll\.startChamberPoll\(\{ profile: 'banner'/.test(portal));
  assert.ok(/<script src="\/js\/chamber-poll\.js"><\/script>/.test(chamber) && /ChamberPoll\.startChamberPoll\(\{ profile: 'chamber'/.test(chamber));
  assert.ok(!/setInterval\(checkChamberLive/.test(portal) && !/setInterval\(load, 6000\)/.test(chamber));
  assert.ok(/\/\^\\\/js\\\/chamber-poll\\\.js\$\//.test(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8')), 'the script is reachable from the portal');
});

(async () => {
  let pass = 0, fail = 0;
  for (const [name, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); } }
  console.log(`chamber poll: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();

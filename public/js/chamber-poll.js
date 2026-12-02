// public/js/chamber-poll.js  (Ed 2026-12-02, DB workload rec 3)
// When the homeowner portal checks the board-meeting Chamber. Before: every open portal tab polled every 30 s and the
// Chamber page every 6 s, with or without a meeting, and kept polling on an expired session. Now:
//   - an expired session (401/403) stops polling and sends the person to sign in;
//   - an error backs off (twice the delay each time) and stops after a few tries;
//   - polling runs only around a meeting: while live, and from an hour before a scheduled start until it goes live
//     (or four hours after its time); otherwise one check at load and a single wake-up at the window's start;
//   - a hidden tab pauses; it checks once when it becomes visible again.
// Pure scheduling logic (nextDelay) plus a small driver (startChamberPoll). Loaded by portal.html and
// portal-chamber.html; required by tests/test_chamber_poll.js.
(function (root) {
  const MIN = 60 * 1000;
  const PROFILES = {
    banner: { live: 60 * 1000, window: 60 * 1000, errorBase: 30 * 1000, maxErrors: 3 },
    chamber: { live: 6 * 1000, window: 15 * 1000, errorBase: 6 * 1000, maxErrors: 3 },
  };
  // -> { delay } (ms until the next check), { stop: reason }, or { wakeAt } (one check at that time).
  function nextDelay(state, { profile = 'banner', now = Date.now() } = {}) {
    const P = PROFILES[profile] || PROFILES.banner;
    const s = state || {};
    if (s.httpStatus === 401 || s.httpStatus === 403) return { stop: 'signed_out' };
    if (s.errors > 0) {
      if (s.errors > P.maxErrors) return { stop: 'errors' };
      return { delay: P.errorBase * Math.pow(2, s.errors - 1) };
    }
    const b = s.broadcast;
    if (!b || b.status === 'ended' || b.status === 'cancelled') return { stop: 'no_meeting' };
    if (b.status === 'live') return { delay: P.live };
    if (b.scheduled_at) {
      const at = Date.parse(b.scheduled_at);
      if (!Number.isFinite(at)) return { stop: 'no_meeting' };
      if (now >= at - 60 * MIN && now <= at + 240 * MIN) return { delay: P.window };
      if (now < at - 60 * MIN) return { wakeAt: at - 60 * MIN };
    }
    return { stop: 'no_meeting' };
  }
  // fetchState() -> { httpStatus, broadcast, error }; render(state); onSignedOut().
  function startChamberPoll({ fetchState, render, onSignedOut, profile = 'banner', doc = (typeof document !== 'undefined' ? document : null), timers = { set: setTimeout, clear: clearTimeout }, maxWakeMs = 24 * 60 * MIN }) {
    let timer = null; let errors = 0; let stopped = false; let last = null;
    const hidden = () => !!(doc && doc.visibilityState === 'hidden');
    const schedule = (ms) => { if (timer) timers.clear(timer); timer = timers.set(run, Math.max(1000, ms)); };
    async function run() {
      timer = null;
      if (stopped || hidden()) return;   // a hidden tab waits for visibilitychange
      let st;
      try { st = await fetchState(); } catch (e) { st = { error: e && e.message }; }
      if (st && (st.httpStatus >= 500 || st.error) && st.httpStatus !== 401 && st.httpStatus !== 403) errors += 1; else errors = 0;
      last = st;
      try { render(st); } catch (_) { /* rendering is best-effort */ }
      const n = nextDelay({ ...st, errors }, { profile });
      if (n.stop === 'signed_out') { stopped = true; if (onSignedOut) onSignedOut(); return; }
      if (n.stop) return;
      if (n.delay) return schedule(n.delay);
      if (n.wakeAt) { const ms = n.wakeAt - Date.now(); if (ms <= maxWakeMs) schedule(ms); }
    }
    if (doc && doc.addEventListener) doc.addEventListener('visibilitychange', () => { if (!stopped && !hidden() && !timer) run(); });
    run();
    return { stop() { stopped = true; if (timer) timers.clear(timer); }, last: () => last, refresh: () => { if (!stopped) run(); } };
  }
  const api = { nextDelay, startChamberPoll, PROFILES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ChamberPoll = api;
})(typeof window !== 'undefined' ? window : globalThis);

// ============================================================================
// public/staff-fetch.js  (Ed 2026-11-30)
// ----------------------------------------------------------------------------
// window.staffFetch(url, opts): fetch() with the signed-in employee's trustEd session
// (Authorization: Bearer <Supabase access token>), for standalone staff pages that do not
// boot the main app's window._authFetch.
//
// THE SCAR. Home Sales called /api/assessment-proration/builder-coverage with a plain
// fetch(). That route checks the employee's own sign-in (requireStaff), the shared gate
// cookie is not enough, so the page showed "Could not load builder assessment coverage:
// sign_in_required" to every staffer. Pages load this file and send API calls through it.
//
// Defined synchronously so it is never undefined; the Supabase client is created lazily
// (reusing window.supa when the page already has one). No session: the request goes out
// without the header and the server answers sign_in_required, which the page shows.
// ============================================================================
(function () {
  'use strict';
  var clientPromise = null;
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script'); s.src = src; s.onload = resolve; s.onerror = function () { reject(new Error('could not load ' + src)); };
      document.head.appendChild(s);
    });
  }
  function client() {
    if (window.supa && window.supa.auth) return Promise.resolve(window.supa);
    if (!clientPromise) {
      clientPromise = (async function () {
        var cfg = await fetch('/api/auth/config').then(function (r) { return r.json(); });
        if (!cfg || !cfg.enabled) return null;
        if (!window.supabase) await loadScript('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2');
        return window.supabase.createClient(cfg.supabase_url, cfg.supabase_anon_key);
      })().catch(function (e) { clientPromise = null; console.warn('[staff-fetch] sign-in unavailable:', e.message); return null; });
    }
    return clientPromise;
  }
  async function staffFetch(url, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    if (!headers.Authorization && !headers.authorization) {
      try {
        var c = await client();
        var session = c ? (await c.auth.getSession()).data.session : null;
        if (session && session.access_token) headers.Authorization = 'Bearer ' + session.access_token;
      } catch (_) { /* no session: the server answers sign_in_required */ }
    }
    return fetch(url, Object.assign({}, opts, { headers: headers }));
  }
  window.staffFetch = staffFetch;
})();

// A small in-memory Supabase query fake for the portal launch tests
// (test_portal_launch_hold.js, test_portal_multi_lot_access.js,
// test_portal_upcoming_assessment.js). Supports the chain the portal code uses:
// select (with embedded "alias:fk (cols)" joins resolved from the stored row),
// eq / neq / is / in / gt / gte / like / or(simple), order, limit, range,
// maybeSingle / single, insert / update / upsert (returning rows on .select()).
'use strict';

function makeFake(db, { joins = {} } = {}) {
  const calls = [];
  function from(table) {
    const filters = []; let op = 'select'; let payload = null; let lim = null; let rng = null; let wantSingle = null; let upsertOpts = null;
    const q = {
      select() { return q; },
      eq(c, v) { filters.push((r) => r[c] === v); return q; },
      neq(c, v) { filters.push((r) => r[c] !== v); return q; },
      is(c, v) { filters.push((r) => (v === null ? r[c] == null : r[c] === v)); return q; },
      in(c, vs) { filters.push((r) => (vs || []).includes(r[c])); return q; },
      gt(c, v) { filters.push((r) => r[c] != null && String(r[c]) > String(v)); return q; },
      gte(c, v) { filters.push((r) => r[c] != null && String(r[c]) >= String(v)); return q; },
      ilike(c, v) { filters.push((r) => String(r[c] || '').toLowerCase() === String(v).toLowerCase()); return q; },
      like(c, pat) { const re = new RegExp('^' + String(pat).replace(/%/g, '.*') + '$'); filters.push((r) => re.test(String(r[c] || ''))); return q; },
      or(expr) {
        // supports "a.eq.X,b.eq.X"
        const parts = String(expr).split(',').map((p) => p.split('.'));
        filters.push((r) => parts.some(([c, o, v]) => o === 'eq' && String(r[c]) === v));
        return q;
      },
      order() { return q; },
      limit(n) { lim = n; return q; },
      range(a, b) { rng = [a, b]; return q; },
      insert(p) { op = 'insert'; payload = p; return q; },
      update(p) { op = 'update'; payload = p; return q; },
      upsert(p, o) { op = 'upsert'; payload = p; upsertOpts = o || {}; return q; },
      delete() { op = 'delete'; return q; },
      maybeSingle() { wantSingle = 'maybe'; return run(); },
      single() { wantSingle = 'single'; return run(); },
      then(ok, bad) { return run().then(ok, bad); },
    };
    function decorate(r) {
      const j = joins[table];
      return j ? j(r, db) : r;
    }
    function run() {
      calls.push({ table, op, payload });
      if (db.__fail && db.__fail[table]) return Promise.resolve({ data: null, error: { message: db.__fail[table] } });
      if (!(table in db)) return Promise.resolve({ data: null, error: { message: `relation "${table}" does not exist` } });
      const rows = db[table];
      if (op === 'insert') {
        const list = (Array.isArray(payload) ? payload : [payload]).map((p) => ({ id: p.id || `${table}-${rows.length + 1}`, ...p }));
        rows.push(...list);
        const data = wantSingle ? list[0] : list;
        return Promise.resolve({ data, error: null });
      }
      if (op === 'upsert') {
        const keys = String(upsertOpts.onConflict || 'id').split(',');
        for (const p of Array.isArray(payload) ? payload : [payload]) {
          const hit = rows.find((r) => keys.every((k) => r[k] === p[k]));
          if (hit) Object.assign(hit, p); else rows.push({ ...p });
        }
        return Promise.resolve({ data: null, error: null });
      }
      let hits = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'update') { hits.forEach((r) => Object.assign(r, payload)); return Promise.resolve({ data: wantSingle ? hits[0] || null : hits, error: null }); }
      if (op === 'delete') { db[table] = rows.filter((r) => !hits.includes(r)); return Promise.resolve({ data: null, error: null }); }
      hits = hits.map(decorate);
      if (rng) hits = hits.slice(rng[0], rng[1] + 1);
      if (lim != null) hits = hits.slice(0, lim);
      if (wantSingle) {
        if (wantSingle === 'single' && hits.length !== 1) return Promise.resolve({ data: null, error: { message: 'not single' } });
        return Promise.resolve({ data: hits[0] || null, error: null });
      }
      return Promise.resolve({ data: hits, error: null });
    }
    return q;
  }
  return { from, rpc: async () => ({ data: null, error: null }), auth: { getUser: async () => ({ data: { user: null }, error: null }) }, calls };
}

// Joins used by the portal code, resolved from the in-memory tables.
function portalJoins() {
  const commOf = (db, id) => (db.communities || []).find((c) => c.id === id) || null;
  const propOf = (db, id) => (db.properties || []).find((p) => p.id === id) || null;
  return {
    properties: (r, db) => ({ ...r, communities: commOf(db, r.community_id) }),
    portal_user_properties: (r, db) => { const p = propOf(db, r.property_id); return { ...r, properties: p ? { ...p, communities: commOf(db, p.community_id) } : null }; },
    property_ownerships: (r, db) => { const p = propOf(db, r.property_id); return { ...r, properties: p ? { ...p, communities: commOf(db, p.community_id) } : null, ownership_tenures: (db.ownership_tenures || []).find((t) => t.id === r.tenure_id) || null }; },
  };
}

module.exports = { makeFake, portalJoins };

// ============================================================================
// lib/audit/record_event.js  (Ed 2026-10-24, migration 545)
// ----------------------------------------------------------------------------
// The ONE way application code appends to the canonical audit trail
// (audit_events: append-only, insert-only grants, a trigger rejects UPDATE and
// DELETE). Every event names the signed-in employee (actor_user_id is required;
// the name is a snapshot for reading), what changed (entity, field, before,
// after) and why (reason, required and not blank).
//
// recordAuditEvent THROWS on any failure (bad input, missing reason, database
// error) so the caller can fail closed: undo its change, or refuse it, rather
// than leave a change with no record of who made it. Never wrap it in a
// try/catch that swallows the error.
//
// Existing per-domain logs (timeline notes, property_enforcement_state_audit,
// record_finalization_log, invoice_events, ...) keep being written as before;
// this is the canonical trail new code writes alongside them.
// ============================================================================

class AuditEventError extends Error {
  constructor(code, message) { super(message); this.name = 'AuditEventError'; this.code = code; }
}

const MAX = { actor_name: 200, entity_type: 80, entity_id: 200, action: 120, field: 120, reason: 2000, route: 300 };
const OWNERSHIP = ['association_record', 'workpaper', 'mixed'];
const clip = (s, n) => (s == null ? null : String(s).slice(0, n));
const blank = (s) => s == null || !String(s).trim();

// Validate + shape one event into an audit_events row. Pure (no database), so the
// rules are unit-testable and shared by every writer.
function buildAuditEvent(ev) {
  const e = ev || {};
  if (blank(e.actor_user_id)) throw new AuditEventError('actor_required', 'An audit event needs the signed-in employee (actor_user_id).');
  if (blank(e.reason)) throw new AuditEventError('reason_required', 'An audit event needs a reason.');
  for (const k of ['entity_type', 'entity_id', 'action']) {
    if (blank(e[k])) throw new AuditEventError(`${k}_required`, `An audit event needs ${k}.`);
  }
  if (e.record_ownership && !OWNERSHIP.includes(e.record_ownership)) throw new AuditEventError('bad_record_ownership', `record_ownership must be one of ${OWNERSHIP.join(', ')}.`);
  return {
    community_id: e.community_id || null,
    actor_user_id: String(e.actor_user_id),
    actor_name: clip(e.actor_name, MAX.actor_name),
    entity_type: clip(String(e.entity_type).trim(), MAX.entity_type),
    entity_id: clip(String(e.entity_id).trim(), MAX.entity_id),
    action: clip(String(e.action).trim(), MAX.action),
    field: e.field ? clip(e.field, MAX.field) : null,
    previous_value: e.previous_value === undefined ? null : e.previous_value,
    new_value: e.new_value === undefined ? null : e.new_value,
    reason: clip(String(e.reason).trim(), MAX.reason),
    route: clip(e.route, MAX.route),
    ...(e.record_ownership ? { record_ownership: e.record_ownership } : {}),
  };
}

// ---- AI actor (migration 617, issue #572) ------------------------------------------
// An AI teammate records under its OWN identity and the authority it acted under; it never
// names an employee (no actor_user_id) and no AI teammate has an employee account. The persona
// list is the roster (lib/team/roster.js, without the 'general' desk); the database CHECK
// audit_events_actor_persona_check is kept equal to it by tests/test_ai_audit_identity.js.
const AI_PERSONAS = () => require('../team/roster').ROSTER.map((r) => r.persona).filter((p) => p !== 'general');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESTRICTED = () => require('../authorization/standing_rules').RESTRICTED;

// Validate + shape one AI event. Pure. Exactly one authority: delegated_authority_id |
// owner_authorization_id | authority_class (never a restricted class).
function buildAiAuditEvent(ev) {
  const e = ev || {};
  if (!blank(e.actor_user_id)) throw new AuditEventError('impersonation', 'An AI audit event never names an employee (actor_user_id); it names the persona and its authority.');
  const persona = String(e.persona || e.actor_persona || '').trim().toLowerCase();
  if (!persona) throw new AuditEventError('persona_required', 'An AI audit event needs the teammate (persona).');
  if (!AI_PERSONAS().includes(persona)) throw new AuditEventError('unknown_persona', `${persona} is not an AI teammate on the roster.`);
  const refs = ['delegated_authority_id', 'owner_authorization_id', 'authority_class'].filter((k) => !blank(e[k]));
  if (!refs.length) throw new AuditEventError('authority_required', 'An AI audit event names the authority it acted under (delegated_authority_id, owner_authorization_id or authority_class).');
  if (refs.length > 1) throw new AuditEventError('one_authority', 'An AI audit event names exactly one authority reference.');
  for (const k of ['delegated_authority_id', 'owner_authorization_id']) if (!blank(e[k]) && !UUID.test(String(e[k]))) throw new AuditEventError('bad_authority', `${k} must be an id.`);
  if (!blank(e.authority_class)) {
    const c = String(e.authority_class).trim();
    if (!/^[a-z_]+$/.test(c)) throw new AuditEventError('bad_authority', 'authority_class is a lower_snake class name.');
    if (RESTRICTED().has(c)) throw new AuditEventError('restricted_class', `${c} is reserved for the owner; an AI teammate acts on it only under an owner authorization.`);
  }
  if (e.evidence != null && (typeof e.evidence !== 'object' || Array.isArray(e.evidence))) throw new AuditEventError('bad_evidence', 'evidence is an object.');
  if (e.idempotency_key != null && (String(e.idempotency_key).trim().length < 8 || String(e.idempotency_key).length > 300)) throw new AuditEventError('bad_idempotency_key', 'idempotency_key is 8 to 300 characters.');
  const base = buildAuditEvent({ ...e, actor_user_id: 'ai' });   // the shared entity / reason / ownership rules
  const r = require('../team/roster').get(persona);
  const auth = e.delegated_authority_id ? `standing authority ${e.delegated_authority_id}` : e.owner_authorization_id ? `owner authorization ${e.owner_authorization_id}` : `authority ${e.authority_class}`;
  const { actor_user_id: _drop, ...rest } = base;
  return { ...rest, actor_user_id: null, actor_persona: persona,
    actor_name: clip(e.actor_name || `${r ? r.name : persona} (AI teammate) under ${auth}`, MAX.actor_name),
    delegated_authority_id: blank(e.delegated_authority_id) ? null : String(e.delegated_authority_id),
    owner_authorization_id: blank(e.owner_authorization_id) ? null : String(e.owner_authorization_id),
    authority_class: blank(e.authority_class) ? null : String(e.authority_class).trim(),
    evidence: e.evidence || null, idempotency_key: blank(e.idempotency_key) ? null : String(e.idempotency_key).trim() };
}

/**
 * Append one AI event (append-only, like every event). Requires persona, authority and reason.
 * With an idempotency_key a retry records nothing new: it returns the first event ({ duplicate: true }).
 * Throws on any other failure, like recordAuditEvent.
 */
async function recordAiAuditEvent(db, ev) {
  if (!db || typeof db.from !== 'function') throw new AuditEventError('no_db', 'recordAiAuditEvent needs a database client.');
  const row = buildAiAuditEvent(ev);
  let res;
  try { res = await db.from('audit_events').insert(row).select('id, created_at').single(); }
  catch (err) { throw new AuditEventError('insert_failed', `audit event could not be saved: ${err && err.message ? err.message : err}`); }
  const { data, error } = res || {};
  if (error) {
    if (row.idempotency_key && (String(error.code) === '23505' || /uq_audit_events_idempotency_key|duplicate key/i.test(error.message || ''))) {
      const { data: first, error: e2 } = await db.from('audit_events').select('id, created_at').eq('idempotency_key', row.idempotency_key).maybeSingle();
      if (e2 || !first) throw new AuditEventError('insert_failed', `audit event retry could not be read back: ${(e2 && e2.message) || 'not found'}`);
      return { ...first, duplicate: true };
    }
    throw new AuditEventError('insert_failed', `audit event could not be saved: ${error.message}`);
  }
  if (!data || !data.id) throw new AuditEventError('insert_failed', 'audit event could not be saved: no row returned');
  return data;
}

// Append one event. Returns { id, created_at }. Throws on any failure.
async function recordAuditEvent(db, ev) {
  if (!db || typeof db.from !== 'function') throw new AuditEventError('no_db', 'recordAuditEvent needs a database client.');
  const row = buildAuditEvent(ev);
  let res;
  try {
    res = await db.from('audit_events').insert(row).select('id, created_at').single();
  } catch (err) {
    throw new AuditEventError('insert_failed', `audit event could not be saved: ${err && err.message ? err.message : err}`);
  }
  const { data, error } = res || {};
  if (error) throw new AuditEventError('insert_failed', `audit event could not be saved: ${error.message}`);
  if (!data || !data.id) throw new AuditEventError('insert_failed', 'audit event could not be saved: no row returned');
  return data;
}

// "METHOD /base/path" for the route column, from an Express request.
function routeOf(req) {
  if (!req) return null;
  const p = req.route && req.route.path ? req.route.path : req.path;
  return `${req.method || ''} ${req.baseUrl || ''}${p || ''}`.trim();
}

module.exports = { recordAuditEvent, buildAuditEvent, recordAiAuditEvent, buildAiAuditEvent, AI_PERSONAS, routeOf, AuditEventError };

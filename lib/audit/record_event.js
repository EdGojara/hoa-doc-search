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

// AI teammate events (migration 617, issue #572): the teammate is the actor under its
// own identity (actor_persona) with EXACTLY ONE authority reference. Never a staff
// member's user id. Validate + shape; pure.
const AI_PERSONAS = ['claire', 'isabella', 'mei', 'priya', 'emma', 'kat', 'annie', 'miranda', 'amanda', 'reese', 'darby', 'paige', 'phoebe', 'maggie', 'tessa'];
const RESTRICTED_AUTHORITY = ['refund', 'write_off', 'waiver', 'homeowner_credit', 'legal_posting_reversal', 'cash_transfer', 'payment_release', 'check_run',
  'payout', 'disbursement', 'vendor_bank_change', 'policy_change', 'rate_change', 'chart_of_accounts_change', 'discretionary_decision', 'period_close', 'period_reopen'];
function buildAiAuditEvent(ev) {
  const e = ev || {};
  if (e.actor_user_id) throw new AuditEventError('ai_event_has_user', 'An AI event never names a user (actor_user_id must be empty).');
  if (!AI_PERSONAS.includes(e.actor_persona)) throw new AuditEventError('persona_required', 'An AI event needs a roster persona (actor_persona).');
  const refs = [e.delegated_authority_id, e.owner_authorization_id, e.authority_class].filter((x) => !blank(x));
  if (refs.length !== 1) throw new AuditEventError('one_authority_required', 'An AI event needs exactly one authority reference.');
  if (!blank(e.authority_class) && (!/^[a-z_]+$/.test(e.authority_class) || RESTRICTED_AUTHORITY.includes(e.authority_class))) {
    throw new AuditEventError('bad_authority_class', `authority_class ${e.authority_class} is not allowed.`);
  }
  if (blank(e.reason)) throw new AuditEventError('reason_required', 'An audit event needs a reason.');
  for (const k of ['entity_type', 'entity_id', 'action']) {
    if (blank(e[k])) throw new AuditEventError(`${k}_required`, `An audit event needs ${k}.`);
  }
  if (e.record_ownership && !OWNERSHIP.includes(e.record_ownership)) throw new AuditEventError('bad_record_ownership', `record_ownership must be one of ${OWNERSHIP.join(', ')}.`);
  if (e.evidence != null && (typeof e.evidence !== 'object' || Array.isArray(e.evidence))) throw new AuditEventError('bad_evidence', 'evidence must be an object.');
  if (e.idempotency_key != null && (String(e.idempotency_key).trim().length < 8 || String(e.idempotency_key).length > 300)) throw new AuditEventError('bad_idempotency_key', 'idempotency_key must be 8 to 300 characters.');
  return {
    community_id: e.community_id || null,
    actor_user_id: null,
    actor_persona: e.actor_persona,
    actor_name: clip(e.actor_name || `AI teammate ${e.actor_persona}`, MAX.actor_name),
    delegated_authority_id: e.delegated_authority_id || null,
    owner_authorization_id: e.owner_authorization_id || null,
    authority_class: e.authority_class || null,
    entity_type: clip(String(e.entity_type).trim(), MAX.entity_type),
    entity_id: clip(String(e.entity_id).trim(), MAX.entity_id),
    action: clip(String(e.action).trim(), MAX.action),
    field: e.field ? clip(e.field, MAX.field) : null,
    previous_value: e.previous_value === undefined ? null : e.previous_value,
    new_value: e.new_value === undefined ? null : e.new_value,
    reason: clip(String(e.reason).trim(), MAX.reason),
    route: clip(e.route, MAX.route),
    evidence: e.evidence || null,
    idempotency_key: e.idempotency_key || null,
    ...(e.record_ownership ? { record_ownership: e.record_ownership } : {}),
  };
}

// Append one AI event. Returns { id, created_at } (or the existing row's on an
// idempotent retry). Throws on any other failure, like recordAuditEvent.
async function recordAiAuditEvent(db, ev) {
  if (!db || typeof db.from !== 'function') throw new AuditEventError('no_db', 'recordAiAuditEvent needs a database client.');
  const row = buildAiAuditEvent(ev);
  let res;
  try { res = await db.from('audit_events').insert(row).select('id, created_at').single(); }
  catch (err) { throw new AuditEventError('insert_failed', `audit event could not be saved: ${err && err.message ? err.message : err}`); }
  const { data, error } = res || {};
  if (error && String(error.code) === '23505' && row.idempotency_key) {
    const again = await db.from('audit_events').select('id, created_at').eq('idempotency_key', row.idempotency_key).limit(1);
    if (again && !again.error && again.data && again.data[0]) return { ...again.data[0], duplicate: true };
  }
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

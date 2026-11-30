// Homeowner record maintenance by the AI team under standing authority (Ed 2026-11-29) and the AI actor in
// the canonical audit trail (issue #572, migration 617). Invented data only.
//   node tests/test_homeowner_record_standing.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const AE = require('../lib/audit/record_event');
const HR = require('../lib/homeowner_records/ai_update');
const SA = require('../lib/authorization/standing');
const RULES = require('../lib/authorization/standing_rules');
const W = require('../lib/team/work_tools');
const ROSTER = require('../lib/team/roster');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + (e && e.message)); } }

function fakeDb(tables, rpcs = {}) {
  const calls = []; let seq = 0;
  function q(table) {
    tables[table] = tables[table] || [];
    const filters = []; let one = null; let op = null; let payload = null;
    const api = {
      select() { return api; }, order() { return api; }, limit() { return api; }, like(c, v) { const pre = String(v).replace(/%$/, ''); filters.push((r) => String(r[c] || '').startsWith(pre)); return api; },
      eq(c, v) { filters.push((r) => r[c] === v); return api; }, neq(c, v) { filters.push((r) => r[c] !== v); return api; },
      in(c, vs) { filters.push((r) => (vs || []).includes(r[c])); return api; }, is(c, v) { filters.push((r) => (r[c] == null) === (v == null)); return api; },
      gte(c, v) { filters.push((r) => String(r[c]) >= String(v)); return api; },
      insert(rows) { op = 'insert'; payload = rows; return api; }, update(p) { op = 'update'; payload = p; return api; },
      single() { one = 'single'; return api; }, maybeSingle() { one = 'maybe'; return api; },
      then(res, rej) {
        const t = tables[table]; let out;
        if (op === 'insert') {
          const list = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: `${table}-${++seq}`, created_at: '2026-11-29T12:00:00Z', ...r }));
          if (table === 'audit_events' && list.some((r) => r.idempotency_key && t.some((x) => x.idempotency_key === r.idempotency_key))) return Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_audit_events_idempotency_key"' } }).then(res, rej);
          t.push(...list); out = list;
        } else if (op === 'update') { out = t.filter((r) => filters.every((f) => f(r))); out.forEach((r) => Object.assign(r, payload)); }
        else out = t.filter((r) => filters.every((f) => f(r)));
        if (one === 'single') return Promise.resolve(out.length === 1 ? { data: out[0], error: null } : { data: null, error: { message: 'not one row' } }).then(res, rej);
        if (one === 'maybe') return Promise.resolve({ data: out[0] || null, error: null }).then(res, rej);
        return Promise.resolve({ data: out, error: null }).then(res, rej);
      },
    };
    return api;
  }
  return { tables, calls, from: q, rpc: async (name, args) => { calls.push([name, args]); return rpcs[name] ? rpcs[name](args) : { data: null, error: { message: `no rpc ${name}` } }; } };
}

const CID = 'c0000000-0000-4000-8000-0000000000d1';
const AUTH = { amanda: 'e0000000-0000-4000-8000-0000000000a1', reese: 'e0000000-0000-4000-8000-0000000000b1', claire: 'e0000000-0000-4000-8000-0000000000c1' };
const PAT = '10000000-0000-4000-8000-0000000000a1';
const SAM = '10000000-0000-4000-8000-0000000000a2';
const LEX = '10000000-0000-4000-8000-0000000000a3';
const DOC = '40000000-0000-4000-8000-0000000000a1';
const MSG = '50000000-0000-4000-8000-0000000000a1';
const MSG_X = '50000000-0000-4000-8000-0000000000a2';
const auth = (persona) => ({ id: AUTH[persona], persona, action_class: 'homeowner_record_update', version: 1, executes: true, scope_all_communities: true, scope_community_ids: [], per_transaction_cents: null, per_day_cents: null, conditions: { requires_evidence: true, requires_source: true }, revoked_at: null, superseded_at: null });
function world() {
  return {
    delegated_authorities: [auth('amanda'), auth('reese'), auth('claire')],
    contacts: [
      { id: PAT, full_name: 'Pat Sample', primary_email: 'pat@example.test', primary_phone: '(832) 555-0101', mailing_street: '1 Sample Way', mailing_city: 'Houston', mailing_state: 'TX', mailing_zip: '77001', mailing_address_source: null, sms_opt_in: false, sms_opt_out: false },
      { id: SAM, full_name: 'Sam Sample', primary_email: 'sam@example.test', mailing_street: '2 Staff Rd', mailing_city: 'Katy', mailing_state: 'TX', mailing_zip: '77450', mailing_address_source: 'staff', mailing_address_updated_at: '2026-11-01T00:00:00Z', sms_opt_out: true },
      { id: LEX, full_name: 'Lex Sample', primary_email: 'lex@example.test', mailing_street: '3 Sample Way', mailing_city: 'Houston', mailing_state: 'TX', mailing_zip: '77001', mailing_address_source: null, sms_opt_in: true, sms_opt_out: false },
    ],
    property_ownerships: [
      { contact_id: PAT, property_id: 'lot-1', end_date: null, is_primary: true, properties: { community_id: CID } },
      { contact_id: SAM, property_id: 'lot-2', end_date: null, is_primary: true, properties: { community_id: CID } },
      { contact_id: LEX, property_id: 'lot-3', end_date: null, is_primary: true, properties: { community_id: CID } },
    ],
    property_enforcement_states: [{ property_id: 'lot-3', state: 'at_legal', ended_at: null }],
    ar_account_collections: [], contact_methods: [], objectives: [], objective_events: [], authorization_events: [], audit_events: [],
    email_messages: [{ id: MSG, direction: 'inbound', sender_email: 'Pat@Example.test', resolved_contact_id: PAT }, { id: MSG_X, direction: 'inbound', sender_email: 'someone@example.test', resolved_contact_id: null }],
  };
}
const OK = { set_contact_mailing_address_ai: (a) => ({ data: { status: 'changed', change_id: 'chg-1', letters_flagged: 0 }, error: null }), contact_info_ai_update: (a) => ({ data: { status: 'changed', kind: a.p_change.op, change_id: 'chg-2' }, error: null }) };
const mailItem = (contact, extra = {}) => ({ kind: 'mailing_address', contact_id: contact, reason: 'Homeowner moved', address: { street: '9 New St', city: 'Austin', state: 'TX', zip: '78701' }, evidence: { basis: 'the homeowner wrote with the new address', email_message_id: MSG }, ...extra });
const tool = (db, persona, extra = {}) => ({ supabase: db, persona, principal: null, dryRun: false, sourceEmail: null, deps: {}, ...extra });

(async () => {
  console.log('homeowner records under standing authority + AI audit identity');

  // ---- #572: the AI actor ----------------------------------------------------------------
  await check('human events are unchanged: an employee is still required', () => {
    assert.throws(() => AE.buildAuditEvent({ entity_type: 'contact', entity_id: 'x', action: 'a', reason: 'r' }), (e) => e.code === 'actor_required');
    assert.strictEqual(AE.buildAuditEvent({ actor_user_id: 'u1', entity_type: 'contact', entity_id: 'x', action: 'a', reason: 'r' }).actor_user_id, 'u1');
  });
  await check('an AI event: persona + exactly one authority + reason; named as the teammate, never an employee', () => {
    const e = AE.buildAiAuditEvent({ persona: 'reese', delegated_authority_id: AUTH.reese, entity_type: 'contact', entity_id: PAT, action: 'x.y', reason: 'because', evidence: { document_id: DOC }, idempotency_key: 'reese:test:1' });
    assert.deepStrictEqual([e.actor_user_id, e.actor_persona, e.delegated_authority_id, e.owner_authorization_id, e.authority_class], [null, 'reese', AUTH.reese, null, null]);
    assert.match(e.actor_name, /^Reese Calloway \(AI teammate\) under standing authority /);
    assert.ok(!/@/.test(e.actor_name));
  });
  await check('AI event refusals: an employee id, no persona, unknown persona, no authority, two authorities, a restricted class, no reason', () => {
    const base = { entity_type: 'contact', entity_id: 'x', action: 'a', reason: 'r' };
    const code = (ev) => { try { AE.buildAiAuditEvent(ev); return null; } catch (e) { return e.code; } };
    assert.strictEqual(code({ ...base, persona: 'reese', actor_user_id: 'u1', delegated_authority_id: AUTH.reese }), 'impersonation');
    assert.strictEqual(code({ ...base, delegated_authority_id: AUTH.reese }), 'persona_required');
    assert.strictEqual(code({ ...base, persona: 'zed', delegated_authority_id: AUTH.reese }), 'unknown_persona');
    assert.strictEqual(code({ ...base, persona: 'reese' }), 'authority_required');
    assert.strictEqual(code({ ...base, persona: 'reese', delegated_authority_id: AUTH.reese, authority_class: 'ownership_transfer' }), 'one_authority');
    assert.strictEqual(code({ ...base, persona: 'kat', authority_class: 'write_off' }), 'restricted_class');
    assert.strictEqual(code({ ...base, persona: 'reese', delegated_authority_id: 'not-an-id' }), 'bad_authority');
    assert.strictEqual(code({ entity_type: 'contact', entity_id: 'x', action: 'a', persona: 'reese', delegated_authority_id: AUTH.reese }), 'reason_required');
  });
  await check('recordAiAuditEvent is append-only and idempotent: a retried key returns the first event', async () => {
    const db = fakeDb({ audit_events: [] });
    const ev = { persona: 'amanda', authority_class: 'independent_review', entity_type: 'contact', entity_id: PAT, action: 'x', reason: 'r', idempotency_key: 'amanda:test:once' };
    const a = await AE.recordAiAuditEvent(db, ev);
    const b = await AE.recordAiAuditEvent(db, ev);
    assert.strictEqual(db.tables.audit_events.length, 1);
    assert.strictEqual(b.id, a.id); assert.strictEqual(b.duplicate, true);
  });
  await check('the audit persona CHECK (migration 617) is the roster, exactly', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '617_ai_actor_audit_identity.sql'), 'utf8');
    const m = /audit_events_actor_persona_check CHECK \(actor_persona IS NULL OR actor_persona IN \(([^)]*)\)/.exec(sql.replace(/\s+/g, ' '));
    const inSql = m[1].split(',').map((s) => s.trim().replace(/'/g, '')).sort();
    assert.deepStrictEqual(inSql, ROSTER.ROSTER.map((r) => r.persona).filter((p) => p !== 'general').sort());
    assert.deepStrictEqual(AE.AI_PERSONAS().sort(), inSql);
  });
  await check('the audit restricted-class CHECK is the standing restricted list, exactly', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '617_ai_actor_audit_identity.sql'), 'utf8').replace(/\s+/g, ' ');
    const m = /authority_class NOT IN \(([^)]*)\)/.exec(sql);
    assert.deepStrictEqual(m[1].split(',').map((s) => s.trim().replace(/'/g, '')).sort(), [...RULES.RESTRICTED].sort());
  });

  // ---- the pure rules -----------------------------------------------------------------------
  await check('assess: an opt-out is never flagged, even for an owner at legal', () => {
    const a = HR.assess({ kind: 'contact_method', change: { op: 'opt_out', channel: 'sms' }, evidence: { basis: 'asked to stop texts', document_path: 'mail/x.pdf' } }, { contact: {}, legal: { text: 'at legal' } });
    assert.deepStrictEqual(a, { flags: [], problems: [] });
  });
  await check('assess: staff-entered address -> review; owner at legal -> escalate; no source -> refuse; opt-in without own message -> refuse', () => {
    const ev = { basis: 'the homeowner wrote with the new address', document_id: DOC };
    assert.deepStrictEqual(HR.assess({ kind: 'mailing_address', address: {}, evidence: ev }, { contact: { mailing_address_source: 'staff' }, sameAddress: false }).flags.map((f) => [f.code, f.route]), [['staff_entered', 'review']]);
    assert.deepStrictEqual(HR.assess({ kind: 'mailing_address', address: {}, evidence: ev }, { contact: {}, legal: { text: 'with attorney' } }).flags.map((f) => [f.code, f.route]), [['owner_at_legal', 'escalate']]);
    assert.match(HR.assess({ kind: 'mailing_address', address: {}, evidence: { basis: 'the homeowner wrote' } }, { contact: {} }).problems[0], /requires_source/);
    assert.match(HR.assess({ kind: 'contact_method', change: { op: 'opt_in', channel: 'sms' }, evidence: ev }, { contact: {}, ownMessage: false }).problems[0], /own message/);
    assert.deepStrictEqual(HR.assess({ kind: 'contact_method', change: { op: 'opt_in', channel: 'sms' }, evidence: ev }, { contact: { sms_opt_out: true }, ownMessage: true }).flags.map((f) => f.code), ['opt_out_on_file']);
    assert.deepStrictEqual(HR.assess({ kind: 'contact_method', change: { op: 'add_email', value: 'new@example.test', make_primary: true }, evidence: ev }, { contact: { primary_email: 'old@example.test' }, ownMessage: false }).flags.map((f) => f.code), ['conflicts_on_file']);
    assert.deepStrictEqual(HR.assess({ kind: 'contact_method', change: { op: 'add_email', value: 'new@example.test', make_primary: true }, evidence: ev }, { contact: { primary_email: 'old@example.test' }, ownMessage: true }).flags, []);
    assert.deepStrictEqual(HR.assess({ kind: 'contact_method', change: { op: 'add_phone', value: '832-555-0101', make_primary: true }, evidence: ev }, { contact: { primary_phone: '(832) 555-0101' }, ownMessage: false }).flags, []);
  });
  await check('itemKey: the same request from the same source is one key; another source is another', () => {
    const a = HR.itemKey('amanda', mailItem(PAT)); const b = HR.itemKey('amanda', mailItem(PAT));
    const c = HR.itemKey('amanda', mailItem(PAT, { evidence: { basis: 'x', document_id: DOC } }));
    assert.strictEqual(a, b); assert.notStrictEqual(a, c); assert.ok(a.length <= 200 && a.length >= 8);
  });

  // ---- through standing.authorize and the tools ---------------------------------------------------
  await check('Amanda changes an imported address: executes through the 619 function with her persona, authority, evidence and key', async () => {
    const db = fakeDb(world(), OK);
    const r = await W.runWorkTool('update_mailing_address', tool(db, 'amanda'), { contact_id: PAT, street: '9 New St', city: 'Austin', state: 'TX', zip: '78701', reason: 'Homeowner moved', basis: 'the homeowner wrote with the new address', email_message_id: MSG });
    assert.ok(r.ok && r.executed, JSON.stringify(r));
    const [name, a] = db.calls.find((c) => c[0] === 'set_contact_mailing_address_ai');
    assert.strictEqual(name, 'set_contact_mailing_address_ai');
    assert.deepStrictEqual([a.p_persona, a.p_authority, a.p_evidence.email_message_id, a.p_review], ['amanda', AUTH.amanda, MSG, null]);
    assert.match(a.p_idempotency_key, /^hru:amanda:/);
    const ev = db.tables.authorization_events.find((e) => e.event === 'executed');
    assert.ok(ev && ev.executed_by === 'ai-team:amanda' && ev.delegated_authority_id === AUTH.amanda && ev.action_type === 'homeowner_record_update');
  });
  await check('Claire on a staff-entered address: Amanda\'s independent review, nothing written; Amanda clears it -> executes with the review', async () => {
    const db = fakeDb(world(), OK);
    const r = await W.runWorkTool('update_mailing_address', tool(db, 'claire'), { contact_id: SAM, street: '9 New St', city: 'Austin', state: 'TX', zip: '78701', reason: 'Homeowner moved', basis: 'the homeowner wrote with the new address', document_id: DOC });
    assert.ok(r.ok && r.review && r.review_id, JSON.stringify(r));
    assert.ok(!db.calls.some((c) => c[0] === 'set_contact_mailing_address_ai'));
    const obj = db.tables.objectives[0];
    assert.match(obj.subject_key, /^standing_review:claire:homeowner_record_update:/);
    assert.strictEqual(obj.domain, 'ops');
    const out = await SA.clearReview(db, r.review_id, { note: 'Checked: the homeowner letter is newer than the office entry' });
    assert.strictEqual(out.decision, 'execute', JSON.stringify(out));
    const call = db.calls.find((c) => c[0] === 'set_contact_mailing_address_ai');
    assert.ok(call && call[1].p_persona === 'claire' && call[1].p_review && call[1].p_review.by === 'ai-team:amanda' && call[1].p_review.objective_id === r.review_id, JSON.stringify(call));
  });
  await check('an owner at legal: held for Ed in Amanda\'s queue, nothing written', async () => {
    const db = fakeDb(world(), OK);
    const r = await W.runWorkTool('update_mailing_address', tool(db, 'reese'), { contact_id: LEX, street: '9 New St', city: 'Austin', state: 'TX', zip: '78701', reason: 'Homeowner moved', basis: 'the homeowner wrote with the new address', document_id: DOC });
    assert.ok(r.ok && r.escalated, JSON.stringify(r));
    assert.ok(!db.calls.length);
    assert.ok(db.tables.objectives.some((o) => o.subject_refs && o.subject_refs.standing_review && o.subject_refs.standing_review.reasons.some((x) => x.code === 'escalation_for_ed')), JSON.stringify(db.tables.objectives));
  });
  await check('an opt-out for an owner at legal is honoured at once', async () => {
    const db = fakeDb(world(), OK);
    const r = await W.runWorkTool('update_contact_method', tool(db, 'claire'), { contact_id: LEX, op: 'opt_out', channel: 'sms', reason: 'STOP', basis: 'the homeowner asked by letter to stop texts', document_path: 'mail/stop.pdf' });
    assert.ok(r.ok && r.executed, JSON.stringify(r));
    assert.deepStrictEqual(db.calls[0][1].p_change, { op: 'opt_out', channel: 'sms' });
  });
  await check('an opt-in from a document (not the homeowner\'s own message) is refused; from the homeowner\'s email it executes', async () => {
    const db = fakeDb(world(), OK);
    const no = await W.runWorkTool('update_contact_method', tool(db, 'amanda'), { contact_id: PAT, op: 'opt_in', channel: 'sms', reason: 'opt in', basis: 'a form says they want texts', document_id: DOC });
    assert.ok(!no.ok && no.error === 'refused' && /own message/.test(no.detail), JSON.stringify(no));
    const no2 = await W.runWorkTool('update_contact_method', tool(db, 'amanda'), { contact_id: PAT, op: 'opt_in', channel: 'sms', reason: 'opt in', basis: 'an email says they want texts', email_message_id: MSG_X });
    assert.ok(!no2.ok, 'a stranger\'s email is not the homeowner\'s own message');
    const yes = await W.runWorkTool('update_contact_method', tool(db, 'amanda'), { contact_id: PAT, op: 'opt_in', channel: 'sms', reason: 'opt in', basis: 'the homeowner asked by email for texts', email_message_id: MSG });
    assert.ok(yes.ok && yes.executed, JSON.stringify(yes));
  });
  await check('the email being answered is the default source', async () => {
    const db = fakeDb(world(), OK);
    const r = await W.runWorkTool('update_contact_method', tool(db, 'amanda', { sourceEmail: { id: MSG } }), { contact_id: PAT, op: 'add_phone', value: '713-555-0102', reason: 'new phone', basis: 'the homeowner gave a new phone number' });
    assert.ok(r.ok && r.executed, JSON.stringify(r));
    assert.strictEqual(db.calls[0][1].p_evidence.email_message_id, MSG);
  });
  await check('no source at all is refused (nothing written)', async () => {
    const db = fakeDb(world(), OK);
    const r = await W.runWorkTool('update_mailing_address', tool(db, 'amanda'), { contact_id: PAT, street: '9 New St', city: 'Austin', state: 'TX', zip: '78701', reason: 'moved', basis: 'someone said so on the phone' });
    assert.ok(!r.ok && /requires_source/.test(r.detail), JSON.stringify(r));
    assert.strictEqual(db.calls.length, 0);
  });
  await check('teammates outside the lane cannot use the record tools', async () => {
    for (const p of ['kat', 'emma', 'annie', 'miranda', 'paige', 'tessa']) {
      const r = await W.runWorkTool('update_mailing_address', tool(fakeDb(world(), OK), p), { contact_id: PAT, street: '9 New St', city: 'Austin', reason: 'x', basis: 'the homeowner wrote', document_id: DOC });
      assert.strictEqual(r.error, 'not_in_lane', p);
    }
  });
  await check('before the owner approves the grant: blocked, naming the step (nothing written)', async () => {
    const w = world(); w.delegated_authorities = [{ ...auth('amanda'), persona: 'kat', action_class: 'journal_entry' }];
    const db = fakeDb(w, OK);
    const r = await W.runWorkTool('update_mailing_address', tool(db, 'claire'), { contact_id: PAT, street: '9 New St', city: 'Austin', state: 'TX', zip: '78701', reason: 'moved', basis: 'the homeowner wrote', document_id: DOC });
    assert.ok(!r.ok && r.error === 'no_standing_authority' && /policy request/.test(r.blocked.needs), JSON.stringify(r));
    assert.strictEqual(db.calls.length, 0);
    const w2 = world(); w2.delegated_authorities = [];
    const r2 = await W.runWorkTool('update_mailing_address', tool(fakeDb(w2, OK), 'claire'), { contact_id: PAT, street: '9 New St', city: 'Austin', reason: 'moved', basis: 'the homeowner wrote', document_id: DOC });
    assert.strictEqual(r2.error, 'no_standing_authority');
  });
  await check('a database refusal (the 619 function) is reported, never as done', async () => {
    const db = fakeDb(world(), { set_contact_mailing_address_ai: () => ({ data: { status: 'review_required', reason: 'staff_entered', detail: 'the evidence is not newer' }, error: null }) });
    const r = await W.runWorkTool('update_mailing_address', tool(db, 'amanda'), { contact_id: PAT, street: '9 New St', city: 'Austin', state: 'TX', zip: '78701', reason: 'moved', basis: 'the homeowner wrote with it', document_id: DOC });
    assert.ok(!r.ok && r.error === 'not_recorded' && /review_required/.test(r.detail), JSON.stringify(r));
  });
  await check('the policy request grants exactly Amanda, Reese and Claire the class (not restricted; nothing seeded active)', () => {
    const R = require('../scripts/request_homeowner_record_authority');
    const items = R.policyItems();
    assert.deepStrictEqual(items.map((i) => [i.op, i.persona, i.action_class]), [['grant', 'amanda', 'homeowner_record_update'], ['grant', 'reese', 'homeowner_record_update'], ['grant', 'claire', 'homeowner_record_update']]);
    assert.ok(!RULES.isRestricted('homeowner_record_update'));
    assert.ok(items.every((i) => i.conditions.requires_evidence && i.conditions.requires_source && i.conditions.money_effect === false));
    assert.match(R.requestText('ABCD1234').subject, /^Owner authorization ABCD1234: /);
    for (const f of ['617_ai_actor_audit_identity.sql', '619_ai_homeowner_record_maintenance.sql']) assert.ok(!/INSERT INTO delegated_authorities/i.test(fs.readFileSync(path.join(__dirname, '..', 'migrations', f), 'utf8')), `${f} seeds no authority`);
  });
  await check('Claire is a standing-authority teammate label (never a person)', () => {
    assert.match(RULES.approverLabel('claire', { id: AUTH.claire, action_class: 'homeowner_record_update', version: 1 }), /^Claire \(AI front office\) under standing authority /);
  });

  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();

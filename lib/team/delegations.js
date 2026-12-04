// ============================================================================
// lib/team/delegations.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed: "Amanda should be delegating accounting transactions to Kat and overseeing completion when she
// encounters a limitation. Lookup limits and permission restrictions cannot be where the work stops."
//
// A delegation is a tracked assignment (an objective; no new table) that Amanda opens for a teammate
// (Kat for accounting, Emma for payables) when a request needs work her own tools do not do:
//   subject_key   delegation:<persona>:<fingerprint>   (the same delegation twice attaches, never duplicates)
//   owner         the teammate; accountable Amanda
//   subject_refs  { kind 'delegation', action 'work_request', persona, request (what to do), limitation (why
//                   Amanda could not), origin { email_id, requester, subject }, expect (optional: the ledger
//                   posting that proves completion), community, delegated_by, provenance 'teammate_delegation',
//                   state 'pending', attempts }
// The teammate's own code does the work: lib/team/owner_instructions.runPending runs it through the same
// 'work_request' action (the teammate's answer engine and its normal tools), so every authorization control
// still applies. A delegation is NOT an approval: no approver field is ever written.
// DONE only when the teammate resolves it with evidence AND, when Amanda named the expected posting, that
// posting is on the homeowner ledger (verifyPosted). Not finished -> retried (bounded), then back to Amanda
// with the reason (an 'escalated' event), never silently dropped.
// Picked up by the existing owner_instructions runner (its lease; Amanda's oversight sweep) and once right
// after it is opened. Never polled on its own timer.
// ============================================================================
const crypto = require('crypto');

const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const PREFIX = 'delegation:';
const TEAMMATES = { kat: 'accounting', emma: 'ap' };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PURE: the posting that proves completion, from the tool input. -> { expect } | { error } */
function expectOf(input = {}) {
  const has = input.expect_amount != null || input.expect_date || input.expect_property;
  if (!has) return { expect: null };
  const amt = Number(String(input.expect_amount == null ? '' : input.expect_amount).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(amt) || amt <= 0) return { error: 'expect_amount must be a positive dollar amount' };
  if (input.expect_date && !DATE.test(String(input.expect_date))) return { error: 'expect_date must be YYYY-MM-DD' };
  if (!input.expect_property) return { error: 'expect_property (the lot\'s street address or property id) is required with an expected posting' };
  return { expect: { amount_cents: Math.round(amt * 100), date: input.expect_date || null, property: short(input.expect_property, 160) } };
}

/** PURE: the fingerprint of one delegation (same teammate, association, request and origin -> same assignment). */
function fingerprint({ persona, community_id, request, origin_email_id, expect }) {
  return crypto.createHash('sha256').update(JSON.stringify([persona, community_id || null, short(request, 600).toLowerCase(), origin_email_id || null, expect || null])).digest('hex').slice(0, 20);
}

/** PURE: what the teammate is told. */
function brief(ins) {
  const o = ins.origin || {};
  const who = o.requester && (o.requester.name || o.requester.email);
  const e = ins.expect;
  return [
    `Amanda delegated this work to you to carry through to completion (a delegation, not an approval: anything that needs Ed's or the board's approval still goes through the normal approval, and your standing authority and checks apply as always).`,
    `THE WORK: ${ins.request}`,
    ...(ins.community ? [`ASSOCIATION: ${ins.community}`] : []),
    ...(who ? [`REQUESTED BY: ${who}${o.subject ? ` (email "${o.subject}"${o.email_id ? `, email id ${o.email_id}` : ''})` : ''}`] : []),
    ...(ins.limitation ? [`WHY AMANDA DELEGATED IT: ${ins.limitation}`] : []),
    ...(e ? [`DONE MEANS: a ${(e.amount_cents / 100).toFixed(2)} posting on the homeowner ledger of ${e.property}${e.date ? ` dated ${e.date}` : ''}. Amanda verifies it on the ledger before this closes.`] : []),
    'Check the ledger for a prior posting first (no duplicates). Do the work with your own tools and records, and report what you did with the record for each fact (ids, amounts, dates). Say plainly what you could not do and what is still needed, and from whom. Never contact a board or a homeowner about this.',
  ].join('\n\n');
}

async function propertyFor(supabase, community_id, property) {
  const p = String(property || '').trim();
  if (!p) return null;
  let q = supabase.from('properties').select('id, street_address, community_id');
  q = UUID.test(p) ? q.eq('id', p) : q.ilike('street_address', `${p.replace(/[%_]/g, '')}%`);
  if (community_id) q = q.eq('community_id', community_id);
  const { data, error } = await q.limit(3);
  if (error) throw new Error(`property lookup: ${error.message}`);
  return (data || []).length === 1 ? data[0] : null;
}

/**
 * Is the expected posting on the homeowner ledger? A row created after the delegation opened is the teammate's
 * posting; a matching row that was already there means it was posted before (no duplicate is to be made), reported
 * as already_posted so Amanda tells the requester exactly that. -> { posted, already_posted, rows, reason }
 */
async function verifyPosted(supabase, { expect, community_id, opened_at }) {
  if (!expect) return { posted: null, rows: [], reason: 'no expected posting named' };
  const prop = await propertyFor(supabase, community_id, expect.property);
  if (!prop) return { posted: false, rows: [], reason: `the lot "${expect.property}" did not resolve to exactly one property` };
  let q = supabase.from('homeowner_transactions').select('id, transaction_date, amount_cents, description, created_at').eq('property_id', prop.id).in('amount_cents', [expect.amount_cents, -expect.amount_cents]);
  if (expect.date) q = q.eq('transaction_date', expect.date);
  const { data, error } = await q.limit(10);
  if (error) throw new Error(`ledger check: ${error.message}`);
  const all = data || [];
  const fresh = opened_at ? all.filter((r) => String(r.created_at) >= String(opened_at)) : all;
  const rows = (fresh.length ? fresh : all).map((r) => ({ id: r.id, date: r.transaction_date, amount_cents: r.amount_cents, description: short(r.description, 120), created_at: r.created_at }));
  const already = !fresh.length && all.length > 0;
  return { posted: all.length > 0, already_posted: already, property_id: prop.id, rows, reason: all.length ? null : 'the posting is not on the homeowner ledger yet' };
}

/** Amanda's tool: open (or attach to) a delegation for a teammate. */
async function delegate(ctx, input = {}) {
  const persona = String(input.teammate || 'kat').toLowerCase();
  if (!TEAMMATES[persona]) return { ok: false, error: `delegate to ${Object.keys(TEAMMATES).join(' or ')}` };
  const request = short(input.request, 2000);
  if (request.length < 20) return { ok: false, error: 'say what the teammate is to do (the transaction, the lot, the amount, the date) in 20+ characters' };
  const ex = expectOf(input);
  if (ex.error) return { ok: false, error: ex.error };
  let com = null;
  if (input.community) {
    const r = await require('../lookups').resolveCommunity(ctx.principal, input.community);
    com = r.community || null;
    if (!com) return { ok: false, error: `association "${input.community}" not found` };
  }
  if (com) require('../lookups/principal').assertCommunity(ctx.principal, com.id);
  if (ex.expect && !(await propertyFor(ctx.supabase, com && com.id, ex.expect.property))) return { ok: false, error: `the lot "${ex.expect.property}" did not resolve to exactly one property${com ? ` in ${com.name}` : ' (name the association)'}` };
  let origin = null;
  if (input.source_email_id) {
    const { data: m, error } = await ctx.supabase.from('email_messages').select('id, sender_email, sender_name, subject, community_id').eq('id', String(input.source_email_id)).maybeSingle();
    if (error || !m) return { ok: false, error: 'source_email_id not found' };
    origin = { email_id: m.id, requester: { email: m.sender_email || null, name: m.sender_name || null }, subject: short(m.subject, 200) };
  } else if (input.requester) origin = { email_id: null, requester: { name: short(input.requester, 120) }, subject: null };
  const fp = fingerprint({ persona, community_id: com && com.id, request, origin_email_id: origin && origin.email_id, expect: ex.expect });
  const key = `${PREFIX}${persona}:${fp}`;
  if (ctx.dryRun) return { ok: true, dry_run: true, would: `delegate to ${persona}: ${short(request, 200)}` };
  const by = ctx.persona || 'amanda';
  const R = require('../amanda/request');
  const t = await R.attachOrOpen(ctx.supabase, { subjectKey: key, community: com ? { id: com.id } : null, domain: TEAMMATES[persona], title: short(`Delegated to ${persona === 'kat' ? 'Kat' : 'Emma'}: ${request}`, 140), nextAction: short(`${persona}: carry out the delegated work; Amanda verifies completion`, 300), refs: null, ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: input.priority === 'high' ? 'high' : 'normal' });
  if (!t.obj) return { ok: false, error: t.reason || 'could not open the delegation' };
  if (!t.obj.created) return { ok: true, delegation_id: t.obj.id, attached: true, note: 'this delegation is already open; it is being worked' };
  const now = new Date().toISOString();
  const refs = { kind: 'delegation', action: 'work_request', persona, request, limitation: short(input.limitation, 600) || null, origin, expect: ex.expect, community: com ? com.name : null, community_id: com ? com.id : null, delegated_by: by, provenance: 'teammate_delegation', opened_at: now, state: 'pending', attempts: 0, history: [] };
  const up = await ctx.supabase.from('objectives').update({ subject_refs: refs, updated_at: now }).eq('id', t.obj.id);
  if (up.error) return { ok: false, error: `delegation details not stored: ${up.error.message}` };
  await ctx.supabase.from('objective_events').insert({ objective_id: t.obj.id, actor: by, kind: 'note', summary: short(`Delegated to ${persona}: ${request}${refs.limitation ? ` (why: ${refs.limitation})` : ''}`, 2000) });
  // Run it now through the existing runner (its own lease; the oversight sweep picks it up otherwise).
  if (!ctx.noKick) setImmediate(() => { require('./owner_instructions').runPending(ctx.supabase).catch((e) => console.warn('[delegations] run after delegate failed:', e.message)); });
  return { ok: true, delegation_id: t.obj.id, teammate: persona, expect: ex.expect, records: { objective_ids: [t.obj.id] } };
}

/** Amanda's tool: her delegations, their state and whether the expected posting is on the ledger. */
async function status(ctx, input = {}) {
  let q = ctx.supabase.from('objectives').select('id, title, status, community_id, subject_refs, created_at, updated_at').like('subject_key', `${PREFIX}%`).order('created_at', { ascending: false }).limit(Math.min(Number(input.limit) || 25, 50));
  if (!input.include_closed) q = q.in('status', ['open', 'waiting_human', 'waiting_third_party']);
  const { data, error } = await q;
  if (error) return { ok: false, error: error.message };
  const P = require('../lookups/principal');
  const rows = (data || []).filter((o) => !o.community_id || P.canCommunity(ctx.principal, o.community_id));
  const out = [];
  for (const o of rows) {
    const s = o.subject_refs || {};
    const v = s.expect ? await verifyPosted(ctx.supabase, { expect: s.expect, community_id: o.community_id, opened_at: s.opened_at }).catch((e) => ({ posted: null, reason: e.message })) : { posted: null };
    out.push({ delegation_id: o.id, teammate: s.persona, status: o.status, state: s.state, attempts: s.attempts || 0, request: short(s.request, 300), requester: s.origin && s.origin.requester, last_result: s.result ? short(s.result.wait || s.result.error || s.result.answer, 400) : null, posted: v.posted, already_posted: !!v.already_posted, ledger: v.rows || [], opened: o.created_at });
  }
  return { ok: true, delegations: out };
}

const TOOLS = {
  delegate_to_teammate: {
    def: { name: 'delegate_to_teammate', description: 'Delegate a transaction or other work your own tools cannot do (a posting, a charge, a receipt application, a correction, a payable) to Kat (accounting) or Emma (payables), when you hit a limitation (no posting tool, a lookup limit, a permission). It becomes a tracked assignment the teammate carries out with her own tools and authority; it is retried if she cannot finish and comes back to you with the reason. Name the expected posting (expect_property, expect_amount, expect_date) when there is one: it closes only when that posting is on the homeowner ledger. Give source_email_id to tie it to the requester\'s email. Then check delegation_status, and reply to the requester once it is verified.', input_schema: { type: 'object', properties: { teammate: { type: 'string', enum: ['kat', 'emma'] }, request: { type: 'string', description: 'what to do: the transaction, the lot, the amount, the date, the source document' }, community: { type: 'string' }, limitation: { type: 'string', description: 'why you could not do it yourself' }, source_email_id: { type: 'string' }, requester: { type: 'string' }, expect_property: { type: 'string', description: 'street address or property id of the lot' }, expect_amount: { type: 'string', description: 'dollars, e.g. 35.00' }, expect_date: { type: 'string', description: 'YYYY-MM-DD posting date' }, priority: { type: 'string', enum: ['normal', 'high'] } }, required: ['teammate', 'request'] } },
    write: true,
    run: delegate,
  },
  delegation_status: {
    def: { name: 'delegation_status', description: 'Your delegations to Kat and Emma: each one\'s state, attempts, the teammate\'s last result and whether the expected posting is on the homeowner ledger (read-only).', input_schema: { type: 'object', properties: { include_closed: { type: 'boolean' }, limit: { type: 'number' } } } },
    run: status,
  },
};

module.exports = { PREFIX, TEAMMATES, TOOLS, expectOf, fingerprint, brief, verifyPosted, delegate, status, propertyFor };

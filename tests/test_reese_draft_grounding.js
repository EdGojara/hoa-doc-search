#!/usr/bin/env node
// Reese's replies to staff are grounded in the records (lib/team/closing_reply), the staff-mail rules
// (lib/email/staff_send_rules), and a killed run resumes cleanly (lib/team/reese_backlog). 2026-12-02.
// Synthetic data only: no production records, names, addresses or amounts. No network: engine, gates and model stubbed.
const assert = require('assert');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
require('../lib/lookups/principal').assertCommunity = () => true;

const C = '00000000-0000-4000-8000-0000000000c1';
const P = '00000000-0000-4000-8000-0000000000a1';
const M = '00000000-0000-4000-8000-0000000000e1';
const PKT = '00000000-0000-4000-8000-0000000000d1';
const SALE = '00000000-0000-4000-8000-0000000000b1';
const RC = '00000000-0000-4000-8000-0000000000f1';
const KAT = '00000000-0000-4000-8000-0000000000f9';
const REESE = 'reese@bedrocktx.com';
const AMANDA = require('../lib/email/graph_send').AMANDA_MAILBOX.toLowerCase();

function fakeDb(tables) {
  let seq = 100;
  const like = (v, pat) => new RegExp('^' + String(pat).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's').test(String(v == null ? '' : v));
  const get = (r, k) => k.split('->').map((p) => p.replace(/^>/, '')).reduce((o, p) => (o == null ? undefined : o[p]), r);
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => {
      const x = get(r, k);
      if (op === 'eq') return String(x) === String(v); if (op === 'neq') return x !== v; if (op === 'is') return x == null; if (op === 'in') return v.includes(x);
      if (op === 'like') return like(x, v); if (op === 'lte') return x != null && String(x) <= String(v); if (op === 'gte') return x != null && String(x) >= String(v); return true;
    });
    const exec = (one) => {
      // The real schema: library_documents has uploaded_at, no created_at (12/3: the g2 read failed on it in production).
      if (st.badCol) return { data: null, error: { code: '42703', message: `column ${table}.${st.badCol} does not exist` } };
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') {
        const rows = (Array.isArray(st.row) ? st.row : [st.row]).map((r) => ({ id: r.id || `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, created_at: new Date().toISOString(), ...r }));
        for (const row of rows) {
          if (table === 'audit_events' && row.idempotency_key && t.some((x) => x.idempotency_key === row.idempotency_key)) return { data: null, error: { code: '23505', message: 'duplicate' } };
          if (table === 'objectives' && row.subject_key && t.some((x) => x.subject_key === row.subject_key && ['open', 'waiting_human', 'waiting_third_party'].includes(x.status))) return { data: null, error: { code: '23505', message: 'open subject' } };
          t.push(row);
        }
        return { data: one ? rows[0] : rows, error: null };
      }
      if (st.op === 'update') { const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(st.patch)))); return { data: one ? hit[0] || null : hit, error: null }; }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim);
      return { data: one ? rows[0] || null : rows, error: null };
    };
    const q = {
      select(cols) { if (table === 'library_documents' && /(^|[\s,])created_at([\s,]|$)/.test(String(cols || ''))) st.badCol = 'created_at'; return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, contains() { return q; }, or() { return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, neq(k, v) { st.f.push([k, 'neq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; },
      in(k, v) { st.f.push([k, 'in', v]); return q; }, like(k, v) { st.f.push([k, 'like', v]); return q; }, ilike(k, v) { st.f.push([k, 'like', v]); return q; },
      lte(k, v) { st.f.push([k, 'lte', v]); return q; }, gte(k, v) { st.f.push([k, 'gte', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); },
      then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); },
    };
    return q;
  };
  return { from, tables };
}

const today = new Date().toISOString();
// The synthetic closing: a packet that is also the resale certificate, filed TODAY from the staffer's own message; a
// $900.00 Association check whose memo states the split; a $350.00 Bedrock fee check; the closing recorded; Kat's item open.
const packetNotes = { kind: 'closing_packet', property_id: P, document_type: 'Resale certificate and closing packet', closing_date: '2099-01-10', email_message_id: M,
  checks: [{ check_number: '100001', amount_cents: 90000, payee: 'Example Creek HOA', memo: 'HOA Dues-Seller $450 + HOA Working Capital $450', classification: 'ASSOCIATION_PAYMENT' },
    { check_number: '100002', amount_cents: 35000, payee: 'Bedrock Association Management', memo: 'Transfer fee', classification: 'BEDROCK_FEE' }] };
const inbound = (o = {}) => ({ id: M, mailbox: REESE, direction: 'inbound', sender_email: 'staffer@bedrocktx.com', sender_name: 'Sam Staffer', classification: 'internal', community_id: C, resolved_property_id: P,
  subject: 'Closing for 100 Example Creek Ln', body_full: 'Attached is the resale certificate and closing packet. Please add it and apply the checks.', received_at: '2099-01-15T15:00:00Z', conversation_id: 'conv-1',
  internet_message_id: '<grounding-1@example.test>', recipients: [REESE], extracted: { recipients: { to: [{ address: REESE }], cc: [{ address: AMANDA }], complete: true }, backlog_review: { connected_at: '2099-01-20T00:00:00Z', at: '2099-01-20T00:00:00Z', reason: 'before connect' } }, ...o });
function world(extra = {}) {
  const tables = {
    email_messages: [inbound()], outbound_email_drafts: [], objective_events: [], audit_events: [{ id: 'aud-file', entity_type: 'library_document', entity_id: PKT, action: 'closing_document.filed', created_at: today, evidence: { email_message_id: M } }],
    library_documents: [{ id: PKT, community_id: C, title: 'Closing packet: 100 Example Creek Ln (settled 2099-01-10)', category: 'scanned_mail', uploaded_at: today, extraction_notes: JSON.stringify(packetNotes) }],
    homeowner_check_receipts: [{ id: RC, property_id: P, community_id: C, status: 'scanned', check_number: '100001', amount_cents: 90000, payee_name: 'Example Creek HOA', memo: 'HOA Dues-Seller $450 + HOA Working Capital $450', front_document_id: PKT }],
    homeowner_check_receipt_allocations: [],
    home_sales: [{ id: SALE, property_id: P, status: 'closed', closing_date: '2099-01-10' }], ownership_change_proposals: [],
    objectives: [{ id: KAT, subject_key: `reese_accounting:${P}:abc`, status: 'open', owner_persona: 'kat', subject_refs: { kind: 'accounting_request', receipt_ids: [RC], source_message_id: M } }],
    properties: [{ id: P, street_address: '100 Example Creek Ln', community_id: C }], user_profiles: [{ email: 'staffer@bedrocktx.com', role: 'staff', is_active: true }], ...extra };
  return { db: fakeDb(tables), tables };
}
const CR = require('../lib/team/closing_reply');
const SR = require('../lib/email/staff_send_rules');
const RB = require('../lib/team/reese_backlog');
const HR = require('../lib/team/held_replies');

// The synthetic version of the held draft that went wrong: every one of the five faults.
const BAD = `Hi Sam,\n\nThank you for the closing documents. I reviewed the full thread and the records for this lot (property_id ${P}).\nThe deed (document ${PKT}) was already on file, so no new filing was needed.\nThe closing is recorded on home sale ${SALE}.\nThe $900.00 check still needs a person to decide the allocation split between the seller and buyer accounts, since the memo does not state the split. Receipt ${RC} is prepared.\nThe $350.00 check is Bedrock's management transfer fee.\nPlease let me know if anything else is needed.\nI will keep tracking this closing until every item is done.\nThank you.`;

// ---- 1. the facts -------------------------------------------------------------------------------------------
check('the facts come from the records: document types from the filing, filed from this message today, the split from the memo, the Bedrock fee check', async () => {
  const w = world();
  const f = await CR.closingFacts(w.db, { propertyId: P, communityId: C, messageIds: [M] });
  assert.deepStrictEqual(f.documents[0].types.sort(), ['closing_packet', 'resale_certificate']);
  assert.deepStrictEqual([f.documents[0].filed_today, f.documents[0].filed_from_message], [true, true]);
  assert.deepStrictEqual(f.checks[0].split, [{ label: 'dues', amount_cents: 45000 }, { label: 'working capital', amount_cents: 45000 }]);
  assert.strictEqual(f.checks[0].kat_item_id, KAT); assert.strictEqual(f.closing.recorded, true);
  assert.deepStrictEqual(f.bedrock_fee_checks.map((b) => b.amount_cents), [35000]);
  assert.ok(/document .* filed .*resale certificate/.test(f.evidence) && /home sale .*closing recorded/.test(f.evidence), f.evidence);
  // A prepared allocation wins over the memo.
  const w2 = world({ homeowner_check_receipt_allocations: [{ receipt_id: RC, line_no: 1, purpose: 'assessment', amount_cents: 60000, status: 'prepared' }, { receipt_id: RC, line_no: 2, purpose: 'capitalization_fee', amount_cents: 30000, status: 'prepared' }] });
  const f2 = await CR.closingFacts(w2.db, { propertyId: P, communityId: C });
  assert.deepStrictEqual([f2.checks[0].split.map((s) => s.amount_cents), f2.checks[0].split_source], [[60000, 30000], 'prepared allocation']);
});

check('splitFrom reads a stated split only when the labelled parts add up to the check', () => {
  assert.deepStrictEqual(CR.splitFrom('HOA Dues-Seller 450.00 HOA Working Capital 450.00', 90000).map((s) => s.label), ['dues', 'working capital']);
  assert.strictEqual(CR.splitFrom('Check #620694 for $900.00', 90000), null, 'a check number is not a split');
  assert.strictEqual(CR.splitFrom('Dues $400 + Working Capital $450', 90000), null, 'parts that do not add up are not a split');
  assert.strictEqual(CR.splitFrom('', 90000), null);
});

// ---- 2. the deterministic check -----------------------------------------------------------------------------
check('the draft check rejects every fault of the bad draft against its own evidence', async () => {
  const w = world();
  const f = await CR.closingFacts(w.db, { propertyId: P, communityId: C, messageIds: [M] });
  const issues = CR.draftIssues(BAD, f).join('\n');
  assert.ok(/split of a check is not known/.test(issues), '(a) the split');
  assert.ok(/names a deed, but no deed is on file/.test(issues), '(b) the document type');
  assert.ok(/already on file, but the .* was filed today/.test(issues), '(b) already on file');
  assert.ok(/raw_system_id/.test(issues) && /raw_system_field: .*property_id/.test(issues), '(c) raw ids');
  assert.ok(/too_long_for_staff/.test(issues), '(e) long');
  // A deed on file makes "deed" true; a document filed on an earlier day from another message may be "already on file".
  const g = { ...f, documents: [{ id: 'x', types: ['deed'], filed_today: false, filed_this_run: false, filed_from_message: false }] };
  assert.deepStrictEqual(CR.draftIssues('Hi Sam,\n\nThe deed was already on file.', g), []);
});

check('the rendered reply is short, plain, grounded, carries no ids, and passes the check and the completion gate', async () => {
  const w = world();
  const f = await CR.closingFacts(w.db, { propertyId: P, communityId: C, messageIds: [M] });
  const body = CR.renderReply(f, { firstName: 'Sam' });
  assert.strictEqual(body, 'Hi Sam,\n\nThe resale certificate and closing packet for 100 Example Creek Ln are filed, and the closing is recorded.\nThe $900.00 check (#100001, $450.00 dues and $450.00 working capital) is prepared and with Kat to record.\nThe $350.00 check (#100002) is Bedrock\'s transfer fee, handled through Bedrock\'s own receipts, with no association receipt.');
  assert.deepStrictEqual(CR.draftIssues(body, f), []);
  assert.deepStrictEqual(require('../lib/team/completion_claims').unverifiedClaims(body, f.evidence), []);
  assert.ok(!/—/.test(body), 'no em-dashes');
});

check('rule g2: the second production redraft is rejected (deed, already filed today, split missing, $350 in Check Receipts), the lot found from the run\'s records', async () => {
  // As production: the message carries no resolved lot; the packet reader typed the document as a deed; filed and
  // prepared earlier the same Central day, not in this run.
  const earlier = new Date(Date.now() - 5 * 60000).toISOString();
  const notes = { ...packetNotes, document_type: 'Deed' };
  const w = world({ email_messages: [inbound({ resolved_property_id: null })],
    library_documents: [{ id: PKT, community_id: C, title: 'closing packet: 100 Example Creek Ln', category: 'scanned_mail', created_at: earlier, extraction_notes: JSON.stringify(notes) }] });
  w.tables.audit_events[0].created_at = earlier; w.tables.audit_events[0].new_value = { property_id: P }; w.tables.homeowner_check_receipts[0].created_at = earlier;
  const email = w.tables.email_messages[0];
  assert.strictEqual(await CR.lotOf(w.db, email, { receipt_ids: [RC] }, [M]), P, 'the lot from the receipt the run touched');
  assert.strictEqual(await CR.lotOf(w.db, email, {}, [M]), P, 'or from the filing made from this conversation');
  const f = await CR.closingFacts(w.db, { propertyId: P, communityId: C, messageIds: [M], senderText: email.body_full, runStartedAt: new Date().toISOString() });
  assert.deepStrictEqual(f.documents[0].types.sort(), ['closing_packet', 'resale_certificate'], 'never "deed" for a packet; the sender\'s words');
  assert.deepStrictEqual([f.documents[0].filed_this_run, f.documents[0].filed_today, f.checks[0].prepared_today], [false, true, true]);
  const second = 'Hi Sam,\n\nThis deed and closing packet are already filed on the lot. The $900 check (No. 100001) is already in Check Receipts as scanned, so nothing further was done with it. The $350 check (No. 100002) is Bedrock\'s fee; I am preparing it in Check Receipts for Kat to route to Bedrock\'s own receipt handling.';
  const issues = CR.draftIssues(second, f).join('\n');
  assert.ok(/names a deed/.test(issues), '(1) deed');
  assert.ok(/already on file, but .* filed today/.test(issues), '(1) already filed, same Central day');
  assert.ok(/split_missing/.test(issues), '(2) the split');
  assert.ok(/already in Check Receipts, but its receipt was prepared today/.test(issues) && /nothing further was done/.test(issues), 'the receipt prepared today and with Kat');
  assert.ok(/Bedrock fee check is being prepared in Check Receipts/.test(issues), '(3) the $350 wording');
  const good = CR.renderReply(f, { firstName: 'Sam' });
  assert.deepStrictEqual(CR.draftIssues(good, f), []);
  assert.ok(/resale certificate and closing packet .* are filed/.test(good) && /\$450\.00 dues and \$450\.00 working capital/.test(good) && /no association receipt/.test(good) && !/deed|Check Receipts/.test(good), good);
});

check('rule g2: the held draft from the earlier rule is re-reviewed once, rejected and superseded in the SAME row (lot from the draft\'s records)', async () => {
  const w = world({ email_messages: [inbound({ resolved_property_id: null })] });
  await HR.recordHeld(w.db, { email: w.tables.email_messages[0], persona: 'reese', kind: 'backlog', reasons: ['received before connect'] });
  const bad = 'Hi Sam,\n\nThis deed and closing packet are already filed on the lot. The $350 check (No. 100002) is Bedrock\'s fee; I am preparing it in Check Receipts for Kat.';
  const h = await RB.holdIfBacklog(w.db, w.tables.email_messages[0], { body: bad, persona: 'reese', cc: [] }, { records: { receipt_ids: [RC], library_document_ids: [PKT] } });
  const review = w.tables.objectives.find((o) => String(o.subject_key).startsWith('held_reply:reese:'));
  review.subject_refs = { ...review.subject_refs, backlog_run: { id: 'g1-run', status: 'done', draft_queue_id: h.draft_queue_id, rule: RB.NEEDS_REPLY_RULE, decision: 'outstanding', draft_rule: 'g1' } };
  assert.ok((await RB.backlogCandidates(w.db)).some((c) => c.email_id === M), 'g1 drafts are picked up under g2');
  const deps = { needsReply: needsOutstanding, selfReview: false, followThrough: false,
    inboxAnswer: { senderPrincipal: async () => ({ principal: { kind: 'staff' } }), answerInbound: async () => ({ body: bad, evidence: '', cc: [], work_records: {} }) } };
  const r = await RB.workBacklogItem(w.db, { emailId: M, requester: null, deps });
  assert.ok(r.ok && r.grounding && r.grounding.redrafted, JSON.stringify(r));
  assert.strictEqual(w.tables.outbound_email_drafts.length, 1);
  const d = w.tables.outbound_email_drafts[0];
  assert.strictEqual(d.id, h.draft_queue_id);
  assert.ok(/no association receipt/.test(d.body_text) && !/deed/.test(d.body_text) && /\$450\.00 dues/.test(d.body_text), d.body_text);
  assert.ok(w.tables.audit_events.some((a) => a.action === 'backlog_reply.review_rejected' && a.entity_id === h.draft_queue_id && a.actor_persona === 'reese'));
  assert.strictEqual(review.subject_refs.backlog_run.draft_rule, RB.DRAFT_RULE);
});

// ---- 3. staff-mail rules for every teammate --------------------------------------------------------------------
check('staff rules: raw ids are flagged (uuid, field name, short id); a case number and a check number are not', () => {
  assert.ok(SR.bodyIssues(`see ${P}`).length); assert.ok(SR.bodyIssues('the home_sale_id is set').length); assert.ok(SR.bodyIssues('held draft 1f2e3d4c').length);
  assert.deepStrictEqual(SR.bodyIssues('Re STI-ARC-2026-0005: check #620694 for $900.00 at 100 Example Creek Ln is with Kat.'), []);
});

check('staff rules: reply-all keeps the original Cc (Amanda), resolves her alias, never adds the own mailbox or the sender, and an outsider stops reply-all', () => {
  const r = SR.replyAllRecipients({ inbound: inbound(), cc: null, ownMailbox: REESE });
  assert.deepStrictEqual([r.cc, r.replyAll], [[AMANDA], true]);
  const alias = SR.replyAllRecipients({ inbound: inbound({ extracted: { recipients: { to: [{ address: REESE }], cc: [{ address: 'amanda@bedrocktx.com' }, { address: AMANDA }] } } }), cc: '', ownMailbox: REESE });
  assert.deepStrictEqual(alias.cc, [AMANDA]);
  const own = SR.replyAllRecipients({ inbound: inbound({ mailbox: AMANDA, extracted: { recipients: { to: [{ address: 'amanda@bedrocktx.com' }], cc: [] } } }), cc: [], ownMailbox: AMANDA });
  assert.deepStrictEqual(own.cc, [], 'Amanda\'s alias never lands in her own Cc');
  const ext = SR.replyAllRecipients({ inbound: inbound({ extracted: { recipients: { to: [{ address: REESE }], cc: [{ address: AMANDA }, { address: 'closer@exampletitle.test' }] } } }), ownMailbox: REESE });
  assert.deepStrictEqual([ext.replyAll, ext.external], [false, ['closer@exampletitle.test']]);
});

check('the held draft keeps Amanda on Cc (the queue no longer drops her for another teammate)', async () => {
  const w = world();
  const h = await RB.holdIfBacklog(w.db, w.tables.email_messages[0], { body: 'Hi Sam,\n\nThe resale certificate is filed.', persona: 'reese', cc: [] }, {});
  assert.strictEqual(w.tables.outbound_email_drafts.find((d) => d.id === h.draft_queue_id).cc, AMANDA);
});

check('release: with the stored cc null, the original Cc reaches the gate and the real internal gate replies to all (Amanda copied)', async () => {
  const w = world();
  const h = await RB.holdIfBacklog(w.db, w.tables.email_messages[0], { body: 'Hi Sam,\n\nThe resale certificate is on file with the closing.', persona: 'reese', cc: [] }, {});
  const d = w.tables.outbound_email_drafts.find((x) => x.id === h.draft_queue_id);
  d.cc = null;   // as on the production draft
  const sha = RB.bodySha(d.body_text);
  w.tables.audit_events.push({ id: 'rv', entity_type: 'outbound_email_drafts', entity_id: d.id, action: 'backlog_reply.reviewed', actor_persona: 'reese', new_value: { body_sha256: sha }, created_at: today });
  w.tables.audit_events.push({ id: 'vf', entity_type: 'outbound_email_drafts', entity_id: d.id, action: 'backlog_reply.verified', actor_persona: 'amanda', new_value: { body_sha256: sha, reese_review_audit_id: 'rv' }, created_at: today });
  const IR = require('../lib/amanda/internal_replies');
  const calls = [];
  const gateDeps = { dryRun: true, graphSend: { AMANDA_MAILBOX: AMANDA, personaMailbox: () => REESE }, aiMailboxes: new Set(), route: { kind: 'internal' }, thread: { current: { quoted: [] }, messages: [] },
    sendCheck: async () => ({ ok: true, needs_reply: true, supported: true, no_commitments: true, courteous: true, responsive: true, focused: true, issues: [] }), heldReplies: { recordHeld: async () => ({}) } };
  const r = await RB.releaseBacklogReply(w.db, { draftId: d.id, deps: { internalReplies: { handleInternal: async (a) => { calls.push(a); const g = await IR.handleInternal({ ...a, deps: { ...a.deps, ...gateDeps } }); calls.push(g); return { action: 'sent' }; } } } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(calls[0].draft.cc, [AMANDA]);
  assert.strictEqual(calls[1].action, 'would_send', JSON.stringify(calls[1]));
  assert.deepStrictEqual([calls[1].reply_all, calls[1].cc], [true, [AMANDA]], 'the gate reply-alls: Graph createReplyAll carries the original Cc');
});

// ---- 4. the bad held draft on the next pass ---------------------------------------------------------------------
async function withBadDraft(w) {
  await HR.recordHeld(w.db, { email: w.tables.email_messages[0], persona: 'reese', kind: 'backlog', reasons: ['received before connect'] });
  const h = await RB.holdIfBacklog(w.db, w.tables.email_messages[0], { body: BAD, persona: 'reese', cc: [] }, {});
  const review = w.tables.objectives.find((o) => String(o.subject_key).startsWith('held_reply:reese:'));
  review.subject_refs = { ...review.subject_refs, backlog_run: { id: 'old-run', status: 'done', draft_queue_id: h.draft_queue_id, rule: RB.NEEDS_REPLY_RULE, decision: 'outstanding' } };
  return { draftId: h.draft_queue_id, review };
}
const needsOutstanding = { threadFacts: async () => ({ messages: [] }), classify: () => ({ decision: 'outstanding', reason: 'the ask is open', corrections: [] }) };

check('the next pass picks the old held draft up once, Reese\'s review rejects it (recorded as hers) and the redraft supersedes the SAME draft', async () => {
  const w = world();
  const { draftId } = await withBadDraft(w);
  assert.ok((await RB.backlogCandidates(w.db)).some((c) => c.email_id === M), 'a draft made before the grounding rule is reviewed again');
  // Reese's own review tool refuses it, recorded under her identity.
  const rv = await RB.recordReeseReview(w.db, { draftId, circumstances: 'Checked the thread and the records for this closing today.', authority: 'internal correspondence within my role' });
  assert.strictEqual(rv.error, 'draft_contradicts_records');
  const rej = w.tables.audit_events.filter((a) => a.action === 'backlog_reply.review_rejected');
  assert.strictEqual(rej.length, 1); assert.deepStrictEqual([rej[0].actor_persona, rej[0].actor_user_id || null], ['reese', null]);
  // The run: the engine drafts badly again; the deterministic check rejects it and the facts redraft it.
  let engine = 0;
  const deps = { needsReply: needsOutstanding, selfReview: false, followThrough: false,
    inboxAnswer: { senderPrincipal: async () => ({ principal: { kind: 'staff' } }), answerInbound: async () => { engine++; return { body: BAD, evidence: '', cc: [], work_records: {} }; } } };
  const r = await RB.workBacklogItem(w.db, { emailId: M, requester: null, deps });
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(engine, 1);
  assert.strictEqual(r.grounding.redrafted, true);
  assert.strictEqual(w.tables.outbound_email_drafts.length, 1, 'one draft per message');
  const d = w.tables.outbound_email_drafts[0];
  assert.strictEqual(d.id, draftId);
  assert.ok(/\$450\.00 dues and \$450\.00 working capital/.test(d.body_text) && /resale certificate and closing packet/.test(d.body_text) && !/deed|already on file/.test(d.body_text), d.body_text);
  assert.deepStrictEqual(SR.bodyIssues(d.body_text), []);
  assert.strictEqual(d.cc, AMANDA);
  assert.ok(w.tables.audit_events.some((a) => a.action === 'backlog_reply.superseded' && a.entity_id === draftId && a.actor_persona === 'reese'));
  assert.ok(w.tables.audit_events.filter((a) => a.action === 'backlog_reply.review_rejected').length >= 1);
  // Now her review passes the redrafted text, and Amanda's verification finds every completion in the records.
  const ok = await RB.recordReeseReview(w.db, { draftId, circumstances: 'Checked the thread and the records for this closing today.', authority: 'internal correspondence within my role' });
  assert.ok(ok.ok, JSON.stringify(ok));
  const v = await RB.amandaVerify(w.db, { draftId });
  assert.ok(v.ok, JSON.stringify(v));
  // Picked up once: the run stamped the current grounding rule.
  assert.ok(!(await RB.backlogCandidates(w.db)).some((c) => c.email_id === M));
});

// ---- 5. resume safety ------------------------------------------------------------------------------------------
check('a run killed after drafting resumes from its held draft: no second draft, no second engine run, no second Kat item', async () => {
  const w = world();
  await HR.recordHeld(w.db, { email: w.tables.email_messages[0], persona: 'reese', kind: 'backlog', reasons: ['received before connect'] });
  const f = await CR.closingFacts(w.db, { propertyId: P, communityId: C, messageIds: [M] });
  const good = CR.renderReply(f, { firstName: 'Sam' });
  const h = await RB.holdIfBacklog(w.db, w.tables.email_messages[0], { body: good, persona: 'reese', cc: [] }, {});
  // Killed: the run never finished (still "running", started 40 minutes ago).
  const review = w.tables.objectives.find((o) => String(o.subject_key).startsWith('held_reply:reese:'));
  review.subject_refs = { ...review.subject_refs, backlog_run: { id: 'killed-run', status: 'running', started_at: new Date(Date.now() - 40 * 60000).toISOString() } };
  assert.ok((await RB.backlogCandidates(w.db)).some((c) => c.email_id === M), 'the cut-off run is picked up');
  let engine = 0; let follow = 0; let reviewed = 0;
  const deps = { needsReply: needsOutstanding, closingFollowThrough: async () => { follow++; return { done: [] }; }, selfReview: async () => { reviewed++; return { ok: true, reviewed: true }; },
    inboxAnswer: { senderPrincipal: async () => ({ principal: { kind: 'staff' } }), answerInbound: async () => { engine++; return { body: 'x', cc: [] }; } } };
  const katBefore = w.tables.objectives.filter((o) => String(o.subject_key).startsWith('reese_accounting:')).length;
  const r = await RB.workBacklogItem(w.db, { emailId: M, requester: null, deps });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual([r.path, r.draft_queue_id, engine, follow, reviewed], ['resumed', h.draft_queue_id, 0, 1, 1]);
  assert.strictEqual(w.tables.outbound_email_drafts.length, 1);
  assert.strictEqual(w.tables.outbound_email_drafts[0].body_text, good, 'the draft is reused unchanged');
  assert.strictEqual(w.tables.objectives.filter((o) => String(o.subject_key).startsWith('reese_accounting:')).length, katBefore);
  assert.strictEqual(review.subject_refs.backlog_run.status, 'done');
  // Run again: still one draft, nothing re-run.
  await RB.workBacklogItem(w.db, { emailId: M, requester: null, deps });
  assert.deepStrictEqual([w.tables.outbound_email_drafts.length, engine], [1, 0]);
});

// ---- g3 (12/3, the 8022 draft kept under g2) ---------------------------------------------------------------
check('g3: a packet split written as "covers Dues - Seller ($450, buyer\'s share $225) and Working Capital ($450, ...)" is read', () => {
  const notes = "Check 100001 for $900 covers HOA Dues - Seller ($450, buyer's share $225) and HOA Working Capital ($450, buyer's share $0). Check 100002 for $350 is the HOA Transfer Fee paid to the management company.";
  assert.deepStrictEqual(CR.splitFrom(notes, 90000), [{ label: 'dues', amount_cents: 45000 }, { label: 'working capital', amount_cents: 45000 }]);
  assert.strictEqual(CR.splitFrom('Check #100001 for $900.00', 90000), null);
});
check('g4: the packet notes give the split when the check memo is empty; a question Reese asked Kat is NOT a hand-off: "with Kat" needs her accounting item', async () => {
  const notes = { ...packetNotes, checks: packetNotes.checks.map((c) => ({ ...c, memo: c.classification === 'BEDROCK_FEE' ? c.memo : null })), notes: "Check 100001 for $900 covers HOA Dues - Seller ($450, buyer's share $225) and HOA Working Capital ($450, buyer's share $0). Check 100002 for $350 is the HOA Transfer Fee." };
  const ASK = '00000000-0000-4000-8000-0000000000fa';
  const w = world({ objectives: [{ id: ASK, subject_key: 'question:kat:portfolio:abc', status: 'open', owner_persona: 'kat', subject_refs: { kind: 'question', asked_by: 'reese', source_message_id: M } }] });
  w.tables.library_documents[0].extraction_notes = JSON.stringify(notes);
  w.tables.homeowner_check_receipts[0].memo = null;
  const f0 = await CR.closingFacts(w.db, { propertyId: P, communityId: C, messageIds: [M] });
  assert.deepStrictEqual([f0.checks[0].split.map((x) => `${x.label} ${x.amount_cents}`), f0.checks[0].split_source, f0.checks[0].kat_item_id], [['dues 45000', 'working capital 45000'], 'closing packet', null]);
  const r0 = CR.renderReply(f0, { firstName: 'Sam' });
  assert.ok(/is prepared in Check Receipts, not yet recorded/.test(r0), r0);
  const claimed = r0.replace('is prepared in Check Receipts, not yet recorded', 'is prepared and with Kat to record');
  assert.ok(CR.draftIssues(claimed, f0, { staff: true }).some((i) => /^unsupported: .*#100001 is with Kat/.test(i)), JSON.stringify(CR.draftIssues(claimed, f0, { staff: true })));
  // Reese's accounting hand-off (request_kat_accounting) naming the receipt: now the check is with Kat.
  const KAT = '00000000-0000-4000-8000-0000000000fb';
  w.tables.objectives.push({ id: KAT, subject_key: `reese_accounting:${P}:abc`, status: 'open', owner_persona: 'kat', subject_refs: { receipt_ids: [w.tables.homeowner_check_receipts[0].id] } });
  const f = await CR.closingFacts(w.db, { propertyId: P, communityId: C, messageIds: [M] });
  assert.strictEqual(f.checks[0].kat_item_id, KAT);
  const r = CR.renderReply(f, { firstName: 'Sam' });
  assert.ok(/\$900\.00 check \(#100001, \$450\.00 dues and \$450\.00 working capital\) is prepared and with Kat/.test(r), r);
  assert.ok(/\$350\.00 check \(#100002\) is Bedrock's transfer fee, handled through Bedrock's own receipts/.test(r), r);
  assert.deepStrictEqual(CR.draftIssues(r, f, { staff: true }), []);
});
check('g3: records that cannot be read never pass a draft (fail closed); the rule is g4 so g3 drafts are checked again', async () => {
  const w = world();
  const broken = { ...CR, closingFacts: async () => { throw new Error('documents: column x does not exist'); } };
  const chk = await RB.checkAgainstRecords(w.db, w.tables.email_messages[0], 'Hi Sam,\n\nThe deed is already on file.', { deps: { closingReply: broken } });
  assert.ok(chk.issues.some((i) => /^records_unreadable/.test(i)), JSON.stringify(chk.issues));
  assert.strictEqual(RB.DRAFT_RULE, 'g4');
  const ok = await RB.checkAgainstRecords(w.db, w.tables.email_messages[0], "Hi Sam,\n\nThis deed and closing packet are already filed on the lot. The $350 check is Bedrock's fee, so I am preparing it in Check Receipts.", {});
  assert.ok(ok.facts && ok.issues.some((i) => /names a deed/.test(i)), JSON.stringify(ok.issues));
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();

// ============================================================================
// tests/test_acc_one_workflow.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// An approved application is ONE workflow: the decision, the formal letter, the
// homeowner fee and the email, which is a reply to the homeowner's latest message.
//   * the shared reply capability (lib/email/reply over the teammate receipt engine):
//     one send per key, files fail closed, transport guards before /send, the
//     correspondence recorded against its entity;
//   * the fee: one per APPLICATION (split improvements, re-reviews and revised
//     decisions never add a second), a dry run before anything is sent, and a
//     failure that is recorded on the case and opens an Amanda exception;
//   * Bedrock's ACC billing counts an application once;
//   * Annie resumes her own recorded decision whose email never went out, only
//     while it is still the decision in effect.
// Offline: fake database and mailbox. Synthetic data only.
// Run: node tests/test_acc_one_workflow.js
// ============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const fs = require('fs');
const path = require('path');
const { createAutoReply } = require('../lib/amanda/auto_reply');
const R = require('../lib/email/reply');
const F = require('../lib/acc/fee');
const A = require('../lib/acc/annie_issue');
const DA = require('../lib/acc/decision_authority');

let failures = 0;
const check = (name, cond, detail) => { if (cond) console.log(`  \x1b[32m✓\x1b[0m ${name}`); else { failures++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? '\n      ' + detail : ''}`); } };
const quiet = { log() {}, warn() {}, error() {} };

// ---- in-memory database (PostgREST-shaped), with the receipt engine's unique claim ----
function fakeDb(seed = {}) {
  const T = { outbound_email_drafts: [], email_messages: [], cron_runs: [], journal_entries: [], ar_charges: [], communities: [], work_items: [], work_item_events: [], acc_decisions: [], ...seed };
  let seq = 0;
  function from(t) {
    const f = []; let mode = 'select'; let payload = null; let single = false; let maybe = false; let head = false; let lim = null;
    const q = {
      select(_c, o) { if (o && o.head) head = true; return q; },
      eq(c, v) { f.push((r) => r[c] === v); return q; }, neq(c, v) { f.push((r) => r[c] !== v); return q; }, in(c, v) { f.push((r) => v.includes(r[c])); return q; },
      is(c, v) { f.push((r) => (v === null ? r[c] == null : r[c] === v)); return q; },
      lt(c, v) { f.push((r) => r[c] != null && String(r[c]) < String(v)); return q; }, gte(c, v) { f.push((r) => r[c] != null && String(r[c]) >= String(v)); return q; },
      or(expr) { const m = String(expr).match(/^id\.eq\.([^,]+),intake_source_ref\.like\.split:([^:]+):%$/); if (m) f.push((r) => r.id === m[1] || String(r.intake_source_ref || '').startsWith(`split:${m[2]}:`)); return q; },
      limit(n) { lim = n; return q; }, order() { return q; },
      insert(p) { mode = 'insert'; payload = p; return q; }, update(p) { mode = 'update'; payload = p; return q; }, upsert(p) { mode = 'insert'; payload = p; return q; },
      single() { single = true; return q; }, maybeSingle() { maybe = true; return q; },
      then(res, rej) { return Promise.resolve(exec()).then(res, rej); },
    };
    function exec() {
      const rows = T[t] || (T[t] = []);
      if (mode === 'insert') {
        const row = { id: `row-${++seq}`, created_at: new Date().toISOString(), ...JSON.parse(JSON.stringify(payload)) };
        if (t === 'outbound_email_drafts' && rows.some((r) => r.draft_kind === row.draft_kind && r.source_email_ref === row.source_email_ref)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        rows.push(row); return { data: single ? { ...row } : [{ ...row }], error: null };
      }
      let out = rows.filter((r) => f.every((p) => p(r)));
      if (mode === 'update') { for (const r of out) Object.assign(r, JSON.parse(JSON.stringify(payload))); return { data: out.map((r) => ({ ...r })), error: null }; }
      if (head) return { count: out.length, error: null };
      if (lim != null) out = out.slice(0, lim);
      if (single) return out.length === 1 ? { data: { ...out[0] }, error: null } : { data: null, error: { message: 'not single' } };
      if (maybe) return { data: out[0] ? { ...out[0] } : null, error: null };
      return { data: out.map((r) => ({ ...r })), error: null };
    }
    return q;
  }
  return { from, T };
}

// ---- fake teammate mailbox ----
const IMID = '<homeowner-reply@example.com>';
function mailbox({ dropAttachment = false } = {}) {
  const M = { msgs: {}, n: 0, sends: 0, created: 0 };
  return {
    M,
    async messageMeta() { return null; },
    async findByInternetMessageId(mbx, imid) { return imid === IMID ? 'src-1' : null; },
    async createReply(mbx, src, key) { if (src !== 'src-1') return null; M.created++; const id = `d-${++M.n}`; M.msgs[id] = { id, isDraft: true, parentFolderId: 'DRAFTS', body: '<div>quoted</div>', marker: key, attachments: [] }; return { id, conversationId: 'conv-1' }; },
    async getMessage(mbx, id) { const m = M.msgs[id]; return m ? { ...m } : null; },
    async setMarker(mbx, id, key) { M.msgs[id].marker = key; },
    async findOwnedDrafts(mbx, key) { return Object.values(M.msgs).filter((m) => m.isDraft && m.marker === key).map((m) => ({ id: m.id, createdDateTime: new Date().toISOString() })); },
    async findConversationDrafts() { return []; },
    async patchBody(mbx, id, html) { M.msgs[id].body = html; },
    async listAttachments(mbx, id) { return M.msgs[id].attachments.map((a) => ({ name: a.name })); },
    async addAttachment(mbx, id, a) { if (dropAttachment && /\.pdf$/.test(a.name)) return; M.msgs[id].attachments.push({ name: a.name }); },
    async send(mbx, id) { M.sends++; Object.assign(M.msgs[id], { isDraft: false, parentFolderId: 'SENT', internetMessageId: `<sent-${id}@bedrocktx.com>`, sentDateTime: new Date().toISOString() }); return { status: 202 }; },
    async sentItemsId() { return 'SENT'; },
  };
}
const ANNIE = 'annie@bedrocktx.com';
function engine(db, graph, { guards } = {}) {
  return createAutoReply({ supabase: db, graph, mailbox: ANNIE, persona: 'annie', senderName: 'Annie Reeves', log: quiet, setTimeout: () => {},
    buildEmail: (t) => ({ html: `<p>${t}</p>`, attachments: [{ name: 'headshot.png' }] }), loadFile: async () => Buffer.from('%PDF-1.4 letter'),
    sendGuards: guards || (async () => {}) });
}
const inbound = { id: 'in-1', internet_message_id: IMID, conversation_id: 'conv-1', sender_email: 'pat@example.com', sender_name: 'Pat', subject: 'Re: Example HOA architectural request' };
const letter = [{ name: 'EXA-ARC-2026-0001.pdf', storage_path: 'acc_decisions/c1/letter.pdf' }];
const related = { type: 'acc_decision', id: 'c1', authority: 'acc_decision_authority' };

(async () => {
  console.log('\nThe shared reply: in thread, once, files fail closed, guarded, recorded');
  {
    // The same inbound reached two mailboxes; neither copy was resolved to a property at ingest.
    const db = fakeDb({ email_messages: [
      { id: 'in-0', mailbox: 'info@bedrocktx.com', internet_message_id: IMID, direction: 'inbound', community_id: 'comm-1', conversation_id: 'conv-info', extracted: {} },
      { id: 'in-1', mailbox: ANNIE, internet_message_id: IMID, direction: 'inbound', community_id: 'comm-1', conversation_id: 'conv-annie', extracted: {} }] });
    const g = mailbox(); const e = engine(db, g);
    const r1 = await R.reply({ persona: 'annie', inbound, body: 'Thank you for getting back to me.', key: 'acc_decision:c1', attachments: letter, related: { ...related, property_id: 'prop-1', contact_id: 'contact-1' }, engine: e });
    check('a native reply in the original thread was created and sent', g.M.created === 1 && g.M.sends === 1 && R.sent(r1), JSON.stringify(r1));
    check('the sent message id is returned before Sent Items verification (for the finalization record)', /^<sent-d-1@/.test(r1.internet_message_id || ''), JSON.stringify(r1));
    const draft = Object.values(g.M.msgs)[0];
    check('the formal letter and the signature are on the reply', draft.attachments.some((a) => a.name === 'EXA-ARC-2026-0001.pdf') && draft.attachments.some((a) => a.name === 'headshot.png'));
    const r2 = await R.reply({ persona: 'annie', inbound, body: 'Thank you for getting back to me.', key: 'acc_decision:c1', attachments: letter, related, engine: e });
    check('the same key never sends twice (retry / second caller)', g.M.sends === 1 && r2.existing === true && R.sent(r2), JSON.stringify(r2));
    const rcpt = db.T.outbound_email_drafts[0];
    check('the receipt names its entity and files', rcpt.related_type === 'acc_decision' && rcpt.related_id === 'c1' && rcpt.attachments[0].storage_path === 'acc_decisions/c1/letter.pdf' && rcpt.policy.direct === true);
    await e.verify(await (async () => (await db.from('outbound_email_drafts').select('*').eq('id', rcpt.id).single()).data)());
    const out = db.T.email_messages.find((m) => m.direction === 'outbound');
    check('verified in Sent Items and recorded on the homeowner record (property, contact, case, in-reply-to)', out && out.resolved_property_id === 'prop-1' && out.resolved_contact_id === 'contact-1' && out.extracted.related.id === 'c1' && out.extracted.in_reply_to === IMID && db.T.outbound_email_drafts[0].status === 'sent', JSON.stringify(out));
    check("the record carries the conversation of the teammate's own mailbox copy", out && out.conversation_id === 'conv-annie', out && out.conversation_id);
  }
  {
    const db = fakeDb(); const g = mailbox({ dropAttachment: true }); const e = engine(db, g);
    const r = await R.reply({ persona: 'annie', inbound, body: 'Approved.', key: 'acc_decision:c2', attachments: letter, related: { ...related, id: 'c2' }, engine: e });
    check('a reply that cannot carry the letter is NOT sent (fail closed)', g.M.sends === 0 && !R.sent(r), JSON.stringify(r));
  }
  {
    const db = fakeDb(); const g = mailbox();
    const e = engine(db, g, { guards: async () => { throw Object.assign(new Error('acc_decision_not_authorized'), { temporary: false }); } });
    const r = await R.reply({ persona: 'annie', inbound, body: 'Approved.', key: 'acc_decision:c3', attachments: letter, related: { ...related, id: 'c3' }, engine: e });
    check('the ACC decision-authority guard runs before /send: refused means not sent', g.M.sends === 0 && !R.sent(r) && db.T.outbound_email_drafts[0].status === 'failed', JSON.stringify(r));
  }
  {
    const db = fakeDb(); const g = mailbox(); const e = engine(db, g);
    let threw = false; try { await R.reply({ persona: 'annie', inbound, body: 'x', key: null, engine: e }); } catch (_) { threw = true; }
    check('a reply needs its idempotency key', threw && g.M.sends === 0);
  }

  console.log('\nThe fee: one per application, checked before sending, never silent');
  check('application key: a case is its own application', F.applicationKey({ id: 'c1', intake_source_ref: 'email:abc' }) === 'c1');
  const parent = '11111111-2222-3333-4444-555555555555';
  check('application key: improvements split from one application share it', F.applicationKey({ id: 'k1', intake_source_ref: `split:${parent}:1` }) === parent && F.applicationKey({ id: 'k2', intake_source_ref: `split:${parent}:2` }) === parent);
  const dec = { id: 'c1', community_id: 'comm-1', community_name: 'Example HOA', reference_number: 'EXA-ARC-2026-0001', homeowner_address: '100 Example Ct' };
  const policyDb = (extra = {}) => fakeDb({ communities: [{ id: 'comm-1', acc_fee_payer: 'homeowner', acc_fee_cents: 1500 }], ...extra });
  const resolveProperty = async () => ({ id: 'prop-1' });
  {
    const db = policyDb(); const calls = [];
    const createCharge = async (o) => { calls.push(o); return o.dry_run ? { dry_run: true, ok: true } : { charge: { id: 'txn-1' }, journal_entry: { id: 'je-1' } }; };
    const dry = await F.chargeFee(db, dec, { decisionType: 'approved_with_conditions', dryRun: true, createCharge, resolveProperty });
    check('dry run proves the posting (rolled back) and posts nothing', dry.would_post === true && calls.length === 1 && calls[0].dry_run === true);
    const real = await F.chargeFee(db, dec, { decisionType: 'approved_with_conditions', createCharge, resolveProperty });
    check('posted once, keyed to the application, under the association policy amount', real.posted && calls[1].source_reference === 'c1' && calls[1].source_module === 'acc_decision' && calls[1].amount_cents === 1500 && calls[1].charge_type_code === 'acc_fee');
    db.T.journal_entries.push({ id: 'je-1', community_id: 'comm-1', source_module: 'acc_decision', source_reference: 'c1', status: 'posted' });
    const again = await F.chargeFee(db, dec, { decisionType: 'approved', createCharge, resolveProperty });
    check('a revised decision / re-review on the same application adds no second fee', again.already_charged === true && calls.length === 2);
    const child = await F.chargeFee(policyDb({ journal_entries: [{ id: 'je-9', community_id: 'comm-1', source_module: 'acc_decision', source_reference: parent, status: 'posted' }] }),
      { ...dec, id: 'k2', intake_source_ref: `split:${parent}:2` }, { decisionType: 'approved', createCharge, resolveProperty });
    check('a second improvement of the same application adds no second fee', child.already_charged === true && calls.length === 2);
    const other = await F.chargeFee(policyDb(), { ...dec, id: 'c9' }, { decisionType: 'approved', createCharge, resolveProperty });
    check('a new application is charged', other.posted === true && calls.length === 3 && calls[2].source_reference === 'c9');
  }
  {
    const db = policyDb({ work_items: [{ id: 'wi-1', source_ref: 'acc:c1' }] }); const opened = [];
    const createCharge = async () => { throw new Error('new row for relation "journal_entries" violates check constraint "journal_entries_source_module_check"'); };
    const dry = await F.chargeFee(db, dec, { dryRun: true, createCharge, resolveProperty, openException: async (x) => { opened.push(x); return { obj: { id: 'o' } }; } });
    check('a dry run that the engine refuses stops the send (and is not itself an exception)', dry.attempted && !dry.would_post && /source_module_check/.test(dry.error) && opened.length === 0);
    const real = await F.chargeFee(db, dec, { createCharge, resolveProperty, openException: async (x) => { opened.push(x); return { obj: { id: 'o' } }; } });
    check('a real failure is never silent: recorded on the case and an Amanda exception opened', real.posted === false && db.T.work_item_events.some((e) => e.event === 'updated' && e.detail.kind === 'fee_not_posted') && opened.length === 1 && opened[0].subjectKey === 'acc_fee:c1');
  }
  {
    const none = await F.chargeFee(fakeDb({ communities: [{ id: 'comm-1', acc_fee_payer: 'community', acc_fee_cents: 1500 }] }), dec, { createCharge: async () => { throw new Error('should not post'); }, resolveProperty });
    check('an association that does not bill the homeowner: no fee', none.attempted === false);
  }

  console.log("\nBedrock's ACC billing counts an application once");
  {
    const rows = [
      { id: 'k1', intake_source_ref: `split:${parent}:1`, decided_at: '2026-11-10T00:00:00Z' },
      { id: 'k2', intake_source_ref: `split:${parent}:2`, decided_at: '2026-11-12T00:00:00Z' },
      { id: 'c5', intake_source_ref: 'email:x', decided_at: '2026-11-15T00:00:00Z' },
    ];
    const once = await F.billableOncePerApplication(fakeDb(), rows, '2026-11-01T00:00:00Z');
    check('two improvements of one application + one other application = 2', once.length === 2 && once.some((r) => r.id === 'k1') && once.some((r) => r.id === 'c5'));
    const later = await F.billableOncePerApplication(fakeDb({ acc_decisions: [{ id: 'k1', intake_source_ref: `split:${parent}:1`, status: 'decided', decided_at: '2026-10-20T00:00:00Z' }] }),
      [{ id: 'k2', intake_source_ref: `split:${parent}:2`, decided_at: '2026-11-12T00:00:00Z' }], '2026-11-01T00:00:00Z');
    check('an application already billed in an earlier month is not billed again', later.length === 0);
    const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'billing.js'), 'utf8');
    check('every ACC billing count goes through it (3 places)', (src.match(/billableOncePerApplication/g) || []).length === 3);
  }

  console.log('\nAnnie resumes her own interrupted decision, only while it is still in effect');
  const reviewAt = '2026-11-29T19:50:34.743+00:00';
  const row = { id: 'c1', status: 'pending_review', current_review_at: reviewAt, current_ai_recommendation: 'approved_with_conditions', decided_at: null, finalization_id: null,
    decision_record: { decided_by: 'annie', review_at: reviewAt, outcome: 'approved_with_conditions' } };
  const ok = { record_valid: true, escalated: false };
  check('her own record, same review, same outcome, never sent: resumable', A.annieResumable(row, ok) === true);
  check("a person's recorded decision: a person issues it", A.annieResumable({ ...row, decision_record: { ...row.decision_record, decided_by: 'ed' } }, ok) === false);
  check('superseded by a newer review: not resumed', A.annieResumable({ ...row, current_review_at: '2026-11-30T10:00:00Z' }, ok) === false);
  check('the review in effect now recommends something else: not resumed', A.annieResumable({ ...row, current_ai_recommendation: 'request_more_info' }, ok) === false);
  check('already decided / finalized: not resumed', A.annieResumable({ ...row, decided_at: '2026-11-29T20:00:00Z' }, ok) === false && A.annieResumable({ ...row, finalization_id: 'f1' }, ok) === false);
  check('in finalizing (a send may be under way): not resumed', A.annieResumable({ ...row, status: 'finalizing' }, ok) === false);
  check('escalated to Ed or a committee: not resumed', A.annieResumable(row, { record_valid: true, escalated: true }) === false);
  check('uses the shared review clock', typeof DA.reviewAt === 'function' && DA.reviewAt(row) === reviewAt);

  console.log('\nThe ACC send path uses them');
  const sv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  check('finalize replies in thread through lib/email/reply with the letter attached', /require\('\.\/lib\/email\/reply'\)\.replyTarget/.test(sv) && /R\.reply\(\{ persona: 'annie'/.test(sv) && /storage_path: letterStoragePath/.test(sv));
  check('the fee is dry-run before the decision is recorded, then posted once', sv.indexOf("dryRun: true });") > 0 && sv.indexOf("dryRun: true });") < sv.indexOf('// DECISION AUTHORITY (Ed 2026-10-20, lib/acc/decision_authority). An') && /lib\/acc\/fee'\)\.chargeFee\(supabase, dec, \{ decisionType, actorId: actor\?\.id \|\| null \}\)/.test(sv));
  check('the ACC reply endpoint answers in thread', /acc_reply:\$\{d\.id\}/.test(sv));
  const fin = fs.readFileSync(path.join(__dirname, '..', 'lib', 'acc', 'finalize.js'), 'utf8');
  check('the finalization record carries the sent message and the message it answers', /message_id: email\.message_id/.test(fin) && /in_reply_to: email\.in_reply_to/.test(fin));
  const mig = fs.readFileSync(path.join(__dirname, '..', 'migrations', '613_acc_fee_source_module.sql'), 'utf8');
  check("migration 613 allows the fee's source module, keeping every existing value", /'acc_decision'/.test(mig) && /pg_get_constraintdef/.test(mig));

  console.log(failures ? `\n${failures} FAILED\n` : '\nall passed\n');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

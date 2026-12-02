// tests/test_teammate_mailbox_ownership.js  (Ed 2026-12-02)
// Every active teammate's mailbox is connected; the To-addressee owns a message whichever mailbox sees it first; a copied
// teammate (Amanda included) never answers work addressed to another teammate, at most a tracking item owned by the
// To-teammate; mail that arrived before a mailbox was connected is backlog for review, never auto-answered.
// Synthetic data only. Offline.
const assert = require('assert');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test';
const fs = require('fs'); const path = require('path');
const gs = require('../lib/email/graph_send');
const GP = require('../lib/email/graph_push');
const GI = require('../lib/email/graph_ingest');
const IR = require('../lib/amanda/internal_replies');
const HR = require('../lib/team/held_replies');
const Cap = require('../lib/team/capabilities');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);
const REESE = gs.REESE_MAILBOX; const AMANDA = gs.AMANDA_MAILBOX;
const rec = (to, cc = []) => ({ to: to.map((address) => ({ address, name: null })), cc: cc.map((address) => ({ address, name: null })), bcc: [], complete: true });

check('connectivity: every active teammate mailbox is subscribed (Reese, Darby, Paige and the rest); Tessa stays owner-only', () => {
  const mine = GP.teammateMailboxes();
  for (const m of [REESE, gs.DARBY_MAILBOX, gs.PAIGE_MAILBOX, gs.KAT_MAILBOX, gs.ANNIE_MAILBOX, AMANDA]) assert.ok(mine.includes(String(m).toLowerCase()), m);
  assert.ok(!mine.includes(String(gs.TESSA_MAILBOX).toLowerCase()));
  const reg = GP.resolveRegistry('', gs, { includeDesks: true }).mailboxes.map((m) => m.toLowerCase());
  for (const m of [REESE, gs.DARBY_MAILBOX, gs.PAIGE_MAILBOX]) assert.ok(reg.includes(String(m).toLowerCase()), m);
  assert.strictEqual(gs.personaMailbox('darby'), gs.DARBY_MAILBOX); assert.strictEqual(gs.personaMailbox('reese'), REESE);
  assert.strictEqual(Cap.inboxPersona(REESE), 'reese'); assert.strictEqual(Cap.inboxPersona(gs.DARBY_MAILBOX), 'darby');
});

check('ownership: the connected teammate in To owns the message; the copied mailbox sees it is not the owner', () => {
  const r = rec([REESE], [AMANDA]);
  assert.deepStrictEqual(GI.ownerMailboxOf(r, AMANDA), { owner: REESE.toLowerCase(), thisInTo: false });
  assert.deepStrictEqual(GI.ownerMailboxOf(r, REESE), { owner: REESE.toLowerCase(), thisInTo: true });
  assert.deepStrictEqual(GI.ownerMailboxOf(rec(['amanda@bedrocktx.com'], [REESE]), REESE), { owner: AMANDA.toLowerCase(), thisInTo: false }, 'the alias counts as Amanda');
  assert.strictEqual(GI.ownerMailboxOf(rec(['martha@bedrocktx.com'], [AMANDA]), AMANDA), null, 'no teammate in To: the copied mailbox works it as before');
  assert.strictEqual(GI.ownerMailboxOf({ to: [{ address: AMANDA }] }, AMANDA).thisInTo, true);
});

check('ingest: dedupe and replace are per mailbox (a copy in another mailbox is never skipped or deleted); backlog and copied paths come first', () => {
  const s = src('lib/email/graph_ingest.js');
  assert.ok(!/delete\(\)\.eq\('internet_message_id', row\.internet_message_id\);/.test(s), 'no unscoped delete remains');
  assert.ok((s.match(/\.eq\('internet_message_id', row\.internet_message_id\)\.eq\('mailbox', row\.mailbox\)/g) || []).length >= 4);
  assert.ok(/\.eq\('mailbox', mailbox\)\.in\('internet_message_id', ids\)/.test(s));
  const iCred = s.indexOf('return recordCredentialWithheld(email, gm);');
  assert.ok(s.indexOf('return recordBacklog(email, gm);') > iCred && s.indexOf('return recordCcCopy(email, gm, own);') > iCred);
  assert.ok(s.indexOf('return recordCcCopy(email, gm, own);') < s.indexOf('classifyAndExtract(email)'), 'a copied message is never classified by the model or drafted');
  const p = src('lib/email/graph_push.js');
  assert.ok(/if \(m && m\.mailbox\) q = q\.eq\('mailbox', m\.mailbox\);/.test(p), 'push recovery counts only this mailbox\'s copy');
  assert.ok(/const backlogBefore = !stored \? new Date\(now\(\)\)\.toISOString\(\) : null;/.test(p) && /backlogBefore && !m\.owner \? \{ backlogBefore \}/.test(p), 'the first sync of a newly connected mailbox is backlog');
});

check('internal gate: a copied teammate never answers work addressed To another teammate; one tracking item owned by the To-teammate', async () => {
  const recorded = [];
  const inbound = { id: 'e1', mailbox: AMANDA, direction: 'inbound', classification: 'internal', sender_email: 'mbravo@bedrocktx.com', subject: '8022 Serene Meadow Ln', body_full: 'Please add this resale certificate and apply the checks.', recipients: [REESE], extracted: { recipients: rec([REESE], [AMANDA]) } };
  const db = { from: () => { const q = { select: () => q, eq: () => q, ilike: () => q, limit: () => q, single: async () => ({ data: { extracted: {} } }), update: () => q, then: (res) => Promise.resolve({ data: [{ email: 'mbravo@bedrocktx.com', role: 'staff', is_active: true }], error: null }).then(res) }; return q; } };
  const r = await IR.handleInternal({ supabase: db, inbound, draft: { body: 'Reese, please add the resale certificate ...', persona: 'amanda' }, deps: { aiMailboxes: new Set(), heldReplies: { recordHeld: async (_s, a) => { recorded.push(a); return {}; } }, sendCheck: async () => { throw new Error('must not reach the send check'); }, autoReply: { execute: async () => { throw new Error('must not send'); } } } });
  assert.strictEqual(r.action, 'no_reply_needed'); assert.ok(/addressed_to_reese/.test(r.reasons[0]));
  assert.strictEqual(recorded.length, 1); assert.strictEqual(recorded[0].persona, 'reese'); assert.strictEqual(recorded[0].kind, 'tracked');
  assert.strictEqual(String(recorded[0].email.mailbox).toLowerCase(), REESE.toLowerCase(), 'the item settles when Reese replies');
  assert.strictEqual(IR.addressedTeammate({ ...inbound, extracted: { recipients: rec([AMANDA, REESE]) } }, AMANDA), null, 'Amanda in To herself: normal path');
  assert.strictEqual(IR.addressedTeammate({ ...inbound, extracted: {} }, AMANDA), null, 'a legacy To-only row never decides it');
});

check('held items: backlog and tracked kinds carry the owner\'s follow-up and a due time', () => {
  const b = HR.followUpFor({ kind: 'backlog', persona: 'reese', now: new Date('2026-12-02T20:00:00Z') });
  assert.ok(/Reese reviews this message/.test(b.next) && /Nothing was sent automatically/.test(b.next)); assert.strictEqual(b.due.slice(0, 10), '2026-12-03');
  const t = HR.followUpFor({ kind: 'tracked', persona: 'reese', now: new Date('2026-12-02T20:00:00Z') });
  assert.ok(/Reese owns this message/.test(t.next) && /Amanda was copied and tracks it/.test(t.next));
  assert.ok(HR.KINDS.includes('backlog') && HR.KINDS.includes('tracked'));
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message.split('\n').join(' | ')}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${queue.length} passed`);
  process.exit(failed ? 1 : 0);
})();

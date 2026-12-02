#!/usr/bin/env node
// scripts/adopt_waiting_on_sender.js  (Ed 2026-11-28)
// Convert a work request that is BLOCKED on information from its own sender (opened before the
// waiting_on_sender state existed) into waiting_on_sender, WITHOUT re-sending the ask: the ask already
// went out in the thread, so asked_at is that send and the follow-up clock starts from it
// (lib/team/work_requests.adoptBlockedAsWaiting). Reports any reply from the requester that already
// arrived after the ask; with --resume (and not --dry-run) that reply is then processed through the
// shared engine exactly as a new reply would be (lib/team/inbox_answer.answerInbound, resume), and the
// result goes out only through the internal-send gate.
//
//   node --env-file=.env scripts/adopt_waiting_on_sender.js --objective <uuid> [--dry-run] [--resume]
// Default is --dry-run unless --apply is given.
const { createClient } = require('@supabase/supabase-js');

(async () => {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const id = get('--objective');
  const apply = args.includes('--apply') && !args.includes('--dry-run');
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) { console.error('usage: --objective <uuid> [--dry-run | --apply] [--resume]'); process.exit(2); }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const WR = require('../lib/team/work_requests');
  const r = await WR.adoptBlockedAsWaiting(supabase, id, { dryRun: !apply });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
  if (apply && args.includes('--resume') && (r.replies_after_ask || []).length) {
    const last = r.replies_after_ask[r.replies_after_ask.length - 1];
    const { data: m, error } = await supabase.from('email_messages').select('*').eq('id', last.id).maybeSingle();
    if (error || !m) { console.error('reply not found', error && error.message); process.exit(1); }
    const { data: o, error: oe } = await supabase.from('objectives').select('id, title, status, owner_persona, community_id, created_at, updated_at, last_activity_at, next_action_due, subject_refs').eq('id', id).maybeSingle();
    if (oe || !o) { console.error('objective not found', oe && oe.message); process.exit(1); }
    const IA = require('../lib/team/inbox_answer');
    const d = await IA.answerInbound({ supabase, persona: o.owner_persona, email: m, deps: { resume: o } });
    console.log(JSON.stringify({ resumed: true, hold: d && d.hold, review_hint: d && d.review_hint, body: d && d.body }, null, 2));
    if (d && d.draftable && !d.hold) {
      const draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: o.owner_persona, review_hint: d.review_hint || null, ...IA.draftFields(d) };
      const s = await require('../lib/amanda/internal_replies').handleInternal({ supabase, inbound: m, draft, deps: { initiatedBy: 'claude_code' } });   // provenance: run from a shell
      console.log(JSON.stringify({ gate: s.action, reasons: s.reasons }, null, 2));
    }
  }
})().catch((e) => { console.error('failed:', e.message); process.exit(1); });

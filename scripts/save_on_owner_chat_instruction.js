#!/usr/bin/env node
// ============================================================================
// scripts/save_on_owner_chat_instruction.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Saves work the owner told us, in his own words in his authenticated chat, to
// SAVE: drafts and owner-approved configuration only (lib/authorization/
// owner_chat_save.js lists them and the refusals). Publishing, activating,
// launching, money and approvals are refused: they stay the owner's own act.
//
//   node scripts/save_on_owner_chat_instruction.js \
//     --session <session-id> --message <uuid> --quote "<exact words>" \
//     --action <payment_terms_draft|payment_fee_schedule|stripe_connect_onboarding_start> --payload <json file> [--apply] [--server <base url>]
//
//   default   verify only: the owner line (owner_chat.verifyLine, 24-hour age rule,
//             not overridable here), the action and the payload; prints the evidence.
//   --apply   saves through the owner screen's own function and writes the audit
//             entry (actor "Claude Code, saving on Ed's verified chat instruction",
//             session, message uuid, line hash).
// Env: SUPABASE_URL / SUPABASE_KEY in the process environment.
// ============================================================================
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const OC = require('../lib/authorization/owner_chat');
const SAVE = require('../lib/authorization/owner_chat_save');
const { loadLines } = require('./record_owner_chat_authorization');

const MAX_AGE_HOURS = 24;   // the existing owner_chat age rule; never loosened here

function args(argv) {
  const out = {}; for (let i = 2; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) continue; const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; out[k] = v; }
  return out;
}
function findTranscript(sessionId) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  for (const d of fs.readdirSync(root)) { const f = path.join(root, d, `${sessionId}.jsonl`); if (fs.existsSync(f)) return f; }
  return null;
}

async function main() {
  const a = args(process.argv);
  for (const k of ['session', 'message', 'quote', 'action', 'payload']) if (!a[k] || a[k] === true) throw new Error(`--${k} is required`);
  const payload = JSON.parse(fs.readFileSync(String(a.payload), 'utf8'));
  const c = SAVE.checkAction(a.action, payload);
  if (!c.ok) { console.error(`REFUSED: ${c.error}`); process.exit(2); }
  const file = findTranscript(a.session);
  if (!file) throw new Error(`no transcript for session ${a.session}`);
  const { lines, found } = await loadLines(file, a.message, a.quote);
  if (!found) throw new Error('the message is not in the transcript');
  const v = OC.verifyLine(lines, { sessionId: a.session, messageUuid: a.message, quote: a.quote, scope: { items: c.refs }, maxAgeHours: MAX_AGE_HOURS });
  if (!v.ok) { console.error('REFUSED:\n- ' + v.problems.join('\n- ')); process.exit(2); }
  const ev = { ...v.evidence, action: a.action, kind: c.kind, recorded_by: SAVE.ACTOR, recorded_at: new Date().toISOString() };
  console.log(JSON.stringify({ verified: true, action: a.action, kind: c.kind, session_id: ev.session_id, message_uuid: ev.message_uuid,
    message_timestamp: ev.message_timestamp, line_sha256: ev.line_sha256, quote: ev.quote }, null, 2));
  if (!a.apply) { console.log('\nVerify only. Add --apply to save.'); return; }
  if (c.server) {
    // Runs on the server, where the Stripe key lives: one call per community.
    const base = String(a.server || process.env.APP_BASE_URL || 'https://my.bedrocktxai.com').replace(/\/+$/, '');
    const ids = payload.community_ids || [payload.community_id];
    const out = []; let failed = 0;
    for (const id of ids) {
      const r = await fetch(`${base}/api/payments/connect/onboard-owner-chat`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-trusted-ops': SAVE.opsKeyFor() },
        body: JSON.stringify({ community_id: id, evidence: ev }) });
      const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
      if (!r.ok || !j.ok) failed++;
      out.push({ community_id: id, http: r.status, ...j });
    }
    console.log(JSON.stringify(out, null, 2));
    if (failed) process.exit(1);
    return;
  }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const r = await SAVE.runSave(supabase, a.action, payload, ev);
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

#!/usr/bin/env node
// ============================================================================
// scripts/send_staged_internal_reply.js  (Ed 2026-11-28)
// ----------------------------------------------------------------------------
// A teammate's reply already STAGED in the Draft Queue for an internal message goes through the
// shared internal-send gate (lib/amanda/internal_replies adoptStagedDraft): sender, restricted-topic
// screen, send check; then it is sent in-thread as that teammate ONCE (the receipt claim is per inbound
// message) and the staged row is retired so nobody can send a second copy. --dry decides and sends nothing.
//
//   node scripts/send_staged_internal_reply.js <outbound_email_drafts id> --dry|--send
// ============================================================================
const { createClient } = require('@supabase/supabase-js');

(async () => {
  const [id, mode] = process.argv.slice(2);
  if (!id || !['--dry', '--send'].includes(mode)) { console.error('usage: send_staged_internal_reply.js <draft id> --dry|--send'); process.exit(2); }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const out = await require('../lib/amanda/internal_replies').adoptStagedDraft(supabase, id, { dryRun: mode === '--dry', deps: { initiatedBy: 'claude_code' } });   // a shell run is never an independent teammate send (Ed 2026-12-01 provenance)
  console.log(JSON.stringify(out, null, 2));
  process.exit(['sent', 'would_send'].includes(out.action) ? 0 : 1);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });

#!/usr/bin/env node
// ============================================================================
// scripts/adopt_work_request.js  (Ed 2026-11-28)
// ----------------------------------------------------------------------------
// Adopt work that was already prepared (before the work-request ledger existed) as a tracked request
// on its ORIGINAL email, linked to its records, so completion fires on the event (the authorization
// executing, the payment being recorded) and the teammate confirms in that thread exactly once.
// Nothing is posted or sent by this script; --dry writes nothing at all.
//
//   node scripts/adopt_work_request.js <inbound email id> <persona> --state awaiting_authorization
//        [--authorization <id>] [--receipts id,id] [--bills id,id] [--treatment "..."] [--summary "..."] [--objective <existing objective id>] --dry|--apply
// ============================================================================
const { createClient } = require('@supabase/supabase-js');

(async () => {
  const a = process.argv.slice(2);
  const flag = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  const [inbound, persona] = a;
  if (!inbound || !persona || (!a.includes('--dry') && !a.includes('--apply'))) { console.error('usage: adopt_work_request.js <inbound email id> <persona> [--state s] [--authorization id] [--receipts a,b] [--bills a,b] [--treatment t] [--summary s] --dry|--apply'); process.exit(2); }
  const list = (s) => (s ? String(s).split(',').map((x) => x.trim()).filter(Boolean) : undefined);
  const records = { authorization_id: flag('--authorization') || undefined, receipt_ids: list(flag('--receipts')), ap_invoice_ids: list(flag('--bills')) };
  for (const k of Object.keys(records)) if (records[k] === undefined) delete records[k];
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const out = await require('../lib/team/work_requests').adopt(supabase, { inboundMessageId: inbound, owner: persona, summary: flag('--summary') || null, records, state: flag('--state') || 'awaiting_authorization', treatment: flag('--treatment') || null, objectiveId: flag('--objective') || null, dryRun: a.includes('--dry') });
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });

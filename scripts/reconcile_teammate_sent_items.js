// Reconcile AI teammates' Sent Items against the send records of every production path (Ed 2026-12-01:
// "Sending from Amanda's mailbox does not establish that Amanda performed the work.").
// Read-only by default. --record-unknown appends ONE append-only note per message no production path recorded.
//   node scripts/reconcile_teammate_sent_items.js --since 2026-11-24 [--mailbox amandaalbright@bedrocktx.com] [--json out.json] [--record-unknown]
require('dotenv').config({ quiet: true });
const { createClient } = require('@supabase/supabase-js');
const SR = require('../lib/team/sent_items_reconcile');

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
(async () => {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const since = arg('--since') || new Date(Date.now() - 7 * 86400e3).toISOString();
  const boxes = arg('--mailbox') ? [arg('--mailbox').toLowerCase()] : SR.teammateMailboxes();
  const all = [];
  for (const mb of boxes) {
    try {
      const r = await SR.reconcile(supabase, mb, since);
      all.push(r);
      console.log(`${mb}: ${r.messages.length} sent; ${JSON.stringify(r.counts)}`);
      for (const m of r.messages) console.log(`  ${m.sentDateTime} | ${m.provenance} | ${m.basis} | ${String(m.subject).slice(0, 70)}`);
      if (process.argv.includes('--record-unknown')) console.log(`  notes appended: ${await SR.recordUnknown(supabase, r)}`);
    } catch (e) { console.log(`${mb}: ERROR ${e.message}`); }
  }
  if (arg('--json')) require('fs').writeFileSync(arg('--json'), JSON.stringify(all, null, 1));
})().catch((e) => { console.error(e.message); process.exit(1); });

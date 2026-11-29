#!/usr/bin/env node
// scripts/record_opening_item_link.js — record that ONE posted correcting book line closes ONE opening
// reconciling item of a bank account (bank_rec_opening_item_links, migration 606). The same checks as
// POST /api/bank-rec/accounts/:id/opening-item-links. Dry run by default: prints the row it would
// record (or why it is refused); --apply records it. Posts nothing to the GL.
//
//   node scripts/record_opening_item_link.js --bank-account <id> --line <journal_entry_line_id> \
//     --item 'opening:<check>:<amount>:<date>' --actor 'Kat Reed (AI accounting manager)' \
//     --reason '...' --evidence '...' [--investigation <id>] [--resolves <opening exception code>] [--apply]
require('dotenv').config();
const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
(async () => {
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const R = require('../lib/banking/rec_records');
  const args = { bank_account_id: arg('bank-account'), journal_entry_line_id: arg('line'), opening_item_key: arg('item'), actor_name: arg('actor'), reason: arg('reason'), evidence: arg('evidence'),
    investigation_id: arg('investigation'), resolves_opening_exception: arg('resolves') };
  if (!process.argv.includes('--apply')) {
    // dry run: the same validation, nothing written
    const dry = { ...supabase, from: (t) => (t === 'bank_rec_opening_item_links' ? { insert: (row) => ({ select: () => ({ single: async () => { console.log(JSON.stringify(row, null, 2)); return { data: { id: '(dry run)' }, error: null }; } }) }), select: (...a) => supabase.from(t).select(...a) } : supabase.from(t)) };
    const out = await R.recordOpeningItemLink(dry, args);
    console.log('DRY RUN (nothing recorded):', JSON.stringify(out)); return;
  }
  console.log(JSON.stringify(await R.recordOpeningItemLink(supabase, args)));
})().catch((e) => { console.error(e.code === 'invalid_input' ? `refused: ${e.message}` : e.message); process.exit(1); });

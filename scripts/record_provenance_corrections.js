// Append correcting provenance notes (Ed 2026-12-01: "append a correcting note ... Preserve the original record ...
// Do not rewrite historical audit records."). Reads a LOCAL JSON file (it names people and threads, so it is never
// committed): [{ subject_table, subject_id, mailbox?, provenance, recorded_provenance?, note, evidence: {...} }].
// Append-only (record_provenance_notes, migration 631); a note already recorded is not written twice.
//   node scripts/record_provenance_corrections.js <corrections.json> [--dry]
require('dotenv').config({ quiet: true });
const { createClient } = require('@supabase/supabase-js');
const P = require('../lib/provenance');

(async () => {
  const file = process.argv[2];
  if (!file) throw new Error('usage: record_provenance_corrections.js <corrections.json> [--dry]');
  const items = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  let ok = 0, dup = 0, bad = 0;
  for (const it of items) {
    if (process.argv.includes('--dry')) { console.log('would note', it.subject_table, it.subject_id, it.provenance); continue; }
    const r = await P.appendNote(supabase, { ...it, author: it.author || P.NOTE_AUTHOR_CORRECTION });
    if (r.not_installed) throw new Error(r.error);
    if (r.ok && r.duplicate) dup++; else if (r.ok) ok++; else { bad++; console.log('FAILED', it.subject_table, it.subject_id, r.error); }
  }
  console.log(JSON.stringify({ appended: ok, already_recorded: dup, failed: bad, total: items.length }));
  if (bad) process.exit(1);
})().catch((e) => { console.error(e.message); process.exit(1); });

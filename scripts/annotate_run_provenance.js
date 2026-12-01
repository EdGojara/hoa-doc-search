#!/usr/bin/env node
// ============================================================================
// scripts/annotate_run_provenance.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// "Apply this same standard to any other confirmed attribution errors across all AI
// teammates, including accounting runs. Do not rewrite historical audit records."
//
// Appends one correcting note per accounting run to record_provenance_notes (migration
// 631, append-only) from a reviewed findings file kept OUTSIDE the repository (it quotes
// run actor text, which can name a property). Never edits accounting_runs or its events.
//
//   node scripts/annotate_run_provenance.js --file <findings.json>            (dry run)
//   node scripts/annotate_run_provenance.js --file <findings.json> --apply
//
// findings.json: [{ id, prov, note, evidence: { recorded_prepared_by, ... } }]
// Each row is checked against the live run first: the run must exist and its prepared_by
// must still equal the recorded text quoted in the evidence. A retry writes nothing twice
// (the table is unique on subject, provenance and note). This script is run by Claude Code;
// every note's author says so.
// ============================================================================
require('dotenv').config({ quiet: true });
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');

const AUTHOR = 'Claude Code (correction per Ed 12/1)';
const PROV = new Set(['teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct', 'unknown_external_to_pipeline']);
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };

function validRow(r) {
  return r && /^[0-9a-f-]{36}$/.test(String(r.id)) && PROV.has(r.prov) && String(r.note || '').trim().length >= 20
    && r.evidence && typeof r.evidence === 'object' && typeof r.evidence.recorded_prepared_by === 'string';
}

(async () => {
  const file = arg('--file'); const apply = process.argv.includes('--apply');
  if (!file) throw new Error('usage: --file <findings.json> [--apply]');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = rows.filter((r) => !validRow(r));
  if (bad.length) throw new Error(`${bad.length} invalid row(s), first: ${JSON.stringify(bad[0]).slice(0, 200)}`);
  const s = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const { error: te } = await s.from('record_provenance_notes').select('id').limit(1);
  if (te) throw new Error(`record_provenance_notes is not available (migration 631 applied?): ${te.message}`);
  let written = 0; let already = 0; const refused = [];
  for (const r of rows) {
    const { data: run, error } = await s.from('accounting_runs').select('id, prepared_by').eq('id', r.id).maybeSingle();
    if (error) throw error;
    if (!run) { refused.push(`${r.id}: no such run`); continue; }
    if (run.prepared_by !== r.evidence.recorded_prepared_by) { refused.push(`${r.id}: prepared_by changed since the review`); continue; }
    const row = { subject_table: 'accounting_runs', subject_id: r.id, provenance: r.prov, recorded_provenance: run.prepared_by, note: r.note.trim(), evidence: r.evidence, author: AUTHOR };
    if (!apply) { written++; continue; }
    const { error: ie } = await s.from('record_provenance_notes').insert(row);
    if (ie && /duplicate key|uq_record_provenance_notes_once/.test(ie.message)) { already++; continue; }
    if (ie) throw new Error(`${r.id}: ${ie.message}`);
    written++;
  }
  console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry run', notes: written, already_noted: already, refused }, null, 2));
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

// ============================================================================
// lib/provenance.js  (Ed Gojara 2026-12-01: one provenance model for work records)
// ----------------------------------------------------------------------------
// Ed: "Going forward, the system must distinguish between: Work performed
// independently by a production AI teammate. Work performed by a production AI
// teammate with human approval. Work initiated or assisted by Claude Code. Work
// performed directly by Claude Code. Sending from Amanda's mailbox does not
// establish that Amanda performed the work."
//
// THE one definition, mirrored by the database ENUM work_provenance (migration 631;
// tests/test_routine_correspondence.js keeps the two equal). Every send record and
// audit event carries one of these; a record whose path no evidence shows is
// unknown_external_to_pipeline (for example a Sent Items message with no gate receipt).
//
// Correcting an old record never edits it: appendNote() writes one append-only row to
// record_provenance_notes (subject_table + subject_id; 'graph_sent_item' +
// internetMessageId for a mailbox message that has no row).
// ============================================================================

const PROVENANCE = Object.freeze(['teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct', 'unknown_external_to_pipeline']);
const LABELS = Object.freeze({
  teammate_independent: 'Production teammate, under standing authority (no approval)',
  teammate_with_human_approval: 'Production teammate, with a person\'s approval',
  claude_code_assisted: 'Started, written or steered by Claude Code, carried out through a production path',
  claude_code_direct: 'Done directly by Claude Code (outside the production pipeline)',
  unknown_external_to_pipeline: 'No record shows who did this (outside the production pipeline)',
});
const NOTE_AUTHOR_CORRECTION = 'Claude Code (correction per Ed 12/1)';

const isProvenance = (v) => PROVENANCE.includes(String(v || ''));
const label = (v) => LABELS[v] || 'Unknown';

/**
 * PURE: the provenance of a send through a production gate, from the facts of that send.
 *   initiatedBy  'claude_code' when a Claude Code session started, wrote or steered it
 *   approvedBy   the person who approved it (Draft Queue), if any
 */
function ofSend({ initiatedBy = null, approvedBy = null } = {}) {
  if (String(initiatedBy || '') === 'claude_code') return 'claude_code_assisted';
  if (approvedBy) return 'teammate_with_human_approval';
  return 'teammate_independent';
}

const MISSING = /record_provenance_notes|work_provenance|does not exist|schema cache|PGRST20[25]/i;

/**
 * Append ONE correcting note. Never edits the original record. Idempotent: the same note on the
 * same subject is stored once (unique index). Returns { ok, id?, duplicate?, not_installed?, error? }.
 */
async function appendNote(supabase, { subject_table, subject_id, mailbox = null, provenance, recorded_provenance = null, note, evidence, author = NOTE_AUTHOR_CORRECTION }) {
  if (!isProvenance(provenance)) return { ok: false, error: `unknown provenance: ${provenance}` };
  if (!/^[a-z_]+$/.test(String(subject_table || ''))) return { ok: false, error: 'subject_table required' };
  if (!String(subject_id || '').trim()) return { ok: false, error: 'subject_id required' };
  if (String(note || '').trim().length < 20) return { ok: false, error: 'note too short' };
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return { ok: false, error: 'evidence object required' };
  const row = { subject_table, subject_id: String(subject_id), mailbox, provenance, recorded_provenance, note: String(note).trim(), evidence, author };
  const { data, error } = await supabase.from('record_provenance_notes').insert(row).select('id').single();
  if (error) {
    if (String(error.code) === '23505') return { ok: true, duplicate: true };
    if (MISSING.test(error.message || '')) return { ok: false, not_installed: true, error: 'record_provenance_notes is not installed (migration 631 not applied)' };
    return { ok: false, error: error.message };
  }
  return { ok: true, id: data.id };
}

module.exports = { PROVENANCE, LABELS, NOTE_AUTHOR_CORRECTION, isProvenance, label, ofSend, appendNote };

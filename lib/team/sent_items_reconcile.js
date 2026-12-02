// ============================================================================
// lib/team/sent_items_reconcile.js  (Ed Gojara 2026-12-01: "Sending from Amanda's mailbox does
// not establish that Amanda performed the work.")
// ----------------------------------------------------------------------------
// Every message in an AI teammate's Sent Items is matched to the record of the path that
// sent it, and classified with the ONE provenance model (lib/provenance):
//
//   receipt     an outbound_email_drafts row whose sent_internet_message_id is the message
//               (or, for a row that never recorded it, same recipient + subject within 10
//               minutes). Its provenance column when set; otherwise derived: approved_by a
//               person -> teammate_with_human_approval; created by Claude Code ->
//               claude_code_assisted; the automatic gate (amanda_auto_reply) ->
//               teammate_independent.
//   note        a record_provenance_notes row on the message or its receipt OVERRIDES the
//               derived class (a correcting note, never an edit).
//   neither     unknown_external_to_pipeline: the message left the mailbox outside every
//               production path that records a send (for example a direct Graph call).
//
// Read-only except recordUnknown(), which appends ONE note per unrecorded message
// (provenance unknown_external_to_pipeline) so it is visible without editing anything.
// Teammate mailboxes only (the mailbox guard refuses staff and archive mailboxes).
// ============================================================================
const P = require('../provenance');

const norm = (a) => String(a || '').trim().toLowerCase();
const WINDOW_MS = 10 * 60e3;

/** The AI teammates' own mailboxes (never the owner's, never staff). */
function teammateMailboxes() {
  const gs = require('../email/graph_send');
  const set = new Set([gs.AMANDA_MAILBOX, gs.KAT_MAILBOX, gs.EMMA_MAILBOX, gs.ANNIE_MAILBOX, gs.REESE_MAILBOX, gs.TESSA_MAILBOX, gs.CLAIRE_MAILBOX, gs.PAIGE_MAILBOX,
    gs.MIRANDA_MAILBOX, gs.MAGGIE_MAILBOX, gs.DARBY_MAILBOX, gs.PHOEBE_MAILBOX, gs.VIVIAN_MAILBOX, gs.ISABELLA_MAILBOX, gs.MEI_MAILBOX, gs.PRIYA_MAILBOX].filter(Boolean).map(norm));
  set.delete(norm(gs.ED_MAILBOX));
  return [...set];
}

/** Sent Items since `sinceIso` (paged). -> [{ id, internetMessageId, sentDateTime, subject, to, cc }] */
async function readSent(mailbox, sinceIso, deps = {}) {
  const gs = deps.graphSend || require('../email/graph_send');
  const { mailboxUrl } = require('../email/mailbox_guard');
  const token = await gs.getToken();
  let url = `${mailboxUrl(mailbox, 'lib/team/sent_items_reconcile.js')}/mailFolders/sentitems/messages?$top=100&$orderby=${encodeURIComponent('sentDateTime asc')}`
    + `&$filter=${encodeURIComponent('sentDateTime ge ' + new Date(sinceIso).toISOString())}&$select=id,subject,sentDateTime,toRecipients,ccRecipients,internetMessageId`;
  const out = [];
  for (let page = 0; url && page < 20; page++) {
    const r = await (deps.fetch || fetch)(url, { headers: { Authorization: 'Bearer ' + token } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`sent items ${mailbox}: ${r.status} ${(j.error && j.error.code) || ''}`);
    for (const m of j.value || []) out.push({ id: m.id, internetMessageId: m.internetMessageId, sentDateTime: m.sentDateTime, subject: m.subject || '',
      to: (m.toRecipients || []).map((x) => norm(x.emailAddress && x.emailAddress.address)), cc: (m.ccRecipients || []).map((x) => norm(x.emailAddress && x.emailAddress.address)) });
    url = j['@odata.nextLink'] || null;
  }
  return out;
}

/** PURE: the provenance of a send receipt row. */
function ofReceipt(r) {
  if (!r) return null;
  if (P.isProvenance(r.provenance)) return r.provenance;
  if (/claude[- ]?code/i.test(String(r.created_by || '')) || /Claude Code/.test(String(r.draft_reason || ''))) return 'claude_code_assisted';
  if (r.approved_by && /@/.test(String(r.approved_by))) return 'teammate_with_human_approval';
  if (r.draft_kind === 'amanda_auto_reply') return 'teammate_independent';
  return null;
}

const subj = (s) => norm(s).replace(/^((re|fw|fwd)\s*:\s*)+/g, '').replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ');

/** PURE: match Sent Items to receipts and notes. -> [{ ...message, receipt_id, provenance, basis }] */
function classify(sent, receipts, notes = [], recorded = new Map()) {
  const byImid = new Map(receipts.filter((r) => r.sent_internet_message_id).map((r) => [r.sent_internet_message_id, r]));
  const noteFor = new Map(); for (const n of notes) noteFor.set(`${n.subject_table}:${n.subject_id}`, n);
  return sent.map((m) => {
    let r = byImid.get(m.internetMessageId);
    if (!r) {
      const t = Date.parse(m.sentDateTime);
      r = receipts.find((x) => !x.sent_internet_message_id && x.sent_at && Math.abs(Date.parse(x.sent_at) - t) <= WINDOW_MS && subj(x.subject) === subj(m.subject)
        && String(x.to_email || '').split(/[;,]/).map(norm).some((a) => m.to.includes(a) || m.cc.includes(a)));
    }
    const note = noteFor.get(`graph_sent_item:${m.internetMessageId}`) || (r && noteFor.get(`outbound_email_drafts:${r.id}`));
    if (note) return { ...m, receipt_id: r ? r.id : null, provenance: note.provenance, basis: `correcting note ${note.id}`, recorded: r ? ofReceipt(r) : null };
    if (r) return { ...m, receipt_id: r.id, provenance: ofReceipt(r) || 'unknown_external_to_pipeline', basis: `receipt ${r.id} (${r.draft_kind})` };
    // A production path recorded the send (email_messages outbound row by internet message id) but no receipt says who
    // performed it: shown as such, never guessed and never flagged as outside the pipeline.
    const rec = recorded.get(m.internetMessageId);
    if (rec) return { ...m, receipt_id: null, provenance: null, basis: `pipeline record ${rec.id} (${rec.reviewed_by || rec.classification || 'outbound'}); provenance not recorded` };
    return { ...m, receipt_id: null, provenance: 'unknown_external_to_pipeline', basis: 'no send record of any production path' };
  });
}

/** Reconcile one mailbox. -> { mailbox, messages: [...classified], counts } */
async function reconcile(supabase, mailbox, sinceIso, deps = {}) {
  const sent = await (deps.readSent || readSent)(mailbox, sinceIso, deps);
  const from = new Date(Date.parse(sinceIso) - 86400e3).toISOString();
  const { data: receipts, error } = await supabase.from('outbound_email_drafts').select('id, draft_kind, status, created_by, approved_by, draft_reason, to_email, subject, sent_at, sent_internet_message_id, provenance')
    .eq('status', 'sent').ilike('from_mailbox', mailbox).gte('sent_at', from).order('sent_at', { ascending: true }).limit(1000);
  let rows = receipts;
  if (error) {
    if (!/provenance/.test(error.message || '')) throw new Error(`receipts: ${error.message}`);
    const again = await supabase.from('outbound_email_drafts').select('id, draft_kind, status, created_by, approved_by, draft_reason, to_email, subject, sent_at, sent_internet_message_id')
      .eq('status', 'sent').ilike('from_mailbox', mailbox).gte('sent_at', from).order('sent_at', { ascending: true }).limit(1000);
    if (again.error) throw new Error(`receipts: ${again.error.message}`);
    rows = again.data;
  }
  let notes = [];
  const n = await supabase.from('record_provenance_notes').select('id, subject_table, subject_id, provenance, created_at').in('subject_table', ['graph_sent_item', 'outbound_email_drafts']).order('created_at', { ascending: true }).limit(1000);
  if (!n.error) notes = n.data || [];
  const recorded = new Map();
  const imids = sent.map((m) => m.internetMessageId).filter(Boolean);
  for (let i = 0; i < imids.length; i += 100) {
    const e = await supabase.from('email_messages').select('id, internet_message_id, reviewed_by, classification').eq('direction', 'outbound').in('internet_message_id', imids.slice(i, i + 100)).limit(1000);
    if (e.error) throw new Error(`outbound records: ${e.error.message}`);
    for (const r of e.data || []) recorded.set(r.internet_message_id, r);
  }
  const messages = classify(sent, rows || [], notes, recorded);
  const counts = {}; for (const m of messages) { const k = m.provenance || 'pipeline_record_no_provenance'; counts[k] = (counts[k] || 0) + 1; }
  return { mailbox, messages, counts };
}

/** Append one 'unknown_external_to_pipeline' note per unrecorded message (append-only). */
async function recordUnknown(supabase, result) {
  let written = 0;
  for (const m of result.messages.filter((x) => x.provenance === 'unknown_external_to_pipeline' && x.basis === 'no send record of any production path')) {
    const r = await P.appendNote(supabase, { subject_table: 'graph_sent_item', subject_id: m.internetMessageId, mailbox: result.mailbox, provenance: 'unknown_external_to_pipeline',
      note: 'Found in the teammate\'s Sent Items with no send record of any production path (receipt, Draft Queue or gate). Who sent it is not shown by any record.',
      evidence: { sent_at: m.sentDateTime, subject: String(m.subject).slice(0, 200), graph_id: m.id, detected_by: 'lib/team/sent_items_reconcile' }, author: 'trustEd (sent items reconciliation)' });
    if (r.ok && !r.duplicate) written++;
    if (r.not_installed) break;
  }
  return written;
}

module.exports = { teammateMailboxes, readSent, ofReceipt, classify, reconcile, recordUnknown };

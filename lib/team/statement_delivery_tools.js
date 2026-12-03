// ============================================================================
// lib/team/statement_delivery_tools.js  (Ed 2026-12-03: our financial reporting history, from our own records)
// ----------------------------------------------------------------------------
// Ed: "Have Amanda and Kat determine which month-end financial statements were delivered to each board by
// reviewing sent emails, attachments, board packages and historical correspondence. Do not ask the boards to
// confirm information we should already have. Record the verified reporting periods and delivery dates in the
// system. Where delivery cannot be established, Amanda should review the affected entries under her existing
// authority."
//
// Controlled access to EXISTING functionality, nothing rebuilt:
//   find_statement_deliveries   READ-ONLY. Live Graph search (lib/email/graph_search) of the AI teammates' and
//                               shared mailboxes and the owner's mailbox (allowed by the mailbox guard; only
//                               financial-package sends are returned: from Bedrock, with attachments, naming the
//                               association), the company archives through lib/email/archive_reader (read-only,
//                               screened, audited, purpose financial_reporting_history), the owner's OneDrive file
//                               search (graph_search.searchDrive; a 403 is reported as "not accessible", never as
//                               "nothing found"), the library (financial statement categories) and board packets
//                               with their distribution log. Nothing is stored; no one outside Bedrock is contacted.
//   record_statements_delivery  records ONE verified delivery: the association, the statement period end, the date
//                               it went to the board, and the evidence (an email's Internet message id in a named
//                               mailbox, re-read before recording; a library document; a board-packet distribution
//                               row). It is a report_delivery objective in state 'verified' with delivery.period_end,
//                               the record lib/accounting/statements_delivered reads. Never inferred: no evidence,
//                               no record.
//   decide_delivery_review      Amanda's decision on a standing-authority review held for "statements delivery
//                               unconfirmed" (or any review she owns): clear it through standing.clearReview (it
//                               posts under Kat's authority, with Amanda's review recorded) or keep it with her
//                               reason. Never escalates to Ed from here.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const INTERNAL = /@bedrocktx\.com$/i;
const QUERIES = ['financial statements', 'board package', 'balance sheet', 'monthly financials', 'financial report'];
const FIN_CATEGORIES = ['current_unaudited_financials', 'financial_statement', 'annual_financial_statements', 'gl_trial_balance'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

async function communityFor(ctx, community) {
  const r = await require('../lookups').resolveCommunity(ctx.principal, community || (ctx.sourceEmail && ctx.sourceEmail.community_id));
  return r.community || null;
}

/** PURE: the names an association is called by in mail ("Waterview Estates" -> ["waterview estates", "waterview"]). */
function namesOf(name) {
  const full = String(name || '').trim().toLowerCase();
  if (!full) return [];
  const base = full.replace(/\s+(?:at\s+.+|estates?|ranch|hoa|homeowners?.*|association|community)$/i, '').trim();
  return [...new Set([full, base].filter((n) => n.length >= 4))];
}
const mentions = (text, names) => { const t = String(text || '').toLowerCase(); return names.some((n) => t.includes(n)); };

/** PURE: a month-end date a subject or file name names, as YYYY-MM-DD, or null ("October 2026", "10/31/2026", "Oct 2026"). */
function periodHint(text) {
  const t = String(text || '').toLowerCase();
  let m = new RegExp(`\\b(${MONTHS.join('|')}|${MONTHS.map((x) => x.slice(0, 3)).join('|')})[a-z]*\\.?\\s+(?:\\d{1,2},?\\s+)?(20\\d\\d)\\b`).exec(t);
  if (m) { const mo = MONTHS.findIndex((x) => x.startsWith(m[1].slice(0, 3))) + 1; const y = Number(m[2]); const d = new Date(Date.UTC(y, mo, 0)).getUTCDate(); return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
  m = /\b(\d{1,2})[/-](\d{1,2})[/-](20\d\d)\b/.exec(t);
  if (m) { const mo = Number(m[1]); const y = Number(m[3]); if (mo >= 1 && mo <= 12) { const d = new Date(Date.UTC(y, mo, 0)).getUTCDate(); return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`; } }
  return null;
}

/** The mailboxes searched live (full-access ones the guard allows) and the archives (read-only reader). */
function searchMailboxes() {
  const gs = require('../email/graph_send');
  const guard = require('../email/mailbox_guard');
  const list = [gs.AMANDA_MAILBOX, gs.KAT_MAILBOX, gs.PAIGE_MAILBOX, gs.ED_MAILBOX, 'info@bedrocktx.com', 'accounting@bedrocktx.com'].filter(Boolean).map((m) => String(m).toLowerCase());
  return [...new Set(list)].filter((m) => guard.isMailboxAllowed(m));
}

async function findDeliveries(ctx, input) {
  const com = await communityFor(ctx, input.community);
  if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
  const names = namesOf(com.name);
  const since = /^\d{4}-\d{2}-\d{2}$/.test(String(input.since || '')) ? input.since : '2026-01-01';
  const candidates = []; const sources = []; const gaps = [];
  const GS = ctx.graphSearch || require('../email/graph_search');
  // 1. Live mailboxes: sends from Bedrock, with attachments, naming the association and a financial package.
  for (const mb of searchMailboxes()) {
    let n = 0;
    try {
      for (const q of QUERIES) {
        const r = await GS.searchMailbox(mb, q, { top: 50, select: 'id,internetMessageId,subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,bodyPreview,hasAttachments,conversationId' });
        for (const m of r.messages || []) {
          if (!m.has_attachments || !m.from || !INTERNAL.test(m.from.email) || String(m.received_at || '') < since) continue;
          if (!mentions(`${m.subject} ${m.preview}`, names)) continue;
          const to = (m.to || []).map((x) => x.email);
          candidates.push({ source: 'mailbox', mailbox: mb, message_graph_id: m.id, subject: m.subject, from: m.from.email, to, cc: (m.cc || []).map((x) => x.email), date: String(m.received_at || '').slice(0, 10), outside_recipients: to.filter((x) => !INTERNAL.test(x)).length, period_hint: periodHint(m.subject) });
          n++;
        }
      }
      sources.push({ source: 'mailbox', mailbox: mb, matches: n });
    } catch (e) { gaps.push({ source: 'mailbox', mailbox: mb, error: short(e.message, 200) }); }
  }
  // 2. Archives: read-only, screened, audited.
  try {
    const AR = require('../email/archive_reader');
    const reader = AR.createArchiveReader({ supabase: ctx.supabase, actor: { persona: ctx.persona || 'amanda', authorityClass: 'archive_business_review' }, job: 'team.find_statement_deliveries', purpose: 'financial_reporting_history', provenance: 'teammate_independent' });
    for (const mb of AR.ARCHIVE_MAILBOXES) {
      let n = 0;
      for (const q of QUERIES.slice(0, 3)) {
        const r = await reader.list(mb, { search: q, top: 25, max: 50 });
        for (const m of r.messages || []) {
          const from = ((m.from && m.from.emailAddress && m.from.emailAddress.address) || '').toLowerCase();
          const when = String(m.sentDateTime || m.receivedDateTime || '');
          if (!m.hasAttachments || !INTERNAL.test(from) || when < since || !mentions(`${m.subject} ${m.bodyPreview} ${(m.attachmentNames || []).join(' ')}`, names)) continue;
          const to = (m.toRecipients || []).map((x) => String((x.emailAddress || {}).address || '').toLowerCase());
          candidates.push({ source: 'archive', mailbox: mb, message_graph_id: m.id, internet_message_id: m.internetMessageId || null, subject: m.subject, from, to, date: when.slice(0, 10), attachments: m.attachmentNames || [], outside_recipients: to.filter((x) => !INTERNAL.test(x)).length, period_hint: periodHint(`${m.subject} ${(m.attachmentNames || []).join(' ')}`) });
          n++;
        }
      }
      sources.push({ source: 'archive', mailbox: mb, matches: n });
    }
  } catch (e) { gaps.push({ source: 'archive', error: short(e.message, 200) }); }
  // 3. The owner's OneDrive (client folders), by file search.
  try {
    const gs = require('../email/graph_send');
    let n = 0;
    for (const q of [`${names[names.length - 1]} financial`, `${names[names.length - 1]} board package`]) {
      const r = await GS.searchDrive(gs.ED_MAILBOX, q, { top: 50 });
      for (const it of r.items || []) {
        if (String(it.modified_at || '') < since) continue;
        candidates.push({ source: 'onedrive', drive_item_id: it.id, name: it.name, path: it.path, date: String(it.modified_at || '').slice(0, 10), period_hint: periodHint(`${it.name} ${it.path}`), note: 'a file in the folder shows it was prepared, not that it was delivered' });
        n++;
      }
    }
    sources.push({ source: 'onedrive', matches: n });
  } catch (e) { gaps.push({ source: 'onedrive', error: e.status === 403 ? 'not accessible (Graph Files.Read.All not granted)' : short(e.message, 200) }); }
  // 4. Library documents and board packets.
  try {
    const { data: docs, error } = await ctx.supabase.from('library_documents').select('id, title, category, document_date, created_at').eq('community_id', com.id).in('category', FIN_CATEGORIES).order('created_at', { ascending: false }).limit(50);
    if (error) throw new Error(error.message);
    for (const d of docs || []) candidates.push({ source: 'library', document_id: d.id, name: d.title, category: d.category, date: String(d.document_date || d.created_at || '').slice(0, 10), period_hint: periodHint(d.title) });
    const { data: pk, error: pe } = await ctx.supabase.from('board_packets').select('id, period_label, meeting_date, status, finalized_at').eq('community_id', com.id).order('meeting_date', { ascending: false }).limit(20);
    if (pe) throw new Error(pe.message);
    const ids = (pk || []).map((p) => p.id);
    const { data: dl, error: de } = ids.length ? await ctx.supabase.from('board_packet_distribution_log').select('*').in('board_packet_id', ids).limit(200) : { data: [] };
    if (de) throw new Error(de.message);
    for (const p of pk || []) candidates.push({ source: 'board_packet', board_packet_id: p.id, name: p.period_label, date: String(p.finalized_at || p.meeting_date || '').slice(0, 10), status: p.status, distributed: (dl || []).filter((x) => x.board_packet_id === p.id).map((x) => ({ id: x.id, to: x.distributed_to, at: x.distributed_at || x.created_at })), period_hint: periodHint(p.period_label) });
    sources.push({ source: 'library_and_board_packets', matches: (docs || []).length + (pk || []).length });
  } catch (e) { gaps.push({ source: 'library_and_board_packets', error: short(e.message, 200) }); }
  candidates.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return { ok: true, community: com.name, since, candidates: candidates.slice(0, 60), sources, gaps,
    note: 'Read-only. A delivery is established only by a send to the board (or a distribution record) with the statements attached; a prepared file alone is not a delivery. Record each verified one with record_statements_delivery; where none can be established, review the affected entries with decide_delivery_review. Never ask the board.' };
}

/** Re-read the evidence before recording. -> { ok, evidence } | { ok:false, error } */
async function verifyEvidence(ctx, com, input) {
  const t = String(input.evidence_type || '');
  if (t === 'email') {
    const mb = String(input.mailbox || '').toLowerCase();
    const id = String(input.evidence_id || '').trim();
    if (!mb || !id) return { ok: false, error: 'mailbox and evidence_id (the message id) are required' };
    const AR = require('../email/archive_reader');
    if (AR.ARCHIVE_MAILBOXES.includes(mb)) {
      const reader = AR.createArchiveReader({ supabase: ctx.supabase, actor: { persona: ctx.persona || 'amanda', authorityClass: 'archive_business_review' }, job: 'team.record_statements_delivery', purpose: 'financial_reporting_history', provenance: 'teammate_independent' });
      const m = await reader.message(mb, id);
      if (!m || m.excluded) return { ok: false, error: 'the archived message is not readable' };
      return { ok: true, evidence: { type: 'email', mailbox: mb, graph_id: id, internet_message_id: m.internetMessageId || null, subject: m.subject || null, sent_at: m.sentDateTime || m.receivedDateTime || null } };
    }
    const gs = require('../email/graph_send');
    const { mailboxUrl } = require('../email/mailbox_guard');
    const token = await gs.getToken();
    const byImid = id.startsWith('<');
    const url = byImid ? `${mailboxUrl(mb, 'lib/team/statement_delivery_tools.js')}/messages?$filter=${encodeURIComponent(`internetMessageId eq '${id.replace(/'/g, "''")}'`)}&$select=id,internetMessageId,subject,from,sentDateTime,hasAttachments`
      : `${mailboxUrl(mb, 'lib/team/statement_delivery_tools.js')}/messages/${encodeURIComponent(id)}?$select=id,internetMessageId,subject,from,sentDateTime,hasAttachments`;
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) return { ok: false, error: `message not found in ${mb} (${r.status})` };
    const j = await r.json();
    const m = byImid ? (j.value || [])[0] : j;
    if (!m) return { ok: false, error: `message not found in ${mb}` };
    if (!m.hasAttachments) return { ok: false, error: 'the message has no attachments: it cannot show statements were delivered' };
    return { ok: true, evidence: { type: 'email', mailbox: mb, graph_id: m.id, internet_message_id: m.internetMessageId || null, subject: m.subject || null, sent_at: m.sentDateTime || null } };
  }
  if (t === 'document') {
    const { data, error } = await ctx.supabase.from('library_documents').select('id, community_id, title, category').eq('id', input.evidence_id).maybeSingle();
    if (error || !data) return { ok: false, error: 'library document not found' };
    if (data.community_id !== com.id) return { ok: false, error: 'that document belongs to another association' };
    return { ok: true, evidence: { type: 'document', document_id: data.id, title: data.title, category: data.category } };
  }
  if (t === 'board_packet_distribution') {
    const { data, error } = await ctx.supabase.from('board_packet_distribution_log').select('*').eq('id', input.evidence_id).maybeSingle();
    if (error || !data) return { ok: false, error: 'distribution record not found' };
    return { ok: true, evidence: { type: 'board_packet_distribution', distribution_id: data.id, board_packet_id: data.board_packet_id || null, to: data.distributed_to || null } };
  }
  return { ok: false, error: 'evidence_type must be email, document or board_packet_distribution' };
}

async function recordDelivery(ctx, input) {
  const com = await communityFor(ctx, input.community);
  if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
  const pe = String(input.period_end || ''); const on = String(input.delivered_on || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pe) || new Date(`${pe}T00:00:00Z`).getUTCDate() !== new Date(Date.UTC(Number(pe.slice(0, 4)), Number(pe.slice(5, 7)), 0)).getUTCDate()) return { ok: false, error: 'period_end must be a month-end date (YYYY-MM-DD)' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || on < pe) return { ok: false, error: 'delivered_on (YYYY-MM-DD) must be on or after the period end' };
  if (ctx.dryRun) return { ok: true, dry_run: true, would: `record ${com.name} statements through ${pe} delivered ${on}` };
  const v = await verifyEvidence(ctx, com, input);
  if (!v.ok) return { ok: false, error: `not recorded: ${v.error}` };
  const persona = ctx.persona || 'amanda';
  const title = `${com.name} financial statements through ${pe} delivered to the board ${on}`;
  const delivery = { state: 'verified', period_end: pe, delivered_at: on, title, evidence: v.evidence, recorded_by: `ai-team:${persona}`, provenance: 'teammate_independent', source: 'historical_delivery_review', note: short(input.note || '', 500) || null, recorded_at: new Date().toISOString() };
  const R = require('../amanda/request');
  const t = await R.attachOrOpen(ctx.supabase, { subjectKey: `report_delivery:history:${com.id}:${pe}`, community: { id: com.id }, domain: 'accounting', title, nextAction: 'Recorded: verified delivery from Bedrock\'s own records.', ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'agent_followup', refs: { kind: 'report_delivery', delivery } });
  if (!t.obj) return { ok: false, error: t.reason || 'not recorded' };
  const { error } = await ctx.supabase.from('objectives').update({ status: 'resolved', closed_at: new Date().toISOString(), closed_reason: short(`Verified delivery: ${title} (${v.evidence.type} ${v.evidence.internet_message_id || v.evidence.document_id || v.evidence.distribution_id || v.evidence.graph_id})`, 500), subject_refs: { kind: 'report_delivery', delivery } }).eq('id', t.obj.id);
  if (error) return { ok: false, error: `recorded but not closed: ${error.message}` };
  return { ok: true, community: com.name, delivery_id: t.obj.id, period_end: pe, delivered_on: on, evidence: v.evidence, records: { delivery_ids: [t.obj.id] } };
}

async function decideReview(ctx, input) {
  const ST = require('../authorization/standing');
  const id = String(input.review_id || '');
  const note = String(input.note || '').trim();
  if (note.length < 20) return { ok: false, error: 'a note saying what was checked (20+ characters) is required' };
  const { data: o, error } = await ctx.supabase.from('objectives').select('id, subject_key, status, community_id, subject_refs').eq('id', id).maybeSingle();
  if (error || !o || !String(o.subject_key || '').startsWith(ST.REVIEW_PREFIX)) return { ok: false, error: 'not a standing-authority review' };
  if (o.community_id) require('../lookups/principal').assertCommunity(ctx.principal, o.community_id);
  if (ctx.dryRun) return { ok: true, dry_run: true, would: `${input.decision} review ${id}` };
  if (input.decision === 'clear') {
    const out = await ST.clearReview(ctx.supabase, id, { note, by: `ai-team:${ctx.persona || 'amanda'}` });
    return { ok: true, review_id: id, decision: out.decision, results: (out.results || []).map((r) => ({ run_id: r.target_id, decision: r.decision, reasons: (r.reasons || []).map((x) => x.text) })), records: { accounting_run_ids: (out.results || []).map((r) => r.target_id).filter(Boolean) } };
  }
  if (input.decision === 'hold') {
    const { error: e2 } = await ctx.supabase.from('objective_events').insert({ objective_id: id, actor: ctx.persona || 'amanda', kind: 'note', summary: short(`Kept in review: ${note}`, 2000) });
    if (e2) return { ok: false, error: e2.message };
    return { ok: true, review_id: id, decision: 'held', note };
  }
  return { ok: false, error: 'decision must be clear or hold' };
}

const TOOLS = {
  find_statement_deliveries: {
    def: { name: 'find_statement_deliveries', description: 'Find which month-end financial statements were delivered to an association\'s board, from Bedrock\'s own records only (read-only): sent mail with the statements attached in the team, shared and owner mailboxes, the company archives (screened, audited), the owner\'s OneDrive client folders, library financial documents and board packets with their distribution log. Returns each candidate with its source, date, recipients and evidence id, the sources searched and any source that could not be reached. Never contacts the board.', input_schema: { type: 'object', properties: { community: { type: 'string' }, since: { type: 'string', description: 'YYYY-MM-DD, default 2026-01-01' } }, required: ['community'] } },
    write: false,
    run: findDeliveries,
  },
  record_statements_delivery: {
    def: { name: 'record_statements_delivery', description: 'Record ONE verified delivery of month-end financial statements to an association\'s board: the statement period end (month end), the date delivered, and the evidence (evidence_type email with the mailbox and the message id or Internet message id; document with a library document id; board_packet_distribution with its id). The evidence is re-read before anything is recorded; a message without attachments is refused. Standing authority then treats entries dated on or before that period end as changes to delivered statements (Amanda reviews them).', input_schema: { type: 'object', properties: { community: { type: 'string' }, period_end: { type: 'string' }, delivered_on: { type: 'string' }, evidence_type: { type: 'string' }, evidence_id: { type: 'string' }, mailbox: { type: 'string' }, note: { type: 'string' } }, required: ['community', 'period_end', 'delivered_on', 'evidence_type', 'evidence_id'] } },
    write: true,
    run: recordDelivery,
  },
  decide_delivery_review: {
    def: { name: 'decide_delivery_review', description: 'Decide a standing-authority review you own (for example one held because statement delivery was unconfirmed): clear it (it posts under Kat\'s authority with your review recorded; the entry\'s own checks still run) or hold it with your reason. A note saying what you checked is required. Never sends anything to Ed.', input_schema: { type: 'object', properties: { review_id: { type: 'string' }, decision: { type: 'string', enum: ['clear', 'hold'] }, note: { type: 'string' } }, required: ['review_id', 'decision', 'note'] } },
    write: true,
    run: decideReview,
  },
};

module.exports = { TOOLS, namesOf, periodHint, findDeliveries, recordDelivery, decideReview, verifyEvidence, QUERIES };

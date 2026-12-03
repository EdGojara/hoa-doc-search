// ============================================================================
// lib/email/archive_reader.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// THE ONLY WAY trustEd reads the company archive mailboxes (archive1emails@,
// archive2@). Ed, 12/1: "TrustEd should be able to use archived business
// correspondence to identify assignments, homeowner issues, vendor commitments,
// board instructions, outstanding work and follow-up requirements ... Do not
// allow TrustEd to send from, modify or delete anything in the archive mailboxes."
//
// Every read, in this order, with no way around it:
//   1. PURPOSE. The caller names one of PURPOSES (Ed's list). No purpose, no read.
//   2. READ-ONLY REQUEST. URLs come from mailbox_guard.readOnlyUrl(): GET only,
//      read paths only. Nothing here sends, moves, flags, deletes or subscribes.
//   3. SCREEN. Each message passes lib/email/archive_screen.js before its content
//      goes anywhere. An excluded message (attorney-client, HR/personnel, medical,
//      personal, confidential-marked, sensitive identifiers) is reduced to a count
//      per category; its subject, sender, body and attachments never leave here.
//   4. AUDIT. One append-only audit_events row per read, written BEFORE content is
//      returned: who (the signed-in staff member, or the AI teammate under its own
//      identity and authority class, never a person's name for an AI read), the
//      job, the purpose, the message and attachment ids read, and the screen
//      result as counts per category. No content in the audit. If the audit row
//      cannot be written, the read fails and nothing is returned (fail closed).
//
// Everything returned is tagged archive_internal: true. Archive-derived content is
// INTERNAL: staff and owner views and AI teammates within their roles. It is never
// quoted or forwarded to homeowners or outside parties, never shown in the
// homeowner portal or in Claire's homeowner answers, and never written into
// email_messages (the table the homeowner drafters read).
//
// Reading an employee's archived message never lets a teammate act or send as
// that employee: this module returns data only and has no send path.
// ============================================================================

const guard = require('./mailbox_guard');
const screen = require('./archive_screen');

// financial_reporting_history (Ed 2026-12-03): "determine which month-end financial statements were delivered to each
// board by reviewing sent emails, attachments, board packages and historical correspondence."
const PURPOSES = ['assignments', 'homeowner_issues', 'vendor_commitments', 'board_instructions', 'outstanding_work', 'follow_ups', 'financial_reporting_history'];
const SELECT = 'id,internetMessageId,conversationId,subject,bodyPreview,body,from,sender,toRecipients,ccRecipients,receivedDateTime,sentDateTime,hasAttachments,sensitivity';
const MAX_PAGES = 20;

class ArchiveReadError extends Error {
  constructor(code, message) { super(message); this.name = 'ArchiveReadError'; this.code = code; }
}

function purposeList(purpose) {
  const list = (Array.isArray(purpose) ? purpose : [purpose]).map((p) => String(p || '').trim()).filter(Boolean);
  if (!list.length || list.some((p) => !PURPOSES.includes(p))) {
    throw new ArchiveReadError('purpose_required', `An archive read needs a purpose from: ${PURPOSES.join(', ')}.`);
  }
  return list;
}

// actor: { userId, name } for a signed-in staff member, or { persona, authorityClass }
// for an AI teammate. Never both, never neither.
function checkActor(actor) {
  const a = actor || {};
  const human = !!a.userId; const ai = !!a.persona;
  if (human === ai) throw new ArchiveReadError('actor_required', 'An archive read needs exactly one actor: a signed-in staff member or an AI teammate.');
  if (ai && !a.authorityClass) throw new ArchiveReadError('authority_required', 'An AI archive read needs the authority it acts under.');
  return a;
}

function createArchiveReader({ supabase, actor, job, purpose, fetchImpl, getToken, env = process.env, provenance = null } = {}) {
  const purposes = purposeList(purpose);
  const who = checkActor(actor);
  if (!job) throw new ArchiveReadError('job_required', 'An archive read needs the job or route that is reading.');
  if (!supabase || typeof supabase.from !== 'function') throw new ArchiveReadError('db_required', 'An archive read needs the database for its audit record.');
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const token = getToken || (() => require('./graph_send').getToken());
  const caller = `archive_reader:${job}`;

  async function get(mailbox, path, { raw = false } = {}) {
    const url = guard.readOnlyUrl(mailbox, caller, 'GET', path);
    const r = await doFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${await token()}`, ConsistencyLevel: 'eventual', Prefer: 'outlook.body-content-type="text"' } });
    if (!r.ok) throw new ArchiveReadError('graph_error', `Archive read failed (${r.status})`);
    return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
  }

  // A nextLink must stay a read of the same mailbox: re-derive it through the guard.
  function nextPath(mailbox, link) {
    const u = new URL(link);
    const base = new URL(guard.readOnlyUrl(mailbox, caller, 'GET', '/messages'));
    const dec = (p) => decodeURIComponent(p).toLowerCase();
    const prefix = dec(base.pathname).slice(0, -'/messages'.length);
    const here = decodeURIComponent(u.pathname);
    if (u.origin !== base.origin || !here.toLowerCase().startsWith(prefix + '/')) throw new ArchiveReadError('bad_next_link', 'Archive paging left the archive mailbox.');
    return here.slice(prefix.length) + u.search;   // re-validated by readOnlyUrl in get()
  }

  async function audit(mailbox, op, { messageIds = [], attachmentIds = [], tallied, extra = {} }) {
    const R = require('../audit/record_event');
    const value = {
      job, purpose: purposes, operation: op, mailbox: String(mailbox).toLowerCase(),
      message_ids: messageIds.slice(0, 500), attachment_ids: attachmentIds.slice(0, 200),
      screen: { version: screen.SCREEN_VERSION, kept: tallied.kept, excluded: tallied.excluded, by_category: tallied.by_category },
      access: 'read_only', provenance, ...extra,
    };
    const base = {
      entity_type: 'archive_mailbox', entity_id: String(mailbox).toLowerCase(), action: 'archive_read', field: op,
      reason: `Read-only archive read for ${purposes.join(', ')} (${job}).`, route: job, record_ownership: 'workpaper',
    };
    try {
      if (who.persona) return await R.recordAiAuditEvent(supabase, { ...base, actor_persona: who.persona, authority_class: who.authorityClass, evidence: value, new_value: null });
      return await R.recordAuditEvent(supabase, { ...base, actor_user_id: who.userId, actor_name: who.name || null, new_value: value });
    } catch (e) {
      throw new ArchiveReadError('audit_failed', `Archive read not returned: its audit record could not be written (${e.message}).`);
    }
  }

  async function namesOf(mailbox, m) {
    if (!m.hasAttachments) return [];
    const j = await get(mailbox, `/messages/${encodeURIComponent(m.id)}/attachments?$select=id,name`);
    return (j.value || []).map((a) => a.name || '');
  }

  // Screen a batch: kept messages come back tagged; excluded ones only as a tally.
  async function screenBatch(mailbox, raw) {
    const results = []; const kept = [];
    for (const m of raw) {
      const names = await namesOf(mailbox, m).catch(() => ['(attachment names unavailable)']);
      const s = screen.screenMessage(m, { env, attachmentNames: names });
      results.push(s);
      if (!s.excluded) kept.push({ ...m, attachmentNames: names, archive_internal: true, archive_mailbox: String(mailbox).toLowerCase() });
    }
    return { kept, tallied: screen.tally(results) };
  }

  const ids = (list) => list.map((m) => m.internetMessageId || m.id).filter(Boolean);

  return {
    purposes, job,
    // List or search messages. opts: { sinceISO, search, top (page size), max }.
    async list(mailbox, { sinceISO = null, search = null, top = 25, max = 100 } = {}) {
      const q = [`$select=${SELECT}`, `$top=${Math.min(Math.max(parseInt(top, 10) || 25, 1), 50)}`];
      if (search) q.push(`$search=${encodeURIComponent(`"${String(search).replace(/"/g, ' ')}"`)}`);
      else { q.push('$orderby=receivedDateTime%20desc'); if (sinceISO) q.push(`$filter=${encodeURIComponent(`receivedDateTime ge ${sinceISO}`)}`); }
      let path = `/messages?${q.join('&')}`; const raw = [];
      for (let page = 0; path && page < MAX_PAGES && raw.length < max; page += 1) {
        const j = await get(mailbox, path);
        raw.push(...(j.value || []));
        path = j['@odata.nextLink'] ? nextPath(mailbox, j['@odata.nextLink']) : null;
      }
      const { kept, tallied } = await screenBatch(mailbox, raw.slice(0, max));
      const auditRow = await audit(mailbox, search ? 'search' : 'list', { messageIds: ids(kept), tallied, extra: { search: search ? '[query withheld]' : null, since: sinceISO } });
      return { messages: kept, screen: tallied, audit_id: auditRow && auditRow.id };
    },

    // One message; excluded -> { excluded: true, categories } and nothing else.
    async message(mailbox, id) {
      const m = await get(mailbox, `/messages/${encodeURIComponent(id)}?$select=${SELECT}`);
      const { kept, tallied } = await screenBatch(mailbox, [m]);
      const auditRow = await audit(mailbox, 'message', { messageIds: ids(kept), tallied });
      if (!kept.length) return { excluded: true, categories: Object.keys(tallied.by_category), audit_id: auditRow && auditRow.id };
      return { excluded: false, message: kept[0], audit_id: auditRow && auditRow.id };
    },

    // Attachment metadata of a message that passes the screen.
    async attachments(mailbox, id) {
      const m = await get(mailbox, `/messages/${encodeURIComponent(id)}?$select=${SELECT}`);
      const { kept, tallied } = await screenBatch(mailbox, [m]);
      if (!kept.length) { await audit(mailbox, 'attachments', { tallied }); return { excluded: true, attachments: [] }; }
      const j = await get(mailbox, `/messages/${encodeURIComponent(id)}/attachments?$select=id,name,contentType,size,isInline`);
      const list = (j.value || []).map((a) => ({ id: a.id, name: a.name, contentType: a.contentType, size: a.size, isInline: !!a.isInline }));
      await audit(mailbox, 'attachments', { messageIds: ids(kept), attachmentIds: list.map((a) => a.id), tallied });
      return { excluded: false, attachments: list };
    },

    // One attachment's bytes, only from a message that passes the screen.
    async attachmentContent(mailbox, id, attachmentId) {
      const m = await get(mailbox, `/messages/${encodeURIComponent(id)}?$select=${SELECT}`);
      const { kept, tallied } = await screenBatch(mailbox, [m]);
      if (!kept.length) { await audit(mailbox, 'attachment_content', { tallied }); return { excluded: true }; }
      const meta = await get(mailbox, `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}?$select=id,name,contentType,size`);
      const names = screen.screenMessage({ subject: meta.name || '' }, { env });
      if (names.excluded) { await audit(mailbox, 'attachment_content', { messageIds: ids(kept), tallied: screen.tally([names]) }); return { excluded: true }; }
      const bytes = await get(mailbox, `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}/$value`, { raw: true });
      await audit(mailbox, 'attachment_content', { messageIds: ids(kept), attachmentIds: [attachmentId], tallied });
      return { excluded: false, name: meta.name, contentType: meta.contentType, bytes };
    },
  };
}

module.exports = { createArchiveReader, PURPOSES, ArchiveReadError, ARCHIVE_MAILBOXES: guard.ARCHIVE_MAILBOXES };

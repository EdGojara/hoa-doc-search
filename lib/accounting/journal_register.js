// ============================================================================
// lib/accounting/journal_register.js  (Ed 2026-11-28: the journal entry register)
// ----------------------------------------------------------------------------
// Ed: "Kat should maintain a journal entry register that I can review at any time,
// including the association, date, accounts, amounts, explanation and supporting
// documentation ... Kat should prepare a consolidated journal entry review as part of
// each association's monthly financial package."
//
// READ ONLY. One register over the GL itself (journal_entries + journal_entry_lines),
// never a second copy: every posted (or voided) entry by association and date with its
// accounts and amounts, explanation, supporting documents, the responsible AI employee,
// the authority it was posted under and its correction links:
//   standing authority   "<AI employee> under standing authority <id>" (migration 596)
//   owner authorization  "Ed Gojara (owner, authorized by email reply | in chat <ts>, message <uuid> ...)"
//   in-app               the owner's signed-in approval in Kat's queue
//   module               a module posting with its own controls (billing, AP, receipts)
// Attribution is read from the records that already carry it: the Kat run cited in the
// entry (accounting_runs.approved_by and its 'approved' event), the authorization ledger
// (authorization_events), and the source module / reference.
//
//   register(supabase, { community_id, from, to, authority?, persona?, limit })  rows
//   csv(rows)                                                                    export
//   buildJournalReviewModel(supabase, { community_id, period_end })             the monthly review
//   renderJournalReviewHtml(model)                                               its printable section
// ============================================================================
const { OWNER_EMAIL } = require('../auth/owner_email');
const SR = require('../authorization/standing_rules');

const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (c) => { const n = Number(c || 0) / 100; const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; };
const RUN_RE = /\(run ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/i;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** PURE: the owner's address shown as his name in the register ("Ed Gojara (owner, ...)"). */
function ownerName(text) {
  const t = String(text || '');
  if (!t.toLowerCase().startsWith(OWNER_EMAIL)) return t;
  const rest = t.slice(OWNER_EMAIL.length).trim();
  return rest.startsWith('(') ? `Ed Gojara (owner, ${rest.slice(1).replace(/^owner, /, '')}` : `Ed Gojara (owner)${rest ? ` ${rest}` : ''}`;
}

/** PURE: who is responsible for an entry, from its source. */
function responsibleOf(je) {
  const ref = String(je.source_reference || ''); const mod = String(je.source_module || ''); const notes = String(je.notes || '');
  if (/^KATJE:|^bankrec:|^checkrcpt:/.test(ref) || RUN_RE.test(notes) || /^Kat /.test(notes) || ['recognition', 'interest', 'bank_reconciliation', 'payment_intake'].includes(mod)) return 'Kat Reed (AI accounting manager)';
  if (/^ap_/.test(mod) || /Emma/.test(notes)) return 'Emma (AI accounts payable)';
  if (/certified|collection_fee|late_fee/.test(mod)) return 'Miranda (AI compliance and enforcement)';
  if (['assessment_billing', 'closing_entry'].includes(mod)) return 'trustEd billing (system)';
  if (['vantaca_import', 'opening_entry', 'ar_snapshot'].includes(mod)) return 'Conversion (system)';
  return mod === 'manual' ? 'Staff (manual entry)' : `trustEd (${mod || 'system'})`;
}

/**
 * PURE: the authority an entry was posted under. run = the Kat run it cites (with its approved event detail),
 * events = authorization_events executed for the entry's run / receipt.
 */
function authorityOf(je, { run = null, approvedDetail = null, event = null } = {}) {
  const d = approvedDetail || {};
  if (run) {
    if (d.channel === 'standing_authority') return { kind: 'standing', id: d.authority_id || null, label: run.approved_by };
    if (d.channel === 'owner_authorization') return { kind: /in chat/.test(String(run.approved_by)) ? 'owner_chat' : 'owner_email', id: d.authorization_id || null, label: ownerName(run.approved_by) };
    if (d.channel === 'owner_grant') return { kind: 'owner_grant', id: d.grant_id || null, label: ownerName(run.approved_by) };
    if (d.channel === 'in_app' || /authenticated in-app approval/.test(String(run.approved_by))) return { kind: 'in_app', id: null, label: ownerName(run.approved_by) };
    return { kind: 'run', id: null, label: ownerName(run.approved_by || 'approved run') };
  }
  if (event) {
    if (event.authority_kind === 'standing') return { kind: 'standing', id: event.delegated_authority_id || (event.evidence && event.evidence.authority_id) || null, label: `${String(event.executed_by || '').replace('ai-team:', '')} under standing authority ${(event.evidence && event.evidence.authority_id) || event.delegated_authority_id || ''}`.trim() };
    if (event.authorization_id) return { kind: event.channel === 'owner_chat' ? 'owner_chat' : 'owner_email', id: event.authorization_id, label: `Ed Gojara (owner, authorized ${event.channel === 'owner_chat' ? 'in chat' : 'by email reply'}, owner authorization ${event.authorization_id})` };
  }
  return { kind: 'module', id: null, label: `${je.source_module || 'system'} posting (module controls)` };
}

async function pageAll(build, size = 1000, max = 20000) {
  const out = [];
  for (let from = 0; from < max; from += size) {
    // build() orders by posting_date and reference; the id makes the order total, so pages never drift.
    const rows = await must(build().order('id', { ascending: true }).range(from, from + size - 1), 'page');
    out.push(...rows);
    if (rows.length < size) break;
  }
  return out;
}
async function inChunks(ids, fn, size = 100) { const out = []; for (let i = 0; i < ids.length; i += size) out.push(...(await fn(ids.slice(i, i + size)))); return out; }

/** The register rows. from/to YYYY-MM-DD (inclusive); authority = standing|owner_chat|owner_email|in_app|module; persona = kat|emma|... */
/** The instants bounding one Central calendar day (CST -06:00 / CDT -05:00), for "posted on" filters. */
function centralDayWindow(day) {
  const fmt = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(t);
  const startOf = (d) => { for (const off of ['-05:00', '-06:00']) { const t = new Date(`${d}T00:00:00${off}`); if (fmt(t) === d && fmt(new Date(t.getTime() - 60e3)) !== d) return t; } return new Date(`${d}T06:00:00Z`); };
  const next = new Date(Date.parse(`${day}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);
  return { start: startOf(day).toISOString(), end: startOf(next).toISOString() };
}

async function register(supabase, { community_id, from = null, to = null, authority = null, persona = null, limit = 5000, posted_on = null } = {}) {
  if (!/^[0-9a-f-]{36}$/i.test(String(community_id || ''))) throw Object.assign(new Error('community_id is required'), { code: 'invalid_input' });
  for (const d of [from, to, posted_on]) if (d && !ISO.test(d)) throw Object.assign(new Error('dates are YYYY-MM-DD'), { code: 'invalid_input' });
  // posted_on (Ed 2026-12-03, the daily record): the entries POSTED that Central day, whatever their accounting date.
  const win = posted_on ? centralDayWindow(posted_on) : null;
  const jes = await pageAll(() => { let q = supabase.from('journal_entries').select('id, reference, posting_date, description, source_module, source_reference, status, total_debits_cents, notes, source_document_id, source_document_path, reverses_je_id, void_reversal_je_id, posted_at').eq('community_id', community_id).in('status', ['posted', 'voided']); if (from) q = q.gte('posting_date', from); if (to) q = q.lte('posting_date', to); if (win) q = q.gte('posted_at', win.start).lt('posted_at', win.end); return q.order('posting_date', { ascending: true }).order('reference', { ascending: true }); }, 1000, Math.min(20000, Math.max(1000, limit)));
  const ids = jes.map((j) => j.id);
  const lines = await inChunks(ids, (c) => must(supabase.from('journal_entry_lines').select('journal_entry_id, line_number, debit_cents, credit_cents, memo, chart_of_accounts(account_number, account_name)').in('journal_entry_id', c).limit(5000), 'lines'));
  const byJe = new Map(); for (const l of lines) { if (!byJe.has(l.journal_entry_id)) byJe.set(l.journal_entry_id, []); byJe.get(l.journal_entry_id).push(l); }
  const corr = await inChunks(ids, async (c) => {
    const a = await must(supabase.from('journal_entry_corrections').select('original_je_id, corrected_je_id, correcting_je_id, kind, reason').eq('community_id', community_id).in('corrected_je_id', c), 'corrections');
    const b = await must(supabase.from('journal_entry_corrections').select('original_je_id, corrected_je_id, correcting_je_id, kind, reason').eq('community_id', community_id).in('correcting_je_id', c), 'corrections');
    return [...a, ...b];
  });
  const runIds = [...new Set(jes.map((j) => (RUN_RE.exec(String(j.notes || '')) || [])[1]).filter(Boolean))];
  const runs = new Map((await inChunks(runIds, (c) => must(supabase.from('accounting_runs').select('id, process, approved_by, preview').in('id', c), 'runs'))).map((r) => [r.id, r]));
  const approved = new Map((await inChunks(runIds, (c) => must(supabase.from('accounting_run_events').select('run_id, detail, created_at').eq('event', 'approved').in('run_id', c), 'run events'))).map((e) => [e.run_id, e.detail || {}]));
  const receiptIds = jes.map((j) => (/^checkrcpt:([0-9a-f-]{36})/.exec(String(j.source_reference || '')) || [])[1]).filter(Boolean);
  const evs = new Map((await inChunks(receiptIds, async (c) => { const { data, error } = await supabase.from('authorization_events').select('*').eq('event', 'executed').in('target_id', c); return error ? [] : data || []; })).map((e) => [e.target_id, e]));
  const rows = jes.map((j) => {
    const runId = (RUN_RE.exec(String(j.notes || '')) || [])[1] || null; const run = runId ? runs.get(runId) : null;
    const rid = (/^checkrcpt:([0-9a-f-]{36})/.exec(String(j.source_reference || '')) || [])[1];
    const auth = authorityOf(j, { run, approvedDetail: runId ? approved.get(runId) : null, event: rid ? evs.get(rid) : null });
    // The run item's evidence (Kat's basis and source) for an entry she prepared.
    const item = run && run.preview ? (run.preview.items || []).find((i) => (i.entries || []).some((e) => e.source_reference && e.source_reference === j.source_reference)) : null;
    const ev = (item && item.evidence) || {};
    const docs = [j.source_document_id ? { kind: 'library_document', id: j.source_document_id } : null, j.source_document_path ? { kind: 'document_path', path: j.source_document_path } : null,
      rid ? { kind: 'check_receipt', id: rid } : null, ev.invoice_id ? { kind: 'ap_invoice', id: ev.invoice_id } : null, ev.document_id ? { kind: 'document', id: ev.document_id } : null,
      ev.source ? { kind: 'source', text: String(ev.source).slice(0, 300) } : null, runId ? { kind: 'accounting_run', id: runId, url: `/ed.html?run=${runId}` } : null].filter(Boolean);
    const ls = (byJe.get(j.id) || []).sort((a, b) => a.line_number - b.line_number).map((l) => ({ account_number: l.chart_of_accounts && l.chart_of_accounts.account_number, account_name: l.chart_of_accounts && l.chart_of_accounts.account_name, debit_cents: Number(l.debit_cents || 0), credit_cents: Number(l.credit_cents || 0), memo: l.memo || null }));
    const links = corr.filter((c) => c.corrected_je_id === j.id || c.correcting_je_id === j.id).map((c) => ({ kind: c.kind, role: c.correcting_je_id === j.id ? 'corrects' : 'corrected_by', other_je_id: c.correcting_je_id === j.id ? c.corrected_je_id : c.correcting_je_id, reason: c.reason }));
    if (j.reverses_je_id) links.push({ kind: 'reversal', role: 'reverses', other_je_id: j.reverses_je_id });
    if (j.void_reversal_je_id) links.push({ kind: 'void', role: 'voided_by', other_je_id: j.void_reversal_je_id });
    return { journal_entry_id: j.id, reference: j.reference, posting_date: j.posting_date, status: j.status, description: j.description, source_module: j.source_module, source_reference: j.source_reference,
      amount_cents: Number(j.total_debits_cents || 0), lines: ls, explanation: SR.explanationOf(ev) || j.description, notes: j.notes || null, documents: docs, responsible: responsibleOf(j),
      authority: auth.kind, authority_id: auth.id, authority_label: auth.label, corrections: links, posted_at: j.posted_at };
  });
  return rows.filter((r) => (!authority || r.authority === authority) && (!persona || r.responsible.toLowerCase().startsWith(String(persona).toLowerCase())));
}

const CSV_COLS = ['posting_date', 'reference', 'status', 'description', 'explanation', 'amount', 'accounts', 'responsible', 'authority', 'authority_id', 'authority_label', 'documents', 'corrections', 'source_module', 'source_reference', 'journal_entry_id'];
function csv(rows) {
  const q = (v) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const out = [CSV_COLS.join(',')];
  for (const r of rows) out.push(CSV_COLS.map((k) => q(k === 'amount' ? (r.amount_cents / 100).toFixed(2)
    : k === 'accounts' ? r.lines.map((l) => `${l.account_number} ${l.debit_cents ? 'Dr' : 'Cr'} ${((l.debit_cents || l.credit_cents) / 100).toFixed(2)}`).join('; ')
      : k === 'documents' ? r.documents.map((d) => `${d.kind}:${d.id || d.path || d.text}`).join('; ')
        : k === 'corrections' ? r.corrections.map((c) => `${c.role} ${c.other_je_id}`).join('; ') : r[k])).join(','));
  return out.join('\r\n') + '\r\n';
}

// ---- the monthly journal entry review (part of the monthly financial package) ---------------
const AUTH_LABEL = { standing: 'Standing authority (AI employee)', owner_chat: 'Owner authorization (chat)', owner_email: 'Owner authorization (email)', owner_grant: 'Owner execution grant', in_app: 'Owner in-app approval', run: 'Approved run', module: 'Module postings (system controls)' };
const lastOf = (d) => { const [y, m] = String(d).slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

/** PURE: the review's exceptions from the register rows (no evidence, unusual, restricted accounts). */
function reviewExceptions(rows, { materiality_cents = 1000000, today = null } = {}) {
  const out = [];
  for (const r of rows) {
    if (r.status !== 'posted') continue;
    const manual = r.source_module === 'manual';
    const flags = SR.detectUnusual({ amount_cents: r.amount_cents, today: today || String(r.posted_at || '').slice(0, 10), manual, entries: [{ posting_date: r.posting_date, lines: r.lines }],
      accounts: Object.fromEntries(r.lines.map((l) => [l.account_number, { account_number: l.account_number, account_name: l.account_name, account_type: /^3/.test(String(l.account_number)) ? 'equity' : null }])),
      evidence: Object.fromEntries(r.documents.filter((d) => d.id).map((d) => [d.kind === 'library_document' ? 'document_id' : `${d.kind}_id`, d.id])) }, { materiality_cents, backdate_days: 45 });
    if (manual && !r.documents.length) flags.push({ code: 'no_document', route: 'review', text: 'manual entry with no supporting document' });
    if (flags.length) out.push({ reference: r.reference, posting_date: r.posting_date, amount_cents: r.amount_cents, authority: r.authority, responsible: r.responsible, flags: flags.map((f) => f.text) });
  }
  return out;
}

async function buildJournalReviewModel(supabase, { community_id, period_end }) {
  const pe = lastOf(period_end); const ps = `${pe.slice(0, 7)}-01`;
  const com = await must(supabase.from('communities').select('id, name, legal_name').eq('id', community_id).single(), 'community');
  const rows = await register(supabase, { community_id, from: ps, to: pe });
  const groups = {};
  for (const r of rows) { const g = (groups[r.authority] = groups[r.authority] || { authority: r.authority, label: AUTH_LABEL[r.authority] || r.authority, entries: 0, debits_cents: 0, by_responsible: {} }); g.entries++; g.debits_cents += r.amount_cents; g.by_responsible[r.responsible] = (g.by_responsible[r.responsible] || 0) + 1; }
  // Amanda's independent review notes for the month (cleared or escalated reviews of this association).
  let notes = [];
  try {
    const { data } = await supabase.from('objectives').select('title, status, subject_refs, closed_at, updated_at').like('subject_key', 'standing_review:%').eq('community_id', community_id).gte('updated_at', `${ps}T00:00:00Z`).lte('updated_at', `${pe}T23:59:59Z`).limit(200);
    notes = (data || []).map((o) => { const sr = (o.subject_refs || {}).standing_review || {}; return { title: o.title, state: sr.state || o.status, note: sr.note || null, reasons: (sr.reasons || []).map((x) => x.text) }; });
  } catch (_) { notes = []; }
  const posted = rows.filter((r) => r.status === 'posted');
  return { kind: 'journal_review', model_version: 'trusted.journal_review.v1', community: com, period: { period_start: ps, period_end: pe }, title: 'Journal Entry Review', subtitle: `Entries posted ${ps} to ${pe}`,
    prepared_by: 'Kat Reed (AI accounting manager)', reviewed_by: 'Amanda (AI community manager), exceptions only', columns: [], sections: [], notes: [], warnings: [],
    by_authority: Object.values(groups).sort((a, b) => b.entries - a.entries), totals: { entries: posted.length, voided: rows.length - posted.length, debits_cents: posted.reduce((t, r) => t + r.amount_cents, 0) },
    entries: rows, exceptions: reviewExceptions(rows, { today: new Date().toISOString().slice(0, 10) }), reviewer_notes: notes, generated_at: new Date().toISOString() };
}

function renderJournalReviewHtml(m) {
  const th = 'style="text-align:left;border-bottom:1px solid #999;padding:3px 6px"'; const td = 'style="padding:3px 6px;vertical-align:top;border-bottom:1px solid #eee"';
  const grp = m.by_authority.map((g) => `<tr><td ${td}>${esc(g.label)}</td><td ${td} style="text-align:right">${g.entries}</td><td ${td} style="text-align:right">${money(g.debits_cents)}</td><td ${td}>${esc(Object.entries(g.by_responsible).map(([k, v]) => `${k}: ${v}`).join('; '))}</td></tr>`).join('');
  const ent = m.entries.map((r) => `<tr><td ${td}>${esc(r.posting_date)}</td><td ${td}>${esc(r.reference)}${r.status === 'voided' ? ' (voided)' : ''}</td><td ${td}>${esc(r.explanation)}</td><td ${td}>${r.lines.map((l) => `${esc(l.account_number)} ${l.debit_cents ? 'Dr' : 'Cr'} ${money(l.debit_cents || l.credit_cents)}`).join('<br>')}</td><td ${td} style="text-align:right">${money(r.amount_cents)}</td><td ${td}>${esc(r.authority_label)}</td><td ${td}>${esc(r.documents.map((d) => d.kind.replace(/_/g, ' ')).join(', ') || 'none')}${r.corrections.length ? `<br>${esc(r.corrections.map((c) => c.role.replace(/_/g, ' ')).join(', '))}` : ''}</td></tr>`).join('');
  const exc = m.exceptions.length ? `<ul>${m.exceptions.map((x) => `<li>${esc(x.reference)} ${esc(x.posting_date)} ${money(x.amount_cents)} (${esc(x.responsible)}): ${esc(x.flags.join('; '))}</li>`).join('')}</ul>` : '<p>No exceptions.</p>';
  const rev = m.reviewer_notes.length ? `<ul>${m.reviewer_notes.map((n) => `<li>${esc(n.title)}: ${esc(n.state)}${n.note ? `, ${esc(n.note)}` : ''}</li>`).join('')}</ul>` : '<p>No independent reviews this month.</p>';
  return `<section class="tjr" style="font-family:Inter,Arial,sans-serif;font-size:11px"><h2 style="font-family:'Cormorant Garamond',serif">${esc(m.community.legal_name || m.community.name)}: ${esc(m.title)}</h2>
<p>${esc(m.subtitle)}. Prepared by ${esc(m.prepared_by)}; reviewed by ${esc(m.reviewed_by)}. ${m.totals.entries} posted entries, ${money(m.totals.debits_cents)} in debits${m.totals.voided ? `, ${m.totals.voided} voided` : ''}.</p>
<h3>By authority</h3><table style="border-collapse:collapse;width:100%"><tr><th ${th}>Authority</th><th ${th}>Entries</th><th ${th}>Debits</th><th ${th}>Responsible</th></tr>${grp}</table>
<h3>Exceptions</h3>${exc}<h3>Reviewer notes</h3>${rev}
<h3>Entries</h3><table style="border-collapse:collapse;width:100%"><tr><th ${th}>Date</th><th ${th}>Reference</th><th ${th}>Explanation</th><th ${th}>Accounts</th><th ${th}>Amount</th><th ${th}>Authority</th><th ${th}>Support / corrections</th></tr>${ent}</table></section>`;
}

function xlsxRows(m) {
  const out = [[m.community.legal_name || m.community.name], [m.title], [m.subtitle], []];
  out.push(['Authority', 'Entries', 'Debits']); for (const g of m.by_authority) out.push([g.label, g.entries, g.debits_cents / 100]);
  out.push([]); out.push(['Date', 'Reference', 'Explanation', 'Amount', 'Responsible', 'Authority', 'Documents']);
  for (const r of m.entries) out.push([r.posting_date, r.reference, r.explanation, r.amount_cents / 100, r.responsible, r.authority_label, r.documents.map((d) => d.kind).join(', ')]);
  out.push([]); out.push(['Exceptions']); for (const x of m.exceptions) out.push([x.reference, x.posting_date, x.flags.join('; '), x.amount_cents / 100]);
  return out;
}

module.exports = { centralDayWindow, register, csv, buildJournalReviewModel, renderJournalReviewHtml, xlsxRows, reviewExceptions, responsibleOf, authorityOf, ownerName, CSV_COLS, AUTH_LABEL };

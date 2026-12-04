// ============================================================================
// lib/banking/statement_intake.js  (Ed 2026-12-03: Kat's permanent bank-statement workflow)
// ----------------------------------------------------------------------------
// Ed: "Martha is sending bank statements directly to Kat ... For every statement received, Kat should: identify the
// association, bank account and statement period; file the original statement in the appropriate association's
// financial records; import the bank activity without duplicating existing transactions; update the bank statement
// coverage and outstanding accounting tasks; use the new information to complete bank reconciliations, resolve
// unidentified receipts and clear interest blockers where appropriate; reply to Martha confirming what was received
// and processed. Amanda should ensure this work is completed and follow up on any exceptions ... This should be Kat's
// permanent workflow whenever she receives bank statements."
//
// Scar (12/3): Martha's three statement emails reached kat@ and nothing was filed or imported. One went to Kat's
// document review (it "reviewed" a bank statement as financials), two to the answer engine (no tool for statements:
// "blocked, engineering item"), and the internal send gate then judged all three FYI ("no reply needed").
//
// Deterministic software does the routine work; Kat (AI) owns the exceptions. Event-driven: graph_ingest hands a
// statement delivery here after the message and its attachments are stored (no drafter answers it). Recovery for a
// missed or failed run: Amanda's oversight sweep and once after a start (pending()), bounded, messages since SINCE.
// Per message, under its own single-runner lease (migration 640):
//   1. files      the stored copies of the message's PDF / CSV attachments (email_attachments; never Graph)
//   2. identify   PDF: the existing extractor (lib/banking/extractors/bank_statement). CSV: the bank's activity export
//                 (lib/banking/extractors/activity_export), complete months only. Account: the last four digits on
//                 bank_accounts; where two accounts share them (a checking account and its ICS sweep) the full account
//                 number on that account's own earlier statements decides. Unknown, ambiguous, former client
//                 (lifecycle) or mismatched numbers are exceptions, never guesses.
//   3. file       the original into the association's financial records (library_documents, category bank_statement),
//                 deduplicated by file hash.
//   4. import     through the shared importer core (statement_versions.insertStatementVersion): the same file is a
//                 duplicate; the same statement again (same end date, same lines and balance) is a duplicate; a
//                 corrected statement supersedes; a shorter statement wholly inside the new one is superseded; lines
//                 already on an overlapping active statement are skipped, never duplicated (counted, an exception).
//   5. reconcile  the existing event (kat_events.afterStatementImported: Kat prepares the month's reconciliation and
//                 posts it under her standing authority when it ties; Positive Pay watch). Coverage is the statement
//                 imports themselves (Statement Tracker, interest review), so it updates with the import.
//   6. interest   the payment-history gate for the month after (monthly_runs.onBankReconciled when no reconciliation
//                 posted in this pass), then standing.afterPrepared on each prepared interest run: Kat's standing
//                 authority decides; nothing posts outside it. 2420 items are re-read with their candidates
//                 (interest_review.unidentified, read only; applied through the correction path).
//   7. reply      Kat answers the sender in the thread through the internal send gate (internal senders only),
//                 business identifiers only; ids go in the evidence.
//   8. track      one work request per message (owner Kat, accountable Amanda): confirmed when nothing is open,
//                 blocked with its exceptions otherwise; Amanda's sweep raises it when it stalls and re-runs this
//                 intake for it (amanda_manage), never the answer engine.
// ============================================================================
const crypto = require('crypto');

const SINCE = '2026-12-03T00:00:00Z';            // the recovery never reaches back before Ed's instruction
const LEASE_TTL = 1800;
const REFRESH_DAYS = 45;
const EVIDENCE_V = 4;                             // 2: the reply evidence names each import's account, file and balances; 3: one request per message, copies summarized; 4: the reply keeps to the email's association, findings carry evidence (12/3)
const INTERNAL = /@(bedrocktx\.com|bedrocktxai\.com)$/i;
const EAGLEWOOD_CODE = '1003';                    // never Eaglewood (archived; lifecycle also refuses it)
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const day = (d) => String(d || '').slice(0, 10);
const usd = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longDate = (d) => { const [y, m, dd] = day(d).split('-').map(Number); return y ? `${MONTHS[m - 1]} ${dd}, ${y}` : String(d || ''); };
const lastOfMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const nextDay = (d) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const centralToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);

function senderAllowed(email, env = process.env) {
  const s = String((email && email.sender_email) || '').toLowerCase();
  if (INTERNAL.test(s)) return { ok: true, internal: true };
  const doms = String(env.KAT_STATEMENT_SENDER_DOMAINS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const dom = s.split('@')[1] || '';
  return doms.includes(dom) ? { ok: true, internal: false } : { ok: false, internal: false };
}

/** PURE: the full account number a bank names its file with ("... - 765961.pdf", "Transactions-99765961-2026-12-03.csv"). */
function fileAccountNumber(name) {
  const n = String(name || '');
  let m = n.match(/^Transactions-(\d{4,17})-\d{4}-\d{2}-\d{2}/i);
  if (m) return m[1];
  m = n.match(/(?:^|[\s_-])(\d{4,17})(?:\s*\(\d+\))?\.pdf$/i);
  return m ? m[1] : null;
}
const kindOf = (name) => (/\.csv$/i.test(String(name || '')) ? 'csv' : /\.pdf$/i.test(String(name || '')) ? 'pdf' : null);

/**
 * PURE: is this message a bank-statement delivery to Kat? names: attachment file names; last4s: the last four digits
 * of every bank account on file. A PDF or CSV named with a known account number, or the message speaking of statements
 * with a PDF attached. Internal senders (and listed bank domains) only.
 */
function looksLikeStatementDelivery(email, { mailbox, katMailbox, names = [], last4s = new Set(), env = process.env } = {}) {
  if (!email || email.direction !== 'inbound') return false;
  if (String(mailbox || email.mailbox || '').toLowerCase() !== String(katMailbox || '').toLowerCase()) return false;
  if (!senderAllowed(email, env).ok) return false;
  const files = (names || []).filter((n) => kindOf(n));
  if (!files.length) return false;
  // Homeowner payment reports (Vantaca Pay payouts, NewFirst iRemit lockbox files) are not statements: payment file intake reads them.
  if (require('./payment_file_intake').onlyPaymentReports(names)) return false;
  const named = files.some((n) => { const a = fileAccountNumber(n); return a && last4s.has(a.slice(-4)); });
  const said = /\b(bank\s+)?statements?\b/i.test(`${email.subject || ''}\n${email.body_preview || ''}`);
  return named || (said && files.some((n) => kindOf(n) === 'pdf'));
}

async function knownLast4s(supabase) {
  const rows = await must(supabase.from('bank_accounts').select('account_last4').not('account_last4', 'is', null).limit(1000), 'bank accounts');
  return new Set(rows.map((r) => String(r.account_last4)));
}

/** The ingest-time check (graph_ingest): one small read of the account list. */
async function isStatementDelivery(supabase, email, { mailbox } = {}) {
  const katMailbox = require('../email/mailboxes').KAT_MAILBOX;
  const names = email.attachment_names || (email.extracted && email.extracted.attachment_names) || [];
  if (String(mailbox || email.mailbox || '').toLowerCase() !== String(katMailbox).toLowerCase()) return false;
  if (!(names || []).some((n) => kindOf(n))) return false;
  let last4s = new Set();
  try { last4s = await knownLast4s(supabase); } catch (e) { console.warn('[statement_intake] account list not read:', e.message); }
  return looksLikeStatementDelivery(email, { mailbox, katMailbox, names, last4s });
}

// ---- line identity -------------------------------------------------------------------------------------------
const normDesc = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
/** PURE: the identity of one bank line (date, signed amount, check number, description). */
const lineKey = (t) => `${day(t.posting_date)}|${Number(t.amount_cents)}|${String(t.check_number || '').replace(/\D/g, '')}|${normDesc(t.description)}`;
function multiset(lines) { const m = new Map(); for (const l of lines) { const k = lineKey(l); m.set(k, (m.get(k) || 0) + 1); } return m; }
/** PURE: is every line of `inner` (as a multiset) in `outer`? */
function containsAll(outer, inner) { const o = multiset(outer); for (const [k, n] of multiset(inner)) if ((o.get(k) || 0) < n) return false; return true; }
/** PURE: same lines exactly? */
function sameLines(a, b) { return a.length === b.length && containsAll(a, b); }
/** PURE: new lines minus those already present (multiset) -> { keep, skipped }. */
function withoutExisting(lines, existing) {
  const have = multiset(existing); const keep = []; let skipped = 0;
  for (const l of lines) { const k = lineKey(l); const n = have.get(k) || 0; if (n > 0) { have.set(k, n - 1); skipped++; } else keep.push(l); }
  return { keep, skipped };
}

/**
 * PURE: what to do with a statement against the account's active statements that overlap its period.
 * stmt: { period_start, period_end, ending_balance_cents, lines }; actives: [{ id, period_start, period_end, ending_balance_cents, lines }]
 * -> { action: 'duplicate', of } | { action: 'import', supersede: [ids], lines, skipped, partial: [ids] }
 */
function planImport(stmt, actives) {
  const same = actives.filter((a) => day(a.period_end) === day(stmt.period_end));
  for (const a of same) if (sameLines(a.lines, stmt.lines) && Number(a.ending_balance_cents) === Number(stmt.ending_balance_cents)) return { action: 'duplicate', of: a.id };
  const supersede = same.map((a) => a.id);   // a corrected statement for the same end date (statement_versions)
  const partial = []; let existing = [];
  for (const a of actives.filter((x) => day(x.period_end) !== day(stmt.period_end))) {
    const inside = day(a.period_start) >= day(stmt.period_start) && day(a.period_end) <= day(stmt.period_end);
    if (inside && containsAll(stmt.lines, a.lines)) { supersede.push(a.id); continue; }
    partial.push(a.id);
    existing = existing.concat(a.lines.filter((l) => day(l.posting_date) >= day(stmt.period_start) && day(l.posting_date) <= day(stmt.period_end)));
  }
  const { keep, skipped } = withoutExisting(stmt.lines, existing);
  return { action: 'import', supersede, lines: keep, skipped, partial };
}

// ---- account identity ----------------------------------------------------------------------------------------
const _strip = (s) => String(s || '').toLowerCase().replace(/\b(homeowners?|owners?|associations?|assoc|inc|incorporated|hoa|community|llc|ltd|co|the|of|at|and)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
/**
 * PURE: the account a statement belongs to. accounts: [{ id, community_id, account_last4, account_nickname,
 * community: { name, account_code }, prior_numbers: [full numbers on its own earlier statements] }].
 * -> { account, basis } | { error, candidates }
 */
function resolveAccount({ last4, fullNumber = null, kind = 'pdf', holder = '', fileName = '' }, accounts) {
  if (!last4) return { error: 'no account number could be read from the statement' };
  let c = accounts.filter((a) => String(a.account_last4 || '') === String(last4));
  if (!c.length) return { error: `no bank account ending ${last4} is set up`, candidates: [] };
  if (fullNumber) {
    const exact = c.filter((a) => (a.prior_numbers || []).includes(fullNumber));
    if (exact.length === 1) return { account: exact[0], basis: 'the full account number on its earlier statements' };
    const unproven = c.filter((a) => !(a.prior_numbers || []).length);
    if (!exact.length && !unproven.length) return { error: `account number ending ${last4} (${fullNumber.length} digits) matches no account's earlier statements (${[...new Set(c.flatMap((a) => a.prior_numbers))].map((n) => `...${n.slice(-6)}`).join(', ')}); not set up`, candidates: c.map((a) => a.id) };
    if (!exact.length) c = unproven;
    else c = exact;
  }
  if (c.length > 1) {
    const text = _strip(`${holder} ${fileName}`);
    const byName = c.filter((a) => { const t = _strip((a.community && a.community.name) || '').split(' ').filter(Boolean); return t.length && t.every((w) => text.includes(w)); });
    if (byName.length) c = byName;
  }
  if (c.length > 1) {
    const sweep = (a) => /sweep|\bics\b/i.test(a.account_nickname || '');
    const pick = c.filter((a) => (kind === 'csv' ? sweep(a) : !sweep(a)));
    if (pick.length) c = pick;
  }
  return c.length === 1 ? { account: c[0], basis: fullNumber ? 'the last four digits (no earlier statement names its full number)' : 'the last four digits' } : { error: `${c.length} accounts end in ${last4}; the statement does not say which`, candidates: c.map((a) => a.id) };
}

async function accountsWithHistory(supabase, last4) {
  const accts = await must(supabase.from('bank_accounts').select('id, community_id, management_company_id, account_last4, account_nickname, community:community_id(id, name, account_code)').eq('account_last4', last4).limit(20), 'accounts');
  for (const a of accts) {
    const prior = await must(supabase.from('bank_statement_imports').select('source_filename').eq('bank_account_id', a.id).order('statement_period_end', { ascending: false }).limit(24), 'prior statements');
    a.prior_numbers = [...new Set(prior.map((p) => fileAccountNumber(p.source_filename)).filter(Boolean))];
  }
  return accts;
}

// ---- storage, filing, import ---------------------------------------------------------------------------------
async function loadFiles(supabase, emailId) {
  const rows = await must(supabase.from('email_attachments').select('id, filename, mime, size_bytes, storage_path').eq('email_message_id', emailId).order('filename').limit(60), 'stored attachments');
  const out = [];
  for (const r of rows) {
    if (!kindOf(r.filename)) continue;
    const { data, error } = await supabase.storage.from('documents').download(r.storage_path);
    if (error || !data) { out.push({ ...r, error: `the stored copy could not be read${error ? ` (${error.message})` : ''}` }); continue; }
    const buffer = Buffer.from(await data.arrayBuffer());
    out.push({ ...r, buffer, sha: crypto.createHash('sha256').update(buffer).digest('hex'), kind: kindOf(r.filename) });
  }
  return out;
}

async function storeOriginal(supabase, { community_id, sha, filename, buffer, mime }) {
  const safe = String(filename || 'bank-statement').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const path = `bank-statements/${community_id}/${sha.slice(0, 12)}-${safe}`;
  const { error } = await supabase.storage.from('documents').upload(path, buffer, { contentType: mime || 'application/octet-stream', upsert: false });
  if (error && !/exist|duplicate/i.test(error.message)) throw new Error(`storing the original failed: ${error.message}`);
  return path;
}

/** File the original into the association's financial records, once per file hash. -> { id, existing } */
async function fileToRecords(supabase, { account, file, path, period_end, kind }) {
  const com = account.community || {};
  const found = await must(supabase.from('library_documents').select('id').eq('community_id', account.community_id).eq('category', 'bank_statement').eq('file_hash', file.sha).limit(1), 'filed statements');
  if (found.length) return { id: found[0].id, existing: true };
  const ym = day(period_end).slice(0, 7);
  const label = kind === 'csv' ? 'Bank Activity Export' : 'Bank Statement';
  const title = `${com.name || 'Association'} - ${label} - ${account.account_nickname || 'Account'} x${account.account_last4} - ${ym}`;
  const ins = await supabase.from('library_documents').insert({
    management_company_id: account.management_company_id || require('../company').BEDROCK_MGMT_CO_ID, community_id: account.community_id, category: 'bank_statement',
    period_label: ym, effective_date: day(period_end), status: 'current', title, file_name_original: file.filename,
    file_name_normalized: `${title}.${kind}`.replace(/\s+/g, ' '), file_path: path, file_hash: file.sha, file_size_bytes: file.buffer.length,
    created_by_mgmt_company: 'Bedrock', notes: `Received by Kat Reed (Accounting Manager) by email from ${file.sender || 'staff'}; filed by her statement intake. Association record.`,
  }).select('id').single();
  if (ins.error) {
    if (String(ins.error.code) === '23505') { const again = await must(supabase.from('library_documents').select('id').eq('community_id', account.community_id).eq('file_hash', file.sha).limit(1), 'filed statements'); if (again.length) return { id: again[0].id, existing: true }; }
    throw new Error(`filing failed: ${ins.error.message}`);
  }
  return { id: ins.data.id, existing: false };
}

async function activeOverlapping(supabase, bank_account_id, start, end) {
  const rows = await must(supabase.from('bank_statement_imports').select('id, statement_period_start, statement_period_end, ending_balance_cents, source_sha256').eq('bank_account_id', bank_account_id).eq('status', 'completed')
    .lte('statement_period_start', end).gte('statement_period_end', start).order('statement_period_end').limit(24), 'overlapping statements');
  const out = [];
  for (const r of rows) {
    const lines = await require('../db/fetch_all').fetchAllQuery(() => supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, description, check_number').eq('bank_statement_import_id', r.id));
    out.push({ id: r.id, period_start: r.statement_period_start || r.statement_period_end, period_end: r.statement_period_end, ending_balance_cents: r.ending_balance_cents, sha: r.source_sha256, lines });
  }
  return out;
}

/** One statement (or one month of an activity export) into the account's register. -> outcome */
async function importOne(supabase, { account, file, path, stmt, actor }) {
  const sameFile = await must(supabase.from('bank_statement_imports').select('id').eq('bank_account_id', account.id).eq('source_sha256', stmt.sha_key).eq('status', 'completed').limit(1), 'same file');
  if (sameFile.length) return { import_id: sameFile[0].id, duplicate: true, why: 'the same file is already imported', imported: 0, skipped: stmt.lines.length };
  const actives = await activeOverlapping(supabase, account.id, stmt.period_start, stmt.period_end);
  const plan = planImport(stmt, actives);
  if (plan.action === 'duplicate') return { import_id: plan.of, duplicate: true, why: 'this statement is already on file', imported: 0, skipped: stmt.lines.length };
  const warnings = [...(stmt.warnings || [])];
  if (plan.skipped) warnings.push(`${plan.skipped} line(s) already on an overlapping statement were not imported again (statement_intake).`);
  const ver = await require('./statement_versions').insertStatementVersion(supabase, {
    bank_account_id: account.id, period_end: stmt.period_end, actor, alsoSupersede: plan.supersede,
    txRows: plan.lines.map((t) => ({ posting_date: day(t.posting_date), amount_cents: Number(t.amount_cents), description: t.description || null, check_number: t.check_number || null, transaction_type: t.transaction_type || 'other', raw_extracted_text: null })),
    base: {
      management_company_id: account.management_company_id || require('../company').BEDROCK_MGMT_CO_ID, community_id: account.community_id, bank_account_id: account.id,
      statement_period_start: stmt.period_start, statement_period_end: stmt.period_end,
      beginning_balance_cents: stmt.beginning_balance_cents ?? null, ending_balance_cents: stmt.ending_balance_cents ?? null,
      total_deposits_cents: stmt.total_deposits_cents ?? null, total_withdrawals_cents: stmt.total_withdrawals_cents ?? null,
      total_fees_cents: stmt.total_fees_cents ?? null, total_interest_cents: stmt.total_interest_cents ?? null,
      source_filename: file.filename, source_storage_path: path, source_sha256: stmt.sha_key, source_file_size_bytes: file.buffer.length,
      source_file_mime: file.mime || (file.kind === 'csv' ? 'text/csv' : 'application/pdf'), extraction_raw: stmt.raw || null, extraction_warnings: warnings,
    },
  });
  return { import_id: ver.bsi.id, duplicate: false, imported: ver.transaction_count, skipped: plan.skipped, superseded: ver.superseded, partial_overlap: plan.partial };
}

// ---- reading one file into statements ------------------------------------------------------------------------
async function statementsOf(file, { today, deps = {} }) {
  if (file.kind === 'pdf') {
    const ex = await (deps.extract || require('./extractors/bank_statement').extract)(file.buffer, 'application/pdf', file.filename);
    const lines = (ex.transactions || []).filter((t) => t.posting_date && t.amount_cents != null);
    if (!ex.period_end || ex.ending_balance_cents == null) return { error: 'this file does not read as a bank statement (no statement period or ending balance)' };
    return { last4: String(ex.account_last4 || '').replace(/\D/g, '').slice(-4) || null, holder: ex.account_holder_name || '', statements: [{
      period_start: ex.period_start || `${day(ex.period_end).slice(0, 8)}01`, period_end: day(ex.period_end), beginning_balance_cents: ex.beginning_balance_cents, ending_balance_cents: ex.ending_balance_cents,
      total_deposits_cents: ex.total_deposits_cents, total_withdrawals_cents: ex.total_withdrawals_cents, total_fees_cents: ex.total_fees_cents, total_interest_cents: ex.total_interest_cents,
      lines, sha_key: file.sha, raw: ex, warnings: ex.warnings || [] }] };
  }
  const AE = require('./extractors/activity_export');
  const parsed = AE.parse(file.buffer);
  if (parsed.error) return { error: parsed.error };
  return { last4: parsed.account_number ? parsed.account_number.slice(-4) : null, fullNumber: parsed.account_number, holder: '', parsed };
}

// ---- the per-message pass ------------------------------------------------------------------------------------
async function claimLease(supabase, emailId, prefix = 'kat_statement_intake') {
  const holder = `statement_intake:${process.pid}:${crypto.randomUUID()}`;
  const job = `${prefix}:${emailId}`;
  const r = await supabase.rpc('scheduler_try_lease', { p_job: job, p_holder: holder, p_ttl_seconds: LEASE_TTL });
  if (r.error) throw new Error(`single-runner lease unavailable (migration 640): ${r.error.message}`);
  return r.data === true ? { job, holder } : null;
}

async function stamp(supabase, emailId, patch) {
  const { data, error } = await supabase.from('email_messages').select('extracted').eq('id', emailId).maybeSingle();
  if (error) { console.warn('[statement_intake] stamp read failed', JSON.stringify({ emailId, error: error.message })); return; }
  const cur = (data && data.extracted) || {};
  const up = await supabase.from('email_messages').update({ extracted: { ...cur, bank_statement_intake: { ...(cur.bank_statement_intake || {}), ...patch, at: new Date().toISOString() } }, ...(patch.status && patch.status !== 'running' ? { triage_status: 'handled', reviewed_by: 'kat (bank statement intake)', reviewed_at: new Date().toISOString() } : {}) }).eq('id', emailId);
  if (up.error) console.warn('[statement_intake] stamp write failed', JSON.stringify({ emailId, error: up.error.message }));
}

/**
 * Kat's whole pass over one message. -> summary { email_id, statements: [...], files: [...], exceptions: [...], communities: {...}, reply, request }
 * opts: { force, deps: { extract, now, handleInternal, skipReply } }
 */
async function processEmail(supabase, emailId, { force = false, deps = {} } = {}) {
  const email = await must(supabase.from('email_messages').select('*').eq('id', emailId).maybeSingle(), 'message');
  if (!email) return { email_id: emailId, status: 'skipped', reason: 'message not found' };
  const prev = (email.extracted || {}).bank_statement_intake;
  if (!force && prev && ['done', 'exceptions'].includes(prev.status)) return { email_id: emailId, status: 'skipped', reason: `already ${prev.status}` };
  const lease = deps.noLease ? { job: null } : await claimLease(supabase, emailId);
  if (!lease) return { email_id: emailId, status: 'skipped', reason: 'another runner is processing this message' };
  try {
    await stamp(supabase, emailId, { status: 'running' });
    // A re-run answers again only when the earlier reply was held (the gate re-checks it with today's evidence);
    // a reply that went out is never sent twice, and a first run always answers.
    const replyAgain = !force || !!(prev && prev.reply && ['review', 'deferred'].includes(prev.reply.action));
    const summary = await runPass(supabase, email, { ...deps, skipReply: deps.skipReply || !replyAgain, requestId: (prev && prev.request_id) || null });
    const status = summary.exceptions.length ? 'exceptions' : 'done';
    await stamp(supabase, emailId, { status, statements: summary.statements.map((s) => ({ community: s.community, account: s.account, last4: s.last4, period_end: s.period_end, library_document_id: s.library_document_id, import_id: s.import_id, imported: s.imported, skipped: s.skipped, duplicate: s.duplicate })),
      exceptions: summary.exceptions, ...(summary.reply ? { reply: { action: summary.reply.action, reasons: summary.reply.reasons } } : prev && prev.reply ? {} : { reply: null }), request_id: summary.request_id || null,
      evidence_v: EVIDENCE_V, community_ids: [...new Set(summary.statements.map((s) => s.community_id).filter(Boolean))], ...(force ? { refreshed_at: new Date().toISOString() } : {}) });
    console.log('[statement_intake] processed', JSON.stringify({ emailId, status, statements: summary.statements.length, exceptions: summary.exceptions.length, reply: summary.reply && summary.reply.action }));
    return { email_id: emailId, status, ...summary };
  } catch (e) {
    console.error('[statement_intake] failed', JSON.stringify({ emailId, error: e.message }));
    await stamp(supabase, emailId, { status: 'failed', error: short(e.message, 500) });
    try { await require('../team/held_replies').recordHeld(supabase, { email, persona: 'kat', kind: 'failed', reasons: [`bank statement intake failed: ${e.message}`] }); } catch (_) { /* logged above */ }
    return { email_id: emailId, status: 'failed', error: e.message };
  } finally {
    if (lease.job) { try { await supabase.rpc('scheduler_release_lease', { p_job: lease.job, p_holder: lease.holder }); } catch (_) { /* it expires */ } }
  }
}

async function runPass(supabase, email, deps) {
  const today = deps.today || centralToday(deps.now || new Date());
  const allowed = senderAllowed(email);
  const files = await loadFiles(supabase, email.id);
  const statements = []; const exceptions = []; const notes = []; const seenSha = new Set();
  const affected = new Map();   // community_id -> { name, months:Set, accounts:Set }
  const cycleEnds = { ...(deps.cycleEnds || {}) };   // community|YYYY-MM -> the bank's statement end date (from this message's PDFs)
  files.sort((x, y) => (x.kind === y.kind ? 0 : x.kind === 'pdf' ? -1 : 1));   // statements first: their cycle dates place the exports' months
  if (!allowed.ok) exceptions.push({ code: 'sender_not_accepted', owner: 'Kat', text: `Statements from ${email.sender_email} are not imported automatically (not a Bedrock or listed bank sender).` });
  for (const f of allowed.ok ? files : []) {
    f.sender = email.sender_name || email.sender_email;
    if (f.error) { exceptions.push({ code: 'file_unreadable', owner: 'Kat', file: f.filename, text: `${f.filename}: ${f.error}` }); continue; }
    if (seenSha.has(f.sha)) { statements.push({ file: f.filename, duplicate: true, copy_in_message: true, imported: 0, skipped: 0 }); continue; }
    seenSha.add(f.sha);
    let read;
    try { read = await statementsOf(f, { today, deps }); } catch (e) { exceptions.push({ code: 'file_unreadable', owner: 'Kat', file: f.filename, text: `${f.filename} could not be read: ${short(e.message, 200)}` }); continue; }
    if (read.error) { exceptions.push({ code: 'not_a_statement', owner: 'Kat', file: f.filename, text: `${f.filename}: ${read.error}` }); continue; }
    const fullNumber = read.fullNumber || fileAccountNumber(f.filename);
    if (read.last4 && fullNumber && fullNumber.slice(-4) !== read.last4) { exceptions.push({ code: 'account_number_mismatch', owner: 'Kat', file: f.filename, text: `${f.filename}: the file is named for account ...${fullNumber.slice(-4)} but the statement shows ...${read.last4}; not imported.` }); continue; }
    const last4 = read.last4 || (fullNumber ? fullNumber.slice(-4) : null);
    const cands = last4 ? await accountsWithHistory(supabase, last4) : [];
    const r = resolveAccount({ last4, fullNumber, kind: f.kind, holder: read.holder, fileName: f.filename }, cands);
    if (r.error) {
      const coms = [...new Set(cands.map((a) => (a.community && a.community.name) || null).filter(Boolean))];
      exceptions.push({ code: 'unknown_account', owner: 'Ed (bank account setup)', file: f.filename, last4, community: coms.length === 1 ? coms[0] : null,
        lookup: `bank accounts in trustEd ending ${last4 || '(unreadable)'}: ${cands.length ? cands.map((a) => `${(a.community && a.community.name) || 'association'} ${a.account_nickname}`).join('; ') : 'none set up'}; ${r.error}`,
        text: `${f.filename}: ${r.error}. Kept with the email; nothing imported.` });
      continue;
    }
    const account = r.account; const com = account.community || {};
    if (String(com.account_code) === EAGLEWOOD_CODE) { exceptions.push({ code: 'former_client', owner: 'Kat', file: f.filename, community: com.name, text: `${f.filename}: ${com.name} is not managed; not imported.` }); continue; }
    const life = await require('../community/lifecycle').canDo('financials', account.community_id);
    if (!life.allowed) { exceptions.push({ code: 'former_client', owner: 'Kat', file: f.filename, community: com.name, text: `${f.filename}: ${com.name}: ${life.reason}; not imported.` }); continue; }
    let stmts = read.statements;
    if (!stmts) {
      // An activity export: complete months only, starting after the account's latest statement.
      // The latest statement NOT built from this same file: a re-run (or the same export attached again) rebuilds the same
      // months and finds them on file, instead of seeing "nothing newer" and losing the record of what it imported.
      const ownPrefix = `bank-statements/${account.community_id}/${f.sha.slice(0, 12)}-`;
      const prior = (await must(supabase.from('bank_statement_imports').select('statement_period_end, ending_balance_cents, source_storage_path').eq('bank_account_id', account.id).eq('status', 'completed').order('statement_period_end', { ascending: false }).limit(24), 'latest statement'))
        .filter((p) => !String(p.source_storage_path || '').startsWith(ownPrefix));
      const months = require('./extractors/activity_export').months(read.parsed, { after: prior[0] ? day(prior[0].statement_period_end) : null, priorEnding: prior[0] ? prior[0].ending_balance_cents : null, today, cycleEnd: (ym) => cycleEnds[`${account.community_id}|${ym}`] || null });
      for (const n of months.notes) notes.push(`${f.filename}: ${n}`);
      for (const n of months.problems) exceptions.push({ code: 'export_incomplete', owner: 'Kat', file: f.filename, community: com.name, text: `${com.name} ${account.account_nickname} ...${account.account_last4}: ${n}.` });
      stmts = months.statements.map((m) => ({ ...m, sha_key: crypto.createHash('sha256').update(`${f.sha}|${m.period_start}|${m.period_end}`).digest('hex'), raw: { source: 'bank activity export (no bank statement issued for this account)', built_by: 'Kat statement intake', account_number_last4: account.account_last4, months: [m.period_start, m.period_end] } }));
      if (!stmts.length) { statements.push({ file: f.filename, community: com.name, account: account.account_nickname, last4: account.account_last4, no_complete_month: true, imported: 0, skipped: 0 }); continue; }
    }
    let path;
    try { path = await storeOriginal(supabase, { community_id: account.community_id, sha: f.sha, filename: f.filename, buffer: f.buffer, mime: f.mime }); }
    catch (e) { exceptions.push({ code: 'not_filed', owner: 'Kat', file: f.filename, community: com.name, text: `${f.filename}: ${e.message}` }); continue; }
    let doc = null;
    try { doc = await fileToRecords(supabase, { account, file: f, path, period_end: stmts[stmts.length - 1].period_end, kind: f.kind }); }
    catch (e) { exceptions.push({ code: 'not_filed', owner: 'Kat', file: f.filename, community: com.name, text: `${f.filename}: ${e.message}` }); }
    for (const st of stmts) {
      let out;
      try { out = await importOne(supabase, { account, file: f, path, stmt: st, actor: 'ai-team:kat (statement intake)' }); }
      catch (e) { exceptions.push({ code: 'not_imported', owner: 'Kat', file: f.filename, community: com.name, text: `${f.filename} (${st.period_end}): ${short(e.message, 300)}` }); continue; }
      if (out.skipped && !out.duplicate) exceptions.push({ code: 'overlap_lines_skipped', owner: 'Kat', file: f.filename, community: com.name, text: `${com.name} ${account.account_nickname} ...${account.account_last4}: ${out.skipped} line(s) through ${longDate(st.period_end)} were already on an overlapping statement and were not imported again; confirm the statement periods.` });
      const row = { file: f.filename, kind: f.kind, community_id: account.community_id, community: com.name, account_id: account.id, account: account.account_nickname, last4: account.account_last4, match_basis: r.basis,
        period_start: st.period_start, period_end: st.period_end, beginning_balance_cents: st.beginning_balance_cents ?? null, ending_balance_cents: st.ending_balance_cents, line_count: st.lines.length, library_document_id: doc ? doc.id : null, filed_existing: doc ? doc.existing : null, ...out };
      // The record is the proof (the send gate checks Kat's reply against it): period and balances as stored on the import.
      if (out.import_id) {
        const { data: rec, error: recErr } = await supabase.from('bank_statement_imports').select('statement_period_start, statement_period_end, beginning_balance_cents, ending_balance_cents, status, created_at').eq('id', out.import_id).maybeSingle();
        if (recErr) console.warn('[statement_intake] import read failed', JSON.stringify({ import_id: out.import_id, error: recErr.message }));
        if (rec) Object.assign(row, { period_start: day(rec.statement_period_start) || row.period_start, period_end: day(rec.statement_period_end) || row.period_end, beginning_balance_cents: rec.beginning_balance_cents, ending_balance_cents: rec.ending_balance_cents, import_status: rec.status, import_created_at: rec.created_at || null });
      }
      if (!out.duplicate) {
        try { row.kat = await (deps.afterStatementImported || require('./kat_events').afterStatementImported)(supabase, { bank_account_id: account.id, statement_period_end: st.period_end }); }
        catch (e) { row.kat = { error: e.message }; }
      }
      statements.push(row);
      if (f.kind === 'pdf') cycleEnds[`${account.community_id}|${day(st.period_end).slice(0, 7)}`] = day(st.period_end);
      const a = affected.get(account.community_id) || { name: com.name, months: new Set(), accounts: new Set() };
      a.months.add(day(st.period_end).slice(0, 7)); a.accounts.add(account.id); affected.set(account.community_id, a);
    }
  }
  if (!files.length) exceptions.push({ code: 'no_files', owner: 'Kat', text: 'No stored statement file was found on the message.' });
  const communities = {};
  for (const [cid, a] of affected) communities[cid] = await followThrough(supabase, cid, a, { statements, exceptions, deps, today });
  await markEarlier(supabase, email, statements).catch((e) => console.warn('[statement_intake] earlier-message check skipped:', e.message));
  const summary = { sender: email.sender_email, subject: email.subject, about: `${email.subject || ''}\n${email.body_preview || ''}`, received_at: email.received_at || null, attachments: files.map((f) => f.filename), statements, exceptions, notes, communities };
  summary.request_id = await track(supabase, email, summary, { requestId: deps.requestId || null }).catch((e) => { console.warn('[statement_intake] request not tracked:', e.message); return null; });
  summary.reply = deps.skipReply ? null : await reply(supabase, email, summary, deps);
  return summary;
}

/** Recs, coverage, 2420 and the interest gate for one association and the months its statements cover. */
async function followThrough(supabase, community_id, a, { statements, exceptions, deps }) {
  const out = { name: a.name, months: {} };
  const auto = await must(supabase.from('community_accounting_automation').select('settings, enabled').eq('community_id', community_id).eq('process', 'bank_reconciliation').maybeSingle(), 'bank automation');
  const katAccounts = ((auto && auto.enabled && auto.settings) || {}).bank_account_ids || [];
  const names = Object.fromEntries((await must(supabase.from('bank_accounts').select('id, account_nickname, account_last4').eq('community_id', community_id).limit(50), 'accounts')).map((x) => [x.id, `${x.account_nickname} ...${x.account_last4 || '----'}`]));
  for (const ym of [...a.months].sort()) {
    const pm = `${ym}-01`; const pe = lastOfMonth(ym);
    const m = { recs: [], missing_statements: [], interest: null, unidentified: [] };
    for (const ba of katAccounts) {
      const st = await must(supabase.from('bank_statement_imports').select('id').eq('bank_account_id', ba).eq('status', 'completed').gte('statement_period_end', pm).lte('statement_period_end', pe).limit(1), 'coverage');
      if (!st.length) { m.missing_statements.push({ account_id: ba, account: names[ba] || 'account' }); continue; }
      const runs = await must(supabase.from('accounting_runs').select('id, status, exceptions, result').eq('community_id', community_id).eq('process', 'bank_reconciliation').eq('subject_id', ba).eq('period_month', pm).neq('status', 'superseded').order('created_at', { ascending: false }).limit(1), 'rec run');
      const recs = await must(supabase.from('bank_reconciliations').select('id, status, difference_cents').eq('bank_account_id', ba).eq('period_end', pe).neq('status', 'voided').limit(3), 'reconciliation');
      const run = runs[0] || null;
      const blocking = run ? (run.exceptions || []).filter((e) => e && e.severity === 'blocking') : [];
      // A posted run is not a finished reconciliation: the record must say reconciled and tie to the cent.
      const recRow = recs[0] || null;
      const difference = recRow ? Number(recRow.difference_cents || 0) : null;
      const unbalanced = !!recRow && (recRow.status === 'unbalanced' || difference !== 0);
      const openItems = run ? (run.exceptions || []).filter((e) => e && e.severity === 'open').length : 0;
      m.recs.push({ account_id: ba, account: names[ba] || 'account', run_id: run ? run.id : null, run_status: run ? run.status : 'not_prepared', reconciliation_ids: recs.map((r) => r.id),
        rec_status: recRow ? recRow.status : null, difference_cents: difference, unbalanced, open_items: openItems,
        reconciled: !!(run && run.status === 'posted' && recRow && recRow.status === 'reconciled' && !unbalanced), blocking: blocking.map((e) => ({ code: e.code, text: short(e.text, 300) })) });
    }
    for (const r of m.recs.filter((x) => x.unbalanced)) exceptions.push({ code: 'reconciliation_unbalanced', owner: 'Kat', community: a.name, account_id: r.account_id, reconciliation_id: r.reconciliation_ids[0] || null,
      text: `${a.name} ${r.account}, ${longDate(pe)}: the reconciliation is out of balance by ${usd(Math.abs(r.difference_cents))}; Kat resolves the difference.` });
    for (const r of m.recs.filter((x) => !x.reconciled && !x.unbalanced && statements.some((s) => s.account_id === x.account_id && !s.duplicate))) exceptions.push({ code: 'reconciliation_open', owner: 'Kat', community: a.name, text: `${a.name} ${r.account}, ${longDate(pe)}: reconciliation ${r.run_status === 'not_prepared' ? 'not prepared' : r.run_status === 'posted' ? `posted with ${r.open_items} open item(s)${r.rec_status ? `, record ${r.rec_status}` : ''}` : `is ${r.run_status}`}${r.blocking.length ? ` (${r.blocking.map((b) => b.code).join(', ')})` : ''}.` });
    if (m.missing_statements.length && m.recs.length) for (const x of m.missing_statements) exceptions.push({ code: 'statement_missing', owner: 'Kat (from the bank via Martha)', community: a.name, lookup: `completed statements on file for ${a.name} ${x.account} with a period ending in ${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}: none`, text: `${a.name} ${x.account}: no statement on file for ${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}.` });
    // 2420: re-read, read only (applied through the correction path with evidence).
    try { m.unidentified = await (deps.unidentified || require('../accounting/interest_review').unidentified)(supabase, community_id); } catch (e) { m.unidentified = [{ error: e.message }]; }
    // Interest for the month after: the same gate; Kat's standing authority decides what posts.
    try { m.interest = await interestAfter(supabase, community_id, pe, { postedHere: m.recs.some((r) => r.reconciled), deps }); } catch (e) { m.interest = { error: e.message }; }
    out.months[ym] = m;
  }
  return out;
}

async function interestAfter(supabase, community_id, period_end, { postedHere, deps }) {
  const M = require('../accounting/monthly_runs');
  const run_date = nextDay(period_end);
  const wake = postedHere ? null : await (deps.onBankReconciled || M.onBankReconciled)(supabase, { community_id, period_end, by: M.KAT_EVENT });
  const runs = await must(supabase.from('accounting_runs').select('id, status, exceptions, run_date, result').eq('community_id', community_id).eq('process', 'interest').eq('run_date', run_date).in('status', ['prepared', 'held', 'approved', 'posted', 'failed']).order('created_at', { ascending: false }).limit(1), 'interest run');
  const run = runs[0] || null;
  const blocking = run ? (run.exceptions || []).filter((e) => e && e.severity === 'blocking').map((e) => e.code) : [];
  let standing = null;
  if (run && run.status === 'prepared' && !blocking.length) standing = await (deps.afterPrepared || require('../authorization/standing').afterPrepared)(supabase, run, { evidence: { explanation: `Bank statements for ${period_end} received and reconciled`, source: 'kat_statement_intake' } });
  const after = run ? (await must(supabase.from('accounting_runs').select('id, status, result').eq('id', run.id).limit(1), 'interest run after'))[0] : null;
  return { run_date, wake, run_id: run ? run.id : null, status: after ? after.status : 'none', blocking, standing: standing ? standing.decision : null, result: after && after.status === 'posted' ? after.result : null };
}

// ---- Amanda's tracking ---------------------------------------------------------------------------------------
/** A statement already recorded by an EARLIER statement message (the sender attached a copy again) is marked, so Kat's
 *  reply summarizes it in one line instead of reporting that association's work a second time. Bounded. */
async function markEarlier(supabase, email, statements) {
  const ids = new Set(statements.filter((s) => s.import_id && s.duplicate).map((s) => s.import_id));
  if (!ids.size || !email.received_at) return;
  const earlier = await must(supabase.from('email_messages').select('id, extracted').eq('mailbox', email.mailbox).eq('direction', 'inbound').gte('received_at', SINCE).lt('received_at', email.received_at).neq('id', email.id).order('received_at', { ascending: false }).limit(50), 'earlier statement messages');
  const seen = new Set();
  for (const m of earlier) for (const x of (((m.extracted || {}).bank_statement_intake || {}).statements || [])) if (x.import_id) seen.add(x.import_id);
  for (const s of statements) if (s.import_id && ids.has(s.import_id) && seen.has(s.import_id)) s.from_earlier_message = true;
}

/** ONE request per statement message: the one the message recorded, else the oldest opened for it; any other is closed
 *  as its duplicate (12/3: a re-run after the original was resolved opened a second LOPF request). */
async function canonicalRequest(supabase, email, requestId) {
  const all = await must(supabase.from('objectives').select('id, status, created_at, subject_refs').eq('subject_refs->bank_statements->>email_id', email.id).order('created_at', { ascending: true }).limit(10), 'requests for the message');
  const keep = (requestId && all.find((o) => o.id === requestId && !(o.subject_refs || {}).duplicate_of)) || all.find((o) => !(o.subject_refs || {}).duplicate_of) || null;
  if (!keep) return null;
  const keepOldest = all.find((o) => !(o.subject_refs || {}).duplicate_of);
  const canonical = keepOldest && keepOldest.created_at < keep.created_at ? keepOldest : keep;
  for (const o of all.filter((x) => x.id !== canonical.id && !(x.subject_refs || {}).duplicate_of)) {
    const now = new Date().toISOString();
    const note = `Duplicate of request ${canonical.id}: the same statement email ("${short(email.subject, 80)}") was opened twice when Kat's intake re-ran after the original was resolved. The original carries the record; nothing else changed.`;
    const { error } = await supabase.from('objectives').update({ status: 'resolved', closed_at: now, closed_reason: short(note, 500), last_activity_at: now, subject_refs: { ...(o.subject_refs || {}), duplicate_of: canonical.id } }).eq('id', o.id);
    if (error) { console.warn('[statement_intake] duplicate request not closed', JSON.stringify({ id: o.id, error: error.message })); continue; }
    const { error: evErr } = await supabase.from('objective_events').insert({ objective_id: o.id, actor: 'kat', kind: 'closed', summary: short(note, 500) });
    if (evErr) console.warn('[statement_intake] duplicate note not recorded', JSON.stringify({ id: o.id, error: evErr.message }));
    console.log('[statement_intake] duplicate request closed', JSON.stringify({ id: o.id, duplicate_of: canonical.id }));
  }
  const { data, error } = await supabase.from('objectives').select('*').eq('id', canonical.id).maybeSingle();
  if (error) throw new Error(`request: ${error.message}`);
  return data;
}

async function track(supabase, email, summary, { requestId = null } = {}) {
  const WR = require('../team/work_requests');
  let o = await canonicalRequest(supabase, email, requestId);
  if (!o) { const found = await WR.openRequestForEmail(supabase, email, 'kat'); o = found && found.objective; }
  if (!o) {
    const opened = await WR.openRequest(supabase, { owner: 'kat', requester: { name: email.sender_name || null, email: email.sender_email }, thread: email, community: null,
      summary: `Bank statements received from ${email.sender_name || email.sender_email}: file, import, reconcile and confirm` });
    if (opened.error) throw new Error(opened.error);
    o = opened.objective;
  }
  const imports = summary.statements.filter((s) => s.import_id).map((s) => s.import_id);
  const runIds = Object.values(summary.communities).flatMap((c) => Object.values(c.months).flatMap((m) => m.recs.map((r) => r.run_id).concat(m.interest && m.interest.run_id ? [m.interest.run_id] : []))).filter(Boolean);
  await WR.linkRecords(supabase, o.id, { bank_statement_import_ids: imports, library_document_ids: summary.statements.map((s) => s.library_document_id).filter(Boolean), accounting_run_ids: runIds });
  const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
  await supabase.from('objectives').update({ subject_refs: { ...((cur && cur.subject_refs) || {}), bank_statements: { email_id: email.id, at: new Date().toISOString(), exceptions: summary.exceptions } } }).eq('id', o.id);
  const state = WR.requestOf((await must(supabase.from('objectives').select('id, subject_refs').eq('id', o.id).limit(1), 'request'))[0]).state;
  if (!summary.exceptions.length) {
    for (const to of ['executed', 'verified', 'confirmed']) {
      const t = await WR.transition(supabase, o.id, to, { actor: 'kat', detail: to === 'confirmed' ? 'statements filed, imported and reconciled; nothing open' : `bank statement intake: ${to}` });
      if (!t.ok && !t.unchanged) { console.warn('[statement_intake] request transition', JSON.stringify({ id: o.id, to, error: t.error })); break; }
    }
  } else {
    const blocker = { what: short(summary.exceptions.map((e) => e.text).join(' | '), 900), why: 'open items after the statement intake', needs: short([...new Set(summary.exceptions.map((e) => e.owner))].join('; '), 200) };
    const t = state === 'blocked' ? { ok: true, unchanged: true } : await WR.transition(supabase, o.id, 'blocked', { actor: 'kat', blocker, detail: `${summary.exceptions.length} open item(s)` });
    if (t.ok && (t.unchanged || state === 'blocked')) {
      const { data: c2 } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
      const req = WR.requestOf(c2);
      if (req) await supabase.from('objectives').update({ subject_refs: { ...c2.subject_refs, request: { ...req, blocker } }, next_action: short(`Blocked: ${blocker.needs}`, 500), next_action_due: WR.dueFor('blocked'), last_activity_at: new Date().toISOString() }).eq('id', o.id);
    }
  }
  return o.id;
}

// ---- Kat's reply ---------------------------------------------------------------------------------------------
// "Lakes of Pine Forest" -> lopf and lpf (people write both).
const initials = (name) => { const w = String(name || '').split(/\s+/).filter(Boolean); return [w, w.filter((x) => !/^(of|at|the|and)$/i.test(x))].map((l) => l.map((x) => x[0]).join('').toLowerCase()); };
/** PURE: does a file name carry an association's name? */
function fileNames(file, community) { const t = _strip(file); const w = _strip(community).split(' ').filter(Boolean); return w.length > 0 && w.every((x) => t.includes(x)); }
/** PURE: the association(s) the email is about: named in its subject or first lines (full name or initials, e.g. LOPF);
 *  else those it delivered new statements for; null = all (nothing to tell them apart). */
function aboutCommunities(summary) {
  const names = [...new Set([...summary.statements.map((s) => s.community), ...summary.exceptions.map((e) => e.community)].filter(Boolean))];
  if (names.length < 2) return null;
  const text = String(summary.about || summary.subject || '').toLowerCase();
  const words = new Set(text.split(/[^a-z0-9]+/).filter(Boolean));
  const named = names.filter((n) => text.includes(n.toLowerCase()) || initials(n).some((i) => i.length >= 3 && words.has(i)));
  if (named.length) return new Set(named);
  const fresh = names.filter((n) => summary.statements.some((s) => s.community === n && s.import_id && !s.from_earlier_message && !s.duplicate));
  return fresh.length && fresh.length < names.length ? new Set(fresh) : null;
}
/** PURE: one sentence naming the attachments that belong to other associations (or to none yet) and where they went. */
function otherAttachments(summary, { inP, excCom, everything }) {
  const where = new Map();   // file -> description
  for (const s of everything) if (s.file && !inP(s.community) && !where.has(s.file)) where.set(s.file, `${s.community}, ${s.from_earlier_message ? 'already on file from your earlier email' : s.library_document_id ? `filed to ${s.community}'s financial records` : 'kept with your email'}`);
  for (const e of summary.exceptions) {
    if (!e.file || where.has(e.file)) continue;
    const c = excCom(e);
    if (c && inP(c)) continue;
    if (!c && !everything.length) continue;
    where.set(e.file, c ? `${c}, kept with your email and not imported` : `not matched to an account yet, kept with your email${e.code === 'unknown_account' ? '; setting it up goes to Ed' : ''}`);
  }
  for (const s of everything) if (s.file && inP(s.community)) where.delete(s.file);
  if (!where.size) return null;
  return `Your email also had files for other associations: ${[...where].map(([f, d]) => `${f} (${d})`).join('; ')}.`;
}

/** PURE: Kat's reply (business identifiers only) and the evidence lines (record ids) behind it. */
function composeReply(summary, { firstName = '' } = {}) {
  const everything = summary.statements.filter((s) => s.account && s.period_end);
  const P = aboutCommunities(summary);
  const inP = (c) => !P || P.has(c);
  const known = [...new Set([...summary.statements.map((x) => x.community), ...summary.exceptions.map((x) => x.community)].filter(Boolean))];
  const excCom = (e) => e.community || known.find((c) => String(e.text || '').startsWith(`${c} `)) || (e.file && known.find((c) => fileNames(e.file, c))) || null;
  const all = everything.filter((s) => inP(s.community));
  // An association whose statements in this email were all copies of what an earlier email delivered is summarized in
  // one line (its work was reported on that email), unless the whole email is copies.
  const comsAll = [...new Set(all.map((s) => s.community))];
  const copiesOnly = new Set(comsAll.filter((c) => all.filter((s) => s.community === c).every((s) => s.from_earlier_message)));
  if (copiesOnly.size === comsAll.length) copiesOnly.clear();
  const real = all.filter((s) => !copiesOnly.has(s.community));
  const lines = [];
  const byCom = {};
  for (const s of real) (byCom[s.community] = byCom[s.community] || []).push(s);
  for (const [com, list] of Object.entries(byCom)) {
    lines.push(com);
    for (const s of list) {
      // On a re-run the email's OWN imports come back as duplicates: they were imported from this email (recorded after it
      // arrived, and no earlier email delivered them). "Already on file" is only for a genuine repeat.
      const own = s.duplicate && !s.from_earlier_message && s.import_created_at && summary.received_at && Date.parse(s.import_created_at) >= Date.parse(summary.received_at);
      const n = Number(s.line_count != null ? s.line_count : s.skipped || 0);
      const what = own ? `imported from this email: ${n} line${n === 1 ? '' : 's'}` : s.duplicate ? `already on file${s.from_earlier_message ? ' from your earlier email' : ''}, so nothing was imported twice` : `${s.imported} transaction${s.imported === 1 ? '' : 's'} added to the bank register${s.skipped ? ` (${s.skipped} already on file were not added again)` : ''}`;
      lines.push(`- ${s.account} (account ending ${s.last4}), ${longDate(s.period_start)} to ${longDate(s.period_end)}, ending balance ${usd(s.ending_balance_cents)}: saved to the association's financial records; ${what}.`);
    }
    const c = Object.values(summary.communities).find((x) => x.name === com);
    for (const [ym, m] of Object.entries((c && c.months) || {})) {
      const done = m.recs.filter((r) => r.reconciled).map((r) => r.account);
      const open = m.recs.filter((r) => !r.reconciled).map((r) => r.account);
      if (done.length) lines.push(`- Reconciliation for ${MONTHS[Number(ym.slice(5)) - 1]} complete: ${done.join('; ')}.`);
      if (open.length) lines.push(`- Reconciliation for ${MONTHS[Number(ym.slice(5)) - 1]} still open, I am working it: ${open.join('; ')}.`);
    }
    lines.push('');
  }
  const copies = summary.statements.filter((s) => s.copy_in_message).length;
  const noMonth = summary.statements.filter((s) => s.no_complete_month);
  const aboutCopies = (e) => [...copiesOnly].some((c) => (e.community || '') === c || String(e.text || '').startsWith(`${c} `));
  const mine = (e) => { const c = excCom(e); return c ? inP(c) : !e.file || !P; };
  const open = summary.exceptions.filter((e) => !['reconciliation_open', 'reconciliation_unbalanced'].includes(e.code) && !aboutCopies(e) && mine(e));
  const tail = [];
  const others = otherAttachments(summary, { inP, excCom, everything });
  if (others) tail.push(others);
  if (copiesOnly.size) tail.push(`Your email also had copies of statements you sent earlier for ${[...copiesOnly].join(' and ')}; those were already on file, so nothing was imported twice.`);
  if (copies) tail.push(`${copies} attachment${copies === 1 ? ' was a copy' : 's were copies'} of another file in your email, so I used each file once.`);
  for (const s of noMonth) tail.push(`${s.file} has no complete month that is not already on file; anything newer comes in with that month's statement.`);
  const plain = (e) => (e.code === 'unknown_account' ? `${e.file}: ${e.last4 ? `the account ending ${e.last4}` : 'this account'} is not set up in our records yet, so I kept the file with your email and did not import it. Setting it up goes to Ed.`
    : e.text.replace(/\s*Kept with the email; nothing imported\./, ' I kept it with your email and did not import it.'));
  if (open.length) { tail.push('What is still open:'); for (const e of open.slice(0, 12)) tail.push(`- ${plain(e)}`); }
  const name = firstName ? `Hi ${firstName},` : 'Hello,';
  const body = [name, '', real.length ? 'Thank you, I received the bank statements. Here is what I did with them:' : 'Thank you for sending these over.', '', ...lines, ...tail, ...(tail.length ? [''] : []),
    open.some((e) => e.code === 'statement_missing') ? 'If you can get the missing statements from the bank, please send them over and I will take it from there.' : 'Nothing else is needed from you.', '', 'Kat'].join('\n').replace(/\n{3,}/g, '\n\n');
  const evidence = [
    ...everything.filter((s) => s.library_document_id).map((s) => `- filed: bank statement document ${s.library_document_id} (${s.community} ${s.account} ...${s.last4}, period end ${s.period_end})`),
    ...(summary.attachments && summary.attachments.length ? [`- attachments on the message being answered (${summary.attachments.length}): ${summary.attachments.join('; ')}`] : []),
    ...everything.filter((s) => s.import_id).map((s) => `- recorded: bank statement import ${s.import_id} status ${s.import_status || 'completed'}: ${s.community} ${s.account} account ending ${s.last4}, from attachment ${s.file}, period ${day(s.period_start)} to ${day(s.period_end)}, beginning balance ${s.beginning_balance_cents == null ? 'not stated' : usd(s.beginning_balance_cents)}, ending balance ${s.ending_balance_cents == null ? 'not stated' : usd(s.ending_balance_cents)}; ${s.imported || 0} lines imported, ${s.skipped || 0} already on file${s.from_earlier_message ? ' (a copy of a statement an earlier email delivered)' : s.duplicate ? ' (this statement was already on file)' : ''}`),
    ...Object.values(summary.communities).flatMap((c) => Object.entries(c.months).flatMap(([ym, m]) => m.recs.map((r) => `- ${r.reconciled ? 'reconciled' : r.unbalanced ? `reconciliation out of balance by ${usd(Math.abs(r.difference_cents))}` : `reconciliation ${r.run_status}${r.rec_status ? ` (record ${r.rec_status}, ${r.open_items} open item(s))` : ''}`}: run ${r.run_id || 'none'} ${c.name} ${r.account} ${ym}${r.reconciliation_ids.length ? ` record ${r.reconciliation_ids[0]}` : ''}`))),
    ...summary.exceptions.map((e) => `- checked (${e.code}${e.community ? `, ${e.community}` : ''}): ${e.lookup ? `${e.lookup}. ` : ''}${e.text}`),
  ].join('\n');
  return { body, evidence };
}

async function reply(supabase, email, summary, deps = {}) {
  if (!INTERNAL.test(String(email.sender_email || ''))) return { action: 'skipped', reasons: ['the sender is outside Bedrock; no reply'] };
  if (email.classification !== 'internal') return { action: 'skipped', reasons: [`message classified ${email.classification}; the internal send gate answers internal mail only`] };
  const { body, evidence } = composeReply(summary, { firstName: String(email.sender_name || '').split(/\s+/)[0] || '' });
  let r;
  try {
    r = await (deps.handleInternal || require('../amanda/internal_replies').handleInternal)({ supabase, inbound: email, draft: { body, persona: 'kat', careful: false, cc: [], work_report: true, evidence }, claimSuffix: 'bank_statements' });
  } catch (e) { return { action: 'failed', reasons: [e.message] }; }
  // Held again: the Draft Queue keeps ONE reply per message (held_replies.queueForApproval), so Kat's staged reply is
  // brought up to today's text and reasons instead of a person approving an out-of-date one.
  if (r && r.action === 'review') {
    const { error: upErr } = await supabase.from('outbound_email_drafts').update({ body_text: body, draft_reason: short(`Needs approval before it is sent: ${(r.reasons || []).join('; ') || 'held by the send check'}. Prepared by Kat; review, edit or discard.`, 2000), updated_at: new Date().toISOString() })
      .eq('source_email_ref', String(email.id)).eq('status', 'draft').eq('persona', 'kat');
    if (upErr) console.warn('[statement_intake] held reply not refreshed', JSON.stringify({ emailId: email.id, error: upErr.message }));
  }
  return r;
}

// ---- a balance confirmation on a statement thread ------------------------------------------------------------
// Ed 12/3: teammates resolve their own held work. When the sender of a statement email replies in that thread with an
// amount that is EXACTLY the ending balance of one statement that email delivered (Martha: "41,710.19"), Kat notes the
// confirmation on that statement (an audit event under her own identity) and answers from the record, through the
// same send gate. Anything else (no amount, no match, more than one match) is left to her normal path.
const MONEY = /\$?\s?\b(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})\b/g;
function amountsIn(text) { const out = []; for (const m of String(text || '').matchAll(MONEY)) out.push(Number(m[1].replace(/,/g, '')) * 100 + Number(m[2])); return [...new Set(out)]; }

/** -> null, or { import, account, community, statementEmail, amount_cents } when the message confirms exactly one balance. */
async function balanceConfirmation(supabase, email, { mailbox } = {}) {
  const katMailbox = require('../email/mailboxes').KAT_MAILBOX;
  if (String(mailbox || email.mailbox || '').toLowerCase() !== String(katMailbox).toLowerCase() || email.direction !== 'inbound' || email.has_attachments) return null;
  if (!INTERNAL.test(String(email.sender_email || '')) || !email.conversation_id) return null;
  const amounts = amountsIn(`${email.body_preview || ''}\n${String(email.body_full || '').slice(0, 2000)}`);
  if (!amounts.length || amounts.length > 3) return null;
  const msgs = await must(supabase.from('email_messages').select('id, subject, received_at, sender_email, extracted').eq('conversation_id', email.conversation_id).eq('direction', 'inbound').neq('id', email.id || '00000000-0000-0000-0000-000000000000').order('received_at', { ascending: false }).limit(10), 'statement thread');
  const stmtMsgs = msgs.filter((m) => { const bi = (m.extracted || {}).bank_statement_intake; return bi && ['done', 'exceptions'].includes(bi.status) && String(m.sender_email || '').toLowerCase() === String(email.sender_email || '').toLowerCase(); });
  const importIds = [...new Set(stmtMsgs.flatMap((m) => ((m.extracted.bank_statement_intake.statements) || []).map((s) => s.import_id).filter(Boolean)))];
  if (!importIds.length) return null;
  const imports = await must(supabase.from('bank_statement_imports').select('id, community_id, bank_account_id, statement_period_start, statement_period_end, ending_balance_cents, status').in('id', importIds).eq('status', 'completed').limit(50), 'thread statements');
  const hits = imports.filter((i) => amounts.includes(Number(i.ending_balance_cents)));
  if (hits.length !== 1) return null;
  const imp = hits[0];
  const acct = (await must(supabase.from('bank_accounts').select('id, account_nickname, account_last4, community:community_id(id, name)').eq('id', imp.bank_account_id).limit(1), 'account'))[0] || {};
  return { import: imp, account: acct, community: (acct.community || {}).name || '', statementEmail: stmtMsgs.find((m) => (m.extracted.bank_statement_intake.statements || []).some((s) => s.import_id === imp.id)), amount_cents: Number(imp.ending_balance_cents) };
}

async function recordConfirmation(supabase, email, hit) {
  const A = require('../audit/record_event');
  const who = email.sender_name || email.sender_email;
  const row = A.buildAiAuditEvent({ actor_persona: 'kat', actor_name: 'Kat Reed (AI accounting manager)', authority_class: 'bank_statement_intake', route: 'lib/banking/statement_intake', record_ownership: 'workpaper',
    community_id: hit.import.community_id, entity_type: 'bank_statement_import', entity_id: hit.import.id, action: 'ending_balance_confirmed', field: 'ending_balance_cents',
    previous_value: null, new_value: { amount_cents: hit.amount_cents, confirmed_by: email.sender_email, confirmed_at: email.received_at || null },
    reason: `${who} confirmed by email that the ${hit.community} ${hit.account.account_nickname} (account ending ${hit.account.account_last4}) statement for the period ending ${longDate(hit.import.statement_period_end)} ends at ${usd(hit.amount_cents)}; it matches the imported statement.`,
    evidence: { source_message_id: email.id, statement_message_id: hit.statementEmail ? hit.statementEmail.id : null, bank_statement_import_id: hit.import.id },
    idempotency_key: `stmt_balance_confirm:${email.id}:${hit.import.id}` });
  const ins = await supabase.from('audit_events').insert(row).select('id').single();
  if (!ins.error) return ins.data.id;
  if (String(ins.error.code) === '23505') { const again = await must(supabase.from('audit_events').select('id').eq('idempotency_key', row.idempotency_key).limit(1), 'audit event'); if (again[0]) return again[0].id; }
  throw new Error(`the confirmation was not recorded: ${ins.error.message}`);
}

/** Kat's answer to a balance confirmation (see above). -> { email_id, status, import_id?, audit_id?, reply? } */
async function confirmBalance(supabase, emailId, { deps = {} } = {}) {
  const email = await must(supabase.from('email_messages').select('*').eq('id', emailId).maybeSingle(), 'message');
  if (!email) return { email_id: emailId, status: 'skipped', reason: 'message not found' };
  const prev = (email.extracted || {}).bank_statement_followup;
  if (prev && ['done', 'no_match'].includes(prev.status) && !(prev.reply && prev.reply.action === 'deferred')) return { email_id: emailId, status: 'skipped', reason: `already ${prev.status}` };
  const lease = deps.noLease ? { job: null } : await claimLease(supabase, emailId, 'kat_statement_followup');
  if (!lease) return { email_id: emailId, status: 'skipped', reason: 'another runner is processing this message' };
  const mark = async (patch) => {
    const { data, error } = await supabase.from('email_messages').select('extracted').eq('id', emailId).maybeSingle();
    if (error) { console.warn('[statement_intake] follow-up stamp read failed', JSON.stringify({ emailId, error: error.message })); return; }
    const cur = (data && data.extracted) || {};
    const up = await supabase.from('email_messages').update({ extracted: { ...cur, bank_statement_followup: { ...(cur.bank_statement_followup || {}), ...patch, at: new Date().toISOString() } } }).eq('id', emailId);
    if (up.error) console.warn('[statement_intake] follow-up stamp write failed', JSON.stringify({ emailId, error: up.error.message }));
  };
  try {
    const hit = await balanceConfirmation(supabase, email);
    if (!hit) { await mark({ status: 'no_match' }); return { email_id: emailId, status: 'no_match' }; }
    const auditId = await recordConfirmation(supabase, email, hit);
    const first = String(email.sender_name || '').split(/\s+/)[0] || '';
    const label = `${hit.account.account_nickname} (account ending ${hit.account.account_last4})`;
    const body = [first ? `Hi ${first},` : 'Hello,', '',
      `Thanks for confirming. ${usd(hit.amount_cents)} matches the ending balance on the ${hit.community} ${label} statement for the period ending ${longDate(hit.import.statement_period_end)} that I imported, and I noted your confirmation on that statement record.`, '',
      'Nothing else is needed from you.', '', 'Kat'].join('\n');
    const evidence = [
      `- recorded: bank statement import ${hit.import.id} status ${hit.import.status}: ${hit.community} ${hit.account.account_nickname} account ending ${hit.account.account_last4}, period ${day(hit.import.statement_period_start)} to ${day(hit.import.statement_period_end)}, ending balance ${usd(hit.amount_cents)}`,
      `- recorded: audit event ${auditId}: Kat noted ${email.sender_name || email.sender_email}'s confirmation of the ending balance ${usd(hit.amount_cents)} on bank statement import ${hit.import.id}`,
    ].join('\n');
    let r;
    try { r = await (deps.handleInternal || require('../amanda/internal_replies').handleInternal)({ supabase, inbound: email, draft: { body, persona: 'kat', careful: false, cc: [], work_report: true, evidence }, claimSuffix: 'bank_statement_confirmation' }); }
    catch (e) { r = { action: 'failed', reasons: [e.message] }; }
    await mark({ status: 'done', import_id: hit.import.id, audit_id: auditId, reply: { action: r.action, reasons: r.reasons || [] } });
    console.log('[statement_intake] balance confirmation', JSON.stringify({ emailId, import_id: hit.import.id, audit_id: auditId, reply: r.action }));
    return { email_id: emailId, status: 'done', import_id: hit.import.id, audit_id: auditId, reply: r };
  } catch (e) {
    console.error('[statement_intake] balance confirmation failed', JSON.stringify({ emailId, error: e.message }));
    await mark({ status: 'failed', error: short(e.message, 300) });
    return { email_id: emailId, status: 'failed', error: e.message };
  } finally {
    if (lease.job) { try { await supabase.rpc('scheduler_release_lease', { p_job: lease.job, p_holder: lease.holder }); } catch (_) { /* it expires */ } }
  }
}

/** Replies in statement threads not yet looked at (bounded); Amanda's sweep and once after a start. */
async function pendingConfirmations(supabase, statementRows, { limit = 3, deps = {} } = {}) {
  const convs = [...new Set(statementRows.filter((m) => m.conversation_id && ['done', 'exceptions'].includes(((m.extracted || {}).bank_statement_intake || {}).status)).map((m) => m.conversation_id))];
  if (!convs.length || !limit) return [];
  const katMailbox = require('../email/mailboxes').KAT_MAILBOX;
  const replies = await must(supabase.from('email_messages').select('id, extracted').eq('mailbox', katMailbox).eq('direction', 'inbound').eq('has_attachments', false).in('conversation_id', convs.slice(0, 50)).gte('received_at', SINCE).order('received_at', { ascending: true }).limit(50), 'statement thread replies');
  const todo = replies.filter((m) => { const f = (m.extracted || {}).bank_statement_followup; return !f || (f.reply && f.reply.action === 'deferred') || f.status === 'failed'; }).slice(0, limit);
  const out = [];
  for (const m of todo) out.push(await confirmBalance(supabase, m.id, { deps }));
  return out;
}

// ---- recovery and Amanda's re-run ----------------------------------------------------------------------------
/** Statement deliveries to Kat since SINCE with no finished intake (bounded). Amanda's sweep and once after a start. */
async function pending(supabase, { limit = 5, deps = {} } = {}) {
  const katMailbox = require('../email/mailboxes').KAT_MAILBOX;
  const rows = await must(supabase.from('email_messages').select('id, mailbox, direction, sender_email, subject, body_preview, has_attachments, extracted, received_at, conversation_id').eq('mailbox', katMailbox).eq('direction', 'inbound').eq('has_attachments', true)
    .gte('received_at', SINCE).order('received_at', { ascending: true }).limit(100), 'kat messages');
  const last4s = await knownLast4s(supabase);
  const stale = new Date(Date.now() - 2 * LEASE_TTL * 1000).toISOString();   // a run that died mid-way (its lease expired) is retried
  const todo = rows.filter((m) => { const bi = (m.extracted || {}).bank_statement_intake || {}; const st = bi.status; return !['done', 'exceptions'].includes(st) && !(st === 'running' && String(bi.at || '') > stale) && looksLikeStatementDelivery(m, { mailbox: m.mailbox, katMailbox, names: (m.extracted || {}).attachment_names || [], last4s }); }).slice(0, limit);
  const out = [];
  for (const m of todo) out.push(await processEmail(supabase, m.id, { deps }));
  // Refresh (bounded): a finished message is re-run when its reply was held under older evidence, or when it still has
  // open items and a later statement landed for one of its associations (a missing statement may have arrived since).
  const refresh = await staleFinished(supabase, rows.filter((m) => !todo.some((t) => t.id === m.id)), { limit: Math.max(0, limit - todo.length) });
  for (const m of refresh) out.push({ ...(await processEmail(supabase, m.id, { force: true, deps })), refreshed: m.why });
  const confirmations = await pendingConfirmations(supabase, rows, { limit: 3, deps }).catch((e) => { console.warn('[statement_intake] confirmation pass skipped:', e.message); return []; });
  for (const c of confirmations) out.push({ email_id: c.email_id, status: `confirmation ${c.status}`, reply: c.reply || null, refreshed: 'balance confirmation' });
  // Homeowner payment files to Kat (Vantaca Pay payouts, iRemit lockbox ZIPs) ride the same sweep.
  const payments = await require('./payment_file_intake').pending(supabase, { limit, deps: deps.payment_files || {} })
    .catch((e) => { console.warn('[statement_intake] payment file pass skipped:', e.message); return { found: 0, results: [] }; });
  for (const p of payments.results) out.push({ email_id: p.email_id, status: `payment files ${p.status}`, exceptions: Array(p.held || 0).fill(null), refreshed: 'payment files' });
  return { found: todo.length + refresh.length + payments.found, results: out.map((r) => ({ email_id: r.email_id, status: r.status, statements: (r.statements || []).length, exceptions: (r.exceptions || []).length, reply: r.reply && r.reply.action, refreshed: r.refreshed || undefined })) };
}

async function staleFinished(supabase, rows, { limit }) {
  if (!limit) return [];
  const out = [];
  let byName = null; let checked = 0;
  const window = new Date(Date.now() - REFRESH_DAYS * 86400000).toISOString();
  for (const m of rows) {
    if (out.length >= limit || checked >= 25) break;   // bounded per pass; the next sweep continues
    if (String(m.received_at || '') < window) continue;   // a message's open items are refreshed for REFRESH_DAYS, then they live on its request
    const bi = (m.extracted || {}).bank_statement_intake || {};
    if (!['done', 'exceptions'].includes(bi.status)) continue;
    if ((bi.evidence_v || 1) < EVIDENCE_V) { out.push({ id: m.id, why: 'recorded under an older intake version' }); continue; }
    if (bi.reply && bi.reply.action === 'deferred') { out.push({ id: m.id, why: 'the send gate errored; the reply is retried' }); continue; }
    if (bi.status !== 'exceptions') continue;
    let cids = bi.community_ids || null;
    if (!cids) {   // stamps before evidence v2 carry association names only
      if (!byName) byName = Object.fromEntries((await must(supabase.from('communities').select('id, name').limit(500), 'communities')).map((c) => [c.name, c.id]));
      cids = [...new Set((bi.statements || []).map((s) => byName[s.community]).filter(Boolean))];
    }
    if (!cids.length || !bi.at) continue;
    checked++;
    const newer = await must(supabase.from('bank_statement_imports').select('id').in('community_id', cids).eq('status', 'completed').gt('created_at', bi.at).limit(1), 'newer statements');
    if (newer.length) out.push({ id: m.id, why: 'a later statement arrived for its association' });
  }
  return out;
}

function startPending(supabase) {
  const t = setTimeout(() => { pending(supabase).then((r) => { if (r.found) console.log('[statement_intake] after start', JSON.stringify(r)); }).catch((e) => console.warn('[statement_intake] after-start pass failed:', e.message)); }, 45000);
  if (t.unref) t.unref();
}

/** Amanda re-runs a stalled statement request: the intake again (idempotent), never the answer engine. */
async function rerunForObjective(supabase, objective) {
  const bs = objective && objective.subject_refs && objective.subject_refs.bank_statements;
  if ((!bs || !bs.email_id) && objective && objective.subject_refs && objective.subject_refs.payment_files) return require('./payment_file_intake').rerunForObjective(supabase, objective);
  if (!bs || !bs.email_id) return { objective_id: objective && objective.id, action: 'escalate', reason: 'no statement message on the request' };
  const r = await processEmail(supabase, bs.email_id, { force: true });   // answers again only if the earlier reply was held
  return { objective_id: objective.id, action: r.status === 'done' ? 'sent' : 'escalate', reason: r.status === 'done' ? null : `statement intake: ${r.status}${r.exceptions ? ` (${r.exceptions.length} open)` : ''}` };
}

module.exports = { aboutCommunities, amountsIn, balanceConfirmation, confirmBalance, SINCE, fileAccountNumber, looksLikeStatementDelivery, isStatementDelivery, lineKey, containsAll, withoutExisting, planImport, resolveAccount, composeReply, senderAllowed, processEmail, pending, startPending, rerunForObjective, interestAfter };

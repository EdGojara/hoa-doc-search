// ============================================================================
// lib/banking/payment_file_intake.js  (Ed 2026-12-04: Kat's homeowner payment-file intake)
// ----------------------------------------------------------------------------
// Ed: "Kat should continuously monitor her emails and attachments, load and process incoming reports, post any
// unrecorded homeowner payments, prevent duplicate postings and ensure payments are recorded using the effective
// payment date ... Do not hold up an entire association because of an individual unidentified payment. Isolate the
// exception and continue processing everything else. Use the existing functionality wherever possible."
//
// Scar (12/4): staff emailed kat@ the NewFirst iRemit ZIP (Lockbox_HOU_*.txt + the bank's Detail / Summary / Images
// PDFs) and the five per-association "VANTACA PAY" Payout Contents PDFs. Nothing read them: the statement intake takes
// only bank statements, the payout parser only the .xls export by manual upload, and the answer engine wrote that "no
// document came through". 24 payments ($6,660) were on no ledger while the 2027 statement runs were built.
//
// The same shape as Kat's statement intake (lib/banking/statement_intake): event-driven from graph_ingest after the
// message and its attachments are stored, recovered by the same sweep (statement_intake.pending runs this one too),
// under a single-runner lease per message. Per message:
//   1. read      the stored attachments (email_attachments; never Graph). A ZIP is opened with the guards of
//                lib/ap/bill_files (no traversal, no nested ZIP, size caps).
//                 * Vantaca Pay PDF -> extractors/vantaca_pay_payouts.parsePayoutContentsText (rows tied to the
//                   printed totals); a Vantaca Pay .xls -> parseVantacaPayPayouts (the existing reader).
//                 * iRemit TXT -> extractors/newfirst_iremit.parseTxt (strict 64-character records), tied row by
//                   row to the Detail and Summary reports of the same date (extractors/iremit_report_text).
//                A file that does not tie is refused whole, never partly read.
//   2. register  Vantaca Pay rows go into the association's continuous payout register (bank_rec_payouts), the same
//                rows the .xls upload writes, inserted only where the same row is not there yet (never deleted), so
//                the month's bank reconciliation clears the payouts against these receipts.
//   3. file      each original into the association's financial records (library_documents, bank_rec_source), once
//                per file hash.
//   4. plan      (pure) each payment -> the lot's current owner (the Vantaca account; for an iRemit e-payment, the
//                bank's remittance number when a receipt from it is already posted to exactly one lot of the same
//                current owner and the bank's name agrees). Already posted (the same receipt identity, or the same
//                payment from another channel on the same date) is skipped; anything uncertain is HELD on its own:
//                an unknown account, a possible duplicate, a lockbox paper check (the image is compared by a person),
//                a bankruptcy account, a payment in an open run. Held items never stop the rest.
//   5. post      the existing path: one Kat journal-entry run per association and month (lib/accounting/monthly_runs
//                prepare, journal_entry_runs), each payment Dr operating cash / Cr 1300 on its OWN payment date with
//                its receipt identity (migration 599: the same receipt can never post twice), then standing authority
//                decides (lib/authorization/standing.afterPrepared): post under Kat's authority, Amanda's review, or
//                Ed. Nothing here posts outside that.
//   6. wake      kat_events.afterReceiptsRecorded: blocked reconciliations re-prepared, interest re-checked, and
//                posted interest the new payments change corrected (PR #792).
//   7. track     one work request per message (owner Kat, accountable Amanda): confirmed when nothing is held,
//                blocked with the held items otherwise; Amanda's sweep re-runs this intake for it.
// Record ownership: the receipts, register rows and filed originals are association_record; the stamp is a workpaper.
// ============================================================================
const crypto = require('crypto');

const SINCE = '2026-12-03T00:00:00Z';
const LEASE_TTL = 1800;
const DUP_DAYS = 10;
const PREFIX = 'payfile-';
const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const MAX_ENTRY_BYTES = 15 * 1024 * 1024;
const MAX_ENTRIES = 80;
const KAT_BY = Object.freeze({ provenance: 'teammate_independent', executor: 'kat_payment_files' });

const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const day = (d) => String(d || '').slice(0, 10);
const usd = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const days = (a, b) => Math.abs((Date.parse(`${day(a)}T00:00:00Z`) - Date.parse(`${day(b)}T00:00:00Z`)) / 864e5);
const addDays = (d, n) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

// ---- what a file is (by name; the content decides again when it is read) ------------------------------------------
/** PURE: the payment-file kind of an attachment name, or null. */
function fileKind(name) {
  const n = String(name || '').trim();
  if (/vantaca[\s_-]*pay/i.test(n) && /\.pdf$/i.test(n)) return 'vantaca_pay_pdf';
  if (/vantaca[\s_-]*pay/i.test(n) && /\.xlsx?$/i.test(n)) return 'vantaca_pay_xls';
  if (/^Lockbox_[A-Z]+_\d{8}_NFB\.txt$/i.test(n)) return 'iremit_txt';
  if (/(ECHECK)?\s*(Detail|Summary|Images)\d{4}\.pdf$/i.test(n) && /BEDROCK/i.test(n)) return 'iremit_report';
  if (/\.zip$/i.test(n)) return 'zip';
  return null;
}
const PAYMENT_WORDS = /\b(i-?remit|lockbox|vantaca\s*pay|payouts?|remittance|propay)\b/i;
/** PURE: a ZIP Kat should open as a payment file: the bank's download is named with digits only, or the message says so. */
function paymentZip(name, email) { return /^\d{10,}\.zip$/i.test(String(name || '').trim()) || PAYMENT_WORDS.test(`${(email && email.subject) || ''}\n${(email && email.body_preview) || ''}`); }

/**
 * PURE: is this message a homeowner payment-file delivery to Kat? An internal sender (statement_intake.senderAllowed),
 * Kat's mailbox, and a Vantaca Pay report, an iRemit TXT / report, or a ZIP that is the bank's download.
 */
function looksLikePaymentFileDelivery(email, { mailbox, katMailbox, names = [], env = process.env } = {}) {
  if (!email || email.direction !== 'inbound') return false;
  if (String(mailbox || email.mailbox || '').toLowerCase() !== String(katMailbox || '').toLowerCase()) return false;
  if (!require('./statement_intake').senderAllowed(email, env).ok) return false;
  return (names || []).some((n) => { const k = fileKind(n); return k && k !== 'zip' ? true : k === 'zip' && paymentZip(n, email); });
}
/** PURE: every PDF / CSV in the message is a payment report (so it is not a bank-statement delivery). */
function onlyPaymentReports(names = []) {
  const docs = (names || []).filter((n) => /\.(pdf|csv)$/i.test(String(n || '')));
  return docs.length > 0 && docs.every((n) => ['vantaca_pay_pdf', 'iremit_report'].includes(fileKind(n)));
}

async function isPaymentFileDelivery(supabase, email, { mailbox } = {}) {
  const katMailbox = require('../email/mailboxes').KAT_MAILBOX;
  const names = email.attachment_names || (email.extracted && email.extracted.attachment_names) || [];
  return looksLikePaymentFileDelivery(email, { mailbox, katMailbox, names });
}

// ---- reading -------------------------------------------------------------------------------------------------------
async function defaultPdfText(buffer) { return (await require('pdf-parse')(buffer)).text || ''; }

/** Open a ZIP with the bill-intake guards. -> { files: [{ filename, buffer, from_zip }], refused: [{ file, problems }] } */
async function expandZip(buffer, zipName) {
  const { unsafeEntryName } = require('../ap/bill_files');
  const files = []; const refused = [];
  if (buffer.length > MAX_ZIP_BYTES) return { files, refused: [{ file: zipName, problems: ['the ZIP is larger than 25 MB'] }] };
  let zip;
  try { zip = await require('jszip').loadAsync(buffer); } catch (e) { return { files, refused: [{ file: zipName, problems: ['the ZIP could not be opened (corrupt or password-protected)'] }] }; }
  const entries = Object.values(zip.files).filter((e) => !e.dir);
  if (entries.length > MAX_ENTRIES) return { files, refused: [{ file: zipName, problems: [`the ZIP holds ${entries.length} files`] }] };
  let total = 0;
  for (const e of entries) {
    const raw = e.unsafeOriginalName || e.name; const why = unsafeEntryName(raw);
    if (why) { if (!['directory', 'os metadata'].includes(why)) refused.push({ file: `${zipName}/${raw}`, problems: [`skipped (${why})`] }); continue; }
    if (/\.zip$/i.test(e.name)) { refused.push({ file: `${zipName}/${e.name}`, problems: ['a ZIP inside the ZIP'] }); continue; }
    const declared = e._data && Number(e._data.uncompressedSize);
    if (declared && declared > MAX_ENTRY_BYTES) { refused.push({ file: `${zipName}/${e.name}`, problems: ['the file is too large'] }); continue; }
    const buf = await e.async('nodebuffer'); total += buf.length;
    if (buf.length > MAX_ENTRY_BYTES || total > MAX_ZIP_BYTES) { refused.push({ file: `${zipName}/${e.name}`, problems: ['the ZIP unpacks too large'] }); break; }
    files.push({ filename: require('path').basename(e.name), buffer: buf, from_zip: zipName });
  }
  return { files, refused };
}

/**
 * Read the payment files of one message. files: [{ filename, buffer, sha?, attachment_id? }]
 * -> { vantaca: [{ file, parsed }], iremit: [{ file, txt, tie }], refused: [{ file, problems }], ignored: [names] }
 */
async function readFiles(files, { pdfText = defaultPdfText } = {}) {
  const VP = require('./extractors/vantaca_pay_payouts');
  const X = require('./extractors/newfirst_iremit');
  const T = require('./extractors/iremit_report_text');
  const out = { vantaca: [], iremit: [], refused: [], ignored: [], opened: [] };
  const flat = [];
  for (const f of files) {
    if (f.error) { out.refused.push({ file: f.filename, problems: [f.error] }); continue; }
    if (fileKind(f.filename) === 'zip') { const z = await expandZip(f.buffer, f.filename); out.refused.push(...z.refused); flat.push(...z.files.map((x) => ({ ...x, sha: sha256(x.buffer) }))); continue; }
    flat.push({ ...f, sha: f.sha || sha256(f.buffer) });
  }
  const reports = {};   // mmdd -> { epay_detail, epay_summary, check_detail, check_summary }
  const txts = [];
  for (const f of flat) {
    const k = fileKind(f.filename);
    if (k) out.opened.push(f.from_zip ? `${f.from_zip}/${f.filename}` : f.filename);
    try {
      if (k === 'vantaca_pay_pdf') {
        const parsed = VP.parsePayoutContentsText(await pdfText(f.buffer));
        if (parsed.defects.length) out.refused.push({ file: f.filename, problems: parsed.defects }); else out.vantaca.push({ file: f, parsed });
      } else if (k === 'vantaca_pay_xls') {
        const parsed = VP.parseVantacaPayPayouts(f.buffer);
        out.vantaca.push({ file: f, parsed: { ...parsed, association_code: null, bank_last4: null, defects: [] } });
      } else if (k === 'iremit_txt') {
        txts.push({ file: f, txt: X.parseTxt(f.buffer, { filename: f.filename }) });
      } else if (k === 'iremit_report') {
        const text = await pdfText(f.buffer);
        const rk = T.reportKind(f.filename, text);
        if (!rk || rk.kind === 'images') continue;
        (reports[rk.mmdd] = reports[rk.mmdd] || {})[rk.kind] = rk.kind.endsWith('detail') ? T.parseDetailText(text, { epay: rk.kind.startsWith('epay') }) : T.parseSummaryText(text);
      } else out.ignored.push(f.filename);
    } catch (e) { out.refused.push({ file: f.filename, problems: [`could not be read: ${short(e.message, 200)}`] }); }
  }
  for (const t of txts) {
    const mmdd = String(t.txt.file_date || '').slice(5).replace('-', '');
    const tie = T.tieOutText(t.txt, reports[mmdd] || {});
    if (!tie.ok) out.refused.push({ file: t.file.filename, problems: tie.problems });
    else out.iremit.push({ file: t.file, txt: t.txt, tie });
  }
  return out;
}

// ---- candidates (pure) -------------------------------------------------------------------------------------------
const KIND_LABEL = { echeck: 'iRemit eCheck', card: 'iRemit card', check: 'lockbox check', Card: 'Vantaca Pay card', eCheck: 'Vantaca Pay eCheck' };
/** PURE: the receipts the files report, each with its stable identity. Fees and refunds are not receipts (the bank reconciliation nets them). */
function candidatesFrom(read) {
  const out = []; const notReceipts = [];
  for (const v of read.vantaca) {
    const seen = {};
    for (const [i, p] of v.parsed.payments.entries()) {
      if (p.type !== 'Payment' || !(p.amount_cents > 0)) { notReceipts.push({ file: v.file.filename, type: p.type, account: p.account_ref, amount_cents: p.amount_cents, date: p.trxn_date }); continue; }
      const tuple = `vantaca_pay:${p.payout_date}:${p.trxn_date}:${p.account_ref}:${p.amount_cents}`;
      seen[tuple] = (seen[tuple] || 0) + 1;
      out.push({ source: 'vantaca_pay', association_code: v.parsed.association_code, bank_last4: v.parsed.bank_last4, account: String(p.account_ref || ''), amount_cents: p.amount_cents,
        payment_date: p.trxn_date, payout_date: p.payout_date, method: KIND_LABEL[p.kind] || 'Vantaca Pay', file: v.file.filename, sha: v.file.sha, line: i + 1,
        identity: { source_system: 'vantaca', source_reference: `${tuple}#${seen[tuple]}`, account_ref: String(p.account_ref || '') } });
    }
  }
  for (const r of read.iremit) {
    for (const x of r.tie.records) {
      const check8 = x.kind === 'check' ? x.check_number : x.kind === 'card' ? '00999999' : '00111111';
      out.push({ source: 'iremit', association_code: x.association_code, bank_last4: x.bank_last4 || null, account: x.account, amount_cents: x.amount_cents, payment_date: x.date, kind: x.kind,
        method: KIND_LABEL[x.kind], bank_name: x.bank_name || null, file: r.file.filename, sha: r.file.sha, line: x.line,
        identity: { source_system: 'iremit', source_reference: `${x.date}:${x.account}:${check8}:${x.amount_cents}:${sha256(x.ref).slice(0, 8)}`, account_ref: x.account } });
    }
  }
  return { candidates: out, notReceipts };
}

// ---- the plan (pure) -----------------------------------------------------------------------------------------------
const STOP = new Set(['AND', 'THE', 'LLC', 'INC', 'TRUST', 'JR', 'SR', 'III', 'LTD', 'MRS', 'MR']);
const nameWords = (s) => new Set(String(s || '').toUpperCase().replace(/[^A-Z ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w)));
function namesAgree(a, list) { const A = nameWords(a); return (list || []).some((b) => [...nameWords(b)].some((w) => A.has(w))); }

/**
 * PURE. candidates of ONE community + facts -> { items (Kat journal-entry items), already, held }.
 * facts: { community_id, cash_account, cash_ok, cutover_date, owners: { [vantaca acct]: owner }, prior: { [remittance acct]: { property_id, tenure_id } },
 *          owner_names: { [property_id]: [names] }, identities: Set('system|reference'), ledger: [{ property_id, transaction_date, amount_cents (negative), source }],
 *          open_runs: [{ run_id, property_id, amount_cents, date }], bankruptcy: { [property_id]: text }, email_id, documents: { [sha]: library_document_id } }
 */
// Held because the payer is not identified (or a person must look first): the money is still received, so it is recorded to
// unidentified receipts (2420) on its payment date and explains its bank deposit; Kat applies it to the owner later through
// the existing receipt application. Never for a possible duplicate, a payment waiting in a run, a pre-cutover date or an
// unverified bank account (the cash may already be in the books, or is not this account's).
const TO_UNIDENTIFIED = new Set(['account_not_on_file', 'remittance_conflict', 'owner_changed', 'bank_name_differs', 'check_image_review', 'bankruptcy_review']);
const unidentifiedId = (community_id, c) => `${PREFIX}u-${sha256(`${community_id}|${c.identity.source_system}|${c.identity.source_reference}`).slice(0, 22)}`;

function plan(candidates, facts) {
  const items = []; const already = []; const held = [];
  const unid = facts.unidentified_account || null; const unidPosted = facts.unidentified_posted || new Set();
  const hold = (c, code, text) => {
    const h = { code, source: c.source, account: c.account, amount_cents: c.amount_cents, payment_date: c.payment_date, file: c.file, line: c.line,
      text: `${c.method} ${usd(c.amount_cents)} paid ${c.payment_date} (account ${c.account}, ${c.file}): ${text}` };
    if (TO_UNIDENTIFIED.has(code) && unid && facts.cash_ok) {
      const id = unidentifiedId(facts.community_id, c);
      h.unidentified_item_id = id;
      if (unidPosted.has(id)) h.text += '. Already recorded to unidentified receipts; Kat applies it once identified';
      else if ((facts.open_item_ids || new Set()).has(id)) h.text += '. Its entry to unidentified receipts is waiting in Kat\'s open run';
      else {
        h.text += `. Recorded to unidentified receipts (${unid}) on its payment date; Kat applies it once identified`;
        const memo = short(`Unidentified ${c.method} ${c.account} ${c.payment_date}`, 200);
        items.push({ id, posting_date: c.payment_date, label: short(`Unidentified receipt: ${c.method} ${usd(c.amount_cents)} ${c.payment_date} (account ${c.account})`, 200),
          description: short(`Unidentified receipt: ${c.method} ${c.payment_date} from account ${c.account}${c.payout_date ? ` (payout ${c.payout_date})` : ''}; held: ${code.replace(/_/g, ' ')}`, 300),
          lines: [{ account_number: facts.cash_account, debit_cents: c.amount_cents, credit_cents: 0, memo }, { account_number: unid, debit_cents: 0, credit_cents: c.amount_cents, memo }],
          evidence: { basis: short(`${c.source === 'iremit' ? 'NewFirst iRemit' : 'Vantaca Pay Payout Contents'} report ${c.file} line ${c.line}: ${c.method} ${usd(c.amount_cents)} from account ${c.account}, paid ${c.payment_date}. Not applied to an owner: ${text}. Recorded to unidentified receipts so the deposit is explained; the association is not held.`, 900),
            source: `email:${facts.email_id} ${short(c.file, 120)}`, email_id: facts.email_id, ...((facts.documents || {})[c.sha] ? { library_document_id: facts.documents[c.sha] } : {}) } });
      }
    }
    held.push(h);
  };
  const claimed = new Set();
  for (const c of candidates) {
    const key = `${c.identity.source_system}|${c.identity.source_reference}`;
    if (facts.identities.has(key)) { already.push({ ...c, reason: 'this receipt is already posted' }); continue; }
    // Recorded to unidentified receipts on an earlier pass: never a second cash entry. Once the owner is known Kat applies it (receipt application).
    if (unidPosted.has(unidentifiedId(facts.community_id, c))) {
      const pr = c.source === 'iremit' ? facts.prior[c.account] : null;
      // A crosswalk match is applied only when the bank's name agrees with the lot's current owner (the number may be a prior owner's).
      const known = facts.owners[c.account] || (pr && pr.current && !pr.conflict && (pr.via !== 'c3_crosswalk' || namesAgree(c.bank_name, facts.owner_names[pr.property_id])) ? pr : null);
      if (!known) { already.push({ ...c, reason: 'already recorded to unidentified receipts' }); continue; }
      // Ed 12/4: "Apply the identified payments from unidentified receipts without creating duplicate cash entries. Preserve
      // the source evidence and audit trail." Kat applies it in her journal-entry run: 2420 to the owner's receivable (1300),
      // on the payment date, carrying the original receipt identity (so it can be applied once only, migration 599) and the
      // id of the unidentified entry it clears. No cash line. The same controls as a new payment still hold it first.
      const unidItem = unidentifiedId(facts.community_id, c);
      if (c.source === 'iremit' && c.kind === 'check') { hold(c, 'check_image_review', `a lockbox paper check now matched to ${known.address || 'a lot'}: the payer on the image is compared with the owner by a person before it is applied`); continue; }
      if (facts.bankruptcy[known.property_id]) { hold(c, 'bankruptcy_review', facts.bankruptcy[known.property_id]); continue; }
      const nearA = facts.ledger.filter((p) => p.property_id === known.property_id && -Number(p.amount_cents) === c.amount_cents && days(p.transaction_date, c.payment_date) <= DUP_DAYS && !claimed.has(p.id));
      if (nearA.length) { hold(c, 'possible_duplicate', `still in unidentified receipts, but a ${usd(c.amount_cents)} payment is already on this account on ${nearA.map((p) => day(p.transaction_date)).join(', ')}: a person decides before it is applied`); continue; }
      const applyId = `${PREFIX}a-${sha256(`${facts.community_id}|${c.identity.source_system}|${c.identity.source_reference}`).slice(0, 22)}`;
      if ((facts.open_item_ids || new Set()).has(applyId)) { already.push({ ...c, reason: 'its application from unidentified receipts is waiting in Kat\'s open run' }); continue; }
      const waitingA = facts.open_runs.find((r) => r.property_id === known.property_id && r.amount_cents === c.amount_cents && days(r.date, c.payment_date) <= DUP_DAYS);
      if (waitingA) { hold(c, 'in_open_run', `the same payment is waiting in Kat's open run ${String(waitingA.run_id).slice(0, 8)}`); continue; }
      const how = facts.owners[c.account] ? 'the Vantaca account number' : known.via === 'c3_crosswalk' ? `the confirmed pre-Vantaca account crosswalk${known.vantaca_account_id ? ` (Vantaca ${known.vantaca_account_id})` : ''} and the bank's name` : 'an earlier posted receipt from the same remittance number and the bank\'s name';
      const memoA = short(`Applied from unidentified: ${c.method} ${c.account} ${known.address || ''} ${c.payment_date}`, 200);
      items.push({
        id: applyId,
        posting_date: c.payment_date,
        label: short(`Apply unidentified receipt ${c.account} ${known.address || ''}: ${c.method} ${usd(c.amount_cents)} ${c.payment_date}`, 200),
        description: short(`Apply unidentified receipt to the owner: ${c.method} ${c.payment_date} from account ${c.account}${c.payout_date ? ` (payout ${c.payout_date})` : ''}`, 300),
        lines: [{ account_number: facts.unidentified_account, debit_cents: c.amount_cents, credit_cents: 0, memo: memoA }, { account_number: '1300', debit_cents: 0, credit_cents: c.amount_cents, memo: memoA }],
        homeowner: { property_id: known.property_id, tenure_id: known.tenure_id, charge_category: 'payment', receipt: { ...c.identity, payment_date: c.payment_date } },
        applies_unidentified_item_id: unidItem,
        evidence: { basis: short(`${c.source === 'iremit' ? 'NewFirst iRemit' : 'Vantaca Pay Payout Contents'} report ${c.file} line ${c.line}: ${c.method} ${usd(c.amount_cents)} from account ${c.account}, paid ${c.payment_date}. Recorded earlier to unidentified receipts (${facts.unidentified_account}, entry ${unidItem}); now matched to the lot's current owner by ${how}. Applied from unidentified receipts on the payment date: no new cash entry; no same-amount payment on the account within ${DUP_DAYS} days.`, 900),
          source: `email:${facts.email_id} ${short(c.file, 120)}`, email_id: facts.email_id, unidentified_entry: unidItem, ...((facts.documents || {})[c.sha] ? { library_document_id: facts.documents[c.sha] } : {}) },
      });
      continue;
    }
    if (!facts.cash_ok) { hold(c, 'cash_account_unverified', `the report's bank account (x${c.bank_last4 || '?'}) is not this association's operating account on file`); continue; }
    if (facts.cutover_date && c.payment_date < facts.cutover_date) { hold(c, 'before_cutover', `paid before the GL cutover (${facts.cutover_date})`); continue; }
    let owner = facts.owners[c.account] || null; let matched_by = owner ? 'vantaca_account' : null;
    if (!owner && c.source === 'iremit' && facts.prior[c.account]) {
      const p = facts.prior[c.account];
      if (p.conflict) { hold(c, 'remittance_conflict', 'the bank\'s remittance number was posted to more than one lot before'); continue; }
      if (!p.current) { hold(c, 'owner_changed', 'the lot this remittance number paid before has a different owner now'); continue; }
      if (!namesAgree(c.bank_name, facts.owner_names[p.property_id])) { hold(c, 'bank_name_differs', 'the name on the bank\'s report does not agree with the lot\'s current owner'); continue; }
      owner = p; matched_by = p.via === 'c3_crosswalk' ? 'c3_crosswalk' : 'prior_iremit_receipt';
    }
    if (!owner) { hold(c, 'account_not_on_file', c.source === 'iremit' ? 'the bank\'s remittance number is not a Vantaca account here, not in the confirmed account crosswalk, and no earlier receipt ties it to one lot' : 'the account is not one current owner\'s lot here'); continue; }
    if (c.source === 'iremit' && c.kind === 'check') { hold(c, 'check_image_review', 'a lockbox paper check: the payer on the image is compared with the owner by a person before it is recorded'); continue; }
    if (facts.bankruptcy[owner.property_id]) { hold(c, 'bankruptcy_review', facts.bankruptcy[owner.property_id]); continue; }
    const near = facts.ledger.filter((p) => p.property_id === owner.property_id && -Number(p.amount_cents) === c.amount_cents && days(p.transaction_date, c.payment_date) <= DUP_DAYS && !claimed.has(p.id));
    const same = near.find((p) => day(p.transaction_date) === c.payment_date);
    if (same) { claimed.add(same.id); already.push({ ...c, reason: `already on the ledger (${same.source || 'payment'} ${day(same.transaction_date)})` }); continue; }
    if (near.length) { hold(c, 'possible_duplicate', `a ${usd(c.amount_cents)} payment is already on this account on ${near.map((p) => day(p.transaction_date)).join(', ')}`); continue; }
    const waiting = facts.open_runs.find((r) => r.property_id === owner.property_id && r.amount_cents === c.amount_cents && days(r.date, c.payment_date) <= DUP_DAYS);
    if (waiting) { hold(c, 'in_open_run', `the same payment is waiting in Kat's open run ${String(waiting.run_id).slice(0, 8)}`); continue; }
    const doc = (facts.documents || {})[c.sha] || null;
    const memo = short(`${c.method} ${c.account} ${owner.address || ''} ${c.payment_date}`, 200);
    const itemId = `${PREFIX}${sha256(`${facts.community_id}|${c.identity.source_system}|${c.identity.source_reference}`).slice(0, 24)}`;
    if ((facts.open_item_ids || new Set()).has(itemId)) { already.push({ ...c, reason: 'waiting in Kat\'s open run for these payment files' }); continue; }
    items.push({
      id: itemId,
      posting_date: c.payment_date,
      label: short(`Homeowner payment ${c.account} ${owner.address || ''}: ${c.method} ${usd(c.amount_cents)} ${c.payment_date}`, 200),
      description: short(`Homeowner payment ${c.account} ${owner.address || ''}: ${c.method} ${c.payment_date}${c.payout_date ? ` (payout ${c.payout_date})` : ''}`, 300),
      lines: [{ account_number: facts.cash_account, debit_cents: c.amount_cents, credit_cents: 0, memo }, { account_number: '1300', debit_cents: 0, credit_cents: c.amount_cents, memo }],
      homeowner: { property_id: owner.property_id, tenure_id: owner.tenure_id, charge_category: 'payment', receipt: { ...c.identity, payment_date: c.payment_date } },
      evidence: { basis: short(`${c.source === 'iremit' ? 'NewFirst iRemit' : 'Vantaca Pay Payout Contents'} report ${c.file} line ${c.line}: ${c.method} ${usd(c.amount_cents)} from account ${c.account}, paid ${c.payment_date}${c.payout_date ? `, paid out ${c.payout_date}` : ''}. Matched to the lot's current owner by ${matched_by === 'vantaca_account' ? 'the Vantaca account number' : matched_by === 'c3_crosswalk' ? `the confirmed pre-Vantaca account crosswalk${owner.vantaca_account_id ? ` (Vantaca ${owner.vantaca_account_id})` : ''} and the bank's name` : 'an earlier posted receipt from the same remittance number and the bank\'s name'}. Recorded on the payment date; no same-amount payment within ${DUP_DAYS} days.`, 900),
        source: `email:${facts.email_id} ${short(c.file, 120)}`, email_id: facts.email_id, ...(doc ? { library_document_id: doc } : {}) },
    });
  }
  return { items, already, held };
}

/** PURE: add the confirmed old-account crosswalk to `prior` (remittance number -> lot).
 *  A number one lot already paid through an earlier receipt must name the same lot, or it is a conflict (held).
 *  current: the lot has exactly one open owner tenure. Whose number it is (the current owner's or a prior owner's) is
 *  decided per payment in plan by the bank's name against the current owner: never assumed from the crosswalk. */
function mergeCrosswalk(prior, rows, { tenures = [], addresses = {} } = {}) {
  const by = new Map();
  for (const r of rows) { if (!by.has(r.remittance_account)) by.set(r.remittance_account, new Set()); by.get(r.remittance_account).add(r.property_id); }
  for (const [a, lots] of by) {
    if (lots.size !== 1) { prior[a] = { conflict: true }; continue; }
    const pid = [...lots][0];
    const p = prior[a];
    if (p && p.conflict) continue;
    if (p && p.property_id && p.property_id !== pid) { prior[a] = { conflict: true }; continue; }
    if (p && p.property_id) { p.crosswalk = true; continue; } // an earlier receipt already ties it to this lot
    const cur = tenures.filter((t) => t.property_id === pid);
    const r = rows.find((x) => x.remittance_account === a);
    prior[a] = { property_id: pid, tenure_id: cur.length === 1 ? cur[0].id : null, current: cur.length === 1, address: addresses[pid] || null,
      via: 'c3_crosswalk', crosswalk: true, vantaca_account_id: r.vantaca_account_id || null, evidence: r.evidence || null };
  }
  return prior;
}

// ---- facts (database, read only) ----------------------------------------------------------------------------------
async function loadFacts(supabase, community_id, cands, { email_id = null } = {}) {
  const com = await must(supabase.from('communities').select('id, name, gl_cutover_date').eq('id', community_id).maybeSingle(), 'community');
  const role = await must(supabase.from('community_account_roles').select('chart_of_accounts(account_number)').eq('community_id', community_id).eq('role', 'operating_cash').maybeSingle(), 'operating cash role');
  const cash_account = (role && role.chart_of_accounts && role.chart_of_accounts.account_number) || null;
  const last4s = [...new Set(cands.map((c) => c.bank_last4).filter(Boolean))];
  const banks = last4s.length ? await must(supabase.from('bank_accounts').select('account_last4, gl_account_number, is_active').eq('community_id', community_id).in('account_last4', last4s), 'bank accounts') : [];
  // Every report names its bank account; each one must be this association's operating account (a checking account and its sweep share four digits).
  const cash_ok = !!cash_account && last4s.every((l) => banks.some((b) => b.account_last4 === l && b.is_active !== false && String(b.gl_account_number) === String(cash_account)));
  const accts = [...new Set(cands.map((c) => c.account))];
  const owners = await require('./receipt_owners').receiptOwnersFor(supabase, community_id, accts);
  // iRemit remittance numbers already posted to a lot (earlier iRemit receipts, migration 599 identities).
  const remit = [...new Set(cands.filter((c) => c.source === 'iremit' && !owners[c.account]).map((c) => c.account))];
  const prior = {};
  if (remit.length) {
    const ids = await must(supabase.from('homeowner_receipt_identities').select('account_ref, homeowner_transaction_id').eq('community_id', community_id).eq('source_system', 'iremit').in('account_ref', remit).limit(500), 'earlier iRemit receipts');
    const rows = ids.length ? await must(supabase.from('homeowner_transactions').select('id, property_id, tenure_id').in('id', ids.map((x) => x.homeowner_transaction_id).filter(Boolean)), 'earlier iRemit rows') : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const a of remit) {
      const lots = [...new Map(ids.filter((x) => x.account_ref === a).map((x) => byId.get(x.homeowner_transaction_id)).filter(Boolean).map((r) => [r.property_id, r])).values()];
      if (!lots.length) continue;
      if (lots.length > 1) { prior[a] = { conflict: true }; continue; }
      const cur = await must(supabase.from('ownership_tenures').select('id').eq('property_id', lots[0].property_id).eq('kind', 'owner').is('end_date', null), 'current tenure');
      const prop = await must(supabase.from('properties').select('street_address').eq('id', lots[0].property_id).maybeSingle(), 'lot');
      prior[a] = { property_id: lots[0].property_id, tenure_id: cur.length === 1 ? cur[0].id : null, current: cur.length === 1 && cur[0].id === lots[0].tenure_id, address: prop && prop.street_address };
    }
  }
  // The bank's old (pre-Vantaca, C3) account numbers a person CONFIRMED to one lot (bank_remittance_accounts, migration 650).
  // Before the migration is applied the table is absent: no crosswalk, the intake behaves as before.
  const still = remit.filter((a) => !prior[a] || !prior[a].conflict);
  if (still.length) {
    const xw = await supabase.from('bank_remittance_accounts').select('remittance_account, property_id, vantaca_account_id, evidence').eq('community_id', community_id).eq('bank', 'newfirst').eq('status', 'confirmed').in('remittance_account', still).limit(1000);
    if (xw.error && !/bank_remittance_accounts/.test(String(xw.error.message))) throw new Error(`bank account crosswalk: ${xw.error.message}`);
    const rows = xw.error ? [] : (xw.data || []);
    if (rows.length) {
      const pidsX = [...new Set(rows.map((r) => r.property_id))];
      const ten = await must(supabase.from('ownership_tenures').select('id, property_id').in('property_id', pidsX).eq('kind', 'owner').is('end_date', null), 'current tenure');
      const props = await must(supabase.from('properties').select('id, street_address').in('id', pidsX), 'lots');
      mergeCrosswalk(prior, rows, { tenures: ten, addresses: Object.fromEntries(props.map((p) => [p.id, p.street_address])) });
    }
  }
  const pids = [...new Set([...Object.values(owners), ...Object.values(prior)].map((o) => o.property_id).filter(Boolean))];
  const owner_names = {};
  if (Object.values(prior).some((p) => p.property_id)) {
    const ten = await must(supabase.from('ownership_tenures').select('id, property_id').in('property_id', Object.values(prior).map((p) => p.property_id).filter(Boolean)).eq('kind', 'owner').is('end_date', null), 'owner tenures');
    const po = ten.length ? await must(supabase.from('property_ownerships').select('tenure_id, contact_id').in('tenure_id', ten.map((t) => t.id)), 'owners') : [];
    const cs = po.length ? await must(supabase.from('contacts').select('id, full_name').in('id', po.map((p) => p.contact_id).filter(Boolean)), 'owner names') : [];
    for (const t of ten) owner_names[t.property_id] = po.filter((p) => p.tenure_id === t.id).map((p) => (cs.find((c) => c.id === p.contact_id) || {}).full_name).filter(Boolean);
  }
  const identities = new Set();
  const refs = cands.map((c) => c.identity.source_reference);
  for (let i = 0; i < refs.length; i += 100) {
    const got = await must(supabase.from('homeowner_receipt_identities').select('source_system, source_reference').eq('community_id', community_id).in('source_reference', refs.slice(i, i + 100)), 'receipt identities');
    for (const g of got) identities.add(`${g.source_system}|${g.source_reference}`);
  }
  let ledger = [];
  if (pids.length) {
    const dates = cands.map((c) => c.payment_date).filter(Boolean).sort();
    const pay = await must(supabase.from('homeowner_transactions').select('id, property_id, transaction_date, amount_cents, raw_row_jsonb').eq('community_id', community_id).eq('txn_type', 'payment').in('property_id', pids)
      .gte('transaction_date', addDays(dates[0], -DUP_DAYS)).lte('transaction_date', addDays(dates[dates.length - 1], DUP_DAYS)).limit(1000), 'payments near these dates');
    const gone = pay.length ? await must(supabase.from('homeowner_transactions').select('reverses_txn_id').eq('community_id', community_id).in('reverses_txn_id', pay.map((p) => p.id)), 'reversals') : [];
    const rev = new Set(gone.map((g) => g.reverses_txn_id));
    ledger = pay.filter((p) => !rev.has(p.id)).map((p) => ({ id: p.id, property_id: p.property_id, transaction_date: p.transaction_date, amount_cents: p.amount_cents, source: (p.raw_row_jsonb && p.raw_row_jsonb.source) || null }));
  }
  // Receipts waiting in Kat's open runs (journal entries, and receipts a reconciliation proposes).
  const runs = await must(supabase.from('accounting_runs').select('id, process, preview').eq('community_id', community_id).in('process', ['journal_entry', 'bank_reconciliation']).in('status', ['prepared', 'held', 'failed']).limit(200), 'open runs');
  const open_runs = []; const open_item_ids = new Set();
  for (const r of runs) {
    const pv = r.preview || {};
    for (const it of pv.submitted || []) if (it && String(it.id || '').startsWith(PREFIX)) open_item_ids.add(String(it.id));
    for (const it of pv.submitted || []) if (it && it.homeowner && it.homeowner.charge_category === 'payment' && !String(it.id || '').startsWith(PREFIX)) { const l = (it.lines || []).find((x) => String(x.account_number) === '1300'); if (l) open_runs.push({ run_id: r.id, property_id: it.homeowner.property_id, amount_cents: Number(l.credit_cents || 0), date: day(it.posting_date) }); }
    for (const p of pv.proposals || []) for (const x of p.receipts || []) open_runs.push({ run_id: r.id, property_id: x.property_id, amount_cents: Number(x.amount_cents), date: day(x.payment_date) });
  }
  const bankruptcy = {};
  const CR = require('../payments/check_receipts');
  for (const pid of pids) { const why = await CR.bankruptcyHold(supabase, { property_id: pid }); if (why) bankruptcy[pid] = why; }
  const ur = await must(supabase.from('community_account_roles').select('chart_of_accounts(account_number)').eq('community_id', community_id).eq('role', 'unidentified_receipts').maybeSingle(), 'unidentified receipts role');
  const unidentified_account = (ur && ur.chart_of_accounts && ur.chart_of_accounts.account_number) || null;
  const { srcRef } = require('../accounting/journal_entry_runs');
  const uref = cands.map((c) => srcRef(community_id, unidentifiedId(community_id, c)));
  const unidentified_posted = new Set();
  for (let i = 0; i < uref.length; i += 100) {
    const got = await must(supabase.from('journal_entries').select('source_reference').eq('community_id', community_id).in('source_reference', uref.slice(i, i + 100)).neq('status', 'voided'), 'unidentified entries');
    for (const g of got) unidentified_posted.add(String(g.source_reference).split(':').slice(2).join(':'));
  }
  return { community_id, community: com, cash_account, cash_ok, cutover_date: (com && com.gl_cutover_date) || null, owners, prior, owner_names, identities, ledger, open_runs, bankruptcy, email_id, documents: {}, unidentified_account, unidentified_posted, open_item_ids };
}

// ---- which association a file is -----------------------------------------------------------------------------------
/** The community of each candidate: a Vantaca account names its lot (and its association code prefixes the account); an iRemit code names the association. */
async function communitiesFor(supabase, cands) {
  const { ASSOCIATIONS } = require('./extractors/newfirst_iremit');
  const out = new Map(); const problems = [];
  const vp = [...new Set(cands.filter((c) => c.source === 'vantaca_pay').map((c) => c.account))];
  const props = vp.length ? await must(supabase.from('properties').select('community_id, vantaca_account_id').in('vantaca_account_id', vp), 'lots by account') : [];
  const names = [...new Set(cands.filter((c) => c.source === 'iremit').map((c) => (ASSOCIATIONS[c.association_code] || {}).community).filter(Boolean))];
  const coms = names.length ? await must(supabase.from('communities').select('id, name').in('name', names), 'communities') : [];
  for (const c of cands) {
    let cid = null;
    if (c.source === 'vantaca_pay') {
      const hit = [...new Set(props.filter((p) => String(p.vantaca_account_id) === c.account).map((p) => p.community_id))];
      if (hit.length === 1 && (!c.association_code || c.account.startsWith(c.association_code))) cid = hit[0];
      else problems.push({ c, text: hit.length > 1 ? 'the account is on lots in more than one association' : hit.length ? `the account does not belong to association ${c.association_code} named on the report` : 'the account is not on any lot' });
    } else {
      const a = ASSOCIATIONS[c.association_code]; const m = a && coms.find((x) => x.name === a.community);
      if (m) cid = m.id; else problems.push({ c, text: `the bank's association code ${c.association_code} is not a verified association` });
    }
    if (cid) { if (!out.has(cid)) out.set(cid, []); out.get(cid).push(c); }
  }
  return { byCommunity: out, problems };
}

// ---- writes ----------------------------------------------------------------------------------------------------------
async function fileOriginal(supabase, { community_id, community_name, file, label, sender }) {
  // One original per file, company-wide (ux_docs_file_hash is per management company): a bank file covering several
  // associations (the iRemit ZIP) is filed once, under the first association that opened it, and every association
  // it covers refers to that same document. Filing it again is not an exception.
  const filed = () => must(supabase.from('library_documents').select('id').eq('management_company_id', require('../company').BEDROCK_MGMT_CO_ID).eq('file_hash', file.sha).limit(1), 'filed reports');
  const found = await filed();
  if (found.length) return found[0].id;
  const safe = String(file.filename || 'report').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const path = `bank-rec/${community_id}/${file.sha.slice(0, 12)}-${safe}`;
  const up = await supabase.storage.from('documents').upload(path, file.buffer, { contentType: /\.pdf$/i.test(safe) ? 'application/pdf' : /\.zip$/i.test(safe) ? 'application/zip' : 'application/octet-stream', upsert: false });
  if (up.error && !/exist|duplicate/i.test(up.error.message)) throw new Error(`storing the original failed: ${up.error.message}`);
  const ins = await supabase.from('library_documents').insert({ management_company_id: require('../company').BEDROCK_MGMT_CO_ID, community_id, category: 'bank_rec_source', status: 'current',
    title: short(`${community_name || 'Association'} - ${label} - ${file.filename}`, 250), file_name_original: file.filename, file_path: path, file_hash: file.sha, file_size_bytes: file.buffer.length,
    created_by_mgmt_company: 'Bedrock', notes: `Received by Kat Reed (Accounting Manager) by email from ${sender || 'staff'}; filed by her payment-file intake. Association record.` }).select('id').single();
  if (ins.error) { if (String(ins.error.code) === '23505') { const again = await filed(); if (again.length) return again[0].id; } throw new Error(`filing failed: ${ins.error.message}`); }
  return ins.data.id;
}

/** PURE: payout rows not yet in the register (same trxn date, payout date, account, type and amount; counted, so two identical rows stay two). */
function newPayoutRows(rows, existing) {
  const k = (r) => `${day(r.trxn_date)}|${day(r.payout_date)}|${r.account_ref || ''}|${r.txn_type || r.type || ''}|${Number(r.amount_cents)}`;
  const have = new Map(); for (const e of existing) have.set(k(e), (have.get(k(e)) || 0) + 1);
  const out = [];
  for (const r of rows) { const n = have.get(k(r)) || 0; if (n > 0) have.set(k(r), n - 1); else out.push(r); }
  return out;
}
async function registerPayouts(supabase, community_id, vantacaFiles) {
  const rows = vantacaFiles.flatMap((v) => v.parsed.payments.filter((p) => p.amount_cents != null && p.trxn_date).map((p) => ({ ...p, source_filename: v.file.filename })));
  if (!rows.length) return 0;
  const dates = rows.map((r) => r.trxn_date).sort();
  const existing = await must(supabase.from('bank_rec_payouts').select('trxn_date, payout_date, account_ref, txn_type, amount_cents').eq('community_id', community_id).gte('trxn_date', dates[0]).lte('trxn_date', dates[dates.length - 1]).limit(1000), 'payout register');
  const add = newPayoutRows(rows, existing);
  if (add.length) {
    const { error } = await supabase.from('bank_rec_payouts').insert(add.map((p) => ({ community_id, trxn_date: p.trxn_date, payout_date: p.payout_date, account_ref: p.account_ref, kind: p.kind, txn_type: p.type, amount_cents: p.amount_cents, source_filename: p.source_filename })));
    if (error) throw new Error(`payout register: ${error.message}`);
  }
  return add.length;
}

// ---- the per-message pass ------------------------------------------------------------------------------------------
async function loadAttachments(supabase, emailId) {
  const rows = await must(supabase.from('email_attachments').select('id, filename, mime, size_bytes, storage_path').eq('email_message_id', emailId).order('filename').limit(60), 'stored attachments');
  const out = [];
  for (const r of rows) {
    if (!fileKind(r.filename)) continue;
    const { data, error } = await supabase.storage.from('documents').download(r.storage_path);
    if (error || !data) { out.push({ filename: r.filename, error: `the stored copy could not be read${error ? ` (${error.message})` : ''}` }); continue; }
    const buffer = Buffer.from(await data.arrayBuffer());
    out.push({ filename: r.filename, attachment_id: r.id, buffer, sha: sha256(buffer) });
  }
  return out;
}

// triage: the email's triage_status when the pass finishes ('handled' when processed; null leaves it as it is so a message
// with an unread file or no payment report stays visible as unprocessed).
async function stamp(supabase, emailId, patch, report = null, triage = undefined) {
  const { data, error } = await supabase.from('email_messages').select('extracted').eq('id', emailId).maybeSingle();
  if (error) { console.warn('[payment_file_intake] stamp read failed', JSON.stringify({ emailId, error: error.message })); return; }
  const cur = (data && data.extracted) || {};
  const up = await supabase.from('email_messages').update({ extracted: { ...cur, payment_file_intake: { ...(cur.payment_file_intake || {}), ...patch, at: new Date().toISOString() },
    // The marker Kat's cutoff check and Amanda's payment-intake watch read: the files were opened and processed.
    ...(report ? { payment_report_intake: { ...(cur.payment_report_intake || {}), ...report, at: new Date().toISOString() } } : {}) },
    ...(triage ? { triage_status: triage, reviewed_by: 'kat (payment file intake)', reviewed_at: new Date().toISOString() } : {}) }).eq('id', emailId);
  if (up.error) console.warn('[payment_file_intake] stamp write failed', JSON.stringify({ emailId, error: up.error.message }));
}

/**
 * Kat's pass over one message. opts: { force, dryRun, deps: { pdfText, files, noLease } }.
 * dryRun reads production and plans; it writes nothing (no lease, stamp, register, filing, run or request).
 * -> { email_id, status, communities: [{ community, parsed, already, held, prepared, run_ids, standing }], refused, exceptions }
 */
async function processEmail(supabase, emailId, { force = false, dryRun = false, deps = {} } = {}) {
  const email = deps.email || await must(supabase.from('email_messages').select('*').eq('id', emailId).maybeSingle(), 'message');
  if (!email) return { email_id: emailId, status: 'skipped', reason: 'message not found' };
  const prev = (email.extracted || {}).payment_file_intake;
  if (!dryRun && !force && prev && ['done', 'exceptions'].includes(prev.status)) return { email_id: emailId, status: 'skipped', reason: `already ${prev.status}` };
  let lease = { job: null };
  if (!dryRun && !deps.noLease) {
    const holder = `payment_file_intake:${process.pid}:${crypto.randomUUID()}`; const job = `kat_payment_file_intake:${emailId}`;
    const r = await supabase.rpc('scheduler_try_lease', { p_job: job, p_holder: holder, p_ttl_seconds: LEASE_TTL });
    if (r.error) throw new Error(`single-runner lease unavailable (migration 640): ${r.error.message}`);
    if (r.data !== true) return { email_id: emailId, status: 'skipped', reason: 'another runner is processing this message' };
    lease = { job, holder };
  }
  try {
    if (!dryRun) await stamp(supabase, emailId, { status: 'running' });
    const summary = await runPass(supabase, email, { dryRun, deps });
    const status = summary.exceptions.length ? 'exceptions' : 'done';
    if (!dryRun) {
      summary.request_id = await track(supabase, email, summary, { requestId: (prev && prev.request_id) || null }).catch((e) => { console.error('[payment_file_intake] request tracking failed', JSON.stringify({ emailId, error: e.message })); return null; });
      // A file that could not be read (or a payment of an unknown association) is NOT processed: the message stays open for
      // Amanda's payment-intake watch and Kat's cutoff check. Held payments are processed (each recorded to its owner or to
      // unidentified receipts, or isolated on its own); they never hold the association.
      const unread = summary.exceptions.some((e) => ['file_refused', 'association_unknown', 'run_failed', 'run_not_prepared', 'payout_register_failed', 'filing_failed'].includes(e.code));
      const notReport = summary.exceptions.some((e) => e.code === 'no_payment_files');
      const report = { status: notReport ? 'not_payment_report' : unread ? 'exceptions' : 'processed', files: summary.opened, refused: summary.refused.map((r) => r.file),
        run_ids: summary.communities.flatMap((c) => c.run_ids) };
      await stamp(supabase, emailId, { status, request_id: summary.request_id || null, refused: summary.refused, exceptions: summary.exceptions.map((e) => e.text).slice(0, 60),
        communities: summary.communities.map((c) => ({ community_id: c.community_id, community: c.community, prepared: c.prepared, already: c.already.length, held: c.held.length, run_ids: c.run_ids, standing: c.standing, payouts_registered: c.payouts_registered })) },
      report, notReport || unread ? null : 'handled');
    }
    console.log('[payment_file_intake] processed', JSON.stringify({ emailId, dryRun, status, communities: summary.communities.map((c) => ({ c: c.community, prepared: c.prepared, already: c.already.length, held: c.held.length, standing: c.standing })) }));
    return { email_id: emailId, status, ...summary };
  } catch (e) {
    console.error('[payment_file_intake] failed', JSON.stringify({ emailId, error: e.message }));
    if (!dryRun) await stamp(supabase, emailId, { status: 'failed', error: short(e.message, 500) });
    return { email_id: emailId, status: 'failed', error: e.message };
  } finally {
    if (lease.job) { try { await supabase.rpc('scheduler_release_lease', { p_job: lease.job, p_holder: lease.holder }); } catch (_) { /* it expires */ } }
  }
}

async function runPass(supabase, email, { dryRun, deps }) {
  const files = deps.files || await loadAttachments(supabase, email.id);
  const read = await readFiles(files, { pdfText: deps.pdfText || defaultPdfText });
  const { candidates, notReceipts } = candidatesFrom(read);
  const { byCommunity, problems } = await communitiesFor(supabase, candidates);
  const exceptions = [
    ...read.refused.map((r) => ({ code: 'file_refused', owner: 'Kat', text: `${r.file}: ${r.problems.slice(0, 4).join('; ')}` })),
    ...problems.map((p) => ({ code: 'association_unknown', owner: 'Kat', text: `${p.c.method} ${usd(p.c.amount_cents)} paid ${p.c.payment_date} (account ${p.c.account}, ${p.c.file}): ${p.text}` })),
  ];
  if (!read.vantaca.length && !read.iremit.length && !read.refused.length) exceptions.push({ code: 'no_payment_files', owner: 'Kat', text: `no Vantaca Pay or iRemit payment file was found in the attachments (${read.ignored.slice(0, 6).join(', ') || 'none readable'}); review the message` });
  const communities = [];
  const vpByCommunity = new Map();
  for (const v of read.vantaca) {
    const first = v.parsed.payments.find((p) => p.account_ref);
    const cid = first && [...byCommunity.entries()].find(([, cs]) => cs.some((c) => c.file === v.file.filename))?.[0];
    if (cid) { if (!vpByCommunity.has(cid)) vpByCommunity.set(cid, []); vpByCommunity.get(cid).push(v); }
  }
  for (const [community_id, cands] of byCommunity) {
    const facts = await loadFacts(supabase, community_id, cands, { email_id: email.id });
    const name = (facts.community && facts.community.name) || community_id;
    const row = { community_id, community: name, parsed: cands.length, prepared: 0, already: [], held: [], run_ids: [], standing: [], payouts_registered: 0 };
    if (!dryRun) {
      // File the originals that carry this association's payments (a ZIP once, as the bank sent it).
      const shas = new Set(cands.map((c) => c.sha));
      for (const f of files) {
        const inner = f.filename && fileKind(f.filename) === 'zip';
        if (!(shas.has(f.sha) || (inner && cands.some((c) => c.source === 'iremit')))) continue;
        try { const id = await fileOriginal(supabase, { community_id, community_name: name, file: f, label: fileKind(f.filename) === 'zip' ? 'NewFirst iRemit payment files' : 'Vantaca Pay Payout Contents', sender: email.sender_name || email.sender_email }); facts.documents[f.sha] = id; for (const c of cands) if (inner && c.source === 'iremit') facts.documents[c.sha] = id; }
        catch (e) { exceptions.push({ code: 'filing_failed', owner: 'Kat', text: `${f.filename} (${name}): ${short(e.message, 200)}` }); }
      }
      try { row.payouts_registered = await registerPayouts(supabase, community_id, vpByCommunity.get(community_id) || []); }
      catch (e) { exceptions.push({ code: 'payout_register_failed', owner: 'Kat', text: `${name}: the payout register was not updated: ${short(e.message, 200)}` }); }
    }
    const p = plan(cands, facts);
    row.already = p.already.map((a) => ({ account: a.account, amount_cents: a.amount_cents, payment_date: a.payment_date, reason: a.reason }));
    row.held = p.held;
    row.items = p.items;
    for (const h of p.held) exceptions.push({ code: h.code, owner: 'Kat', community: name, text: `${name}: ${h.text}` });
    if (!dryRun && p.items.length) {
      const M = require('../accounting/monthly_runs');
      const byMonth = new Map();
      for (const it of p.items) { const m = `${it.posting_date.slice(0, 7)}-01`; if (!byMonth.has(m)) byMonth.set(m, []); byMonth.get(m).push(it); }
      for (const [period_month, items] of byMonth) {
        try {
          const r = await M.prepare(supabase, { community_id, process: 'journal_entry', period_month, actor: `${M.KAT} (payment files received by email)`, items, by: KAT_BY });
          if (r.skipped || r.failed || r.error) { exceptions.push({ code: 'run_not_prepared', owner: 'Kat', text: `${name} ${period_month.slice(0, 7)}: ${items.length} payment(s) not prepared: ${short(r.skipped || r.error || 'the run failed', 200)}` }); continue; }
          row.prepared += items.length; if (r.run) row.run_ids.push(r.run.id);
          if (r.run && !r.existing) {
            const sa = await require('../authorization/standing').afterPrepared(supabase, r.run, { evidence: { explanation: `Homeowner payments from the payment files emailed to Kat (${items.length}), each on its payment date with its receipt identity`, source: `email:${email.id}` } });
            row.standing.push(sa ? sa.decision : 'not_active');
          } else row.standing.push(r.existing ? 'already_prepared' : 'none');
        } catch (e) { exceptions.push({ code: 'run_failed', owner: 'Kat', text: `${name} ${period_month.slice(0, 7)}: ${short(e.message, 300)}` }); }
      }
      const months = [...byMonth.keys()];
      setImmediate(() => require('./kat_events').afterReceiptsRecorded(supabase, { community_id, source: `payment files from ${email.sender_name || email.sender_email} were recorded`, period_months: months })
        .catch((e) => console.error('[payment_file_intake] Kat wake after receipts failed:', e.message)));
    } else row.prepared = dryRun ? p.items.length : 0;
    communities.push(row);
  }
  return { communities, refused: read.refused, not_receipts: notReceipts, ignored: read.ignored, opened: read.opened, exceptions };
}

async function track(supabase, email, summary, { requestId = null } = {}) {
  const WR = require('../team/work_requests');
  let o = null;
  if (requestId) { const { data } = await supabase.from('objectives').select('*').eq('id', requestId).maybeSingle(); o = data || null; }
  if (!o) { const found = await WR.openRequestForEmail(supabase, email, 'kat'); o = found && found.objective; }
  if (!o) {
    const opened = await WR.openRequest(supabase, { owner: 'kat', requester: { name: email.sender_name || null, email: email.sender_email }, thread: email, community: null,
      summary: `Homeowner payment files received from ${email.sender_name || email.sender_email}: load, post each payment on its payment date, isolate exceptions` });
    if (opened.error) throw new Error(opened.error);
    o = opened.objective;
  }
  await WR.linkRecords(supabase, o.id, { accounting_run_ids: summary.communities.flatMap((c) => c.run_ids) });
  const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
  await supabase.from('objectives').update({ subject_refs: { ...((cur && cur.subject_refs) || {}), payment_files: { email_id: email.id, at: new Date().toISOString(), exceptions: summary.exceptions } } }).eq('id', o.id);
  const state = WR.requestOf((await must(supabase.from('objectives').select('id, subject_refs').eq('id', o.id).limit(1), 'request'))[0]).state;
  if (!summary.exceptions.length) {
    for (const to of ['executed', 'verified', 'confirmed']) {
      const t = await WR.transition(supabase, o.id, to, { actor: 'kat', detail: to === 'confirmed' ? 'payment files loaded; every payment posted or already on the ledger' : `payment file intake: ${to}` });
      if (!t.ok && !t.unchanged) { console.warn('[payment_file_intake] request transition', JSON.stringify({ id: o.id, to, error: t.error })); break; }
    }
  } else {
    const blocker = { what: short(summary.exceptions.map((e) => e.text).join(' | '), 900), why: 'payments held on their own after the payment file intake (everything else was processed)', needs: 'Kat: identify each held payment (lot, owner, duplicate) and post it, or record it to unidentified receipts' };
    if (state !== 'blocked') await WR.transition(supabase, o.id, 'blocked', { actor: 'kat', blocker, detail: `${summary.exceptions.length} held item(s)` });
  }
  return o.id;
}

/** PURE: a finished pass whose report is still unprocessed (unread or unfiled file, failed run): retried on the next sweep. */
function retryable(m) { const pf = (m.extracted || {}).payment_file_intake || {}; const pr = (m.extracted || {}).payment_report_intake || {}; return pf.status === 'exceptions' && pr.status === 'exceptions'; }

// ---- recovery --------------------------------------------------------------------------------------------------------
/** Payment-file deliveries to Kat since SINCE with no finished intake (bounded). Run by statement_intake.pending (Amanda's sweep, after a start). */
async function pending(supabase, { limit = 5, deps = {} } = {}) {
  const katMailbox = require('../email/mailboxes').KAT_MAILBOX;
  const rows = await must(supabase.from('email_messages').select('id, mailbox, direction, sender_email, subject, body_preview, has_attachments, extracted, received_at').eq('mailbox', katMailbox).eq('direction', 'inbound').eq('has_attachments', true)
    .gte('received_at', SINCE).order('received_at', { ascending: true }).limit(100), 'kat messages');
  const stale = new Date(Date.now() - 2 * LEASE_TTL * 1000).toISOString();
  // A pass whose report is still unprocessed (a file unread or not filed, a run that failed) is retried on the next sweep:
  // the work is idempotent (receipt identities, ledger and open-run checks), and the message must not stay open for good
  // because of a failure that has since been fixed. A pass finished with only held payments ('exceptions', report
  // processed) is done and is not re-run.
  const todo = rows.filter((m) => { const pf = (m.extracted || {}).payment_file_intake || {}; return (!['done', 'exceptions'].includes(pf.status) || retryable(m)) && !(pf.status === 'running' && String(pf.at || '') > stale)
    && looksLikePaymentFileDelivery(m, { mailbox: m.mailbox, katMailbox, names: (m.extracted || {}).attachment_names || [] }); }).slice(0, limit);
  const out = [];
  for (const m of todo) out.push(await processEmail(supabase, m.id, { force: retryable(m), deps }));
  return { found: todo.length, results: out.map((r) => ({ email_id: r.email_id, status: r.status, prepared: (r.communities || []).reduce((s, c) => s + c.prepared, 0), held: (r.exceptions || []).length })) };
}

/** Amanda re-runs a stalled payment-file request: the intake again (idempotent), never the answer engine. */
async function rerunForObjective(supabase, objective) {
  const pf = objective && objective.subject_refs && objective.subject_refs.payment_files;
  if (!pf || !pf.email_id) return null;
  const r = await processEmail(supabase, pf.email_id, { force: true });
  return { objective_id: objective.id, action: r.status === 'done' ? 'sent' : 'escalate', reason: r.status === 'done' ? null : `payment file intake: ${r.status}${r.exceptions ? ` (${r.exceptions.length} held)` : ''}` };
}

module.exports = { retryable, SINCE, PREFIX, DUP_DAYS, fileOriginal, mergeCrosswalk, fileKind, paymentZip, looksLikePaymentFileDelivery, onlyPaymentReports, isPaymentFileDelivery, expandZip, readFiles, candidatesFrom, plan, namesAgree, newPayoutRows, loadFacts, communitiesFor, processEmail, pending, rerunForObjective };

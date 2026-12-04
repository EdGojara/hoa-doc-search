// ============================================================================
// lib/accounting/payment_intake_check.js  (Ed 2026-12-04: Kat and Amanda own every homeowner payment record)
// ----------------------------------------------------------------------------
// Ed: "Verify that Kat and Amanda are receiving, loading and processing all incoming bank statements, iRemit
// reports, Vantaca Pay reports and other homeowner payment records ... Amanda should identify missing reports,
// unprocessed attachments and overdue postings ... Do not hold up an entire association because of an individual
// unidentified payment. Isolate the exception and continue processing everything else."
//
// Scar (12/4): an iRemit ZIP and five Vantaca Pay PDFs reached kat@ and stayed "new"; 24 homeowner payments were
// on no ledger while Kat's balance cutoff, which read only scanned checks, confirmed WV, LOPF and CG. The bank
// statements already showed the ProPay, lockbox and Vantaca Pay deposits those payments arrived in.
//
// Two deterministic checks, used by Kat's balance cutoff (lib/accounting/balance_cutoff) and Amanda's sweep
// (lib/team/oversight). PURE functions decide; the loaders are bounded, read-only reads.
//   reports   a payment report (Vantaca Pay payout contents, iRemit lockbox file or remittance PDF, or a ZIP of
//             them) received in kat@ and not processed. A Vantaca Pay report names its association
//             (CG_/WV_/LOPF_/SCR_/QR_ prefix) and its period; an iRemit file covers every NewFirst lockbox
//             association (lib/payments/lockbox). A report that cannot be placed holds every association it
//             could belong to: unknown is never "nothing".
//   deposits  a homeowner-channel credit on an imported bank statement (Vantaca Pay payout, ProPay transfer,
//             lockbox deposit) that neither payout detail (bank_rec_payouts, one payout date's net) nor owner
//             receipts on the books (owner ledger payments plus receipts recorded unidentified to 2420) explain.
//             Grouping is monthly_rec's exactSubsets (the same rule the reconciliation clears a ProPay group by).
//             A single payment Kat cannot identify is recorded unidentified (2420), which explains the deposit:
//             the association is never held for one unidentified payment.
// "Processed" is the email's own record: triage handled / dismissed / spam, or a payment-report intake marked done
// (extracted.payment_report_intake.status). The intake that loads the files must set one of those when it finishes.
// ============================================================================
const day = (d) => String(d || '').slice(0, 10);
const addDays = (d, n) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const money = (c) => `$${(Math.abs(Number(c || 0)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };

// The association prefixes Bedrock's staff put on Vantaca Pay report files -> communities.name.
const ASSOC = { CG: 'Canyon Gate at Cinco Ranch', WV: 'Waterview Estates', LOPF: 'Lakes of Pine Forest', LPF: 'Lakes of Pine Forest', SCR: 'Still Creek Ranch', QR: 'Quail Ridge', AM: 'August Meadows' };
const PROCESSED_TRIAGE = ['handled', 'dismissed', 'spam'];
const DONE_INTAKE = ['done', 'processed', 'completed', 'confirmed'];
const REPORT_LOOKBACK_DAYS = 45;
const mdy = (s) => (s && s.length === 8 ? `${s.slice(4, 8)}-${s.slice(0, 2)}-${s.slice(2, 4)}` : null);

/** PURE: what payment report a file is, or null. received: the email's received_at (a remittance PDF names MMDD only). */
function paymentReportOf(filename, received = null) {
  const n = String(filename || '').trim();
  let m = n.match(/^([A-Z]{2,4})[_\s-]*VANTACA[_\s-]*PAY[_\s-]*(\d{8})\s*-\s*(\d{8})/i);
  if (m) return { kind: 'vantaca_pay', assoc: ASSOC[m[1].toUpperCase()] ? m[1].toUpperCase() : null, period_start: mdy(m[2]), period_end: mdy(m[3]) };
  if (/VANTACA[_\s-]*PAY|PAYOUT[_\s-]*CONTENTS/i.test(n)) return { kind: 'vantaca_pay', assoc: null, period_start: null, period_end: null };
  m = n.match(/^Lockbox_HOU_(\d{4})(\d{2})(\d{2})/i);
  if (m) return { kind: 'iremit', date: `${m[1]}-${m[2]}-${m[3]}` };
  m = n.match(/BEDROCK\s*(?:ECHECK)?\s*(?:Detail|Summary|Images)\s*(\d{2})(\d{2})\b/i);
  if (m) { const y = day(received).slice(0, 4) || null; return { kind: 'iremit', date: y ? `${y}-${m[1]}-${m[2]}` : null }; }
  if (/\.zip$/i.test(n)) return { kind: 'bundle', date: null };
  return null;
}

/** PURE: has the email's payment-report work been done (its own record)? */
function isProcessed(email) {
  if (!email) return false;
  if (PROCESSED_TRIAGE.includes(String(email.triage_status || ''))) return true;
  const x = (email.extracted && email.extracted.payment_report_intake) || null;
  return !!(x && DONE_INTAKE.includes(String(x.status || '')));
}

/** PURE: does this report reach this association's payments on or before the cutoff? community: { name, lockbox: bool } */
function reportApplies(rep, { community, cutoff_date }) {
  const c = day(cutoff_date);
  if (rep.kind === 'vantaca_pay') {
    if (rep.assoc && ASSOC[rep.assoc] !== community.name) return false;
    return !rep.period_start || rep.period_start <= c;
  }
  if (rep.kind === 'iremit') return !!community.lockbox && (!rep.date || rep.date <= c);
  if (rep.kind === 'bundle') return true;   // contents unknown until opened: holds every association
  return false;
}

/**
 * PURE: the open items for unprocessed payment reports. emails: [{ id, received_at, triage_status, extracted, files: [names] }].
 * One item per email message (its files named), code payment_report_unprocessed.
 */
function reportItems({ cutoff_date, community, emails = [] }) {
  const out = [];
  for (const e of emails) {
    if (isProcessed(e)) continue;
    const hits = (e.files || []).map((f) => ({ f, r: paymentReportOf(f, e.received_at) })).filter((x) => x.r && reportApplies(x.r, { community, cutoff_date }));
    if (!hits.length) continue;
    const kinds = [...new Set(hits.map((x) => x.r.kind === 'vantaca_pay' ? 'Vantaca Pay' : x.r.kind === 'iremit' ? 'iRemit' : 'payment file bundle'))];
    out.push({ code: 'payment_report_unprocessed', email_id: e.id, files: hits.map((x) => x.f), text: `${kinds.join(' and ')} report received ${day(e.received_at)} is not processed (${hits.length} file${hits.length === 1 ? '' : 's'}): load it and post its payments on their effective dates` });
  }
  return out;
}

const CHANNEL = (desc) => { const d = String(desc || ''); if (/PROPAY/i.test(d)) return 'propay'; if (/LOCKBOX/i.test(d)) return 'lockbox'; if (/VANTACA|PAYOUT/i.test(d) && !/STRIPE/i.test(d)) return 'vantaca'; return null; };
// Days a channel's receipts may precede the bank credit (monthly_rec: ProPay groups within 4 days; payouts within a week or two).
const WINDOW = { propay: 5, lockbox: 7, vantaca: 14 };

/**
 * PURE: the homeowner-channel bank credits on or before the cutoff that nothing on the books explains.
 * lines: [{ id, posting_date, amount_cents, description }] (credits from imported statements, already in the window)
 * payouts: [{ payout_date, amount_cents }] (bank_rec_payouts)  receipts: [{ id, date, amount_cents, text }] (owner payments + 2420)
 * -> [{ code: 'deposit_unposted', bank_transaction_id, channel, amount_cents, text }]
 */
function depositItems({ cutoff_date, lines = [], payouts = [], receipts = [] }) {
  const { exactSubsets, channelOf } = require('../banking/monthly_rec');
  const c = day(cutoff_date);
  const net = new Map();
  for (const p of payouts) { const d = day(p.payout_date); if (d) net.set(d, (net.get(d) || 0) + Number(p.amount_cents || 0)); }
  const used = new Set();
  const out = [];
  const credits = lines.filter((t) => Number(t.amount_cents) > 0 && day(t.posting_date) <= c && CHANNEL(t.description))
    .sort((a, b) => day(a.posting_date).localeCompare(day(b.posting_date)) || Number(a.amount_cents) - Number(b.amount_cents) || String(a.id).localeCompare(String(b.id)));
  for (const t of credits) {
    const ch = CHANNEL(t.description); const D = day(t.posting_date); const A = Number(t.amount_cents);
    if (ch === 'vantaca') {
      let hit = false;
      for (let k = 0; k <= 5 && !hit; k++) if (net.get(addDays(D, -k)) === A) hit = true;
      if (hit) continue;
    }
    const pool = receipts.filter((r) => !used.has(r.id) && Number(r.amount_cents) > 0 && Number(r.amount_cents) <= A && day(r.date) <= D && day(r.date) >= addDays(D, -WINDOW[ch])
      && [null, ch].includes(channelOf(r.text))).map((r) => ({ ref: r, amt: Number(r.amount_cents), date: day(r.date) }));
    const sets = exactSubsets(pool, A);
    if (sets && sets.length) { for (const s of sets[0]) used.add(s.ref.id); continue; }
    const name = ch === 'vantaca' ? 'Vantaca Pay payout' : ch === 'propay' ? 'ProPay (iRemit) transfer' : 'lockbox deposit';
    out.push({ code: 'deposit_unposted', bank_transaction_id: t.id, channel: ch, amount_cents: A,
      text: `${name} of ${money(A)} on ${D}: ${sets === null ? 'too many receipts in its window to tie automatically' : ch === 'vantaca' ? 'no payout detail loaded for it and no posted receipts that add up to it' : 'no posted receipts that add up to it'}; post its payments (a payment that cannot be identified goes to unidentified receipts, 2420)` });
  }
  return out;
}

/** Read-only: the unprocessed-report candidates in kat@ (bounded). */
async function loadReportEmails(supabase, { since, mailbox = require('../email/mailboxes').KAT_MAILBOX, limit = 200 }) {
  const emails = await must(supabase.from('email_messages').select('id, received_at, triage_status, extracted').eq('mailbox', mailbox).eq('direction', 'inbound').eq('has_attachments', true)
    .gte('received_at', since).not('triage_status', 'in', `(${PROCESSED_TRIAGE.join(',')})`).order('received_at', { ascending: false }).limit(limit), 'payment report emails');
  if (!emails.length) return [];
  const files = new Map();
  for (let i = 0; i < emails.length; i += 100) {
    for (const a of await must(supabase.from('email_attachments').select('email_message_id, filename').in('email_message_id', emails.slice(i, i + 100).map((e) => e.id)).limit(1000), 'payment report attachments')) {
      if (!files.has(a.email_message_id)) files.set(a.email_message_id, []);
      files.get(a.email_message_id).push(a.filename);
    }
  }
  return emails.map((e) => ({ ...e, files: files.get(e.id) || [] })).filter((e) => e.files.some((f) => paymentReportOf(f, e.received_at)));
}

/** Read-only: the deposit facts for one association, from the first of the month before the cutoff month. */
async function loadDepositFacts(supabase, { community_id, cutoff_date }) {
  const c = day(cutoff_date);
  const from = addDays(`${c.slice(0, 7)}-01`, -1).slice(0, 7) + '-01';
  const { fetchAllQuery } = require('../db/fetch_all');
  const imps = await must(supabase.from('bank_statement_imports').select('id').eq('community_id', community_id).gte('statement_period_end', from).eq('status', 'completed').limit(200), 'statement imports');
  let lines = [];
  for (let i = 0; i < imps.length; i += 50) lines = lines.concat(await fetchAllQuery(() => supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, description').in('bank_statement_import_id', imps.slice(i, i + 50).map((x) => x.id)).gt('amount_cents', 0).gte('posting_date', from).lte('posting_date', c), { orderBy: 'id' }));
  lines = lines.filter((t) => CHANNEL(t.description));
  const payouts = await fetchAllQuery(() => supabase.from('bank_rec_payouts').select('id, payout_date, amount_cents').eq('community_id', community_id).gte('payout_date', addDays(from, -7)).lte('payout_date', c), { orderBy: 'id' });
  const pays = await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, transaction_date, amount_cents, description, reverses_txn_id').eq('community_id', community_id).eq('txn_type', 'payment').gte('transaction_date', addDays(from, -21)).lte('transaction_date', c), { orderBy: 'id' });
  const reversed = new Set(pays.map((p) => p.reverses_txn_id).filter(Boolean));
  const receipts = pays.filter((p) => !p.reverses_txn_id && !reversed.has(p.id)).map((p) => ({ id: p.id, date: p.transaction_date, amount_cents: Math.abs(Number(p.amount_cents)), text: p.description || '' }));
  const unid = await must(supabase.from('homeowner_receipt_identities').select('id, payment_date, amount_cents, source_system').eq('community_id', community_id).is('homeowner_transaction_id', null).not('journal_entry_id', 'is', null).gte('payment_date', addDays(from, -21)).lte('payment_date', c).limit(500), 'unidentified receipts');
  for (const u of unid) receipts.push({ id: `hri:${u.id}`, date: u.payment_date, amount_cents: Math.abs(Number(u.amount_cents)), text: `unidentified ${u.source_system || ''}` });
  // A receipt Kat posts straight to 2420 by journal entry (no receipt-identity row) explains its deposit too (Ed 2026-12-04:
  // "a payment that cannot be identified goes to unidentified receipts, 2420"). Posted, not voided, not reversed; one
  // already represented by a receipt-identity row is not counted twice.
  const seenJe = new Set((await must(supabase.from('homeowner_receipt_identities').select('journal_entry_id').eq('community_id', community_id).not('journal_entry_id', 'is', null).gte('payment_date', addDays(from, -21)).limit(1000), 'receipt identity entries')).map((r) => r.journal_entry_id));
  for (const r of await unidentifiedJournalReceipts(supabase, { community_id, from: addDays(from, -21), to: c })) if (!seenJe.has(r.journal_entry_id)) receipts.push(r);
  return { lines, payouts, receipts };
}

/** Read-only: credits to 2420 on posted journal entries of this association in [from, to]. -> [{ id, date, amount_cents, text, journal_entry_id }] */
async function unidentifiedJournalReceipts(supabase, { community_id, from, to }) {
  const coa = await must(supabase.from('chart_of_accounts').select('id').eq('community_id', community_id).eq('account_number', '2420'), 'unidentified receipts account');
  if (!coa.length) return [];
  const jes = await must(supabase.from('journal_entries').select('id, posting_date, description, reference').eq('community_id', community_id).eq('status', 'posted').is('voided_at', null)
    .gte('posting_date', from).lte('posting_date', to).limit(2000), 'journal entries in window');
  if (!jes.length) return [];
  const ids = jes.map((j) => j.id);
  const reversed = new Set();
  const lines = [];
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    for (const r of await must(supabase.from('journal_entries').select('reverses_je_id').in('reverses_je_id', part).neq('status', 'voided'), 'reversals')) reversed.add(r.reverses_je_id);
    lines.push(...await must(supabase.from('journal_entry_lines').select('id, journal_entry_id, credit_cents, debit_cents').in('journal_entry_id', part).in('account_id', coa.map((a) => a.id)), '2420 lines'));
  }
  const byId = new Map(jes.map((j) => [j.id, j]));
  return lines.filter((l) => Number(l.credit_cents) > 0 && !reversed.has(l.journal_entry_id)).map((l) => {
    const j = byId.get(l.journal_entry_id);
    return { id: `je2420:${l.id}`, journal_entry_id: l.journal_entry_id, date: j.posting_date, amount_cents: Number(l.credit_cents), text: `unidentified ${j.description || j.reference || ''}` };
  });
}

/** Read-only: both checks' facts for one association's cutoff. */
async function cutoffFacts(supabase, { community_id, cutoff_date }) {
  const com = (await must(supabase.from('communities').select('id, name').eq('id', community_id).limit(1), 'community'))[0] || { id: community_id, name: '' };
  const community = { name: com.name, lockbox: !!require('../payments/lockbox').lockboxFor(com.name) };
  const reportEmails = await loadReportEmails(supabase, { since: `${addDays(cutoff_date, -REPORT_LOOKBACK_DAYS)}T00:00:00Z` });
  return { community, reportEmails, deposits: await loadDepositFacts(supabase, { community_id, cutoff_date }) };
}

module.exports = { ASSOC, paymentReportOf, isProcessed, reportApplies, reportItems, depositItems, loadReportEmails, loadDepositFacts, unidentifiedJournalReceipts, cutoffFacts, CHANNEL };

// ============================================================================
// lib/statements/run_records.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed: "A permanent structured record for each property, including ownership, mailing information, ledger activity,
// prior balance, credits, assessment, total billed and PDF page range. A permanent copy of the assessment rate,
// due-date rules and statement configuration used for that run. Preserve the exact issued PDF and its fingerprint.
// Future payments, ownership changes or accounting corrections must not change the historical statement."
//
// Built once, from the exact data each statement was rendered from, and written into the run's files next to the PDF
// (lib/statements/statement_runs.executeRun stores every file with its SHA-256 and the manifest hash; migration 629
// refuses any change to a built run's results). Nothing here reads the ledger later: the record IS the snapshot.
// PURE: no database, no clock.
// ============================================================================

const RECORD_SCHEMA = 'trusted.statement_run_records.v1';
const RULES_SCHEMA = 'trusted.statement_run_rules.v1';

/** Pages per lot in the combined PDF: the insert page (when there is one) is printed before the statement. */
function pagesPerLot(hasInsert) { return hasInsert ? 2 : 1; }

/** Count the pages of a PDF (pdf-lib: Chrome compresses its page objects, so a text scan would miss them). */
async function pdfPageCount(buf) {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.load(Buffer.isBuffer(buf) ? buf : Buffer.from(buf), { updateMetadata: false });
  return doc.getPageCount();
}

function sum(list, k) { return (list || []).reduce((t, x) => t + (Number(x[k]) || 0), 0); }

/** One lot's permanent record: who, where, what the ledger said, what was billed and where it is in the PDF. */
function lotRecord(d, { status, seq = null, reason = null, billing = null, hasInsert = false }) {
  const prior = Math.round(Number(d.prior_balance_cents) || 0);
  const assessment = billing ? Math.round(Number(billing.assessment_cents) || 0) : 0;
  const per = pagesPerLot(hasInsert);
  const first = seq != null ? seq * per + 1 : null;
  const o = d.owner_record || {};
  const a = d.addressee || {};
  return {
    status,                                   // 'mailed' | 'held' | 'exception'
    ...(reason ? { reason } : {}),
    seq,                                      // order in the combined PDF (0-based), mailed lots only
    property_id: d.property_id || null,
    property_address: d.property_address || null,
    remittance_account_number: d.account_number || null,
    trusted_account_number: o.trusted_account_number || null,
    ownership: { contact_id: o.contact_id || null, tenure_id: o.tenure_id || null, owner_name: o.name || null, owned_since: o.owned_since || null, vesting: o.vesting || null, vantaca_account_id: o.vantaca_account_id || null },
    mailing: { name: a.name || null, street: a.street || null, cityline: a.cityline || null, source: d.addressee_source || null },
    balance_cutoff: d.balance_cutoff || null,
    ledger_lines: d.ledger_lines || null,     // the current owner's committed ledger lines on or before the cutoff
    printed_activity: d.activity || [],       // the lines as printed on the statement
    prior_balance_cents: prior,
    credit_on_account_cents: prior < 0 ? -prior : 0,
    printed_payments_and_credits_cents: sum(d.activity, 'payment_cents'),
    printed_charges_cents: sum(d.activity, 'charge_cents'),
    assessment_cents: assessment,
    assessment_due_date: d.billing_due_date || (billing && billing.due_date) || null,
    total_billed_cents: assessment,           // the new assessment this statement bills
    total_due_cents: prior + assessment,      // prior balance (or credit) plus the assessment
    pay_this_amount_cents: Math.round(Number(d.balance_cents) || 0),
    scanline: d.scanline || null,
    pdf_pages: seq != null ? { first, last: first + per - 1, ...(hasInsert ? { insert: first, statement: first + 1 } : { statement: first }) } : null,
  };
}

/**
 * Every lot of the build: mailed (with its pages), held (deferred or counsel hold, with the reason) and exceptions.
 * good: mailed statement data in PDF order. deferred: [{ d, reason }]. held: [{ d, reason }]. exceptions: [{ d, why[] }].
 */
function buildRecords({ community, year, mode, balanceCutoff, billing, hasInsert, good, deferred = [], held = [], exceptions = [], pdfPages = null, pdfName = null }) {
  const lots = [
    ...good.map((d, i) => lotRecord(d, { status: 'mailed', seq: i, billing, hasInsert })),
    ...deferred.map((x) => lotRecord(x.d, { status: 'held', reason: x.reason || 'held', billing, hasInsert })),
    ...held.map((x) => lotRecord(x.d, { status: 'held', reason: x.reason || 'counsel hold', billing, hasInsert })),
    ...exceptions.filter((x) => x.d).map((x) => lotRecord(x.d, { status: 'exception', reason: (x.why || []).join('; ') || 'exception', billing, hasInsert })),
  ];
  const mailed = lots.filter((l) => l.status === 'mailed');
  return {
    schema: RECORD_SCHEMA,
    community: community ? { id: community.id, name: community.name } : null,
    fiscal_year: year != null ? Number(year) : null,
    mode,
    balance_cutoff: balanceCutoff || null,
    pdf: pdfName ? { file: pdfName, pages: pdfPages, pages_per_lot: pagesPerLot(hasInsert) } : null,
    totals: {
      lots: lots.length, mailed: mailed.length, held: lots.filter((l) => l.status === 'held').length, exceptions: lots.filter((l) => l.status === 'exception').length,
      mailed_assessment_cents: sum(mailed, 'assessment_cents'),
      mailed_prior_balance_cents: sum(mailed, 'prior_balance_cents'),
      mailed_pay_this_amount_cents: sum(mailed, 'pay_this_amount_cents'),
    },
    lots,
  };
}

/** The rules the run used, copied as they stood at the build. */
function buildRules({ community, year, mode, balanceCutoff, config = null, billing = null, confirmedRate = null, budget = null, dueDateRules = [], announcement = null }) {
  return {
    schema: RULES_SCHEMA,
    community: community ? { id: community.id, name: community.name } : null,
    fiscal_year: year != null ? Number(year) : null,
    mode,
    balance_cutoff: balanceCutoff || null,
    statement_config: config,                 // the statement_batch_configs row the run was requested from (id + params)
    billing,                                  // rate, due date, cutoff, activity window, disclosure as applied
    confirmed_rate: confirmedRate,            // community_assessment_rate_history row with its source citation
    budget,                                   // the approved budget the rate came from (id, status, approved_at)
    due_date_rules: dueDateRules,             // assessment_due_date_rules rows (section, month, day, provision, source)
    insert: announcement,                     // the resolved insert content
  };
}

/** The PDF must hold exactly one insert + statement per mailed lot, in order; else the page ranges would be wrong. */
function pageProblem({ pdfPages, mailed, hasInsert }) {
  const want = mailed * pagesPerLot(hasInsert);
  return pdfPages === want ? null : `the statement PDF has ${pdfPages} pages, expected ${want} (${mailed} statements x ${pagesPerLot(hasInsert)}): a statement ran over one page, so the per-lot page ranges would be wrong`;
}

module.exports = { RECORD_SCHEMA, RULES_SCHEMA, pagesPerLot, pdfPageCount, lotRecord, buildRecords, buildRules, pageProblem };

// ============================================================================
// lib/legal/prior_billing.js  (Ed 2026-11-28, migration 589)
// ----------------------------------------------------------------------------
// The ONE prior-billing detector for attorney invoice bill-backs. Before Legal
// Review charges an owner for an attorney invoice, this answers: has this
// invoice already been billed to this homeowner, here or in the legacy system?
//
// Why: each conversion carries legacy legal charges as ONE aggregated "Legal
// Fees" line per account in the opening balance, with no invoice numbers. Legal
// Review then re-billed invoices the legacy system had already charged before
// cutover (a $42 invoice charged in June and billed again in August; a $557.35
// invoice charged on its invoice date and billed again in October).
//
// Evidence it looks for, per property being charged:
//   (a) trustEd: a live legal_invoice_postings row of the same invoice number
//       (another AP entry of the same attorney invoice) to the same property, or
//       a homeowner_transactions charge whose description / raw row carries the
//       invoice number.
//   (b) legacy history for the account: pre-conversion homeowner_transactions
//       rows (including rows of reverted legacy-import batches), the conversion
//       batch's stored source facts (onboarding_source_facts, domain
//       homeowner_txn; migration 535) and staged conversion rows
//       (conversion_staged_rows; migration 452). A row carrying the invoice
//       number is a match; a legal-looking charge of the same amount dated on or
//       after the invoice date is a possible match (legacy rows often carry no
//       number).
//   (c) the invoice is dated on or before the conversion cutoff. The canonical
//       cutover is communities.gl_cutover_date (written by conversion execute:
//       the day after the cutoff); the latest conversion batch's as_of_date is
//       the fallback. No cutover at all is itself a reason to verify.
//
// This is VERIFICATION, never a block: any finding (or a detector error, or
// legacy history that is unavailable) means the reviewer must confirm, with a
// reason, before the charge posts. Missing history is never read as "not
// previously billed". The confirmation is recorded with the evidence snapshot
// and its fingerprint (legal_prior_billing_verifications, migration 589).
//
// Every full read uses lib/db/fetch_all.js; every query destructures error and
// throws. checkInvoice() itself never throws: an error becomes status 'error',
// which requires verification.
// ============================================================================
const crypto = require('crypto');
const { fetchAll, fetchAllQuery } = require('../db/fetch_all');
const { documentRefs, tokenIn } = require('../onboarding/bridge');
const S = require('./review_suggest');

const VERSION = 1;
const MAX_FINDINGS_SHOWN = 25;
const LEGAL_TEXT = /\b(legal|attorney|attorneys|atty|law\s+(firm|office)|collection\s+costs?)\b/i;
const LEGAL_CATEGORIES = new Set(['attorney_fee', 'attorney_fee_other']);
const VERIFICATION_TABLE = 'legal_prior_billing_verifications';

const missingTable = (e, name) => !!e && (e.code === '42P01' || e.code === 'PGRST205' || (name && new RegExp(`${name}.*(does not exist|schema cache)|(does not exist|schema cache).*${name}`, 'i').test(e.message || '')));
const d10 = (v) => (v ? String(v).slice(0, 10) : null);
const prevDay = (d) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };
const nextDay = (d) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const must = (r, what) => { if (r && r.error) throw Object.assign(new Error(`${what}: ${r.error.message}`), { cause: r.error }); return r ? r.data : null; };
const chunks = (xs, n = 150) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

// The tokens an invoice number is searched by: documentRefs (the conversion
// bridge's own reference rule), plus a plain 4+ digit number it skips.
function invoiceTokens(invoiceNumber) {
  const clean = S.cleanReference(invoiceNumber);
  if (!clean) return [];
  const t = documentRefs(clean);
  if (!t.length && /^\d{4,}$/.test(clean)) t.push(clean);
  return t;
}
const carries = (text, tokens) => tokens.some((t) => tokenIn(text, t));
const rowText = (r) => [r.description, r.notes, r.raw_row_jsonb ? JSON.stringify(r.raw_row_jsonb) : ''].join(' ');
const looksLegal = (text, category) => LEGAL_CATEGORIES.has(category) || LEGAL_TEXT.test(String(text || ''));

// ---- (c) the cutover ----------------------------------------------------------
async function loadCutover(supabase, communityId) {
  const c = must(await supabase.from('communities').select('id, gl_cutover_date').eq('id', communityId).maybeSingle(), 'community cutover');
  if (c && c.gl_cutover_date) return { gl_cutover_date: d10(c.gl_cutover_date), cutoff_date: prevDay(d10(c.gl_cutover_date)), source: 'communities.gl_cutover_date' };
  const { data, error } = await supabase.from('conversion_batches').select('id, batch_code, as_of_date, status').eq('community_id', communityId).order('as_of_date', { ascending: false }).limit(20);
  if (error && !missingTable(error, 'conversion_batches')) throw Object.assign(new Error(`conversion batches: ${error.message}`), { cause: error });
  const b = (data || []).find((x) => x.status !== 'voided' && x.as_of_date);
  if (b) return { gl_cutover_date: nextDay(d10(b.as_of_date)), cutoff_date: d10(b.as_of_date), source: `conversion_batches.as_of_date (${b.batch_code})` };
  return { gl_cutover_date: null, cutoff_date: null, source: null };
}

// ---- legacy source (conversion) for the community -------------------------------
async function loadSourceSets(supabase, communityId) {
  const out = { accessible: true, sets: [], batches: [] };
  try {
    out.sets = await fetchAll(supabase, 'onboarding_source_fact_sets', { select: 'id, batch_id, cutoff, status', filters: { community_id: communityId, status: 'sealed' } });
  } catch (e) { if (missingTable(e, 'onboarding_source_fact')) out.accessible = false; else throw e; }
  // Which sets hold a homeowner transaction history report at all.
  for (const s of out.sets) {
    const { data, error } = await supabase.from('onboarding_source_facts').select('seq').eq('fact_set_id', s.id).eq('domain', '_report').eq('artifact_type', 'homeowner_transactions').limit(1);
    if (error) throw Object.assign(new Error(`source facts report: ${error.message}`), { cause: error });
    s.has_history = !!(data && data.length);
  }
  try {
    out.batches = await fetchAll(supabase, 'conversion_batches', { select: 'id, batch_code, as_of_date, status', filters: { community_id: communityId } });
  } catch (e) { if (!missingTable(e, 'conversion_batches')) throw e; }
  return out;
}

// ---- the shared, per-invoice context ----------------------------------------------
async function loadInvoiceContext(supabase, { communityId, apInvoiceId, tokens }) {
  // Other AP entries of the same attorney invoice (same number) in this community.
  const others = new Map();
  for (const t of tokens) {
    const rows = await fetchAllQuery(() => supabase.from('ap_invoices').select('id, vendor_invoice_number, invoice_date, status, vendor_id')
      .eq('community_id', communityId).ilike('vendor_invoice_number', `%${t}%`));
    rows.filter((r) => r.id !== apInvoiceId && tokenIn(r.vendor_invoice_number, t)).forEach((r) => others.set(r.id, r));
  }
  let postingsReady = true;
  let ownPostingIds = new Set();
  try {
    const own = await fetchAll(supabase, 'legal_invoice_postings', { select: 'id', filters: { ap_invoice_id: apInvoiceId } });
    ownPostingIds = new Set(own.map((p) => p.id));
  } catch (e) { if (missingTable(e, 'legal_invoice_postings')) postingsReady = false; else throw e; }
  let otherPostings = [];
  if (postingsReady && others.size) {
    for (const ids of chunks([...others.keys()])) {
      otherPostings.push(...await fetchAll(supabase, 'legal_invoice_postings', { select: 'id, ap_invoice_id, property_id, kind, amount_cents, status, posting_date, posted_at, posted_by',
        filters: { ap_invoice_id: ids, status: ['pending', 'posted'] } }));
    }
  }
  return { others, ownPostingIds, otherPostings, postingsReady };
}

// ---- one property ---------------------------------------------------------------
async function detectForProperty(supabase, inv, ictx, src, prop) {
  const findings = [];
  const { communityId, apInvoiceId, tokens, invoiceDate, cutover } = inv;
  const amounts = new Set([Number(prop.amount_cents), Number(inv.totalCents)].filter((x) => Number.isFinite(x) && x > 0));

  // (a1) a live posting of the same invoice number (another AP entry) to this property
  for (const p of ictx.otherPostings.filter((x) => x.property_id === prop.property_id && x.kind === 'homeowner_chargeback')) {
    const o = ictx.others.get(p.ap_invoice_id) || {};
    findings.push({ kind: 'trusted_posting', match: 'reference', property_id: prop.property_id, source: 'legal_invoice_postings', id: p.id,
      date: d10(p.posting_date), amount_cents: Number(p.amount_cents), description: `Legal Review ${p.status} bill-back of invoice ${o.vendor_invoice_number || ''} (another payable entry)`.trim() });
  }

  // The account keys this lot has carried (legacy account ids), from tenures and the ledger.
  const tenures = await fetchAll(supabase, 'ownership_tenures', { select: 'id, vantaca_account_id', filters: { property_id: prop.property_id } });
  const byProp = await fetchAll(supabase, 'homeowner_transactions', { select: 'id, source_batch_id, vantaca_account_id, property_id, transaction_date, description, notes, txn_type, amount_cents, charge_category, raw_row_jsonb',
    filters: { community_id: communityId, property_id: prop.property_id } });
  const keys = [...new Set([...tenures.map((t) => t.vantaca_account_id), ...byProp.map((r) => r.vantaca_account_id)].filter(Boolean).map(String))];
  const rows = new Map(byProp.map((r) => [r.id, r]));
  for (const ks of chunks(keys)) {
    (await fetchAll(supabase, 'homeowner_transactions', { select: 'id, source_batch_id, vantaca_account_id, property_id, transaction_date, description, notes, txn_type, amount_cents, charge_category, raw_row_jsonb',
      filters: { community_id: communityId, vantaca_account_id: ks } })).forEach((r) => rows.set(r.id, r));
  }
  const all = [...rows.values()];
  const batchIds = [...new Set(all.map((r) => r.source_batch_id).filter(Boolean))];
  const batches = new Map();
  for (const ids of chunks(batchIds)) (await fetchAll(supabase, 'transaction_upload_batches', { select: 'id, status, period_label', filters: { id: ids } })).forEach((b) => batches.set(b.id, b));
  // Statuses of the legal postings these rows came from (a reversed bill-back is not live billing).
  const postingIds = [...new Set(all.map((r) => r.raw_row_jsonb && r.raw_row_jsonb.legal_posting_id).filter(Boolean))].filter((id) => !ictx.ownPostingIds.has(id));
  const postingStatus = new Map();
  if (ictx.postingsReady) for (const ids of chunks(postingIds)) (await fetchAll(supabase, 'legal_invoice_postings', { select: 'id, status, ap_invoice_id', filters: { id: ids } })).forEach((p) => postingStatus.set(p.id, p));

  for (const r of all) {
    const raw = r.raw_row_jsonb || {};
    if (Number(r.amount_cents) <= 0) continue;                                     // charges only
    if (raw.legal_posting_id && ictx.ownPostingIds.has(raw.legal_posting_id)) continue;   // never cite this invoice's own charge
    if (raw.ap_invoice_id && raw.ap_invoice_id === apInvoiceId) continue;
    if (raw.legal_posting_id) { const ps = postingStatus.get(raw.legal_posting_id); if (ps && !['pending', 'posted'].includes(ps.status)) continue; }
    const b = batches.get(r.source_batch_id);
    const date = d10(r.transaction_date);
    const legacy = (b && b.status === 'reverted') || (!!cutover.gl_cutover_date && !!date && date < cutover.gl_cutover_date && raw.source !== 'legal_invoice_review');
    const text = rowText(r);
    const byRef = tokens.length && carries(text, tokens);
    const byAmount = !byRef && legacy && amounts.has(Number(r.amount_cents)) && looksLegal(r.description, r.charge_category) && (!invoiceDate || !date || date >= invoiceDate);
    if (!byRef && !byAmount) continue;
    findings.push({ kind: legacy ? 'legacy_charge' : 'trusted_charge', match: byRef ? 'reference' : 'amount', property_id: prop.property_id, source: 'homeowner_transactions', id: r.id,
      date, amount_cents: Number(r.amount_cents), description: String(r.description || '').slice(0, 200),
      detail: b && b.status === 'reverted' ? `legacy import batch ${b.period_label || ''} (reverted at conversion)`.trim() : legacy ? 'before the conversion cutover' : raw.source === 'legal_invoice_review' ? 'Legal Review bill-back' : 'homeowner ledger' });
  }

  // (b) the conversion's stored source facts for this account
  let historyAvailable = false;
  const historySets = src.sets.filter((s) => s.has_history);
  if (src.accessible && historySets.length && keys.length) {
    historyAvailable = true;
    for (const s of historySets) {
      for (const ks of chunks(keys)) {
        const facts = await fetchAllQuery(() => supabase.from('onboarding_source_facts').select('seq, artifact_type, source_account_key, locator, raw, fact')
          .eq('fact_set_id', s.id).eq('domain', 'homeowner_txn').in('source_account_key', ks), { orderBy: 'seq' });
        for (const f of facts) {
          const x = f.fact || {};
          const charge = Number(x.charge_cents || 0);
          if (charge <= 0) continue;
          const text = `${x.description || ''} ${f.raw || ''}`;
          const date = d10(x.date);
          const byRef = tokens.length && carries(text, tokens);
          const byAmount = !byRef && amounts.has(charge) && looksLegal(x.description) && (!invoiceDate || !date || date >= invoiceDate);
          if (!byRef && !byAmount) continue;
          const batch = src.batches.find((bb) => bb.id === s.batch_id);
          const line = f.locator && (f.locator.line != null ? f.locator.line : f.locator.line_no);
          findings.push({ kind: 'conversion_source', match: byRef ? 'reference' : 'amount', property_id: prop.property_id, source: 'onboarding_source_facts', id: `${s.id}:${f.seq}`,
            date, amount_cents: charge, description: String(x.description || '').slice(0, 200),
            detail: `conversion source${batch ? ` ${batch.batch_code}` : ''}, account ${f.source_account_key}${line != null ? `, line ${line}` : ''}` });
        }
      }
    }
  }
  // (b) staged conversion rows (the earlier staging path) for this lot or account
  const staged = [];
  for (const bt of src.batches) {
    try {
      staged.push(...(await fetchAll(supabase, 'conversion_staged_rows', { select: 'id, batch_id, input_kind, line_no, row_data, vantaca_account_id, amount_cents, mapped_property_id', filters: { batch_id: bt.id, mapped_property_id: prop.property_id } })).map((r) => ({ r, bt })));
      for (const ks of chunks(keys)) staged.push(...(await fetchAll(supabase, 'conversion_staged_rows', { select: 'id, batch_id, input_kind, line_no, row_data, vantaca_account_id, amount_cents, mapped_property_id', filters: { batch_id: bt.id, vantaca_account_id: ks } })).map((r) => ({ r, bt })));
    } catch (e) { if (missingTable(e, 'conversion_staged_rows')) break; throw e; }
  }
  const seenStaged = new Set();
  for (const { r, bt } of staged) {
    if (seenStaged.has(r.id)) continue; seenStaged.add(r.id);
    const amt = Number(r.amount_cents || 0);
    if (amt <= 0) continue;
    const text = JSON.stringify(r.row_data || {});
    const byRef = tokens.length && carries(text, tokens);
    const byAmount = !byRef && amounts.has(amt) && looksLegal(text);
    if (!byRef && !byAmount) continue;
    findings.push({ kind: 'conversion_source', match: byRef ? 'reference' : 'amount', property_id: prop.property_id, source: 'conversion_staged_rows', id: r.id,
      date: d10((r.row_data || {}).date || (r.row_data || {}).transaction_date || (r.row_data || {}).charge_date), amount_cents: amt, description: String((r.row_data || {}).description || r.input_kind).slice(0, 200),
      detail: `staged conversion row, batch ${bt.batch_code}, line ${r.line_no}` });
  }

  findings.sort((a, b) => `${a.kind}|${a.source}|${a.id}`.localeCompare(`${b.kind}|${b.source}|${b.id}`));
  return { property_id: prop.property_id, account_keys: keys, legacy_history_available: historyAvailable, findings };
}

// ---- reasons + fingerprint --------------------------------------------------------
const REASON_TEXT = {
  trusted_posting: 'This invoice number was already billed to this property through Legal Review (another payable entry of the same invoice).',
  trusted_charge: 'The homeowner ledger already has a charge carrying this invoice number.',
  legacy_charge: 'The legacy (pre-conversion) ledger for this account has a charge that may be this invoice.',
  conversion_source: 'The conversion source history for this account has a charge that may be this invoice.',
};
function fingerprintOf(c) {
  const basis = { v: VERSION, status: c.status, reasons: c.reasons.map((r) => `${r.code}|${r.property_id || ''}`).sort(), cutover: c.cutover && c.cutover.gl_cutover_date,
    findings: c.findings.map((f) => `${f.kind}|${f.match}|${f.source}|${f.id}|${f.amount_cents}`).sort() };
  return crypto.createHash('sha256').update(JSON.stringify(basis)).digest('hex');
}

// Pure: the result from loaded facts (exported for tests).
function assemble({ invoiceNumber, tokens, invoiceDate, cutover, perProperty, sourceAccessible, checkedAt }) {
  const reasons = [];
  const notes = [];
  const findings = perProperty.flatMap((p) => p.findings);
  for (const p of perProperty) {
    for (const kind of Object.keys(REASON_TEXT)) {
      const fs = p.findings.filter((f) => f.kind === kind);
      if (!fs.length) continue;
      const strength = fs.some((f) => f.match === 'reference') ? 'carrying the invoice number' : 'of the same amount (no invoice number on the row)';
      reasons.push({ code: kind, property_id: p.property_id, text: `${REASON_TEXT[kind]} ${fs.length} match${fs.length === 1 ? '' : 'es'} ${strength}.` });
    }
  }
  if (!tokens.length) reasons.push({ code: 'no_invoice_number', text: 'The invoice has no usable invoice number, so earlier billing cannot be checked by number.' });
  const preCutover = !!(cutover.gl_cutover_date && invoiceDate && invoiceDate < cutover.gl_cutover_date);
  const unavailable = perProperty.filter((p) => !p.legacy_history_available);
  if (!cutover.gl_cutover_date) reasons.push({ code: 'cutover_unknown', text: 'This community has no conversion cutover date on record, so it cannot be told whether the legacy system already charged this invoice.' });
  else if (!invoiceDate) reasons.push({ code: 'invoice_date_missing', text: 'The invoice has no date, so it cannot be told whether it predates the conversion.' });
  else if (preCutover) {
    reasons.push({ code: 'pre_cutover', text: `The invoice is dated ${invoiceDate}, on or before the conversion cutoff (${cutover.cutoff_date}). The legacy system may have charged it before conversion, and the opening balance carries legacy legal charges as one Legal Fees line with no invoice numbers.` });
    for (const p of unavailable) reasons.push({ code: 'legacy_history_unavailable', property_id: p.property_id, text: 'Legacy transaction history for this account is unavailable, so a pre-conversion charge cannot be ruled out. Missing history is not proof the invoice was never billed.' });
  }
  if (!sourceAccessible) notes.push('The conversion source history could not be read on this system.');
  if (unavailable.length && !preCutover) notes.push('Legacy transaction history is unavailable for some accounts; the invoice is after the cutover, so this alone does not require verification.');
  const status = reasons.length ? 'verify' : 'clear';
  const out = { version: VERSION, status, required: status !== 'clear', checked_at: checkedAt, invoice: { number: invoiceNumber || null, tokens, date: invoiceDate || null },
    cutover: Object.assign({}, cutover, { pre_cutover: preCutover }), reasons, notes,
    properties: perProperty.map((p) => ({ property_id: p.property_id, account_keys: p.account_keys, legacy_history_available: p.legacy_history_available, finding_count: p.findings.length })),
    findings, findings_total: findings.length };
  out.fingerprint = fingerprintOf(out);
  out.findings = findings.slice(0, MAX_FINDINGS_SHOWN * Math.max(1, perProperty.length));
  return out;
}

function errorResult(err, checkedAt) {
  const out = { version: VERSION, status: 'error', required: true, checked_at: checkedAt, invoice: null, cutover: null,
    reasons: [{ code: 'detector_error', text: 'The prior billing check could not run, so earlier billing of this invoice cannot be ruled out. Check the homeowner history yourself before confirming.' }],
    notes: [], properties: [], findings: [], findings_total: 0, error: String((err && err.message) || err).slice(0, 300) };
  out.fingerprint = fingerprintOf(out);
  return out;
}

// The check for one invoice and the homeowner chargebacks it would post.
//   d:        the loaded review (lib/legal/review_data loadInvoice)
//   postings: [{ property_id, amount_cents, kind }] (plan.postings)
// Never throws: an error is a result that requires verification.
async function checkInvoice(supabase, d, postings, { now = () => new Date() } = {}) {
  const checkedAt = now().toISOString();
  try {
    const owners = (postings || []).filter((p) => p.kind === 'homeowner_chargeback' && p.property_id);
    if (!owners.length) return { version: VERSION, status: 'not_applicable', required: false, checked_at: checkedAt, reasons: [], notes: [], properties: [], findings: [], findings_total: 0, fingerprint: null };
    const inv = d.invoice || {};
    const communityId = inv.community_id;
    if (!communityId || !inv.id) throw new Error('invoice has no community or id');
    const invoiceNumber = d.invoiceNumber != null ? d.invoiceNumber : inv.invoice_number;
    const tokens = invoiceTokens(invoiceNumber);
    const invoiceDate = d10(inv.invoice_date);
    const cutover = await loadCutover(supabase, communityId);
    const src = await loadSourceSets(supabase, communityId);
    const ictx = await loadInvoiceContext(supabase, { communityId, apInvoiceId: inv.id, tokens });
    const byProp = new Map();
    for (const p of owners) byProp.set(p.property_id, (byProp.get(p.property_id) || 0) + Number(p.amount_cents || 0));
    const perProperty = [];
    const ctx = { communityId, apInvoiceId: inv.id, tokens, invoiceDate, cutover, totalCents: inv.total_cents };
    for (const [property_id, amount_cents] of byProp) perProperty.push(await detectForProperty(supabase, ctx, ictx, src, { property_id, amount_cents }));
    return assemble({ invoiceNumber, tokens, invoiceDate, cutover, perProperty, sourceAccessible: src.accessible, checkedAt });
  } catch (err) {
    console.error('[legal-review] prior billing check failed:', JSON.stringify({ invoice: d && d.invoice && d.invoice.id, error: err && err.message }));
    return errorResult(err, checkedAt);
  }
}

// ---- the recorded confirmation (migration 589) ---------------------------------------
async function verificationsReady(supabase) {
  const { error } = await supabase.from(VERIFICATION_TABLE).select('id', { head: true, count: 'exact' }).limit(1);
  if (error && missingTable(error, VERIFICATION_TABLE)) return false;
  if (error) throw error;
  return true;
}

async function loadVerifications(supabase, apInvoiceId) {
  const { data, error } = await supabase.from(VERIFICATION_TABLE).select('id, review_id, review_revision, detector_status, reasons, evidence_fingerprint, confirmed_by, confirmed_at, reason')
    .eq('ap_invoice_id', apInvoiceId).order('confirmed_at', { ascending: false }).limit(50);
  if (error && missingTable(error, VERIFICATION_TABLE)) return [];
  if (error) throw error;
  return data || [];
}

// Validate a reviewer's confirmation against the check just run. Pure.
//   confirmation: { confirmed: true, reason, fingerprint }
function confirmationProblem(check, confirmation) {
  if (!check || !check.required) return null;
  const c = confirmation || {};
  if (c.confirmed !== true) return { error: 'prior_billing_unverified', detail: 'This invoice may already have been billed to the homeowner. Review the evidence and confirm, with a reason, before posting.' };
  const reason = String(c.reason || '').trim();
  if (reason.length < 10) return { error: 'prior_billing_reason_required', detail: 'Say what you checked and why this charge is not a repeat (at least 10 characters).' };
  if (!c.fingerprint || c.fingerprint !== check.fingerprint) return { error: 'prior_billing_changed', detail: 'The prior billing evidence changed since you reviewed it. Review it again and confirm.' };
  return null;
}

async function recordVerification(supabase, { d, review, check, actor, actorUserId, reason }) {
  const row = {
    community_id: d.invoice.community_id, ap_invoice_id: d.invoice.id, review_id: review.id, review_revision: review.revision,
    property_ids: [...new Set((check.properties || []).map((p) => p.property_id).filter(Boolean))],
    invoice_number: (check.invoice && check.invoice.number) != null ? String(check.invoice.number) : (d.invoiceNumber != null ? String(d.invoiceNumber) : null),
    invoice_date: d10(d.invoice.invoice_date),
    detector_status: check.status === 'error' ? 'error' : 'verify',
    reasons: check.reasons || [],
    evidence: { cutover: check.cutover, notes: check.notes, properties: check.properties, findings: check.findings, findings_total: check.findings_total, error: check.error || null, checked_at: check.checked_at, version: check.version },
    evidence_fingerprint: check.fingerprint, confirmed_by: actor, confirmed_by_user_id: actorUserId || null, reason: String(reason).trim().slice(0, 2000),
  };
  const { data, error } = await supabase.from(VERIFICATION_TABLE).insert(row).select('id, confirmed_at').single();
  if (error && missingTable(error, VERIFICATION_TABLE)) return { ok: false, error: 'migration_pending' };
  if (error) throw Object.assign(new Error(`record prior billing verification: ${error.message}`), { cause: error });
  return { ok: true, id: data.id, confirmed_at: data.confirmed_at };
}

module.exports = { checkInvoice, assemble, errorResult, invoiceTokens, confirmationProblem, recordVerification, loadVerifications, verificationsReady, fingerprintOf, VERIFICATION_TABLE };

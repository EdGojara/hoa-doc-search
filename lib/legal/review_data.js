// ============================================================================
// lib/legal/review_data.js — Legal Invoice Review reads + draft validation
// (Issue #9 step 2: draft-only)
// ----------------------------------------------------------------------------
// Reads everything the review screen needs for one attorney invoice (lines, GL
// accounts, accrual state, the community's properties, owner tenures, owner
// names, bankruptcy and legal status, the saved draft) and validates a draft
// save. The server recomputes evidence, tenure and the bankruptcy stop on every
// save; the browser's copy of those is never trusted.
//
// DRAFT ONLY. Nothing here posts to the GL, reclassifies an accrual or writes a
// homeowner charge. The one write path is the legal_review_save_draft()
// function (migration 473), which writes only the review workpaper tables.
// ============================================================================
const { fetchAll, fetchAllQuery } = require('../db/fetch_all');
const S = require('./review_suggest');

// The attorney firms on file (migration 473 flags these by id). Used only to
// keep the list readable before 473 is applied; after that the flag decides.
const LEGAL_VENDOR_IDS = [
  '22488091-2642-489d-a84a-50c72fb05645',   // Winstead PC
  '35f76d51-0753-4f9f-b46d-df3c73d6092a',   // Daughtry & Farine, P.C.
  'ee565db3-2c94-4830-8855-ccea1740dfa7',   // RMWBH
];
const CLASSIFICATIONS = ['homeowner_recoverable', 'association_legal_expense', 'bedrock_corporate', 'needs_review'];
const CATEGORIES = ['attorney_fee', 'attorney_fee_other'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INVOICE_SELECT = 'id, community_id, vendor_id, vendor_invoice_number, invoice_date, due_date, total_cents, status, voided_at, '
  + 'posting_journal_entry_id, service_period_start, service_period_end, source_storage_path, intake_method';
const COMMUNITY_SELECT = 'id, name, management_status, management_end_date, books_of_record, financials_active';

const missingColumn = (e) => e && (e.code === '42703' || /is_legal_counsel/.test(e.message || ''));
const missingTable = (e) => e && (e.code === '42P01' || e.code === 'PGRST205' || /legal_invoice_reviews|schema cache/.test(e.message || ''));

// Why a community's legal invoices are view-only here (or null when editable).
function readOnlyReason(c) {
  if (!c) return 'Community not found.';
  const ms = c.management_status;
  if (ms === 'terminating' || ms === 'terminated') return `Leaving Bedrock${c.management_end_date ? ` (last day ${c.management_end_date})` : ''}: view only.`;
  if (ms === 'prospect') return 'Prospect: view only.';
  if (c.financials_active === false) return 'We don’t keep the books for this community: view only.';
  if (c.books_of_record && c.books_of_record !== 'trusted') return `Books of record are in ${c.books_of_record === 'vantaca' ? 'Vantaca' : c.books_of_record}: view only.`;
  return null;
}

function isFormerClient(c) {
  return !!c && (c.management_status === 'terminating' || c.management_status === 'terminated');
}

async function legalVendors(supabase) {
  const { data, error } = await supabase.from('vendors').select('id, name').eq('is_legal_counsel', true).order('name');
  if (!error) return { vendors: data || [], flag_ready: true };
  if (!missingColumn(error)) throw error;
  const r = await supabase.from('vendors').select('id, name').in('id', LEGAL_VENDOR_IDS).order('name');
  if (r.error) throw r.error;
  return { vendors: r.data || [], flag_ready: false };
}

async function reviewTablesReady(supabase) {
  const { error } = await supabase.from('legal_invoice_reviews').select('id', { head: true, count: 'exact' }).limit(1);
  if (!error) return true;
  if (missingTable(error)) return false;
  throw error;
}

// ---- list ------------------------------------------------------------------------
const LIST_CAP = 500;
async function listInvoices(supabase) {
  const { vendors, flag_ready } = await legalVendors(supabase);
  const schemaReady = flag_ready && await reviewTablesReady(supabase);
  if (!vendors.length) return { invoices: [], schema_ready: schemaReady, truncated: false };
  const { data, error } = await supabase.from('ap_invoices')
    .select(INVOICE_SELECT + ', vendors(name), communities(' + COMMUNITY_SELECT + ')')
    .in('vendor_id', vendors.map((v) => v.id)).is('voided_at', null)
    .order('invoice_date', { ascending: false }).order('id').limit(LIST_CAP);
  if (error) throw error;
  // A former client (Bedrock no longer manages it) is not active AP work (Ed 2026-10-12):
  // its invoices stay on record, untouched, and open by id, but leave the working list.
  const all = data || [];
  const rows = all.filter((i) => !isFormerClient(i.communities));
  const formerHidden = all.length - rows.length;
  let reviews = new Map();
  if (schemaReady && rows.length) {
    const r = await supabase.from('legal_invoice_reviews').select('ap_invoice_id, revision, updated_at, updated_by')
      .in('ap_invoice_id', rows.map((x) => x.id)).limit(LIST_CAP);
    if (r.error) throw r.error;
    reviews = new Map((r.data || []).map((x) => [x.ap_invoice_id, x]));
  }
  return {
    schema_ready: schemaReady,
    truncated: all.length >= LIST_CAP,
    former_clients_hidden: formerHidden,
    invoices: rows.map((i) => {
      const rv = reviews.get(i.id);
      return {
        id: i.id, vendor: i.vendors ? i.vendors.name : null, invoice_number: i.vendor_invoice_number, invoice_date: i.invoice_date,
        total_cents: Number(i.total_cents || 0), ap_status: i.status, accrued: !!i.posting_journal_entry_id,
        community: i.communities ? { id: i.communities.id, name: i.communities.name } : null,
        read_only: readOnlyReason(i.communities),
        review: rv ? { revision: rv.revision, updated_at: rv.updated_at, updated_by: rv.updated_by } : null,
      };
    }),
  };
}

// ---- one invoice -----------------------------------------------------------------
async function loadContext(supabase, communityId) {
  const [properties, tenures, owners, pes, arc] = await Promise.all([
    fetchAll(supabase, 'properties', { select: 'id, street_address, unit, normalized_address, trusted_account_number, vantaca_account_id', filters: { community_id: communityId } }),
    fetchAll(supabase, 'ownership_tenures', { select: 'id, property_id, kind, start_date, end_date, origin', filters: { community_id: communityId } }),
    // Owner names per tenure. property_ownerships has no community_id, so scope
    // through the property (inner join) rather than an unbounded id list.
    fetchAllQuery(() => supabase.from('property_ownerships')
      .select('id, property_id, tenure_id, contacts(full_name), properties!inner(community_id)')
      .eq('properties.community_id', communityId)),
    fetchAllQuery(() => supabase.from('property_enforcement_states').select('id, property_id, state')
      .eq('community_id', communityId).is('ended_at', null)),
    fetchAllQuery(() => supabase.from('ar_account_collections')
      .select('id, property_id, collection_status, bankruptcy_petition_date, bankruptcy_discharge_date, bankruptcy_dismissed_date')
      .eq('community_id', communityId)),
  ]);
  const bankrupt = new Set();
  const legalStates = {};
  for (const s of pes) {
    if (!s.property_id) continue;
    if (s.state === 'in_bankruptcy') bankrupt.add(s.property_id);
    else if (s.state !== 'current') legalStates[s.property_id] = s.state;
  }
  for (const a of arc) {
    if (!a.property_id) continue;
    const open = !a.bankruptcy_discharge_date && !a.bankruptcy_dismissed_date;
    if (open && (a.collection_status === 'bankruptcy' || a.bankruptcy_petition_date)) bankrupt.add(a.property_id);
  }
  return {
    properties,
    tenures,
    owners: owners.map((o) => ({ property_id: o.property_id, tenure_id: o.tenure_id, name: o.contacts ? o.contacts.full_name : null })).filter((o) => o.name),
    bankruptcyPropertyIds: [...bankrupt],
    legalStates,
  };
}

async function loadSavedDraft(supabase, invoiceId) {
  // approved_* arrive with migration 508; before it, read without them.
  const REVIEW_COLS = 'id, revision, status, created_by, created_at, updated_by, updated_at';
  let { data: review, error } = await supabase.from('legal_invoice_reviews')
    .select(REVIEW_COLS + ', approved_revision, approved_by, approved_at').eq('ap_invoice_id', invoiceId).maybeSingle();
  if (error && (error.code === '42703' || /approved_/.test(error.message || ''))) {
    ({ data: review, error } = await supabase.from('legal_invoice_reviews').select(REVIEW_COLS).eq('ap_invoice_id', invoiceId).maybeSingle());
  }
  if (error) throw error;
  if (!review || !review.revision) return review ? { review, items: [] } : null;
  // extraction_id (migration 474) is the saved item's provenance: the exact
  // append-only PDF read it relied on. Read it back as saved, never swapped
  // for whatever read is latest. Before 474 the column doesn't exist yet.
  const ITEM_COLS = 'id, sort_order, source_line_ids, source_text, matter_ref, amount_cents, service_date, service_period_start, service_period_end, service_date_source, created_by, created_at';
  const itemsQuery = (cols) => fetchAllQuery(() => supabase.from('legal_invoice_items').select(cols)
    .eq('review_id', review.id).eq('revision', review.revision).eq('is_active', true));
  const itemsWithProvenance = itemsQuery(ITEM_COLS + ', extraction_id').catch((e) => {
    if (e && (e.code === '42703' || /extraction_id/.test(e.message || ''))) return itemsQuery(ITEM_COLS);
    throw e;
  });
  const [items, allocs, events] = await Promise.all([
    itemsWithProvenance,
    fetchAllQuery(() => supabase.from('legal_invoice_allocations')
      .select('id, item_id, amount_cents, classification, property_id, tenure_id, charge_category, tenure_match, confidence, bankruptcy_stop, evidence, suggested, note')
      .eq('review_id', review.id).eq('revision', review.revision).eq('is_active', true)),
    supabase.from('legal_invoice_review_events').select('revision, action, actor, summary, created_at')
      .eq('review_id', review.id).order('created_at', { ascending: false }).limit(20),
  ]);
  if (events.error) throw events.error;
  const byItem = new Map();
  for (const a of allocs) { if (!byItem.has(a.item_id)) byItem.set(a.item_id, []); byItem.get(a.item_id).push(Object.assign({}, a, { amount_cents: Number(a.amount_cents) })); }
  // The reads the saved items point at (they may be older than the latest).
  const readIds = [...new Set(items.map((it) => it.extraction_id).filter(Boolean))];
  let reads = [];
  if (readIds.length) {
    const { data: rd, error: re } = await supabase.from('legal_invoice_extractions').select('id, status, created_at, created_by').in('id', readIds);
    if (re) throw re;
    reads = rd || [];
  }
  return {
    review,
    reads,
    events: events.data || [],
    items: items.sort((a, b) => a.sort_order - b.sort_order).map((it) => Object.assign({}, it, {
      amount_cents: Number(it.amount_cents),
      allocations: (byItem.get(it.id) || []).sort((a, b) => b.amount_cents - a.amount_cents),
    })),
  };
}

// ---- the attorney-PDF extraction (step 2b) ------------------------------------
// Latest extraction for the invoice, or null (also null before migration 474).
async function loadLatestExtraction(supabase, invoiceId) {
  const { data, error } = await supabase.from('legal_invoice_extractions')
    .select('id, status, model, prompt_version, source_sha256, payable_fingerprint, matters, line_map, header, problems, error, duration_ms, created_by, created_at')
    .eq('ap_invoice_id', invoiceId).order('created_at', { ascending: false }).limit(1);
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205' || /legal_invoice_extractions/.test(error.message || '')) return null;
    throw error;
  }
  return (data && data[0]) || null;
}
// An extraction feeds suggestions only when it reconciled ('valid') AND it
// still describes the payable's current lines (a line edited since the read
// makes it stale: it is shown, never used).
// The payable as it stood when the PDF was read: every fact the proof and the
// line mapping depend on. A read is bound to this fingerprint; if any of it
// changes afterwards (a line's amount or text, the total, the invoice number
// or date, a line added or removed), the read is stale: never reused, never
// used. Lines with a zero amount play no part in the proof and are left out.
function payableSnapshot(invoice, invoiceNumber, lines) {
  return {
    ap_invoice_id: invoice.id,
    invoice_number: invoiceNumber == null ? null : String(invoiceNumber),
    invoice_date: invoice.invoice_date || null,
    total_cents: Number(invoice.total_cents || 0),
    lines: (lines || []).filter((l) => Number(l.amount_cents) !== 0)
      .map((l) => ({ id: l.id, line_number: l.line_number == null ? null : Number(l.line_number), amount_cents: Number(l.amount_cents), description: l.description == null ? null : String(l.description) }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}
function payableFingerprint(snapshot) {
  return require('crypto').createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

// current: { fingerprint, lines } for the payable as it is now.
function usableExtraction(x, current) {
  const lines = (current && current.lines) || [];
  if (!x) return { ok: false, reason: 'The invoice PDF hasn’t been read yet.' };
  if (x.status === 'failed') return { ok: false, reason: 'The last read of the invoice PDF failed: ' + (x.error || 'unknown error') + '.' };
  if (x.status !== 'valid') return { ok: false, reason: 'The invoice PDF was read but didn’t reconcile to the payable, so it isn’t used for suggestions.' };
  if (!x.payable_fingerprint || !current || x.payable_fingerprint !== current.fingerprint) {
    return { ok: false, stale: true, reason: 'The payable changed after the PDF was read (a line’s amount or text, the total, the invoice number or date, or its lines). Read the PDF again.' };
  }
  const live = lines.filter((l) => l.amount_cents !== 0).map((l) => l.id).sort();
  const mapped = Object.keys(x.line_map || {}).sort();
  if (live.length !== mapped.length || live.some((id, i) => id !== mapped[i])) return { ok: false, stale: true, reason: 'The payable’s lines changed after the PDF was read. Read it again.' };
  return { ok: true, reason: null };
}

// Read the invoice's stored PDF into matters and record the result (append-
// only). One model call per read; a previous completed read of the SAME file
// with the SAME prompt against the SAME payable (fingerprint) is returned
// instead unless force is set. A failed read
// is recorded too (with why), never swallowed. Writes only the workpaper
// table legal_invoice_extractions.
//   deps: { extract(buffer) → { raw, model, prompt_version, duration_ms } }
// Returns { extraction_id, status, reused } or { error, http }.
async function readInvoicePdf(supabase, d, actor, { force = false, deps } = {}) {
  const crypto = require('crypto');
  const M = require('./pdf_matters');
  const snap = payableSnapshot(d.invoice, d.invoiceNumber, d.lines);
  const fp = payableFingerprint(snap);
  const X = deps || require('./pdf_extract');
  if (!d.sourcePath) return { http: 409, error: 'no_invoice_file', detail: 'This payable has no stored invoice PDF to read.' };
  const probe = await supabase.from('legal_invoice_extractions').select('id', { head: true, count: 'exact' }).limit(1);
  if (probe.error) {
    if (probe.error.code === '42P01' || probe.error.code === 'PGRST205' || /legal_invoice_extractions/.test(probe.error.message || '')) return { http: 409, error: 'migration_pending', detail: 'Reading the invoice PDF turns on once migration 474 is applied.' };
    throw probe.error;
  }
  const { data: blob, error: de } = await supabase.storage.from('documents').download(d.sourcePath);
  if (de || !blob) return { http: 404, error: 'file_not_found', detail: 'The stored invoice PDF could not be opened.' };
  const buf = Buffer.from(await blob.arrayBuffer());
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const promptVersion = X.PROMPT_VERSION || 'unknown';
  if (!force) {
    const { data: prior, error: pe } = await supabase.from('legal_invoice_extractions').select('id, status')
      .eq('ap_invoice_id', d.invoice.id).eq('source_sha256', sha).eq('prompt_version', promptVersion).eq('payable_fingerprint', fp).neq('status', 'failed')
      .order('created_at', { ascending: false }).limit(1);
    if (pe) throw pe;
    if (prior && prior[0]) return { extraction_id: prior[0].id, status: prior[0].status, reused: true };
  }
  const base = { ap_invoice_id: d.invoice.id, community_id: d.invoice.community_id, source_storage_path: d.sourcePath, source_sha256: sha,
    payable_fingerprint: fp, payable_snapshot: snap, created_by: actor };
  let row;
  try {
    const out = await X.extractLegalInvoice(buf);
    const a = M.assessExtraction(out.raw, { total_cents: d.invoice.total_cents, vendor_invoice_number: d.invoiceNumber, invoice_date: d.invoice.invoice_date }, d.lines);
    row = Object.assign(base, { model: out.model, prompt_version: out.prompt_version, status: a.status, raw: out.raw, matters: a.matters, line_map: a.line_map,
      header: a.header, problems: a.problems, duration_ms: out.duration_ms || null });
  } catch (err) {
    console.warn('[legal-review] PDF read failed', JSON.stringify({ invoice: d.invoice.id, error: err.message }));
    row = Object.assign(base, { model: X.MODEL || 'unknown', prompt_version: promptVersion, status: 'failed', error: String(err.message || err).slice(0, 1000) });
  }
  const { data: ins, error: ie } = await supabase.from('legal_invoice_extractions').insert(row).select('id, status').single();
  if (ie) throw ie;
  console.log('[legal-review] PDF read', JSON.stringify({ invoice: d.invoice.id, extraction: ins.id, status: ins.status, matters: (row.matters || []).length, problems: (row.problems || []).length, actor }));
  return { extraction_id: ins.id, status: ins.status, reused: false };
}

// Everything the screen (and a save) needs. Returns null when the invoice is
// not an attorney invoice (the review never widens to other vendors).
// cache (optional, for loading many invoices in one request): reuses the
// legal vendor list and each community's context instead of re-reading them.
async function loadInvoice(supabase, invoiceId, cache) {
  const { vendors, flag_ready } = cache && cache.vendors ? cache.vendors : await legalVendors(supabase);
  if (cache && !cache.vendors) cache.vendors = { vendors, flag_ready };
  const { data: inv, error } = await supabase.from('ap_invoices').select(INVOICE_SELECT + ', vendors(name)').eq('id', invoiceId).maybeSingle();
  if (error) throw error;
  if (!inv || !vendors.some((v) => v.id === inv.vendor_id)) return null;
  const [{ data: community, error: ce }, lines] = await Promise.all([
    supabase.from('communities').select(COMMUNITY_SELECT).eq('id', inv.community_id).maybeSingle(),
    fetchAllQuery(() => supabase.from('ap_invoice_lines').select('id, line_number, description, amount_cents, gl_account_id').eq('invoice_id', invoiceId), { orderBy: 'line_number' }),
  ]);
  if (ce) throw ce;
  const accountIds = [...new Set(lines.map((l) => l.gl_account_id).filter(Boolean))];
  let accounts = new Map();
  if (accountIds.length) {
    const { data: coa, error: ae } = await supabase.from('chart_of_accounts').select('id, account_number, account_name').in('id', accountIds);
    if (ae) throw ae;
    accounts = new Map((coa || []).map((a) => [a.id, a]));
  }
  const schemaReady = flag_ready && await reviewTablesReady(supabase);
  const [ctx, saved, extraction] = await Promise.all([
    cache ? (cache.ctx[inv.community_id] = cache.ctx[inv.community_id] || loadContext(supabase, inv.community_id)).then((c) => Object.assign({}, c)) : loadContext(supabase, inv.community_id),
    schemaReady ? loadSavedDraft(supabase, invoiceId) : null,
    loadLatestExtraction(supabase, invoiceId),
  ]);
  const invoice = {
    id: inv.id, vendor: inv.vendors ? inv.vendors.name : null, invoice_number: inv.vendor_invoice_number,
    invoice_date: inv.invoice_date, due_date: inv.due_date, total_cents: Number(inv.total_cents || 0), ap_status: inv.status,
    voided: !!inv.voided_at, accrued: !!inv.posting_journal_entry_id, has_file: !!inv.source_storage_path,
    service_period_start: inv.service_period_start, service_period_end: inv.service_period_end, community_id: inv.community_id,
  };
  const shapedLines = lines.map((l) => {
    const a = accounts.get(l.gl_account_id);
    return { id: l.id, line_number: l.line_number, description: l.description, amount_cents: Number(l.amount_cents || 0),
      account: a ? `${a.account_number} ${a.account_name}` : null };
  });
  const snapshot = payableSnapshot(invoice, inv.vendor_invoice_number, shapedLines);
  const payable = { snapshot, fingerprint: payableFingerprint(snapshot), lines: shapedLines };
  const usable = usableExtraction(extraction, payable);
  if (usable.ok) ctx.extraction = { id: extraction.id, matters: extraction.matters, line_map: extraction.line_map };
  return { invoice, community, lines: shapedLines, ctx, saved, schemaReady, extraction, extractionUse: usable, payable, sourcePath: inv.source_storage_path || null, invoiceNumber: inv.vendor_invoice_number, readOnly: invoice.voided ? 'This payable is void: view only.' : readOnlyReason(community) };
}

// The screen payload: suggestions from the engine, plus the saved draft if any.
function detailPayload(d) {
  const suggestion = S.suggestReview(d.invoice, d.lines, d.ctx);
  const props = new Map(d.ctx.properties.map((p) => [p.id, p]));
  const label = (id) => { const p = props.get(id); return p ? [p.street_address, p.unit].filter(Boolean).join(' #') : null; };
  const owners = new Map();
  for (const o of d.ctx.owners) { const k = o.property_id + '|' + (o.tenure_id || ''); if (!owners.has(k)) owners.set(k, []); owners.get(k).push(o.name); }
  const decorate = (items) => items.map((it) => Object.assign({}, it, {
    service_basis: it.service_basis || S.describeBasis({ date: it.service_date, start: it.service_period_start, end: it.service_period_end, source: it.service_date_source }),
    allocations: it.allocations.map((a) => Object.assign({}, a, {
    property_label: a.property_id ? label(a.property_id) : null,
    owner_names: a.property_id && a.tenure_id ? owners.get(a.property_id + '|' + a.tenure_id) || [] : [],
  })) }));
  const draftItems = d.saved && d.saved.items && d.saved.items.length ? decorate(d.saved.items) : null;
  return {
    invoice: d.invoice,
    community: d.community ? { id: d.community.id, name: d.community.name } : null,
    lines: d.lines,
    read_only: d.readOnly,
    schema_ready: d.schemaReady,
    suggestion: { items: withTriage(decorate(suggestion.items)), reconciliation: suggestion.reconciliation, summary: S.summarize(d.invoice.total_cents, suggestion.items) },
    draft: draftItems ? { items: withTriage(draftItems), reconciliation: S.reconcile(d.invoice.total_cents, draftItems), freshness: draftFreshness(d),
      summary: staleSummary(S.summarize(d.invoice.total_cents, draftItems), draftFreshness(d)),
      // Which PDF read each saved item relied on, as saved; flagged when a
      // newer read exists (the saved revision still points at its own).
      reads: (d.saved.reads || []).map((r) => ({ id: r.id, status: r.status, created_at: r.created_at, created_by: r.created_by,
        is_latest: !!(d.extraction && d.extraction.id === r.id) })) } : null,
    revision: d.saved && d.saved.review ? d.saved.review.revision : 0,
    review: d.saved ? d.saved.review : null,
    events: d.saved ? d.saved.events || [] : [],
    extraction: d.extraction ? {
      id: d.extraction.id, status: d.extraction.status, used: !!(d.extractionUse && d.extractionUse.ok), note: d.extractionUse ? d.extractionUse.reason : null,
      created_at: d.extraction.created_at, created_by: d.extraction.created_by, problems: d.extraction.problems || [], error: d.extraction.error || null,
      matters: (d.extraction.matters || []).map((m) => ({ index: m.index, matter_ref: m.matter_ref, section_heading: m.section_heading, title: m.title, work_type: m.work_type,
        property_address: m.property_address, total_cents: m.total_cents, entries: (m.entries || []).length, service_basis: m.service_basis ? S.describeBasis(m.service_basis) : null,
        referenced_dates: m.referenced_dates || [] })),
    } : null,
    extraction_note: d.extractionUse ? d.extractionUse.reason : null,
  };
}

// Is a saved draft still about the payable and evidence as they are NOW?
// Uses the existing freshness facts, not a parallel rule:
//   - the payable: every non-zero line in exactly one saved item, each item's
//     amount and text equal to its lines today (the same facts the payable
//     fingerprint covers);
//   - the PDF read: an item that relied on a read must still be backed by the
//     current, usable (fingerprint-bound) read; and a usable read that arrived
//     after a draft made without one is new evidence to re-review.
// A stale draft is shown as "out of date" and can never be Ready / Accepted.
function draftFreshness(d) {
  const items = (d.saved && d.saved.items) || [];
  if (!items.length) return { stale: false, reasons: [] };
  const reasons = [];
  const byId = new Map(d.lines.map((l) => [l.id, l]));
  const live = d.lines.filter((l) => l.amount_cents !== 0);
  const seen = new Map();
  let payableChanged = false;
  for (const it of items) {
    const ls = (it.source_line_ids || []).map((id) => byId.get(id));
    if (ls.some((l) => !l)) { payableChanged = true; break; }
    ls.forEach((l) => seen.set(l.id, (seen.get(l.id) || 0) + 1));
    const amount = ls.reduce((s, l) => s + l.amount_cents, 0);
    const text = ls.map((l) => String(l.description || '').replace(/\s+/g, ' ').trim()).join(' | ').slice(0, 2000);
    if (amount !== Number(it.amount_cents) || (it.source_text != null && text !== it.source_text)) { payableChanged = true; break; }
  }
  if (!payableChanged && (live.some((l) => seen.get(l.id) !== 1) || [...seen.keys()].some((id) => !live.some((l) => l.id === id)))) payableChanged = true;
  if (payableChanged) reasons.push('The payable changed after this draft was saved (its lines, amounts or text).');
  const usable = d.extractionUse && d.extractionUse.ok ? d.extraction : null;
  const relied = [...new Set(items.map((it) => it.extraction_id).filter(Boolean))];
  if (relied.length && (!usable || relied.some((id) => id !== usable.id))) {
    reasons.push(usable ? 'The attorney’s PDF was read again after this draft was saved; the draft relied on an earlier read.' : 'The PDF read this draft relied on no longer describes the payable.');
  } else if (!relied.length && usable) {
    reasons.push('The attorney’s PDF has been read since this draft was saved; re-review with that evidence.');
  }
  return { stale: reasons.length > 0, reasons };
}

// A stale draft is never acceptable as it stands.
function staleSummary(s, fresh) { return fresh.stale ? Object.assign({}, s, { stale: true, stale_reasons: fresh.reasons, can_accept: false }) : s; }

function withTriage(items) { return items.map((it) => Object.assign({}, it, { triage: S.triageItem(it) })); }

// The proposed outcome of every attorney invoice, for the list (exceptions
// first). Loads each invoice's detail with a shared cache, a few at a time.
async function listSummaries(supabase) {
  const list = await listInvoices(supabase);
  const cache = { ctx: {} };
  const ids = list.invoices.map((i) => i.id);
  const out = {};
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        const d = await loadInvoice(supabase, id, cache);
        if (!d) continue;
        const p = detailPayload(d);
        const use = p.draft || p.suggestion;
        out[id] = { source: p.draft ? 'draft' : 'suggestion', revision: p.revision, stale: !!(p.draft && p.draft.freshness.stale),
          pdf: p.extraction ? (p.extraction.used ? 'in_use' : p.extraction.status) : 'not_read', summary: use.summary };
      } catch (err) {
        console.warn('[legal-review] summary failed', JSON.stringify({ invoice: id, error: err.message }));
        out[id] = { error: 'Couldn’t work out this invoice’s proposed treatment.' };
      }
    }
  }
  await Promise.all([0, 1, 2, 3].map(worker));
  return { generated_at: new Date().toISOString(), summaries: out };
}

// ---- draft validation (pure over a loaded invoice) --------------------------------
// body: { base_revision, items:[{ source_line_ids, matter_ref, service_date,
//         allocations:[{ amount_cents, classification, property_id, charge_category, note }] }] }
// service_date is a staff-entered point date (optional). Without one, the
// server derives the basis from the item's own line text, then the invoice's
// service period (kept as a range), exactly as the suggestions do.
// Returns { errors:[...] } or { items } ready for legal_review_save_draft().
// actor: who is saving (recorded on any confirmation they make).
function buildDraft(d, body, actor) {
  const errors = [];
  const err = (m) => { if (errors.length < 50) errors.push(m); };
  if (!body || !Array.isArray(body.items)) return { errors: ['items must be a list'] };
  if (!body.items.length) return { errors: ['a draft needs at least one item'] };
  if (body.items.length > 500) return { errors: ['too many items (max 500)'] };
  const ix = S.buildIndex(d.ctx);
  const lineById = new Map(d.lines.map((l) => [l.id, l]));
  const used = new Map();
  const items = body.items.map((raw, i) => {
    const n = i + 1;
    const ids = Array.isArray(raw && raw.source_line_ids) ? raw.source_line_ids.map(String) : [];
    if (!ids.length) err(`item ${n}: pick at least one invoice line`);
    for (const id of ids) {
      if (!lineById.has(id)) err(`item ${n}: a line is not on this invoice`);
      else if (used.has(id)) err(`item ${n}: line ${lineById.get(id).line_number} is already in item ${used.get(id)}`);
      else used.set(id, n);
    }
    const lines = ids.map((id) => lineById.get(id)).filter(Boolean);
    const amount = lines.reduce((s, l) => s + l.amount_cents, 0);
    if (lines.length && amount === 0) err(`item ${n}: its lines total zero`);
    const text = lines.map((l) => String(l.description || '').replace(/\s+/g, ' ').trim()).join(' | ').slice(0, 2000);
    let staffDate = raw && raw.service_date ? String(raw.service_date) : null;
    if (staffDate && (!DATE.test(staffDate) || Number.isNaN(Date.parse(staffDate + 'T12:00:00Z')))) { err(`item ${n}: service date is not a date`); staffDate = null; }
    // What the lines (and, when they are one PDF matter, the attorney's PDF)
    // say. Recomputed here on every save; the browser's copy is never used.
    const sig = S.itemSignals(ix, d.invoice, lines, d.ctx.extraction || null);
    const derived = sig.basis;
    const basis = staffDate && staffDate !== derived.date ? { date: staffDate, start: null, end: null, source: 'staff' } : derived;
    const matterRef = (raw && raw.matter_ref ? String(raw.matter_ref).trim().slice(0, 200) : '') || sig.matter_ref || null;

    // What the text itself says (server-side, never the browser's copy).
    const ev = sig.ev;
    const cls = sig.cls;
    const textMatch = sig.match;
    const allocsIn = Array.isArray(raw && raw.allocations) ? raw.allocations : [];
    if (!allocsIn.length) err(`item ${n}: needs at least one allocation`);
    if (allocsIn.length > 50) err(`item ${n}: too many allocations (max 50)`);
    const allocations = allocsIn.slice(0, 50).map((a, j) => {
      const tag = `item ${n}, allocation ${j + 1}`;
      const cents = Number(a && a.amount_cents);
      if (!Number.isInteger(cents) || cents === 0) err(`${tag}: amount must be a non-zero whole number of cents`);
      const classification = a && a.classification;
      if (!CLASSIFICATIONS.includes(classification)) err(`${tag}: unknown classification`);
      let pid = a && a.property_id ? String(a.property_id) : null;
      if (pid && (!UUID.test(pid) || !ix.props[pid])) { err(`${tag}: that property is not in this community`); pid = null; }
      if (classification === 'homeowner_recoverable' && !pid) err(`${tag}: a homeowner-recoverable charge needs a property`);
      let category = a && a.charge_category ? String(a.charge_category) : null;
      if (category && !CATEGORIES.includes(category)) { err(`${tag}: unknown charge category`); category = null; }
      if (category && classification !== 'homeowner_recoverable') category = null;   // only a recoverable charge carries one
      const note = a && a.note ? String(a.note).trim().slice(0, 1000) || null : null;

      let out;
      if (pid) {
        const staffPicked = pid !== textMatch.property_id || !!textMatch.conflict;
        const match = staffPicked
          ? { property_id: pid, via: {}, evidence: [{ kind: 'staff_selected', value: 'property chosen by staff' }].concat(textMatch.property_id && textMatch.property_id !== pid ? [{ kind: 'staff_override', value: 'the line text points at a different property' }] : []) }
          : textMatch;
        out = S.assess(ix, match, ev, cls, basis, d.invoice.invoice_date);
        if (staffPicked) out.confidence = 'none';
      } else {
        out = { property_id: null, tenure_id: null, tenure_match: 'not_applicable', confidence: 'none', bankruptcy_stop: !!cls.bankruptcy,
          evidence: textMatch.evidence.filter((e) => e.kind === 'pdf_matter' || e.kind === 'work_type').concat(cls.bankruptcy ? [{ kind: 'bankruptcy', value: 'the bill mentions bankruptcy' }] : [])
            // Saving keeps what the suggestion saw: association work printed on the line.
            .concat(classification === 'association_legal_expense' && cls.association && !textMatch.evidence.some((e) => e.kind === 'work_type') ? [{ kind: 'work_type', value: 'association / corporate work, no property named: supported by the line text' }] : []) };
      }
      const suggested = !!pid && pid === textMatch.property_id && !textMatch.conflict;
      return {
        amount_cents: cents, classification, property_id: pid, tenure_id: out.tenure_id || null,
        charge_category: category, tenure_match: out.tenure_match, confidence: out.confidence,
        bankruptcy_stop: !!out.bankruptcy_stop,
        // A person's confirmation of thinner evidence (a medium match, a model-
        // only work type) is an attestation by the signed-in actor, recorded
        // on the allocation. It never clears a hard stop (see triageItem).
        evidence: (a && a.confirmed === true ? out.evidence.concat([{ kind: 'staff_confirmed', value: 'confirmed by ' + (actor || 'staff') + ' on ' + new Date().toISOString().slice(0, 10) }]) : out.evidence)
          // An agent's routine determination (Ed 2026-10-12): recorded with its basis, the agent and the
          // date; it clears only a SOFT exception (triageItem). Only an AI agent account records one.
          .concat(a && a.determination && /-ai@/i.test(String(actor || '')) && String(a.determination.basis || '').trim().length >= 20
            ? [Object.assign({ kind: 'agent_determination', agent: actor, confidence: 'high', basis: String(a.determination.basis).trim().slice(0, 600), at: a.determination.at || new Date().toISOString().slice(0, 10) },
              // The research question this determination answers (Amanda's outcome reason), so a
              // re-run that raises the SAME question keeps the decision and a NEW one reopens it.
              a.determination.resolves ? { resolves: String(a.determination.resolves).slice(0, 300) } : {})] : [])
          // Kat's evaluation of a DISMISSED bankruptcy (Ed 2026-12-04): recorded only by Kat's own account, or carried
          // forward unchanged from the saved draft (same property, same basis). triageItem decides what it clears.
          .concat(katEvaluation(d, a, pid, actor)),
        suggested, note,
      };
    });
    return { source_line_ids: ids, source_text: text, matter_ref: matterRef, amount_cents: amount, service_date: basis.date,
      service_period_start: basis.start, service_period_end: basis.end, service_date_source: basis.source,
      service_basis: S.describeBasis(basis), extraction_id: sig.extraction_id || null, allocations };
  });
  // Every invoice line with an amount belongs to exactly one item.
  const missing = d.lines.filter((l) => l.amount_cents !== 0 && !used.has(l.id));
  if (missing.length) err(`${missing.length === 1 ? 'line' : 'lines'} ${missing.map((l) => l.line_number).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in any item`);
  if (errors.length) return { errors };
  return { items, reconciliation: S.reconcile(d.invoice.total_cents, items) };
}

// Kat's recorded bankruptcy evaluation for one allocation being saved, or none.
function katEvaluation(d, a, pid, actor) {
  const e = a && a.bankruptcy_evaluation;
  if (!e || !pid || String(e.basis || '').trim().length < 20 || !['dismissed', 'discharged', 'active'].includes(e.status) || !['permitted', 'not_permitted'].includes(e.conclusion)) return [];
  const entry = { kind: 'kat_bankruptcy_evaluation', agent: e.agent || actor, status: e.status, conclusion: e.conclusion, basis: String(e.basis).trim().slice(0, 1000),
    restrictions: e.restrictions ? String(e.restrictions).trim().slice(0, 600) : null, at: e.at || new Date().toISOString().slice(0, 10) };
  if (/^kat-ai@/i.test(String(actor || ''))) return [Object.assign(entry, { agent: actor })];
  const saved = ((d.saved && d.saved.items) || []).flatMap((it) => it.allocations || []).filter((x) => x.property_id === pid)
    .flatMap((x) => x.evidence || []).filter((x) => x && x.kind === 'kat_bankruptcy_evaluation');
  return saved.some((x) => x.basis === entry.basis && x.conclusion === entry.conclusion && x.status === entry.status) ? [saved.find((x) => x.basis === entry.basis)] : [];
}

module.exports = { isFormerClient, draftFreshness, listSummaries, loadSavedDraft, payableSnapshot, payableFingerprint, readInvoicePdf, loadLatestExtraction, usableExtraction, LEGAL_VENDOR_IDS, readOnlyReason, legalVendors, reviewTablesReady, listInvoices, loadInvoice, loadContext, detailPayload, buildDraft };

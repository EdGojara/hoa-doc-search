// ============================================================================
// Payment Terms (Ed 2026-12-03): versioned terms and the homeowner's acceptance.
//
// Homeowners affirmatively accept the published Payment Terms (unchecked box +
// link to read them) before authorizing a one-time payment and before enrolling
// in AutoPay. Each acceptance records who, when (server time), which version
// (id + content hash), the exact consent and E-SIGN wording shown, the
// authorization it belongs to and a snapshot of the fee schedule and quote.
//
// Storage: migration 647 (payment_terms_versions, payment_terms_acceptances).
// The database enforces: one published version; text frozen once out of draft;
// versions never deleted; acceptances append-only and only of the published
// version with matching hash and wording.
//
// FAIL-CLOSED: until the owner publishes a version (or while the tables do not
// exist yet), publishedTerms() refuses, and homeowner payment refuses with it.
// The owner's $1.00 live verification and staff tests do not need terms
// (termsRequired()).
//
// For the AutoPay flow (lib/payments/autopay.js, other builder):
//   const T = require('./terms');
//   const pub = await T.publishedTerms(supabase);            // refuse if !pub.ok
//   const bad = T.checkAccepted(pub, body.accepted_terms_version_id);  // refuse if bad
//   ... create the enrollment row ...
//   const r = await T.recordAcceptance(supabase, { kind: 'autopay', terms: pub.terms,
//     communityId, propertyId, tenureId, contactId, portalUserId, autopayId,
//     feeSnapshot: T.feeSnapshot({ config, scheduleLines }), ip, userAgent,
//     recordedBy: 'portal:<user id>' });                     // refuse/undo if !r.ok
// ============================================================================
'use strict';
const crypto = require('crypto');

const KINDS = ['one_time', 'autopay'];
const TERMS_PATH = '/portal/payment-terms';
const NOT_PUBLISHED = { ok: false, status: 409, error: 'payment_terms_not_published',
  hint: 'Online payment is not available right now. Please pay by check or through your bank.' };

// Initiators that must accept the terms. The owner's live verification and
// staff tests are not homeowner authorizations.
function termsRequired(initiatedBy) { return initiatedBy === 'homeowner_portal'; }

// Default E-SIGN wording (Ed approved 2026-12-03, with the hardware and software
// sentence 15 U.S.C. 7001(c)(1) requires). A PREFILL on the owner screen only; never
// published by code. One checkbox in the portal covers the terms and this consent.
const DEFAULT_ESIGN_TEXT = 'Electronic Records. You agree to receive payment confirmations, authorizations, notices and other records relating to your use of the Payment Portal electronically, through the portal or by email. To access and keep them you need an internet-connected device with a current web browser, a valid email address, and the ability to save or print web pages or PDF files. You may request a paper copy of any payment record, or withdraw this consent, at any time at no charge by contacting info@bedrocktx.com. Withdrawing consent ends online payment but does not affect your other payment options. Keep your email address current in the portal.';

// ---------------------------------------------------------------- drafts
const clean = (s) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').trim();

// "Payment Consent" section of the terms text: paragraph 1 = one-time consent;
// the whole section (with the "For recurring payments..." sentence) = AutoPay.
function parseConsent(body) {
  const lines = clean(body).split('\n');
  const at = lines.findIndex((l) => /^\s*payment consent\s*$/i.test(l));
  if (at < 0) return null;
  const paras = [];
  for (const l of lines.slice(at + 1)) {
    const t = l.trim();
    if (!t) continue;
    if (/^(©|\(c\)|copyright)/i.test(t)) break;
    paras.push(t);
  }
  if (!paras.length) return null;
  const recurring = paras.find((p) => /^for recurring payments/i.test(p));
  const oneTime = paras.find((p) => !/^for recurring payments/i.test(p));
  if (!oneTime || !recurring) return null;
  return { one_time: oneTime, autopay: `${oneTime} ${recurring}` };
}

// A fee amount in the terms text would drift from the per-association schedule,
// which is shown next to the checkbox instead.
const FEE_AMOUNT = /\$\s*\d|\d\s*(%|percent\b)|\b\d+\s*cents?\b/i;
function feeAmountIn(s) { const m = String(s || '').match(FEE_AMOUNT); return m ? m[0] : null; }

function contentHash(v) {
  return crypto.createHash('sha256').update(JSON.stringify([v.version_label, v.body, v.one_time_consent_text, v.autopay_consent_text, v.esign_consent_text]), 'utf8').digest('hex');
}

// Validate an owner's draft. -> { ok, draft } | { ok:false, error, hint }
function prepareDraft(input) {
  const i = input || {};
  const bad = (error, hint) => ({ ok: false, status: 400, error, hint });
  const label = clean(i.version_label);
  const body = clean(i.body);
  const esign = clean(i.esign_consent_text);
  if (!label || label.length > 60) return bad('version_label_required', 'Give the version a label of up to 60 characters, for example 2026-12 v1.');
  if (body.length < 200) return bad('terms_text_required', 'Paste the full Payment Terms text.');
  if (body.length > 200000) return bad('terms_text_too_long', 'The terms text is too long.');
  if (/<!--|\[added\]|\[draft\]/i.test(body)) return bad('terms_text_has_editing_marks', 'Remove editing notes (comments, [added] markers) before saving.');
  const parsed = parseConsent(body);
  const oneTime = clean(i.one_time_consent_text) || (parsed && parsed.one_time) || '';
  const autopay = clean(i.autopay_consent_text) || (parsed && parsed.autopay) || '';
  if (oneTime.length < 20 || autopay.length < 20) return bad('payment_consent_required', 'The terms need a "Payment Consent" section: the one-time consent paragraph, then the "For recurring payments" sentence.');
  if (esign.length < 20) return bad('esign_consent_required', 'Add the consent to electronic delivery.');
  for (const [name, s] of [['terms text', body], ['one-time consent', oneTime], ['AutoPay consent', autopay], ['electronic delivery consent', esign]]) {
    const f = feeAmountIn(s);
    if (f) return bad('fee_amount_in_terms', `The ${name} contains a fee amount ("${f}"). Fee amounts come from each association's fee schedule and are shown next to the checkbox; leave them out of the terms.`);
  }
  const draft = { version_label: label, body, one_time_consent_text: oneTime, autopay_consent_text: autopay, esign_consent_text: esign };
  draft.content_sha256 = contentHash(draft);
  return { ok: true, draft };
}

// ---------------------------------------------------------------- published version
const missingTable = (e) => !!e && (e.code === '42P01' || e.code === 'PGRST205' || /does not exist|schema cache/i.test(e.message || ''));
const PUB_COLS = 'id, version_label, body, one_time_consent_text, autopay_consent_text, esign_consent_text, content_sha256, status, effective_date, published_at';

// -> { ok:true, terms } | NOT_PUBLISHED (also when the tables are not there yet)
async function publishedTerms(supabase) {
  const { data, error } = await supabase.from('payment_terms_versions').select(PUB_COLS).eq('status', 'published').limit(2);
  if (error) {
    if (missingTable(error)) { console.warn('[terms] payment_terms_versions not available (migration 647 not applied); payments refuse'); return { ...NOT_PUBLISHED }; }
    console.error('[terms] published terms lookup failed:', error.message);
    return { ok: false, status: 503, error: 'payment_terms_unavailable', hint: 'Online payments are temporarily unavailable. Please try again shortly.' };
  }
  if (!data || data.length !== 1) {
    if (data && data.length > 1) console.error('[terms] more than one published terms version; refusing');
    return { ...NOT_PUBLISHED };
  }
  return { ok: true, terms: data[0] };
}

// What the Pay / AutoPay screens show next to the checkbox.
function termsForClient(t, kind) {
  return { version_id: t.id, version_label: t.version_label, effective_date: t.effective_date,
    consent_text: kind === 'autopay' ? t.autopay_consent_text : t.one_time_consent_text,
    esign_consent_text: t.esign_consent_text, url: TERMS_PATH };
}

// The client must have accepted exactly the published version.
function checkAccepted(pub, acceptedVersionId) {
  if (!pub || !pub.ok) return pub || { ...NOT_PUBLISHED };
  const id = String(acceptedVersionId || '').trim();
  if (!id) return { ok: false, status: 400, error: 'payment_terms_not_accepted', hint: 'Please read and accept the Payment Terms to continue.' };
  if (id !== pub.terms.id) {
    return { ok: false, status: 409, error: 'payment_terms_changed', hint: 'The Payment Terms were updated. Please review and accept the current version.',
      terms: termsForClient(pub.terms, 'one_time') };
  }
  return null;
}

// Snapshot of what the homeowner saw: the association's per-method config, the
// schedule lines, and (one-time) the exact fee and total quoted.
function feeSnapshot({ config = null, scheduleLines = {}, quote = null } = {}) {
  const q = quote ? { assessment_cents: quote.assessment_cents, fee_cents: quote.fee_cents, total_cents: quote.total_cents,
    method_kind: quote.method_kind, funding: quote.funding || null, fee_kind: quote.fee_kind || null,
    fee_label: quote.fee_label || null, disclosure: quote.disclosure || null, method_display: quote.method_display || null } : null;
  return { config: config || null, schedule_lines: scheduleLines && typeof scheduleLines === 'object' ? scheduleLines : {}, quote: q };
}

// Append one acceptance. -> { ok:true, id } | { ok:false, status, error }
async function recordAcceptance(supabase, o) {
  const fail = (error, status = 400) => ({ ok: false, status, error });
  if (!o || !KINDS.includes(o.kind)) return fail('acceptance_kind_invalid');
  const t = o.terms;
  if (!t || !t.id || !t.content_sha256) return fail('acceptance_terms_required');
  for (const k of ['communityId', 'propertyId', 'tenureId']) if (!o[k]) return fail(`acceptance_${k}_required`);
  if (o.kind === 'one_time' && !o.paymentGroupId) return fail('acceptance_payment_group_required');
  if (o.kind === 'autopay' && !o.autopayId) return fail('acceptance_autopay_required');
  if (!o.feeSnapshot || typeof o.feeSnapshot !== 'object') return fail('acceptance_fee_snapshot_required');
  const row = {
    kind: o.kind, terms_version_id: t.id, content_sha256: t.content_sha256, version_label: t.version_label,
    consent_text: o.kind === 'autopay' ? t.autopay_consent_text : t.one_time_consent_text,
    esign_consent_text: t.esign_consent_text,
    community_id: o.communityId, property_id: o.propertyId, tenure_id: o.tenureId,
    contact_id: o.contactId || null, portal_user_id: o.portalUserId || null,
    payment_group_id: o.kind === 'one_time' ? o.paymentGroupId : (o.paymentGroupId || null),
    autopay_id: o.kind === 'autopay' ? o.autopayId : null,
    fee_snapshot: o.feeSnapshot,
    ip_address: o.ip ? String(o.ip).slice(0, 100) : null, user_agent: o.userAgent ? String(o.userAgent).slice(0, 500) : null,
    recorded_by: String(o.recordedBy || 'system').slice(0, 200),
  };
  const { data, error } = await supabase.from('payment_terms_acceptances').insert(row).select('id, accepted_at');
  const saved = Array.isArray(data) ? data[0] : data;
  if (error || !saved) {
    console.error(`[terms] acceptance not recorded (kind=${o.kind} property=${o.propertyId}):`, error ? error.message : 'no row returned');
    return fail('payment_terms_acceptance_failed', 500);
  }
  return { ok: true, id: saved.id, accepted_at: saved.accepted_at };
}

// ---------------------------------------------------------------- owner screen
const LIST_COLS = 'id, version_label, status, effective_date, content_sha256, created_at, created_by, published_at, published_by, retired_at, retired_by';

async function listVersions(supabase) {
  const { data, error } = await supabase.from('payment_terms_versions').select(LIST_COLS).order('created_at', { ascending: false }).limit(200);
  if (error) {
    if (missingTable(error)) return { ok: true, available: false, versions: [] };
    throw new Error(`[terms] versions lookup failed: ${error.message}`);
  }
  const versions = [];
  for (const v of data || []) {
    const counts = {};
    for (const kind of KINDS) {
      const { count, error: ce } = await supabase.from('payment_terms_acceptances').select('id', { count: 'exact', head: true }).eq('terms_version_id', v.id).eq('kind', kind);
      if (ce) throw new Error(`[terms] acceptance count failed: ${ce.message}`);
      counts[kind] = count || 0;
    }
    versions.push({ ...v, acceptances: counts });
  }
  return { ok: true, available: true, versions };
}

async function getVersion(supabase, id) {
  const { data, error } = await supabase.from('payment_terms_versions').select(`${PUB_COLS}, created_at, created_by, published_by, retired_at, retired_by`).eq('id', id).maybeSingle();
  if (error) throw new Error(`[terms] version lookup failed: ${error.message}`);
  return data || null;
}

async function saveDraft(supabase, input, { by, id = null } = {}) {
  const p = prepareDraft(input);
  if (!p.ok) return p;
  if (id) {
    const cur = await getVersion(supabase, id);
    if (!cur) return { ok: false, status: 404, error: 'version_not_found' };
    if (cur.status !== 'draft') return { ok: false, status: 409, error: 'version_not_draft', hint: 'Only a draft can be edited. Save the changes as a new version.' };
    const { data, error } = await supabase.from('payment_terms_versions').update(p.draft).eq('id', id).eq('status', 'draft').select('id').maybeSingle();
    if (error) return saveError(error);
    if (!data) return { ok: false, status: 409, error: 'version_not_draft' };
    return { ok: true, id, content_sha256: p.draft.content_sha256 };
  }
  const { data, error } = await supabase.from('payment_terms_versions').insert({ ...p.draft, status: 'draft', created_by: by }).select('id').single();
  if (error) return saveError(error);
  return { ok: true, id: data.id, content_sha256: p.draft.content_sha256 };
}
function saveError(error) {
  if (error.code === '23505') return { ok: false, status: 409, error: 'version_label_taken', hint: 'Another version already uses that label.' };
  if (missingTable(error)) return { ok: false, status: 409, error: 'payment_terms_not_installed', hint: 'Migration 647 has not been applied yet.' };
  console.error('[terms] draft save failed:', error.message);
  return { ok: false, status: 500, error: 'payment_terms_save_failed' };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// Owner-only route calls this. -> { ok, published, retired }
async function publishVersion(supabase, { id, by, effectiveDate, expectedSha256 }) {
  if (!id) return { ok: false, status: 400, error: 'version_id_required' };
  if (!ISO_DATE.test(String(effectiveDate || ''))) return { ok: false, status: 400, error: 'effective_date_required', hint: 'Choose the effective date.' };
  const cur = await getVersion(supabase, id);
  if (!cur) return { ok: false, status: 404, error: 'version_not_found' };
  if (cur.status !== 'draft') return { ok: false, status: 409, error: 'version_not_draft' };
  // Publish exactly the text the owner previewed.
  if (!expectedSha256 || expectedSha256 !== cur.content_sha256) return { ok: false, status: 409, error: 'version_changed', hint: 'The draft changed since you previewed it. Preview it again.' };
  const recheck = prepareDraft(cur);
  if (!recheck.ok) return recheck;
  if (recheck.draft.content_sha256 !== cur.content_sha256) return { ok: false, status: 409, error: 'version_hash_mismatch' };
  const { data, error } = await supabase.rpc('payment_terms_publish', { p_id: id, p_by: by, p_effective: effectiveDate });
  if (error) { console.error('[terms] publish failed:', error.message); return { ok: false, status: 500, error: 'payment_terms_publish_failed' }; }
  return { ok: true, published: data && data.published, retired: (data && data.retired) || null, version_label: cur.version_label };
}

module.exports = {
  KINDS, TERMS_PATH, NOT_PUBLISHED, DEFAULT_ESIGN_TEXT,
  termsRequired, parseConsent, feeAmountIn, contentHash, prepareDraft,
  publishedTerms, termsForClient, checkAccepted, feeSnapshot, recordAcceptance,
  listVersions, getVersion, saveDraft, publishVersion,
};

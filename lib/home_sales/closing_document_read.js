// ============================================================================
// lib/home_sales/closing_document_read.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// The ONE reading of a title company's closing document: a mailed closing
// packet, an emailed closing notice, or a settlement statement (HUD-1 / ALTA /
// closing disclosure). Used by every door a closing comes through:
//
//   POST /api/home-sales/scan     staff upload (api/home_sales.js)
//   Mail Scan                     a scan typed as a closing packet (api/mail_scan.js)
//   closing notice ingestion      an email routed to Reese (lib/home_sales/closing_notice_ingest.js)
//
// so a closing is read the same way whichever door it came through. Moved out of
// api/home_sales.js unchanged in behaviour; the reading now also returns any HOA
// amounts the settlement statement shows paid at closing (hoa_amounts_paid), as
// DATA for Reese and Kat to verify against the owner ledger. Nothing here posts.
//
//   readClosingDocument   the model reading of one document (PDF, image or text)
//   readClosingPacket     the reading + every check classified by payee + the lot match
//   readAndFileClosingPacket  the above, then filed (closing_packets.js) and tracked
// ============================================================================
const CP = require('./closing_packets');
const { matchAddress } = require('../entity_resolution');
const { fetchAllQuery } = require('../db/fetch_all');
const { route: aiRoute } = require('../ai/router');

const SCAN_PROMPT = `You are reading a closing document a title company sent to an HOA management company about a home sale: a closing packet that came by mail (a cover/transfer letter and a check for the association's transfer/capital-contribution fee, sometimes the management company's transfer fee), an emailed closing notice, or a settlement statement (HUD-1, ALTA settlement statement or closing disclosure).

Extract EXACTLY this JSON (no prose, no markdown fence):
{
  "property_address": "street address of the property that sold, or null",
  "seller_name": "the seller / grantor (current owner of record), or null",
  "buyer_name": "the buyer / grantee (new owner), or null",
  "buyer_mailing_address": "where the buyer receives mail AFTER closing: the grantee's mailing / 'after recording return to' address on the deed if shown; if the documents say the buyer will occupy the home, the property address; never the buyer's pre-closing address from the closing statement header; else null",
  "buyer_email": "buyer email if shown anywhere (including handwritten), or null",
  "buyer_phone": "buyer phone if shown anywhere (including handwritten), or null",
  "closing_date": "the closing/settlement/funding date as YYYY-MM-DD, or null",
  "transfer_fee_dollars": <number or null>,            // fee paid TO the association (capital contribution / transfer fee / working capital)
  "management_transfer_fee_dollars": <number or null>, // fee paid to the management company, if itemized separately
  "check_total_dollars": <number or null>,             // total of all enclosed checks
  "checks": [                                           // EVERY check enclosed, one entry per physical check
    { "check_number": "string or null", "amount_dollars": <number or null>, "check_date": "YYYY-MM-DD or null",
      "payee": "exactly as printed on the PAY TO THE ORDER OF line, or null", "memo": "memo line text, or null" }
  ],
  "hoa_amounts_paid": [                                 // EVERY line of a settlement statement paid to the HOA or its management company
    { "description": "the line as printed (e.g. HOA dues 10/1-12/31, transfer fee, capital contribution, resale certificate)",
      "amount_dollars": <number or null>, "paid_by": "buyer | seller | null", "payee": "as printed, or null" }
  ],
  "title_company_name": "title/escrow company, or null",
  "document_type": "transfer_letter | settlement_statement | closing_notice | check | other",
  "confidence": "high | medium | low",
  "notes": "anything notable (multiple buyers, trust/LLC vesting, missing fee, etc.), or null"
}
Dollar amounts: numbers only, no $ or commas. List each check separately even when several share a stub or page; never combine checks. hoa_amounts_paid is [] when the document is not a settlement statement or shows none. If a field is genuinely absent, use null — do not guess.`;

// ----------------------------------------------------------------------------
// Check classification — by PAYEE, never by memo (a memo is what the title
// company typed, the payee is who can cash it). Anything not clearly Bedrock or
// clearly this Association is left for staff.
// ----------------------------------------------------------------------------
const CHECK_CLASSES = ['BEDROCK_FEE', 'ASSOCIATION_PAYMENT', 'NEEDS_CLASSIFICATION'];
function _normName(v) {
  return String(v || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(inc|incorporated|llc|co|corp|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
function classifyCheckPayee(payee, community) {
  const p = _normName(payee);
  if (!p) return 'NEEDS_CLASSIFICATION';
  const isBedrock = /\bbedrock\b/.test(p);
  const legalNames = [community && community.hoa_legal_name, community && community.legal_name]
    .map(_normName).filter((n) => n && n.length >= 6);
  // The full legal name, or the community name PLUS an association word
  // ("Lakes of Pine Forest HOA"). The bare community name alone ("... Swim
  // Team", "... MUD") is someone else.
  const core = community && _normName(community.name);
  const isAssoc = legalNames.some((n) => p === n || p.includes(n))
    || (!!core && core.length >= 6 && p.includes(core) && /\b(hoa|homeowners?|owners|association|assn|poa|community association)\b/.test(p));
  if (isBedrock && !isAssoc) return 'BEDROCK_FEE';
  if (isAssoc && !isBedrock) return 'ASSOCIATION_PAYMENT';
  return 'NEEDS_CLASSIFICATION';
}

function dollarsToCents(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[$,]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

// PURE. The model's JSON -> the extraction every caller stores (checks unclassified here).
function normalizeExtraction(parsed) {
  const p = parsed || {};
  return {
    property_address: p.property_address || null,
    seller_name: p.seller_name || null,
    buyer_name: p.buyer_name || null,
    buyer_mailing_address: p.buyer_mailing_address || null,
    buyer_email: p.buyer_email || null,
    buyer_phone: p.buyer_phone || null,
    closing_date: p.closing_date || null,
    transfer_fee_cents: dollarsToCents(p.transfer_fee_dollars),
    management_transfer_fee_cents: dollarsToCents(p.management_transfer_fee_dollars),
    check_total_cents: dollarsToCents(p.check_total_dollars),
    hoa_amounts_paid: (Array.isArray(p.hoa_amounts_paid) ? p.hoa_amounts_paid : []).filter((a) => a && (a.description || a.amount_dollars != null)).map((a) => ({
      description: a.description ? String(a.description).slice(0, 200) : null, amount_cents: dollarsToCents(a.amount_dollars),
      paid_by: ['buyer', 'seller'].includes(String(a.paid_by || '').toLowerCase()) ? String(a.paid_by).toLowerCase() : null, payee: a.payee || null,
    })),
    title_company_name: p.title_company_name || null,
    document_type: p.document_type || null,
    confidence: p.confidence || null,
    notes: p.notes || null,
  };
}

function parseModelJson(text) {
  return JSON.parse(String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim());
}

// The model reading of one document. A PDF or image goes to the model as the binary
// (never pre-extracted: scar, pdf-parse on Adobe forms); an email with no attachment
// is read from its text. Returns { ok, parsed, extracted } or { ok:false, status, error, raw }.
async function readClosingDocument({ anthropic, buffer, originalname, mimetype, text = null }) {
  const mime = mimetype || '';
  let docBlock;
  if (text != null && !buffer) {
    if (!String(text).trim()) return { ok: false, status: 422, error: 'document_has_no_text' };
    docBlock = { type: 'text', text: `THE DOCUMENT (an email from the title company):\n\n${String(text).slice(0, 60000)}` };
  } else {
    const isPdf = mime.includes('pdf') || /\.pdf$/i.test(originalname || '');
    const isImage = mime.startsWith('image/');
    if (!isPdf && !isImage) return { ok: false, status: 400, error: 'file_must_be_pdf_or_image' };
    const source = { type: 'base64', media_type: isPdf ? 'application/pdf' : mime, data: buffer.toString('base64') };
    docBlock = isPdf ? { type: 'document', source } : { type: 'image', source };
  }
  const completion = await anthropic.messages.create({
    model: aiRoute('home_sales.scan'), max_tokens: 2000,
    messages: [{ role: 'user', content: [docBlock, { type: 'text', text: SCAN_PROMPT }] }],
  });
  const out = (completion.content && completion.content[0] && completion.content[0].text) || '';
  console.log('[home-sales] scan model returned:', out);
  let parsed;
  try { parsed = parseModelJson(out); } catch (e) { return { ok: false, status: 422, error: 'could_not_parse_document', raw: out }; }
  return { ok: true, parsed, extracted: normalizeExtraction(parsed) };
}

// Every current-owner lot in the community (paged: Waterview is over 1,000).
function communityLots(supabase, communityId) {
  return fetchAllQuery(() => supabase.from('v_current_property_owners')
    .select('property_id, street_address, unit, owner_name').eq('community_id', communityId), { orderBy: 'property_id' });
}

// The lot the document names, within this community. "matched" is the only status a
// caller may use without a person choosing.
async function matchLot(supabase, communityId, propertyAddress, { lots = null } = {}) {
  if (!propertyAddress) return { status: 'none', reason: 'no_address', matches: [] };
  const all = lots || await communityLots(supabase, communityId);
  return all.length ? matchAddress(all, propertyAddress) : { status: 'none', reason: 'no_properties_loaded', matches: [] };
}

// The reading, its checks classified by payee in code (never by the model, never by
// memo), and the lot match. Pure read: nothing is written.
async function readClosingPacket({ supabase, anthropic, community_id, buffer, originalname, mimetype, text = null, read = null }) {
  const r = read || await readClosingDocument({ anthropic, buffer, originalname, mimetype, text });
  if (!r.ok) return r;
  const { parsed } = r;
  const extracted = { ...r.extracted };
  const { data: comm, error: commErr } = await supabase.from('communities')
    .select('name, legal_name, hoa_legal_name').eq('id', community_id).maybeSingle();
  if (commErr) throw commErr;
  extracted.checks = (Array.isArray(parsed.checks) ? parsed.checks : []).map((c) => ({
    check_number: c && c.check_number != null ? String(c.check_number).trim() : null,
    amount_cents: dollarsToCents(c && c.amount_dollars),
    check_date: (c && c.check_date) || null,
    payee: (c && c.payee) || null,
    memo: (c && c.memo) || null,
    classification: classifyCheckPayee(c && c.payee, comm),
  }));
  const match = await matchLot(supabase, community_id, extracted.property_address);
  if (match.status !== 'matched') console.warn('[home-sales] scan property not identified:', JSON.stringify({ community_id, status: match.status, reason: match.reason, options: match.matches.length }));
  return { ok: true, extracted, parsed, match };
}

// Read a closing packet, classify its checks, match the lot, and FILE it (packet + its
// checks + Reese's item). Shared by the Home Sales scan and by Mail Scan, so a packet is
// processed the same way whichever door it came through.
// Returns { ok, extracted, parsed, match, packet } or { ok:false, status, error, raw }.
async function readAndFileClosingPacket({ supabase, anthropic, community_id, buffer, originalname, mimetype, safeErrorMessage = (e) => e.message }) {
  const r = await readClosingPacket({ supabase, anthropic, community_id, buffer, originalname, mimetype });
  if (!r.ok) return r;
  const { extracted, parsed, match } = r;
  // File the packet now (lib/home_sales/closing_packets.js), so a closing that
  // is not recorded today is still on file and listed, never lost in the browser.
  let packet = null;
  try {
    const only = match.status === 'matched' && match.matches.length === 1 ? (match.matches[0].property_id || match.matches[0].id) : null;
    const { data: cm, error: cmErr } = await supabase.from('communities').select('management_company_id').eq('id', community_id).maybeSingle();
    if (cmErr) throw new Error(cmErr.message);
    packet = await CP.fileClosingPacket(supabase, { communityId: community_id, managementCompanyId: (cm && cm.management_company_id) || null,
      buffer, fileName: originalname || null, mime: mimetype || null, extracted, match, propertyId: only });
    await CP.processFiledPacket(supabase, packet.id, 'closing_packet_filed');
  } catch (e) {
    console.error('[home-sales] closing packet could not be filed:', e.message);
    packet = { error: 'closing_packet_not_filed: ' + safeErrorMessage(e) };
  }
  return { ok: true, extracted, parsed, match, packet };
}

module.exports = { SCAN_PROMPT, CHECK_CLASSES, classifyCheckPayee, dollarsToCents, normalizeExtraction, parseModelJson, readClosingDocument, communityLots, matchLot, readClosingPacket, readAndFileClosingPacket };

// ============================================================================
// lib/email/graph_attachments.js  (Ed 2026-07-08)
// ----------------------------------------------------------------------------
// Fetch a message's file attachments from Microsoft Graph and turn them into
// Claude content blocks, so Claire can actually SEE a forwarded PDF or photo
// when a teammate forwards an email asking for help — instead of replying
// "forward me the details." Best-effort: any failure returns nothing and the
// draft proceeds on text alone.
//
// Only inline-able types are returned: images (png/jpeg/gif/webp) as image
// blocks, PDFs as document blocks. Other file types (docx, xlsx, .eml item
// attachments, OneDrive reference attachments) are named in the summary so
// Claire knows they exist, but not sent as blocks (Claude can't read them here).
// ============================================================================
const { mailboxUrl } = require('./mailbox_guard');
const { getToken, isConfigured } = require('./graph_send');

// Cheap HTML -> readable text. Good enough to give Claire the actual message
// content (not for rendering). Drops scripts/styles, turns block tags into
// newlines, strips remaining tags, decodes the common entities, collapses runs.
function htmlToText(html) {
  if (!html) return '';
  if (!/[<&]/.test(html)) return html.trim(); // already plain text
  return String(html)
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').replace(/ *\n */g, '\n')
    .trim();
}

// Fetch a single message's full body as readable text (draft-time fallback when
// the stored body_full is empty — e.g. anything ingested before body_full was
// captured). Best-effort.
async function fetchMessageText(mailbox, graphId) {
  if (!isConfigured() || !mailbox || !graphId) return '';
  try {
    const token = await getToken();
    const url = `${mailboxUrl(mailbox, 'lib/email/graph_attachments.js')}/messages/${encodeURIComponent(graphId)}?$select=body,bodyPreview`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return '';
    const j = await r.json();
    const raw = (j.body && j.body.content) || j.bodyPreview || '';
    return (j.body && j.body.contentType === 'html' ? htmlToText(raw) : String(raw).trim()).slice(0, 20000);
  } catch (_) { return ''; }
}

// Fetch a message's real To + Cc from Graph — ingest only stored the mailbox it
// landed in, so this is the only reliable source for a proper Reply All.
// Returns { to: [addr...], cc: [addr...] }; empty on any failure.
async function fetchMessageRecipients(mailbox, graphId) {
  if (!isConfigured() || !mailbox || !graphId) return { to: [], cc: [], replyTo: [], from: null };
  try {
    const token = await getToken();
    const url = `${mailboxUrl(mailbox, 'lib/email/graph_attachments.js')}/messages/${encodeURIComponent(graphId)}?$select=toRecipients,ccRecipients,replyTo,from`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return { to: [], cc: [], replyTo: [], from: null };
    const j = await r.json();
    const pick = (arr) => (arr || []).map((x) => x && x.emailAddress && x.emailAddress.address).filter(Boolean);
    return { to: pick(j.toRecipients), cc: pick(j.ccRecipients), replyTo: pick(j.replyTo), from: (j.from && j.from.emailAddress && j.from.emailAddress.address) || null };
  } catch (_) { return { to: [], cc: [], replyTo: [], from: null }; }
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp']);
const MAX_BLOCKS = 8;                    // cap how many we hand to Claude
const MAX_BYTES = 16 * 1024 * 1024;      // per-attachment raw ceiling; Claude reads PDFs far larger than the old 4.5MB
const MAX_TOTAL_BYTES = 24 * 1024 * 1024; // keep the whole request under Anthropic's ~32MB cap across all blocks
// Inline signature logos / pasted "image001.png" are noise, not documents the
// sender is asking about — same filter used by fetchAttachmentNames.
const LOGO_NAME_RE = /^(image|logo|signature|outlook-)[-_0-9]*\.(png|jpe?g|gif)$/i;

// Returns { blocks: [...Claude content blocks], summary: 'text describing what was attached' }
//
// Scar (Ed 2026-09-17): a vendor emailed three security proposals; Amanda's draft
// asked him to "send" the files he had already attached. Root cause was HERE, not
// in the drafter: this function pulled EVERY attachment's bytes in one
// /attachments call (no $select), which is slow and returns nothing on a large
// message (one bid was 6.3MB) — and it read only inline contentBytes, which Graph
// OMITS for large files, with no by-id fallback and a 4.5MB cap that dropped a
// normal-size proposal outright. So NOTHING reached the model and she drafted
// blind. Now: list metadata first (cheap), then fetch each wanted file's bytes BY
// ID (with a /$value fallback that works regardless of size), higher caps, and
// nested-item expansion — the same robust pattern fetchAllAttachmentBuffers uses.
async function fetchAttachmentBlocks(mailbox, graphId) {
  if (!isConfigured() || !mailbox || !graphId) return { blocks: [], summary: '' };
  let token, base, items = [];
  try {
    token = await getToken();
    base = `${mailboxUrl(mailbox, 'lib/email/graph_attachments.js')}/messages/${encodeURIComponent(graphId)}/attachments`;
    // Metadata ONLY — no contentBytes. A message with a big attachment used to
    // fail the whole (inline-bytes) fetch; listing first is cheap and reliable.
    const r = await fetch(`${base}?$select=id,name,contentType,size,isInline`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return { blocks: [], summary: '' };
    const j = await r.json();
    items = Array.isArray(j.value) ? j.value : [];
  } catch (_) { return { blocks: [], summary: '' }; }

  const auth = { headers: { Authorization: `Bearer ${token}` } };
  // Base64 bytes for one attachment id — /$value works whether or not Graph would
  // have inlined contentBytes (the large-file omission that dropped the 6.3MB bid).
  const bytesB64 = async (id, inlineBytes) => {
    if (inlineBytes) return inlineBytes;
    try {
      const vr = await fetch(`${base}/${encodeURIComponent(id)}/$value`, auth);
      if (vr.ok) return Buffer.from(await vr.arrayBuffer()).toString('base64');
    } catch (_) {}
    try {
      const or = await fetch(`${base}/${encodeURIComponent(id)}`, auth);
      if (or.ok) { const o = await or.json(); if (o.contentBytes) return o.contentBytes; }
    } catch (_) {}
    return null;
  };

  // Flatten: top-level file attachments + files nested inside a forwarded email item.
  const flat = [];
  for (const a of items) {
    const type = a['@odata.type'] || '';
    if (/fileAttachment/i.test(type)) { flat.push({ a, id: a.id, inline: null }); continue; }
    if (/itemAttachment/i.test(type) && a.id) {
      try {
        const er = await fetch(`${base}/${encodeURIComponent(a.id)}?$expand=microsoft.graph.itemAttachment/item`, auth);
        if (er.ok) {
          const item = (await er.json()).item;
          for (const na of ((item && item.attachments) || [])) {
            if (/fileAttachment/i.test(na['@odata.type'] || '')) flat.push({ a: na, id: na.id, inline: na.contentBytes || null });
          }
        }
      } catch (_) {}
    }
    // referenceAttachment (OneDrive/SharePoint link) has no bytes — skipped below.
  }

  return blocksFromFiles(flat.map(({ a, id, inline }) => ({ meta: a, getBase64: () => bytesB64(id, inline) })));
}

// The ONE place a sender's files become what the drafter reads (CLAUDE.md: one code path per fetch
// behavior). files: [{ meta: { name, contentType, size }, getBase64: async () => base64 | null }].
// Graph email and portal uploads (lib/comms/portal_files.fileBlocks) both come through here, so the
// caps, the PDF/photo rules and the summary wording never diverge.
async function blocksFromFiles(files) {
  const blocks = []; const named = []; const skipped = []; const seen = new Set();
  let totalBytes = 0;
  for (const f of files || []) {
    const a = f.meta || {};
    const name = a.name || 'attachment';
    const ct = String(a.contentType || '').toLowerCase().split(';')[0].trim();
    const size = a.size || 0;
    const isImage = IMAGE_TYPES.has(ct) || /\.(png|jpe?g|gif|webp)$/i.test(name);
    const isPdf = ct === 'application/pdf' || /\.pdf$/i.test(name);
    if (isImage && LOGO_NAME_RE.test(name)) { continue; } // drop signature logos silently
    if (!isImage && !isPdf) { skipped.push(`${name} (${ct || 'unknown type'})`); continue; }
    if (size && size > MAX_BYTES) { skipped.push(`${name} (too large to display)`); continue; }
    if (blocks.length >= MAX_BLOCKS) { skipped.push(name); continue; }
    if (size && totalBytes + size > MAX_TOTAL_BYTES) { skipped.push(`${name} (over size budget)`); continue; }

    let b64 = null;
    try { b64 = await f.getBase64(); } catch (_) { b64 = null; }
    if (!b64) { skipped.push(`${name} (couldn't download)`); continue; }
    // Dedupe identical bytes (a logo/screenshot repeated across a forward chain).
    const fp = `${size}:${b64.slice(0, 96)}`;
    if (seen.has(fp)) { continue; }
    seen.add(fp);
    totalBytes += Math.floor(b64.length * 0.75);

    if (isImage) {
      const media = (ct === 'image/jpg' || !IMAGE_TYPES.has(ct)) ? 'image/jpeg' : ct;
      blocks.push({ type: 'image', source: { type: 'base64', media_type: media, data: b64 } });
      named.push(`${name} (photo)`);
    } else {
      blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } });
      named.push(`${name} (PDF)`);
    }
  }

  let summary = '';
  if (named.length) summary += `Attachments included below for you to READ (do not ask the sender to resend them): ${named.join(', ')}.`;
  if (skipped.length) summary += `${summary ? ' ' : ''}Also attached but not shown here — acknowledge these by name and do NOT ask the sender to resend them; if you genuinely need what's inside one, say specifically which file and what you need from it: ${skipped.join(', ')}.`;
  return { blocks, summary, named, skipped };
}

// Fetch a message's PDF attachments as raw buffers (for AP invoice intake).
// Returns [{ filename, buffer }]. Best-effort.
// Every file attachment on a message, list-then-fetch-by-id (Issue #14). The old
// one-shot listing read inline contentBytes, which Graph OMITS for large files,
// so a big PDF bill silently vanished; that is the attachment scar in CLAUDE.md.
// Lists metadata only, then pulls each file's bytes by id via /$value (falling
// back to the by-id object), and expands files nested in a forwarded email.
// Returns [{ name, contentType, size, isInline, buffer|null, unavailable? }];
// a file whose bytes could not be fetched comes back with buffer:null and a
// reason, never silently dropped. `_fetch` is injectable for tests.
async function listAndFetchAttachments(mailbox, graphId, { _fetch, _token } = {}) {
  const doFetch = _fetch || fetch;
  if (!_fetch && (!isConfigured() || !mailbox || !graphId)) return [];
  const token = _token || await getToken();
  const base = `${mailboxUrl(mailbox, 'lib/email/graph_attachments.js')}/messages/${encodeURIComponent(graphId)}/attachments`;
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const r = await doFetch(`${base}?$select=id,name,contentType,size,isInline`, auth);
  if (!r.ok) throw new Error(`attachment listing failed (HTTP ${r.status})`);
  const items = ((await r.json()).value) || [];
  const flat = [];
  for (const a of items) {
    const type = a['@odata.type'] || '';
    // No type annotation: treat as a file (fetching it by id is harmless), never drop it.
    if (!type || /fileAttachment/i.test(type)) { flat.push({ a, inline: null }); continue; }
    if (/itemAttachment/i.test(type) && a.id) {
      try {
        const er = await doFetch(`${base}/${encodeURIComponent(a.id)}?$expand=microsoft.graph.itemAttachment/item`, auth);
        if (er.ok) for (const na of ((((await er.json()).item) || {}).attachments || [])) if (/fileAttachment/i.test(na['@odata.type'] || '')) flat.push({ a: na, inline: na.contentBytes || null });
      } catch (_) {}
    }
  }
  const out = [];
  for (const { a, inline } of flat) {
    let b64 = inline;
    if (!b64 && a.id) {
      try { const vr = await doFetch(`${base}/${encodeURIComponent(a.id)}/$value`, auth); if (vr.ok) b64 = Buffer.from(await vr.arrayBuffer()).toString('base64'); } catch (_) {}
      if (!b64) { try { const or = await doFetch(`${base}/${encodeURIComponent(a.id)}`, auth); if (or.ok) { const o = await or.json(); b64 = o.contentBytes || null; } } catch (_) {} }
    }
    out.push({ name: a.name || 'attachment', contentType: a.contentType || '', size: a.size || null, isInline: !!a.isInline, buffer: b64 ? Buffer.from(b64, 'base64') : null, unavailable: b64 ? undefined : 'attachment bytes could not be downloaded from the mailbox: open the email and enter the bill' });
  }
  return out;
}

// PDFs only, for the callers that want just PDFs (api/ap_intake re-read). Now on
// the robust fetch, so a large PDF is no longer dropped.
async function fetchAttachmentBuffers(mailbox, graphId) {
  try {
    const all = await listAndFetchAttachments(mailbox, graphId);
    return all.filter((a) => a.buffer && !a.isInline && (String(a.contentType).toLowerCase().includes('pdf') || /\.pdf$/i.test(a.name)))
      .map((a) => ({ filename: a.name || 'invoice.pdf', buffer: a.buffer }));
  } catch (e) { console.warn('[graph_attachments] fetchAttachmentBuffers failed:', e.message); return []; }
}

// Bill intake (Issue #14): every attachment, ready for lib/ap/bill_files.js.
async function fetchBillAttachments(mailbox, graphId, opts) { return listAndFetchAttachments(mailbox, graphId, opts); }

// Fetch ALL readable file attachments (PDFs AND images) as raw buffers — for
// ACC/ARC application intake, where the application form is a PDF but the
// supporting site plans and property photos are images. Returns
// [{ filename, buffer, contentType, isPdf, isImage }]. Best-effort.
// Attachment NAMES only — metadata, no file bodies.
//
// Ed 2026-08-21 had Martha send Paige "Minutes of Annual Meeting LOPF.2025.pdf".
// Paige replied that there were "no finalized prior minutes on record" — while
// holding the minutes, attached to that very email.
//
// The cause was small and general: every intent detector reads
// [subject, body, body_preview] and nothing else. Martha's message never used
// the word "minutes" — it is in the FILENAME, and no code path in the repo had
// ever looked at a filename. What a person sends is part of what they said.
//
// Names only, deliberately: $select keeps this to metadata so it is cheap
// enough to run on every message with an attachment, and the paths that need
// the bytes still fetch them separately.
async function fetchAttachmentNames(mailbox, graphId) {
  if (!isConfigured() || !mailbox || !graphId) return [];
  try {
    const token = await getToken();
    const url = `${mailboxUrl(mailbox, 'lib/email/graph_attachments.js')}/messages/${encodeURIComponent(graphId)}/attachments?$select=name,contentType,size`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.value || [])
      .map((a) => String(a.name || '').trim())
      .filter(Boolean)
      // Inline signature logos and pasted screenshots are not documents anyone
      // is asking about, and "image001.png" in the text would be pure noise.
      .filter((n) => !/^(image|logo|signature|outlook-)[-_0-9]*\.(png|jpe?g|gif)$/i.test(n));
  } catch (_) { return []; }
}

// opts.includeDocs — also return Word/Excel buffers (isDoc: true).
//
// Off by default so every existing caller is untouched. The comment here used
// to read "skip docx/xlsx — the pipeline can't read them here", and that was
// true when it was written but is not any more: lib/community/amanda_review.js
// has had a mammoth-based .docx extractor since it shipped. Because this
// function dropped .docx before she ever saw it, that branch of her extractor
// could never run — dead code guarding a case that silently never arrived.
//
// Found 2026-08-21: Martha sent Paige "Call for Nominations LOPF.2026.docx" for
// review and the reviewer never received the bytes.
async function fetchAllAttachmentBuffers(mailbox, graphId, opts = {}) {
  if (!isConfigured() || !mailbox || !graphId) return [];
  const includeDocs = opts.includeDocs === true;
  const all = opts.all === true;   // capture EVERY file type (for the record archive)
  try {
    const token = await getToken();
    const base = `${mailboxUrl(mailbox, 'lib/email/graph_attachments.js')}/messages/${encodeURIComponent(graphId)}/attachments`;
    const auth = { headers: { Authorization: `Bearer ${token}` } };
    const r = await fetch(base, auth);
    // Report, don't swallow (Issue #14): callers that care read out.listError /
    // out.failed; the array itself is unchanged for every existing caller.
    if (!r.ok) { const none = []; none.listError = `attachment list failed (HTTP ${r.status})`; return none; }
    const j = await r.json();
    const out = [];
    out.failed = [];

    // Get the raw bytes for one fileAttachment. Graph inlines contentBytes for
    // small files but OMITS it for large ones — those must be pulled by id via
    // /$value, or the attachment silently vanishes (the dropped-contract bug).
    const bytesFor = async (a) => {
      if (a.contentBytes) return Buffer.from(a.contentBytes, 'base64');
      if (!a.id) return null;
      try {
        const vr = await fetch(`${base}/${encodeURIComponent(a.id)}/$value`, auth);
        if (vr.ok) return Buffer.from(await vr.arrayBuffer());
      } catch (_) {}
      return null;
    };
    const classify = (a) => {
      const ct = String(a.contentType || '').toLowerCase().split(';')[0].trim();
      const isPdf = ct.includes('pdf') || /\.pdf$/i.test(a.name || '');
      const isImage = /^image\//.test(ct) || /\.(png|jpe?g|gif|webp|heic)$/i.test(a.name || '');
      const isDoc = /wordprocessingml|spreadsheetml|presentationml|msword|ms-excel|ms-powerpoint|officedocument/.test(ct) || /\.(docx?|xlsx?|pptx?|csv)$/i.test(a.name || '');
      return { ct, isPdf, isImage, isDoc };
    };
    const pushFile = async (a) => {
      const { ct, isPdf, isImage, isDoc } = classify(a);
      // `all` keeps every type (the record archive); otherwise the historical
      // pdf/image[/doc] filter that existing callers rely on.
      if (!all && !isPdf && !isImage && !(includeDocs && isDoc)) return;
      const buffer = await bytesFor(a);
      if (!buffer || !buffer.length) { out.failed.push({ filename: a.name || null, error: 'could not download the attachment bytes' }); return; }
      out.push({
        filename: a.name || (isPdf ? 'application.pdf' : isDoc ? 'document' : isImage ? 'photo.jpg' : 'attachment'),
        buffer,
        contentType: ct || 'application/octet-stream',
        isPdf, isImage, isDoc,
      });
    };

    for (const a of (j.value || [])) {
      const type = a['@odata.type'] || '';
      if (/fileAttachment/i.test(type)) {
        await pushFile(a);
      } else if (/itemAttachment/i.test(type) && a.id) {
        // A forwarded email carried as a message item — the real document lives
        // INSIDE it. Expand the nested item and pull ITS file attachments.
        try {
          const er = await fetch(`${base}/${encodeURIComponent(a.id)}?$expand=microsoft.graph.itemAttachment/item`, auth);
          if (er.ok) {
            const item = (await er.json()).item;
            const nested = (item && item.attachments) || [];
            for (const na of nested) { if (/fileAttachment/i.test(na['@odata.type'] || '')) await pushFile(na); }
          }
        } catch (_) {}
      }
      // referenceAttachment (OneDrive/SharePoint link) has no bytes to fetch — skipped.
    }
    return out;
  } catch (e) { const none = []; none.listError = `attachment fetch failed: ${e.message}`; return none; }
}

// Find and download the ONE attachment that's actually the invoice — metadata
// first, so we never pull a 15MB pile of jobsite photos (a forwarded lawn-care
// bill came with 24 JPEGs, ~15MB, that timed out the download) or run intake on
// a W9 / ACH form / void that happened to be attached alongside the real bill.
// Lists names+types cheaply, scores the PDFs for invoice-likeness, and fetches
// the best candidate's bytes by id. Returns { status, filename, buffer } —
// status: 'ok' | 'stale' (graph 404, email was filed → re-pull) | 'no_pdf'.
async function fetchInvoicePdf(mailbox, graphId, { hintNumber } = {}) {
  if (!isConfigured() || !mailbox || !graphId) return { status: 'no_pdf' };
  try {
    const token = await getToken();
    const base = `${mailboxUrl(mailbox, 'lib/email/graph_attachments.js')}/messages/${encodeURIComponent(graphId)}/attachments`;
    // Metadata only — no contentBytes, so a 24-photo email is a tiny response.
    const listR = await fetch(`${base}?$select=id,name,contentType,size,isInline`, { headers: { Authorization: `Bearer ${token}` } });
    if (listR.status === 404) return { status: 'stale' };
    if (!listR.ok) return { status: 'no_pdf' };
    const list = (await listR.json()).value || [];
    const pdfs = list.filter((a) => !a.isInline && (String(a.contentType || '').toLowerCase().includes('pdf') || /\.pdf$/i.test(a.name || '')));
    if (!pdfs.length) return { status: 'no_pdf' };
    const hint = hintNumber ? String(hintNumber).replace(/[^0-9a-z]/gi, '').toLowerCase() : '';
    const score = (a) => {
      const n = String(a.name || '').toLowerCase();
      let s = 0;
      if (/invoice|inv[-_ ]?\d|statement|bill|payment/.test(n)) s += 3;
      if (hint && n.replace(/[^0-9a-z]/g, '').includes(hint)) s += 4;   // filename carries the invoice #
      if (/\bw-?9\b|ach|void|contract|agreement|coi|insurance|w9/.test(n)) s -= 5; // not the bill
      s -= Math.min(2, (a.size || 0) / (2 * 1024 * 1024)); // slight bias to the smaller, bill-sized PDF
      return s;
    };
    pdfs.sort((a, b) => score(b) - score(a));
    // Download only the best candidate's bytes (by id).
    const best = pdfs[0];
    const oneR = await fetch(`${base}/${encodeURIComponent(best.id)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!oneR.ok) return { status: 'no_pdf' };
    const one = await oneR.json();
    if (!one.contentBytes) return { status: 'no_pdf' };
    return { status: 'ok', filename: best.name || 'invoice.pdf', buffer: Buffer.from(one.contentBytes, 'base64'), candidates: pdfs.length };
  } catch (_) { return { status: 'no_pdf' }; }
}

// ---- INLINE IMAGES (Ed 2026-12-01) -------------------------------------------------------------------
// A photo pasted into the body (an iPhone / Gmail "IMG_9966.jpeg") is an inline fileAttachment and Graph reports
// hasAttachments=false for it, so every reader that gated on has_attachments missed it (the Flores pergola photo).
// Our own signature images (cid:headshot / cid:bedrocklogo, headshot.png / bedrock-logo.png) come back in quoted
// replies and are never evidence; a small "image001.png" is a signature logo, a large one is a pasted photo.
const OWN_SIGNATURE_IMAGES = new Set(['headshot.png', 'bedrock-logo.png']);
const OWN_SIGNATURE_CIDS = new Set(['headshot', 'bedrocklogo']);
const LOGO_MAX_BYTES = 30000;
/** PURE: the real inline images among Graph attachment metadata [{ name, contentType, size, isInline, contentId }]. */
function realInlineImages(list) {
  return (list || []).filter((a) => a && a.isInline
    && (/^image\//i.test(String(a.contentType || '')) || /\.(jpe?g|png|gif|heic|heif|webp|bmp|tiff?)$/i.test(String(a.name || '')))
    && !OWN_SIGNATURE_IMAGES.has(String(a.name || '').toLowerCase()) && !OWN_SIGNATURE_CIDS.has(String(a.contentId || '').toLowerCase())
    && !(LOGO_NAME_RE.test(String(a.name || '')) && Number(a.size || 0) < LOGO_MAX_BYTES));
}
/** PURE: does the raw HTML body reference an inline image (decided on the HTML, never on the converted text)? */
function htmlHasInlineImage(html) { return /<img\s[^>]*src\s*=\s*["']?cid:/i.test(String(html || '')); }
/** The real inline images of one message (metadata only): [{ name, contentType, size }]. Never throws. */
async function fetchInlineImages(mailbox, graphId) {
  if (!isConfigured() || !mailbox || !graphId) return [];
  try {
    const token = await getToken();
    const r = await fetch(`${mailboxUrl(mailbox, 'lib/email/graph_attachments.js')}/messages/${encodeURIComponent(graphId)}/attachments?$select=name,contentType,size,isInline,contentId`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return [];
    return realInlineImages((await r.json()).value || []).map((a) => ({ name: a.name || 'image', contentType: a.contentType || '', size: a.size || null }));
  } catch (_) { return []; }
}

module.exports = { blocksFromFiles, realInlineImages, htmlHasInlineImage, fetchInlineImages, OWN_SIGNATURE_IMAGES, fetchAttachmentNames, fetchAttachmentBlocks, fetchMessageText, fetchMessageRecipients, fetchAttachmentBuffers, fetchAllAttachmentBuffers, fetchInvoicePdf, htmlToText, listAndFetchAttachments, fetchBillAttachments };

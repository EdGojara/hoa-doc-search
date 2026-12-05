// ============================================================================
// lib/comms/portal_files.js  (Ed Gojara 2026-12-04: "Complete homeowner file uploads,
// including attachments related to Annie's ARC applications.")
// ----------------------------------------------------------------------------
// Files a homeowner attaches to a portal message. PDFs and images only, checked by
// their actual bytes (a renamed file is refused), stored in the 'documents' bucket
// under portal-messages/<thread>/<message>/, recorded on the message
// (messages.attachments_jsonb) and as email_attachments rows on the message's hub
// row, so the Communications hub and Homeowner 360 show them with the message.
// Homeowners receive short-lived signed links, only for their own conversation.
// No model call; nothing runs except on an upload or a read.
// ============================================================================

const BUCKET = 'documents';
const MAX_FILES = 5;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;

/** PURE: what the bytes are, or null when not an accepted type. */
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  const b = (i) => buf[i];
  const ascii = (s, e) => buf.slice(s, e).toString('latin1');
  if (ascii(0, 5) === '%PDF-') return { mime: 'application/pdf', ext: 'pdf', image: false };
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return { mime: 'image/jpeg', ext: 'jpg', image: true };
  if (b(0) === 0x89 && ascii(1, 4) === 'PNG') return { mime: 'image/png', ext: 'png', image: true };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp', image: true };
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return { mime: 'image/gif', ext: 'gif', image: true };
  if (ascii(4, 8) === 'ftyp' && /^(heic|heix|hevc|mif1|msf1|heim|heis)$/.test(ascii(8, 12))) return { mime: 'image/heic', ext: 'heic', image: true };
  return null;
}

const safeName = (name, ext) => {
  let n = String(name || '').replace(/[\\/]/g, '_').replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || `attachment.${ext}`;
  if (!/\.[A-Za-z0-9]{2,5}$/.test(n)) n = `${n}.${ext}`;
  return n;
};

/**
 * PURE: check the uploaded files (multer memory files). -> { ok, files: [{ buffer, filename, mime, image, size_bytes }] } | { ok: false, error, message }
 */
function validate(files) {
  const list = (files || []).filter((f) => f && f.buffer && f.buffer.length);
  if (list.length > MAX_FILES) return { ok: false, error: 'too_many_files', message: `Please attach no more than ${MAX_FILES} files.` };
  let total = 0;
  const out = []; const seen = new Map();
  for (const f of list) {
    if (f.buffer.length > MAX_FILE_BYTES) return { ok: false, error: 'file_too_large', message: `"${f.originalname || 'A file'}" is larger than 12 MB.` };
    total += f.buffer.length;
    const kind = sniff(f.buffer);
    if (!kind) return { ok: false, error: 'file_type', message: `"${f.originalname || 'A file'}" is not a PDF or a photo. Please attach PDFs or photos (JPG, PNG, HEIC).` };
    let filename = safeName(f.originalname, kind.ext);
    const k = filename.toLowerCase();
    const n = (seen.get(k) || 0) + 1; seen.set(k, n);
    if (n > 1) filename = filename.replace(/(\.[A-Za-z0-9]{2,5})$/, ` (${n})$1`);
    out.push({ buffer: f.buffer, filename, mime: kind.mime, image: kind.image, size_bytes: f.buffer.length });
  }
  if (total > MAX_TOTAL_BYTES) return { ok: false, error: 'files_too_large', message: 'The attachments are too large together. Please keep them under 40 MB.' };
  return { ok: true, files: out };
}

/**
 * Store validated files for one message. All or nothing: a failure removes what was stored and throws.
 * -> [{ storage_path, filename, mime, size_bytes, is_image }]
 */
async function store(supabase, { threadId, messageId, files }) {
  const saved = [];
  try {
    for (const f of files || []) {
      const path = `portal-messages/${threadId}/${messageId}/${Date.now()}_${f.filename.replace(/[^A-Za-z0-9._-]+/g, '_')}`;
      const { error } = await supabase.storage.from(BUCKET).upload(path, f.buffer, { contentType: f.mime, upsert: false });
      if (error) throw new Error(`"${f.filename}" was not stored: ${error.message}`);
      saved.push({ storage_path: path, filename: f.filename, mime: f.mime, size_bytes: f.size_bytes, is_image: !!f.image });
    }
    return saved;
  } catch (e) {
    await remove(supabase, saved.map((s) => s.storage_path));
    throw e;
  }
}

async function remove(supabase, paths) {
  if (!paths || !paths.length) return;
  try { const { error } = await supabase.storage.from(BUCKET).remove(paths); if (error) console.warn('[portal_files] stored files not removed:', error.message); }
  catch (e) { console.warn('[portal_files] stored files not removed:', e.message); }
}

/** The hub's copy of each file (Communications hub, Homeowner 360). Best effort: the files are on the message already. */
async function recordInHub(supabase, { emailId, files, communityId, propertyId, contactId, senderEmail }) {
  if (!emailId || !files || !files.length) return;
  const rows = files.map((f) => ({ email_message_id: emailId, community_id: communityId || null, resolved_property_id: propertyId || null, resolved_contact_id: contactId || null,
    sender_email: senderEmail ? String(senderEmail).toLowerCase() : null, filename: f.filename, mime: f.mime, size_bytes: f.size_bytes, storage_path: f.storage_path, is_image: !!f.is_image, record_ownership: 'association_record' }));
  const { error } = await supabase.from('email_attachments').insert(rows);
  if (error) console.warn('[portal_files] hub attachment rows not written (the files are on the message):', error.message);
}

/** For the homeowner: name, type, size and a link that expires in an hour. Never the storage path. */
async function signedForHomeowner(supabase, attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  return Promise.all(list.map(async (a) => {
    let url = null;
    if (a && a.storage_path) {
      try { const { data } = await supabase.storage.from(BUCKET).createSignedUrl(a.storage_path, 3600); url = data ? data.signedUrl : null; }
      catch (_) { url = null; }
    }
    return { filename: (a && a.filename) || 'attachment', mime: (a && a.mime) || null, size_bytes: (a && a.size_bytes) || null, url };
  }));
}

/**
 * For the drafter (Ed 2026-12-05: "If Claire cannot read an attachment, she must not claim to know its
 * contents."): the files on a portal message as the same blocks an emailed file becomes, through the one
 * shared builder. A file that cannot be downloaded is named as not read, never silently dropped.
 * -> { blocks, summary, named, skipped }
 */
async function fileBlocks(supabase, attachments) {
  const list = (Array.isArray(attachments) ? attachments : []).filter((a) => a && a.storage_path);
  const { blocksFromFiles } = require('../email/graph_attachments');
  return blocksFromFiles(list.map((a) => ({
    meta: { name: a.filename || 'attachment', contentType: a.mime || '', size: a.size_bytes || 0 },
    getBase64: async () => {
      const { data, error } = await supabase.storage.from(BUCKET).download(a.storage_path);
      if (error || !data) { console.warn('[portal_files] file not read for the drafter:', (error && error.message) || 'no data'); return null; }
      return Buffer.from(await data.arrayBuffer()).toString('base64');
    },
  })));
}

module.exports = { BUCKET, MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, sniff, validate, store, remove, recordInHub, signedForHomeowner, fileBlocks };

// Homeowner portal attachments (Ed 2026-12-04: "Complete homeowner file uploads, including attachments
// related to Annie's ARC applications."). lib/comms/portal_files: type by bytes, limits, safe names,
// all-or-nothing storage, hub rows, signed links without storage paths. In-memory storage only.
const assert = require('assert');
const PF = require('../lib/comms/portal_files');

let failed = 0; const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const pdf = () => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(20)]);
const jpg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
const heic = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(20)]);
const f = (originalname, buffer) => ({ originalname, buffer });

function fakeStore({ failOn } = {}) {
  const objects = new Map(); const removed = []; const inserted = [];
  return {
    objects, removed, inserted,
    storage: { from: (b) => ({
      upload: async (path, buf) => { assert.strictEqual(b, 'documents'); if (failOn && path.includes(failOn)) return { error: { message: 'boom' } }; objects.set(path, buf); return { error: null }; },
      remove: async (paths) => { paths.forEach((p) => { objects.delete(p); removed.push(p); }); return { error: null }; },
      createSignedUrl: async (p, s) => ({ data: { signedUrl: `https://signed/${encodeURIComponent(p)}?t=${s}` } }),
    }) },
    from: (table) => ({ insert: async (rows) => { inserted.push({ table, rows }); return { error: null }; } }),
  };
}

t('sniff: PDF, JPEG, PNG, HEIC accepted by bytes; text and short buffers refused', () => {
  assert.strictEqual(PF.sniff(pdf()).mime, 'application/pdf');
  assert.strictEqual(PF.sniff(jpg()).mime, 'image/jpeg');
  assert.strictEqual(PF.sniff(png()).mime, 'image/png');
  assert.strictEqual(PF.sniff(heic()).mime, 'image/heic');
  assert.strictEqual(PF.sniff(Buffer.from('MZ this is an exe pretending')), null);
  assert.strictEqual(PF.sniff(Buffer.from('%PDF')), null);
  assert.strictEqual(PF.sniff(null), null);
});

t('validate: a renamed file is refused by its bytes, with a plain message', () => {
  const r = PF.validate([f('plans.pdf', Buffer.from('<html>not a pdf at all</html>'))]);
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'file_type'); assert.match(r.message, /plans\.pdf/);
  assert.ok(!/—/.test(r.message), 'no em dash');
});

t('validate: limits on count, per-file size and total', () => {
  assert.strictEqual(PF.validate(Array.from({ length: 6 }, (_, i) => f(`a${i}.pdf`, pdf()))).error, 'too_many_files');
  const big = Buffer.concat([pdf(), Buffer.alloc(PF.MAX_FILE_BYTES)]);
  assert.strictEqual(PF.validate([f('big.pdf', big)]).error, 'file_too_large');
  const eleven = Buffer.concat([pdf(), Buffer.alloc(11 * 1024 * 1024)]);
  assert.strictEqual(PF.validate([1, 2, 3, 4].map((i) => f(`p${i}.pdf`, eleven))).error, 'files_too_large');
});

t('validate: empty input is ok with no files; empty buffers are ignored', () => {
  assert.deepStrictEqual(PF.validate(undefined), { ok: true, files: [] });
  assert.deepStrictEqual(PF.validate([f('x.pdf', Buffer.alloc(0))]), { ok: true, files: [] });
});

t('validate: safe names, extension added, duplicates numbered', () => {
  const r = PF.validate([f('../../etc/passwd', pdf()), f('Site Plan.pdf', pdf()), f('site plan.PDF', pdf()), f('', jpg())]);
  assert.ok(r.ok);
  const names = r.files.map((x) => x.filename);
  assert.ok(!names[0].includes('/') && !names[0].includes('\\'), names[0]); assert.match(names[0], /\.pdf$/);
  assert.strictEqual(names[1], 'Site Plan.pdf'); assert.strictEqual(names[2], 'site plan (2).PDF');
  assert.strictEqual(names[3], 'attachment.jpg');
  assert.strictEqual(r.files[3].image, true); assert.strictEqual(r.files[1].mime, 'application/pdf');
});

t('store: under portal-messages/<thread>/<message>/ in the documents bucket', async () => {
  const db = fakeStore();
  const { files } = PF.validate([f('a.pdf', pdf()), f('b.jpg', jpg())]);
  const saved = await PF.store(db, { threadId: 'th1', messageId: 'm1', files });
  assert.strictEqual(saved.length, 2);
  saved.forEach((s) => assert.match(s.storage_path, /^portal-messages\/th1\/m1\/\d+_/));
  assert.strictEqual(saved[1].is_image, true); assert.strictEqual(db.objects.size, 2);
});

t('store: all or nothing; a failure removes what was stored and throws', async () => {
  const db = fakeStore({ failOn: 'b.jpg' });
  const { files } = PF.validate([f('a.pdf', pdf()), f('b.jpg', jpg())]);
  await assert.rejects(PF.store(db, { threadId: 'th1', messageId: 'm1', files }), /b\.jpg/);
  assert.strictEqual(db.objects.size, 0); assert.strictEqual(db.removed.length, 1);
});

t('recordInHub: one email_attachments row per file as an association record; nothing without an email id', async () => {
  const db = fakeStore();
  const files = [{ filename: 'a.pdf', mime: 'application/pdf', size_bytes: 10, storage_path: 'p/a', is_image: false }];
  await PF.recordInHub(db, { emailId: null, files });
  assert.strictEqual(db.inserted.length, 0);
  await PF.recordInHub(db, { emailId: 'e1', files, communityId: 'c1', propertyId: 'p1', contactId: 'k1', senderEmail: 'Home@Owner.com' });
  const row = db.inserted[0].rows[0];
  assert.strictEqual(db.inserted[0].table, 'email_attachments');
  assert.strictEqual(row.email_message_id, 'e1'); assert.strictEqual(row.record_ownership, 'association_record');
  assert.strictEqual(row.sender_email, 'home@owner.com'); assert.strictEqual(row.resolved_property_id, 'p1');
});

t('signedForHomeowner: one-hour links, never the storage path; junk input is safe', async () => {
  const db = fakeStore();
  const out = await PF.signedForHomeowner(db, [{ storage_path: 'portal-messages/t/m/1_a.pdf', filename: 'a.pdf', mime: 'application/pdf', size_bytes: 9 }, null]);
  assert.strictEqual(out.length, 2);
  assert.ok(!('storage_path' in out[0])); assert.match(out[0].url, /t=3600$/);
  assert.strictEqual(out[1].url, null); assert.strictEqual(out[1].filename, 'attachment');
  assert.deepStrictEqual(await PF.signedForHomeowner(db, 'nope'), []);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log('  ok  ', name); } catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();

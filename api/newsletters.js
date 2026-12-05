// ============================================================================
// Newsletter Studio API  (Ed 2026-08-03)
// ----------------------------------------------------------------------------
// Mounts at /api/newsletters. A newsletter is an ISSUE (newsletter_issues) made
// of ordered SECTIONS (newsletter_sections). Sections are assembled from
// platform data by the generator, then edited by staff, then the issue renders
// to web / print from one source.
//
// Auth: staff-tier for all editing + draft reads (requireStaff). The public
// web view of a PUBLISHED issue is served separately (server.js) without auth.
// ============================================================================

const { route: aiRoute } = require('../lib/ai/router');
const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const { requireStaff } = require('./_require_admin');
const { isValidSectionType, NEWSLETTER_SECTION_TYPES } = require('../lib/newsletters/section_types');
const { generateNewsletterDraft } = require('../lib/newsletters/generate');
const { scanCommunityEvents } = require('../lib/events/detect_events');
const { listKeyEvents, captureKeyEvents, CATEGORIES: KEY_EVENT_CATEGORIES } = require('../lib/events/key_events');
const { scanProjectDecisions, persistProposals } = require('../lib/events/project_decisions');
const { buildAnnualRecapSections } = require('../lib/newsletters/annual_recap');
const { renderNewsletterHTML } = require('../lib/newsletters/render');
const { sendEmail } = require('../lib/notifications/email');
const Anthropic = require('../lib/ai/anthropic');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const router = express.Router();

// Owner/resident sends (Ed 2026-12-04): no longer sent from here. They are
// prepared as broadcasts and released only through Communications > Broadcasts
// with the owner's approval (replaces the 2026-08-03 staff-only switch).

// Render a flyer/issue to BOTH a print PDF and a poster PNG in one browser.
async function renderFlyerAssets(bundle) {
  const puppeteer = require('puppeteer');
  const html = renderNewsletterHTML(bundle, { mode: 'print' });
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 816, height: 1056, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 60000 });
    await page.emulateMediaType('print');
    const pdf = await page.pdf({ format: 'Letter', printBackground: true, preferCSSPageSize: true });
    let png;
    const el = await page.$('.fl-page');
    png = el ? await el.screenshot({ type: 'png' }) : await page.screenshot({ type: 'png', fullPage: true });
    return { pdf, png };
  } finally { try { await browser.close(); } catch (_) {} }
}

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'issue';
}
// A short random suffix so re-generating a draft for the same community + month
// never collides with the UNIQUE(community_id, slug) constraint (Ed 2026-08-03:
// every regenerate was failing with a duplicate-key error).
function uniqueSlug(base) { return `${base}-${crypto.randomBytes(3).toString('hex')}`; }
function monthLabel(isoMonth) {
  try {
    const d = new Date(String(isoMonth).slice(0, 7) + '-01T12:00:00');
    return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  } catch (_) { return isoMonth; }
}

// GET /section-types — the section library for the Studio's Add dropdown.
router.get('/section-types', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    res.json({ types: NEWSLETTER_SECTION_TYPES });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- Issues -----------------------------------------------------------------

// GET /issues?community_id= — list issues (newest first).
router.get('/issues', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    let q = supabase.from('newsletter_issues')
      .select('id, community_id, title, slug, issue_month, status, format_key, cover_image_url, published_at, updated_at')
      .order('issue_month', { ascending: false }).limit(500);
    if (req.query.community_id) q = q.eq('community_id', req.query.community_id);
    const { data, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    res.json({ issues: data || [] });
  } catch (err) { console.error('[newsletters.issues]', err); res.status(500).json({ error: err.message }); }
});

// GET /issues/:id — one issue with its ordered sections.
router.get('/issues/:id', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const { data: issue, error } = await supabase.from('newsletter_issues').select('*').eq('id', req.params.id).maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    if (!issue) return res.status(404).json({ error: 'not found' });
    const { data: sections, error: se } = await supabase.from('newsletter_sections')
      .select('*').eq('newsletter_issue_id', issue.id).order('display_order', { ascending: true });
    if (se) return res.status(500).json({ error: se.message });
    let community = null;
    try {
      const { data: c } = await supabase.from('communities').select('id, name').eq('id', issue.community_id).maybeSingle();
      community = c || null;
    } catch (_) {}
    res.json({ issue, sections: sections || [], community });
  } catch (err) { console.error('[newsletters.issue]', err); res.status(500).json({ error: err.message }); }
});

// POST /issues — create an empty issue manually.
router.post('/issues', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id required' });
    if (!b.issue_month) return res.status(400).json({ error: 'issue_month required' });
    const month = String(b.issue_month).slice(0, 7);
    const title = (b.title || '').trim() || `${monthLabel(month)} Newsletter`;
    const format = ['community_update', 'community_magazine', 'announcement'].includes(b.format_key) ? b.format_key : 'community_update';
    const row = {
      community_id: b.community_id, title, slug: uniqueSlug(`${month}-${slugify(title)}`),
      issue_month: `${month}-01`, format_key: format, template_key: b.template_key || 'community-update',
      introduction: (b.introduction || '').trim() || null,
      created_by: u.user.id, created_by_name: u.full_name || null,
    };
    const { data, error } = await supabase.from('newsletter_issues').insert(row).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, issue: data });
  } catch (err) { console.error('[newsletters.create]', err); res.status(500).json({ error: err.message }); }
});

// POST /issues/generate — AI-assemble a draft from platform data.
router.post('/issues/generate', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id required' });
    if (!b.issue_month) return res.status(400).json({ error: 'issue_month required' });
    const month = String(b.issue_month).slice(0, 7);
    const format = ['community_update', 'community_magazine', 'announcement'].includes(b.format_key) ? b.format_key : 'community_update';

    const draft = await generateNewsletterDraft({
      supabase, communityId: b.community_id, issueMonth: month, formatKey: format,
    });

    const title = draft.title || `${monthLabel(month)} Newsletter`;
    const { data: issue, error: ie } = await supabase.from('newsletter_issues').insert({
      community_id: b.community_id, title, slug: uniqueSlug(`${month}-${slugify(title)}`),
      issue_month: `${month}-01`, format_key: format, template_key: 'community-update',
      introduction: draft.introduction || null, cover_image_url: draft.cover_image_url || null,
      created_by: u.user.id, created_by_name: u.full_name || null,
    }).select().single();
    if (ie) return res.status(500).json({ error: ie.message });

    const rows = (draft.sections || []).map((s, i) => ({
      newsletter_issue_id: issue.id,
      section_type: isValidSectionType(s.section_type) ? s.section_type : 'custom_article',
      title: s.title || null, subtitle: s.subtitle || null,
      body_json: s.body_json || {}, image_url: s.image_url || null,
      display_order: i, ai_generated: !!s.ai_generated, needs_review: !!s.needs_review,
      source_metadata: s.source_metadata || {},
    }));
    if (rows.length) {
      const { error: se } = await supabase.from('newsletter_sections').insert(rows);
      if (se) return res.status(500).json({ error: se.message });
    }
    res.json({ ok: true, issue_id: issue.id, section_count: rows.length, notes: draft.notes || [] });
  } catch (err) { console.error('[newsletters.generate]', err); res.status(500).json({ error: err.message }); }
});

// PATCH /issues/:id — edit issue-level fields.
router.patch('/issues/:id', express.json(), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const b = req.body || {};
    const patch = {};
    for (const f of ['title', 'introduction', 'cover_image_url', 'template_key']) if (f in b) patch[f] = b[f];
    if ('status' in b && ['draft', 'review', 'approved', 'published', 'archived'].includes(b.status)) patch.status = b.status;
    if ('format_key' in b && ['community_update', 'community_magazine', 'announcement'].includes(b.format_key)) patch.format_key = b.format_key;
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'no editable fields' });
    const { data, error } = await supabase.from('newsletter_issues').update(patch).eq('id', req.params.id).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, issue: data });
  } catch (err) { console.error('[newsletters.patch]', err); res.status(500).json({ error: err.message }); }
});

// POST /issues/:id/publish — mark published + stamp published_at.
router.post('/issues/:id/publish', express.json(), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const { data, error } = await supabase.from('newsletter_issues')
      .update({ status: 'published', published_at: new Date().toISOString() })
      .eq('id', req.params.id).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, issue: data });
  } catch (err) { console.error('[newsletters.publish]', err); res.status(500).json({ error: err.message }); }
});

// DELETE /issues/:id — remove an issue (sections cascade).
router.delete('/issues/:id', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const { error } = await supabase.from('newsletter_issues').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
  } catch (err) { console.error('[newsletters.delete]', err); res.status(500).json({ error: err.message }); }
});

// --- Sections ---------------------------------------------------------------

// POST /issues/:id/sections — add a section (appended to the end).
router.post('/issues/:id/sections', express.json(), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const b = req.body || {};
    if (!isValidSectionType(b.section_type)) return res.status(400).json({ error: 'invalid section_type' });
    const { data: last } = await supabase.from('newsletter_sections')
      .select('display_order').eq('newsletter_issue_id', req.params.id)
      .order('display_order', { ascending: false }).limit(1).maybeSingle();
    const nextOrder = (last && typeof last.display_order === 'number') ? last.display_order + 1 : 0;
    const row = {
      newsletter_issue_id: req.params.id, section_type: b.section_type,
      title: b.title || null, subtitle: b.subtitle || null,
      body_json: b.body_json || {}, image_url: b.image_url || null,
      display_order: nextOrder,
      visibility: Array.isArray(b.visibility) ? b.visibility : ['web', 'email', 'pdf'],
    };
    const { data, error } = await supabase.from('newsletter_sections').insert(row).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, section: data });
  } catch (err) { console.error('[newsletters.section.add]', err); res.status(500).json({ error: err.message }); }
});

// PATCH /sections/:id — edit a section.
router.patch('/sections/:id', express.json(), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const b = req.body || {};
    const patch = {};
    for (const f of ['title', 'subtitle', 'body_json', 'image_url', 'page_break_before', 'visibility']) if (f in b) patch[f] = b[f];
    if ('section_type' in b) { if (!isValidSectionType(b.section_type)) return res.status(400).json({ error: 'invalid section_type' }); patch.section_type = b.section_type; }
    if ('approval_status' in b && ['draft', 'approved', 'rejected'].includes(b.approval_status)) patch.approval_status = b.approval_status;
    if ('needs_review' in b) patch.needs_review = !!b.needs_review;
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'no editable fields' });
    const { data, error } = await supabase.from('newsletter_sections').update(patch).eq('id', req.params.id).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, section: data });
  } catch (err) { console.error('[newsletters.section.patch]', err); res.status(500).json({ error: err.message }); }
});

// DELETE /sections/:id — remove a section.
router.delete('/sections/:id', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const { error } = await supabase.from('newsletter_sections').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
  } catch (err) { console.error('[newsletters.section.delete]', err); res.status(500).json({ error: err.message }); }
});

// POST /issues/:id/reorder — body { order: [sectionId, ...] } sets display_order.
router.post('/issues/:id/reorder', express.json(), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const order = (req.body && req.body.order) || [];
    if (!Array.isArray(order)) return res.status(400).json({ error: 'order[] required' });
    for (let i = 0; i < order.length; i++) {
      const { error } = await supabase.from('newsletter_sections')
        .update({ display_order: i }).eq('id', order[i]).eq('newsletter_issue_id', req.params.id);
      if (error) return res.status(500).json({ error: error.message });
    }
    res.json({ ok: true });
  } catch (err) { console.error('[newsletters.reorder]', err); res.status(500).json({ error: err.message }); }
});

// --- AI writer + images -----------------------------------------------------

const uploadImg = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// POST /ai/write — write an article or spotlight blurb. body: { kind, prompt,
// community_id?, title? }. Returns { title, markdown }. For spotlights of real
// people/businesses the model uses ONLY the facts staff supply and flags gaps.
router.post('/ai/write', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const b = req.body || {};
    if (!b.prompt || !String(b.prompt).trim()) return res.status(400).json({ error: 'prompt required' });
    const kind = b.kind || 'article';
    let communityName = '';
    if (b.community_id) { try { const { data } = await supabase.from('communities').select('name').eq('id', b.community_id).maybeSingle(); communityName = (data && data.name) || ''; } catch (_) {} }

    const guidance = {
      article: 'Write a friendly, interesting community-newsletter article. Educational or fun is fine.',
      resident_spotlight: 'Write a warm "resident spotlight" featuring a neighbor. Use ONLY the facts provided — never invent details about a real person. If something is missing, write [STAFF REVIEW REQUIRED].',
      vendor_spotlight: 'Write a friendly "local business spotlight". Use ONLY the facts provided about the business — never invent hours, prices, or claims. Flag gaps with [STAFF REVIEW REQUIRED].',
      business_feature: 'Write a friendly feature on a local business. Use ONLY the supplied facts; never invent details. Flag gaps with [STAFF REVIEW REQUIRED].',
      in_the_news: 'Write a short, upbeat "community in the news" item. Use ONLY the supplied facts about real people/events; flag gaps with [STAFF REVIEW REQUIRED].',
    }[kind] || 'Write a friendly community-newsletter article.';

    const sys = `You are Phoebe Hart, Bedrock's community engagement coordinator (the warm, people-first voice of the community), writing for homeowners.
${guidance}
Rules: warm, welcoming, service-oriented; write for homeowners, not HOA professionals; no legal conclusions; do not describe covenant enforcement in an aggressive tone. NEVER invent dates, prices, names, statistics, or facts about real people or businesses beyond what is supplied. Return STRICT JSON only.`;
    const user = `Community: ${communityName || '(unspecified)'}
Topic / facts from staff: "${String(b.prompt).trim()}"
${b.title ? 'Suggested title: ' + b.title : ''}
Return JSON: { "title": "a short friendly title", "markdown": "the article body in simple markdown (paragraphs, and - bullet lists if useful), ~120-260 words" }`;
    const resp = await anthropic.messages.create({ model: aiRoute('newsletters.write'), max_tokens: 1200, system: sys, messages: [{ role: 'user', content: user }] });
    const text = (resp.content || []).map((c) => c.text || '').join('');
    console.log('[newsletter.ai-write] returned:', text.slice(0, 200));
    const a = text.indexOf('{'), z = text.lastIndexOf('}');
    const parsed = (a >= 0 && z > a) ? JSON.parse(text.slice(a, z + 1)) : {};
    res.json({ ok: true, title: parsed.title || b.title || '', markdown: parsed.markdown || '' });
  } catch (err) { console.error('[newsletter.ai-write]', err); res.status(500).json({ error: err.message }); }
});

// POST /images/generate — generate a flyer/illustration image with OpenAI
// (gpt-image-1; same key already used for search embeddings). Brand-safe prompt
// wrapper: no real logos, trademarks, or readable text. Returns a hosted URL.
router.post('/images/generate', express.json(), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    if (!process.env.OPENAI_API_KEY) return res.status(400).json({ error: 'image_generation_unavailable', detail: 'AI image generation is not configured on this environment.' });
    const prompt = (req.body && req.body.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'prompt required' });
    const size = req.body.size === 'portrait' ? '1024x1536' : (req.body.size === 'landscape' ? '1536x1024' : '1024x1024');
    const style = req.body.style === 'photo' ? 'photo' : 'illustration';
    const noText = 'Absolutely NO signs, banners, storefronts, monuments, posters, or lettering of any kind, and no readable text, words, brand names, logos, or trademarks anywhere in the image.';
    const safe = style === 'photo'
      ? `A realistic, high-quality photograph for a community (HOA) newsletter: ${prompt}. Photorealistic, natural lighting, candid, warm and welcoming, inclusive, family-friendly. ${noText}`
      : `A warm, friendly, high-quality illustration for a community (HOA) newsletter: ${prompt}. Bright, welcoming, inclusive, family-friendly. Flat modern illustration style. ${noText}`;
    const OpenAI = require('openai');
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const result = await openai.images.generate({ model: 'gpt-image-1', prompt: safe, size, n: 1 });
    const b64 = result && result.data && result.data[0] && result.data[0].b64_json;
    if (!b64) return res.status(500).json({ error: 'no image returned' });
    const buf = Buffer.from(b64, 'base64');
    const path = `newsletters/images/ai-${crypto.randomUUID()}.png`;
    const { error } = await supabase.storage.from('documents').upload(path, buf, { contentType: 'image/png', upsert: false });
    if (error) return res.status(500).json({ error: error.message });
    const { data: signed } = await supabase.storage.from('documents').createSignedUrl(path, 60 * 60 * 24 * 365);
    res.json({ ok: true, url: (signed && signed.signedUrl) || null });
  } catch (err) { console.error('[newsletter.images.generate]', err); res.status(500).json({ error: err.message }); }
});

// POST /images — upload an image (multipart 'file'); returns a hosted URL to
// drop into a section. Stored in the documents bucket under newsletters/images.
router.post('/images', uploadImg.single('file'), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    if (!req.file) return res.status(400).json({ error: 'file required' });
    const ext = (req.file.originalname || '').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const path = `newsletters/images/${crypto.randomUUID()}.${ext}`;
    const { error } = await supabase.storage.from('documents').upload(path, req.file.buffer, { contentType: req.file.mimetype || 'image/jpeg', upsert: false });
    if (error) return res.status(500).json({ error: error.message });
    const { data: signed } = await supabase.storage.from('documents').createSignedUrl(path, 60 * 60 * 24 * 365);
    res.json({ ok: true, url: (signed && signed.signedUrl) || null });
  } catch (err) { console.error('[newsletter.images]', err); res.status(500).json({ error: err.message }); }
});

// GET /photo-url?photo_id= — re-sign a community photo with a long-lived URL so
// it can be used as a flyer/newsletter image (the library's own list uses a
// 10-min preview URL that would expire on the published piece).
router.get('/photo-url', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const photoId = req.query.photo_id;
    if (!photoId) return res.status(400).json({ error: 'photo_id required' });
    const { data: photo, error } = await supabase.from('community_photos').select('storage_path, storage_bucket').eq('id', photoId).maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    if (!photo) return res.status(404).json({ error: 'photo not found' });
    const { data: signed } = await supabase.storage.from(photo.storage_bucket || 'documents').createSignedUrl(photo.storage_path, 60 * 60 * 24 * 365);
    res.json({ ok: true, url: (signed && signed.signedUrl) || null });
  } catch (err) { console.error('[newsletter.photo-url]', err); res.status(500).json({ error: err.message }); }
});

// --- Rendering --------------------------------------------------------------

async function loadIssueBundle(id) {
  const { data: issue, error } = await supabase.from('newsletter_issues').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!issue) return null;
  const { data: sections, error: se } = await supabase.from('newsletter_sections')
    .select('*').eq('newsletter_issue_id', id).order('display_order', { ascending: true });
  if (se) throw se;
  let community = null;
  try { const { data: c } = await supabase.from('communities').select('id, name, slug').eq('id', issue.community_id).maybeSingle(); community = c || null; } catch (_) {}
  return { issue, sections: sections || [], community };
}

// GET /issues/:id/html?mode=web|print — rendered HTML (staff; Studio fetches
// this with auth and drops it into a preview iframe via srcdoc).
router.get('/issues/:id/html', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const bundle = await loadIssueBundle(req.params.id);
    if (!bundle) return res.status(404).send('Not found');
    const mode = req.query.mode === 'print' ? 'print' : 'web';
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(renderNewsletterHTML(bundle, { mode }));
  } catch (err) { console.error('[newsletters.html]', err); res.status(500).send('Render failed'); }
});

// GET /issues/:id/pdf — print-ready PDF via puppeteer. Self-contained HTML is
// set directly on the page (setContent), so no auth cookie / preview URL dance.
router.get('/issues/:id/pdf', async (req, res) => {
  let browser;
  try {
    if (!(await requireStaff(req, res))) return;
    const bundle = await loadIssueBundle(req.params.id);
    if (!bundle) return res.status(404).json({ error: 'not found' });
    const html = renderNewsletterHTML(bundle, { mode: 'print' });
    const puppeteer = require('puppeteer');
    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 60000 });
    await page.emulateMediaType('print');
    const pdf = await page.pdf({ format: 'Letter', printBackground: true, preferCSSPageSize: true });
    await browser.close(); browser = null;
    const fname = `${(bundle.community && bundle.community.name) || 'community'}-newsletter`.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="${fname}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error('[newsletters.pdf]', err);
    res.status(500).json({ error: 'PDF generation failed' });
  } finally { if (browser) { try { await browser.close(); } catch (_) {} } }
});

// GET /public/:id — resident-facing web view. NO auth, but ONLY published
// issues are served (drafts stay staff-only). This is the link residents open.
router.get('/public/:id', async (req, res) => {
  try {
    const bundle = await loadIssueBundle(req.params.id);
    if (!bundle || bundle.issue.status !== 'published') return res.status(404).send('<h1>Newsletter not found</h1>');
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(renderNewsletterHTML(bundle, { mode: 'web' }));
  } catch (err) { console.error('[newsletters.public]', err); res.status(500).send('Error'); }
});

// --- Flyers -----------------------------------------------------------------

// POST /flyers/generate — create a flyer (a one-section 'flyer' issue). If a
// free-text prompt is given, the AI polishes ONLY the copy (headline / tagline /
// blurb); the factual fields (date, time, location, links) are used verbatim.
router.post('/flyers/generate', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id required' });
    const fields = b.fields || {};
    let community = { name: '' };
    try { const { data } = await supabase.from('communities').select('name').eq('id', b.community_id).maybeSingle(); if (data) community = data; } catch (_) {}

    let copy = { headline: fields.headline || '', tagline: fields.tagline || '', description: fields.description || '', kicker: fields.kicker || '' };
    if (b.prompt && String(b.prompt).trim()) {
      try {
        const sys = `You write short, punchy, friendly copy for a community event flyer. Return STRICT JSON only.
Rules: warm and inviting; NEVER invent dates, times, prices, or locations (those are supplied separately); keep it celebratory and community-oriented; no legal or enforcement tone.`;
        const user = `Event description from staff: "${String(b.prompt).trim()}"
Known facts (do not restate literally unless natural): community=${community.name}, date=${fields.event_date || ''}, time=${fields.event_time || ''}, location=${[fields.location_name, fields.location_address].filter(Boolean).join(' ')}.
Return JSON: { "kicker": "<= 4 words, e.g. community name or 'You're invited'", "headline": "the big flyer title, <= 5 words, exciting", "tagline": "one inviting line, <= 16 words", "description": "1-2 warm sentences about the event" }`;
        const resp = await anthropic.messages.create({ model: aiRoute('newsletters.write'), max_tokens: 600, system: sys, messages: [{ role: 'user', content: user }] });
        const text = (resp.content || []).map((c) => c.text || '').join('');
        const a = text.indexOf('{'), z = text.lastIndexOf('}');
        if (a >= 0 && z > a) { const p = JSON.parse(text.slice(a, z + 1)); copy = { headline: p.headline || copy.headline, tagline: p.tagline || copy.tagline, description: p.description || copy.description, kicker: p.kicker || copy.kicker }; }
      } catch (e) { console.warn('[flyer.generate] AI polish failed:', e.message); }
    }

    const headline = copy.headline || fields.headline || 'Community Event';
    const bodyJson = {
      headline, tagline: copy.tagline || fields.tagline || '', kicker: copy.kicker || fields.kicker || '',
      description: copy.description || fields.description || '',
      event_date: fields.event_date || '', event_time: fields.event_time || '',
      location_name: fields.location_name || '', location_address: fields.location_address || '',
      cta_label: fields.cta_label || '', cta_url: fields.cta_url || '',
      theme: fields.theme || 'summer', image_url: fields.image_url || '',
    };
    const month = (b.event_month ? String(b.event_month).slice(0, 7) : new Date().toISOString().slice(0, 7));
    const { data: issue, error: ie } = await supabase.from('newsletter_issues').insert({
      community_id: b.community_id, title: headline, slug: uniqueSlug(`${month}-${slugify(headline)}-flyer`),
      issue_month: `${month}-01`, format_key: 'flyer', template_key: 'flyer',
      created_by: u.user.id, created_by_name: u.full_name || null,
    }).select().single();
    if (ie) return res.status(500).json({ error: ie.message });
    const { error: se } = await supabase.from('newsletter_sections').insert({
      newsletter_issue_id: issue.id, section_type: 'flyer', title: headline, body_json: bodyJson, display_order: 0, ai_generated: !!b.prompt,
    });
    if (se) return res.status(500).json({ error: se.message });
    res.json({ ok: true, issue_id: issue.id, copy });
  } catch (err) { console.error('[flyer.generate]', err); res.status(500).json({ error: err.message }); }
});

// POST /flyers/polish — AI copy only (headline/tagline/description/kicker),
// creates nothing. Lets staff iterate wording before saving.
router.post('/flyers/polish', express.json(), async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const b = req.body || {}; const fields = b.fields || {};
    if (!b.prompt || !String(b.prompt).trim()) return res.status(400).json({ error: 'prompt required' });
    let communityName = '';
    if (b.community_id) { try { const { data } = await supabase.from('communities').select('name').eq('id', b.community_id).maybeSingle(); communityName = (data && data.name) || ''; } catch (_) {} }
    const sys = `You write short, punchy, friendly copy for a community event flyer. Return STRICT JSON only.
Rules: warm and inviting; NEVER invent dates, times, prices, or locations (supplied separately); celebratory, community-oriented; no legal/enforcement tone.`;
    const user = `Event description from staff: "${String(b.prompt).trim()}"
Known facts: community=${communityName}, date=${fields.event_date || ''}, time=${fields.event_time || ''}, location=${[fields.location_name, fields.location_address].filter(Boolean).join(' ')}.
Return JSON: { "kicker": "<= 4 words", "headline": "big title <= 5 words", "tagline": "one inviting line <= 16 words", "description": "1-2 warm sentences" }`;
    const resp = await anthropic.messages.create({ model: aiRoute('newsletters.write'), max_tokens: 600, system: sys, messages: [{ role: 'user', content: user }] });
    const text = (resp.content || []).map((c) => c.text || '').join('');
    const a = text.indexOf('{'), z = text.lastIndexOf('}');
    const copy = (a >= 0 && z > a) ? JSON.parse(text.slice(a, z + 1)) : {};
    res.json({ ok: true, copy: { headline: copy.headline || '', tagline: copy.tagline || '', description: copy.description || '', kicker: copy.kicker || '' } });
  } catch (err) { console.error('[flyer.polish]', err); res.status(500).json({ error: err.message }); }
});

// GET /issues/:id/png — poster PNG (staff). Used for the email embed + download.
router.get('/issues/:id/png', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const bundle = await loadIssueBundle(req.params.id);
    if (!bundle) return res.status(404).json({ error: 'not found' });
    const { png } = await renderFlyerAssets(bundle);
    res.set('Content-Type', 'image/png');
    res.set('Content-Disposition', `inline; filename="flyer.png"`);
    res.send(png);
  } catch (err) { console.error('[flyer.png]', err); res.status(500).json({ error: 'PNG generation failed' }); }
});

// POST /issues/:id/send-email — blast the flyer. STAFF-ONLY during go-live
// testing. Sends custom verbiage + the flyer embedded as an image + the flyer
// PDF attached. Body: { audience, subject, verbiage }.
router.post('/issues/:id/send-email', express.json({ limit: '1mb' }), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    const audience = b.audience || 'staff';
    const bundle = await loadIssueBundle(req.params.id);
    if (!bundle) return res.status(404).json({ error: 'not found' });

    // Owners/residents (Ed 2026-12-04, one broadcast engine): the flyer or newsletter is prepared as an
    // OPTIONAL broadcast (email + portal) and goes out only through Communications > Broadcasts, with the
    // full recipient list, opt-outs honored and the owner's approval. Nothing is emailed from here.
    if (audience !== 'staff') {
      // FORMER CLIENTS (Ed 2026-12-04, lib/community/lifecycle): optional mail stops for an ended or winding-down community.
      const lc = await require('../lib/community/lifecycle').canDo('broadcast_optional', bundle.issue.community_id);
      if (!lc.allowed) {
        console.warn(`[flyer.email] member broadcast refused community_id=${bundle.issue.community_id}: ${lc.reason}`);
        return res.status(409).json({ error: 'community_not_operational', detail: lc.reason });
      }
      const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const paras = String(b.verbiage || '').trim() ? String(b.verbiage).trim().split(/\n{2,}/).map((x) => `<p>${esc(x).replace(/\n/g, '<br>')}</p>`).join('') : '';
      const base = require('../lib/portal/public_host').portalLinkBase(req);
      const view = bundle.issue.status === 'published' ? `<p><a href="${base}/api/newsletters/public/${bundle.issue.id}">Read it online</a></p>` : '';
      // The flyer image, hosted through the broadcast image link (never expires in the email).
      let img = '';
      try {
        const { png } = await renderFlyerAssets(bundle);
        const path = `broadcasts/images/${require('crypto').randomUUID()}.png`;
        const up = await supabase.storage.from('documents').upload(path, png, { contentType: 'image/png', upsert: false });
        if (up.error) throw up.error;
        img = `<p><img src="${base}/api/broadcast/i/${require('../lib/comms/broadcast/render').sign({ p: path })}" alt="${esc(bundle.issue.title || 'Flyer')}" style="max-width:100%"></p>`;
      } catch (e) { console.warn('[flyer.email] flyer image not hosted for the broadcast:', e.message); }
      const { prepareBroadcast } = require('../lib/comms/broadcast/prepare');
      const out = await prepareBroadcast(supabase, {
        scope: 'single_community', target_community_id: bundle.issue.community_id,
        audience: audience === 'owners_and_residents' || audience === 'residents_only' ? audience : 'owners_only',
        notice_class: 'optional', notice_category: 'newsletter', template_id: 'monthly_newsletter', channels: ['email', 'portal'],
        subject_template: (b.subject || '').trim() || bundle.issue.title || 'Community update',
        body_html_template: `<p>Hi {{recipient_first_name}},</p>${paras}${img}${view}`,
        source_type: 'newsletter', source_id: bundle.issue.id,
      }, { userId: (u.user && u.user.id) || null, userName: u.full_name || u.email || null });
      return res.json({ ok: true, prepared: true, campaign_id: out.campaign.id, warnings: out.warnings,
        next: 'Prepared as a broadcast. Review the recipients and submit it for approval in Communications, Broadcasts.',
        url: `/admin/broadcasts?id=${out.campaign.id}` });
    }

    // Recipients: staff only (a review copy for the team).
    let recipients = [];
    {
      const { data, error } = await supabase.from('user_profiles').select('email, full_name, is_active').limit(500);
      if (error) return res.status(500).json({ error: error.message });
      recipients = (data || []).filter((x) => x && x.is_active !== false && x.email).map((x) => ({ email: x.email, name: x.full_name || '' }));
    }
    // Dedupe by email.
    const seen = new Set(); recipients = recipients.filter((r) => r.email && !seen.has(r.email.toLowerCase()) && seen.add(r.email.toLowerCase()));
    if (!recipients.length) return res.status(400).json({ error: 'no_recipients', detail: 'No active recipients found for that audience.' });

    // Render assets once.
    const { pdf, png } = await renderFlyerAssets(bundle);

    // Host the PNG so email clients can display it inline (data URIs are often
    // stripped). Long-lived signed URL so the email keeps rendering.
    let imgUrl = null;
    try {
      const path = `newsletters/flyers/${bundle.issue.id}.png`;
      await supabase.storage.from('documents').upload(path, png, { contentType: 'image/png', upsert: true });
      const { data: signed } = await supabase.storage.from('documents').createSignedUrl(path, 60 * 60 * 24 * 365);
      imgUrl = signed && signed.signedUrl ? signed.signedUrl : null;
    } catch (e) { console.warn('[flyer.email] png host failed:', e.message); }

    const subject = (b.subject || '').trim() || bundle.issue.title || 'Community Flyer';
    const verbiageHtml = (b.verbiage || '').trim()
      ? '<div style="font-size:15px;line-height:1.6;color:#20303f;margin:0 0 18px;">' + String(b.verbiage).trim().split(/\n{2,}/).map((p) => '<p style="margin:0 0 12px;">' + p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') + '</p>').join('') + '</div>'
      : '';
    const imgHtml = imgUrl ? `<img src="${imgUrl}" alt="${subject.replace(/"/g, '')}" style="width:100%;max-width:600px;border-radius:10px;display:block;margin:0 auto;">` : '<p style="color:#5f7488;">(Flyer attached as PDF.)</p>';
    const html = `<div style="max-width:640px;margin:0 auto;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;padding:8px;">
      ${verbiageHtml}${imgHtml}
      <p style="font-size:12.5px;color:#5f7488;text-align:center;margin:18px 0 0;">The full flyer is attached as a PDF. Sent by Bedrock Association Management.</p>
    </div>`;
    const attachments = [{ filename: `${slugify(subject)}.pdf`, content: Buffer.from(pdf).toString('base64') }];

    // Send with small concurrency.
    let sent = 0, failed = 0;
    for (let i = 0; i < recipients.length; i += 5) {
      const batch = recipients.slice(i, i + 5);
      const results = await Promise.all(batch.map((r) => sendEmail({ to: r.email, subject, html, attachments }).then((x) => !!(x && x.ok)).catch((e) => { console.warn('[flyer.email] send failed', r.email, e.message); return false; })));
      sent += results.filter(Boolean).length; failed += results.filter((x) => !x).length;
    }
    res.json({ ok: true, audience, recipients: recipients.length, sent, failed, staff_only: audience === 'staff' });
  } catch (err) { console.error('[flyer.send-email]', err); res.status(500).json({ error: err.message }); }
});

// --- Resident submissions (portal → Studio inbox) --------------------------
// Residents contribute community content from the portal (POST /api/portal/
// newsletter-submissions); staff review here, mark used/declined, then build
// them into an issue with the normal section blocks. (Ed 2026-09-06.)
router.get('/submissions', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const { community_id, status = 'new' } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    let q = supabase.from('newsletter_submissions').select('*').eq('community_id', community_id).order('created_at', { ascending: false }).limit(100);
    if (status && status !== 'all') q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw error;
    const rows = data || [];
    // Sign resident-uploaded photos (1h) so the Studio inbox can show them and
    // staff can open/download the full image if they pick the submission.
    const allPaths = rows.flatMap(r => (Array.isArray(r.photos) ? r.photos : []).map(p => p && p.path).filter(Boolean));
    let urlByPath = {};
    if (allPaths.length) {
      const { data: signed } = await supabase.storage.from('documents').createSignedUrls(allPaths, 60 * 60);
      for (const s of (signed || [])) { if (s && s.path && s.signedUrl) urlByPath[s.path] = s.signedUrl; }
    }
    for (const r of rows) {
      r.photo_urls = (Array.isArray(r.photos) ? r.photos : [])
        .map(p => p && p.path ? { url: urlByPath[p.path] || null, name: p.name || 'photo' } : null)
        .filter(x => x && x.url);
    }
    res.json({ submissions: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/submissions/:id/status', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const s = String((req.body || {}).status || '');
    if (!['new', 'used', 'declined'].includes(s)) return res.status(400).json({ error: 'bad_status' });
    const { error } = await supabase.from('newsletter_submissions')
      .update({ status: s, reviewed_by: (staff && staff.email) || null }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /submissions/:id/add-to-issue — one click: turn a resident's submission
// (text + their photo) into the right section in an open draft, attribute it to
// Phoebe, and mark the submission used. Curated: the section lands needs_review
// so staff polish before publishing. (Ed 2026-09-06 — resident-sourced loop.)
const SUBMISSION_SECTION_TYPE = {
  neighbor_spotlight: 'resident_spotlight',
  local_business: 'vendor_spotlight',
  event: 'event_feature',
  idea: 'custom_article',
  other: 'custom_article',
};
router.post('/submissions/:id/add-to-issue', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const issueId = String((req.body || {}).issue_id || '');
    if (!issueId) return res.status(400).json({ error: 'issue_id_required' });
    const { data: sub, error: subErr } = await supabase.from('newsletter_submissions').select('*').eq('id', req.params.id).maybeSingle();
    if (subErr) throw subErr;
    if (!sub) return res.status(404).json({ error: 'submission_not_found' });
    const { data: issue, error: issErr } = await supabase.from('newsletter_issues').select('id, community_id').eq('id', issueId).maybeSingle();
    if (issErr) throw issErr;
    if (!issue) return res.status(404).json({ error: 'issue_not_found' });
    if (issue.community_id !== sub.community_id) return res.status(400).json({ error: 'community_mismatch' });

    const sectionType = SUBMISSION_SECTION_TYPE[sub.category] || 'custom_article';
    // Build the body from what the resident sent — facts only, never invented.
    const bodyLines = [];
    if (sub.body) bodyLines.push(sub.body);
    if (sub.contact_info) bodyLines.push(`\n*Contact / where to find it:* ${sub.contact_info}`);
    if (sub.link) bodyLines.push(`\n${sub.link}`);
    const attribution = sub.submitted_by_name ? `\n\n*Submitted by ${sub.submitted_by_name}.*` : '';
    const markdown = `${bodyLines.join('\n')}${attribution}`.trim();

    // The resident's first photo becomes the section image (long-lived signed URL
    // so it survives in the published newsletter).
    let imageUrl = null;
    const firstPhoto = (Array.isArray(sub.photos) ? sub.photos : []).find(p => p && p.path);
    if (firstPhoto) {
      try {
        const { data: signed } = await supabase.storage.from('documents').createSignedUrl(firstPhoto.path, 60 * 60 * 24 * 365);
        if (signed && signed.signedUrl) imageUrl = signed.signedUrl;
      } catch (e) { console.warn('[newsletters.add-to-issue] sign photo failed:', e.message); }
    }

    const { data: last } = await supabase.from('newsletter_sections')
      .select('display_order').eq('newsletter_issue_id', issueId)
      .order('display_order', { ascending: false }).limit(1).maybeSingle();
    const nextOrder = (last && typeof last.display_order === 'number') ? last.display_order + 1 : 0;

    const row = {
      newsletter_issue_id: issueId, section_type: sectionType,
      title: sub.subject || null, subtitle: null,
      body_json: { markdown }, image_url: imageUrl,
      display_order: nextOrder, ai_generated: false, needs_review: true,
      source_metadata: { source: 'resident_submission', submission_id: sub.id, submitted_by: sub.submitted_by_name || null, curated_by: 'phoebe' },
      visibility: ['web', 'email', 'pdf'],
    };
    const { data: section, error: secErr } = await supabase.from('newsletter_sections').insert(row).select().single();
    if (secErr) throw secErr;

    await supabase.from('newsletter_submissions').update({ status: 'used', reviewed_by: (staff && staff.email) || null }).eq('id', sub.id);
    res.json({ ok: true, section });
  } catch (err) { console.error('[newsletters.add-to-issue]', err); res.status(500).json({ error: err.message }); }
});

// POST /events/scan — Phoebe reads the community's email, extracts community-WIDE
// events, and adds the new ones to the calendar as herself (so they flow into
// the newsletter's Looking Ahead). System runs it; staff supervise the result.
// (Ed 2026-09-07.) body: { community_id, dry_run? }
router.post('/events/scan', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const community_id = String((req.body || {}).community_id || '');
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const dryRun = !!(req.body || {}).dry_run;
    const result = await scanCommunityEvents({ supabase, communityId: community_id, dryRun });
    res.json({ ok: true, ...result });
  } catch (err) { console.error('[newsletters.events.scan]', err); res.status(500).json({ error: err.message }); }
});

// --- Community key-events ledger (migration 412) ---------------------------
// The per-community timeline of significant developments — feeds the newsletter's
// "This Month at <Community>" and the annual year-in-review. (Ed 2026-09-07.)

// GET /key-events?community_id=&from=&to=  (from/to are dates; omit for all)
router.get('/key-events', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const { community_id, from, to } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const events = await listKeyEvents(supabase, community_id, { from, to });
    res.json({ ok: true, events });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /key-events/scan { community_id } — Phoebe captures key events from email.
router.post('/key-events/scan', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const community_id = String((req.body || {}).community_id || '');
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const result = await captureKeyEvents({ supabase, communityId: community_id });
    res.json({ ok: true, ...result });
  } catch (err) { console.error('[newsletters.key-events.scan]', err); res.status(500).json({ error: err.message }); }
});

// POST /key-events { community_id, event_date, title, summary, category, impact } — manual add.
router.post('/key-events', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const b = req.body || {};
    if (!b.community_id || !b.title || !b.event_date) return res.status(400).json({ error: 'community_id, title, event_date required' });
    const category = KEY_EVENT_CATEGORIES.includes(b.category) ? b.category : 'update';
    const impact = ['minor', 'normal', 'major'].includes(b.impact) ? b.impact : 'normal';
    const { data, error } = await supabase.from('community_key_events').insert({
      community_id: b.community_id, event_date: b.event_date, title: String(b.title).slice(0, 200),
      summary: b.summary || null, category, impact, source: 'manual', created_by: (staff && staff.email) || null,
    }).select().single();
    if (error) throw error;
    res.json({ ok: true, event: data });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /annual-recap/generate { community_id, year } — build a Year-in-Review
// issue from the key-events ledger + the year's numbers + completed projects.
// For the annual meeting. Renders/prints like a newsletter. (Ed 2026-09-07.)
router.post('/annual-recap/generate', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id required' });
    const year = Number(b.year) || new Date().getFullYear();
    let communityName = 'Your Community';
    try { const { data } = await supabase.from('communities').select('name').eq('id', b.community_id).maybeSingle(); if (data) communityName = data.name; } catch (_) {}
    const { sections, notes } = await buildAnnualRecapSections({ supabase, communityId: b.community_id, year, communityName });
    const title = `${communityName} — ${year} Year in Review`;
    const { data: issue, error: ie } = await supabase.from('newsletter_issues').insert({
      community_id: b.community_id, title, slug: uniqueSlug(`${year}-year-in-review-${slugify(communityName)}`),
      issue_month: `${year}-12-01`, format_key: 'community_magazine', template_key: 'community-update',
      created_by: u.user.id, created_by_name: u.full_name || null,
    }).select().single();
    if (ie) return res.status(500).json({ error: ie.message });
    const rows = (sections || []).map((s, i) => ({
      newsletter_issue_id: issue.id,
      section_type: isValidSectionType(s.section_type) ? s.section_type : 'custom_article',
      title: s.title || null, subtitle: s.subtitle || null, body_json: s.body_json || {}, image_url: s.image_url || null,
      display_order: i, ai_generated: !!s.ai_generated, needs_review: !!s.needs_review, source_metadata: s.source_metadata || {},
    }));
    if (rows.length) { const { error: se } = await supabase.from('newsletter_sections').insert(rows); if (se) return res.status(500).json({ error: se.message }); }
    res.json({ ok: true, issue_id: issue.id, section_count: rows.length, notes });
  } catch (err) { console.error('[newsletters.annual-recap]', err); res.status(500).json({ error: err.message }); }
});

// POST /key-events/:id/hide — drop a captured miss from the timeline.
router.post('/key-events/:id/hide', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const { error } = await supabase.from('community_key_events').update({ status: 'hidden' }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ===========================================================================
// Project decisions from STAFF EMAIL (Ed 2026-09-08). trustEd reads the project/
// vendor decisions the team makes in email (already archived) and PROPOSES them
// for review; a human confirms before the newsletter's Project Watch reads them.
// Every proposal carries its source email. See lib/events/project_decisions.js.
// ===========================================================================

// POST /project-decisions/scan { community_id } — read staff email, extract
// project/vendor decisions, upsert them as PENDING proposals for review.
router.post('/project-decisions/scan', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const community_id = String((req.body || {}).community_id || '');
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data: comm } = await supabase.from('communities').select('name').eq('id', community_id).maybeSingle();
    if (!comm) return res.status(404).json({ error: 'community_not_found' });
    // Read-only archive scan (Ed 2026-12-01): every archive read is screened and audited
    // under the staff member who pressed Scan (lib/email/archive_reader.js).
    const scan = await scanProjectDecisions({ communityName: comm.name, supabase, actor: { userId: staff.user.id, name: staff.full_name || staff.email || null } });
    const persisted = await persistProposals(supabase, community_id, scan.decisions);
    res.json({ ok: true, scanned: scan.scanned, found: scan.decisions.length, screened_out: scan.screen.excluded, screened_out_by_category: scan.screen.by_category, source_errors: scan.errors.length ? scan.errors : undefined, ...persisted, note: persisted.error ? 'run migration 413 to store proposals' : undefined });
  } catch (err) { console.error('[newsletters.project-decisions.scan]', err); res.status(500).json({ error: err.message }); }
});

// GET /project-decisions?community_id=&review_status=pending
router.get('/project-decisions', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const { community_id, review_status } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    let q = supabase.from('project_email_decisions').select('*').eq('community_id', community_id)
      .order('decided_on', { ascending: false, nullsFirst: false }).limit(100);
    if (review_status) q = q.eq('review_status', String(review_status));
    const { data, error } = await q;
    if (error) return res.json({ ok: true, decisions: [], note: 'run migration 413' });
    res.json({ ok: true, decisions: data || [] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /project-decisions/:id/confirm — a human confirms this decision. Also logs
// it to the key-events ledger so the community record and the newsletter agree.
router.post('/project-decisions/:id/confirm', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const { data: row, error } = await supabase.from('project_email_decisions')
      .update({ review_status: 'confirmed', reviewed_by: (staff && staff.email) || 'staff', reviewed_at: new Date().toISOString() })
      .eq('id', req.params.id).select().single();
    if (error) throw error;
    // Mirror a resident-meaningful decision into the key-events ledger (best-effort).
    try {
      if (row && ['approved', 'completed'].includes(row.status)) {
        const verb = row.status === 'completed' ? 'completed' : 'approved';
        await supabase.from('community_key_events').insert({
          community_id: row.community_id, event_date: row.decided_on || new Date().toISOString().slice(0, 10),
          title: `${row.project} ${verb}`, summary: null /* the quote is archive-derived: internal only, never resident-facing */, category: 'project', impact: 'normal',
          source: 'email', created_by: (staff && staff.email) || null,
        });
      }
    } catch (_) { /* key-events mirror is best-effort */ }
    res.json({ ok: true, decision: row });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /project-decisions/:id/dismiss
router.post('/project-decisions/:id/dismiss', express.json(), async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  try {
    const { error } = await supabase.from('project_email_decisions')
      .update({ review_status: 'dismissed', reviewed_by: (staff && staff.email) || 'staff', reviewed_at: new Date().toISOString() })
      .eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;

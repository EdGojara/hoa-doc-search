// ============================================================================
// api/email_triage.js — Communications hub Phase 1 (read-only ingest + triage)
// ----------------------------------------------------------------------------
// Serves the triage board and the per-record communications feed. Nothing here
// sends email; a human confirms/redirects the AI's proposed linkage, and the
// confirmation writes back (adds the sender's address to the contact) so the
// next email from that address auto-links — the encode-Ed learning loop.
//
// Mounted at /api/email-triage:
//   GET  /            ?status &classification &community_id &q &limit &offset
//   GET  /stats       counts by triage_status + classification
//   GET  /:id
//   POST /:id/link    { contact_id?, property_id?, vendor_id?, community_id?, write_back_email? }
//   POST /:id/dismiss { as: 'dismissed' | 'spam' | 'handled' }
//   GET  /for-record  ?contact_id= | property_id= | vendor_id=   (record's comms feed)
// ============================================================================
const express = require('express');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const { draftReply } = require('../lib/email/draft_reply');
const { suggestReplyTo, replyAllCc, isValidEmail, normEmail } = require('../lib/email/reply_recipient');
// The message's real To / Cc / Reply-To from Graph (ingest keeps only part of it).
async function messageHeaders(m) {
  if (!m || !m.graph_id || !m.mailbox) return { to: [], cc: [], replyTo: [] };
  try { return await require('../lib/email/graph_attachments').fetchMessageRecipients(m.mailbox, m.graph_id); } catch (_) { return { to: [], cc: [], replyTo: [] }; }
}
// Addresses under an open vigilance case (an unexpected recipient): never copied on a reply.
async function quarantinedAddresses() {
  try {
    const { data } = await supabase.from('objectives').select('subject_refs').like('subject_key', 'vigilance:recipient_change:%').not('status', 'in', '(resolved,closed)').limit(200);
    return (data || []).map((o) => o.subject_refs && o.subject_refs.data && o.subject_refs.data.address).filter(Boolean);
  } catch (_) { return []; }
}
const graphSend = require('../lib/email/graph_send');
const ReplyGuard = require('../lib/email/reply_guard');
const graphIngest = require('../lib/email/graph_ingest');
const { requireAdmin, getAuthedUser, OWNER_EMAIL } = require('./_require_admin');

// Is the requester Ed (the owner)? Gates Tessa's PRIVATE mail off the shared
// board — she is only visible to Ed, never to staff.
async function isOwner(req) {
  const u = await getAuthedUser(req);
  return !!(u && u.role === 'admin' && String(u.email || '').toLowerCase() === OWNER_EMAIL);
}

// Which team member owns this email? Emma (AP) when it arrived at emma@, resolves
// to a vendor, or is a vendor/financial message; Claire (front office) otherwise.
// One brain, two faces — Emma grounds in the AP ledger, Claire in the 360.
function personaFor(m) {
  if (!m) return 'claire';
  // DRV: an inbound Claire routed to Miranda (open enforcement case) carries a
  // drv persona hint stamped at ingest — her approved reply sends from miranda@.
  if (m.extracted && m.extracted.drv && m.extracted.drv.persona === 'miranda') return 'miranda';
  const mailbox = String(m.mailbox || '').toLowerCase();
  // Board operations: mail to paige@ is Paige's (board packages, agendas, minutes).
  if (mailbox === String(graphSend.PAIGE_MAILBOX || '').toLowerCase()) return 'paige';
  // Resale / estoppels / closings: mail to reese@ is Reese's.
  if (mailbox === String(graphSend.REESE_MAILBOX || '').toLowerCase()) return 'reese';
  // Accounting Manager: mail to kat@ is Kat's (close/reconciliation/financials).
  if (mailbox === String(graphSend.KAT_MAILBOX || '').toLowerCase()) return 'kat';
  // Senior Community Manager (escalations): mail to amanda@ is Amanda's.
  if (mailbox === String(graphSend.AMANDA_MAILBOX || '').toLowerCase()) return 'amanda';
  if (mailbox === String(graphSend.EMMA_MAILBOX || '').toLowerCase()) return 'emma';
  // Language front office: mail to isabella@/mei@/priya@ is owned by that persona.
  // She is the same front-office brain as Claire, in her language; the send path
  // still drafts in English for review and translates at send.
  if (mailbox === String(graphSend.ISABELLA_MAILBOX || '').toLowerCase()) return 'isabella';
  if (mailbox === String(graphSend.MEI_MAILBOX || '').toLowerCase()) return 'mei';
  if (mailbox === String(graphSend.PRIYA_MAILBOX || '').toLowerCase()) return 'priya';
  if (m.resolved_vendor_id) return 'emma';
  if (['vendor_financial', 'vendor_general'].includes(m.classification)) return 'emma';
  return 'claire';
}

// Neighbor complaint grounding. When a homeowner reports an issue at ANOTHER
// property (a neighbor's trailer, fence, etc.), a good CM already knows whether
// we've got a case open on it and reassures with confidence. The drafter only
// grounds on the SENDER's account, so it was blind to the reported property.
// This resolves the reported address(es) — excluding the sender's own — to
// properties in the community and checks for an OPEN enforcement matter. Returns
// ONLY a boolean (no stage/fine/owner), so Claire can calibrate her reassurance
// without any way to leak the other owner's private details. (Ed 2026-07-25 —
// the Ronald Davis trailer report.)
function _normStreet(a) {
  if (!a) return '';
  return String(a).split(',')[0].trim().toLowerCase().replace(/\s+/g, ' ');
}
// Open/recent ACC applications on file for a property (or the person who wrote
// in), so Annie is grounded on what's already in her queue. Matches by
// normalized address OR submitter email. Best-effort; returns up to 5, newest
// first, or null. (Ed 2026-07-27.)
async function pendingAccForEmail({ community_id, address, senderEmail } = {}) {
  if (!community_id) return null;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const target = norm(address);
  const em = String(senderEmail || '').toLowerCase();
  if (!target && !em) return null;
  const { data, error } = await supabase.from('acc_decisions')
    .select('id, reference_number, status, decision_type, project_summary, homeowner_name, homeowner_address, submitter_email, created_at')
    .not('status', 'in', '("withdrawn","archived")')
    .eq('community_id', community_id)
    .order('created_at', { ascending: false }).limit(80);
  if (error || !data) return null;
  const mine = data.filter((d) => {
    const a = norm(d.homeowner_address);
    const byAddr = target && a && (a === target || a.includes(target) || target.includes(a));
    const byEmail = em && d.submitter_email && String(d.submitter_email).toLowerCase() === em;
    return byAddr || byEmail;
  });
  if (!mine.length) return null;
  // The decision in effect, and whether it is being reconsidered, so Annie never
  // tells someone to apply again for something already filed on their case.
  const top = await require('../lib/acc/effective').withEffective(supabase, mine.slice(0, 5));
  const rc = await supabase.from('acc_reconsiderations').select('acc_decision_id, status').in('acc_decision_id', top.map((d) => d.id)).in('status', ['open', 'ready', 'issuing']);
  if (rc.error && !/does not exist|schema cache|could not find/i.test(rc.error.message || '')) console.warn('[email_triage] reconsiderations not read:', rc.error.message);
  const active = new Set(((rc && rc.data) || []).map((r) => r.acc_decision_id));
  return top.map((d) => ({ ...d, reconsideration: active.has(d.id) }));
}

// Kat's grounding: the homeowner's live balance + collections/bankruptcy status
// for the property that wrote in, so the accounting expert answers with real
// numbers instead of "I'll look it up." Returns an array of lines or null.
// (Ed 2026-07-27.)
async function katFinancialContext({ propertyId } = {}) {
  if (!propertyId) return null;
  const lines = [];
  try {
    // The CURRENT owner's balance (one row per lot), never a former owner's.
    const bal = await require('../lib/ar/current_owner_ledger').currentOwnerBalance(supabase, propertyId);
    if (bal) {
      const c = Number(bal.balance_cents) || 0;
      const amt = '$' + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      lines.push(`Account balance: ${c > 0 ? amt + ' owed' : c < 0 ? amt + ' credit' : '$0.00 (current)'}${bal.most_recent_txn_date ? `, last activity ${String(bal.most_recent_txn_date).slice(0, 10)}` : ''}`);
    }
  } catch (e) { console.warn('[email_triage] Kat balance not read:', e.message); }
  try {
    const { data: col } = await supabase.from('ar_account_collections')
      .select('collection_status, bankruptcy_petition_date, bankruptcy_chapter').eq('property_id', propertyId).maybeSingle();
    if (col && col.collection_status) {
      let s = `Collections status: ${col.collection_status}`;
      if (col.bankruptcy_petition_date) s += ` — BANKRUPTCY (${col.bankruptcy_chapter || 'chapter n/a'}, filed ${String(col.bankruptcy_petition_date).slice(0, 10)}); do NOT attempt to collect, direct any account questions to the attorney handling it`;
      lines.push(s);
    }
  } catch (_) { /* collections table absent — skip */ }
  return lines.length ? lines : null;
}

// The email addresses ON FILE for the owner of a thread — the resolved contact,
// the property's current owners, and their contact_methods. Used at send time to
// verify we're replying to a known-good address (green ✓ on file / amber ⚠ stray).
async function ownerEmailsOnFile({ contactId, propertyId } = {}) {
  const set = new Set();
  const add = (e) => { const v = String(e || '').trim().toLowerCase(); if (v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) && !/@bedrocktx\.com$/i.test(v)) set.add(v); };
  const cids = new Set();
  if (contactId) cids.add(contactId);
  if (propertyId) {
    try {
      const { data } = await supabase.from('property_ownerships').select('contact_id').eq('property_id', propertyId).is('end_date', null).limit(10);
      for (const o of (data || [])) if (o.contact_id) cids.add(o.contact_id);
    } catch (_) { /* best-effort */ }
  }
  if (!cids.size) return [];
  const ids = [...cids];
  try {
    const { data } = await supabase.from('contacts').select('primary_email, secondary_email').in('id', ids);
    for (const c of (data || [])) { add(c.primary_email); add(c.secondary_email); }
  } catch (_) {}
  try {
    const { data } = await supabase.from('contact_methods').select('value').eq('method_type', 'email').in('contact_id', ids).limit(40);
    for (const m of (data || [])) add(m.value);
  } catch (_) {}
  return [...set];
}

async function resolveReportedIssue(m) {
  const addrs = (m && m.extracted && Array.isArray(m.extracted.addresses)) ? m.extracted.addresses : [];
  if (!addrs.length || !m.community_id) return null;
  let ownStreet = '';
  if (m.resolved_property_id) {
    const { data: op } = await supabase.from('properties').select('street_address').eq('id', m.resolved_property_id).maybeSingle();
    ownStreet = _normStreet(op && op.street_address);
  }
  const seen = new Set();
  const reportedPropIds = [];
  for (const a of addrs) {
    const s = _normStreet(a);
    if (!s || s === ownStreet || seen.has(s)) continue;
    seen.add(s);
    const { data: props } = await supabase.from('properties')
      .select('id, street_address').eq('community_id', m.community_id).ilike('street_address', s + '%').limit(3);
    for (const p of (props || [])) if (p.id !== m.resolved_property_id) reportedPropIds.push(p.id);
  }
  if (!reportedPropIds.length) return { resolved: false, has_active_matter: false };
  const { data: vios } = await supabase.from('violations')
    .select('current_stage, resolved_at').in('property_id', reportedPropIds).is('resolved_at', null);
  const open = (vios || []).filter((v) => !['cured', 'closed', 'voided'].includes(v.current_stage));
  return { resolved: true, has_active_matter: open.length > 0 };
}

// Claire's honest-AI signature — every AI-sent email identifies as AI and
// offers a human (same rule as the voice persona).
function claireSignature(communityName) {
  return `\n\n— Claire, AI assistant${communityName ? ` for ${communityName}` : ''} · Bedrock Association Management\nWant a person instead? Just reply and I'll pass you to the team.`;
}

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
// In-memory upload for drag-and-drop email attachments (staff attaches a file
// from their computer to a reply). 15 MB cap per file. (Ed 2026-08-01.)
const attachUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

// BETA GATE (Ed 2026-07-07): Communications is owner-only for now. Every
// endpoint on this router requires the admin (Ed) JWT — staff get 403, so the
// inbox data never loads for them even if they reach the page directly. The
// page itself shows a "coming soon" screen for non-admins. Ed forwards to a
// staffer via Claire when someone needs to get involved. Flip this to a role
// allowlist when Communications graduates from beta.
router.use(async (req, res, next) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return; // 403 already sent
  req.admin = admin;
  next();
});


// What can this email actually DO? Computed server-side from the SAME rules the
// endpoints enforce, and handed to the UI, so a button never appears on a row
// where pressing it can only 400.
//
// Ed pressed "Record to GL" on Claire's internal forward about a Canyon Gate
// payment and "nothing happened". The endpoint did its job — 400 ambiguous_amount,
// "Couldn't pin a single amount" — because the email is a note saying a bill was
// paid, with no dollar figure in it. But the button was on the row (gated only on
// persona==='emma'), and the error rendered into a div BELOW the expanded thread,
// far off screen. So the honest answer reached nobody.
//
// 28 of Emma's 54 emails could never Record to GL, and 25 have no community. More
// than half the buttons in that queue were dead on arrival. Same disease as the
// "Credit owed" button on 340 non-vendor rows: a control offered where it cannot
// work teaches the operator that the system is broken. (Ed 2026-07-15.)
function emailCapabilities(m) {
  const { singleAmountCents } = require('../lib/accounting/record_vendor_payment');
  const isEmma = String(m && m.persona) === 'emma';
  const cents = singleAmountCents((m && m.extracted && m.extracted.amounts) || []);
  const gl = [];
  if (!m || !m.community_id) gl.push("it isn't linked to a community yet");
  if (!cents) gl.push("there's no single dollar amount in it to post");
  const pay = [];
  if (!m || !m.has_attachments) pay.push('no bill is attached');
  return {
    can_record_gl: isEmma && gl.length === 0,
    // WHY not — so the UI can say it instead of leaving a dead button.
    record_gl_blocked: isEmma && gl.length ? gl.join(', and ') : null,
    can_file_payables: isEmma && pay.length === 0,
    file_payables_blocked: isEmma && pay.length ? pay.join(', and ') : null,
  };
}
// Compute per-row capabilities, and for Emma's vendor mail also the live
// "invoice standing" (is it in Payables, how overdue, escalate?) — computed
// fresh against current AP state so it's right on old emails too, not stamped
// once at ingest. Gated to Emma rows with a money/chase signal so it's a small
// number of indexed lookups (owner-only beta today; move to a batched/stamped
// path if the queue grows large).
async function withCapabilities(rows) {
  const { invoiceStanding } = require('../lib/ap/followup');
  // A reply waiting in the Draft Queue owns its inbound email: Communications shows it
  // with a link and does not offer a second reply. (Ed 2026-10-20, Hugh Durlam's email.)
  let pending = {}; let pendingFailed = false;
  try { pending = await ReplyGuard.activeDraftsFor(supabase, (rows || []).map((r) => r && r.id)); }
  catch (e) { pendingFailed = true; console.error('[email_triage] waiting Draft Queue replies lookup failed:', e.message); }
  return Promise.all((rows || []).map(async (m) => {
    const caps = emailCapabilities(m);
    let standing = null;
    if (String(m && m.persona) === 'emma') {
      try { standing = await invoiceStanding(supabase, m); } catch (_) { standing = null; }
    }
    const w = m && pending[m.id];
    const pendingReply = w ? { id: w.id, persona: w.persona, subject: w.subject, to_email: w.to_email, created_at: w.created_at, link: '/admin/draft-queue?id=' + w.id } : null;
    return Object.assign({}, m, caps, { standing, pending_draft_queue_reply: pendingReply }, pendingFailed ? { pending_reply_lookup_failed: true } : {});
  }));
}

const SELECT = 'id, mailbox, persona, direction, sender_email, sender_name, recipients, subject, body_preview, received_at, has_attachments, classification, classification_confidence, ai_summary, extracted, community_id, resolved_contact_id, resolved_property_id, resolved_vendor_id, resolution_confidence, resolution_candidates, triage_status, priority, reviewed_by, reviewed_at, created_at, resolved_contact:resolved_contact_id(full_name), resolved_property:resolved_property_id(street_address), resolved_vendor:resolved_vendor_id(name), community:community_id(name)';

// The GL expense account a utility bill should code to, from the community-alias
// registry — resolved by the community_hint OR the DISTRICT named in the body
// ("BARKER CYPRESS M.U.D." -> Lakes of Pine Forest 5120 Water). ONE resolver so
// the single "Record to GL" button and the bulk auto-sort code identically.
// Returns an account id or null (fall back to the classifier). m needs subject,
// ai_summary, body_full/body_preview, community_id, extracted.
async function aliasGlAccount(m) {
  try {
    const { resolveCommunityByAlias, detectUtilityDistrict } = require('../lib/email/community_alias');
    const district = detectUtilityDistrict(`${m.subject || ''}\n${m.ai_summary || ''}\n${m.body_full || m.body_preview || ''}`);
    for (const hint of [m.extracted && m.extracted.community_hint, district].filter(Boolean)) {
      const a = await resolveCommunityByAlias(hint);
      if (a && a.gl_account_id && a.community_id === m.community_id) return a.gl_account_id;
    }
  } catch (_) { /* alias table may not be applied yet */ }
  return null;
}

// GET / — triage list
router.get('/', async (req, res) => {
  try {
    const { status, classification, community_id, persona, q, direction } = req.query;
    const limit = Math.min(200, parseInt(req.query.limit, 10) || 100);
    const offset = parseInt(req.query.offset, 10) || 0;
    const owner = await isOwner(req);
    // Tessa's mail is Ed's private EA workspace — non-owners can never request
    // it, and it's excluded from every non-owner query regardless of filter.
    if (persona && String(persona).split(',').includes('tessa') && !owner) {
      return res.status(403).json({ error: 'owner_only' });
    }
    // Sent view (direction=outbound) orders by created_at — a sent email has no
    // received_at (that's an inbound field), so ordering those by received_at
    // left today's sends unsorted and off the top. (Ed 2026-07-25.)
    let query = supabase.from('email_messages').select(SELECT)
      .order(direction === 'outbound' ? 'created_at' : 'received_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (status) query = query.in('triage_status', String(status).split(','));
    if (classification) query = query.in('classification', String(classification).split(','));
    if (persona) query = query.in('persona', String(persona).split(','));
    // Sent view: browse Claire's (and the team's) outbound replies. (Ed 2026-07-25.)
    if (direction) query = query.eq('direction', String(direction));
    if (!owner) query = query.neq('persona', 'tessa');
    if (community_id) query = query.eq('community_id', community_id);
    if (q) query = query.or(`subject.ilike.%${q}%,sender_email.ilike.%${q}%,ai_summary.ilike.%${q}%`);
    const { data, error } = await query;
    if (error) throw error;
    res.json({ messages: await withCapabilities(data) });
  } catch (err) {
    console.error('[email_triage] list failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /acc-leaks — the standing "ACC inbox leak" check (Ed 2026-07-27: "we can't
// have leaks"). Scans inbound ACC-looking mail in Claire's/Annie's lanes,
// strips the known noise (our own no-reply receipts, bounces, DRV reports,
// builder submissions), and returns the ones with NO linked acc_decisions row —
// applications/requests that were never captured as pending or approved. Read-
// only; owner-gated (it reads across communities). Each row carries the email id
// so the UI can file it with the same one-click /:id/to-acc.
router.get('/acc-leaks', async (req, res) => {
  try {
    if (!(await isOwner(req))) return res.status(403).json({ error: 'forbidden' });
    const ACC_RX = /\b(acc|arc)\b|architectural|acc form|arc form|exterior (modification|change)|fence|shed|patio|paint|pergola|roof|driveway|concrete|walkway/i;
    const NOISE_FROM = /no-?reply@|mailer-daemon|postmaster|donotreply/i;
    const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    const { data: em, error } = await supabase.from('email_messages')
      .select('id, subject, sender_email, sender_name, persona, classification, graph_id, has_attachments, community_id, resolved_property_id, received_at, triage_status')
      .eq('direction', 'inbound').in('persona', ['claire', 'annie'])
      .order('received_at', { ascending: false }).limit(1000);
    if (error) throw error;
    const { fetchAllQuery } = require('../lib/db/fetch_all');
    const dec = await fetchAllQuery(() => supabase.from('acc_decisions').select('id, intake_source_ref, source_email_refs, homeowner_address, status'));
    const linkKeys = new Set(); const decByProp = {};
    for (const d of (dec || [])) {
      if (d.intake_source_ref) linkKeys.add(d.intake_source_ref);
      for (const r of (d.source_email_refs || [])) linkKeys.add(r);
      const k = norm(d.homeowner_address); if (k) (decByProp[k] = decByProp[k] || []).push(d.status);
    }
    const cand = (em || []).filter((m) =>
      (m.classification === 'acc_request' || ACC_RX.test(m.subject || '')) &&
      m.classification !== 'violation_report' &&
      !NOISE_FROM.test(m.sender_email || '') &&
      !/undeliverable|new construction submission received/i.test(m.subject || ''));
    const leaks = cand.filter((m) =>
      m.triage_status !== 'handled' &&
      !(linkKeys.has('email:' + m.graph_id) || linkKeys.has('msg:' + m.id) || linkKeys.has('email:' + m.id)));
    // Resolve addresses (paginated — the properties table is > the 1000-row cap).
    const propIds = [...new Set(leaks.map((m) => m.resolved_property_id).filter(Boolean))];
    const propAddr = {};
    if (propIds.length) {
      try {
        const props = await fetchAllQuery(() => supabase.from('properties').select('id, street_address').in('id', propIds));
        for (const p of (props || [])) propAddr[p.id] = p.street_address;
      } catch (_) { /* address is best-effort — subject usually carries it */ }
    }
    const isBuilder = (e) => /lennar|builder|\bhomes\b|construction/i.test(e || '');
    const out = leaks.map((m) => {
      const addr = propAddr[m.resolved_property_id] || null;
      const propDec = addr ? (decByProp[norm(addr)] || []).join('/') : '';
      return {
        id: m.id, subject: m.subject, from: m.sender_email, persona: m.persona,
        classification: m.classification, has_attachment: !!m.has_attachments,
        received_at: m.received_at, property_address: addr, community_id: m.community_id,
        property_has_decision: propDec || null, builder: isBuilder(m.sender_email),
      };
    });
    res.json({ leaks: out, scanned: (em || []).length, candidates: cand.length });
  } catch (err) { console.error('[email_triage] acc-leaks failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// GET /team — the AI team roster: one row per teammate with their mail counts,
// so the board shows names you can click to expand all of their emails.
router.get('/team', async (req, res) => {
  try {
    const { TEAM, TESSA_CARD } = require('../lib/email/persona');
    const owner = await isOwner(req);
    // Internal-ops agents (HR/Growth) are OWNER-ONLY, like Tessa: their inboxes
    // (jobs@ applications, growth mail) must be actionable by Ed but NEVER shown on
    // a community-facing surface — so they're appended here for the owner, not put
    // on the roster that feeds the prospect team screen. (Ed 2026-09-07.)
    let opsCards = [];
    if (owner) {
      try {
        opsCards = require('../lib/team/bedrock_ops').people().map((m) => ({
          persona: m.persona, name: m.name, title: m.title,
          mailbox: (m.self_mailbox || m.mailbox), emoji: m.emoji, internal: true,
        }));
      } catch (_) {}
    }
    // Dedupe by persona: Maggie is on BOTH the community roster (TEAM) and the
    // internal-ops roster (opsCards), so the raw concat showed her twice. First
    // occurrence wins — the community card. (Ed 2026-09-10.)
    const _combined = owner ? [...TEAM, ...opsCards, TESSA_CARD] : [...TEAM];
    const _seenP = new Set();
    const list = _combined.filter((t) => { const k = t && t.persona; if (!k || _seenP.has(k)) return false; _seenP.add(k); return true; });
    // Each teammate's OWN address — used to split "addressed directly to them"
    // vs "came to info@ and was routed to them."
    const SELF = { claire: 'claire@', emma: 'emma@', annie: 'annie@', miranda: 'miranda@' };
    // Training readiness (owner-only, single-teacher) — the edit-rate signal that
    // tells Ed which teammate is clean enough to consider auto-send.
    let readiness = {};
    if (owner) { try { const { personaReadiness } = require('../lib/email/reply_learning'); readiness = await personaReadiness(supabase, { ownerEmail: OWNER_EMAIL }); } catch (_) {} }
    const roster = [];
    for (const t of list) {
      const total = await supabase.from('email_messages').select('id', { count: 'exact', head: true }).eq('persona', t.persona);
      const unrev = await supabase.from('email_messages').select('id', { count: 'exact', head: true }).eq('persona', t.persona).in('triage_status', ['needs_review', 'new']);
      const latest = await supabase.from('email_messages').select('received_at').eq('persona', t.persona).order('received_at', { ascending: false }).limit(1).maybeSingle();
      const entry = { ...t, total: total.count || 0, unreviewed: unrev.count || 0, latest_at: latest.data ? latest.data.received_at : null };
      if (owner && readiness[t.persona]) entry.training = readiness[t.persona];
      if (SELF[t.persona]) {
        const d = await supabase.from('email_messages').select('id', { count: 'exact', head: true }).eq('persona', t.persona).ilike('mailbox', `%${SELF[t.persona]}%`);
        const direct = d.count || 0;
        entry.routing = { direct, via_info: Math.max(0, entry.total - direct) };
      }
      roster.push(entry);
    }
    res.json({ team: roster });
  } catch (err) {
    console.error('[email_triage] team failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /scorecard — the AI-team scorecard. Per teammate: throughput (handled in
// the window), current backlog, autonomy (how often Ed sends the draft with only
// a trivial edit), average handle time, and readiness. Owner-only. This is the
// "what is the AI team getting done, and how much of it without me" view.
// (Ed 2026-09-10.)
router.get('/scorecard', async (req, res) => {
  try {
    const owner = await isOwner(req);
    if (!owner) return res.status(403).json({ error: 'owner_only' });
    const { TEAM } = require('../lib/email/persona');
    const days = Math.min(120, Math.max(7, parseInt(req.query.days, 10) || 30));
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();

    let readiness = {};
    try { const { personaReadiness } = require('../lib/email/reply_learning'); readiness = await personaReadiness(supabase, { ownerEmail: OWNER_EMAIL }); } catch (_) {}

    const cnt = async (build) => {
      const { count, error } = await build(supabase.from('email_messages').select('id', { count: 'exact', head: true }));
      if (error) { console.warn('[scorecard] count failed:', error.message); return 0; }
      return count || 0;
    };

    // Work PRODUCED per teammate — the non-email output, drawn from each
    // function's own tables (assigned by how the team is built: Ed 2026-09-10).
    // These are the board reports, financials, decisions and letters that never
    // touch the inbox. Each entry: { table, date column, optional eq filter }.
    const PRODUCE = {
      annie:   [{ table: 'acc_decisions', date: 'decided_at', eq: { status: 'decided' }, label: 'ACC decisions' }],
      kat:     [{ table: 'financial_statements', date: 'created_at', label: 'Financial statements' },
                { table: 'bank_reconciliations', date: 'prepared_at', label: 'Reconciliations' }],
      paige:   [{ table: 'board_packets', date: 'finalized_at', label: 'Board packets' },
                { table: 'meeting_minutes', date: 'updated_at', eq: { status: 'final' }, label: 'Minutes' }],
      miranda: [{ table: 'sent_letter_archive', date: 'sent_at', label: 'Letters mailed' }],
      phoebe:  [{ table: 'newsletter_issues', date: 'published_at', label: 'Newsletters' }],
    };
    const producedFor = async (persona) => {
      const specs = PRODUCE[persona]; if (!specs) return { total: 0, items: [] };
      const items = [];
      for (const s of specs) {
        try {
          let q = supabase.from(s.table).select('id', { count: 'exact', head: true }).gte(s.date, cutoff);
          if (s.eq) for (const [k, v] of Object.entries(s.eq)) q = q.eq(k, v);
          const { count, error } = await q;
          if (error) { console.warn(`[scorecard] produce ${s.table} failed:`, error.message); continue; }
          if (count) items.push({ label: s.label, count });
        } catch (e) { console.warn(`[scorecard] produce ${s.table} skipped:`, e.message); }
      }
      return { total: items.reduce((a, b) => a + b.count, 0), items };
    };

    const cards = [];
    let tHandled = 0, tQueue = 0, tProduced = 0;
    for (const t of TEAM) {
      const p = t.persona;
      const handled = await cnt((q) => q.eq('persona', p).eq('triage_status', 'handled').gte('reviewed_at', cutoff));
      const inQueue = await cnt((q) => q.eq('persona', p).in('triage_status', ['needs_review', 'new', 'linked']));
      // Handle time + last active over the recent handled sample (bounded).
      let avgH = null, lastAt = null;
      const { data: rows } = await supabase.from('email_messages')
        .select('received_at, reviewed_at').eq('persona', p).eq('triage_status', 'handled')
        .not('reviewed_at', 'is', null).order('reviewed_at', { ascending: false }).limit(150);
      if (rows && rows.length) {
        lastAt = rows[0].reviewed_at;
        const diffs = rows.map((r) => (new Date(r.reviewed_at) - new Date(r.received_at)))
          .filter((d) => d > 0 && d < 30 * 86400000);
        if (diffs.length) avgH = Math.round((diffs.reduce((a, b) => a + b, 0) / diffs.length) / 3600000 * 10) / 10;
      }
      const rd = readiness[p] || null;
      const prod = await producedFor(p);
      tHandled += handled; tQueue += inQueue; tProduced += prod.total;
      cards.push({
        persona: p, name: t.name, title: t.title, emoji: t.emoji || null,
        handled, in_queue: inQueue, avg_handle_hours: avgH, last_active: lastAt,
        produced: prod.total, produced_items: prod.items,
        clean_rate: rd ? rd.clean_rate : null, ready: rd ? !!rd.ready : null,
        n: rd ? rd.n : 0, trend: rd ? rd.trend : null,
      });
    }
    // Sort by total contribution (email handled + work produced), not email alone.
    cards.sort((a, b) => (b.handled + b.produced) - (a.handled + a.produced));
    // Portfolio autonomy = volume-weighted clean rate across teammates with a signal.
    let wSum = 0, wN = 0;
    for (const c of cards) { if (c.clean_rate != null && c.n) { wSum += c.clean_rate * c.n; wN += c.n; } }
    res.json({
      ok: true, window_days: days, cards,
      totals: { handled: tHandled, produced: tProduced, in_queue: tQueue, autonomy: wN ? Number((wSum / wN).toFixed(3)) : null },
    });
  } catch (err) {
    console.error('[email_triage] scorecard failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /stats — board header counts
router.get('/stats', async (req, res) => {
  try {
    const owner = await isOwner(req);
    let sq = supabase.from('email_messages').select('triage_status, classification').limit(5000);
    if (!owner) sq = sq.neq('persona', 'tessa'); // keep Tessa's private mail out of staff counts
    const { data, error } = await sq;
    if (error) throw error;
    const byStatus = {}, byClass = {};
    (data || []).forEach((r) => { byStatus[r.triage_status] = (byStatus[r.triage_status] || 0) + 1; byClass[r.classification] = (byClass[r.classification] || 0) + 1; });
    res.json({ total: (data || []).length, by_status: byStatus, by_classification: byClass });
  } catch (err) {
    console.error('[email_triage] stats failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /for-record — every message linked to a homeowner/vendor record
router.get('/for-record', async (req, res) => {
  try {
    const { contact_id, property_id, vendor_id } = req.query;
    if (!contact_id && !property_id && !vendor_id) return res.status(400).json({ error: 'a record id is required' });
    let query = supabase.from('email_messages').select(SELECT).order('received_at', { ascending: false }).limit(200);
    if (contact_id) query = query.eq('resolved_contact_id', contact_id);
    else if (property_id) query = query.eq('resolved_property_id', property_id);
    else if (vendor_id) query = query.eq('resolved_vendor_id', vendor_id);
    const { data, error } = await query;
    if (error) throw error;
    res.json({ messages: await withCapabilities(data) });
  } catch (err) {
    console.error('[email_triage] for-record failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /docs?community_id=&q= — search filed documents to attach to a reply/compose.
// Registered BEFORE /:id so "docs" isn't captured as an email id.
router.get('/docs', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const communityId = req.query.community_id || null;
    let query = supabase.from('library_documents')
      .select('id, title, category, file_name_original, community_id')
      .not('file_path', 'is', null).order('uploaded_at', { ascending: false }).limit(20);
    if (communityId) query = query.or(`community_id.eq.${communityId},community_id.is.null`);
    if (q) query = query.or(`title.ilike.%${q}%,file_name_original.ilike.%${q}%,category.ilike.%${q}%`);
    const { data, error } = await query;
    if (error) throw error;
    // Restricted association records (signed tax returns) are never offered as attachments.
    const { isRestricted } = require('../lib/documents/restricted');
    res.json({ docs: (data || []).filter((d) => !isRestricted(d)).map((d) => ({ id: d.id, title: d.title || d.file_name_original || '(untitled)', category: d.category })) });
  } catch (err) { console.error('[email_triage] docs failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// GET /doc/:id/url — a short-lived signed URL to VIEW a filed document (so staff
// can see the attachment before sending). Registered before /:id.
router.get('/doc/:id/url', async (req, res) => {
  try {
    const { data: doc, error: dErr } = await supabase.from('library_documents').select('title, file_path, category').eq('id', req.params.id).maybeSingle();
    if (dErr) throw dErr;
    if (!doc || !doc.file_path || !(await require('../lib/documents/restricted').mayOpen(req, doc))) return res.status(404).json({ error: 'not_found' });
    const { data: signed, error } = await supabase.storage.from('documents').createSignedUrl(doc.file_path, 600);
    if (error || !signed) return res.status(500).json({ error: 'sign_failed' });
    res.json({ url: signed.signedUrl, title: doc.title });
  } catch (err) { console.error('[email_triage] doc url failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// GET /draft-attachment/url?path=... — a signed URL to OPEN a file stashed on a
// draft (extracted.draft.attachments[].storage_path), so the reviewer can view
// exactly what will be sent BEFORE sending. This is the fix for the 2026-09-08
// incident: a form was attached that nobody could open to check, and it turned
// out to be another owner's completed application. Restricted to the outbound-
// attachment prefix so it can't sign arbitrary storage paths.
router.get('/draft-attachment/url', async (req, res) => {
  try {
    const path = String((req.query || {}).path || '');
    if (!path || !/^email_outbound_attachments\//.test(path) || path.includes('..')) {
      return res.status(400).json({ error: 'bad_path' });
    }
    const { data: signed, error } = await supabase.storage.from('documents').createSignedUrl(path, 600);
    if (error || !signed) return res.status(404).json({ error: 'not_found' });
    res.json({ url: signed.signedUrl });
  } catch (err) { console.error('[email_triage] draft-attachment url failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// GET /:id
router.get('/:id', async (req, res, next) => {
  try {
    // This param route is registered before the literal GET routes further down
    // (/unattributed, /contact-search). Express matches in order, so without this
    // guard GET /unattributed lands here as id="unattributed" and blows up casting
    // it to a uuid ("invalid input syntax for type uuid"). Fall through to the
    // literal route when the id isn't a uuid. (Ed 2026-09-10.)
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) return next();
    const { data, error } = await supabase.from('email_messages').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'not_found' });
    res.json({ message: data });
  } catch (err) {
    console.error('[email_triage] get failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /:id/thread — the full body of this message + the rest of its email
// chain (same Graph conversation), oldest first, so staff can read the
// back-and-forth for reference.
router.get('/:id/thread', async (req, res) => {
  try {
    const { data: m, error } = await supabase.from('email_messages')
      .select('conversation_id, body_full, body_preview, subject, graph_id, mailbox, has_attachments, sender_email, community_id, resolved_property_id, resolved_contact_id').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!m) return res.status(404).json({ error: 'not_found' });
    let thread = [];
    if (m.conversation_id) {
      const { data } = await supabase.from('email_messages')
        .select('id, direction, sender_name, sender_email, subject, body_full, body_preview, received_at')
        // Exclude the message being viewed — it's shown as "THIS MESSAGE" above the
        // chain, so including it here rendered the same email twice. (Ed 2026-08-01.)
        .eq('conversation_id', m.conversation_id).neq('id', req.params.id).order('received_at', { ascending: true }).limit(30);
      thread = data || [];
    }
    // Image/PDF attachments — homeowners photograph violations, and iPhone photos
    // arrive INLINE (Outlook reports hasAttachments=false), so fetch straight from
    // Graph by id. Staff need to SEE the evidence Claire read, not just her word
    // for it. (Ed 2026-07-14 — a violation report's photo wasn't visible.)
    let attachments = [];
    // Prefer the DURABLE archive (migration 328) — it survives the message being
    // filed, which rotates the Graph id and makes a live fetch come back empty.
    try {
      const { data: arch, error: aErr } = await supabase.from('email_attachments')
        .select('filename, mime, is_image, storage_path').eq('email_message_id', req.params.id).limit(12);
      if (!aErr && arch && arch.length) {
        for (const a of arch) {
          let url = null;
          try { const { data: su } = await supabase.storage.from('documents').createSignedUrl(a.storage_path, 3600); url = su ? su.signedUrl : null; } catch (_) {}
          if (url) attachments.push({ name: a.filename, is_pdf: !a.is_image && /pdf/i.test(a.mime || ''), data_uri: url });
        }
      }
    } catch (_) { /* table may not exist yet — fall through to live fetch */ }
    // Fallback: not archived yet -> live Graph fetch, then archive it so next
    // time it's durable (and viewable after the message is filed).
    if (!attachments.length && m.has_attachments && m.graph_id) {
      try {
        const { fetchAllAttachmentBuffers } = require('../lib/email/graph_attachments');
        const files = await fetchAllAttachmentBuffers(m.mailbox, m.graph_id);
        attachments = files.filter((f) => f.buffer && f.buffer.length <= 8 * 1024 * 1024).slice(0, 8)
          .map((f) => ({ name: f.filename, is_pdf: !!f.isPdf, data_uri: `data:${f.contentType};base64,${f.buffer.toString('base64')}` }));
        if (files && files.length) {
          try { const { archiveInboundAttachments } = require('../lib/email/archive_attachments'); await archiveInboundAttachments({ id: req.params.id, mailbox: m.mailbox, graph_id: m.graph_id, has_attachments: true, community_id: m.community_id, resolved_property_id: m.resolved_property_id, resolved_contact_id: m.resolved_contact_id, sender_email: m.sender_email }); } catch (_) {}
        }
      } catch (_) { /* best-effort — thread still renders without them */ }
    }
    // Full body: body_preview is Microsoft's ~255-char teaser, and body_full is
    // often empty (not captured at ingest), so "see the original" gets cut off.
    // Pull the real body from Graph when what we have looks like a preview, and
    // backfill body_full so it's not lost next time. (Ed 2026-07-14.)
    let fullBody = m.body_full || '';
    if (m.graph_id && m.mailbox && fullBody.length < 4000) {
      try {
        const { fetchMessageText } = require('../lib/email/graph_attachments');
        const t = await fetchMessageText(m.mailbox, m.graph_id);
        if (t && t.length > fullBody.length) {
          fullBody = t;
          try { await supabase.from('email_messages').update({ body_full: t }).eq('id', req.params.id); } catch (_) {}
        }
      } catch (_) { /* fall back to what we have */ }
    }
    if (!fullBody) fullBody = m.body_preview || '';
    res.json({ ok: true, full_body: fullBody, thread, attachments });
  } catch (err) {
    console.error('[email_triage] thread failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /:id/participants — who Reply / Reply All should go to. The sender is the
// reply-to; Reply All adds everyone else on the thread. Ingest only stored the
// mailbox the message landed in, so the real To+Cc come from Graph; we also fold
// in everyone who's been on the conversation. Our own bot/system inboxes are
// stripped, but real staff (e.g. the community manager) are kept. (Ed 2026-07-26.)
const SYSTEM_MAILBOXES = new Set([
  ...graphSend.TEAM_INGEST_MAILBOXES,   // every shared / AI inbox we ingest (info@, welcome@, functional boxes, teammates)
  graphSend.CLAIRE_MAILBOX, graphSend.EMMA_MAILBOX, graphSend.ANNIE_MAILBOX, graphSend.MIRANDA_MAILBOX,
  graphSend.PAIGE_MAILBOX, graphSend.REESE_MAILBOX, graphSend.KAT_MAILBOX, graphSend.AMANDA_MAILBOX,
  graphSend.ISABELLA_MAILBOX, graphSend.MEI_MAILBOX, graphSend.PRIYA_MAILBOX,
  'info@bedrocktx.com', 'archive1emails@bedrocktx.com', 'archive2@bedrocktx.com', 'scans@bedrocktx.com',
].filter(Boolean).map((s) => String(s).toLowerCase()));

router.get('/:id/participants', async (req, res) => {
  try {
    const { data: m, error } = await supabase.from('email_messages')
      .select('sender_email, recipients, graph_id, mailbox, conversation_id')
      .eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!m) return res.status(404).json({ error: 'not_found' });

    const norm = (e) => String(e || '').trim().toLowerCase();
    const sender = m.sender_email || null;

    // Real To+Cc from Graph (ingest kept only the mailbox).
    const hdr = await messageHeaders(m);
    let to = hdr.to || [], cc = hdr.cc || [];
    // Plus everyone who's been on the conversation (supplement / fallback).
    const pool = [...to, ...cc, ...(Array.isArray(m.recipients) ? m.recipients : [])];
    if (m.conversation_id) {
      try {
        const { data: td } = await supabase.from('email_messages').select('sender_email, recipients').eq('conversation_id', m.conversation_id).limit(50);
        for (const t of (td || [])) { if (t.sender_email) pool.push(t.sender_email); (Array.isArray(t.recipients) ? t.recipients : []).forEach((r) => pool.push(r)); }
      } catch (_) {}
    }

    // Reply goes where the shared resolver says (Reply-To / sender / real form submitter); Reply All
    // copies everyone else on the message, never ourselves, our AI mailboxes, or an address under
    // an open vigilance case. (Ed 2026-10-14.)
    const primary = suggestReplyTo({ senderEmail: sender, bodyText: m.body_full || m.body_preview, replyTo: hdr.replyTo, mailbox: m.mailbox });
    const blocked = await quarantinedAddresses();
    const others = replyAllCc({ primary: primary.email, senderEmail: primary.email === norm(sender) ? null : sender, to, cc: pool.slice(to.length), mailbox: m.mailbox, exclude: [...SYSTEM_MAILBOXES, ...blocked] });
    res.json({ reply_to: primary.email, reply_to_source: primary.source, warnings: primary.warnings, reply_all_cc: others, excluded_unexpected: blocked.filter((b) => pool.map(norm).includes(norm(b))) });
  } catch (err) {
    console.error('[email_triage] participants failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:id/link — human confirms (or redirects) the linkage.
router.post('/:id/link', express.json(), async (req, res) => {
  try {
    const { contact_id, property_id, vendor_id, community_id, write_back_email, reviewed_by } = req.body || {};
    const patch = { triage_status: 'linked', reviewed_by: reviewed_by || 'staff', reviewed_at: new Date().toISOString(), resolution_confidence: 'high' };
    if (contact_id !== undefined) patch.resolved_contact_id = contact_id;
    if (property_id !== undefined) patch.resolved_property_id = property_id;
    if (vendor_id !== undefined) patch.resolved_vendor_id = vendor_id;
    if (community_id !== undefined) patch.community_id = community_id;

    const { data: msg } = await supabase.from('email_messages').select('sender_email, sender_name, subject, ai_summary, body_full, body_preview, extracted').eq('id', req.params.id).maybeSingle();
    const { data, error } = await supabase.from('email_messages').update(patch).eq('id', req.params.id).select(SELECT).single();
    if (error) throw error;

    // Learn the community alias: if a human just linked a community and the email
    // carried a hint that DIDN'T match the community's own name (e.g. "North
    // Mission Glen MUD" -> Eaglewood), remember it so the next identical bill
    // routes itself. (Ed 2026-07-16.)
    if (community_id) {
      const hint = msg && msg.extracted && msg.extracted.community_hint;
      if (hint) {
        try {
          const { learnCommunityAlias } = require('../lib/email/community_alias');
          await learnCommunityAlias({ hint, communityId: community_id, createdBy: reviewed_by || 'staff' });
        } catch (_) { /* alias table may not be applied yet */ }
      }
    }

    // Learn the ACCOUNT-NUMBER -> community map + CASCADE to sibling emails from
    // the same account, so linking ONE Inframark/Starnik water-district
    // confirmation links all of them, and every future one auto-links on ingest
    // via resolveMapping. Precise (exact account #), never a broad sender sweep.
    // (Ed 2026-07-20.)
    let cascaded = 0;
    const acct = msg && msg.extracted && msg.extracted.account_number;
    if (community_id && acct) {
      try {
        const { learnMapping } = require('../lib/ap/vendor_community');
        await learnMapping({
          accountNumber: acct, vendorId: vendor_id || (data && data.resolved_vendor_id) || null,
          vendorName: (msg && msg.sender_name) || null, communityId: community_id, glAccountId: null,
          taughtByUserId: req.admin && req.admin.user ? req.admin.user.id : null,
          taughtByName: req.admin ? req.admin.full_name : null,
        });
      } catch (e) { console.warn('[email_triage] learn account map skipped:', e.message); }
      try {
        const { data: sibs } = await supabase.from('email_messages')
          .update({ community_id, resolution_confidence: 'high' })
          .eq('extracted->>account_number', String(acct)).is('community_id', null).neq('id', req.params.id)
          .select('id');
        cascaded = (sibs || []).length;
      } catch (e) { console.warn('[email_triage] cascade link skipped:', e.message); }
    }

    // Utility-DISTRICT learning: a water/MUD bill names its district in the body
    // ("BARKER CYPRESS M.U.D."), and that district maps to ONE community even
    // though each meter has its own account number. Learn the district->community
    // alias, and cascade to unlinked siblings that either name the same district
    // OR share a service (meter) address — so linking one Barker Cypress bill
    // links them all and routes every future one. (Ed 2026-07-20: "Barker Cypress
    // MUD is Lakes of Pine Forest ... have emma learn from this.")
    if (community_id) {
      try {
        const { detectUtilityDistrict, learnCommunityAlias: learnAlias, normalizeServiceStreet } = require('../lib/email/community_alias');
        const selfText = `${(msg && msg.subject) || ''}\n${(msg && msg.ai_summary) || ''}\n${(msg && msg.body_full) || (msg && msg.body_preview) || ''}\n${(msg && msg.extracted && msg.extracted.community_hint) || ''}`;
        const district = detectUtilityDistrict(selfText);
        const selfStreets = new Set(((msg && msg.extracted && msg.extracted.addresses) || []).map(normalizeServiceStreet).filter(Boolean));
        if (district) { try { await learnAlias({ hint: district, communityId: community_id, aliasType: 'billing_entity', createdBy: reviewed_by || 'staff' }); } catch (_) {} }
        // Cascade ONLY for utility/MUD bills (a district was detected). The
        // shared-address match is meant for water METERS whose service address
        // is inside the community — NOT for a general vendor invoice, where the
        // only address is the bill-to (Bedrock's remit address "12808 W Airport
        // Blvd" appears on every Superior LawnCare invoice, Waterview AND Quail
        // Ridge). Cascading on that would sweep one community's bills onto
        // another. A multi-community vendor's invoices resolve per-invoice from
        // the PDF, never by a shared remit address. (Ed 2026-07-20.)
        if (district) {
          const key = district.toLowerCase().replace(/\s*mud$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
          const { data: pool } = await supabase.from('email_messages')
            .select('id, subject, ai_summary, body_full, body_preview, extracted')
            .is('community_id', null).neq('id', req.params.id).limit(300);
          const toLink = (pool || []).filter((s) => {
            const txt = `${s.subject || ''} ${s.ai_summary || ''} ${s.body_full || s.body_preview || ''} ${(s.extracted && s.extracted.community_hint) || ''}`.toLowerCase();
            if (key && txt.includes(key)) return true;
            const streets = ((s.extracted && s.extracted.addresses) || []).map(normalizeServiceStreet);
            return streets.some((st) => st && selfStreets.has(st));
          }).map((s) => s.id);
          if (toLink.length) {
            await supabase.from('email_messages').update({ community_id, resolution_confidence: 'high' }).in('id', toLink);
            cascaded += toLink.length;
          }
        }
      } catch (e) { console.warn('[email_triage] district cascade skipped:', e.message); }
    }

    // Learning loop: capture the sender's email + the phone in their signature
    // onto the confirmed contact (contact_methods — the canonical store the
    // resolver reads, so the NEXT email auto-links, and we keep their number).
    // Issue #15 identity safety: linking a message no longer writes the sender's email /
    // phone onto the contact (the sender may be a tenant, spouse, realtor or attorney).
    // The details are returned as suggestions for staff to add on the contact by hand.
    const learned = false;
    const suggested_contact_methods = (write_back_email && contact_id && msg && msg.sender_email)
      ? [{ type: 'email', value: msg.sender_email }, ...(msg.extracted && msg.extracted.sender_phone ? [{ type: 'phone', value: msg.extracted.sender_phone }] : [])] : [];
    res.json({ message: data, learned, cascaded, suggested_contact_methods });
  } catch (err) {
    console.error('[email_triage] link failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /ingest — pull Outlook mail into the 360 from a mailbox (default the
// archive journal). Backfill: since_days=365, light=true, only_linked=true so
// only homeowner-linked mail is kept out of the 65k-message firehose.
// Incremental/current: pass light=false + a short since_days. Needs the Azure
// app (Mail.Read) + GRAPH_* env; returns a clean message until then.
// GET /viewer — is the signed-in user the account owner? Lets the page show owner-only
// actions (Pull Welcome) without knowing the owner's address. Read-only.
router.get('/viewer', async (req, res) => {
  try { res.json({ is_owner: await isOwner(req) }); }
  catch (err) { console.error('[email_triage] viewer failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /ingest — single-mailbox ingest (Pull Welcome; archive backfill). OWNER ONLY: it moves
// mail and runs AI on a whole mailbox, so only the account owner may run it. (Ed 2026-10-18.)
router.post('/ingest', express.json(), async (req, res) => {
  try {
    if (!(await isOwner(req))) return res.status(403).json({ error: 'owner_only', detail: 'Only the account owner can run a single-mailbox ingest.' });
    if (!graphIngest.isConfigured()) return res.status(400).json({ error: 'graph_not_connected', detail: 'Outlook ingest needs the Azure app (Mail.Read, scoped to include the mailbox) + GRAPH_TENANT_ID / GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET.' });
    const b = req.body || {};
    // The caller names the mailbox explicitly; there is no default.
    const mailbox = String(b.mailbox || '').trim();
    if (!mailbox) return res.status(400).json({ error: 'mailbox_required', detail: 'Name the mailbox to ingest; there is no default.' });
    // A company archive mailbox (read-only, Ed 2026-12-01) is never copied into
    // email_messages (the table homeowner drafters read). The owner's "ingest" of an
    // archive runs Amanda's archive review over it instead: read-only, screened,
    // audited, and the result is internal follow-ups, not stored mail.
    const guardMod = require('../lib/email/mailbox_guard');
    if (guardMod.isReadOnlyMailbox(mailbox)) {
      const days = Math.min(90, parseInt(b.since_days, 10) || 7);
      const out = await require('../lib/amanda/archive_review').run({ supabase, sinceHours: days * 24, maxPerMailbox: Math.min(200, parseInt(b.max, 10) || 100),
        mailboxes: [mailbox.toLowerCase()], trigger: 'owner', triggeredBy: 'owner (POST /api/email-triage/ingest)' });
      return res.json({ ok: true, mailbox, mode: 'archive_review_read_only', since_days: days, ...out });
    }
    // Mailbox access guard (lib/email/mailbox_guard): a mailbox off the allow-list is refused
    // here with a clear 403 (and logged), before any Graph call.
    try { require('../lib/email/mailbox_guard').assertMailboxAllowed(mailbox, 'api/email_triage.js POST /ingest'); }
    catch (e) { return res.status(403).json({ error: 'mailbox_not_allowed', detail: 'That mailbox is not on the app\'s mailbox allow-list.' }); }
    const sinceDays = Math.min(2000, parseInt(b.since_days, 10) || 365);
    const sinceISO = new Date(Date.now() - sinceDays * 864e5).toISOString();
    const light = b.light !== false;               // default light (cheap backfill)
    const onlyLinked = b.only_linked !== false;     // default keep only homeowner-linked
    const max = Math.min(20000, parseInt(b.max, 10) || 5000);
    const stats = await graphIngest.ingestMailbox(mailbox, { sinceISO, light, onlyLinked, max });
    res.json({ ok: true, mailbox, since: sinceISO, ...stats });
  } catch (err) {
    console.error('[email_triage] ingest failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// Other UNHANDLED inbound emails from the SAME sender in the SAME conversation within a
// short window: a second note in the thread ("forgot something"). One reply covers them.
// Sender and time alone are never enough (Ed 2026-10-23): the conversation is the verified
// thread relationship, so a separate thread from the same sender stays open.
// Returns [{id, subject, body, received_at}].
async function findSiblingEmails(message) {
  if (!message || message.direction === 'outbound' || !message.sender_email || !message.conversation_id) return [];
  const center = new Date(message.received_at || Date.now()).getTime();
  if (!Number.isFinite(center)) return [];
  const WINDOW = 2 * 3600 * 1000; // 2 hours either side — a real "forgot something" burst, not unrelated later mail
  try {
    const { data } = await supabase.from('email_messages')
      .select('id, subject, body_full, body_preview, received_at, conversation_id')
      .ilike('sender_email', message.sender_email)
      .eq('conversation_id', message.conversation_id)
      .eq('direction', 'inbound')
      .neq('id', message.id)
      .in('triage_status', ['new', 'needs_review', 'linked'])
      .gte('received_at', new Date(center - WINDOW).toISOString())
      .lte('received_at', new Date(center + WINDOW).toISOString())
      .order('received_at', { ascending: true }).limit(6);
    // Scar (Ed 2026-10-23): matched on sender + time only, Kat's reply on Melody's "RE: Positive
    // Pay" thread also marked handled Melody's answer to Kat's separate "Automating our bank
    // reconciliations" email. Re-check the thread on each row as well as in the query.
    return (data || []).filter((s) => s.conversation_id === message.conversation_id)
      .map((s) => ({ id: s.id, subject: s.subject, body: s.body_full || s.body_preview || '', received_at: s.received_at }));
  } catch (_) { return []; }
}

// Greet the person who actually emailed, NOT the household account name. A joint
// owner record ("Julie McKay & James Storm") would otherwise make Claire greet
// the first-listed owner (Julie) even when James is the one who wrote in. The
// sender's own display name is the truest signal of who to address; when that's
// missing we match the sender's email local-part to the right side of a joint
// name (jim.storm@ -> "...James Storm"). Ed 2026-07-13 (the Jim Storm thread).
function greetingNameFor(m) {
  const sender = (m.sender_name || '').trim();
  const isPersonal = (s) => s && /[A-Za-z]/.test(s) && !s.includes('@')
    && !/^(the\s|info|admin|board|office|no.?reply|noreply|do.?not.?reply|billing|accounts?|management|support|team)\b/i.test(s);
  if (isPersonal(sender)) return sender;

  const contactFull = m.resolved_contact ? (m.resolved_contact.full_name || '').trim() : '';
  // Joint household + no usable sender name: pick the owner the sender's email
  // points at, so a reply to jim.storm@ greets "James", not "Julie".
  const parts = contactFull.split(/\s+(?:&|and)\s+/i).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    const local = String(m.sender_email || '').split('@')[0].toLowerCase();
    const tokens = local.split(/[^a-z]+/).filter((t) => t.length > 2);
    const hit = parts.find((p) => { const pl = p.toLowerCase(); return tokens.some((t) => pl.includes(t)); });
    if (hit) return hit;
  }
  return contactFull || sender || null;
}

// POST /:id/draft-reply — AI suggests a reply (NOT sent). Guardrails in the lib
// force a human for legal/enforcement/ACC/financial. Returns the draft for
// review; the row's triage_status is left as-is until a human acts.
router.post('/:id/draft-reply', express.json(), async (req, res) => {
  try {
    // Optional reviewer steering: notes (Ed's thoughts to incorporate) + the
    // current draft text to revise instead of starting fresh.
    const notes = (req.body && req.body.notes) ? String(req.body.notes).slice(0, 3000) : null;
    const currentDraft = (req.body && req.body.current_draft) ? String(req.body.current_draft).slice(0, 4000) : null;
    const { data: m, error } = await supabase.from('email_messages')
      .select('id, persona, subject, body_preview, body_full, conversation_id, sender_email, sender_name, classification, community_id, resolved_contact_id, resolved_property_id, resolved_vendor_id, resolution_candidates, graph_id, mailbox, has_attachments, received_at, direction, resolved_contact:resolved_contact_id(full_name), resolved_property:resolved_property_id(street_address), resolved_vendor:resolved_vendor_id(name), community:community_id(name)')
      .eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!m) return res.status(404).json({ error: 'not_found' });

    // A bank's Positive Pay notice is never answered by email: it is Kat's accounting
    // work (match every item to the issued-check register; exceptions to Ed). Even an
    // explicit "Draft reply" returns her review, not a letter telling the bank that a
    // person will release the items. (Ed 2026-10-14.)
    try {
      const PP = require('../lib/banking/positive_pay_notice');
      if (PP.isPositivePayNotice({ ...m, recipients: undefined })) {
        const { data: full } = await supabase.from('email_messages').select('recipients, received_at, extracted').eq('id', req.params.id).maybeSingle();
        const review = await PP.reviewNotice(supabase, { ...m, recipients: (full && full.recipients) || [], received_at: (full && full.received_at) || m.received_at });
        await supabase.from('email_messages').update({ persona: 'kat', extracted: { ...((full && full.extracted) || {}), positive_pay: review } }).eq('id', req.params.id);
        // Processing (match / deadline / exceptions) is separate from correspondence: a person
        // asked for a reply, so Kat drafts one to a VERIFIED bank contact, built on the facts in
        // our records, for that person to approve. (Ed 2026-10-14: never refuse because the
        // email is a Positive Pay notice.)
        const BC = require('../lib/banking/bank_correspondence');
        const d = await BC.draftForNotice(supabase, { email: { ...m, recipients: (full && full.recipients) || [] }, review, notes, currentDraft, draftReply });
        return res.json({ ...d, positive_pay: review, suggested_recipient: d.to, on_file_emails: [], covers: [], auto_attachments: [], community_id: m.community_id || null });
      }
    } catch (e) { console.error('[email_triage] positive pay correspondence failed:', e.message); return res.status(500).json({ error: safeErrorMessage(e) }); }

    // Other UNHANDLED inbound emails from the same homeowner in a short window —
    // "forgot something / sent more info." Reply once, cover them all.
    const siblings = await findSiblingEmails({ id: req.params.id, ...m });

    // Who should the reply actually go to? A website contact form relays every
    // submission from a fixed address (Eaglewood's sends as mkessler@bedrocktx.com)
    // with the real person's email in the BODY. Suggest THAT so the reply reaches
    // the homeowner, not the website. The UI shows it as an editable To.
    // (Ed 2026-07-25 — the Bich Pham thread.)
    const suggested = suggestReplyTo({ senderEmail: m.sender_email, senderName: m.sender_name, bodyText: m.body_full || m.body_preview, replyTo: (await messageHeaders(m)).replyTo, mailbox: m.mailbox });
    // Verify the address on send: pull the resolved owner's emails ON FILE so the
    // UI can confirm we're sending to a known-good address (and flag a stray one).
    // (Ed 2026-07-27 — Carlos has two addresses; don't send to a wrong/stale one.)
    let onFileEmails = [];
    try { onFileEmails = await ownerEmailsOnFile({ contactId: m.resolved_contact_id, propertyId: m.resolved_property_id }); } catch (_) {}
    const recipientOut = { suggested_recipient: suggested.email, recipient_source: suggested.source, recipient_warnings: suggested.warnings, sender_email: m.sender_email, on_file_emails: onFileEmails };

    // Persona routing: a vendor / AP conversation (came to emma@, or resolves to
    // a vendor, or is vendor-financial) is Emma's — she grounds the reply in the
    // AP subledger. Everything else is Claire's (homeowner/front-office).
    const covers = siblings.map((s) => ({ id: s.id, subject: s.subject }));
    // Trust the STORED persona first — it reflects the content-based routing
    // (an escrow inquiry that came to info@ but belongs to Kat). Fall back to the
    // mailbox/vendor picker only when it isn't stamped yet.
    const persona = m.persona || personaFor(m);

    // Encode-Ed: pull how Ed edited THIS teammate's past replies of this kind and
    // feed them back as few-shot examples — EVERY agent learns from his edits, not
    // just Claire. Owner-only (single-teacher); best-effort (empty pre-migration).
    const loadExamples = async (pers) => {
      try {
        const { getReplyExamples } = require('../lib/email/reply_learning');
        return await getReplyExamples(supabase, { persona: pers, classification: m.classification, communityId: m.community_id, ownerEmail: OWNER_EMAIL });
      } catch (_) { return []; }
    };

    if (persona === 'emma') {
      const { draftEmmaReply } = require('../lib/email/emma_reply');
      const draft = await draftEmmaReply({
        email: { subject: m.subject, body_preview: m.body_preview, body_full: m.body_full, mailbox: m.mailbox, graph_id: m.graph_id },
        vendorId: m.resolved_vendor_id, vendorName: m.resolved_vendor ? m.resolved_vendor.name : (m.sender_name || null),
        notes, currentDraft, examples: await loadExamples('emma'),
      });
      return res.json({ ...draft, covers, ...recipientOut });
    }
    // Every other specialist (Kat, Amanda, Reese, Paige) replies in-voice to
    // ANYTHING in their queue via the general persona drafter. (Ed 2026-07-20:
    // "make Kat and all of them be able to reply to any emails in their que.")
    // Amanda answering a COLLEAGUE goes through the same staff-assist path the
    // ingest uses, not the general drafter. Two paths for one situation is how
    // the good draft made at ingest gets replaced by a worse one the moment
    // somebody presses Reply, and the operator has no way to tell which they
    // are looking at. (Ed 2026-08-20 — same reasoning as the hybrid-retrieval
    // rule: one situation, one code path.)
    if (persona === 'amanda' && /@bedrocktx\.com$/i.test(String(m.sender_email || ''))) {
      const { draftAmandaStaffAssist, isStaffAskingForHelp } = require('../lib/community/amanda_staff_assist');
      if (isStaffAskingForHelp({ sender_email: m.sender_email })) {
        const d = await draftAmandaStaffAssist({
          email: { subject: m.subject, body_full: m.body_full, body_preview: m.body_preview,
                   sender_name: m.sender_name, sender_email: m.sender_email, mailbox: m.mailbox, graph_id: m.graph_id },
          communityName: m.community ? m.community.name : null,
        });
        if (d && d.draftable) {
          return res.json({ subject: d.subject, body: d.body, careful: !!d.careful,
                            persona: 'amanda', review_hint: d.review_hint,
                            grounding: d.grounding, verification: d.verification, ...recipientOut });
        }
      }
    }
    if (['kat', 'amanda', 'reese', 'paige'].includes(persona)) {
      // Kat is the accounting expert — like Emma grounds in the AP subledger,
      // Kat must answer with the homeowner's REAL balance / collections status,
      // not a blind "I'll look it up." (Ed 2026-07-27: "others need to function.")
      let extra = null;
      if (persona === 'kat') { try { extra = await katFinancialContext({ propertyId: m.resolved_property_id }); } catch (_) {} }
      const { draftPersonaReply } = require('../lib/email/persona_reply');
      const draft = await draftPersonaReply({
        persona,
        email: { id: m.id, subject: m.subject, body_preview: m.body_preview, body_full: m.body_full, sender_name: m.sender_name, sender_email: m.sender_email, mailbox: m.mailbox, graph_id: m.graph_id,
                 conversation_id: m.conversation_id, received_at: m.received_at },
        context: {
          communityId: m.community_id || null,   // reply focus: Board audience, settled constraints, roster name
          communityName: m.community ? m.community.name : null,
          contactName: (m.resolved_contact && m.resolved_contact.full_name) || m.sender_name || null,
          propertyAddress: m.resolved_property ? m.resolved_property.street_address : null,
          vendorName: m.resolved_vendor ? m.resolved_vendor.name : null,
          extra,
        },
        notes, currentDraft, examples: await loadExamples(persona),
      });
      return res.json({ ...draft, covers, ...recipientOut });
    }

    // Homeowner linked but community/property didn't come across (e.g. matched by
    // name from a NEW email address) — derive their current property + community so
    // Claire pulls THAT community's rules and answers, instead of asking "what's
    // your address / which HOA are you in?". WE are the manager; we don't punt the
    // homeowner's own community back to them. (Ed 2026-07-14 Bishen Calloo shed;
    // 2026-07-25 the Kelle Hatcher pool-guests draft that asked her which HOA.)
    let communityId = m.community_id, propertyId = m.resolved_property_id;
    let communityName = m.community ? m.community.name : null;

    // Whom to ground on: the confirmed contact, or — if none is linked yet — the
    // best contact CANDIDATE (name/address match). Using a strong candidate to
    // ground the DRAFT is safe: Ed reviews before send, and a grounded draft beats
    // one that asks the homeowner to identify their own association.
    let deriveContactId = m.resolved_contact_id;
    let fromCandidate = false;
    if (!deriveContactId && Array.isArray(m.resolution_candidates)) {
      const top = m.resolution_candidates
        .filter((c) => c && c.type === 'contact' && c.id)
        .sort((a, b) => (b.score || 0) - (a.score || 0))[0];
      if (top && (top.score || 0) >= 0.7) { deriveContactId = top.id; fromCandidate = true; }
    }

    if (deriveContactId && (!communityId || !propertyId)) {
      try {
        const { data: po } = await supabase.from('property_ownerships')
          .select('property:property_id(id, street_address, community_id)')
          .eq('contact_id', deriveContactId).is('end_date', null)
          .order('is_primary', { ascending: false }).limit(1);
        const prop = po && po[0] && po[0].property;
        if (prop) {
          propertyId = propertyId || prop.id;
          communityId = communityId || prop.community_id;
          if (!communityName && communityId) {
            const { data: cm } = await supabase.from('communities').select('name').eq('id', communityId).maybeSingle();
            communityName = cm ? cm.name : null;
          }
          // Persist the derived link so the send path, the 360, and everything
          // else have it too — not just this draft. Also adopt the candidate as
          // the resolved contact when we grounded off it (score >= 0.7).
          const patch = { community_id: communityId, resolved_property_id: propertyId };
          if (fromCandidate) patch.resolved_contact_id = deriveContactId;
          try { await supabase.from('email_messages').update(patch).eq('id', req.params.id); } catch (_) {}
        }
      } catch (_) { /* best-effort — the drafter's manager-posture rules keep Claire from punting to the homeowner */ }
    }

    // READ THE APPLICATION THEY ATTACHED before drafting anything. If this is an
    // ACC email with a form/photo attached, extract the form (name, address,
    // community, project) and use it to fill in what we couldn't resolve from
    // metadata — so Annie confirms their details instead of asking for an
    // address that's on page one of the form they sent. (Ed 2026-07-22.)
    let accFormCtx = null;
    if (m.classification === 'acc_request' && m.has_attachments && m.graph_id) {
      try {
        const { readAccApplicationContext } = require('../lib/applications/email_intake');
        accFormCtx = await readAccApplicationContext({ graph_id: m.graph_id, mailbox: m.mailbox });
        if (accFormCtx) {
          if (!communityId && accFormCtx.community_id) communityId = accFormCtx.community_id;
          if (!propertyId && accFormCtx.property_id) propertyId = accFormCtx.property_id;
          if (!communityName && accFormCtx.community_name) communityName = accFormCtx.community_name;
          // Persist the resolution we just derived from the form.
          if (communityId || propertyId) { try { await supabase.from('email_messages').update({ community_id: communityId, resolved_property_id: propertyId }).eq('id', req.params.id); } catch (_) {} }
        }
      } catch (e) { console.warn('[email_triage] ACC form read skipped:', e.message); }
    }

    // Architectural request: if the community has a blank ARC application form,
    // Claire tells them it's attached (the form itself is attached on send).
    let arcFormTitle = null, autoAttachments = [];
    if (m.classification === 'acc_request' && communityId) {
      try { const { getArcApplicationForm } = require('../lib/email/arc_application'); const f = await getArcApplicationForm(communityId); if (f) { arcFormTitle = f.title; autoAttachments.push({ id: f.id, title: f.title, auto: true }); } } catch (_) {}
    }

    // Encode-Ed: pull how Ed edited this persona's past replies of this kind (this
    // path also serves Annie/Miranda, not only Claire), feed them in as few-shot
    // examples so the draft moves toward his voice. Owner-only (single-teacher).
    const replyExamples = await loadExamples(persona);

    // Neighbor complaint: is the reported issue already an open enforcement
    // matter? Lets Claire reassure with grounded confidence (no specifics).
    let reportedIssue = null;
    try { reportedIssue = await resolveReportedIssue(m); } catch (_) {}

    // Annie is the ACC expert: like Emma checks the AP subledger before replying
    // to a vendor, Annie must KNOW whether this property already has an
    // application in our queue — so she never asks a homeowner to submit what's
    // already pending, and can answer a status question. (Ed 2026-07-27.)
    let pendingApplications = null;
    if (persona === 'annie' || m.classification === 'acc_request') {
      try { pendingApplications = await pendingAccForEmail({ community_id: communityId, address: (m.resolved_property && m.resolved_property.street_address) || null, senderEmail: m.sender_email }); } catch (_) {}
    }

    // Emma checks the AP subledger before answering a vendor. When this vendor is
    // CHASING payment (a status inquiry, not a fresh invoice), match the bill and
    // pass its VERIFIED status so Emma states the truth ("received and in
    // approval" / "paid on [date]") instead of "let me check and get back to you."
    // Gated to a detected follow-up so a NEW invoice submission never gets a
    // "we don't show it, resend" answer. Facts only — the prompt forbids promising
    // a pay date. (Ed 2026-08-01.)
    let paymentStatus = null;
    const isPaymentChase = !!(m.extracted && m.extracted.follow_up);
    if (isPaymentChase && (persona === 'emma' || /^vendor/.test(String(m.classification || '')))) {
      try {
        const { matchChasedInvoice } = require('../lib/ap/followup');
        const ex = m.extracted || {};
        paymentStatus = await matchChasedInvoice(supabase, { communityId, vendorId: m.resolved_vendor_id, accountNumber: ex.account_number, invoiceNumber: ex.invoice_number || null });
      } catch (_) {}
    }

    // Check the records that cover this topic BEFORE drafting, and the finished draft against
    // them (Ed 2026-10-22: a Kat draft claimed files were being uploaded when none had been).
    // Narrow: only topics an agent's provider covers; everything else is reported as unverified.
    let _facts = null;
    try { const _d = require('../lib/email/agent_desk').deskFor(m.persona || 'claire'); _facts = await require('../lib/agents/operational_facts').factsFor(supabase, _d, { subject: m.subject, body: m.body_full || m.body_preview }); } catch (_) { _facts = null; }
    const draft = await draftReply({
      factBasis: (_facts && _facts.basis) || undefined,
      email: { subject: m.subject, body_preview: m.body_preview, body_full: m.body_full, conversation_id: m.conversation_id, sender_email: m.sender_email, graph_id: m.graph_id, mailbox: m.mailbox, has_attachments: m.has_attachments },
      classification: m.classification,
      contactId: m.resolved_contact_id, propertyId, communityId,
      examples: replyExamples,
      paymentStatus, // vendor payment chase: the invoice's verified AP status
      // Greet whoever actually wrote in (the sender), not the household account
      // name — so a joint "Julie McKay & James Storm" record still gets "Hi James"
      // when James emailed. Account DATA still comes from contactId/propertyId.
      contactName: greetingNameFor(m),
      communityName,
      arcFormTitle, // if set, tell them the ARC application is attached
      force: true, // Ed clicked "Draft reply" explicitly — always produce a reply, even internal/spam
      notes, currentDraft, // reviewer steering (Rewrite with my notes)
      siblings, // cover the homeowner's other recent emails in one reply
      applicationOnFile: accFormCtx, // what they attached (address/project) — confirm, don't re-ask
      reportedIssue, // neighbor complaint: is the reported issue already an open case? (privacy-safe boolean)
      pendingApplications, // Annie: ACC applications already in our queue for this property
      persona: m.persona || 'claire', // draft AS the owning teammate, so a specialist answers in their own lane
    });
    let fact_check = null;
    if (_facts && draft && draft.body) {
      fact_check = require('../lib/agents/operational_facts').checkDraft(draft.body, _facts);
      if (fact_check.issues.length) draft.review_hint = [`Record check: ${fact_check.note} ${fact_check.issues.map((i) => i.why).join(' ')}`, draft.review_hint].filter(Boolean).join(' ');
    }
    res.json({ ...draft, fact_check, covers, auto_attachments: autoAttachments, community_id: communityId, ...recipientOut });
  } catch (err) {
    console.error('[email_triage] draft-reply failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:id/positive-pay-decided — a person records that the notice's items were decided in
// the bank's portal (pay / return), so Kat's deadline watch stops. A record of what a person
// did at the bank; nothing here acts on a bank. Staff only.
router.post('/:id/positive-pay-decided', express.json(), async (req, res) => {
  try {
    const { requireStaff } = require('./_require_admin');
    const u = await requireStaff(req, res); if (!u) return;
    const note = String((req.body && req.body.note) || '').trim().slice(0, 500);
    if (!note) return res.status(400).json({ error: 'note_required', detail: 'Say what was decided in the bank portal (e.g. "Paid all three").' });
    const { data: m, error } = await supabase.from('email_messages').select('extracted').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!m || !m.extracted || !m.extracted.positive_pay) return res.status(404).json({ error: 'not_a_positive_pay_notice' });
    // Per-item decisions as made in the bank portal: [{ account_last4, check_number, decision: 'pay'|'return' }].
    // Without them the note alone confirms no item (a match is not a bank decision).
    const decisions = Array.isArray(req.body && req.body.decisions) ? req.body.decisions : [];
    const who = u.email || u.full_name || 'staff'; const at = new Date().toISOString();
    const items = (m.extracted.positive_pay.items || []).map((i) => {
      const d = decisions.find((x) => String(x.check_number) === String(i.check_number) && String(x.account_last4) === String(i.account_last4));
      return d && ['pay', 'return'].includes(d.decision) ? { ...i, bank_decision: d.decision === 'pay' ? 'approved_for_payment' : 'returned', bank_decision_evidence: `exception ${d.decision === 'pay' ? 'approved for payment' : 'returned'} in the bank portal, recorded by ${who} ${at.slice(0, 16)}` } : i;
    });
    const allDecided = items.every((i) => i.bank_decision && i.bank_decision !== 'unconfirmed');
    const pp = { ...m.extracted.positive_pay, items, decision_note: note, ...(allDecided ? { decided_at: at, decided_by: who } : {}) };
    const { error: ue } = await supabase.from('email_messages').update({ ...(allDecided ? { triage_status: 'handled' } : {}), extracted: { ...m.extracted, positive_pay: pp } }).eq('id', req.params.id);
    if (ue) throw ue;
    res.json({ ok: true, positive_pay: pp });
  } catch (err) { console.error('[email_triage] positive-pay-decided failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /:id/forward-internal — hand this item to a teammate to verify / weigh
// in BEFORE we reply. Sends the homeowner's message + the whole conversation + your note.
// Claire's DRAFT is deliberately not included: she forwards when she can't answer,
// so the draft is a non-answer that only adds noise. (Ed 2026-07-15.)
// from Ed's office to the teammate's inbox, and records the hand-off on the item.
// Nothing goes to the homeowner. (Ed 2026-07-13 — the light-touch "loop someone
// in" option, not a new assignment workflow.)
router.post('/:id/forward-internal', express.json(), async (req, res) => {
  try {
    // Every outgoing email names the signed-in person who sent it; no identity, no send (Ed 2026-10-22).
    const _fwdBy = await getAuthedUser(req).catch(() => null);
    if (!_fwdBy || !_fwdBy.email) return res.status(401).json({ error: 'approver_unidentified', message: 'Sign in to send. Nothing was sent.' });
    const { to_email, to_name, note, cc_email } = req.body || {};
    const { data: m, error } = await supabase.from('email_messages')
      .select('id, subject, body_full, body_preview, sender_email, sender_name, classification, extracted, graph_id, mailbox, conversation_id, received_at, resolved_contact_id, resolved_property_id, resolved_vendor_id, community_id, community:community_id(name)')
      .eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!m) return res.status(404).json({ error: 'not_found' });
    if (!graphSend.isConfigured()) return res.status(400).json({ error: 'email_not_connected', detail: 'Graph credentials missing — internal forward needs email connected.' });

    // The one hard rule: this forward DISCUSSES the homeowner, so it must never
    // reach the homeowner — the original sender OR any of their on-file addresses.
    // (Azalia got Cc'd on a note about her once; that guard stays.) But the
    // operator CAN deliberately add an outside person — a board member, a
    // colleague on another domain — and that intent must be honored, not silently
    // stripped. So we block the homeowner specifically and allow the rest, always
    // surfacing anything removed. (Ed 2026-08-01.) See lib/email/forward_hygiene.js.
    const { forwardRecipients, stripQuoted } = require('../lib/email/forward_hygiene');
    let homeownerEmails = [m.sender_email];
    try { const owned = await ownerEmailsOnFile({ contactId: m.resolved_contact_id, propertyId: m.resolved_property_id }); if (Array.isArray(owned)) homeownerEmails = homeownerEmails.concat(owned.map((o) => (typeof o === 'string' ? o : (o && o.email)))); } catch (_) {}
    const { to: recips, cc: ccArr, blocked: blockedHomeowner } = forwardRecipients({ toEmail: to_email, ccEmail: cc_email, blockedEmails: homeownerEmails.filter(Boolean) });
    if (!recips.length) {
      return res.status(400).json({
        error: 'no_recipient',
        detail: blockedHomeowner.length
          ? `That review forward would have gone only to the homeowner (${blockedHomeowner.join(', ')}) — it discusses them, so it can't. To answer the homeowner, use Draft reply instead; to loop in a teammate or an outside reviewer, add their address.`
          : 'Add someone to forward this to.',
      });
    }
    const to = recips.join(', ');
    const cc = ccArr.join(', ');

    // Carry the ORIGINAL attachments to the teammate — Emma needs the invoice PDF
    // to make the journal entry / pay it, not just the note. Skip tiny inline
    // images (signature logos). (Ed 2026-07-14.)
    let fwdAttachments = [];
    try {
      if (m.graph_id && m.mailbox) {
        const { fetchAllAttachmentBuffers } = require('../lib/email/graph_attachments');
        const files = await fetchAllAttachmentBuffers(m.mailbox, m.graph_id);
        fwdAttachments = files
          .filter((f) => {
            if (!f.buffer || f.buffer.length > 12 * 1024 * 1024) return false;
            // Skip signature/inline images (auto-named image.png, image001.png,
            // logo.png, etc.) — Emma wants the invoice, not the letterhead.
            if (f.isImage && /^(image\d*|logo|signature|bedrock)[-_ ]?\d*\.(png|jpe?g|gif|bmp|webp)$/i.test(String(f.filename || ''))) return false;
            return f.isPdf || f.isImage;
          })
          .slice(0, 10)
          .map((f) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: f.filename, contentType: f.contentType, contentBytes: f.buffer.toString('base64') }));
      }
    } catch (_) { /* best-effort — forward still goes without them */ }

    const e = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // Claire's branded signature (+ every inline image it references: headshot
    // and logo) so the forward is a complete, signed Claire email, not an abrupt
    // unsigned block. (Ed 2026-08-01.) Built by the ONE signature builder. This
    // used to call claireSignatureParts(), which no longer exists, inside a
    // try/catch that swallowed the TypeError, so every forward went out
    // unsigned. A failure is now logged; the forward still goes. (Ed 2026-10-06.)
    const fwdSig = require('../lib/email/claire_signature').claireForwardSignature(m.community && m.community.name, fwdAttachments, req.params.id);

    // FULL body, not the teaser. body_preview is Microsoft's ~255-char snippet and
    // body_full is often empty at ingest, so a forward could carry a truncated
    // original — a teammate can't verify anything from 255 characters. Pull the
    // real body from Graph and backfill it. (Ed 2026-07-15.)
    let orig = m.body_full || '';
    if (m.graph_id && m.mailbox && orig.length < 4000) {
      try {
        const { fetchMessageText } = require('../lib/email/graph_attachments');
        const t = await fetchMessageText(m.mailbox, m.graph_id);
        if (t && t.length > orig.length) {
          orig = t;
          try { await supabase.from('email_messages').update({ body_full: t }).eq('id', m.id); } catch (_) { /* backfill best-effort */ }
        }
      } catch (_) { /* fall back to what we have */ }
    }
    // Show the NEW message, not the quoted wall (stripQuoted from forward_hygiene).
    // The clean thread is attached separately below. (Ed 2026-07-16.)
    orig = stripQuoted(String(orig || m.body_preview || '')).slice(0, 4000);

    // The CONVERSATION HISTORY. Claire forwards precisely when she can't answer —
    // so the teammate needs everything that came before, not just the last message.
    // Martha couldn't help on a pool-card question because the forward showed only
    // the newest email with no chain. Every forward carries the thread now.
    // (Ed 2026-07-15.)
    let thread = [];
    if (m.conversation_id) {
      try {
        const { data: tdata } = await supabase.from('email_messages')
          .select('id, direction, sender_name, sender_email, body_full, body_preview, received_at')
          .eq('conversation_id', m.conversation_id).order('received_at', { ascending: true }).limit(30);
        thread = (tdata || []).filter((x) => x.id !== m.id);
      } catch (_) { /* forward still goes without the chain */ }
    }
    const fmtWhen = (d) => { try { return new Date(d).toLocaleString('en-US', { timeZone: 'America/Chicago' }); } catch (_) { return ''; } };
    // Clean, professional internal forward. The note carries the ask; the blocks
    // are clearly labelled. No "nothing sent to the homeowner yet" line (it read
    // badly, and worse, a Cc'd homeowner once saw it), and no "reply here and
    // we'll take it from there" footer. (Ed 2026-07-16.)
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1a2230;">
${note ? `<p style="margin:0 0 14px;">${e(note).replace(/\n/g, '<br>')}</p>` : ''}
<div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin:6px 0;background:#fafbfc;">
  <div style="font-size:12px;color:#5a7390;">From ${e(m.sender_name || m.sender_email || '')}${m.community ? ' · ' + e(m.community.name) : ''}</div>
  <div style="font-weight:700;margin:4px 0;">${e(m.subject || '(no subject)')}</div>
  <div style="font-size:12px;color:#5a7390;margin:4px 0 8px;">${fmtWhen(m.received_at)}</div>
  <div style="white-space:pre-wrap;">${e(orig)}</div>
</div>
${thread.length ? `<div style="margin:14px 0 0;">
  <div style="font-size:12px;color:#5a7390;font-weight:700;margin-bottom:6px;">Earlier in this conversation (${thread.length}), oldest first</div>
  ${thread.map((t) => { const body = stripQuoted(String(t.body_full || t.body_preview || '')).slice(0, 1200); return `<div style="border-left:3px solid #e5e7eb;padding:6px 10px;margin:0 0 8px;">
    <div style="font-size:11.5px;color:#5a7390;">${t.direction === 'outbound' ? 'Bedrock' : e(t.sender_name || t.sender_email || '')} · ${fmtWhen(t.received_at)}</div>
    <div style="white-space:pre-wrap;font-size:13px;">${e(body)}</div>
  </div>`; }).join('')}
</div>` : ''}
${fwdAttachments.length ? `<p style="margin:12px 0 0;color:#166534;"><strong>Attachments included:</strong> ${e(fwdAttachments.map((a) => a.name).join(', '))}</p>` : ''}
${fwdSig.html}
</div>`;
    // The signature's inline images go on AFTER the "Attachments included" line
    // is rendered, so the teammate's list names only the homeowner's files.
    fwdAttachments.push(...fwdSig.attachments);
    // Send from Claire's (authorized) mailbox, not Ed's personal one — the app's
    // Azure Application Access Policy only covers the bot mailboxes, so sending as
    // egojara@ is blocked (403 RAOP). Claire forwarding to the teammate is also the
    // right sender. (Ed 2026-07-14.)
    await graphSend.sendAs({ from: graphSend.CLAIRE_MAILBOX, to, cc: cc || undefined, subject: `For your review: ${m.subject || 'homeowner email'}`, html, attachments: fwdAttachments.length ? fwdAttachments : undefined });

    // Record the hand-off AND clear it from Claire's active inbox. Forwarding to
    // a teammate IS addressing it — she's handed it off, so it should leave the
    // "needs review" view (new/needs_review/linked) instead of sitting there
    // looking unhandled. It moves to 'handled', and the forwarded stamp keeps the
    // "↪ Forwarded to X — awaiting their review" badge so it's findable under the
    // Handed-off/All filters, not lost. (Ed 2026-07-21 — "clear it out so we know
    // she's addressed them.")
    try {
      const merged = Object.assign({}, m.extracted || {}, { forwarded: { to, cc: cc || null, name: to_name || null, at: new Date().toISOString(), note: note || null, blocked_homeowner: blockedHomeowner.length ? blockedHomeowner : undefined } });
      await supabase.from('email_messages').update({
        extracted: merged,
        triage_status: 'handled',
        reviewed_by: String(_fwdBy.email).toLowerCase(),
        reviewed_at: new Date().toISOString(),
      }).eq('id', req.params.id);
    } catch (_) { /* annotation best-effort */ }

    // Log the forward as an OUTBOUND record too — so it lands in the Sent view,
    // stays reviewable, and can be re-forwarded later (e.g. to someone who was
    // meant to be on it). Replies were already logged this way; forwards weren't,
    // so a forward "disappeared" from trustEd. (Ed 2026-08-01.)
    try {
      await supabase.from('email_messages').insert({
        mailbox: graphSend.CLAIRE_MAILBOX, direction: 'outbound', sender_email: graphSend.CLAIRE_MAILBOX, sender_name: 'Claire',
        recipients: [...recips, ...ccArr],
        subject: `For your review: ${m.subject || 'homeowner email'}`,
        body_preview: String(note || '').slice(0, 2000), body_full: String(note || ''),
        conversation_id: m.conversation_id || null, received_at: new Date().toISOString(),
        classification: 'outbound_forward', classification_confidence: 'high',
        ai_summary: `Forwarded to ${to_name || recips.join(', ')} for review`,
        persona: 'claire', community_id: m.community_id || null,
        resolved_contact_id: m.resolved_contact_id || null, resolved_property_id: m.resolved_property_id || null, resolved_vendor_id: m.resolved_vendor_id || null,
        resolution_confidence: 'high', triage_status: 'handled', record_ownership: 'workpaper',
        reviewed_by: String(_fwdBy.email).toLowerCase(), reviewed_at: new Date().toISOString(),
      });
    } catch (e) { console.warn('[email_triage] forward outbound log skipped:', e.message); }

    if (blockedHomeowner.length) console.warn(`[email_triage] forward blocked homeowner recipient(s): ${blockedHomeowner.join(', ')}`);
    res.json({ ok: true, to, cc: cc || null, blocked_homeowner: blockedHomeowner.length ? blockedHomeowner : undefined });
  } catch (err) {
    console.error('[email_triage] forward-internal failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:id/forward-note — "write my forward note from a few words." Same idea as
// "Rewrite with my notes" on replies: the operator types shorthand, we expand it
// into a short internal note to the teammate, referencing what's being forwarded.
// Nothing is sent — returns the note text for the operator to review/edit.
router.post('/:id/forward-note', express.json(), async (req, res) => {
  try {
    const thoughts = (req.body && req.body.thoughts) ? String(req.body.thoughts).slice(0, 1000) : '';
    const toName = (req.body && req.body.to_name) ? String(req.body.to_name) : '';
    const { data: m } = await supabase.from('email_messages')
      .select('subject, sender_name, ai_summary, extracted').eq('id', req.params.id).maybeSingle();
    if (!m) return res.status(404).json({ error: 'not_found' });
    const { draftForwardNote } = require('../lib/email/compose_draft');
    const out = await draftForwardNote({
      thoughts, toName,
      // No draft_body: forwards don't carry Claire's draft, so the note must not
      // reference one. (Ed 2026-07-15.)
      email: { subject: m.subject, sender_name: m.sender_name, ai_summary: m.ai_summary },
    });
    res.json({ ok: true, note: out.note, degraded: out.degraded });
  } catch (err) {
    console.error('[email_triage] forward-note failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:id/send — approve-to-send: a human reviewed the draft; send it from
// claire@ (honest-AI signature), log it, mark the inbound handled. Defense in
// depth: refuse to send for non-draftable (compliance) classes even if asked.
// POST /:id/attach-upload — stash a drag-and-dropped file so it can ride out on
// the reply. Returns { storage_path, name, mime } for the composer to carry; the
// bytes are attached at send time from storage. (Ed 2026-08-01.)
router.post('/:id/attach-upload', attachUpload.single('file'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer || !req.file.buffer.length) return res.status(400).json({ error: 'no_file', detail: 'No file received.' });
    const safe = String(req.file.originalname || 'attachment').replace(/[^\w.\-() ]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'attachment';
    const path = `email_outbound_attachments/${req.params.id}/${Date.now()}_${safe}`;
    const { error } = await supabase.storage.from('documents').upload(path, req.file.buffer, { contentType: req.file.mimetype || 'application/octet-stream', upsert: true });
    if (error) return res.status(500).json({ error: 'upload_failed', detail: safeErrorMessage(error) });
    res.json({ ok: true, storage_path: path, name: safe, mime: req.file.mimetype || 'application/octet-stream', size: req.file.size });
  } catch (err) { console.error('[email_triage] attach-upload failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// HOMEOWNER PORTAL REPLY (Ed 2026-12-04, lib/comms/threads): the reply is posted to the portal conversation by the
// signed-in person and the homeowner is emailed from the owning teammate's mailbox (full text when routine, a sign-in
// notice when sensitive). Called by POST /:id/send for a portal row; the Graph email path below is never used for it.
async function sendPortalReply(req, res, { m, body, approver, reviewed_by }) {
  const threadId = m.extracted.portal_thread_id;
  // Exactly once: the same reply already in the conversation since this message arrived is not posted again.
  const { data: dup, error: dupErr } = await supabase.from('messages').select('id').eq('thread_id', threadId).eq('direction', 'outbound').eq('body_text', body).gte('created_at', m.received_at).limit(1);
  if (dupErr) return res.status(503).json({ error: 'duplicate_check_failed', message: 'Could not check the conversation. Nothing was sent; try again.', sent: false });
  if (dup && dup[0]) return res.status(409).json({ error: 'already_sent', message: 'This reply is already in the homeowner portal conversation. Nothing was sent again.', sent: false });
  const r = await require('../lib/comms/threads').postToThread(supabase, { thread_id: threadId,
    author: { staff: { id: approver.user && approver.user.id, email: reviewed_by, name: approver.full_name || reviewed_by } },
    body, provenance: 'staff', classification: m.classification });
  if (r.refused) return res.status(409).json({ error: r.refused, message: `${r.reason || 'Bedrock no longer manages this association.'} Nothing was sent.`, sent: false });
  const ex = m.extracted || {};
  const now = new Date().toISOString();
  const { error: uErr } = await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by, reviewed_at: now,
    extracted: { ...ex, draft: ex.draft ? { ...ex.draft, status: 'sent', sent_at: now, sent_by: reviewed_by, edited: String(ex.draft.body || '').trim() !== body } : ex.draft } }).eq('id', req.params.id);
  if (uErr) console.warn('[email_triage] portal reply sent but the hub row was not marked handled:', uErr.message);
  return res.json({ ok: true, sent: true, channel: 'portal', thread_id: threadId, message_id: r.message_id, notification: r.notification });
}

router.post('/:id/send', express.json(), async (req, res) => {
  try {
    const { body: _rawBody, to, subject, original_draft } = req.body || {};
    // The approver is the signed-in person, from the session, never a name the browser sends
    // (Ed 2026-10-22: Kat's reply to Melody was recorded as "staff"). No identity, no send.
    const _approver = await getAuthedUser(req).catch(() => null);
    if (!_approver || !_approver.email) return res.status(401).json({ error: 'approver_unidentified', message: 'Sign in to approve and send. The approver could not be identified, so nothing was sent.', sent: false });
    const reviewed_by = String(_approver.email).toLowerCase();
    let sentMessageId = null;
    // Proofread the operator's copy — fix spelling/typos before it sends (and
    // before it's captured as encode-Ed training). Conservative + fail-safe.
    let body = String(_rawBody == null ? '' : _rawBody).trim();
    // Sent exactly as approved: spelling is checked BEFORE approval (POST /proofread,
    // run by the Approve & send button), never rewritten during the send. (Ed 2026-10-20.)
    // Optional Cc — copy a teammate, the board, another owner on the reply.
    // Cc exactly as the person typed it: an entry that is not a valid address stops the send
    // (silently dropping it would send to a different set than the one approved).
    const ccRaw = String((req.body || {}).cc || '').split(/[,;]/).map((x) => x.trim()).filter(Boolean);
    const ccBad = ccRaw.filter((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
    if (ccBad.length) return res.status(400).json({ error: 'invalid_cc', detail: `Not a valid email address on Cc: ${ccBad.join(', ')}` });
    const ccList = ccRaw.join(', ');
    if (!body || !String(body).trim()) return res.status(400).json({ error: 'body_required' });
    const { data: m, error } = await supabase.from('email_messages')
      .select('persona, sender_email, sender_name, body_preview, body_full, subject, classification, community_id, resolved_contact_id, resolved_property_id, resolved_vendor_id, mailbox, graph_id, internet_message_id, conversation_id, received_at, extracted, community:community_id(name)')
      .eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!m) return res.status(404).json({ error: 'not_found' });
    // A HOMEOWNER PORTAL CONVERSATION is answered in the portal, never by an email from here (sendPortalReply below).
    if (m.mailbox === 'portal' && m.extracted && m.extracted.portal_thread_id) return sendPortalReply(req, res, { m, body, approver: _approver, reviewed_by });
    // One reply per inbound email. A reply waiting in the Draft Queue owns this email:
    // refuse a second, conflicting reply from here. And never answer an email whose
    // reply already went out (from either path). (Ed 2026-10-20.)
    let waiting = null;
    try { waiting = await ReplyGuard.activeDraftFor(supabase, req.params.id); }
    catch (e) { return res.status(503).json({ error: 'draft_lookup_failed', message: 'Could not check the Draft Queue for a reply to this email. Nothing was sent; try again.', sent: false }); }
    if (waiting) return res.status(409).json({ error: 'draft_queue_reply_pending', message: 'A reply to this email is waiting in the Draft Queue. Review and send it there. Nothing was sent.', draft_id: waiting.id, link: '/admin/draft-queue?id=' + waiting.id, sent: false });
    const guardKey = ReplyGuard.replyKey({ inboundId: req.params.id });
    const retryAfterUncertain = !!(req.body && req.body.confirm_after_uncertain === true);
    try {
      const blocked = ReplyGuard.blockedBy(await ReplyGuard.existingClaim(supabase, guardKey), { retryAfterUncertain });
      if (blocked) return res.status(blocked.status).json({ error: blocked.error, message: blocked.message, needs_confirmation: blocked.needs_confirmation || undefined, sent: false });
    } catch (e) {
      if (e.code === 'send_guard_not_installed') return res.status(503).json({ error: 'send_guard_not_installed', message: 'Sending is paused until the send-safety guard is installed (migration 539). Nothing was sent.', sent: false });
      throw e;
    }
    // Stored persona (content routing) wins over the mailbox picker, so a Kat /
    // Amanda / Reese reply sends from the right address in the right voice.
    const persona = req.body.persona || m.persona || personaFor(m);

    // Amanda controlled send (Issue #29): a person must not double-send what Amanda already
    // sent or is sending. The automatic-reply receipt decides; an UNVERIFIED receipt gets one
    // fresh Sent Items check first, and only then the explicit confirmation path.
    if (persona === 'amanda' && m.internet_message_id) {
      const autoReply = require('../lib/amanda/auto_reply').getAutoReply();
      let rcpt = null;
      try { rcpt = await autoReply.receiptFor(m.internet_message_id); }
      catch (e) { return res.status(503).json({ error: 'Could not check whether Amanda already replied. Nothing was sent; try again in a moment.', sent: false }); }
      // Decided by receipt STATE for both modes (lib/amanda/auto_reply.js humanSendGuard): an
      // in-flight or uncertain send (answer OR acknowledgement) keeps the exactly-once guard; a
      // conclusively sent acknowledgement never blocks the real answer.
      const guard = await require('../lib/amanda/auto_reply').humanSendGuard(rcpt, {
        confirmed: !!(req.body && req.body.confirm_after_amanda === true),
        verifyNow: (r) => autoReply.verifyNow(r),
        releaseToHuman: (r) => autoReply.releaseToHuman(r),
      });
      if (!guard.allow) return res.status(guard.status).json({ error: guard.error, message: guard.message, sent: false });
    }
    // No classification block on send: Ed reviews and approves every outgoing
    // reply himself (admin-only), and explicitly wants to reply to any email,
    // including internal/staff mail (the staff-interaction loop). The human gate
    // is the control, not the classifier.
    if (!graphSend.isConfigured()) return res.status(400).json({ error: 'claire_not_connected', detail: 'claire@bedrocktx.com send is not wired yet — create the mailbox + Azure app (Mail.Send) and set GRAPH_TENANT_ID / GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET.' });

    // Recipient: an explicit To from the operator wins. Otherwise DON'T blindly
    // reply to the envelope sender — a website contact form relays from a fixed
    // address (mkessler@bedrocktx.com) with the homeowner's real email in the
    // body, so falling back to sender_email sends the answer to the website, not
    // the person. Suggest the body email when present. (Ed 2026-07-25.)
    let bankInquiry = false;
    try { bankInquiry = require('../lib/banking/positive_pay_notice').isPositivePayNotice(m); } catch (_) {}
    const recipient = (to && String(to).trim())
      || (bankInquiry ? (m.extracted && m.extracted.draft && m.extracted.draft.to) || null : suggestReplyTo({ senderEmail: m.sender_email, senderName: m.sender_name, bodyText: m.body_full || m.body_preview, replyTo: (await messageHeaders(m)).replyTo, mailbox: m.mailbox }).email);
    if (!recipient) return res.status(400).json({ error: 'no_recipient' });
    // The To the person approved is the To that is validated and used, exactly (threaded or not).
    if (!isValidEmail(recipient)) return res.status(400).json({ error: 'invalid_recipient', detail: `Not a valid email address: ${recipient}` });
    {
      const sendingFrom = graphSend.personaMailbox(req.body.persona || m.persona || personaFor(m));
      if (normEmail(recipient) === normEmail(sendingFrom)) return res.status(400).json({ error: 'recipient_is_sender', detail: `The reply is addressed to ${recipient}, the mailbox it would be sent from. Choose the person you are replying to.` });
      const blocked = (await quarantinedAddresses()).map(normEmail);
      const hit = [recipient, ...(ccList ? ccList.split(',') : [])].map(normEmail).filter((a) => blocked.includes(a));
      if (hit.length) return res.status(409).json({ error: 'unexpected_recipient', detail: `Not sent: ${hit.join(', ')} is under an open investigation as an unexpected recipient.` });
    }
    if (bankInquiry) {
      // Kat's correspondence about a Positive Pay notice goes to a verified bank contact: never
      // the automated notice address or an address on the notice we do not recognize.
      const g = require('../lib/banking/bank_correspondence').sendGuard({ to: recipient, cc: ccList ? ccList.split(',') : [], review: m.extracted && m.extracted.positive_pay, noticeSender: m.sender_email });
      if (!g.ok) return res.status(409).json({ error: g.error, code: 'unverified_bank_recipient' });
    }
    const commName = m.community ? m.community.name : '';
    const _webInq = m.extracted && m.extracted.website_inquiry;
    // A verified website inquiry's subject is the form's internal one; reply under a customer-facing subject.
    const subj = subject || (_webInq && _webInq.verified ? require('../lib/email/website_inquiry').REPLY_SUBJECT : (/^re:/i.test(m.subject || '') ? m.subject : `Re: ${m.subject || 'your message'}`));

    // LANGUAGE BRIDGE (Ed 2026-09-13): the reply was drafted, reviewed, and
    // edited in English (English governs the record and it works for our
    // English-speaking team). If the resident's contact record says they prefer
    // another language, translate the approved English at SEND time so they read
    // it in their language; keep the English as the original. Formal statutory
    // letters are a separate path and are NOT translated. A translation failure
    // never blocks the send — it falls back to English.
    // `body` stays ENGLISH everywhere below (the record, the encode-Ed learning
    // capture, commitment/DRV logging all read it). Only `sendBody` — the text
    // that actually goes into the outgoing email HTML — is translated.
    let sendBody = String(body).trim();
    let sentLanguage = 'en';
    try {
      let pl = null;
      if (m.resolved_contact_id) {
        const { data: c } = await supabase.from('contacts').select('preferred_language').eq('id', m.resolved_contact_id).maybeSingle();
        pl = c && c.preferred_language;
      }
      // The message sent must be the message approved, so nothing is translated during
      // the send. A resident who prefers another language needs the translated reply
      // prepared and reviewed first; until then this send is refused, nothing sent.
      // (Ed 2026-10-20. No contact had a non-English preference when this changed.)
      if (pl && String(pl).toLowerCase() !== 'en') {
        return res.status(409).json({ error: 'translation_review_required', message: `This homeowner prefers ${String(pl)}. A translated reply has to be prepared and reviewed before it is sent; nothing was translated or sent.`, language: String(pl).toLowerCase(), sent: false });
      }
    } catch (e) { return res.status(503).json({ error: 'language_check_failed', message: 'Could not check the homeowner\'s preferred language. Nothing was sent; try again.', sent: false }); }

    // Send in the right voice: Emma from emma@ for vendor/AP, Claire from claire@
    // otherwise. Both carry the branded logo + their own honest-AI signature.
    // The message being replied to travels with the reply. Ed 2026-08-20:
    // 'we should be including the email history.' Every persona reply used to
    // go out as a bare paragraph and a signature, so the recipient got an
    // answer with no sign of what it answered.
    const { quotedOriginal } = require('../lib/email/quote_original');
    const quoted = quotedOriginal({
      fromName: m.sender_name, fromEmail: m.sender_email,
      sentAt: m.received_at, subject: m.subject,
      bodyText: m.body_full || m.body_preview,
    });
    // When we can reply IN THREAD (graph_id present), Outlook's createReply supplies
    // the quoted history, so the body must NOT also embed its own quote — otherwise
    // the history appears twice (Ed 2026-09-09). Only the fresh-message fallback
    // embeds the inline quote.
    // In-thread only when the source message lives in the mailbox we send FROM: Graph
    // cannot createReply across mailboxes (Exchange answers "Mailbox move in progress
    // ... Cross Server access is not allowed"). Claire answering info@ mail, Kat
    // answering accounting@, etc. send a fresh reply from their own mailbox instead,
    // with the history quoted inline, so the sender identity is preserved. (Issue #29.)
    const replyFrom = graphSend.personaMailbox(persona);
    // A bank inquiry is a fresh message: a threaded reply would go to the notice sender and quote
    // the notice (account endings, checks, amounts, the recipient list in question).
    const threaded = !bankInquiry && !!m.graph_id && graphSend.sameMailbox(m.mailbox, replyFrom);
    const inlineQuote = threaded || bankInquiry ? '' : quoted;
    let html, attachments, fromMailbox, senderLabel;
    if (persona === 'emma') {
      const { buildEmmaEmail } = require('../lib/email/emma_signature');
      ({ html, attachments } = buildEmmaEmail(sendBody, commName, inlineQuote));
      fromMailbox = graphSend.EMMA_MAILBOX; senderLabel = 'Emma Brooks (Bedrock AI)';
    } else if (persona === 'miranda') {
      const { buildMirandaEmail } = require('../lib/email/miranda_signature');
      ({ html, attachments } = buildMirandaEmail(sendBody, commName, inlineQuote));
      fromMailbox = graphSend.MIRANDA_MAILBOX; senderLabel = 'Miranda Pierce (Bedrock AI)';
    } else if (persona === 'annie') {
      const { buildAnnieEmail } = require('../lib/email/annie_signature');
      ({ html, attachments } = buildAnnieEmail(sendBody, commName, inlineQuote));
      fromMailbox = graphSend.ANNIE_MAILBOX; senderLabel = 'Annie Reeves (Bedrock AI)';
    } else if (persona === 'paige') {
      const { buildPaigeEmail } = require('../lib/email/paige_signature');
      ({ html, attachments } = buildPaigeEmail(sendBody, commName, inlineQuote));
      fromMailbox = graphSend.PAIGE_MAILBOX; senderLabel = 'Paige Chandler (Bedrock AI)';
    } else if (persona === 'kat') {
      const { buildKatEmail } = require('../lib/email/kat_signature');
      ({ html, attachments } = buildKatEmail(sendBody, commName, inlineQuote));
      fromMailbox = graphSend.KAT_MAILBOX; senderLabel = 'Kat Reed (Bedrock AI)';
    } else if (persona === 'amanda') {
      const { buildAmandaEmail } = require('../lib/email/amanda_signature');
      ({ html, attachments } = buildAmandaEmail(sendBody, commName, inlineQuote));
      fromMailbox = graphSend.AMANDA_MAILBOX; senderLabel = 'Amanda Albright (Bedrock AI)';
    } else if (persona === 'reese') {
      const { buildReeseEmail } = require('../lib/email/reese_signature');
      ({ html, attachments } = buildReeseEmail(sendBody, commName, inlineQuote));
      fromMailbox = graphSend.REESE_MAILBOX; senderLabel = 'Reese Calloway (Bedrock AI)';
    } else if (persona === 'maggie') {
      // Maggie (Business Development): website prospects. Roster-driven signature, sends from maggie@.
      const { buildPersonaEmail } = require('../lib/email/persona_signature');
      ({ html, attachments } = buildPersonaEmail('maggie', sendBody, commName, inlineQuote));
      fromMailbox = graphSend.MAGGIE_MAILBOX; senderLabel = 'Maggie Sullivan (Bedrock AI)';
    } else if (persona === 'isabella' || persona === 'mei' || persona === 'priya') {
      // Language front office: one generic, roster-driven signature builder — no
      // per-persona file needed. sendBody is already translated to the resident's
      // language above; her signature (name + language title + reply-to mailbox)
      // comes straight off the roster.
      const { buildPersonaEmail } = require('../lib/email/persona_signature');
      ({ html, attachments } = buildPersonaEmail(persona, sendBody, commName, inlineQuote));
      const L = { isabella: ['Isabella Reyes', graphSend.ISABELLA_MAILBOX], mei: ['Mei Chen', graphSend.MEI_MAILBOX], priya: ['Priya Sharma', graphSend.PRIYA_MAILBOX] }[persona];
      fromMailbox = L[1]; senderLabel = `${L[0]} (Bedrock AI)`;
    } else {
      const { buildClaireEmail } = require('../lib/email/claire_signature');
      ({ html, attachments } = buildClaireEmail(sendBody, commName, inlineQuote));
      fromMailbox = graphSend.CLAIRE_MAILBOX; senderLabel = 'Claire (Bedrock AI)';
    }

    // ARC form auto-attach DISABLED at send (Ed 2026-09-08 incident). This used
    // to silently attach a "blank" ARC form to any acc_request reply, INVISIBLY —
    // it never showed on the draft, so the reviewer couldn't see what was going
    // out. It attached "Architectural Review Application - Waterview Estates.pdf",
    // which was actually Andre Pham's COMPLETED, APPROVED application (his name,
    // address, phone, email) saved under a generic title — so the title-only
    // blank-form guard passed it, and one owner's PII was mailed to another owner
    // (Noreen). Two rules this violated: (1) nothing gets attached that the
    // reviewer did not SEE on the draft first; (2) a title heuristic cannot prove
    // a PDF is blank. The form is now attached at DRAFT time (visible, reviewable)
    // and only when it is a VERIFIED blank — see lib/email/arc_application.js.
    // Nothing auto-attaches here anymore.

    // Files the AGENT generated when she drafted this reply.
    //
    // Paige builds the call-for-nominations PDF while drafting; it is stashed in
    // storage and referenced from extracted.draft.attachments, because a base64
    // PDF inside a JSONB column would be dragged along by every read of the
    // triage list. Attached here so the approved reply carries what the draft
    // said it would. (Ed 2026-08-21: "ok add that feature.")
    //
    // Nothing is generated at send time — only what was produced at draft time
    // and reviewed by the person clicking send. Generating fresh here would mean
    // sending a document nobody had looked at.
    const generated = ((m.extracted || {}).draft || {}).attachments || [];
    if (generated.length) {
      let files = null;
      try {
        const { loadDraftAttachments } = require('../lib/email/draft_attachments');
        files = await loadDraftAttachments(generated);
      } catch (e) { console.error('[email_triage] generated attachments failed:', e.message); }
      // Fail closed: the draft's documents go with it or nothing goes. (Ed 2026-10-20.)
      if (!files || files.length !== generated.length) return res.status(502).json({ error: 'attachment_unavailable', message: `${files ? files.length : 0} of ${generated.length} attached document(s) could be loaded, so nothing was sent.`, sent: false });
      attachments = [...(attachments || []), ...files];
    }

    // Documents the operator picked to attach (any filed library doc).
    const attachDocIds = Array.isArray(req.body && req.body.attach_doc_ids) ? req.body.attach_doc_ids.filter(Boolean).slice(0, 6) : [];
    if (attachDocIds.length) {
      const { getDocAttachment } = require('../lib/email/doc_attachment');
      for (const did of attachDocIds) {
        let a = null;
        try { a = await getDocAttachment(did); } catch (e) { console.error('[email_triage] document attachment failed:', did, e.message); }
        if (!a || !a.attachment) return res.status(502).json({ error: 'attachment_unavailable', message: 'An attached document could not be loaded, so nothing was sent.', sent: false });
        // A filed ACC record that is a scan cannot be checked by the ACC send
        // guard (it may be a historical approval or denial), so it never rides
        // out on a reply. Readable ones are checked by the guard. (Ed 2026-10-29)
        if (a.category === 'arc_application') {
          const [f] = await require('../lib/acc/attachment_text').readAttachments([a.attachment]);
          if (!f || !f.readable) return res.status(409).json({ error: 'acc_decision_not_authorized', message: `Not sent: "${a.name}" is a scanned ACC record that cannot be checked, and it may be an approval or denial. Send ACC decisions from the ACC case.`, sent: false });
        }
        attachments = [...(attachments || []), a.attachment];
      }
    }

    // Files the operator drag-and-dropped from their computer (stashed via
    // /attach-upload). Pulled from storage and attached at send. (Ed 2026-08-01.)
    // Only files stashed by /attach-upload FOR THIS EMAIL ride along: the path must
    // be under its own email_outbound_attachments/<id>/ folder. Any other storage
    // path (another email's file, a library document, a signed tax return) is
    // refused rather than downloaded and mailed. (Ed 2026-10-19.)
    const stashPrefix = `email_outbound_attachments/${req.params.id}/`;
    const attachUploads = Array.isArray(req.body && req.body.attach_uploads) ? req.body.attach_uploads.filter((u) => u && u.storage_path).slice(0, 8) : [];
    const strayUpload = attachUploads.find((u) => { const p = String(u.storage_path); return !p.startsWith(stashPrefix) || p.includes('..') || p.includes('\\') || p.slice(stashPrefix.length).includes('/'); });
    if (strayUpload) return res.status(400).json({ error: 'invalid_attachment', detail: 'An attachment was not uploaded for this email. Nothing was sent; attach the file again.' });
    for (const u of attachUploads) {
      let buf = null;
      try {
        const { data: blob, error: dErr } = await supabase.storage.from('documents').download(u.storage_path);
        if (!dErr && blob) buf = Buffer.from(await blob.arrayBuffer());
        else console.error('[email_triage] attachment missing:', u.storage_path, dErr && dErr.message);
      } catch (e) { console.error('[email_triage] attachment error:', u.storage_path, e.message); }
      if (!buf) return res.status(502).json({ error: 'attachment_unavailable', message: `The attached file "${String(u.name || 'file')}" could not be loaded, so nothing was sent.`, sent: false });
      if (buf.length > 15 * 1024 * 1024) return res.status(413).json({ error: 'attachment_too_large', message: `"${String(u.name || 'file')}" is over 15 MB, so nothing was sent.`, sent: false });
      const upAtt = { '@odata.type': '#microsoft.graph.fileAttachment', name: String(u.name || 'attachment').slice(0, 150), contentType: u.mime || 'application/octet-stream', contentBytes: buf.toString('base64') };
      // A file from the operator's computer that cannot be read (a scan or an
      // image) cannot be checked by the ACC send guard, so it does not ride on
      // ACC mail: it could be a decision letter. Governing documents attached
      // from the library still go. (Ed 2026-10-29)
      const aboutAcc = (m && m.classification === 'acc_request')
        || require('../lib/acc/decision_authority').mentionsAcc([subject, sendBody, m && m.subject, upAtt.name].filter(Boolean).join(' '));
      if (aboutAcc) {
        const [f] = await require('../lib/acc/attachment_text').readAttachments([upAtt]);
        if (f && !f.readable) return res.status(409).json({ error: 'acc_decision_not_authorized', message: `Not sent: "${upAtt.name}" is a scan that cannot be checked, and this email is about an architectural application. Attach a readable copy, or attach governing documents from the document library. ACC decisions are sent from the ACC case.`, sent: false });
      }
      attachments = [...(attachments || []), upAtt];
    }

    // Quote the ORIGINAL message (and the prior thread) beneath the reply, so the
    // recipient — and anyone Cc'd (e.g. the community manager) — can see what this
    // is responding to. Shared send path, so every persona gets it. Best-effort:
    // quoting must never block a send. (Ed 2026-07-25.)
    let quotedHtml = '';
    try {
      const eq = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const fmtWhen = (d) => { try { return new Date(d).toLocaleString('en-US', { timeZone: 'America/Chicago' }); } catch (_) { return ''; } };
      const { stripQuoted } = require('../lib/email/forward_hygiene');
      // Full body of the message being replied to (Graph fetch if we only have the preview).
      let origBody = m.body_full || '';
      if (m.graph_id && m.mailbox && origBody.length < 4000) {
        try { const { fetchMessageText } = require('../lib/email/graph_attachments'); const t = await fetchMessageText(m.mailbox, m.graph_id); if (t && t.length > origBody.length) origBody = t; } catch (_) {}
      }
      origBody = stripQuoted(String(origBody || m.body_preview || '')).slice(0, 6000);
      // Render one email as its own readable block: a "From · when" header and a
      // body with real paragraph breaks (blank line -> new paragraph). Separate,
      // spaced blocks per message so a chain reads as distinct emails, not a wall.
      const fmtBody = (t) => {
        const paras = eq(String(t || '')).replace(/\r/g, '').split(/\n{2,}/);
        return paras.map((p) => `<p style="margin:0 0 8px;">${p.replace(/\n/g, '<br>')}</p>`).join('');
      };
      const msgBlock = (who, when, bodyText) => `<div style="margin:12px 0 0;padding:10px 12px;border-left:3px solid #e5e7eb;background:#fafbfc;border-radius:4px;">
        <div style="color:#8a97a6;font-size:12px;margin-bottom:6px;">${eq(who || '')}${when ? ' · ' + eq(when) : ''}</div>
        <div style="color:#454f5b;font-size:13px;line-height:1.55;">${fmtBody(bodyText)}</div>
      </div>`;
      // Earlier messages in the same conversation, newest first.
      let priorHtml = '';
      if (m.conversation_id) {
        try {
          const { data: td } = await supabase.from('email_messages')
            .select('direction, sender_name, sender_email, body_full, body_preview, received_at')
            .eq('conversation_id', m.conversation_id).neq('id', req.params.id)
            .order('received_at', { ascending: false }).limit(8);
          priorHtml = (td || []).map((x) => {
            const who = x.direction === 'outbound' ? 'Bedrock Association Management' : (x.sender_name || x.sender_email || '');
            const b = stripQuoted(String(x.body_full || x.body_preview || '')).slice(0, 4000);
            return msgBlock(who, fmtWhen(x.received_at), b);
          }).join('');
        } catch (_) {}
      }
      quotedHtml = `<div style="border-top:1px solid #e5e7eb;margin-top:22px;padding-top:10px;">
        <div style="color:#8a97a6;font-size:11px;text-transform:uppercase;letter-spacing:.04em;margin-bottom:2px;">Conversation history</div>
        ${msgBlock(m.sender_name || m.sender_email, fmtWhen(m.received_at), origBody)}${priorHtml}
      </div>`;
    } catch (_) { /* quoting best-effort — never block a send */ }

    let verifiedRecipients = null;
    // The atomic claim, right before Graph (shared with the Draft Queue): a simultaneous
    // or repeated Send for this email is refused, never sent twice.
    const claim = await ReplyGuard.claim(supabase, { inboundId: req.params.id, path: 'communications', actor: reviewed_by, retryAfterUncertain });
    if (!claim.ok) return res.status(claim.status).json({ error: claim.error, message: claim.message, needs_confirmation: claim.needs_confirmation || undefined, sent: false });
    let suppressed = null;   // the demo/outbound guard held it: nothing left, so the claim must not block a real reply
    try {
      if (threaded && graphSend.sameMailbox(fromMailbox, replyFrom)) {
        // Real threaded reply — Graph carries the actual Outlook quoted history and
        // sets the In-Reply-To/References headers, so the recipient sees ONE growing
        // thread instead of a fresh email each time (Melody Hess's ask, 2026-09-09).
        // Graph adds the quote, so we send just our body (no reconstructed block).
        const sent = await graphSend.sendReplyAs({ from: fromMailbox, sourceMailbox: m.mailbox, sourceGraphId: m.graph_id, to: recipient, cc: ccList || undefined, html, attachments });
        if (sent && sent.suppressed) suppressed = sent.reason || 'suppressed';
        sentMessageId = (sent && sent.internetMessageId) || null;
        if (sent && sent.recipients) verifiedRecipients = [...sent.recipients.to, ...sent.recipients.cc];
      } else {
        // No source message id, OR the message lives in another mailbox (shared inbox
        // answered by a persona): a fresh message from the persona's own mailbox.
        // Fallback: fresh message. The body already carries the inline quote
        // (inlineQuote), so do NOT also append the reconstructed history block —
        // that was the second copy. One history, from the inline quote.
        const sent = await graphSend.sendAs({ from: fromMailbox, to: recipient, cc: ccList || undefined, subject: subj, html, attachments });
        if (sent && sent.suppressed) suppressed = sent.reason || 'suppressed';
        sentMessageId = (sent && sent.internetMessageId) || null;
      }
    } catch (e) {
      await ReplyGuard.finish(supabase, { key: claim.key, token: claim.token, ok: false, err: e });
      throw e;
    }
    await ReplyGuard.finish(supabase, suppressed ? { key: claim.key, token: claim.token, ok: false, err: 'suppressed: ' + suppressed, uncertain: false } : { key: claim.key, token: claim.token, ok: true });
    const sentAtIso = new Date().toISOString(); // the moment the send returned

    // Mark the inbound handled + log the outbound reply on the record.
    await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: reviewed_by, reviewed_at: new Date().toISOString() }).eq('id', req.params.id);
    // This reply covered the homeowner's other recent emails — mark those
    // handled too, so sending once clears them all instead of leaving stragglers.
    let alsoHandle = Array.isArray(req.body && req.body.also_handle) ? req.body.also_handle.filter(Boolean).slice(0, 10) : [];
    // Never trust the client's list: only messages this server would itself propose as covered.
    if (alsoHandle.length) {
      const allowed = new Set((await findSiblingEmails({ id: req.params.id, ...m })).map((x) => x.id));
      alsoHandle = alsoHandle.filter((id) => allowed.has(id));
    }
    if (alsoHandle.length) {
      try { await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: `${reviewed_by} (covered by one reply)`, reviewed_at: new Date().toISOString() }).in('id', alsoHandle); } catch (_) {}
    }
    const { data: outRow } = await supabase.from('email_messages').insert({
      mailbox: fromMailbox, direction: 'outbound', sender_email: fromMailbox,
      sender_name: senderLabel, recipients: verifiedRecipients || [recipient, ...(ccList ? ccList.split(',').map((s) => s.trim()).filter(Boolean) : [])],
      subject: subj, body_preview: String(body).trim().slice(0, 2000),
      // Store the FULL sent text + thread it with the original + timestamp it, so
      // Claire's sent replies are visible and complete in trustEd — the entire
      // correspondence history lives here, not just in Outlook. (Ed 2026-07-25.)
      body_full: String(body).trim(),
      conversation_id: m.conversation_id || null,
      received_at: new Date().toISOString(),
      classification: 'outbound_reply', classification_confidence: 'high', ai_summary: `${senderLabel.split(' ')[0]} replied to ${recipient}${sentLanguage !== 'en' ? ` (sent in ${sentLanguage}; body stored in English)` : ''}`, persona,
      community_id: m.community_id, resolved_contact_id: m.resolved_contact_id, resolved_property_id: m.resolved_property_id, resolved_vendor_id: m.resolved_vendor_id,
      resolution_confidence: 'high', triage_status: 'handled', record_ownership: 'association_record', reviewed_by, reviewed_at: new Date().toISOString(),
      internet_message_id: sentMessageId,
      extracted: { approval: { approved_by: reviewed_by, approved_by_name: _approver.full_name || null, approved_at: new Date().toISOString(), agent: persona, mailbox: fromMailbox, message_id: sentMessageId, in_thread: !!(threaded && graphSend.sameMailbox(fromMailbox, replyFrom)), path: 'communications' } },
    }).select('id').maybeSingle();

    // Website inquiry answered (Ed 2026-12-05): the reply is the evidence; it is recorded on the inquiry and the
    // owner's objective closes (lib/team/website_inquiry_watch). Best-effort: Amanda's sweep finds it otherwise.
    if (outRow && outRow.id && m.extracted && m.extracted.website_inquiry && m.extracted.website_inquiry.verified) {
      try { await require('../lib/team/website_inquiry_watch').recordResponse(supabase, req.params.id, { kind: 'outbound_email', email_message_id: outRow.id, sent_at: sentAtIso, from: fromMailbox, internet_message_id: sentMessageId || null }, { by: reviewed_by || 'communications' }); }
      catch (e) { console.warn('[email_triage] website inquiry response not recorded (the sweep records it):', e.message); }
    }

    // Builder ARC (Ed 2026-11-25): a reply that carries information requests for
    // builder applications (extracted.builder_info_requests, the application ids)
    // records the actual send time on each one and discards Annie's per-lot
    // request drafts, so no duplicate goes out and each deadline clock moves.
    // Only a real send counts (never a suppressed / demo send). Best-effort; the
    // email is already sent.
    if (!suppressed && m.extracted && Array.isArray(m.extracted.builder_info_requests) && m.extracted.builder_info_requests.length) {
      try {
        const { recordInfoRequestSent } = require('../lib/builder_arc/tracking');
        const rec = await recordInfoRequestSent(supabase, m.extracted.builder_info_requests, { sent_at: sentAtIso, via: `the reply "${subj}" to ${recipient}`, message_ref: sentMessageId || (outRow && outRow.id) || null, sent_by: reviewed_by });
        console.log('[email_triage] builder info requests recorded:', JSON.stringify(rec));
      } catch (e) { console.warn('[email_triage] builder info request recording failed:', e.message); }
    }

    // Capture any commitment this reply made — or asked the other side for — as a
    // tracked follow-up, so "I'll schedule it" / "let me know what works" don't
    // die in the sent folder. Ours -> open task; theirs -> waiting, with a nudge
    // date so a quiet reply gets chased. Best-effort, never affects the send.
    // (Ed 2026-09-11: Kat's ACH-walkthrough offer to Melody had no follow-through.)
    try {
      const { captureCommitments } = require('../lib/email/commitment_capture');
      const cc = await captureCommitments(supabase, { body: String(body || ''), subject: subj, persona, recipient, sourceEmailId: outRow ? outRow.id : m.id });
      if (cc.created && cc.created.length) console.log(`[email_triage] captured ${cc.created.length} follow-up(s) from ${persona}'s reply`);
    } catch (e) { console.warn('[email_triage] commitment capture skipped:', e.message); }

    // Encode-Ed: capture Claire's original draft next to what was actually sent,
    // so her future drafts of this kind learn from the edit. Best-effort — never
    // affects the send. Single-teacher filtering happens at retrieval (edited_by).
    try {
      const { captureReplyEdit } = require('../lib/email/reply_learning');
      const authed = await getAuthedUser(req).catch(() => null);
      await captureReplyEdit(supabase, {
        inboundId: req.params.id,
        outboundId: outRow ? outRow.id : null,
        communityId: m.community_id,
        persona, classification: m.classification, subject: subj,
        originalDraft: original_draft || null,
        finalSent: String(body).trim(),
        editedBy: (authed && authed.email) || reviewed_by || null,
      });
    } catch (_) { /* learning capture must never break a send */ }
    // DRV: log Miranda's sent reply onto the enforcement case history.
    if (persona === 'miranda' && m.extracted && m.extracted.drv && m.extracted.drv.violation_id) {
      try {
        const { logDrvOutbound } = require('../lib/enforcement/drv_reply');
        await logDrvOutbound({ violationId: m.extracted.drv.violation_id, communityId: m.community_id, propertyId: m.resolved_property_id, contactId: m.resolved_contact_id, subject: subj, body: String(body).trim(), sentBy: reviewed_by });
      } catch (e) { console.warn('[email_triage] drv outbound log skipped:', e.message); }
    }
    // Promised follow-up (Ed 2026-07-27): if this reply said "I'll let Carlos
    // know", resolve Carlos from the forwarded chain and queue a draft note to
    // him — held in the Draft Queue for review. Closes the silent-fail where the
    // homeowner never hears. Best-effort; never affects the send.
    let followups = null;
    try {
      const { queuePromisedFollowups } = require('../lib/email/promised_followup');
      followups = await queuePromisedFollowups({ inbound: m, sentBody: String(body).trim(), persona, fromMailbox, communityName: commName });
    } catch (e) { console.warn('[email_triage] promised follow-up skipped:', e.message); }
    res.json({ sent: true, to: recipient, from: fromMailbox, persona, also_handled: alsoHandle.length, followups });
  } catch (err) {
    console.error('[email_triage] send failed:', err.message);
    // Nothing above marks the email handled or logs an outbound row until the
    // send succeeded, so a failure here leaves the thread exactly as it was.
    // A temporary mailbox state (e.g. Microsoft moving the mailbox) is a 503 the
    // screen can explain; it is never retried automatically.
    res.status(err && err.temporary ? 503 : 500).json({ error: safeErrorMessage(err), code: (err && err.code) || null, sent: false, retryable: !!(err && err.temporary) });
  }
});

// POST /:id/to-payables — Emma files an emailed bill into the AP queue (the
// same deduped intake as uploads/scans), marks the email handled, sends NO
// reply. The bill posts to the GL on approval in Payables.
router.post('/:id/to-payables', express.json(), async (req, res) => {
  try {
    const { data: m } = await supabase.from('email_messages')
      .select('id, mailbox, graph_id, subject, community_id, resolved_vendor_id, has_attachments, extracted, sender_name, sender_email, body_full, body_preview')
      .eq('id', req.params.id).maybeSingle();
    if (!m) return res.status(404).json({ error: 'not_found' });
    if (!m.graph_id || !m.has_attachments) {
      const { singleAmountCents } = require('../lib/accounting/record_vendor_payment');
      const cents = singleAmountCents((m.extracted && m.extracted.amounts) || []);
      return res.status(400).json({
        error: 'no_attachment',
        detail: 'No invoice document is attached to this email — the bill may be in the body, or the message was moved out of the mailbox.',
        can_stub: !!cents, amount_cents: cents || null, has_community: !!m.community_id,
      });
    }
    const { fetchAllAttachmentBuffers } = require('../lib/email/graph_attachments');
    const { autoIntake } = require('../lib/ap/intake');
    let pdfs = (await fetchAllAttachmentBuffers(m.mailbox, m.graph_id)).filter((f) => f.isPdf);
    // Live message unfetchable (its Graph id rotated when it was filed, or it was
    // moved/deleted)? Fall back to the copy we archived at ingest — email_attachments
    // in the `documents` bucket — so a bill captured weeks ago can still be filed
    // instead of dead-ending on a stale id. (Ed 2026-08-01 — the Strike case.)
    if (!pdfs.length) {
      try {
        const { data: arch } = await supabase.from('email_attachments').select('filename, storage_path, mime').eq('email_message_id', m.id);
        for (const a of (arch || [])) {
          if (!/pdf/i.test(a.mime || '') && !/\.pdf$/i.test(a.filename || '')) continue;
          const { data: blob, error: dErr } = await supabase.storage.from('documents').download(a.storage_path);
          if (dErr || !blob) continue;
          pdfs.push({ filename: a.filename || 'invoice.pdf', buffer: Buffer.from(await blob.arrayBuffer()), contentType: 'application/pdf', isPdf: true });
        }
      } catch (e) { console.warn('[email_triage] archived-PDF fallback skipped:', e.message); }
    }
    if (!pdfs.length) {
      // No fetchable PDF — either the invoice was in the email body / an image,
      // or the forwarded message was moved out of the mailbox (Graph 404) so its
      // attachments can't be pulled anymore. Don't dead-end a real bill: if there
      // is a clear amount, tell the UI it can file a reviewed PLACEHOLDER to
      // Payables (the /add-to-payables stub) so the bill still reaches the
      // approval queue. (Ed 2026-08-01 — Strike Electrical Invoice 4654, $720.)
      const { singleAmountCents } = require('../lib/accounting/record_vendor_payment');
      const cents = singleAmountCents((m.extracted && m.extracted.amounts) || []);
      return res.status(400).json({
        error: 'no_pdf',
        detail: 'Couldn\'t pull an invoice PDF from this email — it may have been the bill in the body rather than a PDF, or the forwarded message was moved out of the mailbox.',
        can_stub: !!cents,
        amount_cents: cents || null,
        has_community: !!m.community_id,
      });
    }
    let loaded = 0, dup = 0, exceptioned = 0; const held = [];
    for (const pdf of pdfs) {
      const out = await autoIntake({ buffer: pdf.buffer, filename: pdf.filename, intakeMethod: 'email', sourceRef: `email:${m.graph_id}`, communityId: m.community_id || null, vendorIdHint: m.resolved_vendor_id || null, achHintText: m.subject || '', staffNote: m.body_full || m.body_preview || '', staffSenderEmail: m.sender_email || '', emailSubject: m.subject || '', receivedAt: m.received_at || null });
      if (out && out.outcome === 'loaded') loaded += 1;
      else if (out && (out.outcome === 'held_suspected_duplicate' || out.outcome === 'blocked_duplicate')) dup += 1;
      else if (out && out.outcome === 'needs_review') {
        // Held (e.g. a reimbursement needing its account): it goes to the Payables
        // exceptions list with its PDF, never silently "handled". (Issue #3.)
        const { recordException } = require('../lib/ap/intake_exceptions');
        const r = await recordException({ emailMessageId: m.id, sourceRef: `email:${m.graph_id}`, reason: out.reason, extracted: out.extracted || {}, storagePath: out.storage_path, sha256: out.sha256, communityId: m.community_id || null, suggestedVendorId: out.suggested_vendor_id || null });
        if (r.ok) { exceptioned += 1; held.push(out.reason); }
      }
    }
    if (!loaded && !dup && !exceptioned) {
      return res.status(422).json({ error: 'not_loaded', detail: 'Nothing in this email could be loaded or held for review; it stays in the inbox.' });
    }
    // Teach the map so the next bill on this account/vendor auto-routes.
    if (m.community_id) {
      try {
        const { learnMapping } = require('../lib/ap/vendor_community');
        await learnMapping({ accountNumber: (m.extracted && m.extracted.account_number) || null, vendorId: m.resolved_vendor_id || null, vendorName: m.sender_name || null, communityId: m.community_id });
      } catch (e) { console.warn('[email_triage] learn (payables) skipped:', e.message); }
    }
    await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: (req.body || {}).reviewed_by || 'staff', reviewed_at: new Date().toISOString() }).eq('id', m.id);
    res.json({ ok: true, loaded, duplicates: dup, held_for_review: exceptioned, held_reasons: held });
  } catch (err) { console.error('[email_triage] to-payables failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /:id/to-acc — file an emailed ACC/ARC application into the ACC review
// queue (the SAME engine + acc_decisions queue as a web submission). The manual
// counterpart to the auto-intake at ingest, for the case that auto-intake can't
// catch: a staffer FORWARDS a homeowner's application (reads as 'internal', so
// the classifier-gated auto-intake skips it — Ed 2026-07-27, Martha's Still
// Creek ACC form). Self-serve resilience: staff file it in one click instead of
// escalating. Idempotent (intake_source_ref); the intake self-validates and
// HOLDS the decision for human review.
router.post('/:id/to-acc', express.json(), async (req, res) => {
  try {
    const { data: m } = await supabase.from('email_messages')
      .select('id, mailbox, graph_id, subject, sender_email, sender_name, body_full, body_preview, classification, community_id, resolved_property_id, resolved_contact_id, has_attachments, extracted')
      .eq('id', req.params.id).maybeSingle();
    if (!m) return res.status(404).json({ error: 'not_found' });
    if (!m.graph_id) return res.status(400).json({ error: 'no_graph_id', detail: 'The original email is no longer fetchable. Ask the homeowner (or forwarder) to resend it.' });
    // allowBodyOnly: staff asserted this IS an application, so file it even with
    // no attachment — the engine reads the message body. (Ed 2026-07-27.)
    const { intakeApplicationFromEmail } = require('../lib/applications/email_intake');
    const out = await intakeApplicationFromEmail({ email: m, extracted: m.extracted || {}, communityId: m.community_id || null, allowBodyOnly: true });
    await require('../lib/acc/intake_exceptions').recordIntakeOutcome(supabase, m.id, out);
    const st = out && out.status;
    if (st === 'created' || st === 'attached' || st === 'supplement' || out.queued) {
      await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: (req.body || {}).reviewed_by || 'staff', reviewed_at: new Date().toISOString() }).eq('id', m.id);
      return res.json({ ok: true, status: st || 'created', id: out.id || null, detail: st === 'supplement' ? `Filed as supplemental evidence on ${out.reference || 'the decided application'}.` : st === 'attached' ? 'Added to the existing open application for this homeowner.' : 'Filed to the ACC review queue as pending review.' });
    }
    // Self-diagnosing failure — say exactly why it couldn't file, so staff can fix it.
    const why = {
      no_attachments: 'No form/photo was attached to this email.',
      no_address: 'Could not determine the property address from the form, body, or sender. Confirm the homeowner, then retry.',
      no_community: 'Could not resolve which community this belongs to.',
      no_arc_service: 'This community has no ACC/ARC service configured, so applications can’t be queued for it.',
      decided_case: (out && out.detail) || 'It is about an application that was already decided and could not be filed on it.',
      no_graph_id: 'The original email is no longer fetchable (it was filed and rotated). Ask the homeowner (or the forwarder) to resend it.',
      engine_not_ready: 'The ACC decision engine is not available right now — try again shortly.',
    };
    return res.status(422).json({ error: st || 'not_filed', detail: why[st] || 'Could not file this to the ACC queue.', community_id: out && out.community_id });
  } catch (err) { console.error('[email_triage] to-acc failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /:id/add-to-payables — create an AP invoice STUB from a vendor's past-due
// notice that has NO PDF attached (the Aegis case: "invoice #9330, $204.59, 14
// days past due"). We don't have the invoice document, so this is a placeholder
// that lands in the Payables queue flagged needs_review + urgent, so the bill
// isn't missed and can be escalated — the approver attaches/verifies the real
// invoice before it's ever paid. For an email WITH a PDF bill, use to-payables.
router.post('/:id/add-to-payables', express.json(), async (req, res) => {
  try {
    const { data: m } = await supabase.from('email_messages')
      .select('id, graph_id, subject, ai_summary, body_preview, sender_name, community_id, resolved_vendor_id, extracted, received_at')
      .eq('id', req.params.id).maybeSingle();
    if (!m) return res.status(404).json({ error: 'not_found' });
    if (!m.community_id) return res.status(400).json({ error: 'no_community', detail: 'Link this email to a community first — a payable has to belong to the right association.' });
    { const own = await require('../lib/accounting/ownership').accountingStatusFor(supabase, m.community_id);
      if (!own.enabled) return res.status(409).json({ error: 'financials_not_enabled', code: own.code, detail: own.reason }); }

    const ex = m.extracted || {};
    const { singleAmountCents } = require('../lib/accounting/record_vendor_payment');
    const cents = (req.body && +req.body.amount_cents > 0) ? Math.round(+req.body.amount_cents) : singleAmountCents(ex.amounts || []);
    if (!cents) return res.status(400).json({ error: 'no_amount', detail: 'Couldn\'t read a single amount from the notice — add it in Payables directly.' });

    // Resolve the vendor: the email's resolved vendor, else by name in this
    // community, else by name anywhere. Never guess — a payable needs a real vendor.
    let vendorId = m.resolved_vendor_id || null;
    if (!vendorId) {
      const name = ex.vendor_name || m.sender_name || '';
      if (name) {
        let { data: v } = await supabase.from('vendors').select('id').eq('community_id', m.community_id).ilike('name', `%${name}%`).limit(1);
        if (!v || !v.length) ({ data: v } = await supabase.from('vendors').select('id').ilike('name', `%${name}%`).limit(1));
        vendorId = v && v.length ? v[0].id : null;
      }
    }
    if (!vendorId) return res.status(400).json({ error: 'no_vendor', detail: 'Couldn\'t match this to a vendor on file — add the vendor first, then file the bill.' });

    // invoice_date is NOT NULL. Best available: back-date by the stated days-past-
    // due if the notice gives it, else the email date.
    const { parseDaysPastDue, recordFollowUpOutcome } = require('../lib/ap/followup');
    const days = parseDaysPastDue(`${m.subject || ''}\n${m.ai_summary || ''}\n${m.body_preview || ''}`);
    const recv = String(m.received_at || new Date().toISOString()).slice(0, 10);
    const invDate = days != null ? new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) : recv;
    const invNo = ex.account_number ? String(ex.account_number).slice(0, 60) : null;

    const row = {
      community_id: m.community_id, vendor_id: vendorId,
      vendor_invoice_number: invNo, invoice_date: invDate,
      subtotal_cents: cents, total_cents: cents, status: 'awaiting_approval',
      source_filename: `Emma inbox — ${String(m.sender_name || ex.vendor_name || 'vendor').slice(0, 60)} past-due notice`,
      needs_review: true, account_number: invNo,
      notes: `Created from Emma's inbox from a vendor past-due notice${days != null ? ` (${days} days past due)` : ''}. NO invoice document on file — verify the amount and attach the real invoice before approval.`,
    };
    let { data, error } = await supabase.from('ap_invoices').insert(row).select('id').single();
    // Graceful degrade if newer columns (needs_review / account_number) aren't applied.
    if (error && /needs_review|account_number|column .* does not exist/i.test(String(error.message || ''))) {
      delete row.needs_review; delete row.account_number;
      ({ data, error } = await supabase.from('ap_invoices').insert(row).select('id').single());
    }
    if (error) {
      if (String(error.message || '').toLowerCase().includes('duplicate') || error.code === '23505') {
        // Already in Payables — mark the email handled and say so, don't error.
        await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: (req.body || {}).reviewed_by || 'staff', reviewed_at: new Date().toISOString() }).eq('id', m.id);
        return res.json({ ok: true, already_in_payables: true });
      }
      throw error;
    }

    // Learn the account/vendor -> community map + log the follow-up outcome.
    try {
      const { learnMapping } = require('../lib/ap/vendor_community');
      await learnMapping({ accountNumber: invNo, vendorId, vendorName: ex.vendor_name || m.sender_name || null, communityId: m.community_id });
    } catch (e) { console.warn('[email_triage] learn (add-payable) skipped:', e.message); }
    try { await recordFollowUpOutcome(supabase, { emailId: m.id, communityId: m.community_id, vendorId, accountNumber: invNo, invoiceId: data.id, status: 'not_on_file', action: 'added_to_payables' }); } catch (_) {}

    await supabase.from('email_messages').update({ triage_status: 'handled', priority: 'high', reviewed_by: (req.body || {}).reviewed_by || 'staff', reviewed_at: new Date().toISOString() }).eq('id', m.id);
    res.json({ ok: true, invoice_id: data.id, urgent: true });
  } catch (err) { console.error('[email_triage] add-to-payables failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /:id/to-gl — Emma records an already-handled payment (e.g. an auto-pay
// confirmation) straight to the GL: Dr the classified expense / Cr 1000
// Operating Cash, flagged needs_review for month-end. NO reply is sent. Guarded
// hard — bails (never posts) unless community + a single clear amount + a
// confident expense account are all present, so it can't corrupt the books.
router.post('/:id/to-gl', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    const { data: m } = await supabase.from('email_messages')
      .select('id, graph_id, subject, sender_name, ai_summary, body_full, body_preview, community_id, resolved_vendor_id, extracted, received_at')
      .eq('id', req.params.id).maybeSingle();
    if (!m) return res.status(404).json({ error: 'not_found' });
    // Community: the email's link if it has one, else the one supplied with a
    // manual entry. Autopay / auto-draft notices arrive as internal forwards with
    // NO resolved community and NO PDF (Martha's NRG "auto draft" for Still Creek
    // Ranch — the amount lives only in the draft narrative), so Emma's queue has
    // to let the operator name the community + amount by hand and still post it.
    // Persist the community so the entry, the audit trail, and future
    // account/community auto-routing (learnMapping below) all agree. (Ed 2026-08-01.)
    const communityId = m.community_id || (b.community_id ? String(b.community_id) : null);
    if (!communityId) return res.status(400).json({ error: 'no_community', detail: 'Pick the community this bill belongs to — the entry has to post to the right association books.' });
    if (!m.community_id) { m.community_id = communityId; try { await supabase.from('email_messages').update({ community_id: communityId }).eq('id', m.id); } catch (_) {} }

    const { recordVendorPaymentToGL, singleAmountCents } = require('../lib/accounting/record_vendor_payment');
    let cents = (b.amount_cents && Number.isInteger(+b.amount_cents) && +b.amount_cents > 0) ? +b.amount_cents : singleAmountCents(m.extracted && m.extracted.amounts);
    if (!cents) return res.status(400).json({ error: 'ambiguous_amount', detail: 'Enter the bill amount — the email doesn\'t state it as a single clear figure to post.' });
    // A utility bill under a known alias codes to that alias's account: a North
    // Mission Glen MUD auto-pay -> Eaglewood 5120 Water, no history needed. This
    // is why the registry carries the GL account, not just the community. The
    // classifier can't map "First Billing Services" to water. (Ed 2026-07-16.)
    let glAccountId = b.gl_account_id || (await aliasGlAccount(m));
    const desc = `Emma: ${String(m.subject || m.sender_name || 'Vendor payment').slice(0, 110)}`;
    const out = await recordVendorPaymentToGL({
      allowDuplicate: !!b.confirm_duplicate,
      communityId: m.community_id, amountCents: cents, glAccountId,
      vendorId: m.resolved_vendor_id || null, vendorName: m.sender_name || null, description: desc,
      postingDate: String(m.received_at || new Date().toISOString()).slice(0, 10), sourceRef: `email:${m.graph_id || m.id}`,
      notes: `Recorded from Emma's inbox (${m.sender_name || 'vendor'}). Flagged for month-end review.`,
    });
    if (out.error === 'open_payable') {
      const b = (out.invoices || [])[0] || {};
      return res.status(409).json({
        error: 'open_payable', invoices: out.invoices,
        detail: `This payment matches an open bill in Payables (${(b.vendors && b.vendors.name) || 'vendor'}${b.vendor_invoice_number ? ' #' + b.vendor_invoice_number : ''}, $${(cents / 100).toFixed(2)}). Record it on that bill with Mark paid (ACH) so the bill clears. Posting it here would count the expense twice.`,
      });
    }
    if (out.error === 'paid_in_payables') {
      const p = (out.payments || [])[0] || {};
      return res.status(409).json({
        error: 'paid_in_payables', payments: out.payments, invoices: out.invoices,
        detail: `This payment is already recorded in Payables (${(p.vendors && p.vendors.name) || 'a vendor'}, ${p.payment_method || 'payment'} on ${p.payment_date || 'a nearby date'}, $${(cents / 100).toFixed(2)}). Posting it here would count the expense twice. Check it in Payables; nothing was posted.`,
      });
    }
    if (out.error === 'suspected_duplicate') {
      const when = out.existing && out.existing.posting_date ? out.existing.posting_date : 'recently';
      return res.status(409).json({
        error: 'suspected_duplicate',
        detail: `A payment of $${(cents / 100).toFixed(2)} to this account was already recorded on ${when}. Utility auto-pays send two notifications for one payment, so this is likely the same one. Record it again anyway?`,
        existing: out.existing,
      });
    }
    if (out.error) {
      const detail = out.error === 'no_account' ? 'Couldn\'t confidently pick an expense account. Record it in Accounting so it\'s coded right.'
        : out.error === 'no_cash' ? 'No 1000 Operating Cash account on this community\'s chart.'
        : out.error === 'period_closed' ? 'That accounting period is closed. Record it in the current period from Accounting.'
        : out.error === 'before_gl_cutover' ? 'This payment is dated before this community\'s books moved to Trusted. That period was converted and is already accounted for, so it was not posted.'
        : 'Could not record to the GL.';
      return res.status(400).json({ error: out.error, detail });
    }
    // Teach the map: this vendor + account number -> this community + GL account,
    // so the next identical bill records itself.
    try {
      const { learnMapping } = require('../lib/ap/vendor_community');
      const admin = await getAuthedUser(req);
      await learnMapping({ accountNumber: (m.extracted && m.extracted.account_number) || null, vendorId: m.resolved_vendor_id || null, vendorName: m.sender_name || null, communityId: m.community_id, glAccountId: out.gl_account_id, taughtByUserId: admin && admin.user ? admin.user.id : null, taughtByName: admin ? admin.full_name : null });
    } catch (e) { console.warn('[email_triage] learn mapping skipped:', e.message); }
    await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: b.reviewed_by || 'staff', reviewed_at: new Date().toISOString() }).eq('id', m.id);
    if (out.linked) return res.json({ ok: true, amount_cents: cents, linked_ap_payment_id: out.ap_payment_id, posted: false, detail: 'Already recorded in Payables; linked to that payment, nothing posted.' });
    res.json({ ok: true, amount_cents: cents, needs_review: true });
  } catch (err) { console.error('[email_triage] to-gl failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /vendor-process — BULK. Run every selected (or all active) vendor email
// through the classifier and route it, so Emma's inbox flows into payables in
// one pass instead of one manual link at a time:
//   already_paid  -> record Dr expense / Cr cash (needs_review, reversible), and
//                    flag the vendor auto_pay_ach so it reads "historically ACH".
//   payable + PDF -> load to payables (autoIntake, deduped).
//   otherwise     -> left in the inbox with a SPECIFIC reason (no community, no
//                    amount, no PDF, or not a bill). Nothing posts on a guess.
// Returns a per-email result so staff see exactly what happened. (Ed 2026-07-14.)
router.post('/vendor-process', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    const ids = Array.isArray(b.ids) ? b.ids.filter(Boolean) : null;
    let q = supabase.from('email_messages')
      .select('id, mailbox, graph_id, subject, ai_summary, body_full, body_preview, community_id, resolved_vendor_id, sender_name, sender_email, has_attachments, extracted, classification, triage_status, received_at')
      .eq('persona', 'emma');
    if (ids && ids.length) q = q.in('id', ids);
    else q = q.in('triage_status', ['new', 'needs_review']).in('classification', ['vendor_financial', 'vendor_general']);
    const { data: msgs } = await q.limit(200);

    const { classifyBill } = require('../lib/ap/email_bill_classifier');
    const { recordVendorPaymentToGL, singleAmountCents } = require('../lib/accounting/record_vendor_payment');
    const { autoIntake } = require('../lib/ap/intake');
    const glErrDetail = (e) => e === 'no_account' ? 'couldn\'t confidently pick an expense account'
      : e === 'no_cash' ? 'no Operating Cash account on this chart'
      : e === 'period_closed' ? 'that accounting period is closed'
      : e === 'paid_in_payables' ? 'already recorded in Payables; check it there (nothing posted)'
      : e === 'open_payable' ? 'pays an open bill in Payables; Mark paid (ACH) on that bill'
      : 'could not record to the GL';
    const now = new Date().toISOString();
    const results = [];

    for (const m of (msgs || [])) {
      const label = String(m.subject || m.sender_name || '(no subject)').slice(0, 70);
      const cls = classifyBill({ subject: m.subject || '', bodyText: m.body_full || m.ai_summary || '', hasPdf: !!m.has_attachments, extracted: m.extracted });
      try {
        if (cls.disposition === 'already_paid') {
          if (!m.community_id) { results.push({ id: m.id, label, action: 'needs_manual', disposition: cls.disposition, method: cls.method, reason: 'autopay confirmation — no community linked yet' }); continue; }
          const cents = singleAmountCents(m.extracted && m.extracted.amounts);
          if (!cents) { results.push({ id: m.id, label, action: 'needs_manual', disposition: cls.disposition, method: cls.method, reason: 'autopay confirmation — amount is ambiguous' }); continue; }
          const glAccountId = await aliasGlAccount(m); // water/utility district -> its GL account, same as the single button
          const out = await recordVendorPaymentToGL({
            communityId: m.community_id, amountCents: cents, glAccountId,
            vendorId: m.resolved_vendor_id || null, vendorName: m.sender_name || null,
            description: `Emma: ${label}`, postingDate: String(m.received_at || now).slice(0, 10),
            sourceRef: `email:${m.graph_id || m.id}`, notes: `Autopay (${cls.method}) recorded from Emma's inbox. Flagged for month-end review.`,
          });
          if (out.error) { results.push({ id: m.id, label, action: 'needs_manual', disposition: cls.disposition, method: cls.method, reason: glErrDetail(out.error) }); continue; }
          if (m.resolved_vendor_id) { try { await supabase.from('vendors').update({ auto_pay_ach: true }).eq('id', m.resolved_vendor_id); } catch (_) { /* flag is best-effort */ } }
          await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: b.reviewed_by || 'emma-bulk', reviewed_at: now }).eq('id', m.id);
          results.push(out.linked ? { id: m.id, label, action: 'linked_to_payables', method: cls.method, amount_cents: cents, ap_payment_id: out.ap_payment_id }
            : { id: m.id, label, action: 'recorded_paid', method: cls.method, amount_cents: cents });
        } else if (cls.disposition === 'payable') {
          if (!m.has_attachments || !m.graph_id) { results.push({ id: m.id, label, action: 'needs_manual', disposition: cls.disposition, method: cls.method, reason: 'reads as a payable but has no attached bill to load' }); continue; }
          // Pick the ONE invoice PDF (metadata-first: don't download 24 jobsite
          // photos; skip the W9/ACH forms attached alongside the bill).
          const { fetchInvoicePdf } = require('../lib/email/graph_attachments');
          const picked = await fetchInvoicePdf(m.mailbox, m.graph_id, { hintNumber: (m.extracted && m.extracted.account_number) || null });
          if (picked.status === 'stale') { results.push({ id: m.id, label, action: 'needs_manual', disposition: cls.disposition, method: cls.method, reason: 'the email was filed since it arrived — click Pull inbox, then try again' }); continue; }
          if (picked.status !== 'ok') { results.push({ id: m.id, label, action: 'needs_manual', disposition: cls.disposition, method: cls.method, reason: 'no invoice PDF found in the attachments (bill may be in the email body)' }); continue; }
          const emailCommunityHint = [m.subject || '', (m.extracted && m.extracted.community_hint) || '', ((m.extracted && m.extracted.addresses) || []).join(' ')].join(' ').trim();
          const out = await autoIntake({ buffer: picked.buffer, filename: picked.filename, intakeMethod: 'email', sourceRef: `email:${m.graph_id}`, communityId: m.community_id || null, vendorIdHint: m.resolved_vendor_id || null, achHintText: m.subject || '', communityHint: emailCommunityHint, staffNote: m.body_full || m.body_preview || '', staffSenderEmail: m.sender_email || '', receivedAt: m.received_at || null });
          const oc = out && out.outcome;
          if (oc === 'loaded' || oc === 'held_suspected_duplicate') {
            await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: b.reviewed_by || 'emma-bulk', reviewed_at: now }).eq('id', m.id);
            results.push({ id: m.id, label, action: 'loaded_payable', loaded: oc === 'loaded' ? 1 : 0, duplicates: oc === 'held_suspected_duplicate' ? 1 : 0 });
          } else if (oc === 'blocked_duplicate') {
            await supabase.from('email_messages').update({ triage_status: 'handled', reviewed_by: b.reviewed_by || 'emma-bulk', reviewed_at: now }).eq('id', m.id);
            results.push({ id: m.id, label, action: 'loaded_payable', loaded: 0, duplicates: 1, note: 'already in Payables' });
          } else {
            // Surface the SPECIFIC blocker autoIntake reported, not a catch-all.
            const rmap = {
              not_an_invoice: 'the attached PDF doesn\'t read as an invoice (photo, W9, or the bill is in the email body)',
              'no invoice total': 'couldn\'t read a dollar total on the invoice PDF',
              'no invoice date': 'no invoice date on the bill',
              'vendor not matched': 'vendor isn\'t in your directory yet',
              'association not matched': 'couldn\'t tell which community this bill is for',
              'missing vendor or community': 'missing a vendor or community match',
            };
            const why = rmap[out && out.reason] || rmap[oc] || (out && out.reason) || 'couldn\'t auto-load from the bill';
            results.push({ id: m.id, label, action: 'needs_manual', disposition: cls.disposition, method: cls.method, reason: why });
          }
        } else {
          results.push({ id: m.id, label, action: 'skipped_review', reason: cls.reason });
        }
      } catch (e) { results.push({ id: m.id, label, action: 'error', reason: e.message }); }
    }
    const summary = results.reduce((a, r) => { a[r.action] = (a[r.action] || 0) + 1; return a; }, {});
    res.json({ ok: true, processed: results.length, summary, results });
  } catch (err) { console.error('[email_triage] vendor-process failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /pull — ADMIN ONLY. On-demand "pull now": ingest current mail from both
// info@ and claire@ (replies to Claire), draft every reply for review. Manual
// by design — Ed reviews everything, so a button he presses beats a silent
// auto-feed he might miss. Idempotent (delete-then-insert by message id), so
// pressing it repeatedly is safe.
router.post('/pull', express.json(), async (req, res) => {
  try {
    if (!graphIngest.isConfigured()) return res.status(400).json({ error: 'graph_not_connected', detail: 'Outlook ingest needs the Azure app (Mail.Read) + GRAPH_TENANT_ID / GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET.' });
    // Pull EVERY AI inbox from the one canonical list (graphSend.TEAM_INGEST_MAILBOXES),
    // union'd with any env override. The list used to be hand-maintained right here
    // and had silently dropped darby@ and phoebe@ — so replies to those inboxes were
    // never ingested and never owned (the same failure that hid Noreen's reply to
    // Claire). Deriving from the shared list means a new teammate can't be forgotten.
    const extra = (process.env.EMAIL_INGEST_MAILBOX || '').split(',').map((m) => m.trim()).filter(Boolean);
    const mailboxes = [...new Set([...graphSend.TEAM_INGEST_MAILBOXES, ...extra])];
    const days = Math.min(60, parseInt((req.body || {}).days, 10) || 14);
    const sinceISO = new Date(Date.now() - days * 864e5).toISOString();
    const results = {}; let kept = 0, drafted = 0, invoicesLoaded = 0, filed = 0, failed = 0;
    // Mailboxes are independent — pull them at the same time instead of waiting
    // for each to finish before starting the next.
    await Promise.all(mailboxes.map(async (mbx) => {
      try {
        const s = await graphIngest.ingestMailbox(mbx, { sinceISO, light: false, onlyLinked: false, max: 500 });
        results[mbx] = s; kept += s.kept || 0; invoicesLoaded += s.invoices_loaded || 0; filed += s.filed || 0; failed += s.failed || 0;
      } catch (e) { results[mbx] = { error: e.message }; }
    }));
    // Also refresh Tessa's owner-only inbox (ea_inbox). Its 15-min scheduler poll
    // can drift silently — it was two weeks behind while the general inbox stayed
    // current, because that one has a button Ed presses and Tessa's didn't (Ed
    // 2026-09-11: Johnny's signed NDA + Tiffany's replies never surfaced). Pin it
    // to the pull that demonstrably runs. Best-effort — never blocks the pull.
    let tessa_pulled = 0;
    try {
      const { pollTessaInbox, isConfigured } = require('../lib/ea/tessa_inbox');
      if (isConfigured()) { const tp = await pollTessaInbox({ max: 40, mode: 'tessa' }); tessa_pulled = (tp && tp.drafted) || 0; }
    } catch (e) { console.warn('[email_triage] tessa poll on pull skipped:', e.message); }
    // Count fresh drafts awaiting review (non-spam/internal inbound with a draft)
    try {
      const { count } = await supabase.from('email_messages').select('id', { count: 'exact', head: true })
        .eq('direction', 'inbound').eq('triage_status', 'needs_review').not('extracted->draft', 'is', null);
      drafted = count || 0;
    } catch (_) {}
    res.json({ ok: true, since: sinceISO, mailboxes, kept, failed, drafts_waiting: drafted, tessa_pulled, invoices_loaded: invoicesLoaded, filed, results });
  } catch (err) {
    console.error('[email_triage] pull failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /proofread { body } — the spelling check that used to run inside Send, now run
// BEFORE approval: returns the corrected text for the person to see; sends nothing.
// The Approve & send buttons call it first and only send text that came back unchanged.
router.post('/proofread', express.json({ limit: '256kb' }), async (req, res) => {
  const body = String((req.body && req.body.body) || '');
  try {
    const { proofreadEmailBody } = require('../lib/email/proofread');
    const out = await proofreadEmailBody(body);
    const text = out && typeof out.text === 'string' ? out.text : body;
    res.json({ text, changed: text !== body });
  } catch (e) {
    console.warn('[email_triage] proofread failed:', e.message);
    res.json({ text: body, changed: false, unavailable: true });
  }
});

// POST /compose — ADMIN ONLY (Ed). Compose and send a fresh email as Claire
// straight from trustEd (not a reply to an inbound). Branded HTML + logo +
// honest-AI signature, sent from claire@, logged as association-record
// correspondence (and linked to the homeowner when the address matches).
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function parseAddrs(v) {
  return String(v || '').split(/[,;]/).map((s) => s.trim()).filter((s) => EMAIL_RE.test(s));
}

router.post('/compose', express.json(), async (req, res) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return; // 403 already sent
    const { to, cc, subject, body: _rawBody, community_name, persona } = req.body || {};
    let body = String(_rawBody == null ? '' : _rawBody);
    const P = ['emma', 'annie', 'miranda', 'paige', 'kat', 'amanda'].includes(String(persona || '').toLowerCase()) ? String(persona).toLowerCase() : 'claire';
    // START A HOMEOWNER PORTAL CONVERSATION (Ed 2026-12-04: "Staff and AI employees must be able to initiate
    // communications as well as respond to homeowners."): channel 'portal' + property_id opens the conversation
    // with the lot's owner of record and posts the first message; the homeowner is emailed from the chosen
    // teammate's mailbox (full text when routine, a sign-in notice when sensitive). No recipient address is typed.
    if ((req.body || {}).channel === 'portal') {
      const propertyId = (req.body || {}).property_id;
      if (!propertyId) return res.status(400).json({ error: 'property_required', detail: 'Choose the home this conversation is about.' });
      if (!body.trim()) return res.status(400).json({ error: 'body_required' });
      const { data: prop, error: pErr } = await supabase.from('properties').select('id, community_id').eq('id', propertyId).maybeSingle();
      if (pErr) throw pErr;
      if (!prop) return res.status(404).json({ error: 'property_not_found' });
      // Release gate (Ed 2026-12-04, lib/comms/release): not for a real association until Ed releases two-way messaging.
      if (!(await require('../lib/comms/release').released(prop.community_id)).released) return res.status(409).json({ error: 'not_released', detail: 'Portal conversations are not released for this association yet. Nothing was sent.' });
      const T = require('../lib/comms/threads');
      const t = await T.ensureThread(supabase, { community_id: prop.community_id, property_id: prop.id, contact_id: (req.body || {}).contact_id || null, subject: (subject && String(subject).trim()) || 'A message from Bedrock', assigned_persona: P });
      if (!t.id) return res.status(409).json({ error: t.reason, detail: t.reason === 'former_client' ? `${t.detail || 'Bedrock no longer manages this association.'} Nothing was sent.` : 'There is no owner on file for this home, so a portal conversation cannot be started. Nothing was sent.' });
      const r = await T.postToThread(supabase, { thread_id: t.id, author: { staff: { id: admin.user && admin.user.id, email: admin.email, name: admin.full_name || admin.email } }, body: body.trim(), provenance: 'staff' });
      return res.json({ ok: true, sent: true, channel: 'portal', thread_id: t.id, message_id: r.message_id, notification: r.notification });
    }
    const asEmma = P === 'emma';
    const toList = parseAddrs(to);
    const ccList = parseAddrs(cc);
    if (toList.length === 0) return res.status(400).json({ error: 'to_required', detail: 'Enter at least one valid recipient email.' });
    if (!body.trim()) return res.status(400).json({ error: 'body_required' });
    // Proofread the operator's copy (spelling/typos only) before sending; leaves
    // any forwarded/quoted history untouched. Fail-safe. (Ed 2026-07-26.)
    // Sent exactly as approved: spelling is checked before approval (POST /proofread), never during the send.
    if (!graphSend.isConfigured()) return res.status(400).json({ error: 'claire_not_connected', detail: 'AI-team email send is not wired yet — the Azure app (Mail.Send) + GRAPH_TENANT_ID / GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET must be set.' });

    const subj = (subject && String(subject).trim()) ? String(subject).trim() : '(no subject)';

    // Homeowner linkage only makes sense for Claire (front office). Emma's
    // recipients are vendors, so we don't file her mail onto a homeowner record.
    let resolved_contact_id = null, resolved_property_id = null, community_id = null, commName = community_name || '';
    if (!asEmma) {
      // Place this on the right homeowner for the record (best-effort, keyed on
      // the FIRST recipient — the primary addressee).
      try {
        const { data: c } = await supabase.from('contacts').select('id').or(`primary_email.ilike.${toList[0]},secondary_email.ilike.${toList[0]}`).limit(1);
        if (c && c[0]) {
          resolved_contact_id = c[0].id;
          const { data: o } = await supabase.from('property_ownerships').select('property_id, properties(community_id, communities:community_id(name))').eq('contact_id', resolved_contact_id).is('end_date', null).limit(1);
          if (o && o[0]) { resolved_property_id = o[0].property_id; if (o[0].properties) { community_id = o[0].properties.community_id; if (!commName && o[0].properties.communities) commName = o[0].properties.communities.name; } }
        }
      } catch (_) { /* non-fatal — send anyway, just less linkage */ }
    }

    // If this compose is answering something, it is a reply and carries the
    // thread. /compose accepts source_email_id, so it is not always a fresh
    // message, and the version of this that skipped quoting here would have
    // sent context-free replies from every teammate. (Ed 2026-08-20.)
    const { quotedOriginal } = require('../lib/email/quote_original');
    let quoted = '';
    // If the operator already embedded the forwarded history in the body — the
    // "Forward a sent email" flow (forwardFromSent) injects a full
    // "----- Forwarded message -----" block, richer than a single-message quote
    // because it carries the WHOLE conversation — do NOT also append the
    // API-side quote. Doing both printed the original conversation TWICE at the
    // bottom of every forward. source_email_id still drives the file re-attach
    // below; it just no longer double-quotes. (Ed 2026-09-10.)
    const _bodyHasForward = /-----\s*Forwarded message\s*-----/i.test(body);
    try {
      const _srcId = (req.body || {}).source_email_id;
      if (_srcId && !_bodyHasForward) {
        const { data: _src, error: _srcErr } = await supabase.from('email_messages')
          .select('sender_name, sender_email, subject, received_at, body_full, body_preview')
          .eq('id', _srcId).maybeSingle();
        if (_srcErr) throw new Error(_srcErr.message);
        if (_src) quoted = quotedOriginal({
          fromName: _src.sender_name, fromEmail: _src.sender_email,
          sentAt: _src.received_at, subject: _src.subject,
          bodyText: _src.body_full || _src.body_preview,
        });
      }
    } catch (e) { console.warn('[triage] compose quote skipped:', e.message); }

    // Send in each teammate's voice + from their own mailbox, all branded.
    let html, attachments, fromMailbox, senderLabel, personaName;
    if (P === 'emma') {
      const { buildEmmaEmail } = require('../lib/email/emma_signature');
      ({ html, attachments } = buildEmmaEmail(String(body).trim(), commName, quoted));
      fromMailbox = graphSend.EMMA_MAILBOX; senderLabel = 'Emma Brooks (Bedrock AI)'; personaName = 'Emma';
    } else if (P === 'annie') {
      const { buildAnnieEmail } = require('../lib/email/annie_signature');
      ({ html, attachments } = buildAnnieEmail(String(body).trim(), commName, quoted));
      fromMailbox = graphSend.ANNIE_MAILBOX; senderLabel = 'Annie Reeves (Bedrock AI)'; personaName = 'Annie';
    } else if (P === 'miranda') {
      const { buildMirandaEmail } = require('../lib/email/miranda_signature');
      ({ html, attachments } = buildMirandaEmail(String(body).trim(), commName, quoted));
      fromMailbox = graphSend.MIRANDA_MAILBOX; senderLabel = 'Miranda Pierce (Bedrock AI)'; personaName = 'Miranda';
    } else if (P === 'paige') {
      const { buildPaigeEmail } = require('../lib/email/paige_signature');
      ({ html, attachments } = buildPaigeEmail(String(body).trim(), commName, quoted));
      fromMailbox = graphSend.PAIGE_MAILBOX; senderLabel = 'Paige Chandler (Bedrock AI)'; personaName = 'Paige';
    } else if (P === 'kat') {
      const { buildKatEmail } = require('../lib/email/kat_signature');
      ({ html, attachments } = buildKatEmail(String(body).trim(), commName, quoted));
      fromMailbox = graphSend.KAT_MAILBOX; senderLabel = 'Kat Reed (Bedrock AI)'; personaName = 'Kat';
    } else if (P === 'amanda') {
      const { buildAmandaEmail } = require('../lib/email/amanda_signature');
      ({ html, attachments } = buildAmandaEmail(String(body).trim(), commName, quoted));
      fromMailbox = graphSend.AMANDA_MAILBOX; senderLabel = 'Amanda Albright (Bedrock AI)'; personaName = 'Amanda';
    } else if (P === 'reese') {
      const { buildReeseEmail } = require('../lib/email/reese_signature');
      ({ html, attachments } = buildReeseEmail(String(body).trim(), commName, quoted));
      fromMailbox = graphSend.REESE_MAILBOX; senderLabel = 'Reese Calloway (Bedrock AI)'; personaName = 'Reese';
    } else {
      const { buildClaireEmail } = require('../lib/email/claire_signature');
      ({ html, attachments } = buildClaireEmail(String(body).trim(), commName, quoted));
      fromMailbox = graphSend.CLAIRE_MAILBOX; senderLabel = 'Claire (Bedrock AI)'; personaName = 'Claire';
    }

    // Re-attach the ORIGINAL files when forwarding a message from Sent, so the
    // forward carries the homeowner's supporting docs (receipts, photos), not just
    // the text. Pulled UNCHANGED (no conversion) from the archive across the whole
    // conversation, plus the live message if still fetchable. (Ed 2026-08-01.)
    let reattached = 0;
    try {
      const srcId = (req.body || {}).source_email_id;
      if (srcId) {
        const { data: src } = await supabase.from('email_messages').select('id, conversation_id, graph_id, mailbox, has_attachments').eq('id', srcId).maybeSingle();
        if (src) {
          let ids = [src.id];
          if (src.conversation_id) {
            const { data: conv } = await supabase.from('email_messages').select('id, graph_id, mailbox, has_attachments').eq('conversation_id', src.conversation_id).limit(50);
            ids = [...new Set([...ids, ...(conv || []).map((r) => r.id)])];
          }
          const fileAtts = []; const seenName = new Set();
          // 1) Archived copies (documents bucket) — survives a rotated Graph id.
          const { data: arch } = await supabase.from('email_attachments').select('filename, mime, storage_path').in('email_message_id', ids).limit(25);
          for (const a of (arch || [])) {
            if (!a.storage_path) continue; const key = (a.filename || a.storage_path).toLowerCase(); if (seenName.has(key)) continue;
            try {
              const { data: blob, error: dErr } = await supabase.storage.from('documents').download(a.storage_path);
              if (dErr || !blob) continue;
              const buf = Buffer.from(await blob.arrayBuffer());
              if (buf.length > 12 * 1024 * 1024) continue;
              seenName.add(key);
              fileAtts.push({ '@odata.type': '#microsoft.graph.fileAttachment', name: a.filename || 'attachment', contentType: a.mime || 'application/octet-stream', contentBytes: buf.toString('base64') });
            } catch (_) {}
          }
          // 2) Live Graph fetch for the source (if not already archived + still fetchable).
          try {
            if (src.graph_id && src.mailbox) {
              const { fetchAllAttachmentBuffers } = require('../lib/email/graph_attachments');
              const live = await fetchAllAttachmentBuffers(src.mailbox, src.graph_id);
              for (const f of (live || [])) {
                const key = String(f.filename || '').toLowerCase(); if (seenName.has(key) || !f.buffer || f.buffer.length > 12 * 1024 * 1024) continue;
                if (f.isImage && /^(image\d*|logo|signature|bedrock)[-_ ]?\d*\.(png|jpe?g|gif|bmp|webp)$/i.test(String(f.filename || ''))) continue;
                seenName.add(key);
                fileAtts.push({ '@odata.type': '#microsoft.graph.fileAttachment', name: f.filename, contentType: f.contentType, contentBytes: f.buffer.toString('base64') });
              }
            }
          } catch (_) {}
          if (fileAtts.length) { attachments = [...(attachments || []), ...fileAtts]; reattached = fileAtts.length; }
        }
      }
    } catch (e) { console.warn('[email_triage] compose re-attach skipped:', e.message); }

    const _sentCompose = await graphSend.sendAs({ from: fromMailbox, to: toList, cc: ccList, subject: subj, html, attachments });

    const allRecipients = [...toList, ...ccList];
    await supabase.from('email_messages').insert({
      mailbox: fromMailbox, direction: 'outbound', sender_email: fromMailbox,
      sender_name: senderLabel, recipients: allRecipients, subject: subj, body_preview: String(body).trim().slice(0, 2000),
      body_full: String(body).trim(),
      classification: 'outbound_reply', classification_confidence: 'high', persona: P, ai_summary: `${personaName} emailed ${allRecipients.join(', ')} (composed by ${admin.full_name || admin.email})`,
      community_id, resolved_contact_id, resolved_property_id, resolution_confidence: resolved_contact_id ? 'high' : 'low',
      triage_status: 'handled', record_ownership: 'association_record', reviewed_by: String(admin.email || '').toLowerCase() || null, reviewed_at: new Date().toISOString(),
      internet_message_id: (_sentCompose && _sentCompose.internetMessageId) || null,
      extracted: { approval: { approved_by: String(admin.email || '').toLowerCase() || null, approved_by_name: admin.full_name || null, approved_at: new Date().toISOString(), agent: P, mailbox: fromMailbox, message_id: (_sentCompose && _sentCompose.internetMessageId) || null, path: 'compose' } },
    });

    res.json({ sent: true, to: toList, cc: ccList, from: fromMailbox, persona: personaName.toLowerCase(), linked_to_homeowner: !!resolved_contact_id, attached_files: reattached });
  } catch (err) {
    console.error('[email_triage] compose failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /compose-draft — ADMIN ONLY. "Claire, write this for me." Turns a short
// intent into a subject + body in Claire's voice; the operator edits before
// sending via /compose. Nothing is sent here.
router.post('/compose-draft', express.json(), async (req, res) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return; // 403 already sent
    const { intent, to, community_name, persona } = req.body || {};
    const draftPersona = ['emma', 'annie', 'miranda', 'paige'].includes(String(persona || '').toLowerCase()) ? String(persona).toLowerCase() : 'claire';
    if (!intent || !String(intent).trim()) return res.status(400).json({ error: 'intent_required', detail: 'Tell the AI what you want the email to say.' });

    // Light recipient context so the draft can greet by name / fit the community.
    const firstTo = parseAddrs(to)[0] || null;
    let recipientName = null, commName = community_name || '';
    if (firstTo) {
      try {
        const { data: c } = await supabase.from('contacts').select('full_name, id').or(`primary_email.ilike.${firstTo},secondary_email.ilike.${firstTo}`).limit(1);
        if (c && c[0]) {
          recipientName = c[0].full_name || null;
          if (!commName) {
            const { data: o } = await supabase.from('property_ownerships').select('properties(communities:community_id(name))').eq('contact_id', c[0].id).is('end_date', null).limit(1);
            if (o && o[0] && o[0].properties && o[0].properties.communities) commName = o[0].properties.communities.name;
          }
        }
      } catch (_) { /* best-effort */ }
    }

    const { draftEmailFromIntent } = require('../lib/email/compose_draft');
    const draft = await draftEmailFromIntent(intent, { to: firstTo, recipientName, community: commName, persona: draftPersona });
    if (draft.degraded) return res.status(503).json({ error: 'draft_unavailable', detail: 'Claire could not draft this right now. Write it yourself, or try again.' });
    res.json({ ok: true, subject: draft.subject, body: draft.body });
  } catch (err) {
    console.error('[email_triage] compose-draft failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:id/dismiss — mark spam / dismissed / handled without linking.
router.post('/:id/dismiss', express.json(), async (req, res) => {
  try {
    const as = ['dismissed', 'spam', 'handled'].includes((req.body || {}).as) ? req.body.as : 'dismissed';
    const { data, error } = await supabase.from('email_messages')
      .update({ triage_status: as, reviewed_by: (req.body || {}).reviewed_by || 'staff', reviewed_at: new Date().toISOString() })
      .eq('id', req.params.id).select(SELECT).single();
    if (error) throw error;
    // Learning loop: a handled vendor follow-up logs how it resolved (matched
    // bill + status + action), so chase patterns and the account/invoice link
    // strengthen over time. Best-effort — never fails the dismiss.
    try {
      const fu = data && data.extracted && data.extracted.follow_up;
      if (fu) {
        const { recordFollowUpOutcome } = require('../lib/ap/followup');
        await recordFollowUpOutcome(supabase, {
          emailId: data.id, communityId: data.community_id, vendorId: data.resolved_vendor_id,
          accountNumber: data.extracted.account_number, invoiceId: fu.chased && fu.chased.invoice_id,
          status: fu.chased && fu.chased.status, action: as,
          byUserId: req.admin && req.admin.user ? req.admin.user.id : null,
        });
      }
    } catch (_) { /* learning best-effort */ }
    res.json({ message: data });
  } catch (err) {
    console.error('[email_triage] dismiss failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:id/hold — park a vendor bill the operator can't determine the community
// for yet. Keeps it visible (needs_review) + flags it "needs coding" so it doesn't
// get lost in the new pile; codes NOTHING (no phantom community). (Ed 2026-07-20.)
router.post('/:id/hold', express.json(), async (req, res) => {
  try {
    const { data: m } = await supabase.from('email_messages').select('extracted').eq('id', req.params.id).maybeSingle();
    if (!m) return res.status(404).json({ error: 'not_found' });
    const ex = m.extracted || {};
    ex.held_for_coding = { at: new Date().toISOString(), by: (req.body || {}).reviewed_by || 'staff' };
    const { data, error } = await supabase.from('email_messages')
      .update({ extracted: ex, triage_status: 'needs_review', reviewed_at: new Date().toISOString() })
      .eq('id', req.params.id).select(SELECT).single();
    if (error) throw error;
    res.json({ message: data });
  } catch (err) { console.error('[email_triage] hold failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /dismiss-bulk — dismiss/spam MANY emails at once (checkbox multi-select),
// so staff aren't clicking one by one. Status-only, same as /:id/dismiss — the
// homeowner link (resolved_contact_id/property) is preserved, so dismissed mail
// still shows on the homeowner's 360.
router.post('/dismiss-bulk', express.json(), async (req, res) => {
  try {
    const as = ['dismissed', 'spam', 'handled'].includes((req.body || {}).as) ? req.body.as : 'dismissed';
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.filter(Boolean).slice(0, 500) : [];
    if (!ids.length) return res.status(400).json({ error: 'no_ids', detail: 'Select at least one email.' });
    const { data, error } = await supabase.from('email_messages')
      .update({ triage_status: as, reviewed_by: (req.body || {}).reviewed_by || 'staff', reviewed_at: new Date().toISOString() })
      .in('id', ids).select('id');
    if (error) throw error;
    res.json({ ok: true, updated: (data || []).length });
  } catch (err) {
    console.error('[email_triage] dismiss-bulk failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ===========================================================================
// UNATTRIBUTED HOMEOWNER-EMAIL QUEUE (Ed 2026-07-28)
// ---------------------------------------------------------------------------
// The AI team's replies land on a homeowner's 360 automatically — BUT only
// when the inbound they answered resolved to a contact. A homeowner who emails
// from an address that's on no contact (and whose name doesn't match) leaves
// the whole thread unattributed: invisible on their 360. Rather than guess (a
// wrong guess files mail on the WRONG homeowner), surface these for a one-click
// human assign, which links the whole conversation AND captures the address so
// it never happens again.
// ---------------------------------------------------------------------------

// The external (homeowner-candidate) address on a message: the sender if it's
// inbound-and-external, else the first external recipient. null = purely
// internal (nothing to attribute to a homeowner).
function externalParty(m) {
  const { SYSTEM_ADDR } = require('../lib/email/contact_enrich');
  const norm = (e) => String(e || '').trim().toLowerCase();
  const isExt = (e) => e && !SYSTEM_ADDR.test(e) && !SYSTEM_MAILBOXES.has(norm(e));
  const recips = (Array.isArray(m.recipients) ? m.recipients : [])
    .map((r) => (typeof r === 'string' ? r : (r && r.emailAddress && r.emailAddress.address) || (r && r.address) || ''))
    .map(norm).filter(Boolean);
  if (m.direction === 'inbound' && isExt(m.sender_email)) return { email: norm(m.sender_email), name: m.sender_name || null };
  const ext = recips.find(isExt);
  if (ext) return { email: ext, name: null };
  if (isExt(m.sender_email)) return { email: norm(m.sender_email), name: m.sender_name || null };
  return null;
}

// GET /unattributed — homeowner-candidate emails with no contact link, one row
// per conversation (latest message), newest first.
router.get('/unattributed', async (req, res) => {
  try {
    const { fetchAllQuery } = require('../lib/db/fetch_all');
    const rows = await fetchAllQuery(() => supabase.from('email_messages')
      .select('id, conversation_id, direction, persona, sender_email, sender_name, recipients, subject, community_id, received_at, resolved_vendor_id, triage_status, community:community_id(name)')
      .is('resolved_contact_id', null).is('resolved_vendor_id', null)
      .not('persona', 'is', null)
      .neq('persona', 'emma'), { orderBy: 'received_at', ascending: false });   // Emma = vendor/AP mail, not homeowner 360

    // Automated / vendor senders that are never a homeowner (keep them out of a
    // homeowner-attribution queue). SYSTEM_ADDR already covers our own relays.
    const NOISE = /noreply|no-reply|order-update|@amazon|@amazonses|mailer|notification|@intuit|quickbooks|@.*lawncare|@.*services\./i;

    // Keep only messages with an external homeowner-candidate party, then dedupe
    // to one row per conversation (the most recent, which we already have first).
    const seenConv = new Set();
    const items = [];
    for (const m of rows) {
      if (['dismissed', 'spam'].includes(m.triage_status)) continue;
      const party = externalParty(m);
      if (!party || NOISE.test(party.email)) continue;
      const key = m.conversation_id || m.id;
      if (seenConv.has(key)) continue;
      seenConv.add(key);
      items.push({
        id: m.id, conversation_id: m.conversation_id || null, direction: m.direction, persona: m.persona,
        party_email: party.email, party_name: party.name, subject: m.subject || '',
        community: m.community ? m.community.name : null, community_id: m.community_id || null,
        received_at: m.received_at,
      });
    }
    res.json({ items, total: items.length });
  } catch (err) {
    console.error('[email_triage] unattributed failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /contact-search?q= — homeowner picker. Matches name / email / address.
router.get('/contact-search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ items: [] });
    const like = `%${q}%`;
    const { data: byName } = await supabase.from('contacts')
      .select('id, full_name, primary_email').or(`full_name.ilike.${like},primary_email.ilike.${like},secondary_email.ilike.${like}`).limit(12);
    const ids = (byName || []).map((c) => c.id);
    // Attach each contact's active property + community for disambiguation.
    const propByContact = {};
    if (ids.length) {
      const { data: owns } = await supabase.from('property_ownerships')
        .select('contact_id, properties:property_id(street_address, communities:community_id(name))').in('contact_id', ids).is('end_date', null);
      (owns || []).forEach((o) => { if (!propByContact[o.contact_id] && o.properties) propByContact[o.contact_id] = { address: o.properties.street_address, community: o.properties.communities && o.properties.communities.name }; });
    }
    const items = (byName || []).map((c) => ({
      id: c.id, name: c.full_name, email: c.primary_email || null,
      address: propByContact[c.id] ? propByContact[c.id].address : null,
      community: propByContact[c.id] ? propByContact[c.id].community : null,
    }));
    res.json({ items });
  } catch (err) {
    console.error('[email_triage] contact-search failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:id/assign-homeowner — link this message's WHOLE conversation to a
// contact and capture every external address in the thread onto that contact
// (so the next email auto-links). One human click closes the gap for good.
router.post('/:id/assign-homeowner', express.json(), async (req, res) => {
  try {
    const contactId = (req.body || {}).contact_id;
    if (!contactId) return res.status(400).json({ error: 'contact_id_required' });
    const { data: msg } = await supabase.from('email_messages')
      .select('id, conversation_id, community_id').eq('id', req.params.id).maybeSingle();
    if (!msg) return res.status(404).json({ error: 'not_found' });

    // Resolve the contact's active property + community.
    const { data: own } = await supabase.from('property_ownerships')
      .select('property_id, properties:property_id(community_id)').eq('contact_id', contactId).is('end_date', null).limit(1).maybeSingle();
    const propertyId = own ? own.property_id : null;
    const communityId = msg.community_id || (own && own.properties && own.properties.community_id) || null;

    // Every message in the conversation (or just this one).
    let convRows = [msg.id];
    let threadMsgs = [{ id: msg.id }];
    if (msg.conversation_id) {
      const { data: conv } = await supabase.from('email_messages')
        .select('id, direction, sender_email, recipients').eq('conversation_id', msg.conversation_id);
      if (conv && conv.length) { convRows = conv.map((c) => c.id); threadMsgs = conv; }
    } else {
      const { data: one } = await supabase.from('email_messages').select('id, direction, sender_email, recipients').eq('id', msg.id).maybeSingle();
      if (one) threadMsgs = [one];
    }

    const patch = { resolved_contact_id: contactId, resolution_confidence: 'high', triage_status: 'linked', reviewed_by: (req.body || {}).reviewed_by || 'staff', reviewed_at: new Date().toISOString() };
    if (propertyId) patch.resolved_property_id = propertyId;
    if (communityId) patch.community_id = communityId;
    const { error: upErr } = await supabase.from('email_messages').update(patch).in('id', convRows);
    if (upErr) throw upErr;

    // Issue #15 identity safety: the thread's other participants (realtors, title,
    // attorneys, tenants, spouses) are NOT written onto the homeowner. Their addresses
    // are returned as suggestions only.
    const suggested_addresses = [...new Set(threadMsgs.map((t) => externalParty(t)).filter((p) => p && p.email).map((p) => p.email))];

    res.json({ ok: true, linked: convRows.length, captured_addresses: [], suggested_addresses, property_id: propertyId, community_id: communityId });
  } catch (err) {
    console.error('[email_triage] assign-homeowner failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

module.exports = { router };

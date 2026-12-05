// ============================================================================
// api/homeowner_360.js — the Homeowner 360 (Ed 2026-07-05)
// ----------------------------------------------------------------------------
// One searchable screen that pulls up EVERYTHING about a homeowner — identity,
// balance/payments, violations, ARC, every letter/email/call, and an AI recap
// of who they are and what to know before you talk to them. Built for the
// moment a homeowner calls or emails: search a name/address/email/phone → full
// context in one place, no digging across tabs or systems.
//
// It's pure assembly + judgment over data that already lives in trustEd (the
// interactions ledger, violations, AR, email hub). Each source is fetched
// defensively so one missing/empty source (e.g. email_messages before its
// migration) never blanks the whole profile.
//
// Mounted at /api/homeowner:
//   GET /search?q=            name / address / email / phone → candidate people
//   GET /profile/:contactId   assembled 360 (no AI — fast)
//   GET /recap/:contactId     AI briefing over the assembled 360
//
// WRITE AUTH (Phase 2, Ed 2026-10-24): every POST/PATCH/DELETE here resolves the
// acting employee from their own trustEd sign-in (Supabase session token) via
// requireStaffWrite(). The shared staff-password cookie only proves "someone on
// staff"; it names nobody, so it is never enough to attribute a change. A name
// is never taken from the request body. tests/test_h360_staff_auth.js fails the
// build if a write route skips the helper.
// ============================================================================
const { route: aiRoute } = require('../lib/ai/router');
const express = require('express');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const LedgerLine = require('../lib/ar/ledger_line');
const Lots = require('../lib/homeowner/lots');
const { safeErrorMessage } = require('./_safe_error');
const { evaluateAmenityAccess } = require('../lib/ar/amenity_access');
const Anthropic = require('../lib/ai/anthropic');
const { getAuthedUser } = require('./_require_admin');

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });

// -- Staff write gate (one place, every write route) -------------------------
// H360_AUTH_MODE rollout flag:
//   log     (default) a write with no valid staff sign-in is still accepted, but
//           logged as '[homeowner360.auth] unauthenticated write' so we can see
//           who would be locked out before switching. Deploying cannot strand a
//           staffer mid-task.
//   enforce a write with no valid staff sign-in gets 403 and a plain message.
// opts.alwaysEnforce keeps a route that was ALREADY strict (email-letter) strict
// in log mode too: the rollout flag only ever tightens, never loosens.
// Returns the actor { id, full_name, email, role, name, authenticated } or null
// (response already sent).
const SIGN_IN_EXPIRED = 'Your sign-in expired. Please sign in again.';
function h360AuthMode() {
  return String(process.env.H360_AUTH_MODE || 'log').trim().toLowerCase() === 'enforce' ? 'enforce' : 'log';
}
async function requireStaffWrite(req, res, opts = {}) {
  let u = null;
  try { u = await getAuthedUser(req); } catch (_) { u = null; }
  if (u && u.user && u.user.id) {
    return {
      id: u.user.id, full_name: u.full_name || null, email: u.email || null, role: u.role || 'staff',
      name: String(u.full_name || u.email || 'Staff').trim().slice(0, 120), authenticated: true,
    };
  }
  const mode = opts.alwaysEnforce ? 'enforce' : h360AuthMode();
  const route = `${req.method} ${req.baseUrl || ''}${req.route && req.route.path ? req.route.path : req.path}`;
  if (mode === 'enforce') {
    console.warn('[homeowner360.auth] refused unauthenticated write', { route, has_auth_header: !!(req.headers && req.headers.authorization) });
    res.status(403).json({ error: 'sign_in_required', detail: SIGN_IN_EXPIRED });
    return null;
  }
  console.warn('[homeowner360.auth] unauthenticated write', {
    route, url: req.originalUrl, has_auth_header: !!(req.headers && req.headers.authorization), mode,
  });
  return { id: null, full_name: null, email: null, role: null, name: 'Unidentified staff (not signed in)', authenticated: false };
}

// Calendar date in Central time (YYYY-MM-DD) for human-readable audit lines.
function centralDate(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
// Canonical audit trail (migration 545). recordAuditEvent throws; every caller
// below fails closed (undoes its change or refuses it) when the event cannot be saved.
const { recordAuditEvent, routeOf } = require('../lib/audit/record_event');
const { CLOSURE_OUTCOMES, validateClosureRequest, survivorProblem } = require('../lib/enforcement/closure_outcomes');
const auditFailed = (res) => res.status(500).json({ error: 'audit_failed', detail: 'Nothing was changed because the record of who made this change could not be saved. Please try again.' });
// A reason the employee typed (body.reason), trimmed; '' when missing.
const bodyReason = (req) => String((req.body && req.body.reason) || '').slice(0, 1000).trim();

// Evidence for a verified cure: a photo/document on the account, a photo the
// homeowner emailed in, or an inspection photo, and it must belong to the same
// property as the case. Returns { ok, evidence: {type,id,label} } or { ok:false, detail }.
async function loadClosureEvidence(ev, propertyId) {
  const bad = (detail) => ({ ok: false, detail });
  if (!ev || !ev.type || !ev.id) return bad('Pick the photo or inspection that shows the cure.');
  if (ev.type === 'account_attachment') {
    const { data, error } = await supabase.from('account_attachments').select('id, property_id, kind, original_name, captured_at').eq('id', ev.id).maybeSingle();
    if (error) throw error;
    if (!data || data.property_id !== propertyId) return bad('That file is not on this property.');
    return { ok: true, evidence: { type: ev.type, id: data.id, label: `${data.kind || 'file'} on the account${data.original_name ? ' (' + data.original_name + ')' : ''}${data.captured_at ? ', added ' + String(data.captured_at).slice(0, 10) : ''}` } };
  }
  if (ev.type === 'email_attachment') {
    const { data, error } = await supabase.from('email_attachments').select('id, resolved_property_id, filename, created_at').eq('id', ev.id).maybeSingle();
    if (error) throw error;
    if (!data || data.resolved_property_id !== propertyId) return bad('That emailed file is not linked to this property.');
    return { ok: true, evidence: { type: ev.type, id: data.id, label: `emailed file${data.filename ? ' (' + data.filename + ')' : ''}${data.created_at ? ', received ' + String(data.created_at).slice(0, 10) : ''}` } };
  }
  if (ev.type === 'inspection_photo') {
    const { data, error } = await supabase.from('inspection_photos').select('id, reviewer_confirmed_property_id, polygon_match_property_id, captured_at, inspection_id').eq('id', ev.id).maybeSingle();
    if (error) throw error;
    const prop = data ? (data.reviewer_confirmed_property_id || data.polygon_match_property_id) : null;
    if (!data || prop !== propertyId) return bad('That inspection photo is not of this property.');
    return { ok: true, evidence: { type: ev.type, id: data.id, inspection_id: data.inspection_id || null, label: `inspection photo${data.captured_at ? ' taken ' + String(data.captured_at).slice(0, 10) : ''}` } };
  }
  return bad('That evidence type is not accepted.');
}

const STAGE_LABELS = { courtesy_1: 'Courtesy 1', courtesy_2: 'Courtesy 2', certified_209: 'Certified 209', hearing: 'Hearing', fine: 'Fine', cured: 'Cured', closed: 'Closed' };
function stageLabel(s) { return s ? (STAGE_LABELS[s] || String(s).replace(/_/g, ' ')) : 'unknown'; }

// Run a query, return [] on any error (missing table/column) so the profile
// degrades gracefully instead of 500-ing on one weak source.
async function safe(fn) { try { const { data, error } = await fn(); if (error) return []; return data || []; } catch (_) { return []; } }

// A contact's lots, from the ownership records: current lots and lots they used
// to own (ended tenures), one entry per lot (lib/homeowner/lots). The homeowner
// is the relationship; each lot is its own account (Ed 2026-12-01).
async function contactLots(contactId) {
  const rows = await safe(() => supabase.from('property_ownerships')
    .select('property_id, is_primary, start_date, end_date, tenure_id, source, properties(id, street_address, unit, community_id, communities(name))')
    .eq('contact_id', contactId));
  return Lots.lotsOfContact(rows);
}

// contact -> their current properties (+ community). Same records as contactLots.
async function ownedProperties(contactId) {
  return (await contactLots(contactId)).filter((l) => l.current).map((l) => ({
    property_id: l.property_id, address: l.address, community_id: l.community_id, community: l.community, is_primary: l.is_primary,
  }));
}

// GET /by-property/:propertyId — resolve a property to its CURRENT owner
// contact, so any list that carries a property_id can deep-link straight into
// the 360 (?property=<id>). Keys off trustEd's OWN properties.id (the Vantaca
// property id is a migration match-key only, never the identifier). Prefers the
// primary owner. (Ed 2026-08-08.)
router.get('/by-property/:propertyId', async (req, res) => {
  try {
    const propertyId = req.params.propertyId;
    if (!propertyId) return res.status(400).json({ error: 'property_id required' });
    const { data, error } = await supabase.from('property_ownerships')
      .select('contact_id, is_primary')
      .eq('property_id', propertyId).is('end_date', null)
      .order('is_primary', { ascending: false }).limit(1);
    if (error) return res.status(500).json({ error: safeErrorMessage(error) });
    const contactId = (data && data[0] && data[0].contact_id) || null;
    if (!contactId) return res.status(404).json({ error: 'no_current_owner' });
    res.json({ contact_id: contactId });
  } catch (err) {
    console.error('[homeowner-360/by-property] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /search — name / address / email / phone → candidate homeowners
router.get('/search', async (req, res) => {
  try {
    res.json(await searchHomeowners(req.query.q));
  } catch (err) {
    console.error('[homeowner360] search failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// The homeowner search, shared by the 360 screen and the shared lookups
// (lib/lookups, Ed 2026-11-27). Callers scope the results to what their user may see.
async function searchHomeowners(rawQ) {
  {
    const q = String(rawQ || '').trim();
    if (q.length < 2) return { results: [], name_conflicts: [] };
    const like = `%${q.replace(/[%_,()]/g, ' ')}%`;
    // contacts by name/email/phone
    const contacts = await safe(() => supabase.from('contacts')
      .select('id, full_name, primary_email, primary_phone, secondary_email')
      .or(`full_name.ilike.${like},primary_email.ilike.${like},secondary_email.ilike.${like},primary_phone.ilike.${like}`).limit(25));
    // contacts by property address (via ownership)
    const props = await safe(() => supabase.from('properties').select('id').ilike('street_address', like).limit(25));
    let addrContacts = [];
    if (props.length) {
      const owns = await safe(() => supabase.from('property_ownerships')
        .select('contact_id, contacts(id, full_name, primary_email, primary_phone)')
        .in('property_id', props.map((p) => p.id)).is('end_date', null).limit(40));
      addrContacts = owns.filter((o) => o.contacts).map((o) => o.contacts);
    }
    const byId = {};
    [...contacts, ...addrContacts].forEach((c) => { if (c && c.id) byId[c.id] = c; });
    // attach one property line per contact for disambiguation
    const results = [];
    for (const c of Object.values(byId).slice(0, 30)) {
      const ps = await ownedProperties(c.id);
      results.push({
        contact_id: c.id, name: c.full_name, email: c.primary_email || c.secondary_email || null, phone: c.primary_phone || null,
        properties: ps.map((p) => p.address), community: ps[0] ? ps[0].community : null,
        property_ids: ps.map((p) => p.property_id), community_ids: [...new Set(ps.map((p) => p.community_id).filter(Boolean))],
      });
    }
    results.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));

    // SAME-NAME CONFLICT DETECTION (Ed 2026-07-25). Two owners can share a name
    // but be different people (different email/phone). Group results by normalized
    // name; for any group of 2+, report whether contact details match and whether
    // staff already verified the pair — so the UI can force a "same person /
    // different people" decision before the two are ever treated as one.
    const _norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const _digits = (s) => String(s || '').replace(/\D+/g, '');
    const nameGroups = {};
    results.forEach((r) => { const k = _norm(r.name); if (k) (nameGroups[k] = nameGroups[k] || []).push(r); });
    const nameConflicts = [];
    for (const [k, members] of Object.entries(nameGroups)) {
      if (members.length < 2) continue;
      const emails = members.map((m) => _norm(m.email)).filter(Boolean);
      const phones = members.map((m) => _digits(m.phone)).filter(Boolean);
      const emailMatch = emails.length >= 2 && new Set(emails).size === 1;
      const phoneMatch = phones.length >= 2 && new Set(phones).size === 1;
      const matchCount = 1 /* name */ + (emailMatch ? 1 : 0) + (phoneMatch ? 1 : 0);
      // Already-verified pair? (degrades to none if the table isn't there yet.)
      let verification = null;
      try {
        const ids = members.map((m) => m.contact_id);
        const { data: vs } = await supabase.from('identity_verifications')
          .select('contact_id_1, contact_id_2, result')
          .or(`contact_id_1.in.(${ids.join(',')}),contact_id_2.in.(${ids.join(',')})`);
        verification = (vs || []).find((v) => ids.includes(v.contact_id_1) && ids.includes(v.contact_id_2)) || null;
      } catch (_) { /* pre-migration: no verification table */ }
      const action = verification
        ? (verification.result === 'same_person' ? 'verified_same' : 'verified_different')
        : (matchCount >= 2 ? 'warn' : 'block'); // name-only match (email+phone both differ) => block
      nameConflicts.push({
        normalized_name: k,
        contacts: members.map((m) => ({ contact_id: m.contact_id, name: m.name, email: m.email, phone: m.phone, properties: m.properties, community: m.community })),
        match_count: matchCount, email_match: emailMatch, phone_match: phoneMatch,
        verified: !!verification, verification_result: verification ? verification.result : null, action,
      });
    }

    return { results, name_conflicts: nameConflicts };
  }
}

// POST /verify-identity — staff records that two same-name contacts are the SAME
// person or DIFFERENT people (Prompt 2/3). Staff-gated; verified_by = the acting
// user. Idempotent on the unordered pair. Once recorded, the search-time conflict
// check short-circuits to this result. (Ed 2026-07-25.)
router.post('/verify-identity', express.json(), async (req, res) => {
  try {
    // WHO verified comes from the employee's own sign-in (requireStaffWrite).
    const actor = await requireStaffWrite(req, res); if (!actor) return;
    const { contact_id_1, contact_id_2, result, notes } = req.body || {};
    if (!contact_id_1 || !contact_id_2 || contact_id_1 === contact_id_2) {
      return res.status(400).json({ error: 'two distinct contact ids required' });
    }
    if (!['same_person', 'different_people'].includes(result)) {
      return res.status(400).json({ error: 'result must be same_person or different_people' });
    }
    const { data: existing, error: exErr } = await supabase.from('identity_verifications')
      .select('id')
      .or(`and(contact_id_1.eq.${contact_id_1},contact_id_2.eq.${contact_id_2}),and(contact_id_1.eq.${contact_id_2},contact_id_2.eq.${contact_id_1})`)
      .maybeSingle();
    if (exErr) throw exErr;
    let row;
    if (existing) {
      const { data, error } = await supabase.from('identity_verifications')
        .update({ result, verified_by: actor.id, verified_at: new Date().toISOString(), notes: notes || null })
        .eq('id', existing.id).select().single();
      if (error) throw error; row = data;
    } else {
      const { data, error } = await supabase.from('identity_verifications')
        .insert({ contact_id_1, contact_id_2, result, verified_by: actor.id, notes: notes || null })
        .select().single();
      if (error) throw error; row = data;
    }
    res.json({ ok: true, verification: row, verified_by_name: actor.name });
  } catch (err) {
    console.error('[homeowner360] verify-identity failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// THE HOMEOWNER IS THE RELATIONSHIP; THE LOT IS THE ACCOUNT (Ed 2026-12-01).
// The 360 used to assemble every lot a contact owns into one record: one summed
// balance, one activity list, one violation list, one AI recap. A credit on one
// lot read as offsetting a delinquency on another, and a person who owns two
// homes read as one account. Now:
//   assembleHomeowner(contactId)        contact + relationship: the lots (each with
//                                       its OWN balance, never a total), how the lots
//                                       are tied to this person, possible matches on
//                                       other records (never merged), and correspondence
//                                       not tied to any lot.
//   assembleLot(contactId, propertyId)  one lot, this owner's period on it: balance
//                                       and complete activity, assessments / payments /
//                                       credits / collections, violations + photos +
//                                       notices, ACC, the lot's correspondence and
//                                       requests, ownership and closing history.
// Every property-specific read takes the lot id and filters on it.
// ============================================================================

// Throw-through reader for sources where an error must not read as "nothing".
async function must(fn, what) {
  const { data, error } = await fn();
  if (error) throw new Error(`${what}: ${error.message}`);
  return data || [];
}

// Correspondence not tied to any lot: the relationship record.
async function homeownerCorrespondence(contactId) {
  const interactions = await safe(() => supabase.from('interactions')
    .select('id, type, direction, subject, content, delivery_method, status, sent_at, mailed_at, printed_at, postmark_date, created_at, updated_at, violation_id, sent_by_user_id, property_id')
    .eq('contact_id', contactId).is('property_id', null)
    .order('created_at', { ascending: false }).limit(60));
  const emails = await safe(() => supabase.from('email_messages')
    .select('direction, mailbox, sender_email, subject, ai_summary, classification, received_at, resolved_property_id')
    .eq('resolved_contact_id', contactId).is('resolved_property_id', null)
    .order('received_at', { ascending: false }).limit(40));
  // Phone calls are logged by caller, not by lot.
  const calls = await safe(() => supabase.from('homeowner_calls')
    .select('started_at, ended_at, duration_seconds, status, brief, caller_phone')
    .eq('caller_homeowner_id', contactId).order('started_at', { ascending: false }).limit(30));
  const emailAttachments = await safe(() => supabase.from('email_attachments')
    .select('id, filename, mime, size_bytes, storage_path, is_image, sender_email, created_at, email_message_id, resolved_property_id')
    .eq('resolved_contact_id', contactId).is('resolved_property_id', null)
    .order('created_at', { ascending: false }).limit(60));
  await signAttachmentUrls(emailAttachments);
  return { interactions: await withAuthors(interactions), emails, calls, emailAttachments };
}

async function signAttachmentUrls(rows) {
  await Promise.all((rows || []).map(async (a) => {
    try { const { data: su } = await supabase.storage.from('documents').createSignedUrl(a.storage_path, 3600); a.url = su ? su.signedUrl : null; }
    catch (_) { a.url = null; }
  }));
}

// Interaction rows -> + author name, letter availability, mail state.
const BAD_LETTER_STATUS = new Set(['rejected', 'failed', 'draft', 'pending', 'cancelled', 'error', 'superseded', 'unreviewed']);
function letterWentOut(it) {
  if (it.status && BAD_LETTER_STATUS.has(String(it.status))) return false;
  return !!(it.sent_at || it.mailed_at || it.printed_at);
}
async function withAuthors(interactions) {
  const { letterMailState } = require('../lib/enforcement/letter_stage');
  const ids = [...new Set((interactions || []).filter((it) => it.sent_by_user_id).map((it) => it.sent_by_user_id))];
  const names = {};
  if (ids.length) (await safe(() => supabase.from('user_profiles').select('id, full_name, email').in('id', ids))).forEach((u) => { names[u.id] = u.full_name || u.email || null; });
  return (interactions || []).map((it) => ({
    ...it,
    author_name: it.sent_by_user_id ? (names[it.sent_by_user_id] || null) : null,
    letter_available: !!(it.content && /\.pdf$/i.test(it.content) && /letter/i.test(it.type || '') && letterWentOut(it)),
    mail_state: /^letter/.test(it.type || '') ? letterMailState(it) : null,
  }));
}

// Other contacts that may be this person (same name, email or phone). Shown as a
// separate, unconfirmed group: their lots only, never their balances or history,
// never merged. A staff same/different decision (identity_verifications) is shown.
async function possibleMatches(contact) {
  const name = String(contact.full_name || '').trim();
  const emails = [contact.primary_email, contact.secondary_email].map((e) => String(e || '').trim()).filter((e) => /@/.test(e));
  const d = String(contact.primary_phone || '').replace(/\D+/g, '').slice(-10);
  const ors = [];
  if (name.length >= 3) ors.push(`full_name.ilike.${name.replace(/[%_,()]/g, ' ')}`);
  for (const e of emails) { const x = e.replace(/[%,()]/g, ''); ors.push(`primary_email.ilike.${x}`, `secondary_email.ilike.${x}`); }
  if (d.length === 10) ors.push(`primary_phone.ilike.%${d.slice(0, 3)}%${d.slice(3, 6)}%${d.slice(6)}%`);
  if (!ors.length) return [];
  const others = (await safe(() => supabase.from('contacts')
    .select('id, full_name, primary_email, secondary_email, primary_phone, secondary_phone')
    .or(ors.join(',')).neq('id', contact.id).limit(15))).filter((o) => o.id !== contact.id);
  if (!others.length) return [];
  const ids = others.map((o) => o.id);
  const vs = await safe(() => supabase.from('identity_verifications').select('contact_id_1, contact_id_2, result')
    .or(`contact_id_1.eq.${contact.id},contact_id_2.eq.${contact.id}`));
  const out = [];
  for (const o of others) {
    const reasons = Lots.possibleMatchReasons(contact, o);
    if (!reasons.length) continue;
    const v = vs.find((x) => (x.contact_id_1 === o.id || x.contact_id_2 === o.id) && ids.includes(o.id)) || null;
    // eslint-disable-next-line no-await-in-loop
    const theirLots = (await contactLots(o.id)).filter((l) => l.current);
    out.push({
      contact_id: o.id, name: o.full_name, matched_on: reasons,
      staff_decision: v ? v.result : null,
      lots: theirLots.map((l) => ({ property_id: l.property_id, address: l.address, community: l.community })),
    });
  }
  return out;
}

// The homeowner record: contact + relationship. No property-specific detail and
// no combined balance; each lot carries its own balance and counts.
async function assembleHomeowner(contactId) {
  const contactRows = await safe(() => supabase.from('contacts')
    .select('id, full_name, preferred_name, primary_email, secondary_email, primary_phone, secondary_phone, mailing_address, preferred_language, vantaca_account_id, data_verified_at, verified_source')
    .eq('id', contactId).limit(1));
  const contact = contactRows[0];
  if (!contact) return null;
  const lots = await contactLots(contactId);
  const current = lots.filter((l) => l.current);
  const curIds = current.map((l) => l.property_id);

  // Each current lot's own balance (the lot's current-owner ledger). A read that
  // fails is reported as unavailable, never as $0.
  let balances = {}; let balanceError = null;
  if (curIds.length) {
    try { balances = await require('../lib/ar/current_owner_ledger').currentOwnerBalances(supabase, curIds); }
    catch (e) { balanceError = 'Balances could not be read right now.'; console.warn('[homeowner360] lot balances not read:', e.message); }
  }
  const openV = curIds.length ? await safe(() => supabase.from('violations')
    .select('property_id, current_stage, resolved_at, quality_status').in('property_id', curIds).is('resolved_at', null)) : [];
  const colls = curIds.length ? await safe(() => supabase.from('ar_account_collections')
    .select('property_id, collection_status').in('property_id', curIds).neq('collection_status', 'none')) : [];
  const flags = curIds.length ? await safe(() => supabase.from('property_enforcement_states')
    .select('property_id, state').in('property_id', curIds).is('ended_at', null)) : [];
  const isOpen = (v) => !v.resolved_at && !['cured', 'closed', 'voided'].includes(v.current_stage) && v.quality_status !== 'superseded';

  const lotsOut = current.map((l) => {
    const b = balances[l.property_id];
    return {
      property_id: l.property_id, address: l.address, community_id: l.community_id, community: l.community,
      is_primary: l.is_primary, start_date: l.start_date, tenure_id: l.tenure_id, ownership_source: l.source,
      balance_cents: balanceError ? null : (b ? b.balance_cents : null),
      balance_as_of: b ? String(b.most_recent_txn_date || '').slice(0, 10) || null : null,
      balance_error: balanceError,
      open_violations: openV.filter((v) => v.property_id === l.property_id && isOpen(v)).length,
      collection_status: (colls.find((c) => c.property_id === l.property_id) || {}).collection_status || null,
      flags: flags.filter((f) => f.property_id === l.property_id).map((f) => f.state),
    };
  });

  // Lots they used to own: each former period with its own balance (never part of a current lot).
  const formerLots = lots.filter((l) => !l.current);
  const formerTenureIds = formerLots.map((l) => l.tenure_id).filter(Boolean);
  const formerBal = formerTenureIds.length ? await safe(() => supabase.from('v_former_owner_ledger_balances')
    .select('tenure_id, property_id, vantaca_account_id, balance_cents, most_recent_txn_date').in('tenure_id', formerTenureIds)) : [];
  const formerOut = formerLots.map((l) => {
    const rows = formerBal.filter((r) => r.tenure_id === l.tenure_id);
    return {
      property_id: l.property_id, address: l.address, community_id: l.community_id, community: l.community,
      start_date: l.start_date, end_date: l.end_date, tenure_id: l.tenure_id,
      balance_cents: rows.length ? rows.reduce((s, r) => s + (Number(r.balance_cents) || 0), 0) : null,
    };
  });

  // How the lots are tied to this person, and who else might be them.
  const tenures = current.length ? await safe(() => supabase.from('ownership_tenures')
    .select('id, created_by_proposal_id, origin').in('id', current.map((l) => l.tenure_id).filter(Boolean))) : [];
  const verifications = await safe(() => supabase.from('identity_verifications').select('contact_id_1, contact_id_2, result')
    .or(`contact_id_1.eq.${contactId},contact_id_2.eq.${contactId}`));
  const portalUsers = await safe(() => supabase.from('portal_users').select('id, status').eq('contact_id', contactId).neq('status', 'revoked'));
  const portalLinks = portalUsers.length ? await safe(() => supabase.from('portal_user_properties')
    .select('portal_user_id, property_id').in('portal_user_id', portalUsers.map((p) => p.id)).is('revoked_at', null)) : [];
  const grouping = Lots.ownerRecordGrouping({ contact, lots, tenures, verifications, portalLinks });
  const possible_matches = await possibleMatches(contact);

  const correspondence = await homeownerCorrespondence(contactId);
  return {
    contact,
    lots: lotsOut,
    former_lots: formerOut,
    grouping,
    possible_matches,
    homeowner_correspondence: correspondence,
    note: 'Each property is its own account. Balances are listed per property and never added together; a credit on one property does not offset a balance on another.',
  };
}

// One lot, for this owner's period on it.
async function assembleLot(contactId, propertyId) {
  const lots = await contactLots(contactId);
  const lot = lots.find((l) => l.property_id === propertyId);
  if (!lot) return null;
  const pid = lot.property_id;
  const period = { start_date: lot.start_date, end_date: lot.end_date };
  const L = require('../lib/ar/current_owner_ledger');

  // ── Account: balance + COMPLETE activity, this owner's tenure only ──────────
  const ar = { kind: lot.current ? 'current_owner' : 'former_owner', tenure_id: lot.tenure_id, balance_cents: null, as_of: null, transactions: [], error: null };
  try {
    if (lot.current) {
      const bal = await L.currentOwnerBalance(supabase, pid);
      ar.balance_cents = bal ? bal.balance_cents : null;
      ar.as_of = bal ? String(bal.most_recent_txn_date || '').slice(0, 10) || null : null;
      ar.tenure_id = bal && bal.tenure_id ? bal.tenure_id : lot.tenure_id;
      ar.transactions = await L.currentOwnerActivity(supabase, pid, { ascending: false });
    } else if (lot.tenure_id) {
      // A lot they sold: the ledger of THEIR period (committed rows on their tenure).
      const { fetchAllQuery } = require('../lib/db/fetch_all');
      const rows = await fetchAllQuery(() => supabase.from('homeowner_transactions')
        .select('id, source_batch_id, transaction_date, description, txn_type, charge_category, amount_cents, created_at, tenure_id')
        .eq('tenure_id', lot.tenure_id), { orderBy: 'id' });
      const batchIds = [...new Set(rows.map((r) => r.source_batch_id).filter(Boolean))];
      const batches = batchIds.length ? await must(() => supabase.from('transaction_upload_batches').select('id, status').in('id', batchIds), 'batches') : [];
      const committed = new Set(batches.filter((b) => b.status === 'committed').map((b) => b.id));
      ar.transactions = rows.filter((r) => committed.has(r.source_batch_id))
        .sort((a, b) => String(b.transaction_date).localeCompare(String(a.transaction_date)) || String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)));
      const fb = await must(() => supabase.from('v_former_owner_ledger_balances').select('balance_cents, most_recent_txn_date').eq('tenure_id', lot.tenure_id), 'former balance');
      ar.balance_cents = fb.length ? fb.reduce((s, r) => s + (Number(r.balance_cents) || 0), 0) : null;
      ar.as_of = fb.length ? fb.map((r) => String(r.most_recent_txn_date || '').slice(0, 10)).sort().pop() : null;
    }
  } catch (e) {
    ar.error = 'This property\'s account could not be read right now.';
    console.warn('[homeowner360] lot ledger not read:', e.message);
  }
  ar.buckets = Object.fromEntries(Object.entries(Lots.activityBuckets(ar.transactions)).map(([k, v]) => [k, { count: v.count, total_cents: v.total_cents }]));

  // ── Collections, payment plans, enforcement flags (this lot) ───────────────
  const collections = lot.current ? await safe(() => supabase.from('ar_account_collections')
    .select('property_id, collection_status, status_since, bankruptcy_petition_date, bankruptcy_chapter, bankruptcy_case_number, bankruptcy_dismissed_date, bankruptcy_discharge_date, notes, updated_at')
    .eq('property_id', pid).neq('collection_status', 'none')) : [];
  const paymentPlans = (await safe(() => supabase.from('payment_plans')
    .select('id, status, total_amount_cents, down_payment_cents, installment_amount_cents, num_installments, frequency, start_date, next_due_date, end_date, balance_remaining_cents, terms_summary, source_document_path, updated_at')
    .eq('property_id', pid).order('status', { ascending: true }).order('updated_at', { ascending: false }).limit(20)))
    .filter((p) => Lots.inTenure(p.start_date || p.updated_at, period));
  const flags = lot.current ? await safe(() => supabase.from('property_enforcement_states')
    .select('state, started_at, ended_at, property_id').eq('property_id', pid).is('ended_at', null)) : [];
  let amenity = null;
  if (lot.current) { try { amenity = await evaluateAmenityAccess(supabase, { propertyId: pid, communityId: lot.community_id }); } catch (_) { amenity = null; } }

  // ── Violations (+ observation detail, inspection photo, letters) ───────────
  let violations = (await safe(() => supabase.from('violations')
    .select('id, current_stage, opened_at, resolved_at, resolved_via, resolved_notes, quality_status, primary_category_id, property_id, opened_from_observation_id, sent_to_attorney_at, attorney_firm')
    .eq('property_id', pid).order('opened_at', { ascending: false }).limit(100)));
  const catIds = [...new Set(violations.map((v) => v.primary_category_id).filter(Boolean))];
  const cats = catIds.length ? await safe(() => supabase.from('enforcement_categories').select('id, label').in('id', catIds)) : [];
  const catLabel = Object.fromEntries(cats.map((c) => [c.id, c.label]));
  const obsIds = [...new Set(violations.map((v) => v.opened_from_observation_id).filter(Boolean))];
  const obs = obsIds.length ? await safe(() => supabase.from('property_observations').select('id, ai_description, inspection_photo_id').in('id', obsIds)) : [];
  const obsById = Object.fromEntries(obs.map((o) => [o.id, o]));
  const photoIds = [...new Set(obs.map((o) => o.inspection_photo_id).filter(Boolean))];
  const photos = photoIds.length ? await safe(() => supabase.from('inspection_photos').select('id, storage_path, captured_at').in('id', photoIds)) : [];
  const photoById = Object.fromEntries(photos.map((p) => [p.id, p]));
  violations = violations.map((v) => {
    const o = obsById[v.opened_from_observation_id];
    const ph = o && o.inspection_photo_id ? photoById[o.inspection_photo_id] : null;
    // A superseded record (deduped) or a terminal stage is NOT open (Ed 2026-07-23).
    const terminal = ['cured', 'closed', 'voided'].includes(v.current_stage);
    const superseded = v.quality_status === 'superseded';
    const open = !v.resolved_at && !terminal && !superseded;
    return {
      ...v, category: catLabel[v.primary_category_id] || 'Violation', open,
      status_label: open ? null : superseded ? 'duplicate' : v.current_stage === 'voided' ? 'voided' : 'resolved',
      detail: o ? o.ai_description : null, photo_path: ph ? ph.storage_path : null, photo_captured_at: ph ? ph.captured_at : null,
    };
  })
    // This owner's period: a case opened before they owned the lot stays with the
    // prior owner's history, unless it is still open (it runs with the lot).
    .filter((v) => Lots.inTenure(v.opened_at, period) || (lot.current && v.open));

  // ── The lot's correspondence and requests (this owner's period) ────────────
  const interactionsRaw = (await safe(() => supabase.from('interactions')
    .select('id, type, direction, subject, content, delivery_method, status, sent_at, mailed_at, printed_at, postmark_date, certified_tracking_number, created_at, updated_at, violation_id, sent_by_user_id, property_id, contact_id')
    .eq('property_id', pid).order('created_at', { ascending: false }).limit(100)))
    .filter((it) => Lots.inTenure(it.sent_at || it.created_at, period));
  const emails = (await safe(() => supabase.from('email_messages')
    .select('direction, mailbox, sender_email, subject, ai_summary, classification, received_at, resolved_property_id')
    .eq('resolved_property_id', pid).order('received_at', { ascending: false }).limit(60)))
    .filter((e) => Lots.inTenure(e.received_at, period));
  const emailAttachments = (await safe(() => supabase.from('email_attachments')
    .select('id, filename, mime, size_bytes, storage_path, is_image, sender_email, created_at, email_message_id, resolved_property_id')
    .eq('resolved_property_id', pid).order('created_at', { ascending: false }).limit(60)))
    .filter((a) => Lots.inTenure(a.created_at, period));
  await signAttachmentUrls(emailAttachments);

  // Letters per violation (only letters that actually went out), certified letter per violation.
  const { letterMailState, letterStageOf, mustGoCertified } = require('../lib/enforcement/letter_stage');
  const lettersByViolation = {};
  for (const it of interactionsRaw) {
    if (it.violation_id && it.content && /\.pdf$/i.test(it.content) && /letter/i.test(it.type || '') && letterWentOut(it)) {
      (lettersByViolation[it.violation_id] = lettersByViolation[it.violation_id] || []).push({
        path: it.content, sent_at: it.sent_at || it.mailed_at || it.printed_at || it.created_at || null, mail_state: letterMailState(it),
      });
    }
  }
  for (const vid of Object.keys(lettersByViolation)) lettersByViolation[vid].sort((a, b) => String(b.sent_at || '').localeCompare(String(a.sent_at || '')));
  const CERT_SKIP_STATUS = new Set(['rejected', 'failed', 'cancelled', 'error', 'superseded']);
  const certifiedByViolation = {};
  for (const it of interactionsRaw) {
    if (!it.violation_id) continue;
    if (!(mustGoCertified(letterStageOf(it)) || it.delivery_method === 'certified_mail')) continue;
    if (it.status && CERT_SKIP_STATUS.has(String(it.status))) continue;
    const cur = certifiedByViolation[it.violation_id]; const ts = it.created_at || it.sent_at || '';
    if (!cur || String(ts) > String(cur._ts)) {
      certifiedByViolation[it.violation_id] = { interaction_id: it.id, status: it.status || null, certified_tracking_number: it.certified_tracking_number || null, mailed_at: it.mailed_at || null, postmark_date: it.postmark_date || null, _ts: ts };
    }
  }
  violations = violations.map((v) => {
    const cl = certifiedByViolation[v.id]; if (cl) delete cl._ts;
    const letters = lettersByViolation[v.id] || [];
    return { ...v, letters, letter_path: (letters[0] && letters[0].path) || null, certified_letter: cl || null };
  });
  const interactions = await withAuthors(interactionsRaw);

  // ── ACC (canonical acc_decisions, matched to this lot by community + address) ─
  const arc = [];
  if (lot.community_id && lot.address) {
    let rows = [];
    try { rows = await require('../lib/acc/address_cases').accCasesForAddress(supabase, { communityId: lot.community_id, address: lot.address, select: 'letter_body' }); }
    catch (e) { console.warn('[homeowner360] ACC cases not read:', e.message); }
    for (const d of rows) {
      const decided = d.status === 'decided';
      arc.push({
        source: d.community_application_id ? 'portal' : 'acc', id: d.id, reference: d.reference_number, project: d.project_summary || null,
        status: decided ? 'decided' : 'pending', decision: d.decision_type || null,
        submitted_at: d.created_at, decided_at: (d.effective && d.effective.finalized_at) || d.decided_at || (decided ? d.created_at : null),
        original_decision: d.original_decision_type || null, original_decided_at: d.effective ? d.decided_at : null,
        conditions: (decided && /condition/i.test(String(d.decision_type || ''))) ? ((d.effective ? d.effective.letter_text : d.letter_body) || null) : null,
        // An approval runs with the lot; one made before this owner is labeled, not hidden.
        before_this_owner: !!(lot.start_date && d.created_at && String(d.created_at).slice(0, 10) < lot.start_date),
      });
    }
  }
  arc.sort((a, b) => String(b.submitted_at || '').localeCompare(String(a.submitted_at || '')));

  // ── Files, photos, pool access (this lot) ──────────────────────────────────
  const attachments = await safe(() => supabase.from('account_attachments')
    .select('id, kind, file_path, mime_type, original_name, caption, captured_by, captured_at, property_id')
    .eq('property_id', pid).order('captured_at', { ascending: false }).limit(100));
  const inspectionPhotos = (await safe(() => supabase.from('inspection_photos')
    .select('id, inspection_id, captured_at, reviewer_confirmed_property_id, polygon_match_property_id')
    .or(`reviewer_confirmed_property_id.eq.${pid},polygon_match_property_id.eq.${pid}`)
    .order('captured_at', { ascending: false }).limit(30)))
    // A reviewer's confirmed property wins over the polygon match (same rule as loadClosureEvidence).
    .map((p) => ({ ...p, property_id: p.reviewer_confirmed_property_id || p.polygon_match_property_id || null }))
    .filter((p) => p.property_id === pid);
  const poolAccess = lot.current ? await safe(() => supabase.from('pool_access')
    .select('form_type, fob_tag_number, season_year, extended_hours_detail, authorized_persons, status, form_signed_date')
    .eq('property_id', pid).order('status', { ascending: true }).limit(50)) : [];

  // ── Ownership and closing history of the lot ───────────────────────────────
  const tenures = await safe(() => supabase.from('ownership_tenures')
    .select('id, kind, start_date, end_date, vantaca_account_id, origin, start_date_basis').eq('property_id', pid).order('start_date', { ascending: false }));
  const owners = await safe(() => supabase.from('property_ownerships')
    .select('tenure_id, contact_id, is_primary, start_date, end_date, source, contacts(full_name)').eq('property_id', pid));
  const sales = await safe(() => supabase.from('home_sales')
    .select('id, status, closing_date, seller_name, buyer_name, request_received_at, seller_final_balance_cents').eq('property_id', pid).order('created_at', { ascending: false }).limit(10));
  const ownership_history = {
    periods: tenures.map((t) => ({
      tenure_id: t.id, kind: t.kind, start_date: t.start_date, end_date: t.end_date, account: t.vantaca_account_id || null, start_basis: t.start_date_basis || null,
      owners: owners.filter((o) => o.tenure_id === t.id).map((o) => ({ contact_id: o.contact_id, name: o.contacts ? o.contacts.full_name : null, is_primary: !!o.is_primary })),
      this_owner: t.id === lot.tenure_id,
    })),
    sales: sales.map((s) => ({ status: s.status, closing_date: s.closing_date, requested: s.request_received_at, seller: s.seller_name, buyer: s.buyer_name, seller_final_balance_cents: s.seller_final_balance_cents })),
  };

  // At-attorney summary for this lot (collections track + DRV track).
  const drvAtAttorney = violations.filter((v) => v.sent_to_attorney_at && v.open);
  const accountAtLegal = flags.some((f) => ['at_legal', 'lien_filed', 'judgment'].includes(f.state))
    || collections.some((c) => ['with_attorney', 'lien_filed', 'foreclosure', 'bankruptcy'].includes(c.collection_status));
  const at_attorney = {
    any: drvAtAttorney.length > 0 || accountAtLegal, collections: accountAtLegal, drv: drvAtAttorney.length > 0, drv_count: drvAtAttorney.length,
    firm: (drvAtAttorney.find((v) => v.attorney_firm) || {}).attorney_firm || null,
    drv_categories: drvAtAttorney.map((v) => v.category),
  };

  return {
    lot: { property_id: pid, address: lot.address, community_id: lot.community_id, community: lot.community, current: lot.current, start_date: lot.start_date, end_date: lot.end_date, tenure_id: lot.tenure_id, ownership_source: lot.source, is_primary: lot.is_primary },
    ar, amenity, flags, collections, paymentPlans, violations, arc, interactions, emails, emailAttachments, attachments, inspectionPhotos, poolAccess, ownership_history, at_attorney,
  };
}

// GET /profile/:contactId — the homeowner (contact + relationship). No combined
// balance and no property-specific detail: each lot is opened on its own.
router.get('/profile/:contactId', async (req, res) => {
  try {
    const data = await assembleHomeowner(req.params.contactId);
    if (!data) return res.status(404).json({ error: 'not_found' });
    res.json(data);
  } catch (err) {
    console.error('[homeowner360] profile failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /profile/:contactId/lot/:propertyId — one of this homeowner's lots (current
// or one they used to own). A lot that is not theirs is refused, never shown.
router.get('/profile/:contactId/lot/:propertyId', async (req, res) => {
  try {
    const data = await assembleLot(req.params.contactId, req.params.propertyId);
    if (!data) return res.status(404).json({ error: 'not_this_homeowners_property', detail: 'That property is not on this homeowner\'s ownership records.' });
    res.json(data);
  } catch (err) {
    console.error('[homeowner360] lot profile failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /file?kind=letter|photo&path=<storage_path>
// Serves the actual artifact behind a 360 row: the violation-letter PDF that
// was sent (interactions.content, bucket 'violation-letters') or the inspection
// photo (inspection_photos.storage_path, bucket 'documents'). Redirects to a
// short-lived signed URL so staff can open/print/discuss it. Staff-gated by the
// global staff cookie (the 360 is a staff surface).
// The path is never trusted: it must resolve to a real record of the kind asked
// for, in an association Bedrock manages, and a restricted document (a signed
// tax return) needs the owner's signed-in token. Only the record's stored path
// is signed. (lib/documents/signed_access.js; Ed 2026-10-19.)
router.get('/file', async (req, res) => {
  try {
    const path = req.query.path;
    if (!req.query.kind || !path) return res.status(400).json({ error: 'kind (letter|photo|document) and path required' });
    const { getAuthedUser, OWNER_EMAIL } = require('./_require_admin');
    const u = await getAuthedUser(req);
    const isOwner = !!(u && u.role === 'admin' && String(u.email || '').toLowerCase() === String(OWNER_EMAIL).toLowerCase());
    const { authorizeFileLink } = require('../lib/documents/signed_access');
    const auth = await authorizeFileLink(supabase, { kind: String(req.query.kind), path: String(path), viewer: u ? (u.full_name || u.email) : null, isOwner, mcId: require('../lib/company').BEDROCK_MGMT_CO_ID });
    if (!auth.ok) {
      if (auth.status === 404 && /text\/html/.test(req.headers.accept || '')) {
        return res.status(404).type('html').send('<div style="font-family:system-ui,Arial,sans-serif;max-width:520px;margin:60px auto;padding:24px;text-align:center;color:#334155;"><h2 style="color:#0B1D34;">This file isn’t available</h2><p>There is no file on record at that link, or you do not have access to it.</p></div>');
      }
      return res.status(auth.status).json({ error: auth.error, detail: auth.detail });
    }
    const bucket = auth.bucket;
    // download=1 forces a "Save As" (Content-Disposition: attachment) with a
    // friendly filename, so staff can grab the letter to send to a homeowner
    // instead of it opening inline. name= sets the filename; sanitized here.
    let opts;
    if (req.query.download) {
      let fname = String(req.query.name || String(path).split('/').pop() || 'document')
        .replace(/[^\w.\-() ]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!fname) fname = 'document';
      if (!/\.pdf$/i.test(fname)) fname += '.pdf';
      opts = { download: fname };
    }
    const { data, error } = await supabase.storage.from(bucket).createSignedUrl(auth.path, 60 * 60, opts);
    if (error || !data || !data.signedUrl) {
      // Opened in a browser tab — show a readable message, not raw JSON. Happens
      // when a letter row points at a PDF that was never written (a failed/caught
      // letter). (Ed 2026-08-01.)
      if (/text\/html/.test(req.headers.accept || '')) {
        return res.status(404).type('html').send('<div style="font-family:system-ui,Arial,sans-serif;max-width:520px;margin:60px auto;padding:24px;text-align:center;color:#334155;"><h2 style="color:#0B1D34;">This letter isn’t available</h2><p>The PDF for this letter couldn’t be found — it was likely a draft that never completed or a letter that was cancelled before it was produced. Nothing was sent.</p></div>');
      }
      return res.status(404).json({ error: 'file_not_found' });
    }
    res.redirect(data.signedUrl);
  } catch (err) {
    console.error('[homeowner360] file failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /email-letter — drop a letter that's already on file into an email DRAFT
// to the homeowner (from Claire, the letter PDF attached), queued in the Draft
// Queue for review. NOTHING sends from here — a human releases it. Turns "send
// this letter to the owner" into one click from the 360 instead of download →
// compose → attach by hand. (Ed 2026-08-01.)
router.post('/email-letter', express.json(), async (req, res) => {
  try {
    // Was already strict before Phase 2; stays strict whatever H360_AUTH_MODE says.
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return; // 403 already sent
    const b = req.body || {};
    const letterPath = b.letter_path;
    const toEmail = String(b.to_email || '').trim();
    if (!letterPath) return res.status(400).json({ error: 'letter_path_required', detail: 'No letter to send.' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(toEmail)) return res.status(400).json({ error: 'no_recipient', detail: 'Add or type a valid email for this homeowner first.' });

    let contact = null;
    if (b.contact_id) { const { data } = await supabase.from('contacts').select('id, full_name, preferred_name').eq('id', b.contact_id).maybeSingle(); contact = data; }
    let community = null, propAddr = null;
    if (b.property_id) { const { data } = await supabase.from('properties').select('street_address, community:community_id(id, name)').eq('id', b.property_id).maybeSingle(); if (data) { propAddr = data.street_address; community = data.community; } }

    const first = (contact && require('../lib/email/salutation').firstKnownName([contact.preferred_name, contact.full_name])) || 'there';
    const commName = community && community.name ? community.name : null;
    const bodyText = (b.note && String(b.note).trim())
      || `Hi ${first},\n\nPlease see the attached letter${propAddr ? ` regarding ${propAddr}` : ''}. If you have any questions or would like to discuss it, just reply to this email and we'll be glad to help.`;
    const subject = `Letter regarding ${propAddr || 'your property'}${commName ? ` — ${commName}` : ''}`.slice(0, 160);
    const fname = (`${String(b.letter_label || 'Letter')} ${new Date().toISOString().slice(0, 10)}`
      .replace(/[^\w.\-() ]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 110)) + '.pdf';

    const graphSend = require('../lib/email/graph_send');
    const { queueDraft } = require('../lib/email/outbound_drafts');
    const q = await queueDraft({
      communityId: community && community.id ? community.id : null, communityName: commName,
      persona: 'claire', fromMailbox: graphSend.CLAIRE_MAILBOX,
      toEmail, toName: contact && contact.full_name ? contact.full_name : null,
      subject, bodyText,
      // The letter lives in the violation-letters bucket, not documents — the
      // release path honors a.bucket (email_drafts.js). (Ed 2026-08-01.)
      attachments: [{ name: fname, storage_path: letterPath, mime: 'application/pdf', bucket: 'violation-letters' }],
      relatedType: 'homeowner_letter', relatedId: b.contact_id || null,
      sourceEmailRef: `homeowner_letter:${letterPath}`, // idempotent: one draft per letter
      draftKind: 'homeowner_letter', draftReason: 'Letter to homeowner — review before sending',
      createdBy: actor.name,
    });
    if (q.status === 'skipped' && q.reason === 'no_table') return res.status(400).json({ error: 'draft_queue_unavailable', detail: 'The Draft Queue isn’t set up yet.' });
    if (q.status !== 'queued' && q.status !== 'exists') return res.status(500).json({ error: 'queue_failed', detail: q.error || 'Could not draft the email.' });
    res.json({ ok: true, to: toEmail, already: q.status === 'exists' });
  } catch (err) {
    console.error('[homeowner360] email-letter failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// AI recap for ONE lot: what to know before you talk to this owner about this
// property. Grounded strictly in that lot's facts (never another lot's balance,
// violations or letters). Other lots are named only so nobody assumes there are none.
function lotRecapFacts(d, { contact, otherLots = [], today = new Date().toISOString().slice(0, 10) } = {}) {
  const money = (c) => (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const openV = d.violations.filter((v) => v.open);
  const bal = d.ar.error ? 'not available (the account could not be read)' : d.ar.balance_cents == null ? 'no ledger on file for this owner' : `${money(d.ar.balance_cents)} ${d.ar.balance_cents > 0 ? '(owes)' : d.ar.balance_cents < 0 ? '(credit)' : ''}`;
  return `Today's date: ${today} (use for any recency judgment; do not guess relative dates)
HOMEOWNER: ${contact.full_name}
THIS PROPERTY: ${d.lot.address}${d.lot.community ? ` (${d.lot.community})` : ''}; ${d.lot.current ? `owner since ${d.lot.start_date || 'unknown'}` : `FORMER owner, ${d.lot.start_date || '?'} to ${d.lot.end_date || '?'}`}
Other properties on this owner's record (separate accounts, NOT part of these facts): ${otherLots.map((l) => l.address).join('; ') || 'none'}
This property's balance: ${bal}
Enforcement flags: ${d.flags.map((f) => f.state).join(', ') || 'none'}
Legal / collection status (STAFF-ONLY, at attorney): ${(d.collections || []).map((c) => `${c.collection_status}${c.status_since ? ' since ' + String(c.status_since).slice(0, 10) : ''}${c.collection_status === 'bankruptcy' ? ' — AUTOMATIC STAY, do not attempt to collect or send notices' : ''}${c.notes ? ' — ' + String(c.notes).slice(0, 160) : ''}`).join(' | ') || 'none'}
Deed-restriction cases at attorney (STAFF-ONLY): ${d.at_attorney && d.at_attorney.drv ? `${d.at_attorney.drv_count} case(s) with counsel — ${d.at_attorney.drv_categories.join(', ')}. Do NOT contact the homeowner directly on these; route through the attorney.` : 'none'}
Payment plan: ${(d.paymentPlans || []).filter((p) => p.status === 'active').map((p) => `ACTIVE — ${p.installment_amount_cents ? money(p.installment_amount_cents) + '/' + (p.frequency || 'monthly') : 'installments'}${p.num_installments ? ' x' + p.num_installments : ''}${p.next_due_date ? ', next due ' + String(p.next_due_date).slice(0, 10) : ''}${p.terms_summary ? ' — ' + String(p.terms_summary).slice(0, 140) : ''}`).join(' | ') || 'none on file'}
Open violations (${openV.length}): ${openV.map((v) => `${v.category} @ ${v.current_stage}, opened ${(v.opened_at || '').slice(0, 10)}`).join('; ') || 'none'}
Violation history (${d.violations.length} total): ${d.violations.slice(0, 12).map((v) => `${v.category} [${v.open ? 'open ' + v.current_stage : 'resolved'}]`).join('; ')}
Recent payments/charges: ${d.ar.transactions.slice(0, 8).map((t) => `${(t.transaction_date || '').slice(0, 10)} ${LedgerLine.label(t)} ${money(Number(t.amount_cents) || 0)}`).join('; ') || 'none'}
ARC/ACC (${d.arc.length} on file): ${(() => {
  const pend = (d.arc || []).filter((a) => a.status === 'pending');
  const cond = (d.arc || []).filter((a) => a.status === 'decided' && a.conditions);
  const parts = [];
  if (pend.length) parts.push('PENDING — ' + pend.map((a) => `${a.project || 'application'} submitted ${(a.submitted_at || '').slice(0, 10)} (${Math.max(0, Math.round((Date.parse(today) - Date.parse(String(a.submitted_at || '').slice(0, 10))) / 864e5))} days, no decision yet)`).join('; '));
  if (cond.length) parts.push('APPROVED WITH CONDITIONS on file (check compliance if a violation relates to it) — ' + cond.map((a) => a.project || a.reference || 'application').join(', '));
  return parts.join(' | ') || 'none';
})()}
Recent correspondence about this property: ${[...d.interactions.slice(0, 10).map((i) => `${(i.created_at || '').slice(0, 10)} ${i.type} ${i.direction}${i.subject ? ' — ' + i.subject : ''}`), ...d.emails.slice(0, 8).map((e) => `${(e.received_at || '').slice(0, 10)} email ${e.direction} — ${e.ai_summary || e.subject || ''}`)].join(' | ') || 'none'}`;
}

const LOT_RECAP_SYSTEM = `You are briefing a Bedrock Association Management team member who is about to talk to this homeowner about ONE property. Write a SHORT internal briefing — direct, factual, no fluff. Ground EVERYTHING strictly in the facts provided; never invent history, amounts, or temperament that isn't in the data. If something isn't in the data, don't mention it.

PROPERTY SCOPE — READ FIRST:
- Every fact below is about THIS PROPERTY only. Each property is its own account.
- Never combine, add or net balances across properties, and never say a credit on another property offsets anything here. Do not guess at the other properties' balances, violations or history; they are not in these facts.
- If the owner has other properties, you may say so in one short clause ("also owns <address>, a separate account").

Cover, in a few tight sentences (not a list unless it helps):
- Who they are for this property (property, community, how long if known).
- Money on this property: do they owe, are they current, any collections/legal flag.
- Enforcement on this property: any open violations and what they're for; whether there's a pattern (repeat categories) or they resolve quickly.
- Anything they've raised about this property (complaints/requests in the correspondence).
- The single most important thing to know before this conversation.

If the record is thin, say so plainly ("Not much history on file"). No greeting, no sign-off — just the briefing.`;

async function lotRecap(contactId, propertyId) {
  const contactRows = await safe(() => supabase.from('contacts').select('id, full_name').eq('id', contactId).limit(1));
  if (!contactRows[0]) return null;
  const d = await assembleLot(contactId, propertyId);
  if (!d) return null;
  const otherLots = (await contactLots(contactId)).filter((l) => l.current && l.property_id !== propertyId);
  const facts = lotRecapFacts(d, { contact: contactRows[0], otherLots });
  const resp = await anthropic.messages.create({
    model: aiRoute('homeowner_360.summary'), max_tokens: 500,
    system: LOT_RECAP_SYSTEM,
    messages: [{ role: 'user', content: [{ type: 'text', text: facts }] }],
  });
  return { recap: (resp.content[0] && resp.content[0].text || '').trim(), property_id: propertyId, address: d.lot.address };
}

// GET /recap/:contactId/lot/:propertyId — the per-lot AI briefing.
router.get('/recap/:contactId/lot/:propertyId', async (req, res) => {
  try {
    const r = await lotRecap(req.params.contactId, req.params.propertyId);
    if (!r) return res.status(404).json({ error: 'not_this_homeowners_property' });
    res.json(r);
  } catch (err) {
    console.error('[homeowner360] recap failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /recap/:contactId — kept for old links: a one-property owner gets that
// property's recap; an owner of several must name the property (never a merged recap).
router.get('/recap/:contactId', async (req, res) => {
  try {
    const current = (await contactLots(req.params.contactId)).filter((l) => l.current);
    if (current.length !== 1) {
      return res.status(400).json({ error: 'property_required', detail: 'Pick a property: each property has its own recap.', lots: current.map((l) => ({ property_id: l.property_id, address: l.address })) });
    }
    const r = await lotRecap(req.params.contactId, current[0].property_id);
    if (!r) return res.status(404).json({ error: 'not_found' });
    res.json(r);
  } catch (err) {
    console.error('[homeowner360] recap failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:contactId/note — add a staff note. Writes to the canonical interactions
// ledger (type internal_note) so it shows on the 360 AND anywhere else that
// reads the ledger — one source of truth, no Vantaca-style silo. A note is filed
// to the property it was written on (body.property_id, one of this homeowner's
// lots); with no property named it is a homeowner-level note, unless they own
// exactly one lot. Never silently filed to "the primary" of several lots.
router.post('/:contactId/note', express.json(), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res); if (!actor) return;
    const body = (req.body && req.body.content ? String(req.body.content) : '').trim();
    if (!body) return res.status(400).json({ error: 'content_required' });
    const props = await ownedProperties(req.params.contactId);
    const askedFor = req.body && req.body.property_id ? String(req.body.property_id) : null;
    const lot = askedFor ? props.find((p) => p.property_id === askedFor) : (props.length === 1 ? props[0] : null);
    if (askedFor && !lot) return res.status(400).json({ error: 'not_this_homeowners_property', detail: 'That property is not one of this homeowner\'s current properties.' });
    const communities = [...new Set(props.map((p) => p.community_id).filter(Boolean))];
    const { data, error } = await supabase.from('interactions').insert({
      type: 'internal_note', direction: 'internal',
      contact_id: req.params.contactId,
      property_id: lot ? lot.property_id : null,
      community_id: lot ? lot.community_id : (communities.length === 1 ? communities[0] : null),
      subject: (req.body && req.body.subject) ? String(req.body.subject).slice(0, 200) : 'Note',
      content: body,
      source: 'manual',
      // The author is the signed-in employee. (Before Phase 2 this read actor.id,
      // which getAuthedUser never set, so no note ever recorded its author.)
      sent_by_user_id: actor.id,
      notes: 'via Homeowner 360',
    }).select('id, created_at').single();
    if (error) throw error;
    res.json({ ok: true, note: data, author: actor.authenticated ? actor.name : null });
  } catch (err) {
    console.error('[homeowner360] note failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// -- Mailing address (Ed 2026-10-27, migration 549) ---------------------------
// The homeowner's MAILING address only. The property's physical address, the
// ownership history and the assessment account are never touched here. Every
// change goes through set_contact_mailing_address(), which writes the contact,
// the address history, the letter flags and the audit event in one transaction.
const { mailingAddressOf } = require('../lib/mail/mailing_address');
const MAILING_FIELDS = ['street', 'unit', 'city', 'state', 'zip', 'country'];
// A database refusal from the 549 functions ('mailing_address: ...') -> a 400 the
// employee can act on; a missing function -> the migration is not applied yet.
function mailingRpcError(res, error) {
  const msg = String((error && error.message) || '');
  if (/mailing_address: /.test(msg)) {
    const detail = msg.replace(/^.*mailing_address: /, '');
    const status = /not found/.test(detail) ? 404 : /active employee/.test(detail) ? 403 : /already verified/.test(detail) ? 409 : 400;
    return res.status(status).json({ error: 'mailing_address_refused', detail: detail.charAt(0).toUpperCase() + detail.slice(1) + '.' });
  }
  if (error && (error.code === 'PGRST202' || error.code === '42883')) {
    return res.status(503).json({ error: 'migration_pending', detail: 'Mailing address editing turns on once migration 549 is applied (Documents → Review → Approve & Apply). Nothing was changed.' });
  }
  return null;
}

// GET /:contactId/mailing-address — the current mailing address (and where it
// came from), the lots this person receives mail for, co-owners on those lots
// with their own addresses, the change history and letters awaiting a check.
router.get('/:contactId/mailing-address', async (req, res) => {
  try {
    const cid = req.params.contactId;
    const { data: c, error } = await supabase.from('contacts').select('*').eq('id', cid).maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'not_found' });
    const owns = await safe(() => supabase.from('property_ownerships')
      .select('property_id, is_primary, properties(id, street_address, unit, city, state, zip, communities(name))')
      .eq('contact_id', cid).is('end_date', null));
    const pids = owns.map((o) => o.property_id);
    const recipients = pids.length ? await safe(() => supabase.from('v_current_property_owners').select('property_id, owner_contact_id').in('property_id', pids)) : [];
    const coOwners = pids.length ? await safe(() => supabase.from('property_ownerships')
      .select('property_id, is_primary, contacts(id, full_name, mailing_address, mailing_street, mailing_city, mailing_state, mailing_zip)')
      .in('property_id', pids).is('end_date', null).neq('contact_id', cid)) : [];
    let migrationApplied = true;
    const hist = await supabase.from('contact_mailing_address_changes')
      .select('id, kind, previous_address, new_address, reason, changed_by_name, writer, created_at')
      .eq('contact_id', cid).order('created_at', { ascending: false }).limit(50);
    if (hist.error) migrationApplied = false;
    const reviews = migrationApplied ? await safe(() => supabase.from('mailing_address_letter_reviews')
      .select('id, letter_kind, interaction_id, collection_notice_id, letter_state, property_id, created_at, resolved_at, resolution_reason, previous_address, new_address')
      .eq('contact_id', cid).order('created_at', { ascending: false }).limit(100)) : [];
    const firstProp = owns[0] && owns[0].properties;
    const current = mailingAddressOf(c, firstProp || null);
    res.json({
      contact_id: c.id, name: c.full_name, migration_applied: migrationApplied,
      current: { ...current, updated_at: c.mailing_address_updated_at || null },
      fields: { street: c.mailing_street || '', unit: c.mailing_unit || '', city: c.mailing_city || '', state: c.mailing_state || '', zip: c.mailing_zip || '', country: c.mailing_country || 'US' },
      properties: owns.filter((o) => o.properties).map((o) => {
        const p = o.properties;
        const rec = recipients.find((r) => r.property_id === o.property_id);
        return {
          property_id: o.property_id, community: p.communities ? p.communities.name : null, is_primary: o.is_primary,
          property_address: `${p.street_address}${p.unit ? ' #' + p.unit : ''}, ${p.city || ''} ${p.state || ''} ${p.zip || ''}`.replace(/\s+/g, ' ').trim(),
          receives_association_mail: !!(rec && rec.owner_contact_id === cid),
        };
      }),
      co_owners: coOwners.filter((o) => o.contacts).map((o) => ({
        contact_id: o.contacts.id, name: o.contacts.full_name, property_id: o.property_id, is_primary: o.is_primary,
        mailing: mailingAddressOf(o.contacts, null, { allowPropertyFallback: false }).text || null,
      })),
      history: hist.data || [],
      letters_to_verify: reviews.filter((r) => !r.resolved_at),
      letters_verified: reviews.filter((r) => r.resolved_at).slice(0, 20),
    });
  } catch (err) {
    console.error('[homeowner360] mailing-address read failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:contactId/mailing-address — staff change the homeowner's mailing address.
// Body: { street, unit, city, state, zip, country, reason }. The actor is the
// signed-in employee (never the body); always enforced, because every change
// must name who made it.
router.post('/:contactId/mailing-address', express.json(), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return;
    const b = req.body || {};
    const reason = bodyReason(req);
    if (!reason) return res.status(400).json({ error: 'reason_required', detail: 'Say why the mailing address is changing (for example: owner called, returned mail, deed shows new address).' });
    const v = {};
    for (const k of MAILING_FIELDS) {
      const raw = b[k] == null ? '' : b[k];
      if (typeof raw !== 'string') return res.status(400).json({ error: 'invalid_input', detail: `${k} must be text.` });
      v[k] = raw.trim();
    }
    if (!v.street || !v.city) return res.status(400).json({ error: 'invalid_input', detail: 'Street and city are required.' });
    const { data, error } = await supabase.rpc('set_contact_mailing_address', {
      p_contact_id: req.params.contactId, p_street: v.street, p_unit: v.unit || null, p_city: v.city, p_state: v.state || null,
      p_zip: v.zip || null, p_country: v.country || null, p_reason: reason, p_actor: actor.id, p_route: routeOf(req),
    });
    if (error) {
      if (mailingRpcError(res, error)) return;
      throw error;
    }
    console.log('[homeowner360] mailing address', { contact_id: req.params.contactId, status: data && data.status, letters_flagged: data && data.letters_flagged, actor: actor.id });
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error('[homeowner360] mailing-address change failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /mailing-address-reviews/:id/verify — staff confirm they checked a flagged
// letter's envelope against the current mailing address. Releases only the mail
// hold the address change placed on that letter. Body: { reason }.
router.post('/mailing-address-reviews/:id/verify', express.json(), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return;
    const reason = bodyReason(req);
    if (reason.length < 5) return res.status(400).json({ error: 'reason_required', detail: 'Say how the destination was checked.' });
    const { data, error } = await supabase.rpc('resolve_mailing_address_letter_review', {
      p_review_id: req.params.id, p_reason: reason, p_actor: actor.id, p_route: routeOf(req),
    });
    if (error) {
      if (mailingRpcError(res, error)) return;
      throw error;
    }
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error('[homeowner360] mailing-address verify failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /:contactId/attachment — file a photo or PDF against the account. Camera
// capture on mobile, file upload on desktop. Stores in the 'documents' bucket +
// indexes in account_attachments, date-stamped with who + an optional caption,
// so an attorney-requested "current photo of the property at legal" is a
// defensible record on the account (not an email lost in a thread). (Ed 2026-07-14.)
router.post('/:contactId/attachment', upload.single('file'), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res); if (!actor) return;
    if (!req.file) return res.status(400).json({ error: 'file_required' });
    const mime = req.file.mimetype || '';
    const isImg = /^image\//.test(mime);
    const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(req.file.originalname || '');
    if (!isImg && !isPdf) return res.status(400).json({ error: 'unsupported_type', detail: 'Only photos (JPG/PNG/HEIC) or PDFs.' });
    const props = await ownedProperties(req.params.contactId);
    if (!props.length) return res.status(400).json({ error: 'no_property', detail: 'This homeowner has no linked property to file the photo/PDF to.' });
    const b = req.body || {};
    // A file belongs to one property: the one named, or the only one. Never a guess among several.
    const chosen = b.property_id ? props.find((p) => p.property_id === b.property_id) : (props.length === 1 ? props[0] : null);
    if (!chosen) return res.status(400).json({ error: 'property_required', detail: 'Open the property this file belongs to, then add it there.' });
    const safeName = String(req.file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const path = `account-attachments/${chosen.community_id}/${chosen.property_id}/${stamp}-${safeName}`;
    const { error: upErr } = await supabase.storage.from('documents').upload(path, req.file.buffer, { contentType: mime || (isPdf ? 'application/pdf' : 'image/jpeg'), upsert: true });
    if (upErr) throw upErr;
    const num = (v) => (v != null && v !== '' && !isNaN(parseFloat(v))) ? parseFloat(v) : null;
    const { data, error } = await supabase.from('account_attachments').insert({
      property_id: chosen.property_id, community_id: chosen.community_id, contact_id: req.params.contactId,
      kind: isImg ? 'photo' : 'document', file_path: path, mime_type: mime, original_name: req.file.originalname || null,
      caption: b.caption ? String(b.caption).slice(0, 300) : null,
      // Who added it comes from the sign-in, never from the form (a captured_by form field is ignored).
      captured_by: actor.authenticated ? actor.name : 'staff',
      gps_lat: num(b.gps_lat), gps_lng: num(b.gps_lng),
    }).select('id, kind, file_path, caption, captured_at, captured_by, original_name').single();
    if (error) throw error;
    res.json({ ok: true, attachment: data });
  } catch (err) {
    console.error('[homeowner360] attachment failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// DELETE /attachment/:id — remove a wrongly-added file (mistake correction).
// Audited (migration 545): needs a real sign-in and a reason. The audit event is
// written FIRST (with a snapshot of what is removed); if it cannot be saved,
// nothing is removed. The stored file is removed only after the index row is gone.
router.delete('/attachment/:id', express.json(), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return;
    const reason = bodyReason(req);
    if (!reason) return res.status(400).json({ error: 'reason_required', detail: 'Say why this file is being removed.' });
    const { data: row, error: rowErr } = await supabase.from('account_attachments')
      .select('id, file_path, kind, original_name, caption, captured_by, captured_at, property_id, community_id, contact_id').eq('id', req.params.id).maybeSingle();
    if (rowErr) throw rowErr;
    if (!row) return res.status(404).json({ error: 'not_found' });
    try {
      await recordAuditEvent(supabase, {
        community_id: row.community_id || null, actor_user_id: actor.id, actor_name: actor.name,
        entity_type: 'account_attachment', entity_id: row.id, action: 'attachment.deleted',
        previous_value: row, new_value: null, reason, route: routeOf(req),
      });
    } catch (auditErr) {
      console.error('[homeowner360] attachment delete audit failed, nothing removed:', auditErr.message);
      return auditFailed(res);
    }
    console.log('[homeowner360] attachment removed', { id: req.params.id, file_path: row.file_path, by: actor.name, by_user_id: actor.id });
    const { error } = await supabase.from('account_attachments').delete().eq('id', req.params.id);
    if (error) {
      // The trail is append-only, so record that the removal did not happen.
      await recordAuditEvent(supabase, {
        community_id: row.community_id || null, actor_user_id: actor.id, actor_name: actor.name,
        entity_type: 'account_attachment', entity_id: row.id, action: 'attachment.delete_failed',
        reason: `The removal did not complete; the file is still on the account (${String(error.message).slice(0, 200)})`, route: routeOf(req),
      }).catch((e) => console.error('[homeowner360] attachment delete_failed event not saved:', e.message));
      throw error;
    }
    if (row && row.file_path) { try { await supabase.storage.from('documents').remove([row.file_path]); } catch (_) { /* index gone is enough */ } }
    res.json({ ok: true });
  } catch (err) {
    console.error('[homeowner360] attachment delete failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// PATCH /note/:id — edit a staff note's text. Only internal_note type; keeps the
// original author (edit changes the words, not who logged it). (Ed 2026-08-14.)
// Audited (migration 545): needs a real sign-in and a reason; the before and after
// text are kept in audit_events. If the event cannot be saved the edit is undone.
router.patch('/note/:id', express.json(), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return;
    const content = (req.body && req.body.content ? String(req.body.content) : '').trim();
    if (!content) return res.status(400).json({ error: 'content_required' });
    const reason = bodyReason(req);
    if (!reason) return res.status(400).json({ error: 'reason_required', detail: 'Say why the note is being changed.' });
    const { data: row, error: rowErr } = await supabase.from('interactions').select('id, type, content, updated_at, community_id').eq('id', req.params.id).maybeSingle();
    if (rowErr) throw rowErr;
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.type !== 'internal_note') return res.status(403).json({ error: 'only_notes_editable', detail: 'Only staff notes can be edited here; correspondence records cannot.' });
    if ((row.content || '').trim() === content) return res.json({ ok: true, unchanged: true });
    const { error } = await supabase.from('interactions').update({ content, updated_at: new Date().toISOString() }).eq('id', req.params.id).eq('type', 'internal_note');
    if (error) throw error;
    try {
      await recordAuditEvent(supabase, {
        community_id: row.community_id || null, actor_user_id: actor.id, actor_name: actor.name,
        entity_type: 'interaction', entity_id: row.id, action: 'note.edited', field: 'content',
        previous_value: { content: row.content || null }, new_value: { content }, reason, route: routeOf(req),
      });
    } catch (auditErr) {
      console.error('[homeowner360] note edit audit failed, undoing:', auditErr.message);
      const { error: re } = await supabase.from('interactions').update({ content: row.content, updated_at: row.updated_at || null }).eq('id', row.id).eq('type', 'internal_note');
      if (re) console.error('[homeowner360] note edit undo FAILED:', { id: row.id, error: re.message });
      return auditFailed(res);
    }
    console.log('[homeowner360] note edited', { id: req.params.id, by: actor.name, by_user_id: actor.id });
    res.json({ ok: true });
  } catch (err) {
    console.error('[homeowner360] note edit failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// DELETE /note/:id — remove a staff note (mistake / no longer needed). Guarded:
// only deletes interactions of type internal_note, so letters/emails/calls and
// other record entries can never be deleted from here.
// Audited (migration 545): needs a real sign-in and a reason. The audit event,
// with the full note text, is written FIRST; if it cannot be saved nothing is deleted.
router.delete('/note/:id', express.json(), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return;
    const reason = bodyReason(req);
    if (!reason) return res.status(400).json({ error: 'reason_required', detail: 'Say why the note is being deleted.' });
    const { data: row, error: rowErr } = await supabase.from('interactions')
      .select('id, type, subject, content, contact_id, property_id, community_id, sent_by_user_id, created_at').eq('id', req.params.id).maybeSingle();
    if (rowErr) throw rowErr;
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.type !== 'internal_note') return res.status(403).json({ error: 'only_notes_deletable', detail: 'Only staff notes can be deleted here; correspondence records cannot.' });
    try {
      await recordAuditEvent(supabase, {
        community_id: row.community_id || null, actor_user_id: actor.id, actor_name: actor.name,
        entity_type: 'interaction', entity_id: row.id, action: 'note.deleted',
        previous_value: row, new_value: null, reason, route: routeOf(req),
      });
    } catch (auditErr) {
      console.error('[homeowner360] note delete audit failed, nothing deleted:', auditErr.message);
      return auditFailed(res);
    }
    const { error } = await supabase.from('interactions').delete().eq('id', req.params.id).eq('type', 'internal_note');
    if (error) {
      await recordAuditEvent(supabase, {
        community_id: row.community_id || null, actor_user_id: actor.id, actor_name: actor.name,
        entity_type: 'interaction', entity_id: row.id, action: 'note.delete_failed',
        reason: `The delete did not complete; the note is still on the account (${String(error.message).slice(0, 200)})`, route: routeOf(req),
      }).catch((e) => console.error('[homeowner360] note delete_failed event not saved:', e.message));
      throw error;
    }
    console.log('[homeowner360] note deleted', { id: req.params.id, by: actor.name, by_user_id: actor.id });
    res.json({ ok: true });
  } catch (err) {
    console.error('[homeowner360] note delete failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// Parse an uploaded email file (.msg via @kenjiuno/msgreader, .eml via
// mailparser) into a flat shape. Internal Exchange senders come as an X.500
// legacyDN, not SMTP — keep the name, drop the unusable address.
async function parseEmailFile(file) {
  const name = (file.originalname || '').toLowerCase();
  let subject = '', body = '', senderEmail = null, senderName = null, dateISO = null;
  if (name.endsWith('.eml') || /message\/rfc822/.test(file.mimetype || '')) {
    const { simpleParser } = require('mailparser');
    const p = await simpleParser(file.buffer);
    subject = p.subject || ''; body = p.text || (p.html ? String(p.html).replace(/<[^>]+>/g, ' ') : '');
    dateISO = p.date ? new Date(p.date).toISOString() : null;
    const f = p.from && p.from.value && p.from.value[0]; if (f) { senderEmail = f.address || null; senderName = f.name || null; }
  } else {
    const MsgReader = require('@kenjiuno/msgreader').default || require('@kenjiuno/msgreader');
    const d = new MsgReader(file.buffer).getFileData();
    subject = d.subject || ''; body = d.body || ''; senderName = d.senderName || null;
    senderEmail = (d.senderEmail && !/^\/o=/i.test(d.senderEmail)) ? d.senderEmail : null;
    const dt = d.messageDeliveryTime || d.clientSubmitTime || d.creationTime;
    dateISO = dt ? new Date(dt).toISOString() : null;
  }
  return { subject, body, senderEmail, senderName, dateISO };
}

// Resolve who an email is FROM (sender → contact) and who it's ABOUT (a property
// address in the body → its owner). Two distinct homeowners in the neighbor-
// complaint case. Returns { from, about } — each { contact_id, name, property_id, address } or null.
async function resolveFromAbout(parsed, addresses) {
  const out = { from: null, about: null };
  if (parsed.senderEmail && !/@bedrocktx\.com$/i.test(parsed.senderEmail)) {
    const { data } = await supabase.from('contacts').select('id, full_name')
      .or(`primary_email.ilike.${parsed.senderEmail},secondary_email.ilike.${parsed.senderEmail}`).limit(1);
    if (data && data[0]) { const owns = await ownedProperties(data[0].id); const pr = owns[0] || null; out.from = { contact_id: data[0].id, name: data[0].full_name, property_id: pr ? pr.property_id : null, address: pr ? pr.address : null }; }
  }
  for (const addr of (addresses || [])) {
    const num = (String(addr).match(/^\s*(\d{2,6})/) || [])[1];
    const street = String(addr).replace(/^\s*\d+\s*/, '').replace(/,.*$/, '').trim().split(/\s+/).slice(0, 2).join(' ');
    if (!num || !street) continue;
    const { data: props } = await supabase.from('properties').select('id, street_address, community_id').ilike('street_address', `${num} ${street}%`).limit(3);
    const p = (props || []).find((x) => x.street_address.trim().startsWith(num));
    if (p) {
      if (out.from && out.from.property_id === p.id) break; // same as sender's own property → not a separate "about"
      const { data: owns } = await supabase.from('property_ownerships').select('contact_id, contacts(full_name)').eq('property_id', p.id).is('end_date', null).limit(1);
      out.about = { property_id: p.id, address: p.street_address, contact_id: owns && owns[0] ? owns[0].contact_id : null, name: owns && owns[0] && owns[0].contacts ? owns[0].contacts.full_name : null };
      break;
    }
  }
  return out;
}

// POST /import-review — upload an email, don't file it yet: parse + classify +
// figure out who it's FROM and who it's ABOUT, and return the proposal for the
// operator to confirm (a neighbor complaint can file to both).
router.post('/import-review', upload.single('file'), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res); if (!actor) return;
    if (!req.file) return res.status(400).json({ error: 'file_required' });
    const parsed = await parseEmailFile(req.file);
    const { classifyAndExtract } = require('../lib/email/triage');
    let ex = { classification: 'other', addresses: [] };
    try { ex = await classifyAndExtract({ subject: parsed.subject, body_full: parsed.body, sender_email: parsed.senderEmail }); } catch (_) {}
    const fa = await resolveFromAbout(parsed, ex.addresses);
    const isOut = (parsed.senderEmail && /@bedrocktx\.com$/i.test(parsed.senderEmail)) || (!parsed.senderEmail && /bedrock|violations|acc|admin|info|accounting/i.test(parsed.senderName || ''));
    res.json({
      // body_full carries the whole .msg through the preview so the import
      // stores the real message, not a 2,000-character squashed-whitespace
      // summary of it. (Ed 2026-08-20.)
      email: { subject: parsed.subject || '(no subject)', body_full: String(parsed.body || '').trim().slice(0, 40000) || null, body_preview: String(parsed.body).replace(/\s+/g, ' ').trim().slice(0, 2000), sender_email: parsed.senderEmail, sender_name: parsed.senderName, received_at: parsed.dateISO, direction: isOut ? 'outbound' : 'inbound' },
      classification: ex.classification, summary: ex.summary || parsed.subject,
      from: fa.from, about: fa.about,
    });
  } catch (err) {
    console.error('[homeowner360] import-review failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /import-file — file the reviewed email onto the confirmed homeowner(s).
// One row per link (role 'from'/'about') so it shows on each homeowner's 360.
router.post('/import-file', express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res); if (!actor) return;
    const { email, classification, links } = req.body || {};
    if (!email || !Array.isArray(links) || !links.length) return res.status(400).json({ error: 'email_and_links_required' });
    let filed = 0;
    for (const l of links) {
      if (!l.contact_id && !l.property_id) continue;
      let community_id = l.community_id || null;
      if (!community_id && l.property_id) { const { data } = await supabase.from('properties').select('community_id').eq('id', l.property_id).maybeSingle(); community_id = data ? data.community_id : null; }
      const { error } = await supabase.from('email_messages').insert({
        mailbox: 'imported', direction: email.direction || 'inbound',
        sender_email: email.sender_email || null, sender_name: email.sender_name || null, recipients: [],
        subject: email.subject || '(no subject)', body_preview: (email.body_preview || '').slice(0, 2000),
        body_full: email.body_full || email.body_preview || null,
        received_at: email.received_at || null, has_attachments: false,
        classification: classification || 'imported', classification_confidence: 'high',
        ai_summary: `Imported: ${(email.subject || '').slice(0, 120)}`,
        // Who filed it, from the sign-in (no schema change: extracted is JSONB).
        extracted: { imported: true, role: l.role || 'from', imported_by: actor.authenticated ? actor.name : null, imported_by_user_id: actor.id },
        community_id, resolved_contact_id: l.contact_id || null, resolved_property_id: l.property_id || null,
        resolution_confidence: 'high', triage_status: 'linked', record_ownership: 'association_record',
      });
      if (!error) filed += 1;
      else console.warn('[homeowner360] import-file row failed:', { role: l.role, contact_id: l.contact_id, error: error.message });
    }
    res.json({ ok: true, filed });
  } catch (err) {
    console.error('[homeowner360] import-file failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /violations/:id/resolve — mark a violation cured from Homeowner 360, e.g.
// when the owner sends in completion photos. Sets resolved_at (the universal
// "open" flag every surface keys on — board portal, community map, email intake,
// enforcement, packets — so the cure flows through everywhere), resolved_via, a
// note, and current_stage='cured'. Idempotent on an already-resolved row.
// (Ed 2026-08-10 — "resolve button next to the violations for when pictures are
// sent in, with a drop down of notes".)
router.post('/violations/:id/resolve', express.json(), async (req, res) => {
  try {
    // Phase 2 (Ed 2026-10-24): the closer is the signed-in employee, a reason is
    // required, and every closure leaves a timeline entry naming who, when, why,
    // and the stage the case was at. (82 earlier closures carry none of that.)
    // Closure outcomes (migration 545): the employee also chooses HOW it closed.
    //   duplicate       must name the surviving case on the same property
    //   cured_verified  must point at a photo or inspection on file for the property
    // resolved_via is derived from the outcome (cured_* -> cured; voided_error,
    // duplicate -> voided; administrative, expired_unverified -> withdrawn) and
    // current_stage still becomes 'cured' exactly as before. The closure, its
    // audit_events row and its timeline note commit together in ONE database
    // transaction (close_violation_with_audit), so a case is never closed without
    // the record of who closed it. A real sign-in is required whatever
    // H360_AUTH_MODE says: the audit trail must name a real employee.
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return;
    const { id } = req.params;
    const plan = validateClosureRequest(req.body || {});
    if (!plan.ok) return res.status(plan.status).json({ error: plan.error, detail: plan.detail });
    const { data: v, error: ve } = await supabase.from('violations')
      .select('id, resolved_at, current_stage, community_id, property_id').eq('id', id).maybeSingle();
    if (ve) throw ve;
    if (!v) return res.status(404).json({ error: 'not_found' });
    if (v.resolved_at) return res.json({ ok: true, already_resolved: true });

    // Duplicate: the surviving case must be another case on the same property.
    if (plan.outcome === 'duplicate') {
      const { data: s, error: se } = await supabase.from('violations')
        .select('id, property_id, closure_outcome').eq('id', plan.duplicate_of_violation_id).maybeSingle();
      if (se) throw se;
      const problem = survivorProblem(v, s);
      if (problem) return res.status(400).json({ error: 'survivor_invalid', detail: problem });
    }
    // Verified cure: the evidence must exist and belong to this property.
    let evidence = plan.evidence;
    if (evidence) {
      const ev = await loadClosureEvidence(evidence, v.property_id);
      if (!ev.ok) {
        if (plan.outcome === 'cured_verified') return res.status(400).json({ error: 'evidence_invalid', detail: ev.detail });
        evidence = null; // optional evidence on another outcome: drop what does not check out
      } else evidence = ev.evidence;
    }

    const priorStage = v.current_stage || null;
    const label = CLOSURE_OUTCOMES[plan.outcome].label;
    const sentence = `Closed from Homeowner 360 by ${actor.name} on ${centralDate()}: ${plan.reason}`;
    const content = `${sentence}\nOutcome: ${label}.`
      + (plan.duplicate_of_violation_id ? ` Duplicate of case ${String(plan.duplicate_of_violation_id).slice(0, 8)}.` : '')
      + (evidence ? ` Evidence: ${evidence.label}.` : '')
      + `\nStage before closing: ${stageLabel(priorStage)}${priorStage ? ` (${priorStage})` : ''}. Recorded as: ${plan.resolved_via}.`;
    const { data: out, error: rpcErr } = await supabase.rpc('close_violation_with_audit', {
      p_violation_id: v.id,
      p_expected_stage: priorStage,
      p_closure_outcome: plan.outcome,
      p_closure_reason: plan.reason,
      p_resolved_via: plan.resolved_via,
      p_resolved_notes: plan.reason,
      p_duplicate_of: plan.duplicate_of_violation_id,
      p_actor_user_id: actor.id,
      p_actor_name: actor.name,
      p_route: routeOf(req),
      p_evidence: evidence,
      p_timeline_subject: sentence.slice(0, 200),
      p_timeline_content: content,
    });
    if (rpcErr) {
      // One transaction: on any failure nothing was changed.
      console.error('[homeowner360] resolve failed, case left open:', { id, error: rpcErr.message });
      return res.status(500).json({ error: 'audit_failed', detail: 'The case was not closed because the record of who closed it could not be saved. Nothing was changed. Please try again.' });
    }
    const status = out && out.status;
    if (status === 'already_resolved') return res.json({ ok: true, already_resolved: true });
    if (status === 'not_found') return res.status(404).json({ error: 'not_found' });
    if (status === 'stage_changed') return res.status(409).json({ error: 'stage_changed', detail: 'The case changed while you were closing it. Reload and try again.' });
    if (status !== 'closed') {
      console.error('[homeowner360] resolve: unexpected result', { id, out });
      return res.status(500).json({ error: 'close_failed', detail: 'The case could not be closed. Please try again.' });
    }
    res.json({ ok: true, closure_outcome: plan.outcome, resolved_via: plan.resolved_via, note: plan.reason, closed_by: actor.name, prior_stage: priorStage, audit_event_id: out.audit_event_id || null });
  } catch (err) {
    console.error('[homeowner360] resolve violation failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /interactions/:id/certified-number — record the USPS certified-mail
// number on a letter, from Homeowner 360. Deliberately LIGHT: the certified
// letter goes out the same day it's printed, so the mail date + cure clock are
// already correct — staff just want to drop the tracking number somewhere easy
// and be able to click through to USPS (Ed 2026-09-18: "the letter will go out
// the day we print it, I just want to be able to track it by adding the number
// somewhere easy"). This does NOT touch dates, the cure clock, or the sealed
// PDF — that is what the Mail Queue's record-mailing does when a date actually
// needs correcting. Pass an empty number to clear it.
router.post('/interactions/:id/certified-number', express.json(), async (req, res) => {
  try {
    // Audited (migration 545): a real sign-in is required whatever H360_AUTH_MODE says.
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return;
    const { id } = req.params;
    // Keep it to what a USPS label carries (digits + spaces), cap length, allow
    // clearing. Store normalized (no spaces) so the tracking link is clean.
    const raw = String((req.body || {}).certified_tracking_number || '').trim();
    const normalized = raw.replace(/[^0-9A-Za-z]/g, '');
    if (raw && normalized.length < 8) {
      return res.status(400).json({ error: 'invalid_tracking_number', detail: 'A USPS certified number is ~20 digits. Check the number and try again.' });
    }
    const tracking = normalized ? normalized.slice(0, 40) : null;

    const { data: ix, error: ie } = await supabase.from('interactions')
      .select('id, type, delivery_method, notes, certified_tracking_number, community_id').eq('id', id).maybeSingle();
    if (ie) throw ie;
    if (!ix) return res.status(404).json({ error: 'not_found' });
    if (!/^letter/.test(String(ix.type || ''))) {
      return res.status(400).json({ error: 'not_a_letter', detail: 'A certified number can only be recorded on a letter.' });
    }
    const previousNumber = ix.certified_tracking_number || null;
    if (previousNumber === tracking) return res.json({ ok: true, certified_tracking_number: tracking, unchanged: true });
    // Recording the first number explains itself; replacing or clearing one is a
    // correction and needs the employee's reason.
    const typedReason = bodyReason(req);
    if (previousNumber && !typedReason) {
      return res.status(400).json({ error: 'reason_required', detail: tracking ? 'Say why the certified number is being changed.' : 'Say why the certified number is being cleared.' });
    }
    const reason = typedReason || 'Certified number recorded';

    // Who recorded it comes from the sign-in; a user_name field sent by the browser is ignored (it was spoofable).
    const who = actor.name.slice(0, 80);
    const audit = tracking
      ? `[Certified # recorded ${new Date().toISOString().slice(0, 10)} by ${who}: ${tracking}]`
      : `[Certified # cleared ${new Date().toISOString().slice(0, 10)} by ${who}]`;
    const patch = {
      certified_tracking_number: tracking,
      notes: ix.notes ? `${audit}\n${ix.notes}` : audit,
    };
    // Mark the method certified when a number is added and it wasn't set — but
    // never override an explicit method that's already there.
    if (tracking && !ix.delivery_method) patch.delivery_method = 'certified_mail';

    const { error: ue } = await supabase.from('interactions').update(patch).eq('id', id);
    if (ue) throw ue;
    try {
      await recordAuditEvent(supabase, {
        community_id: ix.community_id || null, actor_user_id: actor.id, actor_name: actor.name,
        entity_type: 'interaction', entity_id: id,
        action: tracking ? (previousNumber ? 'letter.certified_number_changed' : 'letter.certified_number_recorded') : 'letter.certified_number_cleared',
        field: 'certified_tracking_number',
        previous_value: { certified_tracking_number: previousNumber, delivery_method: ix.delivery_method || null },
        new_value: { certified_tracking_number: tracking, delivery_method: patch.delivery_method || ix.delivery_method || null },
        reason, route: routeOf(req),
      });
    } catch (auditErr) {
      console.error('[homeowner360] certified-number audit failed, undoing:', auditErr.message);
      const { error: re } = await supabase.from('interactions')
        .update({ certified_tracking_number: previousNumber, notes: ix.notes || null, delivery_method: ix.delivery_method || null }).eq('id', id);
      if (re) console.error('[homeowner360] certified-number undo FAILED:', { id, error: re.message });
      return auditFailed(res);
    }
    res.json({ ok: true, certified_tracking_number: tracking });
  } catch (err) {
    console.error('[homeowner360] certified-number failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// -- AutoPay (Ed 2026-12-03, terms 5.4 / 9.1 / 9.3) ----------------------------
// GET  /autopay/:propertyId                 the lot's AutoPay: status, schedule,
//                                           authorization copy, notices sent, runs
// POST /autopay/:propertyId/cancel-request  record a homeowner's cancellation
//      { received_at, channel: email|phone|mail|in_person, note }
// The request is recorded by the signed-in employee (never a name from the
// body) with the time it was RECEIVED; AutoPay stops at once, the homeowner gets
// the confirmation email, and the answer says whether it met the 3-business-day
// rule and whether a payment was already taken after it was received.
router.get('/autopay/:propertyId', async (req, res) => {
  try {
    const { staffViewForProperty } = require('../lib/payments/autopay');
    const r = await staffViewForProperty(String(req.params.propertyId), { supabase });
    if (!r.ok) return res.status(500).json({ error: safeErrorMessage(new Error(r.error)) });
    res.json(r);
  } catch (err) {
    console.error('[homeowner360] autopay view failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/autopay/:propertyId/cancel-request', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const actor = await requireStaffWrite(req, res, { alwaysEnforce: true }); if (!actor) return;
    const b = req.body || {};
    const propertyId = String(req.params.propertyId);
    const { data: prop, error: pErr } = await supabase.from('properties').select('id, community_id').eq('id', propertyId).maybeSingle();
    if (pErr) throw pErr;
    if (!prop) return res.status(404).json({ error: 'no_property' });
    try {
      await recordAuditEvent(supabase, {
        community_id: prop.community_id, actor_user_id: actor.id, actor_name: actor.name,
        entity_type: 'property', entity_id: propertyId, action: 'autopay.cancellation_recorded',
        previous_value: null, new_value: { received_at: b.received_at || null, channel: b.channel || null },
        reason: String(b.note || `AutoPay cancellation request by ${b.channel || 'unknown channel'}`).slice(0, 1000), route: routeOf(req),
      });
    } catch (auditErr) {
      console.error('[homeowner360] autopay cancellation audit failed, nothing changed:', auditErr.message);
      return auditFailed(res);
    }
    const { recordStaffCancellation } = require('../lib/payments/autopay');
    const r = await recordStaffCancellation({ propertyId, receivedAt: b.received_at, channel: String(b.channel || ''), recordedBy: actor.email || actor.name, note: b.note || null },
      { supabase, stripeLib: require('../lib/payments/stripe') });
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, detail: r.hint });
    res.json(r);
  } catch (err) {
    console.error('[homeowner360] autopay cancellation failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

module.exports = { router, requireStaffWrite, assembleHomeowner, assembleLot, contactLots, searchHomeowners, ownedProperties, lotRecapFacts, _test: { assembleHomeowner, assembleLot, requireStaffWrite, h360AuthMode, lotRecapFacts, LOT_RECAP_SYSTEM } };

// ============================================================================
// lib/portal/access_request.js  (Ed 2026-12-02: first-time registration)
// ----------------------------------------------------------------------------
// "Homeowners who do not have an email address on file, or whose email address
// has changed, cannot receive a sign-in link. ... Verify ownership and identity
// before granting access. Do not automatically grant access based solely on
// publicly available property information or an account number."
//
// A request is an OBJECTIVE (lib/team/objectives.js), not a new table:
//   subject_key 'portal_access_request:<uuid>', owner Claire, accountable Amanda,
//   due in two business days. Amanda's stalled-objective sweep sees overdue ones.
//   subject_refs.request holds what the person typed; subject_refs.match holds
//   what the server found; subject_refs.state is the request's stage.
//
// What the form alone can NEVER do: grant access, change an email, or reveal
// anything about the lot. The form answers the same way whatever was typed,
// except that when the lot, the account number AND the owner-of-record name all
// match, it offers to text a code to the phone number ALREADY ON FILE for the
// owner of record (lib/verification, subject owner_of_record). The number is
// never shown. Only an approved code, or a staff member recording the non-public
// fact they checked (path b), applies access.
//
// Applying access (applyVerifiedAccess), only for a person who is the owner of
// record of that lot:
//   * the email is added to the owner's contact: a contact_methods row (verified,
//     with how) becomes primary, the previous primary email stays as a non-primary
//     method (history), contacts.primary_email follows; portal_audit_log row;
//   * the owner's portal account is created (silent: no email), or its sign-in
//     email updated (old value in the audit row), and the lot granted.
// The PUBLIC LAUNCH HOLD is untouched: for a held association nothing above sends
// or opens anything (sign-in links stay refused by lib/portal/launch_hold.js), the
// person is told access starts when the association's portal opens, and the
// objective waits on the release. For a released association they can request
// a sign-in link at once.
//
// Exceptions (Claire resolves; staff approve or decline): lot or account not
// matched, name not the owner of record, an entity owner (LLC, trust, estate),
// a pending sale, no phone on file, a demo association, or a code that failed.
// ============================================================================
'use strict';
const crypto = require('crypto');

const KEY_PREFIX = 'portal_access_request:';
const ENTITY_RE = /\b(llc|l\.l\.c|inc|incorporated|corp|corporation|company|co\.|ltd|lp|llp|trust|trustee|estate|holdings|properties|investments|homes|partners|bank|association)\b/i;
const EMAIL_RE = /^[^@\s<>]+@[^@\s<>]+\.[a-z]{2,}$/i;

const clean = (v, n = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '');

/** PURE: validate and normalize the form. -> { ok, value } | { ok:false, error } */
function validateRequest(b) {
  const x = b || {};
  if (clean(x.website)) return { ok: false, error: 'bot' };               // honeypot
  const v = {
    name: clean(x.name, 120), address: clean(x.address, 200),
    account_number: digits(x.account_number).slice(0, 20), email: clean(x.email, 200).toLowerCase(),
    phone: digits(x.phone).slice(0, 15) || null,
  };
  if (v.name.length < 3) return { ok: false, error: 'name_required' };
  if (v.address.length < 3) return { ok: false, error: 'address_required' };
  if (v.account_number.length < 5) return { ok: false, error: 'account_number_required' };
  if (!EMAIL_RE.test(v.email)) return { ok: false, error: 'email_invalid' };
  return { ok: true, value: v };
}

const tokens = (s, min = 2) => String(s || '').toLowerCase().replace(/["'().,&/]/g, ' ').split(/\s+/).filter((t) => t.length >= min);

/** PURE: does the typed name match an owner-of-record name? The typed last name must
 *  be a word of the owner's name and, when given, the first name or initial as well. */
function nameMatches(typed, ownerName) {
  const t = tokens(typed, 1);   // a typed first initial counts
  const o = new Set(tokens(ownerName));
  if (!t.length || !o.size) return false;
  const last = t[t.length - 1];
  if (!o.has(last)) return false;
  if (t.length === 1) return false;
  const first = t[0];
  return o.has(first) || [...o].some((w) => w[0] === first[0] && (first.length === 1 || w === first));
}

/** PURE: the decision from what was found. -> { route:'code'|'review', reasons:[], owner_contact_id } */
function decide({ lotStatus, lot, owners, pendingSale, phonesOnFile }) {
  const reasons = [];
  if (!lot) reasons.push(lotStatus || 'no_unique_property');
  const named = (owners || []).filter((o) => o.name_matches);
  if (lot && !(owners || []).length) reasons.push('no_owner_of_record');
  if (lot && (owners || []).length && !named.length) reasons.push('name_not_owner_of_record');
  if ((owners || []).some((o) => o.entity)) reasons.push('entity_owner');
  if (pendingSale) reasons.push('pending_sale');
  if (lot && named.length && !phonesOnFile) reasons.push('no_phone_on_file');
  const owner = named.length === 1 ? named[0] : null;
  if (named.length > 1) reasons.push('several_owners_match');
  return { route: reasons.length || !owner ? 'review' : 'code', reasons, owner_contact_id: owner ? owner.contact_id : null };
}

/** PURE: two business days from now (Sat/Sun skipped), 5 PM Central-ish in UTC. */
function dueIn2BusinessDays(now = new Date()) {
  const d = new Date(now);
  let n = 0;
  while (n < 2) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; }
  d.setUTCHours(23, 0, 0, 0);
  return d.toISOString();
}

async function must(q, what) {
  const { data, error } = await q;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}

// The owners of record of a lot: open ownership rows on the current owner tenure.
async function ownersOfRecord(supabase, propertyId) {
  const rows = await must(supabase.from('property_ownerships')
    .select('contact_id, end_date, tenure_id, ownership_tenures:tenure_id (end_date, kind), contacts:contact_id (id, full_name, preferred_name, primary_email, primary_phone, secondary_phone, notification_phone)')
    .eq('property_id', propertyId).is('end_date', null).limit(20), 'owners of record');
  return (rows || []).filter((o) => o.contact_id && o.contacts && !(o.tenure_id && (!o.ownership_tenures || o.ownership_tenures.end_date || o.ownership_tenures.kind !== 'owner')))
    .map((o) => ({ contact_id: o.contact_id, contact: o.contacts }));
}

// The associations a request can match: managed ones (demo included, for the
// demonstration association; never archived, terminating or prospects).
async function matchableCommunityIds(supabase) {
  const rows = await must(supabase.from('communities').select('id, is_demo, management_status, management_end_date, financials_active').limit(500), 'associations');
  // Plus lib/community/lifecycle isEnded (Ed 2026-12-04): a community past its last day is never matchable either.
  const { isEnded } = require('../community/lifecycle');
  return new Set(rows.filter((c) => !isEnded(c) && c.financials_active !== false && !['archived', 'terminating', 'terminated', 'prospect'].includes(c.management_status || 'active')).map((c) => c.id));
}

/**
 * PURE: one property only when the ADDRESS resolves to exactly one lot (house number
 * AND full street, lib/lookups/lot_identity) AND the account number is that same
 * lot's. An account number alone, or an address alone, never identifies the lot.
 * resolved: the lot_identity.resolveLot answer for { address, account }.
 */
function uniqueLot(resolved, accountDigits, addressText) {
  if (!resolved || resolved.status !== 'resolved' || !resolved.lot) {
    const r = resolved && resolved.reason;
    return { lot: null, status: r === 'account_conflict' ? 'account_does_not_match_address' : (resolved && resolved.status === 'ambiguous' ? 'ambiguous_property' : 'no_unique_property') };
  }
  const L = resolved.lot;
  const acctOk = [L.account_number, L.vantaca_account_id].some((a) => digits(a) && digits(a) === accountDigits);
  if (!acctOk) return { lot: null, status: 'account_does_not_match_address' };
  // Resolved by the account number (the address fit several lots, or none): the typed
  // address must still fit THIS lot exactly (house number and full street).
  if (resolved.matched_by !== 'address') {
    const { classifyAddress } = require('../lookups/lot_identity');
    if (classifyAddress([{ id: L.property_id, street_address: L.street_address, unit: L.unit }], addressText).status !== 'resolved') {
      return { lot: null, status: 'account_does_not_match_address' };
    }
  }
  return { lot: L, status: 'matched' };
}

// Everything the server knows about the typed request. Never returned to the requester.
async function matchRequest(supabase, v) {
  const allowed = await matchableCommunityIds(supabase);
  const { resolveLot } = require('../lookups/lot_identity');
  const resolved = await resolveLot(supabase, { address: v.address, account: v.account_number, canCommunity: (cid) => allowed.has(cid) });
  const u = uniqueLot(resolved, v.account_number, v.address);
  const lot = u.lot ? { id: u.lot.property_id, community_id: u.lot.community_id, street_address: u.lot.street_address } : null;
  let owners = []; let pendingSale = false;
  {
    if (lot) {
      const recs = await ownersOfRecord(supabase, lot.id);
      owners = recs.map((r) => {
        const name = r.contact.full_name || r.contact.preferred_name || '';
        return { contact_id: r.contact_id, name_matches: nameMatches(v.name, name) || nameMatches(v.name, r.contact.preferred_name && `${r.contact.preferred_name} ${tokens(name).slice(-1)[0] || ''}`),
          entity: ENTITY_RE.test(name), phones: require('../verification').numbersFromContacts([r.contact]).length };
      });
      const pend = await must(supabase.from('ownership_change_proposals').select('id').eq('property_id', lot.id).eq('status', 'pending').limit(1), 'pending sale');
      pendingSale = pend.length > 0;
    }
  }
  const named = owners.filter((o) => o.name_matches);
  const decision = decide({ lotStatus: u.status, lot, owners, pendingSale, phonesOnFile: named.some((o) => o.phones > 0) });
  return { lot, decision, candidates: resolved ? resolved.candidate_count || 0 : 0 };
}

/**
 * Submit a request. The caller answers the requester the SAME way whatever happened
 * here (no enumeration, Ed 2026-12-02): on a full match the code is texted to the
 * phone on file right away; otherwise Claire reviews. Returns { ok, request_id, route }.
 */
async function submitRequest(supabase, body, { ip = null, deps } = {}) {
  const val = validateRequest(body);
  if (!val.ok) return { ok: false, error: val.error };
  const v = val.value;
  const m = await matchRequest(supabase, v);
  const id = crypto.randomUUID();
  const OBJ = require('../team/objectives');
  const o = await OBJ.openObjective(supabase, {
    communityId: m.lot ? m.lot.community_id : null,
    title: `Portal access request: ${v.name}, ${v.address}`,
    goal: 'A homeowner asked for portal access from the sign-in page. Verify ownership and identity against non-public records before any access is given.',
    objectiveType: 'other', ownerPersona: 'claire', residentEmail: v.email, propertyId: m.lot ? m.lot.id : null,
    nextAction: m.decision.route === 'code'
      ? 'Waiting for the homeowner to enter the code texted to the phone on file. If not completed within a day, Claire follows up by email.'
      : `Claire: resolve the exception (${m.decision.reasons.join(', ') || 'review'}). Verify a non-public fact (a recent payment amount or date, or the statement mailing) and the owner-of-record name, then approve; or decline with a reason. No access from public information or the account number alone.`,
    nextActionDue: dueIn2BusinessDays(),
  });
  if (!o) throw new Error('access request could not be recorded');
  const refs = {
    request_id: id, state: m.decision.route === 'code' ? 'code_offered' : 'needs_review', submitted_at: new Date().toISOString(), ip,
    request: { name: v.name, address: v.address, account_last4: v.account_number.slice(-4), email: v.email, phone: v.phone },
    match: { lot_id: m.lot ? m.lot.id : null, community_id: m.lot ? m.lot.community_id : null, lot_address: m.lot ? m.lot.street_address : null,
      owner_contact_id: m.decision.owner_contact_id, reasons: m.decision.reasons, candidate_lots: m.candidates },
  };
  const { error } = await supabase.from('objectives').update({ subject_key: KEY_PREFIX + id, subject_refs: refs, accountable_persona: 'amanda',
    status: m.decision.route === 'code' ? 'waiting_resident' : 'open' }).eq('id', o.id);
  if (error) throw new Error(`access request: ${error.message}`);
  // Texted without waiting, so a matched request does not answer measurably slower
  // than an unmatched one. A send failure routes the request to Claire (sendCode).
  if (m.decision.route === 'code') {
    const p = sendCode(supabase, id, { deps }).catch((e) => console.error('[access_request] code send failed:', e.message));
    if (deps && deps.awaitSend) await p;
  }
  return { ok: true, request_id: id, route: m.decision.route };
}

async function loadRequest(supabase, requestId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(requestId || ''))) return null;
  const rows = await must(supabase.from('objectives').select('id, community_id, status, subject_refs, resident_email, resident_property_id')
    .eq('subject_key', KEY_PREFIX + requestId).limit(1), 'access request');
  return rows[0] || null;
}

async function setState(supabase, obj, patch, { status, event, nextAction } = {}) {
  const refs = { ...(obj.subject_refs || {}), ...patch };
  const upd = { subject_refs: refs, updated_at: new Date().toISOString(), last_activity_at: new Date().toISOString() };
  if (status) upd.status = status;
  if (status === 'resolved') { upd.closed_at = new Date().toISOString(); upd.closed_reason = patch.state || null; }
  if (nextAction !== undefined) upd.next_action = nextAction;
  const { error } = await supabase.from('objectives').update(upd).eq('id', obj.id);
  if (error) throw new Error(`access request update: ${error.message}`);
  if (event) {
    const { error: e2 } = await supabase.from('objective_events').insert({ objective_id: obj.id, actor: event.actor || 'system', kind: event.kind || 'note', summary: event.summary || null });
    if (e2) console.warn('[access_request] event not recorded:', e2.message);
  }
  obj.subject_refs = refs;
  return obj;
}

// Pending code attempts by request id (same process memory as lib/verification).
const _holders = new Map();
// Codes texted per lot in the last hour: an owner's phone is never flooded by
// repeated requests for their lot (each request also has the verification limit).
const _lotSends = new Map();
const LOT_CODES_PER_HOUR = 3;
function lotSendAllowed(lotId, now = Date.now()) {
  const xs = (_lotSends.get(lotId) || []).filter((t) => now - t < 3600 * 1000);
  if (xs.length >= LOT_CODES_PER_HOUR) { _lotSends.set(lotId, xs); return false; }
  xs.push(now); _lotSends.set(lotId, xs); return true;
}

/** Text a code to the phone on file for the matched owner of record. */
async function sendCode(supabase, requestId, { deps } = {}) {
  const obj = await loadRequest(supabase, requestId);
  if (!obj) return { ok: false, error: 'not_found' };
  const r = obj.subject_refs || {};
  if (r.state !== 'code_offered' || !r.match || !r.match.owner_contact_id) return { ok: false, error: 'code_not_available' };
  const V = require('../verification');
  const holder = _holders.get(requestId) || { sends: 0 };
  _holders.set(requestId, holder);
  const s = lotSendAllowed(r.match.lot_id)
    ? await V.start({ supabase, subject: { kind: 'owner_of_record', property_id: r.match.lot_id, contact_id: r.match.owner_contact_id }, holder, channel: 'portal_access_request', deps })
    : { ok: false, error: 'too_many_codes_for_lot' };
  if (!s.ok) {
    if (['no_number_on_file', 'too_many_codes', 'not_configured', 'send_failed', 'too_many_codes_for_lot'].includes(s.error)) {
      await setState(supabase, obj, { state: 'needs_review', match: { ...r.match, reasons: [...(r.match.reasons || []), `code_${s.error}`] } },
        { status: 'open', event: { actor: 'system', kind: 'note', summary: `code not sent (${s.error}); routed to Claire` } });
    }
    return { ok: false, error: s.error };
  }
  holder.attempt_id = s.attempt_id;
  await setState(supabase, obj, { code_sent_at: new Date().toISOString() }, { event: { actor: 'system', kind: 'note', summary: 'code texted to the phone on file for the owner of record' } });
  return { ok: true };
}

/** Check the code; on approval, apply access. */
async function verifyCode(supabase, requestId, code, { deps } = {}) {
  const obj = await loadRequest(supabase, requestId);
  if (!obj) return { ok: false, error: 'not_found' };
  const holder = _holders.get(requestId);
  if (!holder || !holder.attempt_id) return { ok: false, error: 'no_active_code' };
  const V = require('../verification');
  const c = await V.check({ attempt_id: holder.attempt_id, code, deps });
  if (!c.ok || !c.approved) return { ok: false, error: c.error || 'code_wrong' };
  const r = obj.subject_refs || {};
  const rec = c.record || {};
  if (rec.property_id !== r.match.lot_id || !(rec.contact_ids || []).includes(r.match.owner_contact_id)) return { ok: false, error: 'record_mismatch' };
  _holders.delete(requestId);
  return applyVerifiedAccess(supabase, obj, { method: 'sms_code_to_number_on_file', actor: 'homeowner (code on file)', contactId: r.match.owner_contact_id, welcomeSender: deps && deps.sendEmail });
}

/**
 * Apply access for a verified owner of record. method: how identity was proven.
 * Re-checks ownership now; refuses anyone who is not an owner of record of the lot.
 */
async function applyVerifiedAccess(supabase, obj, { method, actor, contactId, fact = null, welcomeSender = null }) {
  const r = obj.subject_refs || {};
  const lotId = r.match && r.match.lot_id;
  if (!lotId || !contactId) return { ok: false, error: 'no_matched_owner' };
  const owners = await ownersOfRecord(supabase, lotId);
  const owner = owners.find((o) => o.contact_id === contactId);
  if (!owner) return { ok: false, error: 'not_owner_of_record' };
  const email = r.request.email;
  const now = new Date().toISOString();

  // 1) The email on the owner's contact, previous one kept as history.
  const prevEmail = String(owner.contact.primary_email || '').trim().toLowerCase() || null;
  let emailChanged = false;
  if (prevEmail !== email) {
    const methods = await must(supabase.from('contact_methods').select('id, value, is_primary').eq('contact_id', contactId).eq('method_type', 'email').limit(50), 'contact emails');
    if (prevEmail && !methods.some((x) => String(x.value).toLowerCase() === prevEmail)) {
      await must(supabase.from('contact_methods').insert({ contact_id: contactId, method_type: 'email', subtype: 'previous', value: prevEmail, is_primary: false,
        notes: `Previous primary email, replaced through portal access request ${r.request_id}` }).select('id'), 'keep previous email');
    }
    const { error: offErr } = await supabase.from('contact_methods').update({ is_primary: false, updated_at: now }).eq('contact_id', contactId).eq('method_type', 'email').eq('is_primary', true);
    if (offErr) throw new Error(`previous primary email: ${offErr.message}`);
    const existing = methods.find((x) => String(x.value).toLowerCase() === email);
    if (existing) {
      await must(supabase.from('contact_methods').update({ is_primary: true, verified_at: now, verified_via: method, updated_at: now }).eq('id', existing.id).select('id'), 'new email');
    } else {
      await must(supabase.from('contact_methods').insert({ contact_id: contactId, method_type: 'email', subtype: 'primary', value: email, is_primary: true,
        verified_at: now, verified_via: method, notes: `Added through portal access request ${r.request_id}` }).select('id'), 'new email');
    }
    await must(supabase.from('contacts').update({ primary_email: email, updated_at: now }).eq('id', contactId).select('id'), 'contact email');
    emailChanged = true;
  }

  // 2) The portal account and the lot grant (silent: nothing is emailed).
  const { BEDROCK_MGMT_CO_ID } = require('../company');
  const accts = await must(supabase.from('portal_users').select('id, email, status, role').eq('contact_id', contactId).limit(5), 'portal account');
  let user = accts.find((u) => u.status !== 'revoked' && u.role === 'homeowner') || null;
  const taken = await must(supabase.from('portal_users').select('id, contact_id').eq('management_company_id', BEDROCK_MGMT_CO_ID).eq('email', email).limit(1), 'email in use');
  if (taken.length && (!user || taken[0].id !== user.id)) return { ok: false, error: 'email_in_use_by_another_account' };
  let accountAction = 'existing';
  if (!user) {
    user = (await must(supabase.from('portal_users').insert({ management_company_id: BEDROCK_MGMT_CO_ID, email, full_name: owner.contact.full_name || null,
      role: 'homeowner', status: 'invited', contact_id: contactId, invited_by: 'access_request' }).select('id, email, status, role'), 'create account'))[0];
    accountAction = 'created';
  } else if (String(user.email).toLowerCase() !== email) {
    await must(supabase.from('portal_users').update({ email, updated_at: now }).eq('id', user.id).select('id'), 'account email');
    accountAction = 'email_updated';
  }
  const { error: gErr } = await supabase.from('portal_user_properties').upsert({ portal_user_id: user.id, property_id: lotId, granted_by: `access_request:${r.request_id}`, revoked_at: null, revoked_by: null }, { onConflict: 'portal_user_id,property_id' });
  if (gErr) throw new Error(`lot grant: ${gErr.message}`);
  const { error: aErr } = await supabase.from('portal_audit_log').insert({ portal_user_id: user.id, action: 'access_request_verified', performed_by: actor, resource_type: 'property', resource_id: lotId,
    notes: `request=${r.request_id} method=${method} account=${accountAction}${emailChanged ? ` email_changed_from=${prevEmail || 'none'}` : ''}${fact ? ` fact=${String(fact).slice(0, 200)}` : ''}` });
  if (aErr) console.warn('[access_request] audit row not recorded:', aErr.message);

  // 3) Launch hold: held associations wait for Ed's release; nothing is sent here.
  const LH = require('./launch_hold');
  const holdCid = obj.community_id || (r.match && r.match.community_id) || null;
  const held = !holdCid || (await LH.heldCommunityIds(supabase, [holdCid])).size > 0;   // unknown association = held
  await setState(supabase, obj, { state: held ? 'verified_waiting_launch' : 'verified', verified_at: now, verified_method: method, verified_by: actor, portal_user_id: user.id },
    { status: held ? 'waiting_human' : 'resolved', event: { actor, kind: 'status_change', summary: `verified (${method}); account ${accountAction}${held ? '; access starts when the association launches' : ''}` },
      nextAction: held ? 'Verified. Access starts when Ed releases this association\'s launch hold; the homeowner then signs in with this email.' : null });
  // 4) The welcome email (lib/portal/welcome_email.js): sent now for a released
  // association, queued while the launch hold is on. Event-driven from this grant;
  // a send problem is recorded on the request, never undoes the verification.
  let welcome = null;
  try { welcome = await require('./welcome_email').sendWelcome(supabase, obj, { actor, sendEmail: welcomeSender }); }
  catch (e) { console.error('[access_request] welcome email step failed:', e.message); welcome = { ok: false, state: 'error', error: e.message }; }
  return { ok: true, held, account: accountAction, email_changed: emailChanged, welcome };
}

/** Staff path (b): a person recorded the non-public fact they checked. */
async function staffApprove(supabase, requestId, { staffEmail, fact, contactId = null, sendEmail = null }) {
  if (!staffEmail) return { ok: false, error: 'staff_required' };
  if (!clean(fact) || clean(fact).length < 8) return { ok: false, error: 'verified_fact_required' };
  const obj = await loadRequest(supabase, requestId);
  if (!obj) return { ok: false, error: 'not_found' };
  const r = obj.subject_refs || {};
  if (['verified', 'verified_waiting_launch', 'declined'].includes(r.state)) return { ok: false, error: `already_${r.state}` };
  if (!r.match || !r.match.lot_id) return { ok: false, error: 'lot_not_matched' };
  const cid = contactId || r.match.owner_contact_id;
  if (!cid) return { ok: false, error: 'owner_contact_required' };
  return applyVerifiedAccess(supabase, obj, { method: 'staff_verified_fact', actor: staffEmail, contactId: cid, fact: clean(fact, 300), welcomeSender: sendEmail });
}

async function decline(supabase, requestId, { staffEmail, reason }) {
  if (!staffEmail) return { ok: false, error: 'staff_required' };
  if (!clean(reason)) return { ok: false, error: 'reason_required' };
  const obj = await loadRequest(supabase, requestId);
  if (!obj) return { ok: false, error: 'not_found' };
  await setState(supabase, obj, { state: 'declined', declined_reason: clean(reason, 300), declined_by: staffEmail },
    { status: 'resolved', event: { actor: staffEmail, kind: 'closed', summary: `declined: ${clean(reason, 300)}` } });
  return { ok: true };
}

async function listOpen(supabase, { communityId = null, includeClosed = false } = {}) {
  let q = supabase.from('objectives').select('id, community_id, status, subject_refs, next_action_due, created_at')
    .like('subject_key', `${KEY_PREFIX}%`).order('created_at', { ascending: true }).limit(200);
  if (!includeClosed) q = q.not('status', 'in', '("resolved","closed")');
  if (communityId) q = q.eq('community_id', communityId);
  const rows = await must(q, 'access requests');
  return rows.map((o) => ({ objective_id: o.id, community_id: o.community_id, status: o.status, due: o.next_action_due, ...(o.subject_refs || {}) }));
}

module.exports = { loadRequest, KEY_PREFIX, validateRequest, nameMatches, decide, dueIn2BusinessDays, matchRequest, submitRequest, sendCode, verifyCode,
  applyVerifiedAccess, staffApprove, decline, listOpen, ownersOfRecord, uniqueLot, _holders, _lotSends };

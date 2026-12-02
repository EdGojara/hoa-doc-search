// ============================================================================
// lib/lookups/index.js  (Ed 2026-11-27: shared intelligence, access at the data layer)
// ----------------------------------------------------------------------------
// The ONE set of read lookups every trustEd persona uses in conversation
// (Amanda first; Claire and board Amanda later, each with its own principal).
// Nothing here is a second data system: every lookup calls the existing source
// of truth and only shapes the answer for a conversation.
//
//   homeowner search / record  api/homeowner_360.js searchHomeowners + assemble
//                              (balance + ledger from v_current_owner_*, ACC from
//                              acc_decisions with the effective decision +
//                              community_applications, violations, correspondence)
//   transactions               lib/ar/current_owner_ledger.currentOwnerActivity
//   association AR             lib/ar/current_owner_ledger (v_current_owner_balance)
//   governing documents        lib/hybrid_retrieval.getRelevantChunks
//   financial statements       lib/statements/model (the statements board packets print)
//   vendors / contracts / AP   lib/askEdTools.lookupCommunityVendor, vendor_contracts,
//                              lib/accounting/ap_as_of.loadOpenApAsOf
//   find a transaction         lib/lookups/ledger.searchLedger (posted GL lines, bank statement
//                              lines, and labeled pre-conversion history; Ed 2026-11-28)
//   lot identity               lib/lookups/lot_identity (Ed 2026-12-01): every address or number lookup
//                              resolves through resolveLot (house number + full street name, one lot or
//                              an ambiguity, never a house number alone) and every lot named carries its
//                              association, property_id and account number
//   books standing             lib/accounting/reconciliation_status (trial balance, AR tie,
//                              bank rec standing per account, budget)
//
// ACCESS: every lookup names its capability and checks the principal
// (lib/lookups/principal.js) for it AND for the community / property it reads,
// before reading anything. A refused lookup returns { ok:false, error:'forbidden' }
// and is logged; it never returns partial data.
// ============================================================================

const P = require('./principal');

let _sb = null;
function sb() {
  if (_sb) return _sb;
  const { createClient } = require('@supabase/supabase-js');
  _sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  return _sb;
}
function _setClientForTests(c) { _sb = c; }

const H360 = () => require('../../api/homeowner_360');
const money = (cents) => (cents == null || !Number.isFinite(Number(cents))) ? null : Math.round(Number(cents)) / 100;
const day = (s) => (s ? String(s).slice(0, 10) : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function monthEndBefore(d = new Date()) {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0));
  return x.toISOString().slice(0, 10);
}

// ---- communities -------------------------------------------------------------------
let _communities = null; let _communitiesAt = 0;
async function communities() {
  if (_communities && Date.now() - _communitiesAt < 10 * 60 * 1000) return _communities;
  const { data, error } = await sb().from('communities').select('id, name').order('name').limit(500);
  if (error) throw error;
  _communities = data || []; _communitiesAt = Date.now();
  return _communities;
}
/** Resolve a community name or id within the principal's scope. { community } or { error, options }. */
async function resolveCommunity(principal, nameOrId) {
  const all = (await communities()).filter((c) => P.canCommunity(principal, c.id));
  const raw = String(nameOrId || '').trim();
  if (!raw) return { error: 'community_required', options: all.map((c) => c.name) };
  if (UUID.test(raw)) {
    const hit = all.find((c) => c.id === raw);
    return hit ? { community: hit } : { error: 'community_not_found_or_outside_access' };
  }
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const q = norm(raw);
  const exact = all.filter((c) => norm(c.name) === q);
  const hits = exact.length ? exact : all.filter((c) => norm(c.name).includes(q) || q.split(' ').every((w) => norm(c.name).includes(w)));
  if (hits.length === 1) return { community: hits[0] };
  if (!hits.length) return { error: 'community_not_found_or_outside_access', options: all.map((c) => c.name) };
  return { error: 'community_ambiguous', options: hits.map((c) => c.name) };
}

// ---- homeowners --------------------------------------------------------------------
/**
 * PURE: how a find_homeowner query must be resolved (Ed 2026-12-01 lot-identity rule).
 *   'address'  a house number with words: resolved through the lot-identity rule (one lot or an ambiguity)
 *   'number'   digits only and short of a phone number: an account number, or a bare house number (refused)
 *   'text'     a name, an email or a phone number
 */
function homeownerQueryKind(q) {
  const s = String(q || '').trim();
  if (!s || s.includes('@')) return 'text';
  const digits = s.replace(/\D/g, '');
  const letters = /[a-z]/i.test(s);
  if (!letters) return digits.length && digits.length < 7 ? 'number' : 'text';
  return /(^|\s)\d{1,6}[a-z]?(\s|,|$)/i.test(s) ? 'address' : 'text';
}

async function findHomeowner(principal, { query, community } = {}) {
  P.require(principal, 'homeowner_search');
  const q = String(query || '').trim();
  if (q.length < 2) return { ok: false, error: 'query_too_short' };
  let cid = null;
  if (community) { const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r }; cid = r.community.id; }
  const LI = require('./lot_identity');
  const kind = homeownerQueryKind(q);
  if (kind !== 'text') {
    // An address or a bare number goes through the ONE lot-identity rule: the owners of exactly one lot,
    // or the candidates with no owner named. A house number alone never returns a homeowner.
    const lot = await LI.resolveLot(sb(), { address: q, account: kind === 'number' ? q : null, communityId: cid, canCommunity: (c) => P.canCommunity(principal, c) });
    if (lot.status !== 'resolved') {
      return { ok: lot.status !== 'refused', error: lot.status === 'refused' ? (lot.reason === 'bare_house_number' ? 'bare_house_number_refused' : lot.reason) : undefined,
        query: q, status: lot.status, reason: lot.reason, count: 0, matches: [], candidates: lot.candidates, candidate_count: lot.candidate_count,
        note: `${lot.note} No homeowner is named until one lot is identified.` };
    }
    const { data: owns, error } = await sb().from('property_ownerships').select('contact_id, is_primary, contacts(id, full_name)').eq('property_id', lot.lot.property_id).is('end_date', null).limit(20);
    if (error) throw error;
    const seen = new Set();
    const matches = (owns || []).filter((o) => o.contact_id && !seen.has(o.contact_id) && seen.add(o.contact_id))
      .map((o) => ({ contact_id: o.contact_id, name: (o.contacts && o.contacts.full_name) || null, primary: !!o.is_primary, properties: [lot.lot] }));
    return { ok: true, query: q, status: 'resolved', matched_by: lot.matched_by, property: lot.lot, count: matches.length, matches,
      note: matches.length ? lot.note : 'The lot is identified but has no current owner on record.' };
  }
  const { results } = await H360().searchHomeowners(q);
  const visible = results.filter((r) => (r.community_ids || []).some((c) => P.canCommunity(principal, c) && (!cid || c === cid)));
  const shown = visible.slice(0, 10);
  const ids = await LI.identifyProperties(sb(), shown.flatMap((r) => r.property_ids || []));
  return {
    ok: true, query: q, count: visible.length,
    matches: shown.map((r) => ({ contact_id: r.contact_id, name: r.name,
      properties: (r.property_ids || []).map((id) => ids.get(id)).filter((p) => p && P.canCommunity(principal, p.community_id)) })),
    note: [visible.length > 10 ? `${visible.length} matches; ask for a fuller name or the address to narrow it.` : null,
      'Each property is named with its association, property_id and account number: verify all three before drawing any conclusion.'].filter(Boolean).join(' '),
  };
}

/** Which contact, from contact_id or property_id (current primary owner). */
async function contactFor({ contact_id, property_id }) {
  if (contact_id) return UUID.test(String(contact_id)) ? String(contact_id) : null;
  if (!property_id || !UUID.test(String(property_id))) return null;
  const { data, error } = await sb().from('property_ownerships').select('contact_id, is_primary')
    .eq('property_id', property_id).is('end_date', null).order('is_primary', { ascending: false }).limit(1);
  if (error) throw error;
  return (data && data[0] && data[0].contact_id) || null;
}

function assertAllProperties(principal, properties) {
  if (!properties.length) throw new P.AccessError('no current property for this homeowner', null);
  for (const p of properties) P.assertProperty(principal, { property_id: p.property_id, community_id: p.community_id });
}

const LOT_NOTE = 'Each property is its own account. Never add balances across properties, and a credit on one property never offsets a balance on another. Discuss one property at a time.';

function homeownerOut(c) {
  return {
    contact_id: c.id, name: c.full_name, preferred_name: c.preferred_name || null,
    email: c.primary_email || c.secondary_email || null, phone: c.primary_phone || null,
    mailing_address: c.mailing_address || null, language: c.preferred_language || null,
  };
}

/**
 * One homeowner, for a conversation, in the LOT's context (Ed 2026-12-01: the homeowner
 * is the relationship, the lot is the account). With property_id, or when the owner
 * has one property: that property's balance, ledger, violations, ACC and correspondence.
 * Owner of several and no property named: the homeowner, each property with its OWN
 * balance (never a total), and a request to name the property for its detail.
 * The 360 is the source (assembleHomeowner / assembleLot); this only shapes it.
 */
async function homeownerRecord(principal, { contact_id, property_id } = {}) {
  P.require(principal, 'homeowner_record');
  const cid = await contactFor({ contact_id, property_id });
  if (!cid) return { ok: false, error: 'homeowner_not_found' };
  const lots = await H360().contactLots(cid);
  const current = lots.filter((l) => l.current);
  const ledger = principal.capabilities.has('homeowner_ledger');
  const lotId = property_id ? String(property_id) : (current.length === 1 ? current[0].property_id : null);
  if (lotId) {
    const lot = lots.find((l) => l.property_id === lotId);
    if (!lot) return { ok: false, error: 'not_this_homeowners_property', detail: 'That property is not on this homeowner\'s ownership records.' };
    // Scope check BEFORE the lot is assembled.
    P.assertProperty(principal, { property_id: lot.property_id, community_id: lot.community_id });
    return lotRecord(principal, cid, lot, current, ledger);
  }
  // Several properties, none named: the relationship, each lot listed on its own.
  assertAllProperties(principal, current);
  const h = await H360().assembleHomeowner(cid);
  if (!h) return { ok: false, error: 'homeowner_not_found' };
  const hc = h.homeowner_correspondence || {};
  const LI = require('./lot_identity');
  const idents = await LI.identifyProperties(sb(), h.lots.map((l) => l.property_id));
  return {
    ok: true,
    homeowner: homeownerOut(h.contact),
    property_required: true,
    note: `${LOT_NOTE} This owner has ${h.lots.length} properties: call homeowner_record again with the property_id of the one being discussed for its ledger, violations, ACC and correspondence.`,
    properties: h.lots.map((l) => LI.withIdentity({
      property_id: l.property_id, address: l.address, community: l.community,
      ...(ledger ? { balance: l.balance_error ? null : money(l.balance_cents), balance_as_of: l.balance_as_of } : {}),
      open_violations: l.open_violations,
      ...(principal.capabilities.has('collections') ? { collection_status: l.collection_status } : {}),
    }, idents.get(l.property_id))),
    grouping: { level: h.grouping.level, label: h.grouping.label, verified: h.grouping.verified },
    possible_matches_on_other_records: (h.possible_matches || []).map((m) => ({ name: m.name, matched_on: m.matched_on, properties: m.lots.map((l) => l.address), staff_decision: m.staff_decision, note: 'A different owner record. Not confirmed as this person; never combine.' })),
    homeowner_correspondence: [
      ...(hc.interactions || []).slice(0, 6).map((i) => ({ when: day(i.sent_at || i.created_at), kind: i.type, direction: i.direction, subject: i.subject || null })),
      ...(hc.emails || []).slice(0, 6).map((e) => ({ when: day(e.received_at), kind: 'email', direction: e.direction, subject: e.subject || null, summary: e.ai_summary || null })),
    ].sort((a, b) => String(b.when || '').localeCompare(String(a.when || ''))).slice(0, 8),
    calls: (hc.calls || []).slice(0, 3).map((c) => ({ when: day(c.started_at), summary: c.brief || null })),
  };
}

async function lotRecord(principal, cid, lot, current, ledger) {
  const r = await H360().assembleLot(cid, lot.property_id);
  if (!r) return { ok: false, error: 'homeowner_not_found' };
  const h = await H360().assembleHomeowner(cid);
  const openViolations = (r.violations || []).filter((v) => v.open);
  const LI = require('./lot_identity');
  const idents = await LI.identifyProperties(sb(), [lot.property_id, ...current.map((l) => l.property_id)]);
  const plan = (r.paymentPlans || []).find((p) => p.status === 'active') || null;
  const out = {
    ok: true,
    homeowner: h ? homeownerOut(h.contact) : { contact_id: cid },
    property: LI.withIdentity({ property_id: r.lot.property_id, address: r.lot.address, community: r.lot.community, current_owner: r.lot.current, owner_since: r.lot.start_date, owner_until: r.lot.end_date }, idents.get(r.lot.property_id)),
    other_properties_of_this_owner: current.filter((l) => l.property_id !== lot.property_id).map((l) => LI.withIdentity({ property_id: l.property_id, address: l.address, community: l.community, note: 'separate account; not included here' }, idents.get(l.property_id))),
    note: LOT_NOTE,
    violations: {
      open: openViolations.slice(0, 10).map((v) => ({ category: v.category, stage: v.current_stage, opened: day(v.opened_at), detail: v.detail || null, at_attorney: !!v.sent_to_attorney_at })),
      open_count: openViolations.length,
      recently_resolved: (r.violations || []).filter((v) => !v.open && v.resolved_at).slice(0, 3).map((v) => ({ category: v.category, resolved: day(v.resolved_at), how: v.resolved_via || v.status_label })),
    },
    acc_applications: (r.arc || []).slice(0, 8).map((a) => ({ reference: a.reference, project: a.project, status: a.status, decision: a.decision, submitted: day(a.submitted_at), decided: day(a.decided_at), has_conditions: !!a.conditions })),
    correspondence: [
      ...(r.interactions || []).slice(0, 8).map((i) => ({ when: day(i.sent_at || i.created_at), kind: i.type, direction: i.direction, subject: i.subject || null, status: i.status || null })),
      ...(r.emails || []).slice(0, 8).map((e) => ({ when: day(e.received_at), kind: 'email', direction: e.direction, subject: e.subject || null, summary: e.ai_summary || null })),
    ].sort((a, b) => String(b.when || '').localeCompare(String(a.when || ''))).slice(0, 10),
    homeowner_calls: ((h && h.homeowner_correspondence && h.homeowner_correspondence.calls) || []).slice(0, 3).map((c) => ({ when: day(c.started_at), summary: c.brief || null })),
  };
  if (ledger) {
    const b = r.ar.buckets || {};
    out.balance = r.ar.error ? { amount: null, error: r.ar.error } : {
      amount: money(r.ar.balance_cents), as_of: r.ar.as_of || null, property: r.lot.address,
      source: r.lot.current ? 'this property\'s current owner ledger' : 'this owner\'s former period on this property',
      totals: Object.fromEntries(Object.entries(b).filter(([, v]) => v.count).map(([k, v]) => [k, money(v.total_cents)])),
      recent_transactions: (r.ar.transactions || []).slice(0, 8).map((t) => ({ date: day(t.transaction_date), description: t.description, amount: money(t.amount_cents) })),
    };
    out.payment_plan = plan ? { status: plan.status, installment: money(plan.installment_amount_cents), frequency: plan.frequency, next_due: day(plan.next_due_date), remaining: money(plan.balance_remaining_cents) } : null;
    if (r.amenity) out.amenity_access = { allowed: r.amenity.allowed !== false, reason: r.amenity.reason || null };
  }
  // Decisions pending on this account (owner authorizations whose items name one of its lots).
  if (principal.kind === 'owner') {
    try {
      const { data: pend, error: pErr } = await sb().from('owner_authorizations').select('subject, summary, items, expires_at').eq('status', 'requested').order('requested_at', { ascending: false }).limit(50);
      if (pErr) throw pErr;
      const ids = [r.lot.property_id];
      out.pending_decisions = (pend || []).filter((a) => ids.some((id) => JSON.stringify(a.items || []).includes(id))).map((a) => {
        const item = (a.items || []).find((i) => ids.some((id) => JSON.stringify(i).includes(id))) || {};
        return { request: a.subject, about: item.reason || item.title || item.description || null, expires: a.expires_at ? day(a.expires_at) : null };
      });
    } catch (e) { console.warn('[lookups] pending decisions read failed', e.message); }
  }
  if (principal.capabilities.has('collections')) {
    out.collections = (r.collections || []).map((c) => ({ status: c.collection_status, since: day(c.status_since), bankruptcy_chapter: c.bankruptcy_chapter || null }));
    out.at_attorney = !!(r.at_attorney && r.at_attorney.any);
  }
  return out;
}

async function homeownerTransactions(principal, { property_id: requested, from, to, limit } = {}) {
  P.require(principal, 'homeowner_ledger');
  const property_id = requested || (Array.isArray(principal.properties) && principal.properties.length === 1 ? principal.properties[0] : null);
  if (!property_id || !UUID.test(String(property_id))) return { ok: false, error: 'property_id_required' };
  const { data: prop, error } = await sb().from('properties').select('id, street_address, unit, community_id, trusted_account_number, vantaca_account_id, communities:community_id(name)').eq('id', property_id).maybeSingle();
  if (error) throw error;
  if (!prop) return { ok: false, error: 'property_not_found' };
  P.assertProperty(principal, { property_id: prop.id, community_id: prop.community_id });
  const { currentOwnerActivity, currentOwnerBalance } = require('../ar/current_owner_ledger');
  const n = Math.min(100, Math.max(1, Number(limit) || 25));
  const rows = await currentOwnerActivity(sb(), prop.id, { ascending: false, limit: n, from: from || undefined, to: to || undefined });
  const bal = await currentOwnerBalance(sb(), prop.id);
  return {
    ok: true, ...require('./lot_identity').identityOf(prop), address: prop.street_address, balance: bal ? money(bal.balance_cents) : null, balance_as_of: bal ? day(bal.most_recent_txn_date) : null,
    transactions: rows.map((t) => ({ date: day(t.transaction_date), description: t.description, type: t.txn_type, category: t.charge_category || null, amount: money(t.amount_cents), running_balance: money(t.running_balance_cents) })),
    showing: rows.length,
  };
}

/**
 * The signed-in homeowner's OWN lot, homeowner-facing fields only (Claire in the portal).
 * Built from lib/claire/caller_context (property, balance under the community's
 * financial-access rule, open violations, open ACC) plus their payment plan, recent
 * ACC decisions and correspondence that was actually exchanged with them. Never
 * internal notes, staff summaries, collection or legal status.
 */
async function myAccount(principal, { property_id } = {}) {
  P.require(principal, 'my_account');
  const pid = property_id || (Array.isArray(principal.properties) && principal.properties.length === 1 ? principal.properties[0] : null);
  if (!pid || !UUID.test(String(pid))) return { ok: false, error: 'property_id_required' };
  const { data: prop, error } = await sb().from('properties').select('id, street_address, community_id').eq('id', pid).maybeSingle();
  if (error) throw error;
  if (!prop) return { ok: false, error: 'property_not_found' };
  P.assertProperty(principal, { property_id: prop.id, community_id: prop.community_id });
  const ledger = principal.capabilities.has('homeowner_ledger');
  const CC = require('../claire/caller_context');
  const ctx = await CC.loadCallerContext(prop.id, { includeBalance: ledger });
  if (!ctx) return { ok: false, error: 'account_unavailable' };
  const out = { ok: true, property: ctx.address, community: ctx.community, open_violations: ctx.open_violations || [], open_acc_applications: ctx.open_acc || [] };
  if (ledger) {
    out.balance = ctx.balance ? { amount: ctx.balance.amount, as_of: day(ctx.balance.as_of) } : { amount: null, note: 'No balance is on file for this account yet.' };
    const { data: plans, error: pErr } = await sb().from('payment_plans').select('status, installment_amount_cents, frequency, next_due_date, balance_remaining_cents')
      .eq('property_id', prop.id).eq('status', 'active').limit(1);
    if (pErr) console.warn('[lookups] payment plan read failed', pErr.message);
    const plan = (plans || [])[0];
    out.payment_plan = plan ? { installment: money(plan.installment_amount_cents), frequency: plan.frequency, next_due: day(plan.next_due_date), remaining: money(plan.balance_remaining_cents) } : null;
  } else {
    out.balance_note = 'Account balances are not available in this portal for this account yet. Do not point them to a tile or screen for it; offer to have the team confirm it.';
  }
  try {
    const cases = await require('../acc/address_cases').accCasesForAddress(sb(), { communityId: prop.community_id, address: prop.street_address });
    out.recent_acc_decisions = cases.filter((c) => c.status === 'decided').slice(0, 3).map((c) => ({ project: c.project_summary || null, decision: (c.effective && c.effective.decision_type) || c.decision_type || null, decided: day((c.effective && c.effective.finalized_at) || c.decided_at) }));
  } catch (e) { console.warn('[lookups] acc read failed', e.message); }
  try {
    const rows = await require('../interactions/history').fetchInteractionsForProperty(prop.id, { caller_facing: true });
    out.correspondence = rows.filter((r) => ['inbound', 'outbound'].includes(r.direction) && !/note/i.test(String(r.type || '')))
      .slice(0, 8).map((r) => ({ when: day(r.sent_at), kind: String(r.type || '').replace(/_/g, ' '), direction: r.direction === 'inbound' ? 'from you' : 'to you', subject: r.subject || null }));
  } catch (e) { console.warn('[lookups] correspondence read failed', e.message); }
  return out;
}

/**
 * Upcoming meetings, events and amenity bookings (dates only, never who) for one community,
 * plus the portal tiles that are live there with their exact on-screen titles. The same
 * calendar the portal's Calendar tile shows (lib/portal/community_calendar).
 */
async function communityCalendar(principal, { community, days } = {}) {
  P.require(principal, 'community_info');
  const cid = community ? null : (Array.isArray(principal.communities) && principal.communities.length === 1 ? principal.communities[0] : null);
  let target;
  if (cid) { P.assertCommunity(principal, cid); target = (await communities()).find((c) => c.id === cid) || { id: cid, name: null }; }
  else { const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r }; target = r.community; }
  const horizon = Math.min(365, Math.max(7, Number(days) || 120));
  const items = await require('../portal/community_calendar').communityCalendarItems(sb(), target.id, { fromMs: Date.now() - 864e5, toMs: Date.now() + horizon * 864e5 });
  const when = (s) => (s ? String(s).slice(0, 16).replace('T', ' ') : null);
  let tiles = [];
  try { tiles = await require('../portal/live_tiles').liveTiles(sb(), target.id); } catch (e) { console.warn('[lookups] live tiles failed', e.message); }
  return {
    ok: true, community: target.name, horizon_days: horizon,
    meetings: items.filter((i) => i.kind === 'meeting').slice(0, 8).map((i) => ({ title: i.title, when: when(i.starts_at), location: i.location, description: i.description })),
    events: items.filter((i) => i.kind === 'event').slice(0, 10).map((i) => ({ title: i.title, when: when(i.starts_at), location: i.location })),
    amenity_reserved_dates: items.filter((i) => i.kind === 'amenity_booking').slice(0, 40).map((i) => ({ amenity: i.location, date: String(i.starts_at).slice(0, 10) })),
    portal_tiles_live: tiles.map((t) => t.title),
    note: 'Name only tiles in portal_tiles_live, exactly as written. If something is not there, it is not in the portal for this community yet.',
  };
}

/**
 * An association as a senior community manager knows it: size and makeup, how long Bedrock has
 * managed it, its board, amenities, governing documents on file, vendors under contract, its
 * receivables and enforcement load, and the open work. All from existing records; financial
 * statements stay in association_financials. Compare two associations by calling this for each.
 */
async function associationProfile(principal, { community } = {}) {
  P.require(principal, 'association_profile');
  const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r };
  const cid = r.community.id;
  const run = (q) => q.then((x) => x, (e) => ({ error: e }));
  const OPEN = ['open', 'waiting_human', 'waiting_third_party', 'waiting_resident'];
  const [com, props, owners, board, amen, docs, contracts, viol, work] = await Promise.all([
    run(sb().from('communities').select('name, legal_name, city, county, total_lots, management_status, management_start_date, gl_cutover_date, portal_active, fines_enabled, declaration_short_name, profile, in_city_limits').eq('id', cid).maybeSingle()),
    run(sb().from('properties').select('id', { count: 'exact', head: true }).eq('community_id', cid)),
    run(sb().from('property_ownerships').select('property_id, properties!inner(community_id)', { count: 'exact', head: true }).is('end_date', null).eq('properties.community_id', cid)),
    run(sb().from('board_members').select('name, position, term_end').eq('community_id', cid).eq('is_active', true).limit(12)),
    run(sb().from('amenities').select('name, amenity_type, hours_text, is_rentable, management_vendor_name, status').eq('community_id', cid).limit(25)),
    run(sb().from('library_documents').select('category').eq('community_id', cid).eq('status', 'current').limit(1000)),
    run(sb().from('vendor_contracts').select('vendor_name_raw, service_category, annualized_amount, status').eq('community_id', cid).limit(80)),
    run(sb().from('violations').select('id', { count: 'exact', head: true }).eq('community_id', cid).is('resolved_at', null).not('current_stage', 'in', '(cured,closed,voided)')),
    run(sb().from('objectives').select('id', { count: 'exact', head: true }).eq('community_id', cid).in('status', OPEN)),
  ]);
  const errors = Object.fromEntries(Object.entries({ com, props, owners, board, amen, docs, contracts, viol, work }).filter(([, x]) => x && x.error).map(([k, x]) => [k, x.error.message || String(x.error)]));
  const c = (com && com.data) || {};
  const pf = (c.profile && typeof c.profile === 'object') ? c.profile : {};
  const docCats = {}; for (const d of (docs && docs.data) || []) docCats[d.category] = (docCats[d.category] || 0) + 1;
  const vendorRows = ((contracts && contracts.data) || []);
  const out = {
    ok: true, community: c.name || r.community.name,
    basics: { legal_name: c.legal_name || null, location: [c.city, c.county ? `${c.county} County` : null].filter(Boolean).join(', ') || null, in_city_limits: c.in_city_limits,
      lots: c.total_lots || null, properties_on_file: props && props.count, current_owner_records: owners && owners.count,
      managed_by_bedrock_since: day(c.management_start_date), management_status: c.management_status || null, books_in_trusted_since: day(c.gl_cutover_date),
      annual_assessment: pf.assessment_annual || pf.annual_assessment || null, assessment_frequency: pf.assessment_frequency || null,
      onsite: pf.onsite != null ? pf.onsite : null, portal_active: !!c.portal_active, fines_enabled: !!c.fines_enabled, declaration: c.declaration_short_name || null },
    board: ((board && board.data) || []).map((b) => ({ name: b.name, position: b.position, term_ends: day(b.term_end) })),
    amenities: ((amen && amen.data) || []).filter((a) => a.status !== 'inactive').map((a) => ({ name: a.name, type: a.amenity_type, hours: a.hours_text || null, rentable: !!a.is_rentable, managed_by: a.management_vendor_name || null })),
    amenities_in_profile: Array.isArray(pf.amenities) ? pf.amenities : undefined,
    governing_documents_on_file: docCats,
    vendors_under_contract: { count: vendorRows.length, annualized_total: Math.round(vendorRows.reduce((t, v) => t + (Number(v.annualized_amount) || 0), 0)), by_service: [...new Set(vendorRows.map((v) => v.service_category).filter(Boolean))].slice(0, 15) },
    enforcement: { open_violations: viol && viol.count },
    open_work_items: work && work.count,
  };
  if (principal.capabilities.has('association_ar')) {
    try { const ar = await associationAr(principal, { community: cid, top: 3 }); if (ar.ok) out.receivables = { accounts: ar.accounts, owing: ar.owing_count, total_owed: ar.total_owed, credits: ar.total_credits, largest: ar.largest_balances.map((x) => x.balance) }; } catch (e) { errors.receivables = e.message; }
  }
  if (Object.keys(errors).length) { out.errors = errors; console.warn('[lookups] association profile sources failed', JSON.stringify(errors)); }
  return out;
}

// ---- association -------------------------------------------------------------------
async function associationAr(principal, { community, top } = {}) {
  P.require(principal, 'association_ar');
  const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r };
  const { fetchAllQuery } = require('../db/fetch_all');
  const rows = await fetchAllQuery(() => sb().from('v_current_owner_balance').select('property_id, balance_cents, most_recent_txn_date').eq('community_id', r.community.id).order('property_id'), { orderBy: 'property_id' });
  const owing = rows.filter((x) => Number(x.balance_cents) > 0).sort((a, b) => Number(b.balance_cents) - Number(a.balance_cents));
  const credits = rows.filter((x) => Number(x.balance_cents) < 0);
  const n = Math.min(25, Math.max(0, Number(top) || 10));
  let largest = [];
  if (n && owing.length) {
    const ids = owing.slice(0, n).map((x) => x.property_id);
    const LI = require('./lot_identity');
    const idents = await LI.identifyProperties(sb(), ids);
    largest = owing.slice(0, n).map((x) => LI.withIdentity({ property_id: x.property_id, address: (idents.get(x.property_id) || {}).street_address || null, balance: money(x.balance_cents) }, idents.get(x.property_id)));
  }
  return {
    ok: true, community: r.community.name, source: 'current owner ledger',
    accounts: rows.length, owing_count: owing.length, total_owed: money(owing.reduce((s, x) => s + Number(x.balance_cents), 0)),
    credit_count: credits.length, total_credits: money(credits.reduce((s, x) => s + Number(x.balance_cents), 0)), largest_balances: largest,
  };
}

async function governingDocuments(principal, { community, question } = {}) {
  P.require(principal, 'governing_documents');
  const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r };
  const q = String(question || '').trim();
  if (!q) return { ok: false, error: 'question_required' };
  const { getRelevantChunks } = require('../hybrid_retrieval');
  // The whole ranked result: the retriever self-limits (CLAUDE.md: never truncate it).
  const text = await getRelevantChunks(q, r.community.name);
  return { ok: true, community: r.community.name, excerpts: text || '', note: text ? 'Quote the provision; say which document it comes from.' : 'Nothing relevant found in this association\'s documents.' };
}

function summarizeSections(sections, cols) {
  const val = (v) => (v == null ? null : money(v));
  return (sections || []).map((s) => ({
    section: s.label,
    groups: (s.groups || []).map((g) => {
      const tot = g.total || g.values || null;
      const sum = tot ? Object.fromEntries(cols.filter((k) => k in tot).map((k) => [k, val(tot[k])])) : null;
      const lines = (g.lines || []).filter((l) => l.kind === 'account').slice(0, 12).map((l) => ({ account: `${l.account_number} ${l.account_name}`, ...Object.fromEntries(cols.filter((k) => l.values && k in l.values).map((k) => [k, val(l.values[k])])) }));
      return { group: g.label, ...(sum ? { total: sum } : {}), lines };
    }),
    ...(s.total ? { total: Object.fromEntries(cols.filter((k) => k in s.total).map((k) => [k, val(s.total[k])])) } : {}),
  }));
}

async function associationFinancials(principal, { community, report, as_of, fund } = {}) {
  P.require(principal, 'association_financials');
  const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r };
  const M = require('../statements/model');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(as_of || '')) ? String(as_of) : monthEndBefore();
  const kind = report === 'income_budget' ? 'income_budget' : 'balance_sheet';
  if (kind === 'balance_sheet') {
    const m = await M.buildBalanceSheetModel(sb(), { community_id: r.community.id, as_of: date });
    return {
      ok: true, community: r.community.name, report: 'balance sheet', as_of: date, status: m.lifecycle && m.lifecycle.label,
      totals: Object.fromEntries(Object.entries(m.totals || {}).filter(([k]) => k !== 'balanced').map(([k, v]) => [k, typeof v === 'object' && v ? money(v.current) : money(v)])),
      sections: summarizeSections(m.sections, ['current', 'prior_month']), warnings: m.warnings || [],
    };
  }
  const m = await M.buildIncomeBudgetModel(sb(), { community_id: r.community.id, period_end: date, fund: fund || 'OPR' });
  const cols = (m.columns || []).map((c) => c.key || c).filter((k) => typeof k === 'string');
  return {
    ok: true, community: r.community.name, report: 'income vs budget', fund: m.fund, period_end: date, status: m.lifecycle && m.lifecycle.label, has_budget: m.has_budget,
    columns: (m.columns || []).map((c) => (c && c.key ? `${c.key}: ${c.label || ''}` : String(c))),
    sections: summarizeSections(m.sections, cols),
    net: m.net && m.net.values ? Object.fromEntries(Object.entries(m.net.values).map(([k, v]) => [k, money(v)])) : null,
    warnings: m.warnings || [],
  };
}

async function vendors(principal, { community, query } = {}) {
  P.require(principal, 'vendors');
  const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r };
  const out = { ok: true, community: r.community.name };
  if (query) {
    const { lookupCommunityVendor } = require('../askEdTools');
    out.vendor_lookup = await lookupCommunityVendor({ community: r.community.name, category: String(query) });
  }
  const { data: contracts, error } = await sb().from('vendor_contracts')
    .select('vendor_name_raw, service_category, service_description, effective_date, end_date, auto_renews, annualized_amount, total_amount, status, execution_status')
    .eq('community_id', r.community.id).order('vendor_name_raw').limit(60);
  if (error) out.contracts_error = error.message;
  else out.contracts = (contracts || []).filter((c) => !query || JSON.stringify(c).toLowerCase().includes(String(query).toLowerCase()) || (contracts || []).length <= 25)
    .map((c) => ({ vendor: c.vendor_name_raw, service: c.service_category || c.service_description, start: day(c.effective_date), end: day(c.end_date), auto_renews: c.auto_renews, annualized: c.annualized_amount != null ? Number(c.annualized_amount) : null, total: c.total_amount != null ? Number(c.total_amount) : null, status: c.status || c.execution_status }));
  return out;
}

async function openPayables(principal, { community, as_of } = {}) {
  P.require(principal, 'vendors');
  const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r };
  const { loadOpenApAsOf } = require('../accounting/ap_as_of');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(as_of || '')) ? String(as_of) : new Date().toISOString().slice(0, 10);
  const res = await loadOpenApAsOf(sb(), r.community.id, date);
  const open = (res && (res.open || res.invoices || res)) || [];
  const list = Array.isArray(open) ? open : [];
  return {
    ok: true, community: r.community.name, as_of: date, open_count: list.length,
    total_open: money(list.reduce((s, i) => s + Number(i.open_cents != null ? i.open_cents : (i.total_cents || 0) - (i.amount_paid_cents || 0)), 0)),
    invoices: list.slice(0, 20).map((i) => ({ vendor: (i.vendors && i.vendors.name) || i.vendor_name || null, invoice: i.vendor_invoice_number || null, date: day(i.invoice_date), due: day(i.due_date), open: money(i.open_cents != null ? i.open_cents : (i.total_cents || 0) - (i.amount_paid_cents || 0)), status: i.status || null })),
  };
}

/**
 * Find transactions in an association's books: "did X pay Y", "when did we pay", "find the
 * transaction". Posted GL lines, bank statement lines and (labeled, never summed) pre-conversion
 * history. Same audience as the financial statements (association_financials): owner, staff and
 * board; never a homeowner.
 */
async function searchLedger(principal, args = {}) {
  P.require(principal, 'association_financials');
  const r = await resolveCommunity(principal, args.community); if (r.error) return { ok: false, ...r };
  return require('./ledger').searchLedger(sb(), r.community, args);
}

/** Where an association's books stand: trial balance, AR tie-out, bank rec standing per account, budget. */
async function booksStatus(principal, { community } = {}) {
  P.require(principal, 'association_financials');
  const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r };
  const st = await require('../accounting/reconciliation_status').reconciliationStatus(sb(), r.community.id);
  return {
    ok: true, community: r.community.name,
    trial_balance: { balanced: !!st.tb.ok, difference: st.tb.ok ? 0 : st.tb.diff },
    ar_tie_out: { state: st.ar.state, difference: st.ar.diff },
    bank_reconciliation: { all_reconciled: !!st.bank.ok, oldest_through: day(st.bank.through), accounts: (st.bank.accounts || []).map((a) => ({ account: a.account, through: day(a.through), standing: a.standing_label || a.standing || null, reconciled: !!a.reconciled })), error: st.bank.error || undefined },
    budget: { fiscal_year: st.budget.fiscal_year, loaded: !!st.budget.ok },
    exceptions: st.exceptions || [], not_checked: st.notes || [],
  };
}

// ---- tools -------------------------------------------------------------------------
// One definition per lookup, shared by every conversational surface. A surface gets
// only the tools its principal holds a capability for (toolsFor).
const TOOLS = [
  { name: 'find_homeowner', capability: 'homeowner_search', fn: findHomeowner,
    description: 'Find a homeowner by name, street address (house number AND full street name), account number, email or phone. Returns matches with contact_id and each property with its association, property_id and account number. A house number alone is refused; an address that fits more than one lot returns the candidates and no homeowner. Use before homeowner_record when you do not have an id.',
    input_schema: { type: 'object', properties: { query: { type: 'string' }, community: { type: 'string', description: 'association name, optional' } }, required: ['query'] } },
  { name: 'find_property', capability: 'homeowner_search', fn: (p, a) => require('./account_position').findProperty(p, a, { supabase: sb(), resolveCommunity }),
    description: 'Find a property by house number AND full street name (the street type, Court or Drive, is optional) or by owner account number, across EVERY association you can see (no association needed). Returns the lot with its association, community_id, property_id and account number. Only status "resolved" identifies a lot: use it and never ask which association it is in. A house number alone is refused, and a partial or ambiguous address returns every candidate with none picked: never draw a conclusion from a candidate. Always name a lot by its association, property_id and account number, never by the house number alone.',
    input_schema: { type: 'object', properties: { address: { type: 'string', description: 'street number and street name (the suffix is optional)' }, account: { type: 'string', description: 'optional: the owner account number, when the address is missing or does not match' }, community: { type: 'string', description: 'optional' } } } },
  { name: 'account_position', capability: 'homeowner_record', fn: (p, a) => require('./account_position').accountPosition(p, a, { supabase: sb() }),
    description: 'Before answering about a payment or a balance: one owner account as an accountant reads it. Balance and transactions (each labeled current or pre-conversion history), the association interest policy and interest computed but NOT yet posted for recent months, prepared or held accounting runs not yet posted, checks in Check Receipts for the lot, and open accounting work on the association. Use it to explain a payment that differs from the balance (unposted interest, fees) before asking anyone.',
    input_schema: { type: 'object', properties: { property_id: { type: 'string' }, months: { type: 'number', description: 'months of unposted interest to compute, default 3' } }, required: ['property_id'] } },
  { name: 'homeowner_record', capability: 'homeowner_record', fn: homeownerRecord,
    description: 'One homeowner, in ONE property\'s context: contact details, and for that property its own balance and recent transactions, open violations, ACC applications and decisions, correspondence, payment plan and collection status. Each property is its own account: pass property_id for the property being discussed. Called without property_id for an owner of several properties, it lists each property with its own balance and asks for the property_id. Never add balances across properties; a credit on one never offsets another. possible_matches_on_other_records are different owner records NOT confirmed as this person: never combine them.',
    input_schema: { type: 'object', properties: { contact_id: { type: 'string' }, property_id: { type: 'string' } } } },
  { name: 'my_account', capability: 'my_account', fn: myAccount,
    description: 'The signed-in homeowner own account: their property, balance and as-of date, payment plan, open violations and their stage, ACC applications and recent decisions, and recent letters and emails with them.',
    input_schema: { type: 'object', properties: { property_id: { type: 'string', description: 'omit: their own property' } } } },
  { name: 'association_profile', capability: 'association_profile', fn: associationProfile,
    description: 'One association as a community manager knows it: size, lots and owners, how long Bedrock has managed it, its board, amenities, governing documents on file, vendors under contract, receivables, open violations and open work. For a general question about an association, or to compare associations (call it for each, in the same round). Money detail is in association_financials.',
    input_schema: { type: 'object', properties: { community: { type: 'string' } }, required: ['community'] } },
  { name: 'community_calendar', capability: 'community_info', fn: communityCalendar,
    description: 'Upcoming board and annual meetings, community events, the dates the clubhouse or other amenities are already reserved, and the portal tiles that are live for this community (exact titles). Use for when is the next meeting, is the clubhouse free, where do I find something in the portal.',
    input_schema: { type: 'object', properties: { community: { type: 'string', description: 'omit for the homeowner own community' }, days: { type: 'number' } } } },
  { name: 'homeowner_transactions', capability: 'homeowner_ledger', fn: homeownerTransactions,
    description: 'A property\'s current-owner transaction history (newest first) and balance. Optional from/to dates (YYYY-MM-DD).',
    input_schema: { type: 'object', properties: { property_id: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'number' } }, required: ['property_id'] } },
  { name: 'association_receivables', capability: 'association_ar', fn: associationAr,
    description: 'An association\'s homeowner receivables: how many owe, total owed, credits, and the largest balances with addresses.',
    input_schema: { type: 'object', properties: { community: { type: 'string' }, top: { type: 'number' } }, required: ['community'] } },
  { name: 'governing_documents', capability: 'governing_documents', fn: governingDocuments,
    description: 'Search an association\'s governing documents (declaration, bylaws, rules, policies) and Texas law for a question. Returns the relevant provisions.',
    input_schema: { type: 'object', properties: { community: { type: 'string' }, question: { type: 'string' } }, required: ['community', 'question'] } },
  { name: 'association_financials', capability: 'association_financials', fn: associationFinancials,
    description: 'An association\'s financial statements from the books: report "balance_sheet" (cash, reserves, fund balances) or "income_budget" (actual vs budget, month and year to date). Defaults to the last month end.',
    input_schema: { type: 'object', properties: { community: { type: 'string' }, report: { type: 'string', enum: ['balance_sheet', 'income_budget'] }, as_of: { type: 'string' }, fund: { type: 'string' } }, required: ['community'] } },
  { name: 'vendors_and_contracts', capability: 'vendors', fn: vendors,
    description: 'An association\'s vendors and contracts (service, term, cost, renewal). Optional query for a service or vendor name.',
    input_schema: { type: 'object', properties: { community: { type: 'string' }, query: { type: 'string' } }, required: ['community'] } },
  { name: 'search_ledger', capability: 'association_financials', fn: searchLedger,
    description: `Find transactions in an association's books. Use for ANY "did the association pay X", "when did we pay Y", "was Z received", "how much did we pay for", or "find the transaction" question, before saying anything is not in the records. Searches the posted general ledger (journal entries and lines, with each entry's bank line), the bank statement lines, and the pre-conversion history (migrated Vantaca detail before trustEd kept the books, returned separately as history and never part of balances). Search by text (payee, vendor, memo or description; give the payee and its other names, e.g. "IRS treasury tax"), amount in dollars, account number or name, and a from/to date range (YYYY-MM-DD). Returns date, JE reference, account, debit/credit, memo and the bank line.`,
    input_schema: { type: 'object', properties: { community: { type: 'string' }, text: { type: 'string', description: 'payee, vendor or description words' }, amount: { type: 'number', description: 'dollars' }, account: { type: 'string', description: 'GL account number or name' }, from: { type: 'string' }, to: { type: 'string' }, include_history: { type: 'boolean', description: 'default true' }, limit: { type: 'number' } }, required: ['community'] } },
  { name: 'books_status', capability: 'association_financials', fn: booksStatus,
    description: 'Where an association\'s books stand: trial balance, AR subledger tie-out, bank reconciliation standing for each bank account (through which month, reconciled or not), budget loaded, and the open exceptions.',
    input_schema: { type: 'object', properties: { community: { type: 'string' } }, required: ['community'] } },
  { name: 'open_payables', capability: 'vendors', fn: openPayables,
    description: 'An association\'s open vendor invoices (accounts payable) as of today or a date.',
    input_schema: { type: 'object', properties: { community: { type: 'string' }, as_of: { type: 'string' } }, required: ['community'] } },
];
const BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

/** The tool definitions this principal may use (model-facing shape). */
function toolsFor(principal) {
  return TOOLS.filter((t) => principal.capabilities.has(t.capability)).map(({ name, description, input_schema }) => ({ name, description, input_schema }));
}
function isLookup(name) { return Object.prototype.hasOwnProperty.call(BY_NAME, name); }

/** Run one lookup for a principal. Never throws: { ok:false, error } on refusal or failure. */
async function runLookup(name, principal, args = {}) {
  const t = Object.prototype.hasOwnProperty.call(BY_NAME, name) ? BY_NAME[name] : null;
  if (!t) return { ok: false, error: 'unknown_lookup' };
  try {
    if (!principal || !principal.capabilities || !principal.capabilities.has(t.capability)) throw new P.AccessError(`not authorized for ${t.capability}`);
    return await t.fn(principal, args || {});
  } catch (e) {
    if (e.code === 'forbidden') {
      console.warn('[lookups] refused', JSON.stringify({ lookup: name, kind: principal && principal.kind, user: principal && principal.user_id, reason: e.message }));
      return { ok: false, error: 'forbidden', detail: e.message };
    }
    console.error('[lookups] failed', JSON.stringify({ lookup: name, error: e.message }));
    return { ok: false, error: 'lookup_failed', detail: String(e.message || e).slice(0, 200) };
  }
}

module.exports = { TOOLS, toolsFor, isLookup, runLookup, resolveCommunity, findHomeowner, homeownerQueryKind, homeownerRecord, myAccount, communityCalendar, associationProfile, homeownerTransactions, associationAr, governingDocuments, associationFinancials, vendors, openPayables, searchLedger, booksStatus, _setClientForTests };

// ============================================================================
// lib/comms/broadcast/audience.js  (Ed 2026-12-04, migration 660)
// ----------------------------------------------------------------------------
// The broadcast recipient ledger, BEFORE anything is sent: every intended
// person, per lot and channel, including those who will not get email, each
// with the reason (Ed: "Show the actual recipient list, excluded recipients and
// reasons for exclusion before approval").
//
// Filters (campaign.audience_filter, all optional, combined with AND):
//   sections[]      property_assessment_sections.section
//   streets[]       street key from lib/lookups/lot_identity.parseAddress
//   property_ids[]  explicit lots
//   contact_ids[]   explicit homeowners
//   roles: ['board'] only active board members of the association
//
// Former clients: lib/community/lifecycle.js is the control. An ended
// community has no recipients; an optional broadcast also stops while a
// community is terminating (service 'broadcast_optional').
//
// Every read is paged and ordered (lib/db/fetch_all), and the lot count is
// cross-checked against an independent count (CLAUDE.md preview rule).
// ============================================================================
const LC = require('../../community/lifecycle');
const { fetchAllQuery } = require('../../db/fetch_all');
const { parseAddress } = require('../../lookups/lot_identity');
const { emailStatus } = require('../../portal/adoption_counts');
const P = require('./policy');
const Prefs = require('../preferences');

const lc = (s) => String(s || '').trim().toLowerCase();
const must = (r, what) => { if (r.error) throw Object.assign(new Error(`${what}: ${r.error.message}`), { code: r.error.code }); return r.data; };

/** PURE: the comparable street key of an address ("canyon chase drive"). */
function streetKey(address) {
  const a = parseAddress(address);
  return [...a.name, a.suffix].filter(Boolean).join(' ') || null;
}

async function inChunks(ids, size, fn) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) {
    // eslint-disable-next-line no-await-in-loop
    out.push(...await fn(ids.slice(i, i + size)));
  }
  return out;
}

/** Which communities, and why any were refused. */
async function scopeCommunities(supabase, campaign, { managementCompanyId } = {}) {
  const service = P.lifecycleServiceFor(campaign.notice_class);
  const refused = [];
  let rows = [];
  if (campaign.scope === 'all_communities') {
    const ops = await LC.operationalCommunities(supabase);
    for (const c of ops) {
      if (c.is_demo) continue;
      if (managementCompanyId && c.management_company_id && c.management_company_id !== managementCompanyId) continue;
      const d = LC.evaluate(service, c);
      if (d.allowed) rows.push(c); else refused.push({ community_id: c.id, name: c.name, reason: d.reason });
    }
  } else {
    if (!campaign.target_community_id) return { communities: [], refused };
    const d = await LC.canDo(service, campaign.target_community_id);
    if (!d.allowed) refused.push({ community_id: campaign.target_community_id, name: d.row && d.row.name, reason: d.reason });
    else rows.push({ id: campaign.target_community_id });
  }
  if (!rows.length) return { communities: [], refused };
  const comm = must(await supabase.from('communities')
    .select('id, name, legal_name, hoa_legal_name, brand_primary_color, brand_accent_color, brand_text_on_primary, logo_storage_path, logo_height_px, signoff_signature, is_demo')
    .in('id', rows.map((r) => r.id)), 'communities');
  return {
    refused,
    communities: comm.map((c) => ({
      id: c.id, name: c.name, legal_name: c.legal_name || c.hoa_legal_name || c.name, is_demo: !!c.is_demo,
      brand: { primary_color: c.brand_primary_color, accent_color: c.brand_accent_color, text_on_primary: c.brand_text_on_primary, logo_height_px: c.logo_height_px },
      logo_storage_path: c.logo_storage_path, signoff_signature: c.signoff_signature,
    })),
  };
}

/**
 * Build the full ledger for a campaign. Returns:
 *   { rows, communities, refused, counts, cross_check, paper, filter_echo }
 * rows: { channel, contact_id, property_id, email, recipient_full_name, recipient_first_name,
 *         community_id, community_name, community_legal_name, recipient_role, street_address,
 *         status, suppression_reason, needs_paper }
 */
async function buildLedger(supabase, campaign, opts = {}) {
  const f = campaign.audience_filter || {};
  const channels = campaign.channels && campaign.channels.length ? campaign.channels : ['email'];
  const audience = campaign.audience || 'owners_only';
  const { communities, refused } = await scopeCommunities(supabase, campaign, opts);
  const commById = new Map(communities.map((c) => [c.id, c]));
  const cids = communities.map((c) => c.id);
  const empty = { rows: [], communities, refused, counts: summarize([]), cross_check: { ok: true, lots_read: 0, lots_counted: 0 } };
  if (!cids.length) return empty;

  // Lots (paged + ordered), cross-checked against an independent count.
  const props = await inChunks(cids, 50, (chunk) => fetchAllQuery(() => supabase.from('properties')
    .select('id, community_id, street_address, excluded_at').in('community_id', chunk)));
  let counted = 0;
  for (const cid of cids) {
    const r = await supabase.from('properties').select('id', { count: 'exact', head: true }).eq('community_id', cid);
    if (r.error) throw new Error(`property count: ${r.error.message}`);
    counted += r.count || 0;
  }
  const cross_check = { ok: counted === props.length, lots_read: props.length, lots_counted: counted };

  // Narrow lots by section / street / explicit property.
  let lots = props;
  if (Array.isArray(f.sections) && f.sections.length) {
    const want = new Set(f.sections.map((s) => lc(s)));
    const secs = await inChunks(cids, 50, (chunk) => fetchAllQuery(() => supabase.from('property_assessment_sections')
      .select('property_id, community_id, section').in('community_id', chunk), { orderBy: 'property_id' }));
    const ok = new Set(secs.filter((s) => want.has(lc(s.section))).map((s) => s.property_id));
    lots = lots.filter((p) => ok.has(p.id));
  }
  if (Array.isArray(f.streets) && f.streets.length) {
    const want = new Set(f.streets.map((s) => streetKey(s) || lc(s)));
    lots = lots.filter((p) => want.has(streetKey(p.street_address)));
  }
  if (Array.isArray(f.property_ids) && f.property_ids.length) {
    const want = new Set(f.property_ids);
    lots = lots.filter((p) => want.has(p.id));
  }
  const lotById = new Map(lots.map((p) => [p.id, p]));
  const lotIds = [...lotById.keys()];

  // People on those lots.
  const people = [];
  const contactSel = 'id, full_name, preferred_name, primary_email, email_opt_out';
  if (audience !== 'residents_only' && lotIds.length) {
    const own = await inChunks(lotIds, 300, (chunk) => fetchAllQuery(() => supabase.from('property_ownerships')
      .select(`id, property_id, contact_id, contacts:contact_id(${contactSel})`).in('property_id', chunk).is('end_date', null)));
    for (const o of own) people.push({ role: 'owner', property_id: o.property_id, contact: o.contacts || { id: o.contact_id } });
  }
  if (audience !== 'owners_only' && lotIds.length) {
    const res = await inChunks(lotIds, 300, (chunk) => fetchAllQuery(() => supabase.from('property_residencies')
      .select(`id, property_id, contact_id, residency_type, contacts:contact_id(${contactSel})`).in('property_id', chunk).is('end_date', null)));
    const roleOf = { owner_occupied: 'resident_owner_occupied', renter: 'resident_renter', family_member: 'resident_family' };
    for (const r of res) people.push({ role: roleOf[r.residency_type] || 'resident_other', property_id: r.property_id, contact: r.contacts || { id: r.contact_id } });
  }

  // Board filter: active board members of the association (matched to the roster by email).
  let boardOnly = null;
  const boardExtras = [];
  if (Array.isArray(f.roles) && f.roles.includes('board')) {
    const bm = must(await supabase.from('board_members').select('id, community_id, name, email, is_active, term_end')
      .in('community_id', cids).eq('is_active', true).order('id').limit(500), 'board_members');
    const today = new Date().toISOString().slice(0, 10);
    const active = bm.filter((b) => !b.term_end || String(b.term_end) >= today);
    boardOnly = new Set(active.map((b) => lc(b.email)).filter(Boolean));
    const onRoster = new Set(people.map((p) => lc(p.contact && p.contact.primary_email)));
    for (const b of active) {
      if (!b.email || onRoster.has(lc(b.email))) continue;
      boardExtras.push({ role: 'board_member', property_id: null, community_id: b.community_id, contact: { id: null, full_name: b.name, primary_email: b.email } });
    }
  }
  let pool = people;
  if (boardOnly) pool = pool.filter((p) => boardOnly.has(lc(p.contact && p.contact.primary_email)));
  if (Array.isArray(f.contact_ids) && f.contact_ids.length) {
    const want = new Set(f.contact_ids);
    pool = pool.filter((p) => p.contact && want.has(p.contact.id));
  }
  pool = [...pool, ...boardExtras];

  // Stable order so "first lot keeps the email" is deterministic.
  pool.sort((a, b) => String(a.contact && a.contact.id || '').localeCompare(String(b.contact && b.contact.id || ''))
    || String(a.property_id || '').localeCompare(String(b.property_id || '')) || a.role.localeCompare(b.role));

  const { prefs, address } = await Prefs.loadFor(supabase, {
    contactIds: pool.map((p) => p.contact && p.contact.id),
    emails: pool.map((p) => p.contact && p.contact.primary_email),
  });

  const rows = [];
  const emailSeen = new Set();        // one email per address
  const personLotSeen = new Set();    // one row per (person, lot, channel)
  const lotPaperSeen = new Set();     // one required-method notice per lot
  for (const p of pool) {
    const c = p.contact || {};
    const lot = p.property_id ? lotById.get(p.property_id) : null;
    const communityId = lot ? lot.community_id : p.community_id;
    const comm = commById.get(communityId) || {};
    const key = `${c.id || lc(c.primary_email)}|${p.property_id || ''}`;
    if (personLotSeen.has(key)) continue;   // owner AND resident of the same lot: one row
    personLotSeen.add(key);
    const full = c.full_name || c.preferred_name || '';
    const base = {
      contact_id: c.id || null, property_id: p.property_id || null,
      email: c.primary_email ? lc(c.primary_email) : null,
      recipient_full_name: full || null, recipient_first_name: c.preferred_name || (full.split(/\s+/)[0] || null),
      community_id: communityId || null, community_name: comm.name || null, community_legal_name: comm.legal_name || null,
      recipient_role: p.role, street_address: lot ? lot.street_address : null,
    };
    if (channels.includes('email')) {
      const st = base.email ? emailStatus(base.email) : 'no_email';
      const a = address[base.email] || {};
      const facts = Prefs.factsFor({ contact: c, prefs: prefs.get(c.id), category: campaign.notice_category });
      const excludedLot = !!(lot && lot.excluded_at);
      const duplicate = st === 'valid' && emailSeen.has(base.email);
      const lotKey = p.property_id || `board:${base.email}`;
      const duplicateLot = p.role === 'owner' && lotPaperSeen.has(lotKey);
      const d = P.emailDecision(campaign.notice_class || 'optional', {
        emailStatus: st, bounced: !!a.bounced, complained: !!a.complained, optedOut: facts.optedOutOptional,
        duplicate, excludedLot, prefersPaper: facts.prefersPaper, role: p.role, duplicateLot,
      });
      if (d.status === 'queued') emailSeen.add(base.email);
      if (p.role === 'owner') lotPaperSeen.add(lotKey);
      rows.push({ ...base, channel: 'email', ...d });
    }
    if (channels.includes('portal') && p.property_id && p.role === 'owner' && !(lot && lot.excluded_at)) {
      const pk = `portal|${p.property_id}`;
      if (!personLotSeen.has(pk)) {   // one portal row per lot: the feed is by lot
        personLotSeen.add(pk);
        rows.push({ ...base, channel: 'portal', status: 'queued', suppression_reason: null, needs_paper: false });
      }
    }
  }
  return { rows, communities, refused, counts: summarize(rows), cross_check };
}

/** PURE: totals by channel, status, reason, community, section-free street. */
function summarize(rows) {
  const out = { email: { will_send: 0, excluded: 0, by_reason: {} }, portal: { lots: 0 }, needs_paper: 0, people: 0, lots: 0, by_community: {}, by_street: {} };
  const people = new Set(); const lots = new Set();
  for (const r of rows) {
    if (r.contact_id || r.email) people.add(r.contact_id || r.email);
    if (r.property_id) lots.add(r.property_id);
    if (r.needs_paper) out.needs_paper += 1;
    const bc = out.by_community[r.community_name || 'Board'] = out.by_community[r.community_name || 'Board'] || { email: 0, excluded: 0, portal: 0 };
    if (r.channel === 'portal') { out.portal.lots += 1; bc.portal += 1; continue; }
    if (r.status === 'queued') { out.email.will_send += 1; bc.email += 1; } else {
      out.email.excluded += 1; bc.excluded += 1;
      out.email.by_reason[r.suppression_reason] = (out.email.by_reason[r.suppression_reason] || 0) + 1;
    }
    const sk = streetKey(r.street_address);
    if (sk) out.by_street[sk] = (out.by_street[sk] || 0) + (r.status === 'queued' ? 1 : 0);
  }
  out.people = people.size; out.lots = lots.size;
  return out;
}

/** The streets and sections a community actually has (for the composer's pickers). */
async function filterOptions(supabase, communityId) {
  const props = await fetchAllQuery(() => supabase.from('properties').select('id, street_address').eq('community_id', communityId).is('excluded_at', null));
  const streets = {};
  for (const p of props) { const k = streetKey(p.street_address); if (k) streets[k] = (streets[k] || 0) + 1; }
  const secs = await fetchAllQuery(() => supabase.from('property_assessment_sections').select('property_id, section').eq('community_id', communityId), { orderBy: 'property_id' });
  const sections = {};
  for (const s of secs) sections[s.section] = (sections[s.section] || 0) + 1;
  const bm = must(await supabase.from('board_members').select('id').eq('community_id', communityId).eq('is_active', true).limit(100), 'board_members');
  return {
    streets: Object.entries(streets).sort((a, b) => a[0].localeCompare(b[0])).map(([name, lots]) => ({ name, lots })),
    sections: Object.entries(sections).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([name, lots]) => ({ name, lots })),
    board_members: bm.length, lots: props.length,
  };
}

module.exports = { buildLedger, summarize, streetKey, scopeCommunities, filterOptions };

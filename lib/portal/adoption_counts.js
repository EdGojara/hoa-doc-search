// ============================================================================
// lib/portal/adoption_counts.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// THE one place that counts portal adoption for an association. The Portal
// Adoption screen (GET /api/portal-admin/community/:id/adoption) and the
// reconciliation script (scripts/reconcile_portal_adoption.js) both read it;
// nothing else may count these numbers on its own.
//
// Why this exists. The old screen counted one row per current residency, so:
//   * a multi-lot owner counted once per lot, and tenants counted as owners;
//   * joint owners were whoever had a residency row, not who is on title;
//   * excluded (dead) lots were still read;
//   * "Invited" meant "a portal account exists". 642 Canyon Gate accounts were
//     created silently on 2026-11-29 with no email, and all showed as invited.
// Creating an account is NOT sending an invitation.
//
// DEFINITIONS (each count is for live lots: properties.excluded_at IS NULL)
//   total_properties   live lots.
//   current_owners     distinct contacts with a current ownership
//                      (property_ownerships.end_date IS NULL) on a live lot.
//                      Joint owners each count. A multi-lot owner counts once.
//   owners_valid_email current owners whose primary email is present, well
//                      formed (one address), not a placeholder, and not shared
//                      with an UNRELATED owner. Owners who share an inbox are
//                      related only if they co-own a lot together (a couple on
//                      one deed); otherwise every owner on that inbox is out.
//                      A management or role inbox is a real address and counts,
//                      and is reported separately (the invite roster still
//                      holds those back until Ed confirms them).
//   accounts_created   current owners with a portal account that is not
//                      revoked and reaches this association (a live lot grant
//                      here, or a board/association membership here), linked to
//                      the owner by contact, or by email when the account has
//                      no contact link. An account for the same person in
//                      another association does not count here.
//   invitations_sent   current owners whose account has proof an invitation
//                      email left Bedrock: an audit row written only after the
//                      mail provider accepted the message (see
//                      isInvitationSendProof). Account creation, invited_at,
//                      invited_by, a generated link, and a sign-in link the
//                      person requested themselves are not proof. Delivery to
//                      the inbox is not recorded anywhere (the Resend webhook
//                      is not built), so "sent" means accepted by the provider.
//   owners_logged_in   current owners whose account has ever signed in.
//   active_30d         current owners whose account signed in within 30 days.
//   tenants            distinct renter contacts on live lots who are not also
//                      current owners here. Shown separately, never in the
//                      owner counts.
// ============================================================================
'use strict';

const { normalizeEmail, classifyEmail } = require('./invite_roster');

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

// Addresses entered to fill a blank, not to reach a person.
const PLACEHOLDER_LOCAL = new Set([
  'no', 'none', 'na', 'n/a', 'noemail', 'nomail', 'noemailaddress', 'unknown', 'test', 'email', 'null',
  'blank', 'fake', 'tbd', 'pending', 'notprovided', 'noaddress', 'x', 'xx', 'xxx', 'xxxx',
]);
const PLACEHOLDER_DOMAINS = [
  'example.com', 'example.org', 'example.net', 'test.com', 'noemail.com', 'nomail.com', 'none.com',
  'email.com', 'fake.com', 'invalid', 'mailinator.com',
];

function isPlaceholderEmail(raw) {
  const e = normalizeEmail(raw);
  if (!e.includes('@')) return false;
  const [local, domain] = e.split('@');
  if (PLACEHOLDER_LOCAL.has(local)) return true;
  return PLACEHOLDER_DOMAINS.some((d) => domain === d || domain.endsWith('.' + d));
}

// Email status of one address on its own: 'valid' | 'management_inbox' |
// 'no_email' | 'multiple_emails' | 'invalid_email' | 'placeholder'.
function emailStatus(raw) {
  const bad = classifyEmail(raw);
  if (bad && bad.reason !== 'management_inbox') return bad.reason;
  if (isPlaceholderEmail(raw)) return 'placeholder';
  return bad ? 'management_inbox' : 'valid';
}

// Proof that an invitation email was accepted by the mail provider.
// Each of these rows is written only after sendEmail returned ok:
//   invite_emailed                 create-user / magic-link "email it" (api/portal_admin.js)
//   magic_link_sent + purpose=invite | via=bulk_invite | via=resend
//                                  bulk send and staff resend (api/portal_admin.js)
//   welcome_email_sent / _resent + state=sent
//                                  welcome after a verified access request (lib/portal/welcome_email.js)
// NOT proof: user_invited / bulk_silent_create (account created), magic_link_generated
// (a link handed over by hand, or nothing), and magic_link_sent from the portal
// sign-in page (a sign-in link the person asked for; its notes carry only id=).
const PROOF_ACTIONS = ['invite_emailed', 'magic_link_sent', 'welcome_email_sent', 'welcome_email_resent'];
function isInvitationSendProof(row) {
  if (!row || !row.action) return false;
  const notes = String(row.notes || '');
  switch (row.action) {
    case 'invite_emailed': return true;
    case 'magic_link_sent': return /(^|\s)(purpose=invite|via=bulk_invite|via=resend)(\s|$)/.test(notes);
    case 'welcome_email_sent':
    case 'welcome_email_resent': return /(^|\s)state=sent(\s|$)/.test(notes);
    default: return false;
  }
}

function ts(v) { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; }

// Pure. Every input is plain rows; nothing is read here.
//   properties  [{ id, street_address, unit }]                          live lots only
//   ownerships  [{ property_id, contact_id }]                           current (end_date null)
//   residencies [{ property_id, contact_id, residency_type }]           current (end_date null)
//   contacts    [{ id, full_name, preferred_name, primary_email }]
//   portalUsers [{ id, email, contact_id, status, created_at, invited_at, first_login_at, last_login_at, login_count }]
//   grants      [{ portal_user_id, property_id }]                       not revoked, live lots here
//   members     [{ portal_user_id }]                                    portal_user_communities here, not revoked
//   auditRows   [{ portal_user_id, action, notes, occurred_at }]
function computeAdoption(input, { now = Date.now() } = {}) {
  const properties = input.properties || [];
  const liveLot = new Map(properties.map((p) => [p.id, p]));
  const contactById = new Map((input.contacts || []).map((c) => [c.id, c]));

  // ---- Owners: contact -> lots (dedup; live lots only) ----
  const lotsByOwner = new Map();
  const ownersByLot = new Map();
  for (const o of input.ownerships || []) {
    if (!o || !o.contact_id || !liveLot.has(o.property_id)) continue;
    if (!lotsByOwner.has(o.contact_id)) lotsByOwner.set(o.contact_id, new Set());
    lotsByOwner.get(o.contact_id).add(o.property_id);
    if (!ownersByLot.has(o.property_id)) ownersByLot.set(o.property_id, new Set());
    ownersByLot.get(o.property_id).add(o.contact_id);
  }
  const ownerIds = [...lotsByOwner.keys()];

  // ---- Email validity, including "shared with an unrelated owner" ----
  const ownersByEmail = new Map();
  for (const cid of ownerIds) {
    const e = normalizeEmail((contactById.get(cid) || {}).primary_email);
    if (!e) continue;
    if (!ownersByEmail.has(e)) ownersByEmail.set(e, []);
    ownersByEmail.get(e).push(cid);
  }
  // Owners on one inbox are related when they are connected through lots they co-own.
  function allRelated(cids) {
    const want = new Set(cids);
    const seen = new Set([cids[0]]);
    const stack = [cids[0]];
    while (stack.length) {
      const c = stack.pop();
      for (const lot of lotsByOwner.get(c) || []) {
        for (const other of ownersByLot.get(lot) || []) {
          if (want.has(other) && !seen.has(other)) { seen.add(other); stack.push(other); }
        }
      }
    }
    return seen.size === want.size;
  }
  const sharedUnrelated = new Set();
  for (const cids of ownersByEmail.values()) {
    if (cids.length > 1 && !allRelated(cids)) for (const c of cids) sharedUnrelated.add(c);
  }

  // ---- Portal accounts, grants, proof ----
  const users = (input.portalUsers || []).filter((u) => u && u.id);
  const userById = new Map(users.map((u) => [u.id, u]));
  const grantedUserIds = new Set((input.grants || []).filter((g) => liveLot.has(g.property_id)).map((g) => g.portal_user_id));
  const reachesHere = new Set([...grantedUserIds, ...(input.members || []).map((m) => m.portal_user_id)]);
  const usersByContact = new Map();
  const usersByEmail = new Map();
  for (const u of users) {
    if (u.contact_id) { if (!usersByContact.has(u.contact_id)) usersByContact.set(u.contact_id, []); usersByContact.get(u.contact_id).push(u); }
    const e = normalizeEmail(u.email);
    if (e) { if (!usersByEmail.has(e)) usersByEmail.set(e, []); usersByEmail.get(e).push(u); }
  }
  const proofByUser = new Map();
  for (const a of input.auditRows || []) {
    if (!a || !a.portal_user_id || !isInvitationSendProof(a)) continue;
    const prev = proofByUser.get(a.portal_user_id);
    if (!prev || (ts(a.occurred_at) || 0) > (ts(prev.occurred_at) || 0)) proofByUser.set(a.portal_user_id, a);
  }

  function accountsFor(cid, email) {
    const out = new Map();
    for (const u of usersByContact.get(cid) || []) if (reachesHere.has(u.id)) out.set(u.id, u);
    if (email) {
      for (const u of usersByEmail.get(email) || []) {
        if (!u.contact_id && reachesHere.has(u.id)) out.set(u.id, u);
      }
    }
    return [...out.values()];
  }

  function summarizeAccounts(accts) {
    const live = accts.filter((u) => u.status !== 'revoked');
    const latest = (k) => live.reduce((best, u) => ((ts(u[k]) || 0) > (ts(best) || 0) ? u[k] : best), null);
    const proof = live.map((u) => proofByUser.get(u.id)).filter(Boolean)
      .sort((a, b) => (ts(b.occurred_at) || 0) - (ts(a.occurred_at) || 0))[0] || null;
    const primary = live[0] || accts[0] || null;
    return {
      has_account: live.length > 0,
      revoked_only: live.length === 0 && accts.length > 0,
      primary,
      invite_sent_at: proof ? proof.occurred_at : null,
      first_login_at: live.reduce((best, u) => (u.first_login_at && (!best || ts(u.first_login_at) < ts(best)) ? u.first_login_at : best), null),
      last_login_at: latest('last_login_at'),
      login_count: live.reduce((n, u) => n + (Number(u.login_count) || 0), 0),
    };
  }

  const lotLabel = (pid) => { const p = liveLot.get(pid) || {}; return [p.street_address, p.unit].filter(Boolean).join(' ') || ''; };
  const rows = [];
  const summary = {
    total_properties: properties.length,
    current_owners: ownerIds.length,
    owners_valid_email: 0,
    accounts_created: 0,
    invitations_sent: 0,
    owners_logged_in: 0,
    active_30d: 0,
  };
  const detail = {
    lots_without_owner: properties.filter((p) => !ownersByLot.has(p.id)).length,
    multi_lot_owners: 0,
    lots_with_joint_owners: [...ownersByLot.values()].filter((s) => s.size > 1).length,
    email_status: {},
    owners_valid_email_management_inbox: 0,
    owners_with_revoked_account_only: 0,
    accounts_created_not_invited: 0,
    tenants: 0,
    tenants_with_account: 0,
    accounts_not_current_owner: 0,
  };
  const matchedUserIds = new Set();
  const isLoggedIn = (s) => !!(s.first_login_at || s.last_login_at);

  for (const cid of ownerIds) {
    const c = contactById.get(cid) || {};
    const lots = [...lotsByOwner.get(cid)].sort();
    if (lots.length > 1) detail.multi_lot_owners++;
    const email = normalizeEmail(c.primary_email);
    let status = emailStatus(c.primary_email);
    if ((status === 'valid' || status === 'management_inbox') && sharedUnrelated.has(cid)) status = 'shared_unrelated';
    detail.email_status[status] = (detail.email_status[status] || 0) + 1;
    const validEmail = status === 'valid' || status === 'management_inbox';
    if (validEmail) summary.owners_valid_email++;
    if (status === 'management_inbox') detail.owners_valid_email_management_inbox++;

    const accts = accountsFor(cid, email);
    for (const u of accts) matchedUserIds.add(u.id);
    const s = summarizeAccounts(accts);
    if (s.has_account) {
      summary.accounts_created++;
      if (s.invite_sent_at) summary.invitations_sent++; else detail.accounts_created_not_invited++;
      if (isLoggedIn(s)) summary.owners_logged_in++;
      if (s.last_login_at && now - ts(s.last_login_at) <= THIRTY_DAYS_MS) summary.active_30d++;
    } else if (s.revoked_only) detail.owners_with_revoked_account_only++;

    rows.push({
      contact_id: cid, relationship: 'owner', residency_type: null,
      name: c.preferred_name || c.full_name || '', email: c.primary_email || '', email_status: status,
      lots: lots.map((pid) => ({ property_id: pid, street_address: lotLabel(pid) })),
      property_id: lots[0], property_address: lots.map(lotLabel).join('; '),
      portal_user_id: s.primary ? s.primary.id : null,
      portal_status: s.primary ? s.primary.status : null,
      account_created_at: s.primary ? (s.primary.created_at || null) : null,
      invite_sent_at: s.invite_sent_at,
      first_login_at: s.first_login_at, last_login_at: s.last_login_at, login_count: s.login_count,
    });
  }

  // ---- Tenants: renters who are not current owners here ----
  const tenantLots = new Map();
  for (const r of input.residencies || []) {
    if (!r || !r.contact_id || !liveLot.has(r.property_id) || r.residency_type !== 'renter') continue;
    if (lotsByOwner.has(r.contact_id)) continue;
    if (!tenantLots.has(r.contact_id)) tenantLots.set(r.contact_id, new Set());
    tenantLots.get(r.contact_id).add(r.property_id);
  }
  for (const [cid, lotSet] of tenantLots) {
    const c = contactById.get(cid) || {};
    const lots = [...lotSet].sort();
    const accts = accountsFor(cid, normalizeEmail(c.primary_email));
    for (const u of accts) matchedUserIds.add(u.id);
    const s = summarizeAccounts(accts);
    detail.tenants++;
    if (s.has_account) detail.tenants_with_account++;
    rows.push({
      contact_id: cid, relationship: 'tenant', residency_type: 'renter',
      name: c.preferred_name || c.full_name || '', email: c.primary_email || '', email_status: emailStatus(c.primary_email),
      lots: lots.map((pid) => ({ property_id: pid, street_address: lotLabel(pid) })),
      property_id: lots[0], property_address: lots.map(lotLabel).join('; '),
      portal_user_id: s.primary ? s.primary.id : null,
      portal_status: s.primary ? s.primary.status : null,
      account_created_at: s.primary ? (s.primary.created_at || null) : null,
      invite_sent_at: s.invite_sent_at,
      first_login_at: s.first_login_at, last_login_at: s.last_login_at, login_count: s.login_count,
    });
  }

  // Accounts holding a live lot here that match no current owner or tenant
  // (former owners, board members who are not owners, mismatched contacts).
  for (const uid of reachesHere) {
    const u = userById.get(uid);
    if (u && u.status !== 'revoked' && !matchedUserIds.has(uid)) detail.accounts_not_current_owner++;
  }

  rows.sort((a, b) => (a.relationship === b.relationship ? 0 : a.relationship === 'owner' ? -1 : 1)
    || String(a.property_address).localeCompare(String(b.property_address)) || String(a.contact_id).localeCompare(String(b.contact_id)));
  return { summary, detail, rows };
}

// ---- Read-only loader -------------------------------------------------------
function chunk(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }

// Every list is paged past PostgREST's 1,000-row cap (lib/db/fetch_all) and an
// id list is split so no filter URL grows too long. Throws on any query error:
// a partial read must never be shown as a count.
async function loadAdoptionInputs(supabase, communityId, { managementCompanyId } = {}) {
  const { fetchAllQuery } = require('../db/fetch_all');
  const inBatches = async (ids, size, build, orderBy) => {
    const out = [];
    for (const part of chunk(ids, size)) out.push(...await fetchAllQuery(() => build(part), { orderBy }));
    return out;
  };

  const properties = await fetchAllQuery(() => supabase.from('properties')
    .select('id, street_address, unit').eq('community_id', communityId).is('excluded_at', null));
  const lotIds = properties.map((p) => p.id);

  const ownerships = await inBatches(lotIds, 150, (ids) => supabase.from('property_ownerships')
    .select('id, property_id, contact_id').in('property_id', ids).is('end_date', null));
  const residencies = await inBatches(lotIds, 150, (ids) => supabase.from('property_residencies')
    .select('id, property_id, contact_id, residency_type').in('property_id', ids).is('end_date', null));
  const contactIds = [...new Set([...ownerships, ...residencies].map((r) => r.contact_id).filter(Boolean))];
  const contacts = await inBatches(contactIds, 150, (ids) => supabase.from('contacts')
    .select('id, full_name, preferred_name, primary_email').in('id', ids));

  const grants = await inBatches(lotIds, 100, (ids) => supabase.from('portal_user_properties')
    .select('portal_user_id, property_id').in('property_id', ids).is('revoked_at', null), 'portal_user_id');

  const cols = 'id, email, contact_id, status, role, created_at, invited_at, invited_by, first_login_at, last_login_at, login_count';
  const scoped = (q) => (managementCompanyId ? q.eq('management_company_id', managementCompanyId) : q);
  const emails = [...new Set(contacts.map((c) => normalizeEmail(c.primary_email)).filter((e) => e && e.includes('@')))];
  const users = new Map();
  for (const u of await inBatches(contactIds, 150, (ids) => scoped(supabase.from('portal_users').select(cols).in('contact_id', ids)))) users.set(u.id, u);
  for (const u of await inBatches(emails, 100, (ids) => scoped(supabase.from('portal_users').select(cols).in('email', ids)))) users.set(u.id, u);
  const members = await fetchAllQuery(() => supabase.from('portal_user_communities')
    .select('portal_user_id').eq('community_id', communityId).is('revoked_at', null), { orderBy: 'portal_user_id' });
  const grantOnly = [...new Set([...grants, ...members].map((g) => g.portal_user_id))].filter((id) => !users.has(id));
  for (const u of await inBatches(grantOnly, 150, (ids) => scoped(supabase.from('portal_users').select(cols).in('id', ids)))) users.set(u.id, u);
  const portalUsers = [...users.values()];

  const auditRows = await inBatches(portalUsers.map((u) => u.id), 150, (ids) => supabase.from('portal_audit_log')
    .select('id, portal_user_id, action, notes, occurred_at').in('portal_user_id', ids).in('action', PROOF_ACTIONS));

  return { properties, ownerships, residencies, contacts, portalUsers, grants, members, auditRows };
}

async function loadAdoption(supabase, communityId, opts = {}) {
  const input = await loadAdoptionInputs(supabase, communityId, opts);
  return computeAdoption(input, opts);
}

module.exports = {
  computeAdoption, loadAdoptionInputs, loadAdoption,
  isInvitationSendProof, isPlaceholderEmail, emailStatus, PROOF_ACTIONS, THIRTY_DAYS_MS,
};

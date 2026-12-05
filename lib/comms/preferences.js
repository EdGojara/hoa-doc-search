// ============================================================================
// lib/comms/preferences.js  (Ed 2026-12-04, migration 660)
// ----------------------------------------------------------------------------
// ONE answer to "may we email this person this kind of message?" for every
// homeowner send: broadcasts now; enforcement supplements and portal message
// notifications next (the Messages session calls it). Deterministic, no AI.
//
// Sources, read together (no new store):
//   contacts.email_opt_out                     (migration 065)
//   contact_preferences.general_comm_channel   'suppress' = no optional email
//   contact_preferences.optional_email_opt_out_at / optional_categories_opt_out
//   contact_preferences.electronic_notice_consent_*  (Tex. Prop. Code 209.0042)
//   ea_email_events                            bounce / complaint (the one address-status store)
//
// Rules:
//   * an opt-out never suppresses an essential notice;
//   * a hard bounce or spam complaint stops email for every class (the
//     essential notice then goes by mail);
//   * electronic-notice consent is RECORDED, never assumed. It does not yet
//     waive the legally required method for a statutory notice: that waits on
//     counsel and Ed (decision D4).
// ============================================================================
const { fetchAllQuery } = require('../db/fetch_all');
const lc = (s) => String(s || '').trim().toLowerCase();

/** PURE: the preference facts for one contact. */
function factsFor({ contact = {}, prefs = null, category = null } = {}) {
  const p = prefs || {};
  const catOut = Array.isArray(p.optional_categories_opt_out) && category ? p.optional_categories_opt_out.includes(category) : false;
  return {
    optedOutOptional: contact.email_opt_out === true || p.general_comm_channel === 'suppress' || !!p.optional_email_opt_out_at || catOut,
    prefersPaper: p.general_comm_channel === 'paper' || p.general_comm_channel === 'both',
    electronicConsent: !!p.electronic_notice_consent_at && !p.electronic_notice_consent_revoked_at,
  };
}

/** PURE: may this class of message go by email? */
function emailAllowed(noticeClass, { optedOutOptional = false, bounced = false, complained = false } = {}) {
  if (bounced) return { allowed: false, reason: 'bounced' };
  if (complained) return { allowed: false, reason: 'complained' };
  if (noticeClass === 'optional' && optedOutOptional) return { allowed: false, reason: 'opted_out' };
  return { allowed: true, reason: null };
}

/** PURE: address status from ea_email_events rows (latest bounce/complaint not followed by a restore). */
function addressStatus(events = []) {
  const by = new Map();
  for (const e of events) {
    const k = lc(e.email);
    const s = by.get(k) || { bounce: null, complaint: null, restore: null };
    if (['bounce', 'complaint', 'restore'].includes(e.kind) && (!s[e.kind] || String(e.occurred_at) > String(s[e.kind]))) s[e.kind] = e.occurred_at;
    by.set(k, s);
  }
  const out = {};
  for (const [k, s] of by) {
    out[k] = {
      bounced: !!s.bounce && !(s.restore && String(s.restore) >= String(s.bounce)),
      complained: !!s.complaint && !(s.restore && String(s.restore) >= String(s.complaint)),
    };
  }
  return out;
}

/** Load preferences (by contact id) and address status (by email). Paged; throws on a read error. */
async function loadFor(supabase, { contactIds = [], emails = [] } = {}) {
  const prefs = new Map();
  const ids = [...new Set(contactIds.filter(Boolean))];
  for (let i = 0; i < ids.length; i += 300) {
    const chunk = ids.slice(i, i + 300);
    // eslint-disable-next-line no-await-in-loop
    const rows = await fetchAllQuery(() => supabase.from('contact_preferences')
      .select('id, contact_id, general_comm_channel, optional_email_opt_out_at, optional_categories_opt_out, electronic_notice_consent_at, electronic_notice_consent_revoked_at')
      .in('contact_id', chunk));
    for (const r of rows) prefs.set(r.contact_id, r);
  }
  const list = [...new Set(emails.map(lc).filter((e) => e.includes('@')))];
  const events = [];
  for (let i = 0; i < list.length; i += 200) {
    const chunk = list.slice(i, i + 200);
    // eslint-disable-next-line no-await-in-loop
    events.push(...await fetchAllQuery(() => supabase.from('ea_email_events').select('id, email, kind, occurred_at').in('email', chunk).in('kind', ['bounce', 'complaint', 'restore'])));
  }
  return { prefs, address: addressStatus(events) };
}

/** Record an optional-communication opt-out (unsubscribe link, portal panel). Essential notices continue. */
async function optOutOptional(supabase, contactId, { source, category = null } = {}) {
  if (!contactId) throw new Error('contact required');
  const { data: cur, error } = await supabase.from('contact_preferences').select('id, optional_categories_opt_out').eq('contact_id', contactId).maybeSingle();
  if (error) throw error;
  const now = new Date().toISOString();
  const patch = category
    ? { optional_categories_opt_out: [...new Set([...(cur && cur.optional_categories_opt_out || []), category])] }
    : { optional_email_opt_out_at: now, optional_email_opt_out_source: String(source || 'unknown').slice(0, 60) };
  const r = cur
    ? await supabase.from('contact_preferences').update(patch).eq('id', cur.id)
    : await supabase.from('contact_preferences').insert({ contact_id: contactId, ...patch });
  if (r.error) throw r.error;
  return { ok: true, at: now };
}

/** Undo an optional opt-out (the homeowner turned optional email back on). */
async function optInOptional(supabase, contactId) {
  const { error } = await supabase.from('contact_preferences')
    .update({ optional_email_opt_out_at: null, optional_email_opt_out_source: null, optional_categories_opt_out: [] }).eq('contact_id', contactId);
  if (error) throw error;
  return { ok: true };
}

module.exports = { factsFor, emailAllowed, addressStatus, loadFor, optOutOptional, optInOptional };

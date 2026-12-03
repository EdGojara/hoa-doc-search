// ============================================================================
// lib/accounting/statements_delivered.js  (Ed 2026-12-03: delivered statements)
// ----------------------------------------------------------------------------
// Ed: "Remove the 45-day backdate restriction for routine entries in open accounting periods. If
// financial statements have already been delivered, Amanda should review the correction before posting."
//
// The last period end whose financial statements were DELIVERED for an association, read from the
// records that already prove a delivery: Kat's report-delivery objectives (lib/team/report_delivery)
// in a delivered state (verified in Sent Items, or sent with a file missing: it still left the building).
// The period end is the delivery's own period_end when it names one, otherwise the statement date in its
// title ("October 31, 2026", "10/31/2026", "10/31"). A delivery whose title names no date is ignored
// (it cannot say which month it covers); nothing else is inferred.
//
// An entry dated on or before that period end changes what was delivered (the balance sheet and the year
// to date carry it), so the standing-authority detector routes it to Amanda's review. Read only.
// ============================================================================

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DELIVERED_STATES = new Set(['verified', 'sent_incomplete']);
const pad = (n) => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** PURE: the statement date a delivery title names, as YYYY-MM-DD, or null. yearHint fills "10/31". */
function periodEndOf(text, yearHint = null) {
  const t = String(text || '');
  let m = new RegExp(`\\b(${MONTHS.join('|')})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, 'i').exec(t);
  if (m) { const mo = MONTHS.indexOf(m[1].toLowerCase()) + 1; const d = Number(m[2]); const y = Number(m[3]); if (d >= 1 && d <= lastDay(y, mo)) return `${y}-${pad(mo)}-${pad(d)}`; }
  m = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(t);
  if (m) { const mo = Number(m[1]); const d = Number(m[2]); const y = Number(m[3]); if (mo >= 1 && mo <= 12 && d >= 1 && d <= lastDay(y, mo)) return `${y}-${pad(mo)}-${pad(d)}`; }
  m = /\b(\d{1,2})\/(\d{1,2})\b/.exec(t);
  if (m && yearHint) { const mo = Number(m[1]); const d = Number(m[2]); const y = Number(yearHint); if (mo >= 1 && mo <= 12 && d >= 1 && d <= lastDay(y, mo)) return `${y}-${pad(mo)}-${pad(d)}`; }
  return null;
}

/** PURE: the latest delivered period end among objectives (report_delivery rows), or null. */
function deliveredThroughOf(objectives = []) {
  let best = null;
  for (const o of objectives || []) {
    const d = (o && o.subject_refs && o.subject_refs.delivery) || {};
    if (!DELIVERED_STATES.has(String(d.state || ''))) continue;
    const yearHint = String(o.created_at || '').slice(0, 4) || null;
    const pe = (/^\d{4}-\d{2}-\d{2}$/.test(String(d.period_end || '')) ? String(d.period_end) : null) || periodEndOf(d.title, yearHint) || periodEndOf(o.title, yearHint);
    if (pe && (!best || pe > best)) best = pe;
  }
  return best;
}

/** PURE: is this delivery about this association? Its community_id when set, otherwise its title names the association. */
function concerns(o, community) {
  if (!o || !community) return false;
  if (o.community_id) return o.community_id === community.id;
  const name = String(community.name || '').trim().toLowerCase();
  if (name.length < 4) return false;
  const d = (o.subject_refs && o.subject_refs.delivery) || {};
  return [o.title, d.title].some((t) => String(t || '').toLowerCase().includes(name));
}

/** The last delivered period end for this association, or null. (Deliveries record the association in their title.) */
async function deliveredThrough(supabase, communityId) {
  if (!communityId) return null;
  const { data: c, error: ce } = await supabase.from('communities').select('id, name').eq('id', communityId).maybeSingle();
  if (ce) throw new Error(`delivered statements: ${ce.message}`);
  if (!c) return null;
  const { data, error } = await supabase.from('objectives').select('id, title, community_id, created_at, subject_refs').like('subject_key', 'report_delivery:%').order('created_at', { ascending: false }).limit(500);
  if (error) throw new Error(`delivered statements: ${error.message}`);
  return deliveredThroughOf((data || []).filter((o) => concerns(o, c)));
}

module.exports = { concerns, periodEndOf, deliveredThroughOf, deliveredThrough, DELIVERED_STATES };

// ============================================================================
// lib/accounting/standing_daily.js  (Ed 2026-12-03: the daily record of Kat's postings)
// ----------------------------------------------------------------------------
// Ed: "Amanda should receive a daily record of Kat's postings, supporting evidence and financial effects. Make it
// available for my review without sending me individual emails or requiring my approval." (His earlier model: "Kat
// posts routine, Ed reviews daily".)
//
// READ from the journal register (lib/accounting/journal_register: the GL itself, never a copy): every entry Kat
// POSTED under standing authority that Central day, whatever its accounting date, with
//   what     reference, accounting date, description, association
//   why      Kat's explanation (the run item's basis)
//   evidence the supporting records the register lists (document, payables bill, bank line, source, the run)
//   effect   the debit and credit lines, and the net effect by account per association
//
//   dailyRecord(supabase, { date })          the record (bounded: the day's posted runs, then each association's
//                                             entries posted that day)
//   deliverToAmanda(supabase, { date })       ONE objective per day owned by Amanda ("verify Kat's postings of <date>"),
//                                             idempotent by subject key; nothing on a day with no postings. Called from
//                                             Amanda's 8 AM business-day sweep for the days since the last record.
//   Ed: /admin/journal-register (Posted on = the date, Authority = Standing authority) and
//       GET /api/authorization/standing/daily?date=YYYY-MM-DD (owner). No email, no approval.
// ============================================================================

const JR = require('./journal_register');
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const KEY = 'kat_daily_postings:';
const centralToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const usd = (c) => (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** PURE: the net effect by account (debit positive) of a set of register rows. */
function netEffect(rows = []) {
  const m = new Map();
  for (const r of rows) for (const l of r.lines || []) {
    const k = String(l.account_number || '?');
    const x = m.get(k) || { account_number: k, account_name: l.account_name || null, net_cents: 0 };
    x.net_cents += Number(l.debit_cents || 0) - Number(l.credit_cents || 0); m.set(k, x);
  }
  return [...m.values()].filter((x) => x.net_cents !== 0).sort((a, b) => a.account_number.localeCompare(b.account_number));
}

/** PURE: one register row as a record entry (what, why, evidence, effect). */
function entryOf(r) {
  return { journal_entry_id: r.journal_entry_id, reference: r.reference, posting_date: r.posting_date, posted_at: r.posted_at, description: r.description, amount_cents: r.amount_cents,
    why: r.explanation, evidence: (r.documents || []).map((d) => d.text || d.path || `${d.kind}:${d.id}`), effect: (r.lines || []).map((l) => `${l.account_number} ${l.debit_cents ? `Dr ${usd(l.debit_cents)}` : `Cr ${usd(l.credit_cents)}`}`),
    authority: r.authority_label, corrections: r.corrections || [] };
}

/** The record of one Central day. */
async function dailyRecord(supabase, { date }) {
  if (!ISO.test(String(date || ''))) throw Object.assign(new Error('date is YYYY-MM-DD'), { code: 'invalid_input' });
  const win = JR.centralDayWindow(date);
  // The associations Kat posted in that day under standing authority (her runs carry the label; bounded by the day).
  const runs = await must(supabase.from('accounting_runs').select('id, community_id, process, approved_by, posted_at, communities(name)').eq('status', 'posted')
    .gte('posted_at', win.start).lt('posted_at', win.end).like('approved_by', 'Kat Reed%under standing authority%').limit(500), 'posted runs');
  const byCommunity = new Map();
  for (const r of runs) { const c = byCommunity.get(r.community_id) || { community_id: r.community_id, name: (r.communities && r.communities.name) || null, runs: [] }; c.runs.push({ id: r.id, process: r.process }); byCommunity.set(r.community_id, c); }
  const associations = [];
  for (const c of byCommunity.values()) {
    const rows = await JR.register(supabase, { community_id: c.community_id, posted_on: date, authority: 'standing', persona: 'kat', limit: 2000 });
    associations.push({ community_id: c.community_id, name: c.name, runs: c.runs, entries: rows.map(entryOf), entry_count: rows.length,
      debits_cents: rows.reduce((t, r) => t + Number(r.amount_cents || 0), 0), net_effect: netEffect(rows) });
  }
  associations.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  return { date, kind: 'kat_daily_postings', associations, entry_count: associations.reduce((t, a) => t + a.entry_count, 0), debits_cents: associations.reduce((t, a) => t + a.debits_cents, 0),
    view: `/admin/journal-register (Posted on ${date}, Authority: Standing authority)` };
}

/** PURE: the objective text Amanda verifies. */
function summaryText(rec) {
  return [`Kat posted ${rec.entry_count} entr${rec.entry_count === 1 ? 'y' : 'ies'} (${usd(rec.debits_cents)} in debits) under standing authority on ${rec.date}.`,
    ...rec.associations.map((a) => `${a.name || a.community_id}: ${a.entry_count} entr${a.entry_count === 1 ? 'y' : 'ies'}, ${usd(a.debits_cents)}; effect ${a.net_effect.slice(0, 8).map((x) => `${x.account_number} ${usd(x.net_cents)}`).join(', ')}${a.net_effect.length > 8 ? ', ...' : ''}`),
    `Each entry's explanation, evidence and lines: ${rec.view}.`].join('\n');
}

/** Deliver one day's record to Amanda: one objective she owns, idempotent; none on a day with no postings. */
async function deliverToAmanda(supabase, { date }) {
  const rec = await dailyRecord(supabase, { date });
  if (!rec.entry_count) return { date, delivered: false, reason: 'no postings' };
  const R = require('../amanda/request');
  const t = await R.attachOrOpen(supabase, { subjectKey: `${KEY}${date}`, community: null, domain: 'accounting', title: `Kat's postings of ${date}: ${rec.entry_count} entries under standing authority`.slice(0, 140),
    nextAction: `Amanda: verify Kat's postings of ${date} against their evidence and effects; question any entry (a controlled correction or reversal), escalate only a genuine exception.`.slice(0, 500),
    refs: null, ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
  if (!t.obj) return { date, delivered: false, error: t.reason || 'not opened' };
  if (t.obj.created) {
    const trimmed = { ...rec, associations: rec.associations.map((a) => ({ ...a, entries: a.entries.slice(0, 200) })) };
    const { error } = await supabase.from('objectives').update({ subject_refs: { kat_daily_postings: trimmed }, goal: summaryText(rec).slice(0, 4000), updated_at: new Date().toISOString() }).eq('id', t.obj.id);
    if (error) console.warn('[standing_daily] record not stored on the objective', JSON.stringify({ id: t.obj.id, error: error.message }));
  }
  return { date, delivered: true, objective_id: t.obj.id, created: !!t.obj.created, entries: rec.entry_count };
}

/** The days to deliver: from the day after the last delivered record (at most 7 back) through yesterday. */
async function pendingDays(supabase, { today = centralToday() } = {}) {
  const last = await must(supabase.from('objectives').select('subject_key').like('subject_key', `${KEY}%`).order('subject_key', { ascending: false }).limit(1), 'last record');
  const lastDay = last.length ? String(last[0].subject_key).slice(KEY.length) : null;
  const from = lastDay && ISO.test(lastDay) && lastDay >= addDays(today, -7) ? addDays(lastDay, 1) : addDays(today, -1);
  const out = []; for (let d = from; d < today; d = addDays(d, 1)) out.push(d);
  return out.slice(-7);
}

/** Amanda's sweep step: deliver every pending day. Never throws into the sweep. */
async function sweep(supabase, { today = centralToday() } = {}) {
  const out = [];
  try { for (const d of await pendingDays(supabase, { today })) out.push(await deliverToAmanda(supabase, { date: d })); }
  catch (e) { out.push({ error: e.message }); console.error('[standing_daily] sweep failed:', e.message); }
  return out;
}

module.exports = { dailyRecord, deliverToAmanda, pendingDays, sweep, netEffect, entryOf, summaryText, KEY };

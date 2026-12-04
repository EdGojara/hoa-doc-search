// ============================================================================
// lib/team/payment_intake_watch.js  (Ed 2026-12-04: Amanda makes sure Kat processes every payment record)
// ----------------------------------------------------------------------------
// Ed: "Amanda should ensure that Kat is processing these records, identify missing reports, unprocessed attachments
// and overdue postings, follow through until completion and escalate only genuine exceptions requiring my attention."
//
// Scar (12/4): Amanda's sweep only re-ran bank-statement intake. An iRemit ZIP and five Vantaca Pay PDFs sat "new" in
// kat@; CG and SCR had no Vantaca Pay payout detail since 10/15; one association had no bank statement since May.
// Nothing noticed any of it.
//
// Deterministic conditions, run inside Amanda's oversight sweep (no new timer). Each opens ONE objective for Kat
// (owner kat, accountable amanda, due the next business day), keyed kat_payment_intake:<condition>:<subject>, so a
// re-run attaches to the open one instead of duplicating it. When the records no longer show the condition the
// objective is resolved with that evidence. Overdue ones are raised by the sweep's existing Kat-accounting rule
// (lib/team/oversight conditionsOf); nothing here emails Ed (his involvement stays the sweep's one-item rule).
//   report       a payment report (Vantaca Pay, iRemit, a ZIP of them) in kat@ unprocessed more than 2 hours
//   iremit       no iRemit lockbox file (Lockbox_HOU_<date>) for a business day by the end of the next business day
//   vantaca_pay  an association with Vantaca Pay activity and no payout report or payout detail in 8 days
//   statement    an active bank account with no imported statement for the month expected by the 5th business day
//                (the detail says how far behind it is: a stale account reads "latest statement ... ")
// ============================================================================
const PI = require('../accounting/payment_intake_check');
const day = (d) => String(d || '').slice(0, 10);
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const PREFIX = 'kat_payment_intake:';
const IREMIT_SINCE = '2026-12-01';          // the first iRemit delivery to the AI team (Ed's instruction is 12/4)
const REPORT_GRACE_MS = 2 * 3600e3;
const VP_STALE_DAYS = 8;
const STATEMENT_END_SLACK = 4;
const lastOfMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const prevMonth = (ym) => { const [y, m] = ym.split('-').map(Number); const d = new Date(Date.UTC(y, m - 2, 1)); return d.toISOString().slice(0, 7); };

/** PURE: the nth business day of a month (Central dates), as YYYY-MM-DD. */
function nthBusinessDay(ym, n, BD = require('./business_days')) {
  let d = new Date(`${ym}-01T18:00:00Z`); let k = 0;
  for (;;) { if (BD.isBusinessDay(d)) { k++; if (k === n) return BD.centralDate(d); } d = new Date(d.getTime() + 864e5); }
}

/** PURE: the business days from `since` through `through` (inclusive), Central dates. */
function businessDays(since, through, BD = require('./business_days')) {
  const out = []; let d = new Date(`${day(since)}T18:00:00Z`);
  while (BD.centralDate(d) <= day(through)) { if (BD.isBusinessDay(d)) out.push(BD.centralDate(d)); d = new Date(d.getTime() + 864e5); }
  return out;
}

/**
 * PURE: the conditions now. facts:
 *   reportEmails  [{ id, received_at, triage_status, extracted, files }]      (payment-report emails in kat@, unprocessed)
 *   iremitDates   ['YYYY-MM-DD']                                             (Lockbox_HOU dates received in the team's mailboxes)
 *   vantacaPay    [{ community_id, name, latest_report, latest_detail }]     (associations with Vantaca Pay activity)
 *   accounts      [{ id, community_id, label, latest_period_end }]            (active accounts of operational associations)
 * -> [{ cond, key, community_id, title, detail }]
 */
function conditions({ now, reportEmails = [], iremitDates = null, vantacaPay = null, accounts = null }, BD = require('./business_days')) {
  const nowMs = new Date(now).getTime(); const today = BD.centralDate(new Date(now));
  const out = [];
  for (const e of reportEmails) {
    if (PI.isProcessed(e) || nowMs - new Date(e.received_at).getTime() < REPORT_GRACE_MS) continue;
    const files = (e.files || []).filter((f) => PI.paymentReportOf(f, e.received_at));
    if (!files.length) continue;
    out.push({ cond: 'report', key: `${PREFIX}report:${e.id}`, community_id: null, title: `Payment report not processed: ${files.length} file(s) received ${day(e.received_at)}`,
      detail: `Load ${files.join(', ')} and post every payment on its effective date (duplicates are refused by the receipt identity; an unidentifiable payment goes to 2420). Then mark the email processed.` });
  }
  if (iremitDates) {
    const have = new Set(iremitDates.map(day));
    for (const d of businessDays(IREMIT_SINCE, today, BD)) {
      const due = BD.addBusinessDays(`${d}T23:00:00Z`, 1);
      if (day(due) >= today || have.has(d)) continue;
      out.push({ cond: 'iremit', key: `${PREFIX}iremit:${d}`, community_id: null, title: `iRemit lockbox file missing for ${d}`,
        detail: `No Lockbox_HOU file for ${d} reached the team. Get it from NewFirst (or confirm no lockbox activity that day) and post its payments.` });
    }
  }
  for (const v of (vantacaPay || [])) {
    const latest = [day(v.latest_report), day(v.latest_detail)].filter(Boolean).sort().pop() || null;
    if (latest && (nowMs - new Date(`${latest}T12:00:00Z`).getTime()) / 864e5 <= VP_STALE_DAYS) continue;
    out.push({ cond: 'vantaca_pay', key: `${PREFIX}vantaca_pay:${v.community_id}`, community_id: v.community_id, title: `Vantaca Pay report missing: ${v.name}`,
      detail: `No Vantaca Pay payout report or payout detail since ${latest || 'never'}. Get the payout contents, load it, and post its payments.` });
  }
  if (accounts) {
    const ym = today.slice(0, 7);
    const expected = today > nthBusinessDay(ym, 5, BD) ? prevMonth(ym) : prevMonth(prevMonth(ym));
    // A statement may end on the month's last business day (e.g. the 30th): within STATEMENT_END_SLACK days of month end covers it.
    const need = (() => { const x = new Date(`${lastOfMonth(expected)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - STATEMENT_END_SLACK); return x.toISOString().slice(0, 10); })();
    for (const a of accounts) {
      if (a.latest_period_end && day(a.latest_period_end) >= need) continue;
      const behind = a.latest_period_end ? `latest statement ends ${day(a.latest_period_end)}` : 'no statement imported';
      out.push({ cond: 'statement', key: `${PREFIX}statement:${a.id}:${expected}`, community_id: a.community_id, title: `Bank statement missing: ${a.label} for ${expected}`,
        detail: `The ${expected} statement was due by the 5th business day; ${behind}. Get it from the bank and import it.` });
    }
  }
  return out;
}

/** Read-only facts (bounded). Each category is read on its own: one failing read never hides the others. */
async function loadFacts(supabase, { now = new Date() } = {}) {
  const errors = []; const f = {};
  const MB = require('../email/mailboxes');
  try { f.reportEmails = await PI.loadReportEmails(supabase, { since: new Date(new Date(now).getTime() - 45 * 864e5).toISOString() }); } catch (e) { errors.push(`reports: ${e.message}`); }
  try {
    // Evidence of a day's iRemit: a Lockbox_HOU file or a remittance PDF named for the day, attached in the team's
    // mailboxes, or named among the files a payment-report intake opened from a ZIP (extracted.payment_report_intake.files).
    const em = await must(supabase.from('email_messages').select('id, received_at, extracted').in('mailbox', [MB.KAT_MAILBOX, MB.AMANDA_MAILBOX]).eq('has_attachments', true).gte('received_at', `${IREMIT_SINCE}T00:00:00Z`).order('received_at', { ascending: false }).limit(1000), 'iremit emails');
    const names = [];
    const recv = new Map(em.map((x) => [x.id, x.received_at]));
    for (const x of em) for (const n of (((x.extracted || {}).payment_report_intake || {}).files || [])) names.push([n, x.received_at]);
    for (let i = 0; i < em.length; i += 100) for (const a of await must(supabase.from('email_attachments').select('email_message_id, filename').in('email_message_id', em.slice(i, i + 100).map((x) => x.id)).or('filename.ilike.%Lockbox_HOU_%,filename.ilike.%BEDROCK%').limit(1000), 'iremit files')) names.push([a.filename, recv.get(a.email_message_id)]);
    f.iremitDates = names.map(([n, r]) => PI.paymentReportOf(n, r)).filter((r) => r && r.kind === 'iremit' && r.date).map((r) => r.date);
  } catch (e) { errors.push(`iremit: ${e.message}`); }
  let coms = [];
  try { coms = (await require('../community/lifecycle').operationalCommunities(supabase)).filter((c) => !c.is_demo); } catch (e) { errors.push(`communities: ${e.message}`); }
  if (coms.length) {
    try {
      const since90 = new Date(new Date(now).getTime() - 90 * 864e5).toISOString().slice(0, 10);
      const vp = [];
      const reportsSeen = await must(supabase.from('email_attachments').select('filename, created_at').ilike('filename', '%VANTACA%PAY%').gte('created_at', `${since90}T00:00:00Z`).order('created_at', { ascending: false }).limit(500), 'vantaca pay files');
      for (const c of coms) {
        const code = Object.keys(PI.ASSOC).filter((k) => PI.ASSOC[k] === c.name);
        if (!code.length) continue;
        const det = await must(supabase.from('bank_rec_payouts').select('created_at').eq('community_id', c.id).order('created_at', { ascending: false }).limit(1), 'payout detail');
        const rep = reportsSeen.find((r) => { const p = PI.paymentReportOf(r.filename); return p && p.kind === 'vantaca_pay' && p.assoc && code.includes(p.assoc); });
        const imps = await must(supabase.from('bank_statement_imports').select('id').eq('community_id', c.id).eq('status', 'completed').gte('statement_period_end', since90).limit(100), 'recent statements');
        const active = imps.length ? await must(supabase.from('bank_statement_transactions').select('id').in('bank_statement_import_id', imps.map((x) => x.id)).ilike('description', '%VANTACA%').gte('posting_date', since90).limit(1), 'vantaca pay activity') : [];
        if (!active.length && !det.length && !rep) continue;
        vp.push({ community_id: c.id, name: c.name, latest_report: rep ? rep.created_at : null, latest_detail: det[0] ? det[0].created_at : null });
      }
      f.vantacaPay = vp;
    } catch (e) { errors.push(`vantaca pay: ${e.message}`); }
    try {
      const ids = coms.map((c) => c.id);
      const accts = await must(supabase.from('bank_accounts').select('id, community_id, account_nickname, account_last4').in('community_id', ids).eq('is_active', true).limit(500), 'bank accounts');
      const out = [];
      for (const a of accts) {
        const last = await must(supabase.from('bank_statement_imports').select('statement_period_end').eq('bank_account_id', a.id).eq('status', 'completed').order('statement_period_end', { ascending: false }).limit(1), 'latest statement');
        out.push({ id: a.id, community_id: a.community_id, label: `${(coms.find((c) => c.id === a.community_id) || {}).name || 'association'} ${a.account_nickname || 'account'}${a.account_last4 ? ` ...${a.account_last4}` : ''}`, latest_period_end: last[0] ? last[0].statement_period_end : null });
      }
      f.accounts = out;
    } catch (e) { errors.push(`statements: ${e.message}`); }
  }
  return { facts: f, errors };
}

/** Amanda's sweep step: open (or attach to) one objective per condition for Kat; resolve the ones the records cleared. */
async function watch(supabase, { now = new Date(), deps = {} } = {}) {
  const BD = require('./business_days');
  const R = deps.request || require('../amanda/request');
  const { facts, errors } = deps.facts ? { facts: deps.facts, errors: [] } : await loadFacts(supabase, { now });
  const conds = conditions({ now, ...facts }, BD);
  const out = { conditions: conds.length, opened: 0, attached: 0, resolved: 0, errors: [...errors], by_condition: {} };
  for (const c of conds) out.by_condition[c.cond] = (out.by_condition[c.cond] || 0) + 1;
  for (const c of conds.slice(0, 60)) {
    const t = await R.attachOrOpen(supabase, { subjectKey: c.key, community: c.community_id ? { id: c.community_id } : null, domain: 'accounting', title: c.title.slice(0, 200), nextAction: `kat: ${c.detail}`.slice(0, 500),
      ownerPersona: 'kat', accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: c.cond === 'iremit' ? 'normal' : 'high', refs: { kind: 'payment_intake', condition: c.cond, detail: c.detail } });
    if (!t.obj) { out.errors.push(`${c.key}: ${t.reason || 'not opened'}`); continue; }
    if (t.obj.created) { out.opened++; await supabase.from('objectives').update({ next_action_due: BD.addBusinessDays(new Date(now).toISOString(), 1) }).eq('id', t.obj.id); } else out.attached++;
  }
  // Resolve what the records cleared, only for categories read successfully this pass.
  const read = new Set(['report', 'iremit', 'vantaca_pay', 'statement'].filter((k) => ({ report: facts.reportEmails, iremit: facts.iremitDates, vantaca_pay: facts.vantacaPay, statement: facts.accounts })[k]));
  const live = new Set(conds.map((c) => c.key));
  try {
    const open = await must(supabase.from('objectives').select('id, subject_key').like('subject_key', `${PREFIX}%`).in('status', ['open', 'waiting_human', 'waiting_third_party']).limit(500), 'open intake objectives');
    for (const o of open) {
      const cond = String(o.subject_key).slice(PREFIX.length).split(':')[0];
      if (!read.has(cond) || live.has(o.subject_key)) continue;
      const at = new Date(now).toISOString();
      const up = await supabase.from('objectives').update({ status: 'resolved', closed_at: at, closed_reason: `cleared: the records no longer show it (${cond}, checked ${at.slice(0, 16)})`, next_action: null, next_action_due: null, updated_at: at }).eq('id', o.id);
      if (up.error) out.errors.push(`resolve ${o.id}: ${up.error.message}`); else out.resolved++;
    }
  } catch (e) { out.errors.push(`resolve: ${e.message}`); }
  return out;
}

module.exports = { conditions, loadFacts, watch, businessDays, nthBusinessDay, PREFIX };

// ============================================================================
// lib/team/kat_charge_requests.js  (Ed 2026-12-02: Kat owns homeowner charge requests through completion)
// ----------------------------------------------------------------------------
// Ed: "Kat needs to be able to prepare these charges, obtain approval where required, post them through the
// existing controlled accounting workflow and notify the requesting employee once completed."
//
// A staff request ("Please add the following charges ... 09/29/2026 - Certified Letter $25.00 ...") is a tracked
// work request (lib/team/work_requests, objectives.subject_refs.request). Kat works every asked charge to its own
// existing path and records it on the request (records.charges, one entry per ask):
//   fee        lib/accounting/owner_charges: one run per association, standing authority decides (posted under her
//              assessment_charge authority, Amanda's review, or Ed's request)
//   interest   the prepared monthly interest run that already carries it (refreshed and presented to Ed by
//              lib/accounting/interest_presentation), or an interest_catchup item for an owner held in a posted
//              month; never posted by Kat (interest posting is paused)
//   attorney   the attorney invoice's bill-back in Legal Invoice Review (lib/legal/kat_billback), Ed approves
// The request then carries the TRUE stage: awaiting_authorization only with a real owner request id, otherwise
// blocked naming what it waits for, always with a due date. It completes only when every asked charge is posted and
// read back (entry posted + owner-ledger row), and then Kat replies once in the requester's thread through her
// internal send gate, citing the run, the entry and the owner row. No status emails in between.
//
// Triggers (on demand, no timer and no work at server start, Ed's on-demand architecture):
//   onRunPosted   from monthly_runs.approveAndPost (every channel: standing authority, the owner's in-app click, his
//                 email authorization): the posted run is applied and the requests waiting on it settle
//   the request   Kat's inbox engine (rework_charge_requests / prepare_owner_charge) when the request arrives
//   pending       Amanda's oversight sweep (lib/team/oversight, inside the already-enabled builder_arc_deadlines job and
//                 its single-runner lease, migration 640) reworks only requests never worked or whose INPUTS changed
//                 (inputsFingerprint: the runs, reviews and owner requests they wait on, and the association's latest
//                 run activity). An unchanged blocked request is never reworked; at most 25 per sweep.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const usd = (c) => (c == null ? '' : `$${(Number(c) / 100).toFixed(2)}`);
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const BY = Object.freeze({ provenance: 'teammate_independent', executor: 'kat_charge_requests' });
const DONE = new Set(['posted', 'already_on_ledger']);
const TERMINAL = ['confirmed', 'cannot_complete'];

/** Kat's open work requests that list owner charges. */
async function openChargeRequests(supabase, { limit = 150, ids = null } = {}) {
  let q = supabase.from('objectives').select('id, title, status, owner_persona, community_id, next_action_due, subject_refs, created_at').eq('owner_persona', 'kat').not('subject_refs->request', 'is', null).in('status', ['open', 'waiting_human', 'waiting_third_party', 'resolved']);
  if (ids) q = q.in('id', ids);
  const rows = await must(q.order('created_at', { ascending: false }).limit(limit), 'Kat requests');
  const WR = require('./work_requests');
  const out = [];
  for (const o of rows) {
    const req = WR.requestOf(o);
    if (!req || !req.thread) continue;
    // A request confirmed before Kat recorded every asked charge (the 12/2 defect: the posting hook settled it on the
    // first posted fee) is reopened by rework; any other confirmed or closed request is finished.
    const premature = req.state === 'confirmed' && (req.records || {}).charges && !(req.records || {}).charge_work_at;
    if ((TERMINAL.includes(req.state) && !premature) || (o.status === 'resolved' && !premature)) continue;
    const inbound = req.thread.inbound_id ? (await supabase.from('email_messages').select('*').eq('id', req.thread.inbound_id).maybeSingle()).data
      : (await supabase.from('email_messages').select('*').eq('internet_message_id', req.thread.internet_message_id).eq('direction', 'inbound').limit(1).maybeSingle()).data;
    if (!inbound) continue;
    const asks = require('../accounting/owner_charges').parseAsks(inbound.body_full || inbound.body_preview || '');
    if (!asks.length) continue;
    if (premature && asks.length <= ((req.records && req.records.charges) || []).filter((c) => DONE.has(c.status)).length) continue;   // it really was complete
    out.push({ objective: o, request: req, inbound, asks, premature });
  }
  return out;
}

/** The lot of a request: the property the message resolved to, verified (association + property_id + account number + the address named). */
async function lotOf(supabase, inbound) {
  if (!inbound.resolved_property_id) return { ok: false, error: 'the message names no lot trustEd could resolve' };
  const { data: p } = await supabase.from('properties').select('community_id').eq('id', inbound.resolved_property_id).maybeSingle();
  const community_id = inbound.community_id || (p && p.community_id);
  return require('../accounting/owner_charges').verifyLot(supabase, { community_id, property_id: inbound.resolved_property_id, address: inbound.subject || null });
}

/** Write the request's charge entries (merged by key: a posted entry is never moved back). */
async function saveCharges(supabase, objectiveId, entries, extraRecords = {}) {
  const o = (await must(supabase.from('objectives').select('id, subject_refs').eq('id', objectiveId).maybeSingle(), 'request'));
  const req = o.subject_refs.request;
  const prior = new Map(((req.records && req.records.charges) || []).map((c) => [c.key, c]));
  for (const e of entries) { const p = prior.get(e.key); prior.set(e.key, p && DONE.has(p.status) && !DONE.has(e.status) ? p : { ...(p || {}), ...e }); }
  const charges = [...prior.values()];
  const runIds = [...new Set([...(req.records && req.records.accounting_run_ids) || [], ...charges.map((c) => c.run_id).filter(Boolean)])];
  const records = { ...(req.records || {}), ...extraRecords, charges, accounting_run_ids: runIds };
  const up = await supabase.from('objectives').update({ subject_refs: { ...o.subject_refs, request: { ...req, records } }, updated_at: new Date().toISOString(), last_activity_at: new Date().toISOString() }).eq('id', objectiveId);
  if (up.error) throw new Error(`request records: ${up.error.message}`);
  return records;
}

/** PURE: the request's true stage from its charge entries. */
function stageOf(charges) {
  const open = charges.filter((c) => !DONE.has(c.status));
  if (!open.length) return { state: 'done' };
  const auth = open.find((c) => c.authorization_id);
  const waits = open.map((c) => `${c.text} ${c.date}: ${c.note || c.status}`);
  if (auth && open.every((c) => c.authorization_id || c.status === 'awaiting_owner_review')) return { state: 'awaiting_authorization', authorization_id: auth.authorization_id, waits };
  return { state: 'blocked', authorization_id: auth ? auth.authorization_id : null, waits };
}

/** Move the request to its stage (same state: records, blocker and due date refreshed; never a reply). */
async function settle(supabase, objectiveId, { deps = {} } = {}) {
  const WR = require('./work_requests');
  const o = await must(supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_refs').eq('id', objectiveId).maybeSingle(), 'request');
  const req = WR.requestOf(o);
  if (!req || TERMINAL.includes(req.state)) return { state: req && req.state };
  const charges = (req.records && req.records.charges) || [];
  if (!charges.length) return { state: req.state };
  // Only Kat's full record of the asks can complete a request (never the first posted fee on its own).
  if (!(req.records && req.records.charge_work_at)) return { state: req.state, waiting: 'asks not yet recorded' };
  const st = stageOf(charges);
  if (st.state === 'done') return complete(supabase, o, { deps });
  const blocker = st.state === 'blocked' ? { what: short(`${st.waits.length} of ${charges.length} charge(s) not yet posted`, 200), why: short(st.waits.join('; '), 600), needs: short([...new Set(charges.filter((c) => !DONE.has(c.status)).map((c) => c.needs).filter(Boolean))].join('; ') || 'the approvals and controls listed', 400) } : null;
  const records = st.authorization_id ? { authorization_id: st.authorization_id } : null;
  if (req.state === st.state) {
    const now = new Date().toISOString();
    const next = { ...req, records: { ...(req.records || {}), ...(records || {}) }, blocker: blocker || req.blocker };
    const up = await supabase.from('objectives').update({ subject_refs: { ...o.subject_refs, request: next }, next_action_due: WR.dueFor(st.state), next_action: st.state === 'blocked' ? short(`Blocked: ${blocker.needs}`, 500) : 'kat: waiting for the owner authorization', updated_at: now, last_activity_at: now }).eq('id', o.id);
    if (up.error) throw new Error(`request settle: ${up.error.message}`);
    await WR.event(supabase, o.id, 'kat', 'note', short(`Charges reworked: ${st.waits.join('; ')}`, 1500));
    return { state: st.state, unchanged: true };
  }
  const t = await WR.transition(supabase, o.id, st.state, { records, blocker, actor: 'kat', detail: short(st.waits.join('; '), 300) });
  if (!t.ok) { await WR.event(supabase, o.id, 'kat', 'note', `Could not move the request to ${st.state}: ${t.error}`); return { state: req.state, error: t.error }; }
  return { state: st.state };
}

/** Every asked charge posted and read back: executed -> verified -> confirmed, then ONE reply in the requester's thread. */
async function complete(supabase, o, { deps = {} } = {}) {
  const WR = require('./work_requests');
  const req = WR.requestOf(o);
  const v = await WR.verify(supabase, req, deps);
  if (!v.ok) {
    const t = req.state === 'blocked' ? { ok: true } : await WR.transition(supabase, o.id, 'blocked', { blocker: { what: 'confirming the charges in the records', why: v.problem || 'not read back yet', needs: 'the posted entries and owner rows to read back' }, actor: 'kat' });
    return { state: 'blocked', problem: v.problem, ok: t.ok };
  }
  if (req.state !== 'executed') { const t0 = await WR.transition(supabase, o.id, 'executed', { actor: 'kat', detail: 'every asked charge posted' }); if (!t0.ok) return { state: req.state, error: t0.error }; }
  const t1 = await WR.transition(supabase, o.id, 'verified', { actor: 'kat', detail: v.facts.join('; ') });
  if (!t1.ok) return { state: 'executed', error: t1.error };
  const t2 = await WR.transition(supabase, o.id, 'confirmed', { from: 'verified', actor: 'kat', detail: 'completion confirmed to the requester' });
  if (!t2.ok) return { state: 'verified', error: t2.error };
  const first = require('../email/salutation').firstKnownName([req.requester && req.requester.name]) || 'there';
  const text = `Hi ${first},\n\nThese charges are now on the account:\n\n${v.facts.map((f) => `- ${f}`).join('\n')}\n\nI read each one back from the ledger after it posted.`;
  const sent = await (deps.sendInThread || WR.sendInThread)(supabase, t2.objective, { text, suffix: `request:${o.id}:charges_confirmed`, evidence: v.facts.join('\n'), label: 'completion reply', deps: deps.sendDeps || {} });
  return { state: 'confirmed', sent: !!(sent && sent.sent), message: sent && sent.result ? (sent.result.message_id || sent.result.sent_message_id || null) : null };
}

/** The posted result of a run, item by item -> [{ item_id, je_ref, journal_entry_id, owner_row_id, property_id }]. */
async function postedItems(supabase, run) {
  const res = run.result || {};
  if (run.process === 'interest') {
    const ref = res.journal_reference || null;
    const je = ref ? (await supabase.from('journal_entries').select('id, reference').eq('community_id', run.community_id).eq('reference', ref).maybeSingle()).data : null;
    const rows = res.batch_id ? await must(supabase.from('homeowner_transactions').select('id, property_id').eq('source_batch_id', res.batch_id).eq('charge_category', 'interest').limit(2000), 'interest rows') : [];
    return rows.map((r) => ({ item_id: `interest:${r.property_id}`, property_id: r.property_id, je_ref: ref, journal_entry_id: je && je.id, owner_row_id: r.id }));
  }
  return (res.posted || []).filter((p) => p && p.reference).map((p) => ({ item_id: p.id, je_ref: p.reference, journal_entry_id: p.journal_entry_id || null, owner_row_id: (p.owner_ledger && p.owner_ledger.id) || null }));
}

/** Apply a posted run to the requests that wait on it (their charge entries become posted with the evidence). */
async function applyRun(supabase, run) {
  if (!run || run.status !== 'posted') return [];
  const WR = require('./work_requests');
  const posted = await postedItems(supabase, run);
  const byItem = new Map(posted.map((p) => [p.item_id, p]));
  const touched = new Set();
  for (const i of ((run.preview || {}).submitted || [])) if (i && i.request && i.request.objective_id) touched.add(i.request.objective_id);
  const linked = await must(supabase.from('objectives').select('id').contains('subject_refs', { request: { records: { accounting_run_ids: [run.id] } } }).limit(50), 'requests on run');
  for (const r of linked) touched.add(r.id);
  for (const id of touched) {
    const o = await must(supabase.from('objectives').select('id, subject_refs').eq('id', id).maybeSingle(), 'request');
    const req = WR.requestOf(o);
    if (!req || !(req.records && req.records.charge_work_at)) continue;
    const entries = [];
    for (const c of (req.records && req.records.charges) || []) {
      if (c.run_id !== run.id || DONE.has(c.status)) continue;
      const p = byItem.get(c.item_id) || byItem.get(`interest:${c.property_id}`);
      if (p) entries.push({ ...c, status: 'posted', je_ref: p.je_ref, journal_entry_id: p.journal_entry_id, owner_row_id: p.owner_row_id, note: null, needs: null });
    }
    // Fee items carried their request on the run before the request listed them (posted in the same call).
    for (const i of ((run.preview || {}).submitted || [])) {
      if (!(i && i.request && i.request.objective_id === id) || entries.some((e) => e.item_id === i.id) || ((req.records && req.records.charges) || []).some((c) => c.item_id === i.id && DONE.has(c.status))) continue;
      const p = byItem.get(i.id); if (!p) continue;
      entries.push({ key: `item:${i.id}`, item_id: i.id, run_id: run.id, date: i.posting_date, text: i.description, amount_cents: (i.lines || [])[0] ? Number(i.lines[0].debit_cents) : null, property_id: i.homeowner && i.homeowner.property_id, status: 'posted', je_ref: p.je_ref, journal_entry_id: p.journal_entry_id, owner_row_id: p.owner_row_id });
    }
    if (entries.length) await saveCharges(supabase, id, entries);
  }
  return [...touched];
}

/** Hook from monthly_runs.approveAndPost (every approval channel). Never throws. */
async function onRunPosted(supabase, runId, deps = {}) {
  try {
    const run = await must(supabase.from('accounting_runs').select('id, community_id, process, status, preview, result').eq('id', runId).maybeSingle(), 'run');
    const ids = await applyRun(supabase, run);
    const out = [];
    for (const id of ids) out.push({ objective_id: id, ...(await settle(supabase, id, { deps })) });
    return { handled: out.length, results: out };
  } catch (e) { console.warn('[kat_charge_requests] run hook failed', JSON.stringify({ run_id: runId, error: e.message })); return { handled: 0, error: e.message }; }
}

const ym = (d) => String(d).slice(0, 7);
const monthKey = (d) => `${ym(d)}-01`;

/**
 * Kat works her open charge requests (all of them, or `ids`). Fees prepared and routed per association, interest
 * matched to the presented runs, attorney fees to the bill-back, each request settled to its true stage with a due date.
 */
async function rework(supabase, { ids = null, deps = {}, today = null } = {}) {
  const OC = require('../accounting/owner_charges');
  const reqs = await openChargeRequests(supabase, { ids });
  const out = { requests: reqs.length, fee_runs: [], presentation: null, billbacks: {}, settled: [], errors: [] };
  if (!reqs.length) return out;
  const work = [];
  for (const r of reqs) {
    const lot = await lotOf(supabase, r.inbound);
    // A follow-up in the same conversation may carry an amount the first message left out ("I forgot ... $120.00").
    work.push({ ...r, lot });
  }
  const entriesBy = new Map(work.map((w) => [w.objective.id, []]));
  const add = (w, e) => entriesBy.get(w.objective.id).push({ property_id: w.lot.ok ? w.lot.identity.property_id : null, account_number: w.lot.ok ? w.lot.identity.account_number : null, ...e });
  for (const w of work) if (!w.lot.ok) for (const a of w.asks) add(w, { key: `${a.date}:${a.type}:${a.amount_cents}`, date: a.date, text: a.text, type: a.type, amount_cents: a.amount_cents, status: 'refused', note: w.lot.error, needs: 'the lot confirmed by association, property and account number' });
  const ok = work.filter((w) => w.lot.ok);
  // ---- interest FIRST (Ed 2026-12-02: on the critical path to the balance cutoff): the prepared runs, refreshed and presented to Ed once ----
  const interestAsks = ok.flatMap((w) => w.asks.filter((x) => x.route === 'interest').map((a) => ({ w, a })));
  if (interestAsks.length) {
    const spec = new Map();
    const IP = require('../accounting/interest_presentation');
    for (const { w, a } of interestAsks) {
      const cid = w.lot.identity.community_id;
      const s = spec.get(cid) || { community_id: cid, run_dates: new Set(), catch_up_months: new Set() }; spec.set(cid, s);
      const run = await IP.latestInterestRun(supabase, cid, monthKey(a.date));
      if (run && run.status === 'posted') s.catch_up_months.add(ym(a.date)); else s.run_dates.add(monthKey(a.date));
    }
    let pres = null;
    try { pres = await (deps.presentInterestRuns || IP.presentInterestRuns)(supabase, { spec: [...spec.values()].map((s) => ({ community_id: s.community_id, run_dates: [...s.run_dates].sort(), catch_up_months: [...s.catch_up_months].sort() })), by: BY, send: false, deps: {} }); }
    catch (e) { out.errors.push(`interest presentation: ${e.message}`); }
    out.presentation = pres ? { authorization_id: pres.authorization_id, already_requested: pres.already_requested, not_requested_reason: pres.not_requested_reason, runs: pres.runs, catch_up: pres.catch_up.map((c) => ({ community_id: c.community_id, status: c.status, run_id: c.run_id || null, items: (c.items || []).length, issues: c.issues })) } : null;
    const runs = pres ? pres.runs : [];
    const cu = pres ? pres.catch_up : [];
    const requested = new Set((pres && (pres.requested_runs || (pres.already_requested ? runs.map((r) => r.run_id) : []))) || []);
    for (const { w, a } of interestAsks) {
      const cid = w.lot.identity.community_id; const pid = w.lot.identity.property_id;
      const base = { key: `${a.date}:${a.type}:${a.amount_cents}`, date: a.date, text: a.text, type: 'interest', amount_cents: a.amount_cents };
      const r = runs.find((x) => x.community_id === cid && x.run_date === monthKey(a.date));
      const c = cu.find((x) => x.community_id === cid);
      const issues = (x) => ((x && x.issues) || []).filter((i) => i.blocking).map((i) => i.text);
      if (r && r.run_id) {
        const run = await must(supabase.from('accounting_runs').select('id, status, preview').eq('id', r.run_id).maybeSingle(), 'interest run');
        const it = ((run && run.preview && run.preview.items) || []).find((i) => i.property_id === pid && !i.skip);
        if (!it || !(it.interest_cents > 0)) { add(w, { ...base, run_id: r.run_id, status: await alreadyCharged(supabase, cid, pid, ym(a.date)) || 'not_due', note: `the ${ym(a.date)} run charges no interest to this lot on the current books`, needs: 'Kat to confirm the calculation with the requester' }); continue; }
        const differs = a.amount_cents != null && it.interest_cents !== a.amount_cents ? `; the run calculates ${usd(it.interest_cents)}, the request said ${usd(a.amount_cents)}` : '';
        const held = it.exception ? `; held as an exception (${(it.flags || []).map((f) => f.code).join(', ')}), approved by name only` : '';
        const authId = requested.has(r.run_id) ? pres.authorization_id : null;
        add(w, { ...base, run_id: r.run_id, item_id: `interest:${pid}`, status: authId ? 'awaiting_owner' : 'blocked', authorization_id: authId, note: `${ym(a.date)} interest run ${String(r.run_id).slice(0, 8)}${differs}${held}${authId ? `; sent to Ed for approval (${String(authId).slice(0, 8)})` : `; ${issues(r).join('; ') || 'not yet requested'}`}`, needs: authId ? 'Ed approves the interest run' : `the run's controls cleared (${issues(r).join('; ') || 'verification'}), then Ed's approval` });
        continue;
      }
      const itemId = `icu-${String(pid).slice(0, 8)}-${ym(a.date)}`;
      const ci = c && (c.items || []).find((i) => i.id === itemId);
      if (ci) {
        const authId = c.run_id && requested.has(c.run_id) ? pres.authorization_id : null;
        add(w, { ...base, run_id: c.run_id, item_id: itemId, status: authId ? 'awaiting_owner' : 'blocked', authorization_id: authId, note: `catch-up item ${itemId} (${usd(ci.interest_cents)}${a.amount_cents != null && a.amount_cents !== ci.interest_cents ? `, the request said ${usd(a.amount_cents)}` : ''})${authId ? `; sent to Ed (${String(authId).slice(0, 8)})` : `; ${issues(c).join('; ') || 'not yet requested'}`}`, needs: authId ? 'Ed approves the catch-up run' : 'the catch-up run cleared and approved by Ed' });
        continue;
      }
      const already = await alreadyCharged(supabase, cid, pid, ym(a.date), true);
      add(w, { ...base, status: already ? 'already_on_ledger' : 'not_due', owner_row_id: already || null, note: already ? `interest for ${ym(a.date)} is already on the owner ledger` : c && c.status === 'blocked' ? `the ${ym(a.date)} catch-up is blocked: ${issues(c).join('; ')}` : `the current calculation charges no ${ym(a.date)} interest to this lot`, needs: already ? null : c && c.status === 'blocked' ? 'the payment history for that month completed' : 'Kat to confirm the calculation with the requester' });
    }
  }
  // ---- fees: one call per association (routine / review groups inside) ----
  const byCommunity = new Map();
  for (const w of ok) for (const a of w.asks.filter((x) => x.route === 'fee')) {
    const list = byCommunity.get(w.lot.identity.community_id) || []; list.push({ w, a }); byCommunity.set(w.lot.identity.community_id, list);
  }
  for (const [community_id, list] of byCommunity) {
    try {
      const r = await (deps.prepareOwnerCharges || OC.prepareOwnerCharges)(supabase, { community_id, by: BY, requester: list[0].w.request.requester && list[0].w.request.requester.email,
        charges: list.map(({ w, a }) => ({ property_id: w.lot.identity.property_id, account_number: w.lot.identity.account_number, date: a.date, text: a.text, amount_cents: a.amount_cents, type: a.type, request: { objective_id: w.objective.id, inbound_id: w.inbound.id, requester: w.request.requester && w.request.requester.email } })) });
      out.fee_runs.push(...r.runs.map((x) => ({ community_id, run_id: x.run_id, group: x.group, decision: x.decision, executed: !!x.executed, review_id: x.review_id || null, authorization_id: x.authorization_id || null, reasons: x.reasons })));
      for (const x of r.runs) for (const it of x.items) {
        const w = list.find((l) => l.w.objective.id === (it.request && it.request.objective_id)); if (!w) continue;
        const status = x.decision === 'execute' && x.executed ? 'executing' : x.decision === 'review' ? 'in_review' : x.decision === 'escalate' ? 'awaiting_owner' : x.decision === 'refuse' ? 'refused' : 'prepared';
        add(w.w, { key: `${it.date}:${it.type}:${it.amount_cents}`, date: it.date, text: it.text, type: it.type, amount_cents: it.amount_cents, run_id: x.run_id, item_id: it.item_id, status, review_id: x.review_id || null, authorization_id: x.authorization_id || null,
          note: status === 'in_review' ? `in Amanda's independent review (${(x.reasons || []).join('; ')})` : status === 'awaiting_owner' ? `escalated to Ed (${(x.reasons || []).join('; ')})` : status === 'refused' ? (x.reasons || []).join('; ') : status === 'prepared' ? `prepared in run ${String(x.run_id).slice(0, 8)}` : null,
          needs: status === 'in_review' ? 'Amanda clears the review (it then posts under Kat\'s authority) or escalates it to Ed' : status === 'awaiting_owner' ? 'Ed approves the run' : status === 'refused' ? 'the reason fixed' : null });
      }
      for (const x of [...r.refused, ...r.routed.filter((q) => q.route === 'restricted' || q.route === 'unknown')]) {
        const w = list.find((l) => l.w.objective.id === (x.request && x.request.objective_id)); if (!w) continue;
        add(w.w, { key: `${x.date}:${x.type}:${x.amount_cents}`, date: x.date, text: x.text, type: x.type, amount_cents: x.amount_cents, status: x.duplicate ? 'already_on_ledger' : 'refused', item_id: x.item_id || null, note: x.why || null, needs: x.duplicate ? null : 'a person to decide' });
      }
    } catch (e) { out.errors.push(`fees ${community_id}: ${e.message}`); }
  }
  // ---- attorney fees: the invoice's bill-back, prepared once per invoice ----
  const invoices = new Map();
  for (const w of ok) for (const a of w.asks.filter((x) => x.route === 'legal_billback')) {
    const n = (/Inv\.?\s*#?\s*(\d{4,})/i.exec(a.text) || [])[1];
    if (!n) { add(w, { key: `${a.date}:${a.type}:${a.amount_cents}`, date: a.date, text: a.text, type: a.type, amount_cents: a.amount_cents, status: 'refused', note: 'the attorney invoice number is not named', needs: 'the invoice number' }); continue; }
    if (!invoices.has(n)) {
      try { invoices.set(n, await (deps.prepareBillback || require('../legal/kat_billback').prepareBillback)(supabase, { community_id: w.lot.identity.community_id, invoice_number: n })); }
      catch (e) { invoices.set(n, { ok: false, error: e.message }); }
    }
    const prep = invoices.get(n);
    const alloc = prep.ok ? require('../legal/kat_billback').allocationFor(prep, w.lot.identity.property_id) : null;
    const amount = a.amount_cents != null ? a.amount_cents : alloc ? alloc.amount_cents : null;
    const note = !prep.ok ? `bill-back not prepared: ${prep.error}` : !alloc ? `invoice ${n} has no owner allocation to this lot` : `${usd(alloc.amount_cents)} on invoice ${n} (Legal Invoice Review ${String(prep.review_id || '').slice(0, 8)}${alloc.problems.length ? `; ${alloc.problems.join('; ')}` : ''}${a.amount_cents != null && a.amount_cents !== alloc.amount_cents ? `; the request said ${usd(a.amount_cents)}` : ''})`;
    add(w, { key: `${a.date}:${a.type}:${a.amount_cents}`, date: a.date, text: a.text, type: a.type, amount_cents: amount, status: prep.ok && alloc ? 'awaiting_owner_review' : 'refused', legal_review_id: prep.review_id || null, ap_invoice_id: prep.invoice && prep.invoice.id, note, needs: prep.ok && alloc ? `Ed approves the treatment of invoice ${n} in Legal Invoice Review` : 'a person to decide' });
  }
  for (const [n, p] of invoices) out.billbacks[n] = p.ok ? { invoice_id: p.invoice.id, review_id: p.review_id, revision: p.revision, owner_lines: p.owner_lines, owner_total_cents: p.owner_total_cents, ready: p.ready, issues: p.issues } : { error: p.error };
  // ---- save and settle every request ----
  for (const w of work) {
    try {
      if (w.premature) await reopen(supabase, w, { deps });
      const entries = entriesBy.get(w.objective.id);
      if (!entries.length) continue;
      await saveCharges(supabase, w.objective.id, entries, { charge_work_at: new Date().toISOString(), lot: w.lot.ok ? w.lot.identity : null });
      // Fee runs that posted in this call: their evidence (entry, owner row) onto the entries.
      for (const id of [...new Set(entries.filter((e) => e.status === 'executing').map((e) => e.run_id))]) {
        const run = await must(supabase.from('accounting_runs').select('id, community_id, process, status, preview, result').eq('id', id).maybeSingle(), 'run');
        await applyRun(supabase, run);
      }
      out.settled.push({ objective_id: w.objective.id, ...(await settle(supabase, w.objective.id, { deps })) });
      await stampFingerprint(supabase, w.objective.id);
    } catch (e) { out.errors.push(`${w.objective.id}: ${e.message}`); }
  }
  return out;
}

/**
 * Reopen a request confirmed before every asked charge was recorded (12/2 defect), append-only: the state history keeps
 * the confirmation and adds the reopening; ONE correction goes to the requester in the thread (claimed once).
 */
async function reopen(supabase, w, { deps = {} } = {}) {
  const WR = require('./work_requests');
  const o = await must(supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_refs').eq('id', w.objective.id).maybeSingle(), 'request');
  const req = WR.requestOf(o);
  if (!req || req.state !== 'confirmed') return { reopened: false };
  const now = new Date().toISOString();
  const done = ((req.records && req.records.charges) || []).filter((c) => DONE.has(c.status));
  const next = { ...req, state: 'blocked', blocker: { what: `${w.asks.length - done.length} of ${w.asks.length} asked charge(s) not yet posted`, why: 'the request was confirmed when only the first charge had posted', needs: 'the remaining charges posted' }, history: [...(req.history || []), { state: 'blocked', at: now, detail: 'reopened: confirmed prematurely (engineering defect fixed)' }].slice(-30) };
  const up = await supabase.from('objectives').update({ subject_refs: { ...o.subject_refs, request: next }, status: WR.OBJECTIVE_STATUS.blocked, closed_at: null, closed_reason: null, next_action_due: WR.dueFor('blocked'), next_action: 'kat: complete the remaining asked charges', updated_at: now, last_activity_at: now }).eq('id', o.id).eq('subject_refs->request->>state', 'confirmed');
  if (up.error) throw new Error(`reopen: ${up.error.message}`);
  await WR.event(supabase, o.id, 'kat', 'status_change', `request: confirmed -> blocked: reopened. It was confirmed on the first posted charge (${done.map((c) => `${c.text} ${usd(c.amount_cents)} ${c.je_ref || ''}`).join('; ')}) while ${w.asks.length - done.length} other asked charge(s) were not posted; engineering defect in the posting hook, fixed.`);
  const first = require('../email/salutation').firstKnownName([req.requester && req.requester.name]) || 'there';
  const text = `Hi ${first},\n\nA correction to my earlier note on this one: only ${done.map((c) => `the ${String(c.text || '').replace(/:.*$/, '').toLowerCase()} of ${usd(c.amount_cents)}`).join(' and ') || 'part of it'} is on the account so far. The other ${w.asks.length - done.length} charge(s) are still in progress, and I will confirm here once every one of them is posted.`;
  const sent = await (deps.sendInThread || WR.sendInThread)(supabase, { ...o, subject_refs: { ...o.subject_refs, request: next } }, { text, suffix: `request:${o.id}:correction:premature`, evidence: done.map((c) => `${c.je_ref} row ${c.owner_row_id}`).join('; '), label: 'correction', deps: deps.sendDeps || {} });
  return { reopened: true, sent: !!(sent && sent.sent) };
}

/**
 * The owner-instructed correction (Ed 12/2): ONE short note in the request's thread, as Kat, through her internal send
 * gate, stating from the records what is posted (with its entry) and what each remaining charge waits on. No internal
 * ids beyond the journal entry reference; the original Cc kept (sendInThread). Claimed once per request.
 */
async function correction(supabase, objectiveId, { instruction = null, deps = {} } = {}) {
  const WR = require('./work_requests');
  const o = await must(supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_refs').eq('id', objectiveId).maybeSingle(), 'request');
  const req = WR.requestOf(o);
  if (!req) return { ok: false, error: 'not a tracked request' };
  const charges = (req.records && req.records.charges) || [];
  const done = charges.filter((c) => c.status === 'posted');
  const open = charges.filter((c) => !DONE.has(c.status));
  if (!done.length && !open.length) return { ok: false, error: 'nothing recorded on the request' };
  const LABEL = { certified_letter: 'certified letter fee', payment_plan_fee: 'payment plan fee', clubhouse_rental: 'clubhouse rental', late_fee: 'late fee', interest: 'late interest', attorney_fee: 'legal fee' };
  const what = (c) => `${LABEL[c.type] || String(c.text || c.type || 'charge').replace(/^[^:]*:\s*/, '').toLowerCase()} of ${usd(c.amount_cents)}${c.date ? ` (${Number(c.date.slice(5, 7))}/${Number(c.date.slice(8, 10))})` : ''}`;
  const typeOf = (c) => c.type || (/payment plan/i.test(c.text || '') ? 'payment_plan_fee' : /certified/i.test(c.text || '') ? 'certified_letter' : /club/i.test(c.text || '') ? 'clubhouse_rental' : null);
  for (const c of charges) if (!c.type) c.type = typeOf(c);
  const waits = (c) => (c.status === 'in_review' ? 'is in review' : c.type === 'interest' ? "is waiting on Ed's approval of the interest run" : ['awaiting_owner', 'awaiting_owner_review'].includes(c.status) ? "is waiting on Ed's approval" : 'is still in progress');
  const first = require('../email/salutation').firstKnownName([req.requester && req.requester.name]) || 'there';
  const text = `Hi ${first},\n\nA correction to my earlier note: I said this request was complete, but only the ${done.map((c) => `${what(c)}${c.je_ref ? ` (${c.je_ref})` : ''}`).join(' and ') || 'first item'} has posted so far.\n\n${open.map((c) => `- The ${what(c)} ${waits(c)}.`).join('\n')}\n\nI will confirm here as each item posts.`;
  // The records behind every statement in the note (the send gate's completion-evidence check reads these).
  const runIds = [...new Set(open.map((c) => c.run_id).filter(Boolean))];
  const runs = runIds.length ? await must(supabase.from('accounting_runs').select('id, process, run_date, period_month, status, exceptions').in('id', runIds), 'runs') : [];
  const reviewIds = [...new Set(open.map((c) => c.review_id).filter(Boolean))];
  const reviews = reviewIds.length ? await must(supabase.from('objectives').select('id, title, status').in('id', reviewIds), 'reviews') : [];
  const ev = [
    ...done.map((c) => `POSTED: ${what(c)}: journal entry ${c.je_ref} (status posted), owner-ledger row ${c.owner_row_id}, run ${c.run_id}.`),
    ...open.map((c) => { const r = runs.find((x) => x.id === c.run_id); const v = reviews.find((x) => x.id === c.review_id);
      return `NOT POSTED: ${what(c)}: status ${c.status}${r ? `; ${r.process} run ${r.id} (${String(r.run_date || r.period_month).slice(0, 10)}) is ${r.status}${(r.exceptions || []).filter((e) => e && e.severity === 'blocking').length ? `, blocked by ${(r.exceptions || []).filter((e) => e && e.severity === 'blocking').map((e) => e.code).join(', ')}` : ''}` : ''}${v ? `; independent review objective ${v.id} "${v.title}" is ${v.status}` : ''}${c.type === 'interest' ? '; interest posting under standing authority is paused by the owner (12/1): every interest run posts only on the owner Ed\'s own approval' : ''}${c.note ? `; ${c.note}` : ''}.`; }),
  ].join('\n');
  const sent = await (deps.sendInThread || WR.sendInThread)(supabase, o, { text, suffix: `request:${o.id}:correction:owner`, evidence: ev, label: 'correction', deps: deps.sendDeps || {} });
  await WR.event(supabase, o.id, 'kat', sent && sent.sent ? 'message_out' : 'note', `Correction ${sent && sent.sent ? 'sent' : 'not sent'} on the owner's instruction${instruction ? ` ("${short(instruction, 300)}")` : ''}${sent && !sent.sent ? `: ${sent.reason || (sent.result && sent.result.action) || 'held'}` : ''}.`);
  const r = (sent && sent.result) || {};
  return { ok: !!(sent && sent.sent), sent: !!(sent && sent.sent), reason: (sent && sent.reason) || null, message_id: r.message_id || r.internet_message_id || r.sent_message_id || null, draft_id: r.draft_id || r.draft_queue_id || null, text };
}

/** An interest charge already on the owner ledger for the month (row id), or null. */
async function alreadyCharged(supabase, community_id, property_id, month, returnId = false) {
  const end = new Date(`${month}-01T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1);
  const rows = await must(supabase.from('homeowner_transactions').select('id, corrects_month:raw_row_jsonb->>corrects_month').eq('community_id', community_id).eq('property_id', property_id).eq('charge_category', 'interest').eq('txn_type', 'charge')
    .gte('transaction_date', `${month}-01`).lt('transaction_date', end.toISOString().slice(0, 10)).limit(5), 'interest on ledger');
  const hit = rows.find((r) => !r.corrects_month || r.corrects_month === month);
  return hit ? (returnId ? hit.id : 'already_on_ledger') : null;
}

// ---- what a request waits on, as a fingerprint (rework only when it changed) ----
/** PURE: the fingerprint of a request's inputs. facts = { charges, runs: {id: {status, blocking}}, reviews: {id: status},
 *  authorizations: {id: status}, activity: 'latest run activity of the association' } */
function fingerprintOf({ charges = [], runs = {}, reviews = {}, authorizations = {}, activity = null } = {}) {
  const k = charges.map((c) => [c.key, c.status, c.run_id || null, c.run_id ? runs[c.run_id] || null : null, c.review_id ? reviews[c.review_id] || null : null, c.authorization_id ? authorizations[c.authorization_id] || null : null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return require('crypto').createHash('sha256').update(JSON.stringify({ k, activity })).digest('hex').slice(0, 20);
}

/** The current fingerprint of a worked request's inputs (bounded reads). */
async function inputsFingerprint(supabase, o) {
  const req = o.subject_refs && o.subject_refs.request;
  const charges = (req && req.records && req.records.charges) || [];
  const runIds = [...new Set(charges.map((c) => c.run_id).filter(Boolean))].slice(0, 20);
  const reviewIds = [...new Set(charges.map((c) => c.review_id).filter(Boolean))].slice(0, 20);
  const authIds = [...new Set(charges.map((c) => c.authorization_id).filter(Boolean))].slice(0, 20);
  const runs = {}; const reviews = {}; const authorizations = {};
  if (runIds.length) for (const r of await must(supabase.from('accounting_runs').select('id, status, exceptions').in('id', runIds), 'runs')) runs[r.id] = `${r.status}:${(r.exceptions || []).filter((e) => e && e.severity === 'blocking').map((e) => e.code).sort().join(',')}`;
  if (reviewIds.length) for (const r of await must(supabase.from('objectives').select('id, status').in('id', reviewIds), 'reviews')) reviews[r.id] = r.status;
  if (authIds.length) for (const r of await must(supabase.from('owner_authorizations').select('id, status').in('id', authIds), 'authorizations')) authorizations[r.id] = r.status;
  const cid = (req && req.records && req.records.lot && req.records.lot.community_id) || o.community_id;
  let activity = null;
  if (cid) {
    const last = await must(supabase.from('accounting_runs').select('id, status, created_at').eq('community_id', cid).in('process', ['interest', 'journal_entry', 'bank_reconciliation']).neq('status', 'superseded').order('created_at', { ascending: false }).limit(1), 'latest run');
    const posted = await must(supabase.from('accounting_runs').select('id, posted_at').eq('community_id', cid).eq('status', 'posted').order('posted_at', { ascending: false }).limit(1), 'latest posting');
    activity = `${(last[0] && last[0].id) || ''}:${(posted[0] && posted[0].id) || ''}`;
  }
  return fingerprintOf({ charges, runs, reviews, authorizations, activity });
}

/** PURE: does a request need Kat's pass? Never worked, confirmed prematurely, or its inputs changed. */
function needsWork(req, currentFingerprint, { premature = false } = {}) {
  const r = (req && req.records) || {};
  if (premature || !r.charge_work_at) return true;
  return !!currentFingerprint && r.charge_fingerprint !== currentFingerprint;
}

/** The requests Kat should work now (for the oversight sweep), bounded. */
async function pending(supabase, { limit = 25 } = {}) {
  const out = [];
  for (const r of await openChargeRequests(supabase)) {
    if (out.length >= limit) break;
    const worked = r.request.records && r.request.records.charge_work_at && !r.premature;
    // Worked before fingerprints existed: record the baseline, do not rework (nothing is known to have changed).
    if (worked && !r.request.records.charge_fingerprint) { await stampFingerprint(supabase, r.objective.id); continue; }
    const fp = worked ? await inputsFingerprint(supabase, r.objective) : null;
    if (needsWork(r.request, fp, { premature: r.premature })) out.push(r.objective.id);
  }
  return out;
}

/** After a pass: record the fingerprint of what the request now waits on. */
async function stampFingerprint(supabase, objectiveId) {
  const o = await must(supabase.from('objectives').select('id, community_id, subject_refs').eq('id', objectiveId).maybeSingle(), 'request');
  const req = o && o.subject_refs && o.subject_refs.request;
  if (!req) return null;
  const fpNow = await inputsFingerprint(supabase, o);
  const up = await supabase.from('objectives').update({ subject_refs: { ...o.subject_refs, request: { ...req, records: { ...(req.records || {}), charge_fingerprint: fpNow } } } }).eq('id', o.id);
  if (up.error) throw new Error(`fingerprint: ${up.error.message}`);
  return fpNow;
}
function summarize(r) { return { requests: r.requests, fee_runs: r.fee_runs, authorization_id: r.presentation && r.presentation.authorization_id, billbacks: Object.keys(r.billbacks), settled: r.settled.map((s) => `${String(s.objective_id).slice(0, 8)}:${s.state}`), errors: r.errors }; }

module.exports = { correction, reopen, BY, DONE, openChargeRequests, lotOf, saveCharges, stageOf, settle, complete, postedItems, applyRun, onRunPosted, rework, alreadyCharged, summarize, fingerprintOf, inputsFingerprint, needsWork, pending, stampFingerprint };

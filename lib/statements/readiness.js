// ============================================================================
// lib/statements/readiness.js  (Ed 2026-12-02: the 2027 assessment readiness report)
// ----------------------------------------------------------------------------
// Ed: "Amanda should maintain one consolidated assessment readiness report by association,
// showing what is complete, what remains outstanding, who is responsible and what is
// preventing printing, mailing or portal activation." Schedule: printed Thu 12/3 to Fri 12/4,
// in the mail Mon 12/7. Quail Ridge and Still Creek Ranch wait on their boards and never
// delay the others. Eaglewood is never included.
//
// ONE living report per association plus a portfolio roll-up, each an objective Amanda owns
// (subject_key assessment_readiness:<year>:<community_id> and assessment_readiness:<year>:portfolio),
// the report itself in subject_refs.readiness. Regenerated:
//   - on demand, when relevant state changes (a hold, a batch config, a run: refreshSoon, debounced),
//   - by Amanda's existing oversight sweep (scheduler builder_arc_deadlines, 8 / 12 / 16 Central),
//   - when staff press Refresh on Statement Runs or Amanda is asked (assessment_readiness_report).
// Reading the report never computes it (GET reads the stored objectives).
//
// What it reads (bounded: one query per table per refresh, or one per association with limit 1):
// the confirmed rate (community_assessment_rate_history), the budget status (Ed's review; never a
// blocker), the batch config, the latest final run, the mailing holds and what Amanda's hold review
// recorded on them (owner, deadline, follow-up objective), open owner-of-record corrections, counsel
// and bankruptcy accounts, the last homeowner payment posted, prepared accounting runs not yet
// decided, the newest open subledger-integrity exception (Kat's AR control tie), the OCR-A font
// object, the lockbox entry, the governing-document due dates, the launch hold, and whether the
// hold review and integrity jobs have run.
//
// Escalation: items that truly need Ed (restricted holds, owner-of-record corrections, prepared
// runs that change balances, a built run to approve, rates, the font, scheduler enablement, the
// portal release after mailing) go into one Ed decision list; each item is sent to him ONCE
// (keys recorded on the portfolio objective). Nothing here approves, releases, posts or mails.
// ============================================================================
'use strict';

const crypto = require('crypto');

const YEAR = 2027;
// The 12/3 - 12/7 schedule (Ed 2026-12-02).
const SCHEDULE = Object.freeze({ inputs_by: '2026-12-03', print_from: '2026-12-03', print_by: '2026-12-04', approve_by: '2026-12-04', mail_by: '2026-12-07' });
// The associations in this cycle, by communities.name. Eaglewood is never here.
const ASSOCIATIONS = Object.freeze([
  { code: 'WV', name: 'Waterview Estates' },
  { code: 'LOPF', name: 'Lakes of Pine Forest' },
  { code: 'CG', name: 'Canyon Gate at Cinco Ranch' },
  { code: 'SCR', name: 'Still Creek Ranch', board_pending: true },
  { code: 'QR', name: 'Quail Ridge', board_pending: true },
  { code: 'AM', name: 'August Meadows', board_pending: true },
]);
function ASSOCIATIONS_ALL_CODES() { return ['WV', 'LOPF', 'CG', 'SCR', 'QR', 'AM']; }
// Vantaca transition (Ed 2026-12-02): Vantaca is discontinued per association when the trustEd portal and payments
// launch there; payment processing never stops before trustEd payments are live and verified. One objective per item,
// opened once by Amanda's report (subject_key vantaca_transition:<community_id>:<item>), owned by the right teammate.
const TRANSITION = Object.freeze([
  { item: 'shutdown_date', title: 'Vantaca shutdown date (Amanda proposes, Ed sets)', persona: 'amanda', owner: 'Amanda / Ed', due: '2026-12-04',
    next: 'Propose the Vantaca shutdown date for this association: after trustEd payments are live and verified here, with the notice period; Ed sets it.' },
  { item: 'autopay_cutover', title: 'Vantaca autopay cutover plan and counts', persona: 'amanda', owner: 'builder / Amanda', due: '2026-12-07',
    next: 'Get the Vantaca autopay enrollment counts and the cutover plan from the Stripe/portal builder (existing autopay does not transfer); record them here.' },
  { item: 'final_receipts', title: 'Final Vantaca receipts reconciliation', persona: 'kat', owner: 'Kat', due: '2026-12-18',
    next: 'Reconcile every final Vantaca payment, settlement and receipt for this association to the trustEd ledger and bank, through the shutdown date.' },
  { item: 'records_export', title: 'Vantaca historical records export', persona: 'amanda', owner: 'Amanda', due: '2026-12-11',
    next: 'Before Vantaca access ends: export ledgers, payment history, documents and correspondence; check the Vantaca import matrix for what trustEd already holds and export only the rest.' },
  { item: 'homeowner_notices', title: 'Vantaca transition homeowner notices', persona: 'amanda', owner: 'Amanda', due: '2026-12-07',
    next: 'Prepare the homeowner notice of the Vantaca shutdown date, consistent with the statement insert and the portal instructions; Ed approves before anything is sent.' },
]);
// Ed 2026-12-02: every association transitions to trustEd; Vantaca is discontinued entirely.
const TRANSITION_CODES = new Set(ASSOCIATIONS_ALL_CODES());
const RESTRICTED = new Set(['legal', 'counsel_review', 'ownership', 'owner_decision']);
const OWNER_OF = { address: 'Reese', data_correction: 'Reese', ownership: 'Ed', owner_decision: 'Ed', legal: 'Ed', counsel_review: 'Ed', other: 'Amanda' };
const COUNSEL_STATES = new Set(['at_legal', 'lien_filed', 'judgment']);
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const day = (d) => (d ? String(d).slice(0, 10) : null);
const centralToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
const money = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const lastMonthEnd = (d) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(0); return x.toISOString().slice(0, 10); };
const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const isRestricted = (h) => RESTRICTED.has(h.reason_category) || !!h.reserved_for_owner;

// ---------------------------------------------------------------- gather (bounded reads)
async function gather(supabase, { year = YEAR, now = new Date() } = {}) {
  const names = ASSOCIATIONS.map((a) => a.name);
  const rows = async (q, what) => { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data || []; };
  const soft = async (q) => { try { const { data, error } = await q; return error ? null : (data || []); } catch (_) { return null; } };
  const comms = await rows(supabase.from('communities').select('id, name, portal_active, portal_module_config').in('name', names), 'communities');
  const ids = comms.map((c) => c.id);
  const facts = { year, today: centralToday(now), communities: comms };
  if (!ids.length) return facts;
  facts.rates = await rows(supabase.from('community_assessment_rate_history').select('id, community_id, annual_amount_cents, effective_date').in('community_id', ids).eq('fiscal_year', year).eq('owner_class', 'homeowner'), 'rates');
  facts.budgets = await rows(supabase.from('community_budgets').select('id, community_id, status, approved_at').in('community_id', ids).eq('fiscal_year', year), 'budgets');
  facts.configs = (await soft(supabase.from('statement_batch_configs').select('id, community_id, params, created_at, created_by').in('community_id', ids).eq('fiscal_year', year).eq('status', 'active'))) || [];
  const allRuns = (await soft(supabase.from('statement_runs').select('id, community_id, mode, status, balance_cutoff, built_at, approved_at, released_at, error, summary, params, created_at').in('community_id', ids).eq('fiscal_year', year).neq('status', 'superseded').order('created_at', { ascending: false }).limit(100))) || [];
  facts.runs = allRuns.filter((r) => r.mode === 'final');
  facts.samples = allRuns.filter((r) => r.mode === 'preview' && r.params && r.params.sample_preview);
  // Rate approvals recorded on the confirmed rate (append-only notes; statement_runs.rateApprovalNote reads the same).
  facts.rate_notes = [];
  try {
    const rids = (facts.rates || []).map((r) => r.id).filter(Boolean).map(String);
    if (rids.length) facts.rate_notes = ((await soft(supabase.from('record_provenance_notes').select('id, subject_id, note, evidence, created_at').eq('subject_table', 'community_assessment_rate_history').in('subject_id', rids).limit(100))) || [])
      .filter((n) => n.evidence && n.evidence.kind === 'rate_approval');
  } catch (_) { facts.rate_notes = []; }
  facts.cutoffs = (await soft(supabase.from('objectives').select('id, community_id, subject_key, status, subject_refs').like('subject_key', `balance_cutoff:%:${year}`).order('updated_at', { ascending: false }).limit(200))) || []; // latest first: find() below takes Kat's latest check (balance_cutoff.readCutoff)
  const { fetchAllQuery } = require('../db/fetch_all');
  const all = async (build) => { try { return await fetchAllQuery(build, { orderBy: 'id' }); } catch (_) { return []; } };
  facts.holds = await all(() => supabase.from('statement_mail_holds').select('id, community_id, property_id, account_number, fiscal_year, reason_category, reason, resolution_owner, reserved_for_owner, assigned_to, follow_up_due, objective_id, created_at').in('community_id', ids).eq('status', 'active'));
  facts.holds = facts.holds.filter((h) => h.fiscal_year == null || Number(h.fiscal_year) === Number(year));
  facts.corrections = (await soft(supabase.from('owner_of_record_corrections').select('id, community_id, property_id, operation, proposed_at').in('community_id', ids).eq('status', 'proposed').limit(300))) || [];
  facts.enforcement = await all(() => supabase.from('property_enforcement_states').select('id, community_id, property_id, state').in('community_id', ids).is('ended_at', null));
  facts.prepared_runs = (await soft(supabase.from('accounting_runs').select('id, community_id, process, period_month, status').in('community_id', ids).eq('status', 'prepared').limit(300))) || [];
  facts.due_rules = (await soft(supabase.from('assessment_due_date_rules').select('community_id, section, due_month, due_day').in('community_id', ids).limit(500))) || [];
  facts.integrity = (await soft(supabase.from('objectives').select('id, community_id, subject_key, next_action, opened_at').like('subject_key', 'subledger_integrity:%').in('status', OPEN).in('community_id', ids).limit(200))) || [];
  facts.payments_through = {};
  for (const c of comms) {
    const p = await soft(supabase.from('homeowner_transactions').select('transaction_date').eq('community_id', c.id).eq('txn_type', 'payment').order('transaction_date', { ascending: false }).limit(1));
    facts.payments_through[c.id] = p && p[0] ? day(p[0].transaction_date) : null;
  }
  // The OCR-A font: the environment path the build reads first, else the storage object.
  let font = false;
  try { if (process.env.OCR_A_FONT_PATH && require('fs').existsSync(process.env.OCR_A_FONT_PATH)) font = true; } catch (_) { /* no */ }
  if (!font) {
    try { const { data } = await supabase.storage.from('statement-runs').list('_config', { limit: 20 }); font = (data || []).some((f) => f.name === 'ocr-a.ttf'); } catch (_) { font = false; }
  }
  facts.font = font;
  facts.jobs = {};
  for (const j of ['amanda_statement_hold_review', 'kat_subledger_integrity']) {
    const r = await soft(supabase.from('cron_runs').select('started_at, ok').eq('job_name', j).order('started_at', { ascending: false }).limit(1));
    facts.jobs[j] = r && r[0] ? { last_run: r[0].started_at, ok: r[0].ok } : null;
  }
  facts.lockboxes = require('../payments/lockbox').LOCKBOXES;
  facts.evidence = await gatherEvidence(supabase, { now, soft });
  facts.transition = (await soft(supabase.from('objectives').select('id, community_id, subject_key, status, owner_persona, next_action, next_action_due, closed_reason').like('subject_key', 'vantaca_transition:%').limit(200))) || [];
  // Online payments onboarding: the full go-live gate list per association, the same answer as
  // GET /api/payments/connect/go-live (lib/payments/go_live.goLiveState, with the Stripe account
  // check in the current mode, cached 2 minutes). Read only. (Ed 2026-12-03)
  facts.golive = {};
  try {
    const GL = require('../payments/go_live');
    const st = await GL.goLiveState(supabase, require('../payments/stripe'), { communityIds: ids });
    for (const g of st.communities || []) {
      facts.golive[g.id] = {
        mode: st.mode,
        verified: !!(g.gates.verification && g.gates.verification.done),
        detail: g.gates.verification ? g.gates.verification.detail : null,
        next_gate: g.next_gate, next_action: g.next_action, payable: g.payable, launched: g.launched,
        gates: g.order.map((k) => ({ key: k, label: g.labels[k] || k, done: !!g.gates[k].done, detail: g.gates[k].detail || null })),
      };
    }
  } catch (e) { console.warn('[readiness] go-live state unavailable:', e.message); facts.golive = null; }
  return facts;
}

// ---------------------------------------------------------------- what the teammates already recorded (bounded)
// Ed 2026-12-02: the report reads the existing record first (the teammates' objectives and their events, audit events,
// and the mail on the topic) and shows that evidence, rather than re-deriving a status from configuration.
const TOPICS = {
  lockbox: /newfirst|lockbox|coupon|scan ?line|read test|payor file/i,
  ocr_font: /\bocr\b|ocr-a|font/i,
  batch_config: /batch (config|input)|statement batch|insert page|notice text/i,
  rate: /assessment rate|20\d\d (rate|assessment)/i,
  corrections: /owner[- ]of[- ]record/i,
  run: /statement run|assessment statement/i,
  portal: /launch hold|invitation release|portal launch/i,
  instructions: /portal instructions|launch email|homeowner instructions|portal guide/i,
};
const KEYWORDS = ['%portal instructions%', '%launch email%', '%NewFirst%', '%lockbox%', '%coupon%', '%scanline%', '%OCR%', '%font%', '%owner-of-record%', '%owner of record%', '%statement run%', '%assessment statement%', '%batch config%', '%launch hold%', '%assessment rate%'];
const NAME_HINTS = { WV: /waterview|\bWV\b/i, LOPF: /pine forest|\bLOPF\b|\bLPF\b/i, CG: /canyon gate|\bCG\b/i, SCR: /still creek|\bSCR\b/i, QR: /quail ridge|\bQR\b/i, AM: /august meadows|\bAM\b/ };
const APPROVAL = /(tested and approved|have been approved|has been approved|approved the coupons?|coupons? (are|is) approved)/i;

async function gatherEvidence(supabase, { now = new Date(), soft }) {
  const since = new Date(new Date(now).getTime() - 30 * 86400e3).toISOString();
  const ors = KEYWORDS.map((k) => `title.ilike.${k}`).join(',');
  const objectives = ((await soft(supabase.from('objectives').select('id, community_id, title, status, owner_persona, next_action, opened_at, updated_at, subject_key').in('status', OPEN).or(ors).limit(200))) || [])
    .filter((o) => !String(o.subject_key || '').startsWith('assessment_readiness:') && !/^Statement hold:/i.test(o.title || ''));
  const ids = objectives.map((o) => o.id);
  const events = ids.length ? ((await soft(supabase.from('objective_events').select('objective_id, at, kind, summary').in('objective_id', ids).order('at', { ascending: false }).limit(300))) || []) : [];
  const mailOrs = ['%lockbox%', '%coupon%', '%assessment statement%', '%OCR%'].map((k) => `subject.ilike.${k}`).join(',') + ',sender_email.ilike.%newfirst.com%';
  const cols = 'id, conversation_id, direction, mailbox, sender_email, subject, body_preview, received_at, sent_at';
  let mail = ((await soft(supabase.from('email_messages').select(cols).gte('received_at', since).or(mailOrs).order('received_at', { ascending: false }).limit(150))) || [])
    .filter((m) => !/positive pay/i.test(m.subject || ''));
  // The whole thread of any bank approval (our own coupons in it say which associations were tested), bounded.
  const convs = [...new Set(mail.filter((m) => /newfirst\.com/i.test(m.sender_email || '') && APPROVAL.test(`${m.subject} ${m.body_preview}`)).map((m) => m.conversation_id).filter(Boolean))].slice(0, 5);
  if (convs.length) {
    const thread = (await soft(supabase.from('email_messages').select(cols).in('conversation_id', convs).order('received_at', { ascending: false }).limit(200))) || [];
    const have = new Set(mail.map((m) => m.id));
    mail = mail.concat(thread.filter((m) => !have.has(m.id)));
  }
  const audits = (await soft(supabase.from('audit_events').select('id, community_id, entity_type, action, reason, actor_name, created_at').gte('created_at', since).ilike('entity_type', 'statement%').order('created_at', { ascending: false }).limit(100))) || [];
  return { objectives, events, mail, audits };
}

/** PURE. The association codes an objective or message concerns (its community, else names in its text). */
function codesFor(x, text, cidToCode) {
  if (x.community_id && cidToCode[x.community_id]) return [cidToCode[x.community_id]];
  return Object.entries(NAME_HINTS).filter(([, re]) => re.test(text)).map(([k]) => k);
}

/** PURE. NewFirst's written approval for an association: the bank's approval message in a thread that carried that
 *  association's coupons (the association named in the thread), or null. */
function bankApproval(evidence, code) {
  const mail = (evidence && evidence.mail) || [];
  const approvals = mail.filter((m) => /newfirst\.com/i.test(m.sender_email || '') && APPROVAL.test(`${m.subject || ''} ${m.body_preview || ''}`))
    .sort((a, b) => (String(a.received_at) < String(b.received_at) ? -1 : 1));
  for (const ap of approvals) {
    const thread = mail.filter((m) => m.conversation_id && m.conversation_id === ap.conversation_id);
    // The association is covered when the thread names it, or when the teammate's own tracked work on this bank test names it.
    const named = thread.some((m) => NAME_HINTS[code] && NAME_HINTS[code].test(`${m.subject || ''} ${m.body_preview || ''}`))
      || ((evidence && evidence.objectives) || []).some((o) => /newfirst/i.test(o.title || '') && /(read test|coupon)/i.test(o.title || '') && NAME_HINTS[code] && NAME_HINTS[code].test(o.title || '') && String(o.opened_at || '') <= String(ap.received_at || ''));
    if (named) return { message_id: ap.id, at: day(ap.received_at), from: ap.sender_email, text: String(ap.body_preview || '').replace(/\s+/g, ' ').slice(0, 120) };
  }
  return null;
}

// ---------------------------------------------------------------- assess (PURE)
function row(key, item, state, owner, { blocks = [], due = null, detail = '', lots = null, evidence = null } = {}) {
  return { key, item, state, owner, blocks, due, detail, ...(lots != null ? { lots } : {}), ...(evidence ? { evidence } : {}) };
}

/** PURE. Attach the teammates' related open objectives (with their latest event) to each row. A COMPLETE row whose
 *  related objective is still open is returned for Amanda to close with the evidence. */
function attachRecorded(rows, code, evidence, cidToCode, portfolio = false) {
  const objs = (evidence && evidence.objectives) || [];
  const events = (evidence && evidence.events) || [];
  const stale = [];
  for (const r of rows) {
    const re = TOPICS[r.key];
    if (!re) continue;
    const rel = objs.filter((o) => re.test(o.title || '') && (portfolio || codesFor(o, o.title || '', cidToCode).includes(code)));
    if (!rel.length) continue;
    r.related = rel.slice(0, 5).map((o) => { const ev = events.find((e) => e.objective_id === o.id); return { objective_id: o.id, title: o.title, status: o.status, owner: o.owner_persona, last_event: ev ? `${day(ev.at)} ${ev.kind}: ${String(ev.summary || '').slice(0, 120)}` : null }; });
    if (r.state === 'complete') for (const o of rel) stale.push({ o, r });
  }
  return stale;
}

/** PURE. facts -> { associations: [...], portfolio, ed_items } */
function assess(facts) {
  const today = facts.today;
  const S = SCHEDULE;
  const by = (list, cid) => (list || []).filter((x) => x.community_id === cid);
  const portfolioRows = [];
  const edItems = [];
  const ed = (key, what, due, extra = {}) => edItems.push({ key, what, due, ...extra });

  if (!facts.font) {
    portfolioRows.push(row('ocr_font', 'Production font installation (licensed OCR-A)', 'outstanding', 'Ed / builder', { blocks: ['print'], due: S.inputs_by, detail: 'A technical requirement, not a bank approval: the bank already approved the template. Production must reproduce the approved coupon with a properly licensed OCR-A font (statement-runs/_config/ocr-a.ttf or OCR_A_FONT_PATH); every final build is refused until it is installed.' }));
    ed('ocr_font', 'Production font installation: provide the licensed OCR-A font so production reproduces the bank-approved coupon (upload to statement-runs/_config/ocr-a.ttf). Technical only; the bank template approval is complete.', S.inputs_by);
  } else portfolioRows.push(row('ocr_font', 'Production font installation (licensed OCR-A)', 'complete', 'Ed / builder', { detail: 'Installed on the server.' }));
  const stale = (j) => !facts.jobs || !facts.jobs[j] || day(facts.jobs[j].last_run) < addDays(today, -3);
  for (const [j, what, owner] of [['amanda_statement_hold_review', "Amanda's daily hold review (owner, deadline and follow-up for every hold)", 'Amanda'], ['kat_subledger_integrity', "Kat's daily AR control tie (subledger integrity)", 'Kat']]) {
    if (stale(j)) {
      portfolioRows.push(row(`job:${j}`, what, 'outstanding', 'Ed', { due: S.inputs_by, detail: `Scheduler job ${j} has not run in the last 3 days: it is not in SCHEDULER_ENABLED on Render.` }));
      ed(`job:${j}`, `Add ${j} to SCHEDULER_ENABLED on Render (${what}).`, S.inputs_by);
    } else portfolioRows.push(row(`job:${j}`, what, 'complete', owner, { detail: `Last run ${facts.jobs[j].last_run}${facts.jobs[j].ok === false ? ' (failed)' : ''}.` }));
  }

  const associations = [];
  for (const A of ASSOCIATIONS) {
    const c = (facts.communities || []).find((x) => x.name === A.name);
    if (!c) { associations.push({ code: A.code, name: A.name, status: 'not_found', rows: [], blockers: { print: [], mail: [], portal: [] } }); continue; }
    const cid = c.id;
    const R = [];
    const rate = by(facts.rates, cid)[0] || null;
    const budget = by(facts.budgets, cid)[0] || null;
    const cfg = by(facts.configs, cid)[0] || null;
    const P = (cfg && cfg.params) || {};
    const runs = by(facts.runs, cid);
    const run = runs[0] || null;
    const samples = by(facts.samples, cid);
    const cutoffObj = (facts.cutoffs || []).find((o) => String(o.subject_key) === `balance_cutoff:${cid}:${facts.year}`) || null;
    const cutoff = cutoffObj && cutoffObj.subject_refs && cutoffObj.subject_refs.balance_cutoff ? cutoffObj.subject_refs.balance_cutoff : null;
    const holds = by(facts.holds, cid);
    const lb = (facts.lockboxes || {})[A.name] || null;
    const rules = by(facts.due_rules, cid);
    const paid = (facts.payments_through || {})[cid] || null;
    const prepared = by(facts.prepared_runs, cid);
    const corrections = by(facts.corrections, cid);
    const enf = by(facts.enforcement, cid);
    const integ = by(facts.integrity, cid).map((o) => ({ ...o, as_of: String(o.subject_key).split(':')[2] || '' })).sort((a, b) => (a.as_of < b.as_of ? 1 : -1));
    const cycle = !A.board_pending;

    // 1. Rate authority (the confirmed rate drives statements; the budget is Ed's review and never blocks).
    if (rate) R.push(row('rate', `${facts.year} assessment rate`, 'complete', 'Ed', { detail: `${money(rate.annual_amount_cents)} per lot, confirmed (rate history).` }));
    else {
      R.push(row('rate', `${facts.year} assessment rate`, 'outstanding', 'Ed', { blocks: ['print'], due: cycle ? S.inputs_by : null, detail: A.board_pending ? 'No confirmed rate: waiting on board coordination (does not delay the other associations).' : 'No confirmed rate in rate history.' }));
      if (A.code !== 'AM') ed(`rate:${A.code}`, `${A.code}: confirm the ${facts.year} assessment rate after board coordination${A.board_pending ? ' (not part of the 12/7 mailing until then)' : ''}.`, cycle ? S.inputs_by : null, { community: A.code });
    }
    R.push(row('budget', `${facts.year} budget`, budget && budget.status === 'approved' ? 'complete' : 'outstanding', 'Ed', { detail: budget ? `Budget ${budget.status} (Ed's review; does not block statements: the confirmed rate is the authority).` : 'No budget in trustEd (Ed\'s review; does not block statements).' }));

    if (A.code === 'AM') {
      R.push(row('cycle', 'In the 12/7 mailing', 'outstanding', 'Ed', { detail: 'No confirmed rate, no association bank account and no lockbox: not part of this mailing.' }));
    }

    // 2. Batch inputs (rate, due date, notice, insert, counsel) recorded for the build.
    const cfgOk = cfg && Number(P.rate_cents) > 0 && P.due_date && P.notice_text;
    const cfgMismatch = cfg && rate && Number(P.rate_cents) !== Number(rate.annual_amount_cents);
    R.push(row('batch_config', 'Batch inputs (rate, due date, notice, insert)', cfgOk && !cfgMismatch ? 'complete' : 'outstanding', 'Amanda', { blocks: cfgOk && !cfgMismatch ? [] : ['print'], due: cycle ? S.inputs_by : null,
      detail: !cfg ? 'Not recorded (record_statement_batch_config).' : cfgMismatch ? `Config rate ${money(P.rate_cents)} differs from the confirmed rate ${money(rate.annual_amount_cents)}.` : !cfgOk ? `Recorded but incomplete: ${['rate_cents', 'due_date', 'notice_text'].filter((k) => !P[k]).join(', ')} missing.` : `Recorded ${day(cfg.created_at)}: due ${P.due_date}${P.announcement ? ', insert' : ''}${P.office_remit ? ', office remit' : ''}.` }));
    if (rules.length) {
      const secs = [...new Set(rules.map((r) => `${r.section == null ? 'all' : `Sec ${r.section}`} ${r.due_month}/${r.due_day}`))].sort();
      R.push(row('due_dates', 'Governing-document due dates', 'complete', 'Amanda', { detail: `${rules.length} rule(s): ${secs.join(', ')}; each lot's statement and coupon use its section date.` }));
    }

    // 3. Remittance and scanline.
    const approval = lb ? bankApproval(facts.evidence, A.code) : null;
    if (approval) R.push(row('lockbox', 'Bank template and coupon approval', 'complete', 'Amanda', { detail: `Approved by ${lb.bank} on ${approval.at}, message ${approval.message_id} ("${approval.text}"). Use the approved template unchanged.`, evidence: [{ type: 'email', id: approval.message_id, at: approval.at }] }));
    else if (lb && lb.remittance_verified && lb.scanline_verified) R.push(row('lockbox', 'Bank template and coupon approval', 'complete', 'Amanda', { detail: `${lb.bank} approved the statement and coupon template (association ${lb.association_code}); as recorded on the lockbox entry: ${String(lb.evidence || '').slice(0, 200)}. Use the approved template unchanged.` }));
    else if (P.office_remit) R.push(row('lockbox', 'Bank template and coupon approval', 'complete', 'Amanda', { detail: 'No verified lockbox: checks are mailed c/o Bedrock\'s office (batch input).' }));
    else {
      R.push(row('lockbox', 'Bank template and coupon approval', 'outstanding', 'Ed', { blocks: ['print'], due: cycle ? S.inputs_by : null, detail: lb ? 'Lockbox entry not verified by the bank.' : 'No lockbox on file (bank spec needed, or office remittance).' }));
      if (A.code !== 'AM' && (cycle || rate)) ed(`lockbox:${A.code}`, `${A.code}: confirm the bank lockbox and scanline spec, or approve office remittance.`, cycle ? S.inputs_by : null, { community: A.code });
    }

    // 4. Receipts posted (the balances printed). Complete when payments are posted into the last days of last month.
    const target = addDays(lastMonthEnd(today), -3);
    R.push(row('receipts', 'Homeowner receipts posted', paid && paid >= target ? 'complete' : 'outstanding', 'Kat', { blocks: paid && paid >= target ? [] : ['print'], due: cycle ? S.inputs_by : null,
      detail: `Last payment posted ${paid || 'never'}${paid && paid >= target ? '' : `; post receipts through ${lastMonthEnd(today)} before the balance cutoff`}.` }));

    // 5. Prepared accounting runs not yet decided (they may change printed balances).
    if (prepared.length) {
      const list = prepared.map((r) => `${String(r.id).slice(0, 8)} ${r.process} ${day(r.period_month) || ''}`.trim());
      R.push(row('prepared_runs', 'Prepared accounting runs awaiting decision', 'outstanding', 'Ed', { blocks: ['print'], due: cycle ? S.inputs_by : null, detail: `${prepared.length} prepared (Kat): ${list.join(', ')}. Interest and adjustments change balances; decide before the final build.` }));
      if (cycle) for (const r of prepared) ed(`run:${r.id}`, `${A.code}: approve or decline prepared ${r.process} run ${String(r.id).slice(0, 8)} (${day(r.period_month) || ''}) in trustEd.`, S.inputs_by, { community: A.code, accounting_run_id: r.id });
    } else R.push(row('prepared_runs', 'Prepared accounting runs awaiting decision', 'complete', 'Kat', { detail: 'None waiting.' }));

    // 6. AR control tie (Kat's subledger integrity; the newest open exception only).
    if (integ.length) R.push(row('ar_tie', 'AR control tie (subledger integrity)', 'outstanding', 'Kat', { blocks: ['print'], due: cycle ? S.inputs_by : null, detail: `Open critical exception as of ${integ[0].as_of} (objective ${integ[0].id})${integ.length > 1 ? `; ${integ.length - 1} older open` : ''}: ${String(integ[0].next_action || '').slice(0, 240)}` }));
    else R.push(row('ar_tie', 'AR control tie (subledger integrity)', 'complete', 'Kat', { detail: 'No open integrity exception.' }));

    // 7. Owner-of-record corrections awaiting the owner (each blocks its lot's statement).
    if (corrections.length) {
      R.push(row('corrections', 'Owner-of-record corrections awaiting approval', 'outstanding', 'Ed', { blocks: ['mail'], due: cycle ? S.inputs_by : null, lots: new Set(corrections.map((x) => x.property_id)).size, detail: `${corrections.length} proposed (Reese prepared): ${corrections.map((x) => `${String(x.id).slice(0, 8)} ${x.operation}`).join(', ')}. The lot stays held until applied.` }));
      if (cycle) for (const x of corrections) ed(`correction:${x.id}`, `${A.code}: decide owner-of-record correction ${String(x.id).slice(0, 8)} (${x.operation}); the lot's statement is held until it is applied.`, S.inputs_by, { community: A.code, correction_id: x.id });
    }

    // 8. Mailing holds: routine ones are Reese's or Amanda's; restricted ones go to Ed's decision list.
    const routine = holds.filter((h) => !isRestricted(h));
    const restricted = holds.filter(isRestricted);
    const untracked = holds.filter((h) => !h.assigned_to || !h.follow_up_due || !h.objective_id);
    if (routine.length) {
      const overdue = routine.filter((h) => h.follow_up_due && day(h.follow_up_due) < today).length;
      R.push(row('holds_routine', 'Routine mailing holds (address, data correction, other)', 'outstanding', routine.some((h) => OWNER_OF[h.reason_category] === 'Reese') ? 'Reese' : 'Amanda',
        { blocks: ['mail'], due: cycle ? S.inputs_by : null, lots: routine.length, detail: `${routine.length} held lot(s) excluded from the print file until released with evidence${overdue ? `; ${overdue} past follow-up` : ''}.` }));
    } else R.push(row('holds_routine', 'Routine mailing holds', 'complete', 'Amanda', { detail: 'None open.' }));
    if (restricted.length) {
      const cats = {}; for (const h of restricted) { const k = h.reserved_for_owner ? `${h.reason_category} (reserved)` : h.reason_category; cats[k] = (cats[k] || 0) + 1; }
      R.push(row('holds_restricted', 'Restricted holds (counsel, legal, ownership, owner decision, reserved)', 'outstanding', 'Ed', { blocks: ['mail'], due: cycle ? S.inputs_by : null, lots: restricted.length,
        detail: `${restricted.length} lot(s): ${Object.entries(cats).map(([k, v]) => `${k} ${v}`).join(', ')}. Release only on the owner's approval; the rest of the batch mails without them.` }));
      if (cycle) for (const h of restricted) ed(`hold:${h.id}`, `${A.code}: decide the ${h.reason_category.replace(/_/g, ' ')}${h.reserved_for_owner ? ' (reserved)' : ''} hold on account ${h.account_number}: ${String(h.reason || '').slice(0, 140)}`, S.inputs_by, { community: A.code, hold_id: h.id, account: h.account_number, category: h.reason_category, restricted: true });
    }
    if (untracked.length) R.push(row('holds_followup', 'Hold follow-up (owner, deadline, objective)', 'outstanding', 'Amanda', { due: S.inputs_by, lots: untracked.length, detail: `${untracked.length} hold(s) without an assigned owner, deadline or follow-up objective (Amanda's daily hold review sets them).` }));
    else if (holds.length) R.push(row('holds_followup', 'Hold follow-up (owner, deadline, objective)', 'complete', 'Amanda', { detail: `Every hold has an owner, deadline and follow-up objective.` }));

    // 9. Counsel and bankruptcy accounts (the build sends counsel notices; bankruptcy goes through counsel).
    const counsel = enf.filter((e) => COUNSEL_STATES.has(e.state)).length;
    const bk = enf.filter((e) => e.state === 'in_bankruptcy').length;
    const counselOpen = holds.filter((h) => h.reason_category === 'counsel_review');
    R.push(row('counsel', 'Counsel and bankruptcy status', counselOpen.length ? 'outstanding' : 'complete', counselOpen.length ? 'Amanda' : 'Amanda', { blocks: counselOpen.length ? ['mail'] : [], due: cycle ? S.inputs_by : null, lots: counselOpen.length || null,
      detail: `${counsel} with counsel, ${bk} in bankruptcy (held from the coupon mailing by the build; counsel notices where configured).${counselOpen.length ? ` ${counselOpen.length} counsel-review question(s) still open: Amanda researches them from the records and brings Ed only what stays unresolved.` : ' No open counsel-review question.'}` }));

    // Readiness for the owner's authorization (Ed 2026-12-02): rate approval, insert approval, a validated sample, Kat's cutoff.
    if (cycle || rate) {
      const ra = P.rate_approval;
      const rn = rate && (facts.rate_notes || []).find((n) => String(n.subject_id) === String(rate.id));
      const raOk = !!(rn || (ra && ra.type && ra.id));
      R.push(row('rate_approval', 'Rate approval verified', raOk ? 'complete' : 'outstanding', 'Amanda', { blocks: raOk ? [] : ['print'], due: cycle ? S.inputs_by : null,
        detail: rn ? `Recorded on the confirmed rate (note ${rn.id}): ${String(rn.note).slice(0, 240)}` : ra && ra.id ? `Recorded: ${ra.type} ${ra.id}${ra.note ? ` (${ra.note})` : ''}.` : 'The record of the board or owner approval of the rate is not on file; a final run is refused until it is.' }));
      const ia = P.announcement_approved;
      R.push(row('insert_approved', 'Insert wording approved by Ed', ia && ia.evidence ? 'complete' : 'outstanding', ia && ia.evidence ? 'Amanda' : 'Ed', { blocks: ia && ia.evidence ? [] : ['print'], due: cycle ? S.inputs_by : null,
        detail: ia && ia.evidence ? `Approved: ${ia.evidence}.` : P.announcement ? 'The insert is recorded; the owner\'s word-for-word approval is not.' : 'No insert recorded yet.' }));
      const okSample = samples.find((x) => x.status === 'built');
      const lastSample = samples[0] || null;
      R.push(row('sample', 'Sample preview validated (local render, approved coupon)', okSample ? 'complete' : 'outstanding', 'Amanda', { blocks: okSample ? [] : ['print'], due: cycle ? S.inputs_by : null,
        detail: okSample ? `Sample run ${okSample.id} built ${day(okSample.built_at)} (${(okSample.summary || {}).statements ?? '?'} lots); coupon checks passed before upload.` : lastSample ? `Sample run ${lastSample.id} ${lastSample.status}${lastSample.error ? `: ${String(lastSample.error).slice(0, 200)}` : ''}.` : 'No sample preview yet (request_statement_run, then rendered locally).' }));
      const confirmed = cutoff && cutoff.state === 'confirmed' && !(cutoff.open_items || []).length;
      R.push(row('cutoff', "Kat's balance cutoff confirmation", confirmed ? 'complete' : 'outstanding', 'Kat', { blocks: confirmed ? [] : ['print'], due: cycle ? S.inputs_by : null,
        detail: confirmed ? `Confirmed ${cutoff.cutoff_date}: receipts through ${cutoff.receipts_through || '?'}, ${(cutoff.interest_run_ids || []).length} interest and ${(cutoff.adjustment_run_ids || []).length} adjustment run(s) posted.` : cutoff ? `Not ready (${(cutoff.open_items || []).slice(0, 3).map((x) => x.text || x.code).join('; ') || cutoff.state}).` : 'Not recorded yet: receipts, approved adjustments and interest must be posted first.' }));
    }

    // 10. The statement run and the owner's approval.
    const printBlocked = R.some((r) => r.state === 'outstanding' && r.blocks.includes('print')) || portfolioRows.some((r) => r.state === 'outstanding' && r.blocks.includes('print'));
    if (!run) R.push(row('run', 'Final statement run', 'outstanding', 'Amanda', { blocks: ['print'], due: cycle ? S.print_from : null, detail: printBlocked ? 'Not requested: waiting on the print blockers above.' : 'Ready to request (request_statement_run at the verified balance cutoff).' }));
    else if (['requested', 'building'].includes(run.status)) R.push(row('run', 'Final statement run', 'outstanding', 'Amanda', { blocks: ['print'], due: S.print_from, detail: `Run ${run.id} ${run.status} (cutoff ${run.balance_cutoff}).` }));
    else if (['blocked', 'failed'].includes(run.status)) R.push(row('run', 'Final statement run', 'outstanding', 'Amanda', { blocks: ['print'], due: S.print_from, detail: `Run ${run.id} ${run.status}: ${String(run.error || '').slice(0, 300)}` }));
    else if (run.status === 'built') {
      const st = run.summary || {};
      R.push(row('run', 'Owner approval of the built run', 'outstanding', 'Ed', { blocks: ['print', 'mail'], due: S.approve_by, detail: `Run ${run.id} built ${day(run.built_at)}: ${st.statements ?? '?'} statements, ${st.total_pay_this_amount != null ? `$${st.total_pay_this_amount}` : '?'} due. Approve in Statement Runs.` }));
      ed(`approve_run:${run.id}`, `${A.code}: approve the built ${facts.year} statement run ${String(run.id).slice(0, 8)} in Statement Runs (${st.statements ?? '?'} statements).`, S.approve_by, { community: A.code, statement_run_id: run.id });
    } else if (run.status === 'approved') R.push(row('run', 'Print and mail (after approval)', 'outstanding', 'Amanda', { blocks: ['mail'], due: S.mail_by, detail: `Run ${run.id} approved ${day(run.approved_at)}; coordinate printing and record the mailing release.` }));
    else if (run.status === 'released') R.push(row('run', 'Print and mail', 'complete', 'Amanda', { detail: `Run ${run.id} released for mailing ${day(run.released_at)}.` }));

    // 11. Portal activation: the launch hold (only the owner releases it; after the mailing).
    const released = !!(c.portal_module_config && c.portal_module_config.invitation_release && c.portal_module_config.invitation_release.released === true);
    if (released) R.push(row('portal', 'Portal activation (launch hold)', 'complete', 'Ed', { detail: 'Invitations released by the owner.' }));
    else {
      R.push(row('portal', 'Portal activation (launch hold)', 'outstanding', 'Ed', { blocks: ['portal'], due: cycle ? S.mail_by : null, detail: `Launch hold on${c.portal_active ? ' (portal on for internal testing)' : ''}; the owner releases invitations after the mailing.` }));
      if (run && ['approved', 'released'].includes(run.status)) ed(`portal:${A.code}`, `${A.code}: decide the portal invitation release (statements approved for mailing).`, S.mail_by, { community: A.code });
    }

    // Vantaca transition (its own section; it never blocks the statements).
    const transition = [];
    if (TRANSITION_CODES.has(A.code)) {
      const gl = facts.golive && facts.golive[cid];
      // Every go-live gate, in order, so Amanda tracks the whole onboarding (Ed 2026-12-03).
      if (gl && Array.isArray(gl.gates)) {
        transition.push(row('online_payments_onboarding', 'Online payments onboarding (go-live gates)', gl.launched ? 'complete' : 'outstanding', 'Ed / builder', {
          detail: `${gl.mode === 'live' ? 'Stripe live mode' : `Stripe ${gl.mode || 'unknown'} mode`}. ` + gl.gates.map((x) => `${x.label}: ${x.done ? 'done' : `open${x.detail ? ` (${x.detail})` : ''}`}`).join('; ') + '.',
        }));
      }
      transition.push(row('payments_live', 'trustEd payments verified live (go-live gates)', gl && gl.verified ? 'complete' : 'outstanding', 'Ed / builder', { detail: gl ? (gl.verified ? `Live $1.00 verification ${gl.detail || 'posted'}. Vantaca payment processing may stop only after this.` : `Not verified: ${gl.next_action || gl.detail || 'go-live gates open'}. Vantaca keeps processing payments until it is.`) : 'Go-live state unreadable.' }));
      for (const t of TRANSITION) {
        const o = (facts.transition || []).find((x) => x.subject_key === `vantaca_transition:${cid}:${t.item}`);
        const done = o && ['resolved', 'closed'].includes(o.status);
        let detail = o ? (done ? `Done: ${o.closed_reason || 'resolved'}` : `${String(o.status).replace(/_/g, ' ')}: ${String(o.next_action || '').slice(0, 220)}`) : 'Objective not opened yet (opened on the next refresh).';
        // Vantaca access never ends before the final reconciliation, the records export and the autopay transition are done.
        if (t.item === 'shutdown_date') {
          const pre = ['final_receipts', 'records_export', 'autopay_cutover'].filter((k) => { const x = (facts.transition || []).find((y) => y.subject_key === `vantaca_transition:${cid}:${k}`); return !(x && ['resolved', 'closed'].includes(x.status)); });
          if (pre.length) detail += ` Prerequisites before Vantaca access ends, still open: ${pre.map((k) => TRANSITION.find((y) => y.item === k).title).join('; ')}.`;
        }
        const r = row(`vantaca:${t.item}`, t.title, done ? 'complete' : 'outstanding', t.owner, { due: (o && day(o.next_action_due)) || t.due, detail });
        if (o) r.objective_id = o.id;
        transition.push(r);
      }
    }

    // What the teammates already recorded: related objectives on each row; done-but-still-open objectives flagged for Amanda.
    const cidToCode = Object.fromEntries((facts.communities || []).map((x) => [x.id, (ASSOCIATIONS.find((y) => y.name === x.name) || {}).code]));
    const staleObjs = attachRecorded(R, A.code, facts.evidence, cidToCode);
    if (staleObjs.length) {
      const uniq = [...new Map(staleObjs.map((x) => [x.o.id, x])).values()];
      R.push(row('stale_objectives', 'Tracked work done but still open', 'outstanding', 'Amanda', { due: S.inputs_by, objectives: uniq.map((x) => x.o.id),
        detail: uniq.map((x) => `${x.o.id} "${String(x.o.title).slice(0, 90)}" is ${x.o.status.replace(/_/g, ' ')} but ${x.r.item.toLowerCase()} is complete${x.r.evidence ? ` (${x.r.evidence.map((e) => `${e.type} ${e.id}, ${e.at}`).join('; ')})` : ''}: review it and close it with that evidence (or record what is still open)`).join('; ') }));
    }
    const blockers = { print: [], mail: [], portal: [] };
    for (const r of [...R, ...portfolioRows]) if (r.state === 'outstanding') for (const b of r.blocks) blockers[b].push(r.item);
    // Status from the prerequisites (the run row itself is the next step, not a blocker of itself).
    const prereqBlocked = [...R, ...portfolioRows].some((r) => r.key !== 'run' && r.state === 'outstanding' && r.blocks.includes('print'));
    // READY for the owner's authorization (Ed 2026-12-02): settings, rate approval, insert approval, validated sample,
    // Kat's cutoff, corrections held or resolved, counsel questions resolved. Then he initiates the final run himself.
    const correctionsHeld = corrections.every((x) => holds.some((h) => h.property_id === x.property_id));
    const readyKeys = ['batch_config', 'rate_approval', 'insert_approved', 'sample', 'cutoff', 'counsel'];
    // Kat's confirmation covers receipts and the runs dated on or before the cutoff; everything else must be clear.
    const coveredByCutoff = confirmedCutoff(cutoff) ? new Set(['receipts', 'prepared_runs']) : new Set();
    const readyForEd = R.filter((r) => r.state === 'outstanding' && r.blocks.includes('print') && r.key !== 'run').every((r) => coveredByCutoff.has(r.key));
    const allReady = rate && correctionsHeld && readyKeys.every((k) => { const x = R.find((r) => r.key === k); return x && x.state === 'complete'; })
      && !portfolioRows.some((r) => r.state === 'outstanding' && r.blocks.includes('print')) && readyForEd;
    const status = A.code === 'AM' ? 'not_in_cycle' : !rate && A.board_pending ? 'board_pending' : run && run.status === 'released' ? 'mailed' : run && run.status === 'approved' ? 'approved' : run && run.status === 'built' ? 'awaiting_approval' : run && ['requested', 'building'].includes(run.status) ? 'final_run_in_progress' : allReady ? 'ready_for_authorization' : 'not_ready';
    if (status === 'ready_for_authorization') ed(`ready:${A.code}:${cutoff.cutoff_date}`, `${A.code} is READY for your authorization to generate the final ${facts.year} statements (cutoff ${cutoff.cutoff_date}): initiate the final run in Statement Runs.`, S.print_from, { community: A.code });
    associations.push({ code: A.code, name: A.name, community_id: cid, status, in_cycle: cycle || !!rate, rows: R, blockers, transition,
      counts: { complete: R.filter((r) => r.state === 'complete').length, outstanding: R.filter((r) => r.state === 'outstanding').length, holds: holds.length, restricted_holds: restricted.length },
      run: run ? { id: run.id, status: run.status } : null });
  }
  // Homeowner portal instructions (printable for the mailing, and the launch email): one consistent message with the insert.
  portfolioRows.push(row('instructions', 'Homeowner portal instructions (printable and launch email)', 'outstanding', 'builder', { due: S.inputs_by,
    detail: 'Being written from verified production behavior; must match the statement insert, and only one of them goes in the envelope. Ed approves the final text.' }));
  attachRecorded(portfolioRows, null, facts.evidence, {}, true);
  const order = (x) => (x.due || '9999') + x.key;
  edItems.sort((a, b) => (order(a) < order(b) ? -1 : 1));
  return { year: facts.year, as_of: today, schedule: SCHEDULE, portfolio: { rows: portfolioRows, summary: associations.map((a) => ({ code: a.code, status: a.status, outstanding: a.counts ? a.counts.outstanding : null, print_blockers: (a.rows || []).filter((r) => r.key !== 'run' && r.state === 'outstanding' && r.blocks.includes('print')).length + portfolioRows.filter((r) => r.state === 'outstanding' && r.blocks.includes('print')).length })) }, associations, ed_items: edItems };
}

// ---------------------------------------------------------------- text
function confirmedCutoff(c) { return !!(c && c.state === 'confirmed' && !(c.open_items || []).length); }

function summaryLine(a) {
  const label = { not_ready: 'not ready', ready_for_authorization: "READY for Ed's authorization to generate", final_run_in_progress: 'final run being generated', blocked: 'BLOCKED for print', ready_to_build: 'ready to build', awaiting_approval: 'built, awaiting Ed\'s approval', approved: 'approved, to print and mail', mailed: 'released for mailing', board_pending: 'waiting on board coordination', not_in_cycle: 'not in this mailing', not_found: 'not found' }[a.status] || a.status;
  const out = (a.rows || []).filter((r) => r.state === 'outstanding').sort((x, y) => (y.blocks.length > 0) - (x.blocks.length > 0));
  return `${a.code}: ${label}. ${out.length} outstanding${out.length ? `: ${out.slice(0, 4).map((r) => `${r.item} (${r.owner}${r.due ? `, ${r.due}` : ''})`).join('; ')}${out.length > 4 ? '; ...' : ''}` : ''}.`;
}
/** PURE. Genuinely urgent for the owner: an association READY for his authorization, or a built run waiting for his
 *  approval. Everything else is a decision-list item on Statement Runs and is never emailed. */
function isUrgent(i) { return /^(ready|approve_run):/.test(String(i && i.key)); }

/** ONE item, one message (Ed's standing rule): what to decide and where. No report, no roll-up. */
function edNotice(items, report) {
  const i = items[0];
  return { subject: String(i.what).slice(0, 150), text: `${i.what}${i.due ? ` (by ${i.due})` : ''}

Where: Statement Runs (Assessment readiness, then the run). The other open decisions are listed there; they are not emailed.` };
}

// ---------------------------------------------------------------- refresh (writes only Amanda's report objectives)
const hashOf = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);
const KEY = (year, cid) => `assessment_readiness:${year}:${cid}`;

async function upsertReport(supabase, { subjectKey, community, title, nextAction, due, refs, priority, deps }) {
  const R = deps.request || require('../amanda/request');
  const t = await R.attachOrOpen(supabase, { subjectKey, community, domain: 'accounting', title, nextAction, refs, priority, ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
  if (!t.obj) return { error: t.reason };
  const hash = hashOf({ ...refs, generated_at: undefined, escalated: undefined });
  const { data: cur } = await supabase.from('objectives').select('state_hash, subject_refs').eq('id', t.obj.id).maybeSingle();
  const prevEsc = (cur && cur.subject_refs && cur.subject_refs.escalated) || {};
  const merged = { ...refs, escalated: { ...prevEsc, ...(refs.escalated || {}) } };
  if (!t.obj.created && cur && cur.state_hash === hash && !Object.keys(refs.escalated || {}).length) return { objective_id: t.obj.id, changed: false, escalated: prevEsc };
  const { error } = await supabase.from('objectives').update({ subject_refs: merged, state_hash: hash, next_action: String(nextAction).slice(0, 1000), next_action_due: due || null, priority, title, last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', t.obj.id);
  if (error) return { objective_id: t.obj.id, error: error.message };
  return { objective_id: t.obj.id, changed: true, created: !!t.obj.created, escalated: merged.escalated };
}

/**
 * Regenerate the report: one objective per association and the portfolio roll-up; send Ed the items he has not
 * been sent yet (once each), when a send function is given (the oversight sweep passes its notifyEd).
 */
async function refresh(supabase, { year = YEAR, now = new Date(), send = null, logger = console, deps = {} } = {}) {
  const facts = deps.facts || await gather(supabase, { year, now });
  try { const opened = await openTransitionObjectives(supabase, facts, deps); if (opened.length) facts.transition = (facts.transition || []).concat(opened); }
  catch (e) { logger.error(`[readiness] Vantaca transition objectives: ${e.message}`); }
  const report = assess(facts);
  const out = { year, as_of: report.as_of, associations: [], portfolio: null, escalated: [] };
  for (const a of report.associations) {
    if (!a.community_id) continue;
    const firstDue = (a.rows || []).filter((r) => r.state === 'outstanding' && r.due).map((r) => r.due).sort()[0] || null;
    const r = await upsertReport(supabase, { subjectKey: KEY(year, a.community_id), community: { id: a.community_id }, title: `${a.code} ${year} assessment statements: readiness`, nextAction: summaryLine(a), due: firstDue,
      refs: { readiness: { ...a, schedule: report.schedule, as_of: report.as_of }, generated_at: new Date(now).toISOString() }, priority: a.status === 'blocked' ? 'high' : 'normal', deps });
    out.associations.push({ code: a.code, status: a.status, ...r });
  }
  // Portfolio: the roll-up and Ed's decision list, with what he has already been sent.
  const pKey = KEY(year, 'portfolio');
  const { data: prev } = await supabase.from('objectives').select('id, subject_refs').eq('subject_key', pKey).in('status', OPEN).limit(1);
  const already = (prev && prev[0] && prev[0].subject_refs && prev[0].subject_refs.escalated) || {};
  // Ed's standing rule (2026-12-02): one item at a time, no reports, nothing sent to him unless it is genuinely urgent.
  // Only an URGENT item (an association READY for his authorization, a built run waiting for his approval) is sent, one
  // per pass, each once. Every other decision stays in the decision list on Statement Runs, never emailed.
  const fresh = report.ed_items.filter((i) => !already[i.key] && isUrgent(i));
  const escalated = {};
  if (fresh.length && typeof send === 'function') {
    const one = fresh[0];
    try { await send(edNotice([one], report)); escalated[one.key] = new Date(now).toISOString(); out.escalated = [one.key]; }
    catch (e) { logger.error(`[readiness] escalation to the owner failed (retried next pass): ${e.message}`); }
  }
  const p = await upsertReport(supabase, { subjectKey: pKey, community: null, title: `${year} assessment statements: portfolio readiness`,
    nextAction: report.associations.map(summaryLine).join(' ').slice(0, 1000), due: SCHEDULE.mail_by,
    refs: { readiness: { portfolio: report.portfolio, schedule: report.schedule, as_of: report.as_of, ed_items: report.ed_items }, escalated, generated_at: new Date(now).toISOString() }, priority: 'high', deps });
  out.portfolio = p;
  if (out.escalated.length && p.objective_id) {
    try { await (deps.request || require('../amanda/request')).logEvent(supabase, p.objective_id, 'amanda', 'escalated', `Sent the owner ${out.escalated.length} new decision item(s): ${out.escalated.slice(0, 20).join(', ')}`); } catch (_) { /* the escalated keys are recorded */ }
  }
  return { ...out, report };
}

/** Open each association's Vantaca transition objectives that do not exist yet (in any status); never modifies one. */
async function openTransitionObjectives(supabase, facts, deps = {}) {
  const R = deps.request || require('../amanda/request');
  const have = new Set((facts.transition || []).map((o) => o.subject_key));
  const opened = [];
  for (const A of ASSOCIATIONS) {
    if (!TRANSITION_CODES.has(A.code)) continue;
    const c = (facts.communities || []).find((x) => x.name === A.name);
    if (!c) continue;
    for (const t of TRANSITION) {
      const key = `vantaca_transition:${c.id}:${t.item}`;
      if (have.has(key)) continue;
      const r = await R.attachOrOpen(supabase, { subjectKey: key, community: { id: c.id }, domain: 'accounting', title: `${A.code}: ${t.title}`, nextAction: t.next, refs: { vantaca_transition: { item: t.item, community: A.code, owner: t.owner } }, ownerPersona: t.persona, accountablePersona: 'amanda', wakeReason: 'agent_followup' });
      if (r.obj) {
        if (r.obj.created) { const { error } = await supabase.from('objectives').update({ next_action_due: t.due }).eq('id', r.obj.id); if (error) console.warn('[readiness] due date not set', JSON.stringify({ id: r.obj.id, error: error.message })); }
        opened.push({ id: r.obj.id, community_id: c.id, subject_key: key, status: 'open', owner_persona: t.persona, next_action: t.next, next_action_due: t.due });
      }
    }
  }
  return opened;
}

// On demand (debounced): a hold, config or run changed. At most one refresh per 2 minutes per process.
let _timer = null; let _last = 0;
function refreshSoon(supabase, reason = 'change', { delayMs = 15000 } = {}) {
  if (_timer) return false;
  const wait = Math.max(delayMs, 120000 - (Date.now() - _last));
  _timer = setTimeout(() => {
    _timer = null; _last = Date.now();
    refresh(supabase).then((r) => console.log(`[readiness] refreshed (${reason}): ${r.associations.map((a) => `${a.code} ${a.status}`).join(', ')}`)).catch((e) => console.error(`[readiness] refresh failed (${reason}): ${e.message}`));
  }, wait);
  if (_timer.unref) _timer.unref();
  return true;
}

/** The stored report (no computation): the association objectives and the portfolio, newest first. */
async function stored(supabase, { year = YEAR } = {}) {
  const { data, error } = await supabase.from('objectives').select('id, community_id, title, status, next_action, next_action_due, subject_key, subject_refs, updated_at').like('subject_key', `assessment_readiness:${year}:%`).in('status', OPEN).limit(20);
  if (error) throw new Error(`readiness: ${error.message}`);
  const rows = data || [];
  const portfolio = rows.find((r) => r.subject_key === KEY(year, 'portfolio')) || null;
  const codeOrder = ASSOCIATIONS.map((a) => a.code);
  const associations = rows.filter((r) => r !== portfolio).map((r) => ({ objective_id: r.id, updated_at: r.updated_at, ...(r.subject_refs && r.subject_refs.readiness) }))
    .sort((a, b) => codeOrder.indexOf(a.code) - codeOrder.indexOf(b.code));
  const pr = (portfolio && portfolio.subject_refs) || {};
  return { year, portfolio: portfolio ? { objective_id: portfolio.id, updated_at: portfolio.updated_at, generated_at: pr.generated_at || null, ...(pr.readiness || {}), escalated: pr.escalated || {} } : null, associations };
}

module.exports = { isUrgent, TRANSITION, openTransitionObjectives, YEAR, SCHEDULE, ASSOCIATIONS, gather, assess, bankApproval, attachRecorded, refresh, refreshSoon, stored, summaryLine, edNotice, KEY };

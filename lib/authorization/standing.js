// ============================================================================
// lib/authorization/standing.js  (Ed 2026-11-28: standing delegated authority)
// ----------------------------------------------------------------------------
// Ed: "Eliminate the requirement for my approval where standing authority applies
// ... This is an architectural change across the entire company ... I want to
// manage the company, not process its transactions."
//
// THE STANDING-AUTHORITY CHANNEL. One call for every AI teammate:
//
//   authorize({ supabase, persona, action_class, community_id, items, evidence })
//
// checks the recorded policy (delegated_authorities, migration 596: activated by
// the owner applying that migration, never by a chat message), the restricted
// classes, the evidence, the module's own validation (balanced, active accounts,
// duplicates, unchanged), the open period, the limits and the unusual-transaction
// detector, and then does exactly one of:
//
//   execute   through the module's EXISTING executor (monthly_runs.approveAndPost with
//             channel 'standing_authority', Check Receipts recordReceipt, Payables
//             recordPayment, the closing package), recorded as the AI employee under
//             authority <id>, never as the owner. One ledger event per execution.
//   review    routes it to Amanda's independent review queue (an objective she owns),
//             nothing posts. She clears it (it executes under the teammate's authority)
//             or escalates it to Ed as ONE executive decision (clearReview / escalateReview).
//   escalate  restricted class, no authority, over a limit, a write-off account: the
//             caller sends it to Ed through the existing Tessa request path, passing the
//             escalation this returns (requests for covered classes are otherwise refused:
//             assertRequestAllowed).
//   refuse    the work is invalid (unbalanced, duplicate, closed period, changed): nothing
//             posts and nobody is asked to approve it; the teammate fixes it.
//
// Before migration 596 is applied: { decision: 'not_active' } and every caller keeps
// its old path. Nothing here weakens posted-entry immutability, duplicate guards, the
// closed-period guard, the owner-only period close, or any send gate.
// ============================================================================

const crypto = require('crypto');
const RULES = require('./standing_rules');

const MISSING = /delegated_authorities|does not exist|schema cache|relation .* does not exist|PGRST20[25]/i;
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const centralToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
// Midnight Central (the day the daily limit counts) as an instant: the offset (CST -06:00 / CDT -05:00)
// whose midnight is still that Central date while the minute before it is the previous date.
const centralDayStart = (now = new Date()) => {
  const d = centralToday(now);
  for (const off of ['-05:00', '-06:00']) {
    const t = new Date(`${d}T00:00:00${off}`);
    if (centralToday(t) === d && centralToday(new Date(t.getTime() - 60e3)) !== d) return t.toISOString();
  }
  return new Date(`${d}T06:00:00Z`).toISOString();
};

// ---- the policy ------------------------------------------------------------------
/** The recorded policy. { active, authorities, restricted } ; active=false before migration 596. */
async function loadPolicy(supabase) {
  const { data, error } = await supabase.from('delegated_authorities').select('*').is('revoked_at', null).is('superseded_at', null).limit(500);
  if (error) {
    if (MISSING.test(error.message || '')) return { active: false, authorities: [], reason: 'delegated authority is not installed (migration 596 not applied)' };
    throw new Error(`delegated authorities: ${error.message}`);
  }
  return { active: (data || []).length > 0, authorities: data || [] };
}

/** Is standing authority active for (persona, class) in this community? */
async function covers(supabase, persona, cls, communityId = null, policy = null) {
  const p = policy || await loadPolicy(supabase);
  if (!p.active || RULES.isRestricted(cls) || RULES.isPaused(cls)) return null;
  const a = RULES.activeAuthority(p.authorities, persona, cls, communityId);
  return a && a.executes !== false ? a : null;
}

async function usedToday(supabase, authorityId) {
  const { data, error } = await supabase.from('authorization_events').select('result').eq('delegated_authority_id', authorityId).eq('event', 'executed').gte('occurred_at', centralDayStart()).limit(2000);
  if (error) { if (MISSING.test(error.message || '') || /delegated_authority_id/.test(error.message || '')) return 0; throw new Error(`standing usage: ${error.message}`); }
  return (data || []).reduce((t, e) => t + Number((e.result && e.result.amount_cents) || 0), 0);
}

// ---- shared facts ------------------------------------------------------------------
/** Problems with the accounting period of each date (closed / locked / closed through a later close). */
async function periodProblems(supabase, communityId, dates) {
  const out = [];
  const uniq = [...new Set((dates || []).map((d) => String(d || '').slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))];
  if (!uniq.length) return out;
  let through = null;
  try { const r = await supabase.rpc('close_closed_through', { p_community: communityId }); if (!r.error && r.data) through = String(r.data).slice(0, 10); } catch (_) { through = null; }
  for (const d of uniq) {
    if (through && d <= through) { out.push(`${d} is in a closed period (books closed through ${through})`); continue; }
    const p = await must(supabase.from('accounting_periods').select('status').eq('community_id', communityId).lte('period_start', d).gte('period_end', d).limit(1), 'accounting period');
    if (p.length && !['open', 'reopened'].includes(p[0].status)) out.push(`${d} is in a ${p[0].status} period`);
  }
  return out;
}

/** Accounts (by number) and how often each was used in this community, for the detector. */
async function accountFacts(supabase, communityId, numbers) {
  const nums = [...new Set((numbers || []).map(String).filter(Boolean))].slice(0, 60);
  if (!nums.length) return { accounts: {}, accountUsage: {} };
  const rows = await must(supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, account_subtype, is_active').eq('community_id', communityId).in('account_number', nums), 'accounts');
  const accounts = Object.fromEntries(rows.map((a) => [a.account_number, a]));
  const accountUsage = {};
  for (const a of rows) {
    const { count, error } = await supabase.from('journal_entry_lines').select('id', { count: 'exact', head: true }).eq('account_id', a.id);
    accountUsage[a.account_number] = error ? 1 : (count || 0);   // a failed count never flags
  }
  for (const n of nums) if (!(n in accountUsage)) accountUsage[n] = 0;
  return { accounts, accountUsage };
}

/** The receivable control accounts of this community (gl_control_accounts receivable / former_receivable), or null. */
async function receivableNumbers(supabase, communityId) {
  const { data, error } = await supabase.from('gl_control_accounts').select('position, chart_of_accounts(account_number)').eq('community_id', communityId).in('position', ['receivable', 'former_receivable']).limit(20);
  if (error || !data || !data.length) return null;   // the detector falls back to 13xx other than the 1305 allowance
  return data.map((r) => r.chart_of_accounts && r.chart_of_accounts.account_number).filter(Boolean).map(String);
}

/**
 * A bank-reconciliation unit that moves cash between two of the association's bank accounts is MATCHED when every
 * other cash account it touches shows the opposite bank line (same amount, within 7 days) on its own imported
 * statement: the transfer already happened at the bank (Ed 2026-12-03: "Stop flagging properly matched bank transfers").
 */
async function bankMatchedTransfer(supabase, communityId, unit) {
  // The association's bank cash accounts are those its bank accounts post to (1010, 1100, ...), not a number pattern.
  const banks = await must(supabase.from('bank_accounts').select('gl_account_number').eq('community_id', communityId).limit(50), 'bank accounts');
  const bankNums = new Set(banks.map((b) => String(b.gl_account_number || '')).filter(Boolean));
  const cash = new Map();
  for (const e of unit.entries || []) for (const l of e.lines || []) {
    const n = String(l.account_number || ''); if (!bankNums.has(n)) continue;
    cash.set(n, (cash.get(n) || 0) + Number(l.debit_cents || 0) - Number(l.credit_cents || 0));
  }
  if (cash.size < 2 || !unit.evidence || !unit.evidence.bank_transaction_id) return false;
  const own = await must(supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, bank_statement_import_id').eq('id', unit.evidence.bank_transaction_id).limit(1), 'bank line');
  if (!own.length) return false;
  const imp = own[0].bank_statement_import_id ? await must(supabase.from('bank_statement_imports').select('bank_account_id').eq('id', own[0].bank_statement_import_id).limit(1), 'statement import') : [];
  const ownAcct = imp.length ? await must(supabase.from('bank_accounts').select('gl_account_number').eq('id', imp[0].bank_account_id).limit(1), 'bank account') : [];
  const ownNum = ownAcct.length ? String(ownAcct[0].gl_account_number || '') : null;
  const d0 = Date.parse(`${String(own[0].posting_date).slice(0, 10)}T00:00:00Z`);
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  for (const [num, net] of cash.entries()) {
    if (num === ownNum || !net) continue;
    const accts = await must(supabase.from('bank_accounts').select('id').eq('community_id', communityId).eq('gl_account_number', num).limit(5), 'bank accounts');
    if (!accts.length) return false;
    const imps = await must(supabase.from('bank_statement_imports').select('id').in('bank_account_id', accts.map((a) => a.id)).limit(200), 'statement imports');
    if (!imps.length) return false;
    // A debit to this cash account is money arriving there: a positive line on its statement (and the reverse).
    const want = net;
    const hits = await must(supabase.from('bank_statement_transactions').select('id').in('bank_statement_import_id', imps.map((i) => i.id)).eq('amount_cents', want)
      .gte('posting_date', iso(d0 - 7 * 864e5)).lte('posting_date', iso(d0 + 7 * 864e5)).limit(1), 'matching bank line');
    if (!hits.length) return false;
  }
  return true;
}

/** Units already posted today under standing authority in this community ({ cls, amount_cents, key }), for anti-splitting. */
async function postedTodayUnits(supabase, communityId) {
  const runs = await must(supabase.from('accounting_runs').select('id, process, preview, approved_by').eq('community_id', communityId).eq('status', 'posted')
    .gte('posted_at', centralDayStart()).like('approved_by', '%under standing authority%').limit(200), 'posted today');
  return runs.flatMap((r) => runUnits({ ...r, status: 'prepared' }).map((u) => ({ cls: u.cls, amount_cents: u.amount_cents, key: RULES.splitKey(u) })));
}

// ---- Kat's runs ----------------------------------------------------------------------
/**
 * PURE: the units of a run for the included items: { id, cls, amount_cents, entries, evidence, dates, manual, catch_up }.
 * include omitted = every unposted item (exception owners of an interest run are never included by default).
 */
function runUnits(run, include = null) {
  const pv = run.preview || {}; const P = run.process;
  const OR = require('../accounting/owner_run_authorization');
  const inc = new Set(include == null ? OR.allIds(run) : include);
  const debits = (entries) => (entries || []).reduce((t, e) => t + (e.lines || []).reduce((s, l) => s + Number(l.debit_cents || 0), 0), 0);
  if (P === 'bank_reconciliation') {
    return (pv.proposals || []).filter((p) => inc.has(p.id)).map((p) => {
      const entries = [{ posting_date: p.posting_date, lines: p.lines || [] }];
      return { id: p.id, cls: 'bank_reconciliation', amount_cents: debits(entries) || Math.abs(Number(p.amount_cents || 0)), entries, dates: [p.posting_date], manual: false,
        evidence: { explanation: p.description || `bank line ${p.posting_date}`, source: p.source_reference || 'bank statement', bank_transaction_id: String(p.source_reference || '').replace(/^bankrec:/, '').split(':')[0] || null } };
    });
  }
  if (['journal_entry', 'cutoff_adjustment', 'reclassification'].includes(P)) {
    const units = (pv.items || []).filter((i) => inc.has(i.id) && !i.already).map((i) => {
      const ev = i.evidence || {};
      const explanation = RULES.explanationOf(ev) || (P === 'cutoff_adjustment' ? `${i.label || ''}: ${ev.vendor || ''} invoice ${ev.invoice_number || ''}, service ${ev.service_period_start || ''} to ${ev.service_period_end || ''}` : '');
      // Items a trustEd module generates (capitalization fees and buyer shares of a recorded closing, interest
      // corrections) cite that module as their source; Kat's own entries must name theirs.
      const generated = (/^(capfee|clospro|closfee|closint|intcorr)-/.exec(String(i.id || '')) || [])[1];
      // A posted entry the explanation itself cites by reference (JE-2026-00256, CONV-...) is a ledger record (Ed 2026-12-03:
      // "Recognize the existing supporting evidence fields"); a statement-review correction of the conversion opening year
      // to date cites the conversion's opening entry. Free text that names no record is still unsupported.
      const cited = [...new Set(String(ev.basis || '').match(/(?:JE-D|JE|CONV)-[A-Z0-9][A-Z0-9-]*[0-9]/g) || [])];
      const conversion = ev.review && /CARRY-\d{4}-\d{2}-\d{2}/.test(String(i.id || '')) && /conversion opening year to date/i.test(String(ev.basis || ''));
      const source = ev.source || (ev.invoice_id ? `invoice:${ev.invoice_id}` : '') || (ev.document_path ? `document:${ev.document_path}` : '') || (generated ? `module:${generated}` : '')
        || (cited.length ? `ledger:${cited.slice(0, 8).join(', ')}` : '') || (conversion ? 'ledger:conversion opening entry (year to date at the GL cutover)' : '');
      return { id: i.id, cls: RULES.itemClass(P, i), amount_cents: Number(i.amount_cents || 0) || debits(i.entries), entries: i.entries || [], dates: (i.entries || []).map((e) => e.posting_date),
        manual: P === 'journal_entry' && !generated && !i.void_journal && !i.void_lineless && !i.homeowner && !i.link_correction && !i.ledger_only && !i.attach_owner_row, evidence: { ...ev, explanation, source },
        // A correction validated against its original entry when prepared (void, corrects, link) is not a write-off;
        // owner activity posts through the subsidiary ledger (its credits are classified, never written off here).
        linked: !!(i.void_journal || i.void_lineless || i.corrects || i.link_correction), ownerActivity: !!(i.homeowner || i.ledger_only || i.attach_owner_row),
        property_id: (i.homeowner && i.homeowner.property_id) || null };
    });
    for (const a of (pv.additions || []).filter((x) => inc.has(x.id))) units.push({ id: a.id, cls: 'chart_of_accounts_change', amount_cents: 0, entries: [], dates: [], manual: false, evidence: { explanation: a.text || 'account addition', source: 'run' } });
    return units;
  }
  if (P === 'interest') {
    return (pv.items || []).filter((i) => !i.skip && Number(i.interest_cents) > 0 && (!i.exception || inc.has(i.tenure_id))).map((i) => ({ id: i.tenure_id, cls: 'interest', amount_cents: Number(i.interest_cents), entries: [], dates: [run.run_date], manual: false,
      evidence: { explanation: `Late interest on eligible assessment principal under the configured policy (${i.address || 'owner account'})`, source: 'policy:community_accounting_automation.interest' } }));
  }
  if (P === 'recognition') {
    return (pv.items || []).map((i, n) => ({ id: `${i.schedule_id}:${i.month}`, cls: 'recognition', amount_cents: Number(i.amount_cents || 0), entries: [], dates: [i.posting_date], manual: false, catch_up: !!i.catch_up,
      evidence: { explanation: `Recognition of ${i.schedule || 'schedule'} for ${String(i.month).slice(0, 7)}`, source: `schedule:${i.schedule_id}`, n } }));
  }
  return [];   // account_reconciliation: read-only review, nothing posts
}

/** PURE: the run total and its largest entry (what the database limit check receives). */
function runAmounts(run, include = null) {
  const u = runUnits(run, include);
  return { total: u.reduce((t, x) => t + Number(x.amount_cents || 0), 0), largest: u.reduce((m, x) => Math.max(m, Number(x.amount_cents || 0)), 0) };
}

const RUN_ADAPTER = {
  async prepare(ctx, items) {
    const OR = require('../accounting/owner_run_authorization');
    const verified = await OR.verifyPackage(ctx.supabase, items.map((i) => ({ run_id: i.run_id, include: i.include == null ? null : i.include })));
    return verified.map((v) => {
      const units = runUnits(v.run, v.include);
      // A catch-up of an approved schedule's months is routine scheduled work (Ed 2026-12-03: "Stop flagging ... routine
      // scheduled entries as unusual"): no flag. Months in a closed period are refused, and months whose statements were
      // already delivered go to Amanda (statements_delivered), like any other entry.
      return { target_id: v.run.id, community_id: v.run.community_id, run: v.run, include: v.include, process: v.run.process,
        run_class: RULES.PROCESS_CLASS[v.run.process] || null, units, problems: v.problems, amount_cents: units.reduce((t, u) => t + u.amount_cents, 0),
        largest_cents: units.reduce((m, u) => Math.max(m, u.amount_cents), 0), extra_flags: [] };
    });
  },
  async execute(ctx, prepared, { authority, persona, evidence }) {
    const M = ctx.monthlyRuns || require('../accounting/monthly_runs');
    const out = await M.approveAndPost(ctx.supabase, { run_id: prepared.target_id, include: prepared.include, approval: { channel: 'standing_authority', authority_id: authority.id, persona, evidence } });
    return { ok: out && out.status === 'posted', detail: out && out.status, result: out && out.result ? { posted: Array.isArray(out.result.posted) ? out.result.posted.length : undefined, status: out.result.status || out.result.standing } : null, recordsOwnExecution: true };
  },
};

// ---- Check Receipts (Kat) ------------------------------------------------------------
function receiptAdapter(kind) {
  const mod = () => require(kind === 'check_allocation' ? './check_allocations' : './check_records');
  return {
    async prepare(ctx, items) {
      const ids = items.map((i) => (typeof i === 'string' ? i : i.receipt_id));
      const pkg = await mod().buildPackage(ctx.supabase, ids);
      const fpFn = kind === 'check_allocation' ? 'check_receipt_allocation_sha256' : 'check_receipt_record_sha256';
      const out = [];
      for (const c of pkg.checks) {
        const rc = c.receipt;
        const { data: fp } = await ctx.supabase.rpc(fpFn, { p_receipt_id: rc.id });
        const problems = (pkg.problems.find((p) => p.receipt_id === rc.id) || {}).problems || [];
        out.push({ target_id: rc.id, community_id: rc.community_id, fingerprint: fp || null, problems, amount_cents: Number(rc.amount_cents), largest_cents: Number(rc.amount_cents),
          units: [{ id: rc.id, cls: kind, amount_cents: Number(rc.amount_cents), entries: [], dates: [rc.received_date], manual: false,
            evidence: { explanation: `Check #${rc.check_number || '?'} received ${rc.received_date || ''} recorded to the matched owner account (Tex. Prop. Code 209.0063 order)${c.treatment ? `; ${c.treatment}` : ''}`, source: `receipt:${rc.id}`, receipt_id: rc.id, document_id: rc.image_document_id || null } }],
          check: { check_number: rc.check_number, amount_cents: Number(rc.amount_cents) } });
      }
      return out;
    },
    async execute(ctx, prepared, { authority, persona }) {
      const out = await mod().executeStanding(ctx, { items: [{ receipt_id: prepared.target_id, fingerprint: prepared.fingerprint, check_number: prepared.check.check_number, amount_cents: prepared.check.amount_cents }], actor: RULES.approverLabel(persona, authority) });
      const r = out.results[0] || {};
      return { ok: !!r.ok, detail: r.error || r.journal_reference || r.status, result: { journal_reference: r.journal_reference || null, status: r.status || null } };
    },
    async escalate(ctx, prepared, escalation) {
      const g = require('../email/graph_send'); const OA = require('../onboarding/owner_authorization');
      return mod().requestAuthorization({ supabase: ctx.supabase, rpc: rpcOf(ctx), receiptIds: prepared.map((p) => p.target_id), ownerEmail: g.ED_MAILBOX, fromMailbox: g.TESSA_MAILBOX,
        summary: short(`Escalated from standing authority: ${escalation.reasons.map((x) => x.text).join('; ')}`, 600), send: (m) => OA.graphSendTracked(g, m), escalation });
    },
  };
}

// ---- Payables (Emma) ---------------------------------------------------------------
const AUTODRAFT_ADAPTER = {
  async prepare(ctx, items) {
    const AD = require('./ap_autodrafts');
    const pkg = await AD.buildPackage(ctx.supabase, items);
    const out = [];
    for (const [n, c] of pkg.checks.entries()) {
      const it = items[n];
      const { data: fp } = await ctx.supabase.rpc('ap_autodraft_sha256', { p_invoice_id: c.bill.id, p_bank_transaction_id: c.line.id });
      const owed = Number(c.bill.total_cents) - Number(c.bill.amount_paid_cents || 0);
      // Emma's conditions (ap_autodrafts.draftChecks): any that fails goes to Amanda's review with the reason.
      const unmetAll = (pkg.problems.find((p) => p.invoice_id === c.bill.id) || {}).problems || [];
      // A bill on hold is recorded only as a VERIFIED cleared draft (Ed 2026-12-03): an unmet condition, or a suspected
      // duplicate, is REFUSED, never routed to a review that could clear it, never to the owner.
      const isRefusal = (t) => String(t).startsWith(AD.ON_HOLD_REFUSAL) || t === AD.ON_HOLD_DUPLICATE;
      const refused = unmetAll.filter(isRefusal);
      const unmet = unmetAll.filter((t) => !isRefusal(t));
      out.push({ target_id: c.bill.id, community_id: c.bill.community_id, fingerprint: fp || null, problems: refused, amount_cents: owed, largest_cents: owed,
        extra_flags: unmet.map((t) => ({ code: 'autodraft_condition', route: 'review', text: t })),
        units: [{ id: c.bill.id, cls: 'ap_autodraft_record', amount_cents: owed, entries: [], dates: [String(c.line.posting_date).slice(0, 10)], manual: false,
          evidence: { explanation: `Automatic draft for ${(c.bill.vendors && c.bill.vendors.name) || 'vendor'} bill ${c.bill.vendor_invoice_number || ''} cleared the bank ${String(c.line.posting_date).slice(0, 10)}`, source: `bank:${c.line.id}`, bank_transaction_id: c.line.id, invoice_id: c.bill.id } }],
        item: { invoice_id: c.bill.id, bank_transaction_id: it.bank_transaction_id, amount_cents: owed, posting_date: String(c.line.posting_date).slice(0, 10), fingerprint: fp || null, mode: c.mode } });
    }
    return out;
  },
  async execute(ctx, prepared, { authority, persona }) {
    const out = await require('./ap_autodrafts').executeStanding(ctx, { items: [prepared.item], actor: RULES.approverLabel(persona, authority) });
    const r = out.results[0] || {};
    return { ok: !!r.ok, detail: r.error || r.payment_id, result: { payment_id: r.payment_id || null, journal_entry_id: r.journal_entry_id || null } };
  },
  async escalate(ctx, prepared, escalation) {
    const g = require('../email/graph_send'); const OA = require('../onboarding/owner_authorization');
    return require('./ap_autodrafts').requestAuthorization({ supabase: ctx.supabase, rpc: rpcOf(ctx), items: prepared.map((p) => ({ invoice_id: p.item.invoice_id, bank_transaction_id: p.item.bank_transaction_id })), ownerEmail: g.ED_MAILBOX, fromMailbox: g.TESSA_MAILBOX,
      summary: short(`Escalated from standing authority: ${escalation.reasons.map((x) => x.text).join('; ')}`, 600), send: (m) => OA.graphSendTracked(g, m), escalation });
  },
};

// ---- Closing packages (Reese, then Kat) ----------------------------------------------
const CLOSING_ADAPTER = {
  async prepare(ctx, items) {
    const TP = ctx.transferPackage || require('../home_sales/transfer_package');
    const SALE = ctx.closingSale || require('../home_sales/closing_sale');
    const out = [];
    for (const it of items) {
      const communityId = it.community_id;
      const pkg = await TP.buildPackage(ctx.supabase, { communityId, deps: ctx.deps || {} });
      const problems = [];
      if (!pkg.rows.length) problems.push('no completed builder closings are pending');
      if (it.fingerprint && it.fingerprint !== pkg.fingerprint) problems.push('the package changed since it was prepared');
      const units = [];
      for (const r of pkg.rows) {
        let packet = null;
        try { packet = await SALE.packetForClosing(ctx.supabase, { communityId, propertyId: r.property_id, settlementDate: r.settlement_date }); } catch (_) { packet = null; }
        units.push({ id: r.proposal_id, cls: 'ownership_transfer', amount_cents: Number(r.builder_adjustment_cents || 0) + Number(r.homeowner_due_cents || 0) + Number(r.capitalization_cents || 0), entries: [], dates: [], manual: false,
          evidence: packet ? { explanation: `Ownership transfer at the recorded settlement ${r.settlement_date}`, source: `packet:${packet.id}`, document_id: packet.id } : { explanation: `Ownership transfer at ${r.settlement_date}`, source: '' } });
      }
      out.push({ target_id: communityId, community_id: communityId, fingerprint: pkg.fingerprint, problems, units, amount_cents: units.reduce((t, u) => t + u.amount_cents, 0), largest_cents: units.reduce((m, u) => Math.max(m, u.amount_cents), 0), rows: pkg.rows.length });
    }
    return out;
  },
  async execute(ctx, prepared, { authority, persona, policy }) {
    const TP = ctx.transferPackage || require('../home_sales/transfer_package');
    const kat = RULES.activeAuthority(policy.authorities, 'kat', 'closing_package_accounting', prepared.community_id);
    const out = await TP.executePackage(ctx.supabase, { communityId: prepared.community_id, fingerprint: prepared.fingerprint, standing: { authority, persona, capitalizationAuthority: kat }, deps: ctx.deps || {} });
    const capOk = !out.capitalization.error && (out.capitalization.prepared === 0 || out.capitalization.status === 'posted');
    return { ok: !out.failed && capOk, detail: `${out.transferred} transferred, ${out.failed} not; capitalization ${out.capitalization.posted || 0} of ${out.capitalization.prepared || 0}`, result: { transferred: out.transferred, failed: out.failed, capitalization_status: out.capitalization.status || null } };
  },
  async escalate(ctx, prepared, escalation) {
    const g = require('../email/graph_send'); const OA = require('../onboarding/owner_authorization');
    const TP = ctx.transferPackage || require('../home_sales/transfer_package');
    return TP.requestAuthorization({ supabase: ctx.supabase, rpc: rpcOf(ctx), communityId: prepared[0].community_id, ownerEmail: g.ED_MAILBOX, fromMailbox: g.TESSA_MAILBOX,
      summary: short(`Escalated from standing authority: ${escalation.reasons.map((x) => x.text).join('; ')}`, 600), send: (m) => OA.graphSendTracked(g, m), escalation });
  },
};

const RUN_CLASSES = ['journal_entry', 'accrual', 'recognition', 'reclassification', 'correction', 'assessment_charge', 'interest', 'bank_reconciliation', 'account_reconciliation', 'closing_package_accounting', 'policy_fee_correction'];
const ADAPTERS = Object.assign(Object.fromEntries(RUN_CLASSES.map((c) => [c, RUN_ADAPTER])), {
  check_receipt_record: receiptAdapter('check_receipt_record'),
  check_allocation: receiptAdapter('check_allocation'),
  ap_autodraft_record: AUTODRAFT_ADAPTER,
  ownership_transfer: CLOSING_ADAPTER,
  // Kat approves a supported draft recognition / amortization schedule (Ed 2026-11-29): an accounting decision,
  // through the existing draft -> active transition and the 466 guard; any unmet condition goes to Amanda's review.
  recognition_schedule_approve: require('./recognition_approvals').ADAPTER,
});
// Accounting runs escalate through Tessa's existing accounting-run request (lib/accounting/owner_run_authorization).
RUN_ADAPTER.escalate = async (ctx, prepared, escalation) => {
  const g = require('../email/graph_send'); const OA = require('../onboarding/owner_authorization');
  return require('../accounting/owner_run_authorization').requestPackage({ supabase: ctx.supabase, rpc: rpcOf(ctx), list: prepared.map((p) => ({ run_id: p.target_id, include: p.include })), ownerEmail: g.ED_MAILBOX, fromMailbox: g.TESSA_MAILBOX,
    summary: short(`Escalated from Kat's standing authority: ${escalation.reasons.map((x) => x.text).join('; ')}`, 600), send: (m) => OA.graphSendTracked(g, m), escalation });
};

function rpcOf(ctx) {
  return ctx.rpc || (async (name, args) => { const { data, error } = await ctx.supabase.rpc(name, args); if (error) throw new Error(`${name}: ${error.message}`); return data; });
}

/** The standing-interest gate problems of one association (empty = it may execute). */
async function interestGate(supabase, communityId) {
  const { data: com } = await supabase.from('communities').select('id, name, account_code, management_status').eq('id', communityId).maybeSingle();
  const { data: auto } = await supabase.from('community_accounting_automation').select('enabled, settings').eq('community_id', communityId).eq('process', 'interest').maybeSingle();
  const pc = require('../accounting/interest_review').policyCheck(com && com.account_code, auto && auto.enabled ? auto.settings : null);
  return RULES.interestGateProblems({ community: com || null, policyCheck: pc });
}

// ---- the ledger ----------------------------------------------------------------------
async function recordStanding(supabase, { authority, persona, action_class, prepared, outcome, result = null, error = null, evidence = null, reviewed = null }) {
  const AZ = require('./index');
  const pid = (RULES.PERSONAS[persona] || {}).id || persona;
  return AZ.recordEvents(supabase, [{ community_id: prepared.community_id || null, authority_kind: 'standing', delegated_authority_id: authority.id, action_type: action_class, target_id: prepared.target_id,
    fingerprint: prepared.fingerprint || null, event: outcome === 'executed' ? 'executed' : 'execution_failed', channel: 'standing', requested_by: pid, executed_by: pid,
    evidence: { authority_id: authority.id, authority_class: authority.action_class, authority_version: authority.version, explanation: evidence && evidence.explanation ? short(evidence.explanation, 500) : null, source: evidence && evidence.source ? short(evidence.source, 300) : null, reviewed: reviewed || undefined },
    result: outcome === 'executed' ? { amount_cents: prepared.amount_cents, ...(result || {}) } : { amount_cents: 0, error: short(error || 'failed', 1000) } }]);
}

// ---- the channel ---------------------------------------------------------------------
/**
 * Authorize (and, when allowed, execute) work under standing authority.
 *   persona       kat | emma | reese
 *   action_class  the class of the work (see ADAPTERS); a run's own class is derived from its process
 *   items         accounting runs [{ run_id, include? }], receipts [receipt_id], drafts [{ invoice_id,
 *                 bank_transaction_id }], closing packages [{ community_id, fingerprint? }]
 *   evidence      { explanation, source, document_id?, email_id? } for the work as a whole (merged under
 *                 each item's own evidence)
 *   reviewed      { by: 'ai-team:amanda', note, objective_id } when Amanda's independent review cleared it
 *   dryRun        decide only: no execution, no review objective, no event
 * -> { decision, results: [{ target_id, decision, reasons, flags, amount_cents, ok?, detail? }], review?, escalation? }
 */
async function authorize({ supabase, persona, action_class, community_id = null, items = [], evidence = {}, reviewed = null, dryRun = false, ctx: extra = {}, today = centralToday(), policyOverride = null }) {
  // policyOverride: a SIMULATED policy (the migration 596 seed, before it is applied) for a dry run only.
  if (policyOverride && !dryRun) throw Object.assign(new Error('a simulated policy can only decide a dry run'), { code: 'invalid_input' });
  const ctx = { supabase, ...extra };
  const adapter = ADAPTERS[action_class];
  if (RULES.isRestricted(action_class)) return { decision: 'escalate', reasons: [{ code: 'restricted_class', text: `${action_class} is reserved for the owner` }], results: [], escalation: { reasons: [{ code: 'restricted_class', text: `${action_class} is reserved for the owner` }] } };
  // Paused by the owner (Ed 2026-12-01): interest never executes here; the caller leaves it prepared for him.
  if (RULES.isPaused(action_class)) { const why = [{ code: 'interest_posting_paused', text: RULES.PAUSE_REASON }]; return { decision: 'escalate', reasons: why, results: [], escalation: { reasons: why } }; }
  if (!adapter) return { decision: 'not_adapted', reasons: [{ code: 'not_adapted', text: `no standing execution path for ${action_class}` }], results: [] };
  const policy = policyOverride || await loadPolicy(supabase);
  if (!policy.active) return { decision: 'not_active', reasons: [{ code: 'not_active', text: policy.reason || 'standing authority is not active' }], results: [] };
  if (!Array.isArray(items) || !items.length) throw Object.assign(new Error('items are required'), { code: 'invalid_input' });

  const prepared = await adapter.prepare(ctx, items);
  const results = [];
  for (const p of prepared) {
    const cid = p.community_id || community_id;
    // The governing class: a run's process class (closing-package accounting when the caller says so); otherwise the requested class.
    // A run of owner charges only (Ed 2026-12-02, lib/accounting/owner_charges) is governed by the assessment-charge authority.
    const chargesOnly = action_class === 'assessment_charge' && p.units.length > 0 && p.units.every((u) => u.cls === 'assessment_charge');
    // A journal-entry run of interest only (the catch-up) is governed by the interest authority (Ed 2026-12-02).
    const interestOnly = p.units.length > 0 && p.units.every((u) => u.cls === 'interest');
    // A journal-entry run of policy fee corrections only (Ed 2026-12-03, lib/accounting/policy_fee_corrections) is governed by
    // Kat's policy_fee_correction authority; each item passed every gate when prepared and is re-checked before it posts.
    const policyOnly = p.units.length > 0 && p.units.every((u) => u.cls === 'policy_fee_correction');
    const governing = p.run_class ? (action_class === 'closing_package_accounting' ? 'closing_package_accounting' : chargesOnly ? 'assessment_charge' : interestOnly ? 'interest' : policyOnly ? 'policy_fee_correction' : p.run_class) : action_class;
    const authority = RULES.activeAuthority(policy.authorities, persona, governing, cid);
    const classes = [governing, ...p.units.map((u) => u.cls)];
    const covered = (c) => (c === governing ? !!authority : !!RULES.activeAuthority(policy.authorities, persona, c, cid));
    const unsupported = [];
    for (const u of p.units) for (const x of RULES.evidenceProblems({ ...evidence, ...u.evidence })) unsupported.push(`${u.id}: ${x}`);
    const problems = [...(p.problems || [])];
    // Standing interest's hard gates (Ed 2026-12-02): never Eaglewood, the configured rate and grace as documented.
    if (classes.includes('interest') && cid) problems.push(...(await interestGate(supabase, cid)));
    if (cid && ((authority && authority.conditions && authority.conditions.period_open) || p.run)) problems.push(...(await periodProblems(supabase, cid, p.units.flatMap((u) => u.dates || []))));
    if (authority && authority.conditions && authority.conditions.requires_settlement_document) for (const u of p.units) if (!RULES.hasDocument(u.evidence)) unsupported.push(`${u.id}: no recorded settlement document on file`);
    if (authority && authority.conditions && authority.conditions.max_transfers_per_package && p.units.length > Number(authority.conditions.max_transfers_per_package)) problems.push(`${p.units.length} transfers exceed the ${authority.conditions.max_transfers_per_package}-transfer package limit`);
    // The detector, per unit (entries and amounts), with the authority's materiality and back-date window.
    const cond = (authority && authority.conditions) || {};
    const nums = p.units.flatMap((u) => (u.entries || []).flatMap((e) => (e.lines || []).map((l) => l.account_number)));
    const facts = nums.length && cid ? await accountFacts(supabase, cid, nums) : { accounts: {}, accountUsage: null };
    const flags = [...(p.extra_flags || [])];
    // Ed 2026-12-03: entries dated on or before a period whose statements were already delivered go to Amanda; a credit
    // to a receivable control account with no receipt is a write-off (the community's own receivable accounts).
    // Fail closed: when the delivery records cannot be read, the work waits for Amanda instead of posting unchecked.
    let deliveredThrough = null;
    // Interest is the owner's automated monthly function (Ed 2026-12-02/03, interest authority v2: routine and catch-up from
    // 8/1, no approval step, Amanda verifies after); its authority carries no statements_delivered_review condition, so
    // delivered statements do not send it to Amanda's review. Classes whose authority names that condition keep it.
    const deliveryReview = !(governing === 'interest' && !(authority && authority.conditions && authority.conditions.statements_delivered_review));
    if (deliveryReview && cid && p.run && p.units.some((u) => (u.entries || []).length || (u.dates || []).length)) {
      try { deliveredThrough = await require('../accounting/statements_delivered').deliveredThrough(supabase, cid); }
      catch (e) { flags.push({ code: 'statements_unknown', route: 'review', text: `could not confirm whether this period's statements were delivered (${short(e.message, 160)})` }); }
    }
    const receivables = cid && nums.length ? await receivableNumbers(supabase, cid) : null;
    for (const u of p.units) {
      // Each unit is measured against its OWN class's authority (a receipt application inside a journal-entry run keeps
      // its $10,000 limit and its materiality), falling back to the governing authority's conditions.
      const ua = u.cls !== governing ? RULES.activeAuthority(policy.authorities, persona, u.cls, cid) : authority;
      const ucond = (ua && ua.conditions) || cond;
      if (ua && ua !== authority && ua.per_transaction_cents != null && Number(u.amount_cents || 0) > Number(ua.per_transaction_cents)) {
        if (!flags.some((x) => x.code === 'over_limit' && x.unit === u.id)) flags.push({ code: 'over_limit', route: 'escalate', unit: u.id, text: `${u.id}: ${u.amount_cents} cents is over the ${ua.per_transaction_cents} cent ${u.cls} standing limit` });
      }
      const bankMatched = p.process === 'bank_reconciliation' && cid ? await bankMatchedTransfer(supabase, cid, u) : false;
      for (const f of RULES.detectUnusual({ amount_cents: u.amount_cents, today, manual: u.manual, entries: u.entries.length ? u.entries : (u.dates || []).map((d) => ({ posting_date: d, lines: [] })),
        accounts: facts.accounts, accountUsage: nums.length ? facts.accountUsage : null, evidence: { ...evidence, ...u.evidence },
        deliveredThrough, bankMatched, receivables, linked: !!u.linked, ownerActivity: !!u.ownerActivity }, ucond)) if (!flags.some((x) => x.code === f.code)) flags.push(f);
    }
    // Anti-splitting (Ed 2026-12-03: "Prevent splitting transactions to circumvent these limits"): entries of the same
    // counterparty or purpose in this association today, this work's and those already posted under standing authority,
    // are added together against the per-transaction limit; over it, Amanda reviews them as one transaction.
    if (cid && !policyOverride && p.units.some((u) => !RULES.SPLIT_EXEMPT.has(u.cls))) {
      let prior = [];
      try { prior = await postedTodayUnits(supabase, cid); }
      catch (e) { flags.push({ code: 'split_unknown', route: 'review', text: `could not read today's standing postings for the split check (${short(e.message, 160)})` }); }
      const limitOf = (c) => { const a = RULES.activeAuthority(policy.authorities, persona, c, cid); return a ? a.per_transaction_cents : null; };
      for (const g of RULES.splitGroups(p.units, prior, limitOf)) flags.push({ code: 'split_transaction', route: 'review', text: `${g.count} ${g.cls.replace(/_/g, ' ')} entries for the same ${g.key.startsWith('party:') ? 'counterparty' : 'purpose'} today total ${g.total_cents} cents, over the ${g.limit_cents} cent per-entry limit` });
    }
    // Per transaction = the largest single entry; per day = this work's total on top of today's.
    const used = authority && !policyOverride ? await usedToday(supabase, authority.id) : 0;
    const d = RULES.decide({ authority: authority ? { ...authority, per_transaction_cents: authority.per_transaction_cents } : null, classes, covered, problems, unsupported, flags,
      amount_cents: p.largest_cents != null ? p.largest_cents : p.amount_cents, used_today_cents: used + (p.amount_cents - (p.largest_cents != null ? p.largest_cents : p.amount_cents)), reviewed: !!reviewed });
    const row = { target_id: p.target_id, community_id: cid, decision: d.decision, reasons: d.reasons, flags, amount_cents: p.amount_cents, authority_id: authority ? authority.id : null, action_class: governing, prepared: p };
    if (d.decision === 'execute' && !dryRun) {
      try {
        const ev = { ...evidence, explanation: RULES.explanationOf(evidence) || (p.units[0] && p.units[0].evidence.explanation) || `${governing} under standing authority`, source: evidence.source || (p.units[0] && p.units[0].evidence.source) || null, ...(reviewed ? { reviewed } : {}) };
        const x = await adapter.execute(ctx, p, { authority, persona, evidence: ev, policy });
        Object.assign(row, { ok: x.ok, detail: x.detail, result: x.result });
        if (!x.recordsOwnExecution) await recordStanding(supabase, { authority, persona, action_class: governing, prepared: p, outcome: x.ok ? 'executed' : 'failed', result: x.result, error: x.ok ? null : x.detail, evidence: ev, reviewed });
        if (!x.ok) row.decision = 'failed';
      } catch (e) {
        Object.assign(row, { ok: false, decision: 'failed', detail: e.message, code: e.code || null });
        if (authority) await recordStanding(supabase, { authority, persona, action_class: governing, prepared: p, outcome: 'failed', error: e.message, evidence, reviewed });
        console.error('[standing] execution failed', JSON.stringify({ persona, action_class: governing, target: p.target_id, error: e.message }));
      }
    }
    results.push(row);
  }
  const strip = (r) => { const { prepared: _p, ...rest } = r; return rest; };
  const decisions = new Set(results.map((r) => r.decision));
  const decision = decisions.size === 1 ? [...decisions][0] : 'mixed';
  const out = { decision, persona, action_class, results: results.map(strip) };
  // Unusual / unsupported work: ONE review item for Amanda per call (nothing posted for those items).
  const forReview = results.filter((r) => r.decision === 'review');
  if (forReview.length && !dryRun) out.review = await openReview(supabase, { persona, action_class, community_id: forReview[0].community_id, items: forReview.map((r) => itemOf(action_class, r)), evidence, reasons: forReview.flatMap((r) => r.reasons) });
  const esc = results.filter((r) => r.decision === 'escalate');
  if (esc.length) out.escalation = { standing: true, persona, action_class, reasons: esc.flatMap((r) => r.reasons), targets: esc.map((r) => r.target_id), at: new Date().toISOString(), prepared: esc.map((r) => r.prepared) };
  return out;
}
const itemOf = (cls, r) => (r.prepared.run ? { run_id: r.target_id, include: r.prepared.include } : ADAPTERS[cls] === AUTODRAFT_ADAPTER ? { invoice_id: r.prepared.item.invoice_id, bank_transaction_id: r.prepared.item.bank_transaction_id } : ADAPTERS[cls] === CLOSING_ADAPTER ? { community_id: r.target_id, fingerprint: r.prepared.fingerprint } : r.target_id);

/** Send an escalation to Ed through the module's existing Tessa request (the only path routine work never takes). */
async function escalate({ supabase, action_class, escalation, ctx: extra = {} }) {
  const adapter = ADAPTERS[action_class];
  if (!adapter || !adapter.escalate) throw Object.assign(new Error(`no escalation path for ${action_class}`), { code: 'not_adapted' });
  if (!escalation || !(escalation.reasons || []).length || !(escalation.prepared || []).length) throw Object.assign(new Error('an escalation names its reasons and items'), { code: 'invalid_input' });
  const token = { standing: true, persona: escalation.persona, action_class, reasons: escalation.reasons, at: escalation.at };
  return adapter.escalate({ supabase, ...extra }, escalation.prepared, token);
}

// ---- Tessa: the request path is closed for covered classes ----------------------------
/**
 * Throws { code: 'standing_authority_applies' } when standing authority covers this work and the
 * request carries no escalation from standing.authorize. Restricted classes always pass. Before
 * migration 596 is applied everything passes (the old path is the only path).
 *   scope    the owner_authorizations scope (accounting_runs: classes from the runs' processes)
 *   classes  the classes the request covers (accounting runs: one per run)
 */
async function assertRequestAllowed(supabase, { scope, classes = null, communityIds = [], persona = null, escalation = null }) {
  if (escalation && escalation.standing && (escalation.reasons || []).length) return { allowed: true, escalated: true };
  let policy;
  try { policy = await loadPolicy(supabase); } catch (e) { console.warn('[standing] policy unreadable; request path stays open', e.message); return { allowed: true, unreadable: true }; }
  if (!policy.active) return { allowed: true, inactive: true };
  const cls = classes || [RULES.SCOPE_CLASS[scope]].filter(Boolean);
  const who = persona || (scope === 'ap_autodraft_records' ? 'emma' : scope === 'closing_packages' ? 'reese' : 'kat');
  const covered = cls.filter((c) => !RULES.isRestricted(c) && !RULES.isPaused(c) && (communityIds.length ? communityIds : [null]).every((cid) => { const a = RULES.activeAuthority(policy.authorities, who, c, cid); return a && a.executes !== false; }));
  if (cls.length && covered.length === cls.length) {
    throw Object.assign(new Error(`standing authority covers ${covered.join(', ')}: ${who} executes it through lib/authorization/standing (no request to the owner). Only an escalation from standing.authorize goes to Ed.`), { code: 'standing_authority_applies', classes: covered });
  }
  return { allowed: true };
}

// ---- Amanda's independent review ----------------------------------------------------
const REVIEW_PREFIX = 'standing_review:';
async function openReview(supabase, { persona, action_class, community_id, items, evidence, reasons }) {
  const R = require('../amanda/request');
  const key = `${REVIEW_PREFIX}${persona}:${action_class}:${crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex').slice(0, 20)}`;
  const label = (RULES.PERSONAS[persona] || {}).label || persona;
  const title = `Independent review: ${label} ${action_class.replace(/_/g, ' ')} (${items.length} item${items.length === 1 ? '' : 's'})`;
  const next = `Amanda: review and clear (executes under ${persona}'s standing authority) or escalate to Ed as one decision. Why: ${short(reasons.map((r) => r.text).join('; '), 380)}`;
  const t = await R.attachOrOpen(supabase, { subjectKey: key, community: community_id ? { id: community_id } : null, domain: 'accounting', title: short(title, 140), nextAction: short(next, 500), refs: null, ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
  if (!t.obj) { console.warn('[standing] review not opened', JSON.stringify({ key, reason: t.reason })); return { opened: false, error: t.reason }; }
  if (t.obj.created) {
    const up = await supabase.from('objectives').update({ subject_refs: { standing_review: { persona, action_class, community_id, items, evidence: evidence || {}, reasons, state: 'open', opened_at: new Date().toISOString() } }, updated_at: new Date().toISOString() }).eq('id', t.obj.id);
    if (up.error) console.warn('[standing] review details not stored', JSON.stringify({ id: t.obj.id, error: up.error.message }));
  }
  return { opened: true, objective_id: t.obj.id, created: !!t.obj.created };
}

async function loadReview(supabase, objectiveId) {
  const o = await must(supabase.from('objectives').select('id, title, status, subject_key, subject_refs, community_id').eq('id', objectiveId).maybeSingle(), 'review');
  if (!o || !String(o.subject_key || '').startsWith(REVIEW_PREFIX) || !(o.subject_refs && o.subject_refs.standing_review)) throw Object.assign(new Error('not a standing-authority review'), { code: 'not_found' });
  return o;
}
async function closeReview(supabase, o, { state, note, status, by = 'ai-team:amanda' }) {
  const sr = { ...o.subject_refs.standing_review, state, note: short(note, 1000), decided_at: new Date().toISOString(), decided_by: by };
  const now = new Date().toISOString();
  const patch = { subject_refs: { ...o.subject_refs, standing_review: sr }, status, updated_at: now, last_activity_at: now, ...(status === 'resolved' || status === 'closed' ? { closed_at: now, closed_reason: short(`${state}: ${note}`, 500), next_action: null } : { next_action: short(`Waiting on Ed: ${note}`, 500) }) };
  const up = await supabase.from('objectives').update(patch).eq('id', o.id).eq('status', o.status).select('id').maybeSingle();
  if (up.error) throw new Error(`review update: ${up.error.message}`);
  await supabase.from('objective_events').insert({ objective_id: o.id, actor: String(by).replace(/^ai-team:/, ''), kind: 'status_change', summary: short(`independent review ${state}: ${note}`, 2000) });
  return !!up.data;
}

/** Amanda clears a review: the work executes under the teammate's authority (every check re-run; only review flags are lifted). */
async function clearReview(supabase, objectiveId, { note, by = 'ai-team:amanda', ctx = {} } = {}) {
  if (String(note || '').trim().length < 20) throw Object.assign(new Error('a review note (what was checked, 20+ characters) is required'), { code: 'invalid_input' });
  const o = await loadReview(supabase, objectiveId);
  if (!['open', 'waiting_human'].includes(o.status)) throw Object.assign(new Error(`this review is ${o.status}`), { code: 'invalid_state' });
  const sr = o.subject_refs.standing_review;
  const out = await authorize({ supabase, persona: sr.persona, action_class: sr.action_class, community_id: sr.community_id, items: sr.items, evidence: sr.evidence || {}, reviewed: { by, note: short(note, 500), objective_id: o.id }, ctx });
  if (out.decision === 'execute' || out.results.every((r) => r.decision === 'execute')) await closeReview(supabase, o, { state: 'cleared', note, status: 'resolved', by });
  else if (out.escalation) out.escalated = await escalateReview(supabase, objectiveId, { note: `${note} Then: ${out.escalation.reasons.map((r) => r.text).join('; ')}`, escalation: out.escalation, by, ctx });
  return out;
}

/** Amanda escalates a review to Ed as ONE executive decision, through the module's Tessa request. */
async function escalateReview(supabase, objectiveId, { note, escalation = null, by = 'ai-team:amanda', ctx = {} } = {}) {
  if (String(note || '').trim().length < 20) throw Object.assign(new Error('say why it needs Ed (20+ characters)'), { code: 'invalid_input' });
  const o = await loadReview(supabase, objectiveId);
  const sr = o.subject_refs.standing_review;
  let esc = escalation;
  if (!esc) {
    const d = await authorize({ supabase, persona: sr.persona, action_class: sr.action_class, community_id: sr.community_id, items: sr.items, evidence: sr.evidence || {}, dryRun: true, ctx });
    esc = { standing: true, persona: sr.persona, action_class: sr.action_class, at: new Date().toISOString(), reasons: [{ code: 'independent_review', text: short(note, 500) }, ...(sr.reasons || [])], prepared: (await ADAPTERS[sr.action_class].prepare({ supabase, ...ctx }, sr.items)) };
    void d;
  }
  const sent = await escalate({ supabase, action_class: sr.action_class, escalation: esc, ctx });
  await closeReview(supabase, o, { state: 'escalated', note: `${note} (request ${sent && sent.id ? String(sent.id).slice(0, 8) : 'sent'})`, status: 'waiting_human', by });
  return { escalated: true, authorization_id: sent && sent.id };
}

/** Close a review whose work posted under the current authority because its only reason was retired by the owner. */
async function supersedeReview(supabase, objectiveId, { note, by = 'ai-team:kat' } = {}) {
  const o = await loadReview(supabase, objectiveId);
  if (!['open', 'waiting_human'].includes(o.status)) return false;
  return closeReview(supabase, o, { state: 'superseded', note, status: 'resolved', by });
}

/** Open independent reviews (Amanda's queue). */
async function listReviews(supabase, { limit = 50 } = {}) {
  const { data, error } = await supabase.from('objectives').select('id, title, status, next_action, community_id, created_at, last_activity_at, subject_refs').like('subject_key', `${REVIEW_PREFIX}%`).in('status', ['open', 'waiting_human']).order('created_at', { ascending: true }).limit(Math.min(200, limit));
  if (error) throw new Error(`reviews: ${error.message}`);
  return (data || []).map((o) => { const sr = (o.subject_refs || {}).standing_review || {}; return { objective_id: o.id, title: o.title, status: o.status, state: sr.state || 'open', persona: sr.persona, action_class: sr.action_class, community_id: o.community_id, reasons: sr.reasons || [], opened_at: o.created_at, last_activity_at: o.last_activity_at }; });
}

/**
 * The management report for Amanda (team status / briefing): volume executed under standing
 * authority per teammate, failures, open reviews, escalations to Ed and aging. Read only.
 */
async function managementReport(supabase, { days = 30, now = Date.now() } = {}) {
  const since = new Date(now - days * 864e5).toISOString();
  const out = { active: false, by_teammate: {}, open_reviews: [], escalations_waiting: [], oldest_review_days: null };
  const policy = await loadPolicy(supabase);
  out.active = policy.active;
  if (!policy.active) return out;
  const { data: ev, error } = await supabase.from('authorization_events').select('executed_by, event, action_type, result, occurred_at').eq('authority_kind', 'standing').in('event', ['executed', 'execution_failed']).gte('occurred_at', since).limit(5000);
  if (error) throw new Error(`standing events: ${error.message}`);
  for (const e of ev || []) {
    const k = String(e.executed_by || 'unknown').replace(/^ai-team:/, '');
    const s = (out.by_teammate[k] = out.by_teammate[k] || { executed: 0, failed: 0, amount_cents: 0, by_class: {} });
    if (e.event === 'executed') { s.executed++; s.amount_cents += Number((e.result && e.result.amount_cents) || 0); s.by_class[e.action_type] = (s.by_class[e.action_type] || 0) + 1; } else s.failed++;
  }
  out.open_reviews = await listReviews(supabase, { limit: 50 });
  if (out.open_reviews.length) out.oldest_review_days = Math.floor((now - Date.parse(out.open_reviews[0].opened_at)) / 864e5);
  const { data: wait, error: we } = await supabase.from('owner_authorizations').select('id, scope, subject, requested_at, expires_at').eq('status', 'requested').order('requested_at', { ascending: true }).limit(50);
  if (we) throw new Error(`waiting authorizations: ${we.message}`);
  out.escalations_waiting = (wait || []).map((a) => ({ id: a.id, scope: a.scope, subject: short(a.subject, 140), age_days: Math.floor((now - Date.parse(a.requested_at)) / 864e5) }));
  return out;
}

/**
 * After Kat prepares a run (the daily tick, interest corrections, the closing package, a staff request): post it
 * under her standing authority when the policy is active. Never throws into the caller.
 *   execute   posted under the authority
 *   review    Amanda's independent review queue (the run stays prepared)
 *   escalate  the run stays prepared in Kat's queue for the owner's in-app approval, and Amanda's queue lists it
 *             as an escalation for Ed: no automatic email (Ed 2026-11-28: exceptions only, through Amanda)
 *   refuse    the run stays prepared with the reasons (Kat refreshes it)
 *   not_active before migration 596: nothing changes
 */
async function afterPrepared(supabase, run, { action_class = null, evidence = {}, logger = console, ctx = {} } = {}) {
  try {
    if (!run || run.status !== 'prepared') return { decision: 'skipped', reason: run ? `run is ${run.status}` : 'no run' };
    const cls = action_class || RULES.PROCESS_CLASS[run.process];
    const out = await authorize({ supabase, persona: 'kat', action_class: cls, community_id: run.community_id, items: [{ run_id: run.id }], evidence, ctx });
    if (out.escalation) {
      const r = await openReview(supabase, { persona: 'kat', action_class: cls, community_id: run.community_id, items: [{ run_id: run.id }], evidence,
        reasons: [{ code: 'escalation_for_ed', text: 'needs the owner: it waits in Kat\'s queue for his in-app approval' }, ...out.escalation.reasons] });
      out.escalation_review = r;
    }
    if (!['execute', 'not_active'].includes(out.decision)) logger.warn(`[standing] run ${String(run.id).slice(0, 8)} ${run.process}: ${out.decision} (${(out.results[0] && out.results[0].reasons || []).map((r) => r.code).join(', ')})`);
    return out;
  } catch (e) {
    logger.error(`[standing] run ${String(run && run.id).slice(0, 8)} not posted under standing authority: ${e.message}`);
    return { decision: 'error', error: e.message };
  }
}

module.exports = { supersedeReview, bankMatchedTransfer, receivableNumbers, postedTodayUnits, interestGate, afterPrepared, authorize, escalate, assertRequestAllowed, loadPolicy, covers, runUnits, runAmounts, periodProblems, openReview, clearReview, escalateReview, listReviews, managementReport, ADAPTERS, REVIEW_PREFIX, centralDayStart, RULES };

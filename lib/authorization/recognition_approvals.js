// ============================================================================
// lib/authorization/recognition_approvals.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// Kat's standing authority to APPROVE a supported draft recognition schedule (prepaid amortization or
// deferred-revenue recognition): an accounting decision, not money movement. It approves through the
// existing transition only (recognition_schedules draft -> active with approved_by / approved_at; the
// migration 466 guard checks the transition, writes the 'approved' event, and at commit ties the months
// to the total). Unpaid vendor bill approval and payment authorization are NOT this class.
//
// scheduleChecks (PURE): every condition; any unmet one goes to Amanda's independent review.
//   1. evidence: a source document, a source journal entry, or a source invoice
//   2. the coverage period is stated (period_start .. period_end)
//   3. the monthly periods sum exactly to the total (and there is one per month of the term)
//   4. the balance and recognition accounts are active and valid for the schedule type
//   5. the amount equals the source (the invoice total, or the source entry's movement of the balance account)
//   6. the start month is not in a closed period
// A schedule that is not a draft is refused (nothing to approve).
// ============================================================================
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const usd = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const TYPES = { prepaid_expense: { balance: 'asset', recognition: 'expense', side: 'debit' }, deferred_revenue: { balance: 'liability', recognition: 'revenue', side: 'credit' } };

/**
 * PURE. facts = { schedule, periods: [{ period_month, scheduled_cents }], balance, recognition (chart_of_accounts rows),
 *   invoice (the source ap_invoice or null), sourceEntry: { status, balance_debit_cents, balance_credit_cents } | null, closed: [texts] }
 * -> { problems: [refusals], unmet: [review reasons] }
 */
function scheduleChecks(f = {}) {
  const s = f.schedule || {}; const problems = []; const unmet = [];
  if (s.status !== 'draft') problems.push(`the schedule is ${s.status || 'missing'}, not a draft`);
  const t = TYPES[s.schedule_type];
  if (!t) problems.push(`unknown schedule type ${s.schedule_type}`);
  const total = Number(s.recognize_amount_cents || 0);
  // 1) evidence
  const hasSource = !!(s.source_document_id || s.source_journal_entry_id || (s.source_type === 'ap_invoice' && s.source_id));
  if (!hasSource) unmet.push('no source document, source journal entry or source invoice on the schedule');
  // 2) coverage
  if (!s.period_start || !s.period_end) unmet.push('the coverage period (period start and end) is not stated');
  else if (String(s.period_end) < String(s.period_start)) unmet.push(`the coverage period ends ${s.period_end} before it starts ${s.period_start}`);
  // 3) the months
  const periods = f.periods || [];
  const sum = periods.reduce((a, p) => a + Number(p.scheduled_cents || 0), 0);
  if (!periods.length) unmet.push('the schedule has no monthly periods');
  else if (sum !== total) unmet.push(`the monthly periods sum to ${usd(sum)}, not the ${usd(total)} total`);
  if (periods.length && Number(s.term_months) && periods.length !== Number(s.term_months)) unmet.push(`${periods.length} monthly periods for a ${s.term_months}-month term`);
  if (periods.length && s.start_month && String(periods.map((p) => String(p.period_month).slice(0, 10)).sort()[0]) !== String(s.start_month).slice(0, 10)) unmet.push(`the first period is not the start month ${String(s.start_month).slice(0, 10)}`);
  // 4) accounts
  if (t) {
    const b = f.balance; const r = f.recognition;
    if (!b || b.community_id !== s.community_id) unmet.push('the balance account is not an account of this association');
    else { if (b.account_type !== t.balance) unmet.push(`the balance account ${b.account_number} is ${b.account_type}, not ${t.balance}`); if (b.is_active === false) unmet.push(`the balance account ${b.account_number} is inactive`); }
    if (!r || r.community_id !== s.community_id) unmet.push('the recognition account is not set or not an account of this association');
    else { if (r.account_type !== t.recognition) unmet.push(`the recognition account ${r.account_number} is ${r.account_type}, not ${t.recognition}`); if (r.is_active === false) unmet.push(`the recognition account ${r.account_number} is inactive`); }
  }
  // 5) the amount equals the source
  if (hasSource && t) {
    const matches = [];
    if (s.source_type === 'ap_invoice' && s.source_id) {
      const inv = f.invoice;
      if (!inv || inv.community_id !== s.community_id) unmet.push('the source invoice was not found in this association');
      else if (inv.status === 'voided') unmet.push('the source invoice is voided');
      else matches.push(Number(inv.total_cents) === total ? null : `the source invoice is ${usd(inv.total_cents)}, the schedule ${usd(total)}`);
    }
    if (s.source_journal_entry_id) {
      const e = f.sourceEntry;
      if (!e) unmet.push('the source journal entry was not found');
      else if (e.status !== 'posted') unmet.push(`the source journal entry is ${e.status}`);
      else { const moved = Number(t.side === 'debit' ? e.balance_debit_cents : e.balance_credit_cents) || 0; matches.push(moved === total ? null : `the source entry moves the balance account ${usd(moved)}, the schedule is ${usd(total)}`); }
    }
    if (!s.source_journal_entry_id && !(s.source_type === 'ap_invoice' && s.source_id)) unmet.push('the source is a document only: its amount cannot be matched to the schedule automatically');
    for (const m of matches) if (m) unmet.push(m);
  }
  // 6) the start month
  for (const c of f.closed || []) unmet.push(`the start month ${c}`);
  return { problems, unmet };
}

async function loadFacts(supabase, scheduleId) {
  const s = (await must(supabase.from('recognition_schedules').select('*').eq('id', scheduleId).limit(1), 'schedule'))[0];
  if (!s) return null;
  const periods = await must(supabase.from('recognition_schedule_periods').select('period_month, scheduled_cents').eq('schedule_id', s.id).order('period_month').limit(600), 'schedule periods');
  const acct = async (id) => (id ? (await must(supabase.from('chart_of_accounts').select('id, community_id, account_number, account_name, account_type, is_active').eq('id', id).limit(1), 'account'))[0] || null : null);
  const balance = await acct(s.balance_account_id); const recognition = await acct(s.recognition_account_id);
  const invoice = s.source_type === 'ap_invoice' && s.source_id ? (await must(supabase.from('ap_invoices').select('id, community_id, total_cents, status, vendor_invoice_number').eq('id', s.source_id).limit(1), 'source invoice'))[0] || null : null;
  let sourceEntry = null;
  if (s.source_journal_entry_id) {
    const je = (await must(supabase.from('journal_entries').select('id, status, reference').eq('id', s.source_journal_entry_id).limit(1), 'source entry'))[0];
    if (je) {
      const lines = s.balance_account_id ? await must(supabase.from('journal_entry_lines').select('debit_cents, credit_cents').eq('journal_entry_id', je.id).eq('account_id', s.balance_account_id).limit(200), 'source entry lines') : [];
      sourceEntry = { status: je.status, reference: je.reference, balance_debit_cents: lines.reduce((a, l) => a + Number(l.debit_cents || 0), 0), balance_credit_cents: lines.reduce((a, l) => a + Number(l.credit_cents || 0), 0) };
    }
  }
  const closed = await require('./standing').periodProblems(supabase, s.community_id, [String(s.start_month).slice(0, 10)]);
  return { schedule: s, periods, balance, recognition, invoice, sourceEntry, closed };
}

const ADAPTER = {
  async prepare(ctx, items) {
    const out = [];
    for (const it of items) {
      const id = typeof it === 'string' ? it : it.schedule_id;
      const f = await loadFacts(ctx.supabase, id);
      if (!f) { out.push({ target_id: id, community_id: null, problems: ['schedule not found'], units: [], amount_cents: 0, largest_cents: 0 }); continue; }
      const s = f.schedule; const c = scheduleChecks(f); const total = Number(s.recognize_amount_cents);
      out.push({ target_id: s.id, community_id: s.community_id, problems: c.problems, amount_cents: total, largest_cents: total,
        extra_flags: c.unmet.map((t) => ({ code: 'schedule_condition', route: 'review', text: t })),
        units: [{ id: s.id, cls: 'recognition_schedule_approve', amount_cents: total, entries: [], dates: [], manual: false,
          evidence: { explanation: `Approve ${s.schedule_type === 'prepaid_expense' ? 'amortization' : 'recognition'} schedule "${s.description}": ${usd(total)} over ${s.term_months} months from ${String(s.start_month).slice(0, 10)}, coverage ${s.period_start || '?'} to ${s.period_end || '?'}`,
            source: `schedule:${s.id}`, document_id: s.source_document_id || null, invoice_id: f.invoice ? f.invoice.id : null, journal_entry_id: s.source_journal_entry_id || null } }],
        // what was checked; the update re-asserts it so a draft edited after the check is not approved
        lock: { recognize_amount_cents: total, start_month: s.start_month, term_months: s.term_months, balance_account_id: s.balance_account_id, recognition_account_id: s.recognition_account_id } });
    }
    return out;
  },
  async execute(ctx, prepared, { authority, persona }) {
    const RULES = require('./standing_rules');
    const label = RULES.approverLabel(persona, authority);
    const L = prepared.lock;
    let q = ctx.supabase.from('recognition_schedules').update({ status: 'active', approved_by: label, approved_at: new Date().toISOString() }).eq('id', prepared.target_id).eq('status', 'draft')
      .eq('recognize_amount_cents', L.recognize_amount_cents).eq('start_month', L.start_month).eq('term_months', L.term_months).eq('balance_account_id', L.balance_account_id);
    q = L.recognition_account_id ? q.eq('recognition_account_id', L.recognition_account_id) : q.is('recognition_account_id', null);
    const rows = await must(q.select('id, status, approved_by'), 'approve schedule');
    if (!rows.length) return { ok: false, detail: 'the schedule changed or is no longer a draft; not approved' };
    return { ok: true, detail: `approved by ${label}`, result: { schedule_id: rows[0].id, status: rows[0].status, amount_cents: L.recognize_amount_cents } };
  },
  // No owner request path for a schedule approval: an escalated schedule stays a draft for the owner.
};

module.exports = { scheduleChecks, loadFacts, ADAPTER };

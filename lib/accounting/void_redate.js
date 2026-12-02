// ============================================================================
// lib/accounting/void_redate.js  (Ed 2026-12-02: controlled void-date correction)
// ----------------------------------------------------------------------------
// Ed: "I authorize building a controlled void-date correction capability for the 5870 issue. Preserve the original
// transaction history, approval requirements and audit trail. Verify the GL and homeowner ledger effects before and
// after."
//
// The problem: an entry voided in a LATER month than its own date (JE-2026-00425 dated 10/11, its reversal
// JE-2026-00969 dated 11/28). The original month keeps the voided amount (October 5870 shows a credit, the owner's
// October balance carries a charge that never applied) and the reversal month carries the opposite.
//
// The correction is APPEND-ONLY. Nothing posted is edited, re-dated or deleted. Kat prepares two journal-entry items
// for the owner's approval (lib/accounting/monthly_runs, process journal_entry, owner-approved in the queue):
//   A. dated the ORIGINAL's date: the exact reversal of the original (its GL lines reversed; owner-ledger activity
//      reversed as owner items through the engine), so the original month nets to zero, as the void rule intends;
//   B. dated the misdated REVERSAL's date: the exact reversal of that reversal, so the later month nets to zero.
// Net over both months: unchanged. History: the original, its void, the misdated reversal and both corrections stay in
// the ledger, linked (corrects_journal_entry_id -> journal_entry_corrections, migration 588) and citing the run.
// Refused when: the entry is not voided, the reversal does not reverse it, both are in the same month (nothing to
// correct), either month is closed or locked, a line touches a control account without owner detail, or the
// correction was already prepared or posted (item ids are idempotent, KATJE source references are unique, 640).
// ============================================================================
const day = (d) => String(d || '').slice(0, 10);
const ym = (d) => day(d).slice(0, 7);
const money = (c) => { const n = Number(c || 0) / 100; const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; };
const refuse = (code, message) => Object.assign(new Error(message), { code, refusal: true });

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

// Facts for one voided entry: the original, its reversal, both entries' lines (account, fund), the owner-ledger rows
// they wrote, and the status of both months. Small, keyed reads only.
async function loadFacts(supabase, { community_id, journal_entry_id }) {
  const [orig] = await must(supabase.from('journal_entries').select('id, community_id, reference, posting_date, status, void_reversal_je_id, description').eq('id', journal_entry_id).eq('community_id', community_id).limit(1), 'original entry');
  if (!orig) throw refuse('not_found', 'That entry is not in this association.');
  const [rev] = orig.void_reversal_je_id ? await must(supabase.from('journal_entries').select('id, reference, posting_date, status, reverses_je_id, description').eq('id', orig.void_reversal_je_id).eq('community_id', community_id).limit(1), 'reversal') : [];
  const lines = await must(supabase.from('journal_entry_lines').select('journal_entry_id, account_id, fund_id, debit_cents, credit_cents, property_id, memo').in('journal_entry_id', [orig.id, ...(rev ? [rev.id] : [])]), 'lines');
  const accIds = [...new Set(lines.map((l) => l.account_id))];
  const accts = accIds.length ? await must(supabase.from('chart_of_accounts').select('id, account_number').in('id', accIds), 'accounts') : [];
  const funds = await must(supabase.from('account_funds').select('id, fund_code').eq('community_id', community_id), 'funds');
  const A = new Map(accts.map((a) => [a.id, String(a.account_number)])); const F = new Map(funds.map((f) => [f.id, f.fund_code]));
  // Owner-ledger rows of both entries: linked by the subsidiary-ledger detail (migration 599), or directly.
  const jeIds = [orig.id, ...(rev ? [rev.id] : [])];
  const det = await must(supabase.from('gl_subledger_details').select('journal_entry_id, homeowner_transaction_id').eq('community_id', community_id).in('journal_entry_id', jeIds).not('homeowner_transaction_id', 'is', null), 'subledger details');
  const byTxn = new Map(det.map((d) => [d.homeowner_transaction_id, d.journal_entry_id]));
  const linked = byTxn.size ? await must(supabase.from('homeowner_transactions').select('id, property_id, tenure_id, transaction_date, amount_cents, charge_category, txn_type, description').in('id', [...byTxn.keys()]), 'owner ledger rows') : [];
  const direct = await must(supabase.from('homeowner_transactions').select('id, journal_entry_id, property_id, tenure_id, transaction_date, amount_cents, charge_category, txn_type, description').in('journal_entry_id', jeIds), 'owner ledger rows (direct)');
  const owner = [...linked.map((x) => ({ ...x, journal_entry_id: byTxn.get(x.id) })), ...direct.filter((x) => !byTxn.has(x.id))];
  const months = [...new Set([orig.posting_date, rev && rev.posting_date].filter(Boolean).map(day))];
  const periods = [];
  for (const d of months) periods.push(...await must(supabase.from('accounting_periods').select('period_start, period_end, status').eq('community_id', community_id).lte('period_start', d).gte('period_end', d).limit(1), 'period'));
  const ctl = await supabase.from('gl_control_accounts').select('position, chart_of_accounts(account_number)').eq('community_id', community_id).eq('subledger', 'homeowner');
  return {
    community_id, original: { ...orig, posting_date: day(orig.posting_date) }, reversal: rev ? { ...rev, posting_date: day(rev.posting_date) } : null,
    lines: lines.map((l) => ({ ...l, account_number: A.get(l.account_id), fund_code: F.get(l.fund_id) || null })),
    owner_rows: owner.map((o) => ({ ...o, transaction_date: day(o.transaction_date) })), periods: periods.map((p) => ({ ...p, period_start: day(p.period_start), period_end: day(p.period_end) })),
    control_accounts: new Set(((ctl.data) || []).map((c) => String((c.chart_of_accounts || {}).account_number)).filter(Boolean)),
  };
}

// PURE. The two correcting items (or a refusal), with the effects by month on each account and the owner ledger.
function plan(f) {
  const o = f.original, r = f.reversal;
  if (o.status !== 'voided' || !o.void_reversal_je_id) throw refuse('not_voided', `${o.reference} is ${o.status}, not a voided entry.`);
  if (!r || r.reverses_je_id !== o.id || r.status !== 'posted') throw refuse('reversal_mismatch', `The reversal of ${o.reference} is not a posted entry that reverses it.`);
  if (ym(o.posting_date) === ym(r.posting_date)) throw refuse('same_month', `${o.reference} and its reversal ${r.reference} are already in the same month; there is nothing to correct.`);
  for (const d of [o.posting_date, r.posting_date]) {
    const p = f.periods.find((x) => x.period_start <= d && x.period_end >= d);
    if (p && ['closed', 'locked'].includes(p.status)) throw refuse('period_closed', `The month of ${d} is ${p.status}; reopen it before correcting the void's date.`);
  }
  const build = (src, label, onDate, reverseOf) => {
    const srcLines = f.lines.filter((l) => l.journal_entry_id === src.id);
    const ownerRows = f.owner_rows.filter((x) => x.journal_entry_id === src.id);
    const lines = []; const owner_items = [];
    for (const l of srcLines) {
      const isCtl = f.control_accounts.has(l.account_number) || l.account_number === '1300';
      if (isCtl) {
        // A control-account line is owner activity: reversed through the engine as an owner item, never a direct line.
        const rows = ownerRows.filter((x) => x.property_id === l.property_id);
        if (!rows.length) throw refuse('no_owner_detail', `${src.reference} line on ${l.account_number} has no owner-ledger row; it cannot be corrected by this path.`);
        for (const x of rows) owner_items.push({ property_id: x.property_id, tenure_id: x.tenure_id || null, amount_cents: -Number(x.amount_cents), charge_category: x.charge_category || 'adjustment', txn_type: Number(x.amount_cents) > 0 ? 'adjustment' : 'charge',
          description: `${label}: reverses ${src.reference} owner activity ${money(x.amount_cents)} (${x.description || ''})`.slice(0, 200) });
        continue;
      }
      lines.push({ account_number: l.account_number, fund_code: l.fund_code, debit_cents: Number(l.credit_cents || 0), credit_cents: Number(l.debit_cents || 0), memo: `${label}: reverses ${src.reference}` });
    }
    // Owner items must match the control lines they replace (one row per control line amount).
    const ctlNet = srcLines.filter((l) => f.control_accounts.has(l.account_number) || l.account_number === '1300').reduce((t, l) => t + Number(l.debit_cents || 0) - Number(l.credit_cents || 0), 0);
    const ownNet = ownerRows.reduce((t, x) => t + Number(x.amount_cents), 0);
    if (ctlNet !== ownNet) throw refuse('owner_mismatch', `${src.reference}: the control lines (${money(ctlNet)}) and the owner-ledger rows (${money(ownNet)}) do not agree.`);
    return {
      // The correction log links an entry to a POSTED entry it corrects: the misdated reversal. The voided original is
      // cited in the evidence (the engine only links posted entries).
      id: `VOIDREDATE:${o.reference}:${reverseOf}`, posting_date: onDate, ...(src.status === 'posted' ? { corrects_journal_entry_id: src.id } : {}), corrects_reference: src.reference,
      label: `${label} (${money(srcLines.reduce((t, l) => t + Number(l.debit_cents || 0), 0))})`,
      description: `${label}: ${src.reference} reversed on ${onDate}. Append-only correction of a void dated in a later month than the entry it voids (${o.reference} ${o.posting_date}, voided by ${r.reference} ${r.posting_date}).`,
      lines, ...(owner_items.length ? { owner_items } : {}),
      evidence: { basis: `${o.reference} (${o.posting_date}) was voided by ${r.reference} dated ${r.posting_date}, a later month. The void rule dates the reversal on the original's date so the pair nets in that month. This correction reverses ${src.reference} on ${onDate}; nothing posted is changed.`, original: o.reference, misdated_reversal: r.reference },
    };
  };
  const items = [
    build(o, `Void dated to the original's month`, o.posting_date, 'original'),
    build(r, `Cancels the later-month reversal`, r.posting_date, 'reversal'),
  ];
  // Effects by month (GL account/fund and owner), before -> after.
  const eff = {};
  const add = (k, m, v) => { eff[k] = eff[k] || {}; eff[k][m] = (eff[k][m] || 0) + v; };
  for (const l of f.lines) add(`${l.account_number}/${l.fund_code}`, ym(l.journal_entry_id === o.id ? o.posting_date : r.posting_date), Number(l.debit_cents || 0) - Number(l.credit_cents || 0));
  const before = JSON.parse(JSON.stringify(eff));
  for (const it of items) {
    for (const l of it.lines) add(`${l.account_number}/${l.fund_code}`, ym(it.posting_date), l.debit_cents - l.credit_cents);
    const srcId = it.corrects_reference === o.reference ? o.id : r.id;
    const ctl = f.lines.find((l) => l.journal_entry_id === srcId && (f.control_accounts.has(l.account_number) || l.account_number === '1300'));
    for (const x of it.owner_items || []) add(`${ctl ? ctl.account_number : '1300'}/${ctl ? ctl.fund_code : 'OPR'}`, ym(it.posting_date), x.amount_cents);
  }
  const ownerBefore = {}; for (const x of f.owner_rows) ownerBefore[ym(x.transaction_date)] = (ownerBefore[ym(x.transaction_date)] || 0) + Number(x.amount_cents);
  const ownerAfter = { ...ownerBefore }; for (const it of items) for (const x of it.owner_items || []) ownerAfter[ym(it.posting_date)] = (ownerAfter[ym(it.posting_date)] || 0) + x.amount_cents;
  return { items, effects: { gl_before: before, gl_after: eff, owner_before: ownerBefore, owner_after: ownerAfter } };
}

// Kat prepares the correction for the owner's approval (never posts). `by` is the provenance of who asked.
async function prepare(supabase, { community_id, journal_entry_id, by }) {
  const f = await loadFacts(supabase, { community_id, journal_entry_id });
  const p = plan(f);
  const MR = require('./monthly_runs');
  const r = await MR.prepare(supabase, { community_id, process: 'journal_entry', period_month: `${ym(f.original.posting_date)}-01`, actor: `${MR.KAT} (void date correction)`, items: p.items, by });
  return { run: r.run ? { id: r.run.id, status: r.run.status, exceptions: r.run.exceptions } : null, existing: !!r.existing, failed: r.failed || false, error: r.error || null, effects: p.effects };
}

module.exports = { loadFacts, plan, prepare };

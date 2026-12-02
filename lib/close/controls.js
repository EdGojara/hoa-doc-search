// ============================================================================
// lib/close/controls.js  (Ed 2026-10-09: month-end close, PR A)
// ----------------------------------------------------------------------------
// The month-end checklist, as pure functions of facts gathered from the books
// (lib/close/gather.js). No database, no AI, no clock: the same facts always give
// the same PASS / WARNING / BLOCK. Amanda or Kat may explain a result later; they
// never decide one.
//
// Every control returns:
//   { code, group, label, status: 'PASS'|'WARNING'|'BLOCK', amount_cents, count,
//     explanation, drill: {label, href} | null, action, evidence, evidence_hash }
// evidence_hash fingerprints what the control saw, so an owner override binds to
// exactly that evidence: if the numbers change, the override no longer applies.
//
// Rules Ed set (2026-10-09):
//   * Bank tolerance is exactly $0.00. Timing or rounding differences must be
//     explicit reconciling items, never tolerance.
//   * A balanced ledger is not enough: required source activity must be complete
//     through period end (Data Completeness). Missing required source = BLOCK.
//   * Variance is a warning, never a blocker (budget controls arrive in PR A2).
//   * A disclosed conversion reconciling item is a WARNING; an accounting error is
//     a BLOCK.
// ============================================================================
const crypto = require('crypto');
const { analyzeRecurringExpenses } = require('./recurring_expense');

const ENGINE_VERSION = 'close-c.7';   // b: Kat's cutoff review (CUT-*, IF-01), Ed 2026-10-12; c: recurring expense completeness (EXP-01/02), Ed 2026-11-28; c.2: pre-cutover scope, EXP-01 corrections + vendor accounts, DATA-03 as-of backing (Ed 2026-11-29); c.3: DATA-01 checks native homeowner charge and receipt completeness (Ed 2026-11-30); c.4: AP-05 a voided bill with a live AP posting (Ed 2026-11-30); c.5: AP-06 payment controls (Ed 2026-12-01); c.6: FS-01..07 Kat's financial statement review (Ed 2026-12-01); c.7: FS-04 accrues a recurring monthly expense missing from the month (Ed 2026-12-01)
const STALE_CHECK_DAYS = 90;

const PASS = 'PASS'; const WARNING = 'WARNING'; const BLOCK = 'BLOCK';

function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const hash = (o) => crypto.createHash('sha256').update(stable(o)).digest('hex').slice(0, 32);

const $ = (c) => {
  const n = Number(c || 0) / 100;
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0 ? `($${s})` : `$${s}`;
};
const monthLabel = (iso) => new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayLabel = (iso) => new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const daysBetween = (a, b) => Math.round((Date.parse(`${String(b).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(a).slice(0, 10)}T00:00:00Z`)) / 86400000);
const sum = (rows, k) => rows.reduce((s, r) => s + Number(r[k] || 0), 0);

function control(code, group, label, status, { amount_cents = null, count = null, explanation, drill = null, action = null, evidence = {} }) {
  if (![PASS, WARNING, BLOCK].includes(status)) throw new Error(`bad status ${status}`);
  return { code, group, label, status, amount_cents, count, explanation, drill, action: status === PASS ? null : action, evidence,
    evidence_hash: hash({ code, status, amount_cents, count, evidence }) };
}

function links(cid, periodEnd) {
  const base = `/accounting.html?community_id=${encodeURIComponent(cid)}`;
  return {
    trial: { label: 'Trial Balance', href: `${base}&view=trial` },
    je: { label: 'Journal Entries', href: `${base}&view=je` },
    periods: { label: 'Periods', href: `${base}&view=periods` },
    bankrec: { label: 'Bank Reconciliation', href: `${base}&view=bankrec` },
    ar: { label: 'AR Aging', href: `${base}&view=ar` },
    ap: { label: 'AP Aging', href: `${base}&view=ap` },
    bills: { label: 'Bills', href: `/ap-invoices.html?community_id=${encodeURIComponent(cid)}` },
    tieout: { label: 'Tie-Out', href: `${base}&view=tieout` },
    owners: { label: 'Homeowner accounts', href: `${base}&view=owners` },
    periodEnd,
  };
}

// --------------------------------------------------------------------- GL
function glControls(f, L) {
  const out = [];
  const thr = Number(f.through_debits_cents) - Number(f.through_credits_cents);
  const per = Number(f.period_debits_cents) - Number(f.period_credits_cents);
  out.push(control('GL-01', 'General ledger', 'Debits equal credits', thr === 0 && per === 0 ? PASS : BLOCK, {
    amount_cents: thr || per,
    explanation: thr === 0 && per === 0
      ? `Through ${dayLabel(f.period_end)} the ledger's ${Number(f.counted_lines).toLocaleString('en-US')} counted lines balance: debits ${$(f.through_debits_cents)} = credits ${$(f.through_credits_cents)}.`
      : `The ledger does not balance: through ${dayLabel(f.period_end)} debits ${$(f.through_debits_cents)} vs credits ${$(f.through_credits_cents)} (difference ${$(thr)}); within the month the difference is ${$(per)}.`,
    drill: L.trial, action: 'Find the entry whose lines do not balance (see GL-02) and correct it; a ledger that does not balance cannot close.',
    evidence: { through_debits_cents: f.through_debits_cents, through_credits_cents: f.through_credits_cents, period_debits_cents: f.period_debits_cents, period_credits_cents: f.period_credits_cents },
  }));
  const broken = f.broken_entries || [];
  out.push(control('GL-02', 'General ledger', 'No broken journal entries', broken.length ? BLOCK : PASS, {
    count: broken.length,
    explanation: broken.length
      ? `${broken.length} posted ${broken.length === 1 ? 'entry does' : 'entries do'} not match ${broken.length === 1 ? 'its' : 'their'} own lines: ${broken.slice(0, 6).map((b) => `${b.reference} (${b.posting_date}, ${b.problem === 'no_lines' ? `no lines; header ${$(b.header_debits_cents)}` : b.problem === 'lines_unbalanced' ? `lines debit ${$(b.line_debits_cents)} vs credit ${$(b.line_credits_cents)}` : `header ${$(b.header_debits_cents)} vs lines ${$(b.line_debits_cents)}`})`).join('; ')}${broken.length > 6 ? `; and ${broken.length - 6} more` : ''}.`
      : 'Every counted entry through period end has lines, its lines balance, and they equal its header.',
    drill: L.je, action: 'Restore or correct the entry so its lines match what was posted. Never delete an entry\'s lines to change the books; reverse it instead.',
    evidence: { entries: broken.map((b) => ({ ref: b.reference, d: b.posting_date, p: b.problem, h: b.header_debits_cents, l: b.line_debits_cents })) },
  }));
  const drafts = f.draft_entries || [];
  out.push(control('GL-03', 'General ledger', 'No unposted entries dated in the month', drafts.length ? BLOCK : PASS, {
    count: drafts.length, amount_cents: sum(drafts, 'amount_cents'),
    explanation: drafts.length ? `${drafts.length} draft ${drafts.length === 1 ? 'entry is' : 'entries are'} dated in ${monthLabel(f.period_end)}: ${drafts.slice(0, 6).map((d) => `${d.reference} ${$(d.amount_cents)}`).join('; ')}.` : `No draft entries are dated in ${monthLabel(f.period_end)}.`,
    drill: L.je, action: 'Post or delete each draft so the month holds only final entries.',
    evidence: { drafts: drafts.map((d) => d.reference) },
  }));
  const dates = f.invalid_dates || [];
  out.push(control('GL-04', 'General ledger', 'Valid posting dates', dates.length ? BLOCK : PASS, {
    count: dates.length,
    explanation: dates.length ? `${dates.length} ${dates.length === 1 ? 'entry is' : 'entries are'} filed under a period that does not contain ${dates.length === 1 ? 'its' : 'their'} posting date: ${dates.slice(0, 6).map((d) => `${d.reference} (${d.posting_date}, ${d.problem.replace(/_/g, ' ')})`).join('; ')}.` : 'Every entry dated in the month is filed under the period that contains its date.',
    drill: L.je, action: 'Correct the entry so its posting date and period agree.',
    evidence: { entries: dates.map((d) => ({ ref: d.reference, d: d.posting_date, p: d.problem })) },
  }));
  const back = f.backdated_into_closed || [];
  out.push(control('GL-05', 'General ledger', 'Nothing recorded into a closed month after it closed', back.length ? BLOCK : PASS, {
    count: back.length,
    explanation: back.length ? `${back.length} ${back.length === 1 ? 'entry was' : 'entries were'} recorded after the month ${back.length === 1 ? 'it is' : 'they are'} dated in had closed: ${back.slice(0, 6).map((b) => `${b.reference} (${b.posting_date}, recorded ${String(b.created_at).slice(0, 10)})`).join('; ')}.` : 'No entry dated in a closed month was recorded after that month closed.',
    drill: L.periods, action: 'Reverse the entry and re-post it in an open month, or reopen the closed month with a reason.',
    evidence: { entries: back.map((b) => b.reference) },
  }));
  const funds = f.unbalanced_funds || [];
  out.push(control('GL-06', 'General ledger', 'Every fund balances', funds.length ? BLOCK : PASS, {
    count: funds.length, amount_cents: sum(funds, 'difference_cents'),
    explanation: funds.length ? `Debits and credits differ within ${funds.length === 1 ? 'one fund' : `${funds.length} funds`}: ${funds.map((x) => `${x.fund_code || 'no fund'} ${$(x.difference_cents)}`).join('; ')}.` : 'Operating, reserve and every other fund balance independently through period end.',
    drill: L.trial, action: 'Find the entry posted to one fund without its interfund bridge and correct it.',
    evidence: { funds: funds.map((x) => ({ f: x.fund_code, d: x.difference_cents })) },
  }));
  const vnr = f.voided_without_reversal || [];
  if (vnr.length) {
    out.push(control('GL-07', 'General ledger', 'Voided entries carry their reversal', WARNING, {
      count: vnr.length, amount_cents: sum(vnr, 'amount_cents'),
      explanation: `${vnr.length} voided ${vnr.length === 1 ? 'entry has' : 'entries have'} no reversal recorded, so ${vnr.length === 1 ? 'it is' : 'they are'} excluded from the books: ${vnr.slice(0, 6).map((v) => `${v.reference} ${$(v.amount_cents)}`).join('; ')}.`,
      drill: L.je, action: 'Confirm each was never meant to count; otherwise post its reversal properly.',
      evidence: { entries: vnr.map((v) => v.reference) },
    }));
  }
  return out;
}

// --------------------------------------------------------------------- Cash
function cashControls(bank, f, L) {
  const out = [];
  const accts = (bank.accounts || []).filter((a) => a.is_active !== false);
  const recFor = (a) => (bank.recs || []).filter((r) => r.bank_account_id === a.id && r.status !== 'voided'
    && String(r.period_end) >= String(f.period_start) && String(r.period_end) <= String(f.period_end))
    .sort((x, y) => String(y.period_end).localeCompare(String(x.period_end)) || String(y.updated_at || '').localeCompare(String(x.updated_at || '')))[0] || null;

  const notDone = []; const done = [];
  for (const a of accts) {
    const r = recFor(a);
    if (!r) notDone.push({ account: a.account_nickname, gl: a.gl_account_number, problem: 'no reconciliation for the month' });
    else if (r.standing ? r.standing !== 'reconciled' : r.status !== 'reconciled') notDone.push({ account: a.account_nickname, gl: a.gl_account_number, problem: r.standing ? `${String(r.standing_label || r.standing).toLowerCase()}: ${(r.standing_reasons || []).join('; ')}` : `reconciliation is ${String(r.status).replace(/_/g, ' ')}` });
    else if (r.difference_cents == null || Number(r.difference_cents) !== 0) notDone.push({ account: a.account_nickname, gl: a.gl_account_number, problem: `unreconciled difference ${$(r.difference_cents)}` });
    else done.push({ a, r });
  }
  // PASS only on the standing 'reconciled' (rec_standing), which applies the completion standard
  // (Ed 2026-11-28): a $0.00 difference with unrecorded bank activity, GL entries to correct,
  // undocumented adjustments, fictitious outstanding items or uninvestigated stale items is
  // "balances, not reconciled" and blocks the close.
  out.push(control('CASH-01', 'Cash', 'Every bank and investment account reconciled to $0.00', !accts.length ? WARNING : notDone.length ? BLOCK : PASS, {
    count: notDone.length,
    explanation: !accts.length ? 'No bank or investment accounts are set up for this community, so no reconciliation can be checked.'
      : notDone.length ? `${notDone.length} of ${accts.length} accounts are not reconciled through ${dayLabel(f.period_end)} with a $0.00 difference: ${notDone.map((n) => `${n.account} (${n.problem})`).join('; ')}.`
        : `All ${accts.length} accounts are reconciled for ${monthLabel(f.period_end)} with a $0.00 unreconciled difference.`,
    drill: L.bankrec, action: 'Complete the reconciliation. A timing or rounding difference becomes an explicit reconciling item; tolerance is $0.00.',
    evidence: { accounts: accts.map((a) => { const r = recFor(a); return { a: a.id, r: r && r.id, s: r && r.status, d: r && r.difference_cents }; }) },
  }));

  // Book balance ties GL: the reconciled book balance per GL account equals the GL
  // balance at period end (accounts sharing a GL account are summed and flagged).
  const byGl = {};
  for (const { a, r } of done) { const k = a.gl_account_number || '?'; (byGl[k] = byGl[k] || []).push({ a, r }); }
  const ties = []; const shared = [];
  for (const [gl, rows] of Object.entries(byGl)) {
    const book = rows.reduce((s, x) => s + Number(x.r.gl_ending_balance_cents || 0), 0);
    const glBal = (bank.gl_balances || {})[gl];
    ties.push({ gl, book, gl_cents: glBal == null ? null : glBal, diff: glBal == null ? null : book - glBal });
    if (rows.length > 1) shared.push({ gl, accounts: rows.map((x) => x.a.account_nickname) });
  }
  const off = ties.filter((t) => t.diff !== 0);
  out.push(control('CASH-02', 'Cash', 'Reconciled book balance ties the GL', !done.length ? (accts.length ? BLOCK : WARNING) : off.length ? BLOCK : PASS, {
    count: off.length, amount_cents: off.reduce((s, t) => s + (t.diff || 0), 0),
    explanation: !done.length ? 'No completed reconciliation to tie to the GL yet (see CASH-01).'
      : off.length ? `The reconciled book balance differs from the GL at ${dayLabel(f.period_end)}: ${off.map((t) => `${t.gl} book ${$(t.book)} vs GL ${t.gl_cents == null ? 'no such GL account' : $(t.gl_cents)}`).join('; ')}.`
        : `Each reconciled book balance equals its GL cash account at ${dayLabel(f.period_end)}.`,
    drill: L.tieout, action: 'Find the GL entry dated after the reconciliation was prepared, or the cash entry missing from the GL, and correct it.',
    evidence: { ties },
  }));
  if (shared.length) {
    out.push(control('CASH-03', 'Cash', 'Each physical account has its own GL cash account', WARNING, {
      count: shared.length,
      explanation: `${shared.map((s) => `${s.accounts.join(' and ')} both reconcile against GL ${s.gl}`).join('; ')}. They may roll up together on the statements, but each needs its own GL account for reconciliation.`,
      drill: L.bankrec, action: 'Give each physical account its own GL cash account (proposed reclass and opening balance shown before anything posts).',
      evidence: { shared },
    }));
  }

  // Reconciling items: listed; stale checks and unusual items are warnings.
  const items = (bank.rec_items || []).filter((i) => done.some((x) => x.r.id === i.reconciliation_id));
  const oc = items.filter((i) => i.category === 'outstanding_check');
  const dit = items.filter((i) => i.category === 'deposit_in_transit');
  const stale = oc.filter((i) => i.date_ref && daysBetween(i.date_ref, f.period_end) > STALE_CHECK_DAYS);
  const unusual = items.filter((i) => ['bank_only', 'gl_only', 'manual_adjustment'].includes(i.category));
  const warn = stale.length || unusual.length;
  out.push(control('CASH-04', 'Cash', 'Reconciling items listed; none stale or unusual', warn ? WARNING : PASS, {
    count: oc.length + dit.length + unusual.length, amount_cents: sum(oc, 'amount_cents') + sum(dit, 'amount_cents') + sum(unusual, 'amount_cents'),
    explanation: `${oc.length} outstanding ${oc.length === 1 ? 'check' : 'checks'} (${$(sum(oc, 'amount_cents'))}), ${dit.length} ${dit.length === 1 ? 'deposit' : 'deposits'} in transit (${$(sum(dit, 'amount_cents'))})`
      + `${unusual.length ? `, ${unusual.length} other reconciling ${unusual.length === 1 ? 'item' : 'items'} (${$(sum(unusual, 'amount_cents'))})` : ''}.`
      + `${stale.length ? ` ${stale.length} outstanding ${stale.length === 1 ? 'check is' : 'checks are'} more than ${STALE_CHECK_DAYS} days old: ${stale.slice(0, 5).map((s) => `#${s.check_number || '?'} ${$(s.amount_cents)} (${s.date_ref})`).join('; ')}.` : ''}`,
    drill: L.bankrec, action: 'Follow up stale checks (void and reissue, or escheat) and document each bank-only, GL-only or manual item.',
    evidence: { oc: oc.map((i) => [i.check_number, i.amount_cents, i.date_ref]), dit: dit.map((i) => [i.amount_cents, i.date_ref]), unusual: unusual.map((i) => [i.category, i.amount_cents]) },
  }));
  return out;
}

// --------------------------------------------------------------------- AR
function arControls(ar, L) {
  const out = [];
  if (!ar || ar.error) {
    out.push(control('AR-01', 'Homeowners', 'GL 1300 ties owner receivables', BLOCK, {
      explanation: `The AR aging could not be computed${ar && ar.error ? `: ${ar.error}` : ''}.`, drill: L.ar, action: 'Open the AR aging and resolve the error.', evidence: { error: ar && ar.error },
    }));
    return out;
  }
  if (ar.invariant) return arInvariantControls(ar, L);
  const r = ar.reconciliation || {};
  const tied = r.tied === true && r.difference_cents === 0;
  out.push(control('AR-01', 'Homeowners', 'GL 1300 ties owner receivables', tied ? PASS : BLOCK, {
    amount_cents: r.difference_cents,
    explanation: tied ? `Owner receivables tie GL 1300 at ${dayLabel(ar.as_of)}: ${$(r.gl_ar_cents)}. (The aging shows each owner's net position, ${$(ar.aging_total_cents)}; owners in credit are listed separately and their credits sit in 2400.)`
      : r.gl_ar_cents == null ? 'This community has no GL 1300 account, so the owner receivables cannot be tied.'
        : `The owner-level receivables do not tie GL 1300 at ${dayLabel(ar.as_of)}: difference ${$(r.difference_cents)} (GL 1300 ${$(r.gl_ar_cents)}).`,
    drill: L.ar, action: 'Use the aging’s "Ties to the general ledger" card to find the owner rows or GL entries that differ. Do not post to make it tie.',
    evidence: { gl: r.gl_ar_cents, diff: r.difference_cents, aging: ar.aging_total_cents, matches: r.aging_matches_ledger },
  }));
  // Owner credits: current owners in credit + former owners' credits = GL 2400 + 2410.
  const p = r.prepaid || null;
  if (!p) {
    out.push(control('AR-02', 'Homeowners', 'Owner credits tie GL 2400 / 2410', PASS, {
      explanation: 'No owner credit detail to tie (native receivables: credits are held as unapplied payments).', evidence: { p: null } }));
  } else {
    const detail = Number(p.subledger_cents || 0) + Number(ar.former_credit_cents || 0);
    const glc = p.gl_cents == null && ar.gl_2410_cents == null ? null : Number(p.gl_cents || 0) + Number(ar.gl_2410_cents || 0);
    const diff = glc == null ? null : detail - glc;
    out.push(control('AR-02', 'Homeowners', 'Owner credits tie GL 2400 / 2410', diff === 0 ? PASS : BLOCK, {
      amount_cents: diff,
      explanation: `Current owners' credits ${$(p.subledger_cents)} + former owners' credits ${$(ar.former_credit_cents || 0)} (${ar.former_credit_count || 0}) = ${$(detail)}; `
        + `GL 2400 ${$(p.gl_cents)}${ar.gl_2410_cents != null ? ` + 2410 ${$(ar.gl_2410_cents)}` : ''} = ${glc == null ? 'n/a' : $(glc)}. ${diff === 0 ? 'Tied.' : `Difference ${$(diff)}.`}`,
      drill: L.ar, action: 'Find the owner credit rows or the 2400 / 2410 entries that differ (the former-owner list is on the AR aging).',
      evidence: { cur: p.subledger_cents, former: ar.former_credit_cents || 0, g2400: p.gl_cents, g2410: ar.gl_2410_cents, diff },
    }));
  }
  const credits = r.owners_in_credit || [];
  out.push(control('AR-03', 'Homeowners', 'Owner credit balances shown separately', PASS, {
    count: credits.length, amount_cents: credits.reduce((s, o) => s + Number(o.net_cents || o.cents || 0), 0),
    explanation: credits.length ? `${credits.length} ${credits.length === 1 ? 'owner is' : 'owners are'} in credit; they are listed separately, not netted silently against receivables.` : 'No owner is in credit.',
    drill: L.ar, evidence: { n: credits.length },
  }));
  return out;
}

// The dated subsidiary-ledger invariant (lib/accounting/subledger_control): AR and prepaid reconciled
// SEPARATELY, former owners, and the transaction-level detail. Any difference is a BLOCK; the action never
// says to post a balancing entry.
function arInvariantControls(ar, L) {
  const r = ar.invariant; const out = [];
  const tie = (code, title, c, what) => {
    if (!c || !c.accounts.length) return;
    out.push(control(code, 'Homeowners', title, c.ties ? PASS : BLOCK, {
      amount_cents: c.difference_cents,
      explanation: c.ties ? `GL ${c.accounts.join(' + ')} ${$(c.gl_cents)} equals ${what} at ${dayLabel(r.as_of)}.`
        : `GL ${c.accounts.join(' + ')} ${$(c.gl_cents)} vs ${what} ${$(c.subledger_cents)} at ${dayLabel(r.as_of)}: difference ${$(c.difference_cents)}.`,
      drill: L.ar, action: 'Find the owner rows or entries that differ (Kat\'s subsidiary-ledger integrity report names them). Correct them through the subsidiary ledger; do not post a balancing entry.',
      evidence: { gl: c.gl_cents, sub: c.subledger_cents, diff: c.difference_cents },
    }));
  };
  tie('AR-01', 'GL receivable ties owners\' debit positions', r.ar, 'the sum of owners\' debit positions');
  tie('AR-02', 'GL prepaid ties owners\' credit positions', r.prepaid, 'the sum of owners\' credit positions');
  tie('AR-04', 'Former-owner accounts tie ended tenures', r.former, 'former owners\' positions');
  const credits = r.owners_in_credit || [];
  out.push(control('AR-03', 'Homeowners', 'Owner credit balances shown separately', PASS, {
    count: credits.length, amount_cents: credits.reduce((t, o) => t + Number(o.cents || 0), 0),
    explanation: credits.length ? `${credits.length} ${credits.length === 1 ? 'owner is' : 'owners are'} in credit; their credits are prepaid, not netted against receivables.` : 'No owner is in credit.',
    drill: L.ar, evidence: { n: credits.length },
  }));
  const tx = !r.unsupported_lines.length && !r.classification_moves.length && !r.owner_exceptions.some((e) => e.owner_difference_cents);
  out.push(control('AR-05', 'Homeowners', 'Every control line carries its subsidiary detail', tx ? PASS : BLOCK, {
    count: r.unsupported_lines.length + r.classification_moves.length,
    amount_cents: r.unsupported_cents,
    explanation: tx ? 'Every homeowner control-account line is supported by owner detail, and every owner sits in the right position.' : ar.summary,
    drill: L.ar, action: 'Correct each named item through the subsidiary ledger (Kat prepares it); never with a balancing entry.',
    evidence: { unsupported: r.unsupported_lines.slice(0, 20).map((u) => [u.reference, u.position, u.unsupported_cents]), moves: r.classification_moves.length },
  }));
  return out;
}

// --------------------------------------------------------------------- AP
function apControls(ap, L) {
  const out = [];
  const open = sum(ap.open_rows || [], 'balance_cents');
  const gl = ap.gl_ap_cents;   // credit-normal: positive = payable
  const diff = gl == null ? null : open - gl;
  out.push(control('AP-01', 'Bills (AP)', `GL ${ap.ap_account_number || '2000'} ties open AP invoices`, gl != null && diff === 0 ? PASS : BLOCK, {
    amount_cents: diff, count: (ap.open_rows || []).length,
    explanation: gl == null ? 'This community has no AP GL account, so open invoices cannot be tied.'
      : diff === 0 ? `${(ap.open_rows || []).length} open ${(ap.open_rows || []).length === 1 ? 'invoice' : 'invoices'} total ${$(open)}, equal to GL ${ap.ap_account_number} at period end.`
        : `Open invoices total ${$(open)} but GL ${ap.ap_account_number} is ${$(gl)} at period end: difference ${$(diff)}.`,
    drill: L.ap, action: 'Find the invoice whose accrual or payment entry is missing, duplicated or dated differently. Do not post to make it tie.',
    evidence: { open, gl, diff, n: (ap.open_rows || []).length },
  }));
  const held = ap.held || [];
  out.push(control('AP-02', 'Bills (AP)', 'Held and exception invoices identified', held.length ? WARNING : PASS, {
    count: held.length, amount_cents: sum(held, 'total_cents'),
    explanation: held.length ? `${held.length} ${held.length === 1 ? 'invoice is' : 'invoices are'} on hold, disputed or flagged for review: ${held.slice(0, 6).map((h) => `${h.vendor || 'vendor'} #${h.vendor_invoice_number || '?'} ${$(h.total_cents)} (${String(h.status).replace(/_/g, ' ')})`).join('; ')}.` : 'No invoice is on hold, disputed or flagged for review.',
    drill: L.bills, action: 'Resolve or document each before the month is presented as final.',
    evidence: { held: held.map((h) => [h.id, h.status, h.total_cents]) },
  }));
  // AP-05 (Ed 2026-11-30): a VOIDED bill whose posting entry is still live. The GL carries the payable, the open
  // bills do not, and nobody can approve or pay it (how a re-code left three bills on 11/30). Kat investigates each;
  // Amanda monitors to resolution; never repaired automatically.
  if (Array.isArray(ap.voided_live)) {
    const v = ap.voided_live;
    // A bill with an open amount is a real break (the GL carries a payable the open bills do not): BLOCK. A fully
    // paid bill closed out records-only (605: its accrual and payment both live, netting to zero) carries no
    // payable: listed for Kat as a WARNING, never a block.
    const open = v.filter((b) => Number(b.open_cents || 0) !== 0);
    const describe = (b) => `${b.vendor || 'vendor'} #${b.vendor_invoice_number || '?'} ${$(b.total_cents)} (${b.posting_reference}${b.cause === 're_code' ? ', voided by a re-code' : ''}${Number(b.open_cents || 0) === 0 ? ', paid: no open payable' : ''})`;
    out.push(control('AP-05', 'Bills (AP)', 'No voided bill has a live AP posting', open.length ? BLOCK : v.length ? WARNING : PASS, {
      count: v.length, amount_cents: v.length ? sum(open, 'open_cents') : null,
      explanation: !v.length ? 'No voided bill has a live accrual.'
        : `${v.length} voided ${v.length === 1 ? 'bill has' : 'bills have'} a live accrual still on the books${open.length ? ` (the general ledger carries ${$(sum(open, 'open_cents'))} the open bills do not)` : ' (none with an open payable)'}: ${v.slice(0, 6).map(describe).join('; ')}${v.length > 6 ? `; and ${v.length - 6} more` : ''}.`,
      drill: L.bills, action: 'Kat investigates each bill and Amanda monitors it to resolution. A bill a re-code left voided is repaired with scripts/repair_recoded_voided_bills.js after per-bill verification (posts nothing); any other cause is corrected through its own record. Never repaired automatically.',
      evidence: { bills: v.map((b) => [b.invoice_id, b.posting_reference, b.open_cents, b.cause]) },
    }));
  }
  // AP-06 (Ed 2026-12-01, migration 622): payment controls, REPORT ONLY (a WARNING, never a block). Payments dated in
  // the month with no recorded actor, with no evidence, recorded before their own payment date (a draft booked
  // before it happened), or recorded on a bill nobody approved (escalated; never approved retroactively).
  // Payments recorded before the control are listed as such: they are never attributed after the fact.
  if (ap.payment_controls) {
    const pc = ap.payment_controls;
    if (pc.error) {
      out.push(control('AP-06', 'Bills (AP)', 'Every payment names who recorded it, its evidence and an approved bill', WARNING, {
        explanation: `The payment controls could not be read: ${pc.error}. Not checked.`, drill: L.bills, action: 'Re-run the checklist; if it repeats, report it.', evidence: { error: pc.error } }));
    } else {
      const fmt = (rows) => rows.slice(0, 5).map((p) => `${$(p.amount_cents)} ${String(p.payment_method || '').replace(/_/g, ' ')} ${p.payment_date}`).join('; ') + (rows.length > 5 ? `; and ${rows.length - 5} more` : '');
      const parts = [];
      if (pc.no_actor.length) parts.push(`${pc.no_actor.length} with no recorded actor (${fmt(pc.no_actor)})`);
      if (pc.no_evidence.length) parts.push(`${pc.no_evidence.length} recorded without evidence (${fmt(pc.no_evidence)})`);
      if (pc.recorded_before_payment_date.length) parts.push(`${pc.recorded_before_payment_date.length} recorded before their payment date (${fmt(pc.recorded_before_payment_date)})`);
      if (pc.unapproved_bill.length) parts.push(`${pc.unapproved_bill.length} on a bill with no approval, escalated for approval (${fmt(pc.unapproved_bill)})`);
      const pre = pc.pre_control.length;
      const issues = new Set([...pc.no_actor, ...pc.no_evidence, ...pc.recorded_before_payment_date, ...pc.unapproved_bill].map((p) => p.id)).size;
      out.push(control('AP-06', 'Bills (AP)', 'Every payment names who recorded it, its evidence and an approved bill', issues ? WARNING : PASS, {
        count: issues,
        explanation: (issues ? `${issues} of ${pc.checked} live payments dated in the month need review: ${parts.join('; ')}.` : `All ${pc.checked} live payments dated in the month name who recorded them, carry evidence and pay an approved bill.`)
          + (pre ? ` ${pre} ${pre === 1 ? 'was' : 'were'} recorded before payment controls existed; who recorded ${pre === 1 ? 'it' : 'them'} was not captured and is not attributed after the fact.` : ''),
        drill: L.bills,
        action: 'Kat reviews each: a bill paid without approval goes to its approver (approval is recorded as given after payment, never assumed); a payment without evidence gets its bank line or receipt attached; a payment recorded before it happened is voided and the draft scheduled instead. Report only.',
        evidence: { no_actor: pc.no_actor.map((p) => p.id), no_evidence: pc.no_evidence.map((p) => p.id), early: pc.recorded_before_payment_date.map((p) => p.id), unapproved: pc.unapproved_bill.map((p) => p.id), pre_control: pre },
      }));
    }
  }
  return out;
}

// --------------------------------------------------------------------- Vendor subsidiary ledger
// AP-03: the vendor rollforward (beginning + invoices - voids - credits - payments = ending, by vendor) ties AP
//   control at both ends of the month; a failed read BLOCKs. AP-04: the vendor exceptions are listed for review
//   (never recorded, payments without a bill, paid bills still open, unmatched bank disbursements, duplicate
//   payments, stale accruals) as a WARNING for Kat's review. (Ed 2026-11-29, lib/accounting/vendor_activity.)
function vendorActivityControls(va, f, L) {
  if (!va || va.before_books) return [];
  if (va.error) return [control('AP-03', 'Bills (AP)', 'Vendor rollforward ties AP control', BLOCK, { explanation: `The vendor subsidiary ledger could not be read: ${va.error}`, drill: L.bills, action: 'Fix the read and run it again. A failed read is never treated as tied.', evidence: { error: true } })];
  const c = va.control;
  const ties = !!(c && c.beginning.ties && c.ending.ties && !(va.untied_vendors || []).length);
  const out = [control('AP-03', 'Bills (AP)', 'Vendor rollforward ties AP control', c ? (ties ? PASS : BLOCK) : WARNING, {
    amount_cents: c ? c.ending.difference_cents : null,
    explanation: !c ? 'This association has no AP control account.' : ties ? `${va.text}` : `${va.text} The difference is named by the record that carries it (unexplained ${$(c.unexplained_cents || 0)}): ${(c.gl_only || []).slice(0, 6).map((g) => `${g.journal_entry.reference} ${$(g.net_payable_cents)}`).join('; ') || 'see the bills and payments in the reconciliation'}.`,
    drill: L.bills, action: 'Open Bills (AP) > Vendor activity: correct each named record (attach a payment to its bills, restore a bill voided in error, Kat\'s correction of an entry); never post a balancing entry.',
    evidence: { gl: c && c.ending.gl_cents, sub: c && c.ending.subledger_cents, diff: c && c.ending.difference_cents, untied: va.untied_vendors || [] } })];
  const ex = va.exceptions || []; const blocking = ex.filter((e) => e.severity === 'block');
  const counts = Object.entries((va.summary && va.summary.exceptions) || {}).filter(([, n]) => n).map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`);
  // Listed for Kat's review, never a close block by itself: each exception is resolved through its own record and
  // approval; the books' integrity is AP-03 (and AP-01).
  out.push(control('AP-04', 'Bills (AP)', 'Vendor exceptions identified and reviewed', ex.length ? WARNING : PASS, {
    count: ex.length, amount_cents: ex.length ? ex.reduce((t, e) => t + Number(e.amount_cents || 0), 0) : null,
    explanation: ex.length ? `${counts.join(', ')}${blocking.length ? ` (${blocking.length} to resolve first)` : ''}: ${ex.slice(0, 6).map((e) => `${e.vendor || 'vendor'} ${e.date || ''} ${$(e.amount_cents || 0)} ${e.text}`).join('; ')}${ex.length > 6 ? ` And ${ex.length - 6} more.` : ''}` : 'No vendor exceptions: every bill is recorded, every payment names its bills, no paid bill is open, no duplicate payment, no unmatched vendor disbursement, no stale accrual.',
    drill: L.bills, action: 'Kat reviews each in Bills (AP) > Vendor activity and resolves it with its record; anything that changes the books goes through its own approval.',
    evidence: { exceptions: ex.slice(0, 40).map((e) => [e.kind, e.severity, e.date, e.amount_cents, (e.ref && (e.ref.invoice_id || e.ref.payment_id || (e.ref.journal_entry && e.ref.journal_entry.reference) || e.ref.bank_transaction_id)) || null]) } }));
  return out;
}

// --------------------------------------------------------------------- Recognition
function recognitionControls(rec, f, L) {
  const out = [];
  const behind = (rec.schedules || []).filter((s) => s.status && s.status.overdue);
  const missingCents = behind.reduce((x, s) => x + Number(s.status.missing_cents || 0), 0);
  out.push(control('REC-01', 'Recognition', 'Every recognition due through period end is posted', behind.length ? BLOCK : PASS, {
    count: behind.length, amount_cents: missingCents,
    explanation: behind.length ? `${behind.length} ${behind.length === 1 ? 'schedule is' : 'schedules are'} behind through ${monthLabel(f.period_end)} (${$(missingCents)} not posted): ${behind.slice(0, 6).map((s) => `${s.description} (${s.status.missing_months.map((m) => m.slice(0, 7)).join(', ')})`).join('; ')}.`
      : `All ${(rec.schedules || []).length} active recognition ${(rec.schedules || []).length === 1 ? 'schedule is' : 'schedules are'} posted through ${monthLabel(f.period_end)}.`,
    drill: L.trial, action: 'Post the due recognition for each missing month (deferred assessments, prepaid insurance and other schedules). Only the owner can close with this outstanding.',
    evidence: { behind: behind.map((s) => [s.id, s.status.missing_months, s.status.missing_cents]) },
  }));
  return out;
}

// --------------------------------------------------------------------- Cutoff review
// Ed 2026-10-12 (lib/close/policy.js): accrual basis; Kat's month-end cutoff review.
const billLabel = (b) => `${b.vendor} #${b.invoice_number || '?'} ${$(b.total_cents)}${b.service_period_start || b.service_period_end ? ` (service ${b.service_period_start || '?'} to ${b.service_period_end || '?'})` : ` (invoice ${b.invoice_date})`}`;

function cutoffControls(cut, f, L) {
  const out = [];
  if (!cut) return out;
  const late = cut.late_bills || [];
  const unbooked = late.filter((b) => !b.posting_date);
  const booked = late.filter((b) => b.posting_date);
  const proposals = late.map((b) => ({ bill_id: b.id, kind: b.posting_date ? 'move_accrual_to_incurred_month' : 'accrue_in_incurred_month', amount_cents: b.total_cents, posting_date: f.period_end,
    text: b.posting_date
      ? `${billLabel(b)} was booked ${b.posting_date}${b.journal_reference ? ` (${b.journal_reference})` : ''}; recognize it in ${monthLabel(f.period_end)}: accrue it dated ${f.period_end} (Dr its expense account / Cr accounts payable) and take it out of the later month, through the bill correction workflow (a correcting entry; the original entry stays).`
      : `${billLabel(b)} is ${String(b.status || 'not booked').replace(/_/g, ' ')} and not yet booked; when approved, book it dated in ${monthLabel(f.period_end)}, not the month it arrived.` }));
  out.push(control('CUT-01', 'Cutoff review', 'Expenses recorded in the period incurred (late-arriving bills evaluated)', unbooked.length ? BLOCK : booked.length ? WARNING : PASS, {
    count: late.length, amount_cents: sum(late, 'total_cents'),
    explanation: !late.length ? `Every bill for service in ${monthLabel(f.period_end)} is booked in ${monthLabel(f.period_end)}.`
      : `${late.length} ${late.length === 1 ? 'bill' : 'bills'} for ${monthLabel(f.period_end)} ${late.length === 1 ? 'is' : 'are'} booked later or not yet booked (${$(sum(late, 'total_cents'))}): ${late.slice(0, 6).map((b) => `${billLabel(b)}${b.posting_date ? ` booked ${b.posting_date}` : ' not booked'}`).join('; ')}${late.length > 6 ? '; ...' : ''}.`,
    drill: L.bills, action: 'Recognize each in the month incurred (Kat\'s proposals in the readiness report), or record why it belongs to the later month. Kat posts nothing.',
    evidence: { late: late.map((b) => [b.id, b.total_cents, b.posting_date, b.service_period_end || b.invoice_date]), proposals },
  }));

  const runs = (cut.interest && cut.interest.runs) || [];
  const run = runs[0] || null;
  let st = PASS; let expl; let act = null;
  if (!cut.interest || !cut.interest.enabled) {
    st = cut.homeowner_ledger ? WARNING : PASS;
    expl = cut.homeowner_ledger ? 'No monthly delinquent-interest process is set up for this community; confirm no interest is due for the month under its collection policy.' : 'No homeowner ledger: no delinquent interest applies.';
    act = 'Set up the interest run (Kat) or record that the collection policy charges none.';
  } else if (!run) { st = BLOCK; expl = `No delinquent-interest run exists for ${monthLabel(f.period_end)}.`; act = 'Have Kat prepare the month\'s interest run, then approve it in Kat\'s accounting runs.'; }
  else if (run.status === 'posted') expl = `Delinquent interest for ${monthLabel(f.period_end)} is posted (${run.journal_reference || 'run ' + run.id.slice(0, 8)}): ${run.totals.owners || 0} owners.`;
  else {
    st = BLOCK;
    const t = run.totals || {};
    expl = `The ${monthLabel(f.period_end)} interest run is ${run.status}${run.held_reason ? ` (${run.held_reason})` : ''}: ${$(t.clean_interest_cents || 0)} for ${t.clean_owners || 0} owners ready, ${$(t.exception_interest_cents || 0)} for ${t.exception_owners || 0} held exception owners. Interest is not recognized in the month until it is approved and posted.`;
    act = 'Review and approve (or hold with a reason) the interest run in Kat\'s accounting runs. Assessment revenue recognition is checked by REC-01 and DATA-01.';
  }
  out.push(control('CUT-02', 'Cutoff review', 'Delinquent assessment interest recognized in the period', st, {
    count: run ? (run.totals.owners || 0) : 0, amount_cents: run ? (run.totals.interest_cents || 0) : null, explanation: expl, drill: L.owners, action: act,
    evidence: { enabled: !!(cut.interest && cut.interest.enabled), run: run ? [run.id, run.status, run.totals.interest_cents || 0, run.totals.clean_interest_cents || 0] : null },
  }));

  const pre = cut.prepaid_bills || [];
  out.push(control('CUT-03', 'Cutoff review', 'Prepaid expenses not expensed early', pre.length ? WARNING : PASS, {
    count: pre.length, amount_cents: sum(pre, 'total_cents'),
    explanation: pre.length ? `${pre.length} ${pre.length === 1 ? 'bill' : 'bills'} booked in ${monthLabel(f.period_end)} ${pre.length === 1 ? 'is' : 'are'} for service after it (${$(sum(pre, 'total_cents'))}): ${pre.slice(0, 6).map(billLabel).join('; ')}. If expensed, the expense belongs to the service months (prepaid asset with a recognition schedule).`
      : `No bill booked in ${monthLabel(f.period_end)} is for service entirely after it. Prepaid and deferred balances are checked by DATA-03 and REC-01.`,
    drill: L.bills, action: 'Confirm each was booked to a prepaid account with a recognition schedule, or propose the reclass.',
    evidence: { prepaid: pre.map((b) => [b.id, b.total_cents, b.posting_date, b.service_period_start]) },
  }));
  return out;
}

function interfundControls(inter, L) {
  if (!inter) return [];
  if (inter.error) return [control('IF-01', 'Interfund', 'Interfund balances mirror between funds', BLOCK, { explanation: `The interfund accounts could not be read: ${inter.error}`, drill: L.trial, action: 'Fix the read and run the review again.', evidence: { error: true } })];
  const pairs = inter.pairs || [];
  const bad = pairs.filter((p) => p.fund_owes_operating_cents !== p.operating_owed_cents);
  const unresolved = inter.unresolved || [];
  const status = bad.length ? BLOCK : unresolved.length ? WARNING : PASS;
  const owes = (p) => (p.fund_owes_operating_cents >= 0 ? `${p.fund_name || p.fund_code} owes Operating ${$(p.fund_owes_operating_cents)}` : `Operating owes ${p.fund_name || p.fund_code} ${$(-p.fund_owes_operating_cents)}`);
  return [control('IF-01', 'Interfund', 'Interfund balances mirror between funds and transfers are classified', status, {
    count: pairs.length, amount_cents: bad.length ? sum(bad.map((p) => ({ d: p.fund_owes_operating_cents - p.operating_owed_cents })), 'd') : null,
    explanation: !inter.applies ? 'Single-fund community: no interfund balances.'
      : bad.length ? `Due To / Due From do not mirror: ${bad.map((p) => `${p.fund_code} shows ${$(p.fund_owes_operating_cents)} owed to Operating but Operating shows ${$(p.operating_owed_cents)}`).join('; ')}.`
        : `${pairs.length ? pairs.map(owes).join('; ') : 'No interfund balances'}${pairs.length ? ' (each side agrees)' : ''}.${unresolved.length ? ` Interfund accounts are incomplete for ${unresolved.join(', ')}, so those funds cannot be reconciled.` : ''} Transfers are presented below net income and offset association-wide (statement model); unsettled balances stay as Due To / Due From until a documented transfer settles them.`,
    drill: L.trial, action: bad.length ? 'Find the entry that booked one side only. Do not post to make it tie.' : 'Complete the interfund accounts for the listed funds.',
    evidence: { pairs: pairs.map((p) => [p.fund_code, p.fund_owes_operating_cents, p.operating_owed_cents]), unresolved },
  })];
}

// --------------------------------------------------------------------- Conversion
function conversionControls(conv, L) {
  const out = [];
  const g = conv.gate || {};
  out.push(control('CONV-01', 'Conversion', 'Community onboarded; books kept in trustEd', g.allowed ? PASS : BLOCK, {
    explanation: g.allowed ? (g.basis === 'demo' ? 'Demo community (synthetic data).' : `Conversion ${g.conversion || ''} is posted and the books are kept in trustEd.`.replace('  ', ' ')) : (g.reason || 'This community is not onboarded.'),
    drill: L.tieout, action: 'Complete the community\'s onboarding conversion before closing its months.',
    evidence: { allowed: !!g.allowed, basis: g.basis || null },
  }));
  const items = conv.open_items || [];
  out.push(control('CONV-02', 'Conversion', 'Conversion reconciling items disclosed', items.length ? WARNING : PASS, {
    count: items.length, amount_cents: sum(items, 'amount_cents'),
    explanation: items.length ? `${items.length} conversion reconciling ${items.length === 1 ? 'item remains' : 'items remain'} open and will be disclosed: ${items.slice(0, 6).map((i) => `${i.kind.replace(/_/g, ' ')} ${i.account_number || ''} ${$(i.amount_cents)}`).join('; ')}.` : 'No open conversion reconciling items.',
    drill: L.tieout, action: 'Resolve each item with a note (and an entry if needed), or accept it as a disclosed reconciling item.',
    evidence: { items: items.map((i) => [i.id, i.amount_cents]) },
  }));
  return out;
}

// DATA-01 where the books are kept elsewhere: a full homeowner ledger import must cover the month end.
function importedFeedControl(ho, f, L) {
  const end = String(f.period_end);
  const covering = (ho.batches || []).filter((b) => b.status === 'committed' && b.source_format !== 'manual' && String(b.as_of_date) >= end);
  const latest = (ho.batches || []).filter((b) => b.status === 'committed' && b.source_format !== 'manual').map((b) => String(b.as_of_date)).sort().pop() || null;
  const ok = covering.length > 0;
  return control('DATA-01', 'Data completeness', 'Homeowner billing and receipt feed complete', ok ? PASS : BLOCK, {
    explanation: ok ? `The homeowner ledger import ${covering[0].period_label || ''} covers through ${dayLabel(covering[0].as_of_date)}.`.replace('  ', ' ')
      : `No homeowner billing/receipt feed covers ${monthLabel(end)}. ${latest ? `The latest full homeowner ledger import is as of ${dayLabel(latest)}.` : 'No full homeowner ledger import exists.'} Manual one-off rows and the conversion opening balances are not a feed.`,
    drill: L.owners, action: 'This community\'s books are kept outside trustEd: load the homeowner billing and receipts for the month. Without it, receivables and revenue are incomplete.',
    evidence: { mode: 'import', covering: covering.map((b) => b.id), latest },
  });
}

// DATA-01 under native books (Ed 2026-11-30, lib/close/homeowner_completeness.js): the month's homeowner CHARGES
// (assessment recognition / billing, the late-fee run where a board-approved policy charges one) and RECEIPTS (every
// processor payment and register check recorded as an owner receipt or classified to unidentified receipts; no
// unrecorded deposit on the month's bank reconciliations) are complete. Interest is CUT-02's; the owner ledger's tie to
// GL receivable / prepaid is AR-01/02/04/05 (referenced, not repeated).
function nativeHomeownerControl(ho, bank, cutoff, f, L) {
  const end = String(f.period_end); const start = String(f.period_start);
  const ch = ho.charges || {}; const rc = ho.receipts || {};
  const problems = []; const notes = [];
  // Charges
  const sch = ch.schedules || [];
  const unposted = sch.filter((s) => Number(s.posted_cents || 0) < Number(s.scheduled_cents || 0));
  const billed = (ch.billing_entries || []).length; const rev = Number(ch.assessment_revenue_cents || 0);
  if (!sch.length && !rev && !billed) problems.push(`no assessment billing or recognition is posted for ${monthLabel(end)} (no assessment schedule falls due in the month, no assessment revenue, no assessment billing entry)`);
  if (unposted.length) problems.push(`${unposted.length} assessment recognition${unposted.length === 1 ? '' : 's'} due in ${monthLabel(end)} not posted (${$(unposted.reduce((t, s) => t + Number(s.scheduled_cents) - Number(s.posted_cents || 0), 0))}): ${unposted.slice(0, 4).map((s) => s.description).join('; ')}`);
  notes.push(`assessments ${$(rev)} recognized${sch.length ? ` (${sch.length - unposted.length} of ${sch.length} schedule${sch.length === 1 ? '' : 's'} due posted)` : ''}${billed ? `, ${billed} billing ${billed === 1 ? 'entry' : 'entries'}` : ''}`);
  const lf = ch.late_fee || {};
  if (lf.enabled && !lf.run) problems.push(`the late-fee run for ${monthLabel(end)} is not posted (board-approved policy charges ${$(lf.amount_cents)})`);
  else if (lf.enabled) notes.push(`late fees posted (${lf.run.reference})`);
  else if (lf.policy && !lf.approved) notes.push('the billing policy\'s late fee is not board-approved, so no late-fee run is expected');
  const intr = cutoff && cutoff.interest;
  if (intr && intr.enabled) { const run = (intr.runs || [])[0]; notes.push(`interest ${run ? run.status : 'not run'} (CUT-02)`); }
  // Receipts
  const miss = (rc.payouts || []).filter((p) => !p.matched); const missChk = (rc.checks || []).filter((c) => !c.matched);
  if (miss.length) problems.push(`${miss.length} processor payment${miss.length === 1 ? '' : 's'} (${$(sum(miss, 'amount_cents'))}) not recorded as an owner receipt or classified to unidentified receipts: ${miss.slice(0, 6).map((p) => `${p.account_ref || '?'} ${$(p.amount_cents)} ${p.trxn_date}`).join('; ')}`);
  if (missChk.length) problems.push(`${missChk.length} deposited check${missChk.length === 1 ? '' : 's'} (${$(sum(missChk, 'amount_cents'))}) not recorded as an owner receipt or classified: ${missChk.slice(0, 6).map((c) => `#${c.check_number || '?'} ${$(c.amount_cents)} ${c.deposit_date}`).join('; ')}`);
  const recIds = new Set((bank.recs || []).filter((r) => String(r.period_end) >= start && String(r.period_end) <= end).map((r) => r.id));
  const active = (bank.accounts || []).filter((x) => x.is_active !== false);
  // The gatherer re-checks each unrecorded deposit against the GL as it stands (a stored reconciliation can be stale).
  const listed = rc.bank_unrecorded || (bank.rec_items || []).filter((i) => recIds.has(i.reconciliation_id) && i.category === 'bank_only' && Number(i.amount_cents) > 0)
    .map((i) => ({ id: i.id, date: i.date_ref, amount_cents: Number(i.amount_cents), description: i.description, recorded_since: null }));
  const unrecorded = listed.filter((i) => !i.recorded_since).map((i) => ({ ...i, date_ref: i.date }));
  const since = listed.filter((i) => i.recorded_since);
  if (since.length) notes.push(`${since.length} deposit${since.length === 1 ? '' : 's'} a saved reconciliation lists as unrecorded ${since.length === 1 ? 'is' : 'are'} in the GL now (${since.map((i) => `${i.date} ${$(i.amount_cents)} ${i.recorded_since}`).join('; ')}); rerun the reconciliation (CASH-01)`);
  if (!active.length) notes.push('no bank accounts are set up, so bank-side receipts cannot be confirmed (DATA-02)');
  if (unrecorded.length) problems.push(`${unrecorded.length} bank deposit${unrecorded.length === 1 ? '' : 's'} (${$(sum(unrecorded, 'amount_cents'))}) on the ${monthLabel(end)} reconciliations not recorded: ${unrecorded.slice(0, 6).map((i) => `${i.date_ref || ''} ${$(i.amount_cents)} ${i.description || ''}`.trim()).join('; ')}`);
  const unid = (rc.payouts || []).concat(rc.checks || []).filter((x) => x.matched === 'unidentified').length;
  const noRec = active.filter((x) => !(bank.recs || []).some((r) => r.bank_account_id === x.id && recIds.has(r.id)));
  notes.push(`${rc.owner_receipts || 0} owner receipt${rc.owner_receipts === 1 ? '' : 's'} ${$(rc.owner_receipt_cents || 0)} (${rc.with_identity || 0} with a receipt identity); ${(rc.payouts || []).length - miss.length} of ${(rc.payouts || []).length} processor payments and ${(rc.checks || []).length - missChk.length} of ${(rc.checks || []).length} register checks recorded${unid ? ` (${unid} classified to unidentified receipts)` : ''}`);
  if (rc.unidentified_balance_cents) notes.push(`unidentified receipts hold ${$(rc.unidentified_balance_cents)} at ${dayLabel(end)}`);
  if (noRec.length) notes.push(`bank-side receipts unconfirmed for ${noRec.length} account${noRec.length === 1 ? '' : 's'} with no ${monthLabel(end)} reconciliation (CASH-01)`);
  notes.push('owner ledger to GL receivable / prepaid: AR-01/02/04/05');
  const ok = !problems.length;
  return control('DATA-01', 'Data completeness', 'Homeowner charges and receipts complete', ok ? PASS : BLOCK, {
    count: problems.length,
    explanation: ok ? `trustEd keeps the homeowner books: ${monthLabel(end)} charges and receipts are complete. ${notes.join('; ')}.`
      : `Homeowner activity is incomplete for ${monthLabel(end)}: ${problems.join('. ')}. (${notes.join('; ')}.)`,
    drill: L.owners, action: 'Post the missing assessment recognition or run, and record each named payment or deposit as an owner receipt (or classify it to unidentified receipts) through the receipt workflow. Never with a balancing entry.',
    evidence: { mode: 'native', rev, billed, sch: sch.map((s) => [s.id, s.scheduled_cents, s.posted_cents]), late_fee: lf.enabled ? (lf.run ? lf.run.reference : null) : 'n/a',
      missing_payouts: miss.map((p) => p.id), missing_checks: missChk.map((c) => c.id), unrecorded: unrecorded.map((i) => i.id), receipts: [rc.owner_receipts || 0, rc.owner_receipt_cents || 0] },
  });
}

// --------------------------------------------------------------------- Data completeness
// Required source activity must be complete through period end. Each required
// source is its own control so an override names exactly what was missing.
function dataControls(src, bank, rec, f, L, cutoff = null) {
  const out = [];
  const end = String(f.period_end); const start = String(f.period_start);
  const req = (key) => (src.requirements || []).filter((r) => r.source_key === key);
  const isOff = (key) => req(key).some((r) => r.required === false);

  // Homeowner billing/receipt feed.
  const ho = src.homeowner || {};
  if (!ho.applies || isOff('homeowner_feed')) {
    out.push(control('DATA-01', 'Data completeness', 'Homeowner billing and receipt feed complete', PASS, {
      explanation: !ho.applies ? 'This community has no homeowner ledger, so no homeowner feed is required.' : `Not required for this community: ${req('homeowner_feed').find((r) => r.required === false).set_reason}`,
      evidence: { applies: !!ho.applies, off: isOff('homeowner_feed') },
    }));
  } else {
    out.push(ho.mode === 'native' ? nativeHomeownerControl(ho, bank, cutoff, f, L) : importedFeedControl(ho, f, L));
  }

  // Bank and investment statements.
  const accts = (bank.accounts || []).filter((a) => a.is_active !== false);
  if (isOff('bank_statements')) {
    out.push(control('DATA-02', 'Data completeness', 'Bank and investment statements received', PASS, { explanation: `Not required: ${req('bank_statements').find((r) => r.required === false).set_reason}`, evidence: { off: true } }));
  } else {
    const has = (a) => (bank.statements || []).some((s) => s.bank_account_id === a.id && s.status === 'completed'
      && String(s.statement_period_end) >= start && String(s.statement_period_end) <= end);
    const missing = accts.filter((a) => !has(a));
    out.push(control('DATA-02', 'Data completeness', 'Bank and investment statements received', !accts.length ? BLOCK : missing.length ? BLOCK : PASS, {
      count: missing.length,
      explanation: !accts.length ? 'No bank or investment accounts are set up, so no statement can be confirmed.'
        : missing.length ? `${missing.length} of ${accts.length} accounts have no statement for ${monthLabel(end)}: ${missing.map((a) => `${a.account_nickname}${a.account_last4 ? ` ••${a.account_last4}` : ''}`).join('; ')}.`
          : `A completed statement for ${monthLabel(end)} is on file for all ${accts.length} accounts.`,
      drill: L.bankrec, action: 'Upload each missing statement (bank and investment).',
      evidence: { missing: missing.map((a) => a.id), n: accts.length },
    }));
  }

  // Recognition schedules back every deferred/prepaid balance.
  if (isOff('recognition')) {
    out.push(control('DATA-03', 'Data completeness', 'Deferred and prepaid balances have schedules', PASS, { explanation: `Not required: ${req('recognition').find((r) => r.required === false).set_reason}`, evidence: { off: true } }));
  } else {
    // Covered = what the schedules on the account still had to recognize at period end
    // (gather: scheduled_remaining_cents). A schedule on the account does not vouch for an
    // unrelated amount in it (Ed 2026-10-13). Older facts without coverage fall back to has_schedule.
    const uncovered = (b) => (b.scheduled_remaining_cents == null ? (b.has_schedule ? 0 : Number(b.gl_balance_cents || 0)) : Number(b.gl_balance_cents || 0) - Number(b.scheduled_remaining_cents || 0));
    const bare = (rec.balance_accounts || []).filter((b) => uncovered(b) !== 0).map((b) => ({ ...b, uncovered_cents: uncovered(b) }));
    out.push(control('DATA-03', 'Data completeness', 'Deferred and prepaid balances have schedules', bare.length ? BLOCK : PASS, {
      count: bare.length, amount_cents: sum(bare, 'uncovered_cents'),
      explanation: bare.length ? `${bare.length} deferred or prepaid ${bare.length === 1 ? 'balance is' : 'balances are'} not fully backed by a recognition schedule at ${dayLabel(end)}: ${bare.map((b) => `${b.account_number} ${b.account_name} ${$(b.gl_balance_cents)}${b.scheduled_remaining_cents ? ` (schedules cover ${$(b.scheduled_remaining_cents)}; unexplained ${$(b.uncovered_cents)})` : ''}`).join('; ')}.`
        : 'Every deferred-revenue and prepaid balance at period end is backed by an active recognition schedule.',
      drill: L.trial, action: 'Set up the recognition schedule for each balance (what it is, its term) so the month recognizes it.',
      evidence: { bare: bare.map((b) => [b.account_number, b.gl_balance_cents, b.scheduled_remaining_cents == null ? null : b.scheduled_remaining_cents]) },
    }));
  }

  // AP feed: bills received but not booked.
  if (isOff('ap_feed')) {
    out.push(control('DATA-04', 'Data completeness', 'Every bill received is booked', PASS, { explanation: `Not required: ${req('ap_feed').find((r) => r.required === false).set_reason}`, evidence: { off: true } }));
  } else {
    const pend = (src.ap_exceptions || []);
    out.push(control('DATA-04', 'Data completeness', 'Every bill received is booked', pend.length ? BLOCK : PASS, {
      count: pend.length, amount_cents: sum(pend, 'total_cents'),
      explanation: pend.length ? `${pend.length} ${pend.length === 1 ? 'bill was' : 'bills were'} received but not booked (intake exceptions dated on/before ${dayLabel(end)}): ${pend.slice(0, 6).map((p) => `${p.vendor_name || 'unknown vendor'} ${p.invoice_number ? `#${p.invoice_number} ` : ''}${$(p.total_cents)} (${String(p.reason).replace(/_/g, ' ')})`).join('; ')}.`
        : 'No bill received through period end is waiting in AP intake exceptions.',
      drill: L.bills, action: 'Resolve each intake exception (assign community and vendor) so the bill is booked in its month.',
      evidence: { pend: pend.map((p) => [p.id, p.total_cents]) },
    }));
    const gaps = src.recurring_gaps || [];
    if (gaps.length) {
      out.push(control('DATA-05', 'Data completeness', 'Recurring vendors billed this month', WARNING, {
        count: gaps.length,
        explanation: `${gaps.length} ${gaps.length === 1 ? 'vendor that bills' : 'vendors that bill'} every month ${gaps.length === 1 ? 'has' : 'have'} no invoice dated in ${monthLabel(end)}: ${gaps.slice(0, 8).map((g) => g.vendor).join('; ')}.`,
        drill: L.bills, action: 'Confirm each bill was not received, or accrue it.',
        evidence: { gaps: gaps.map((g) => g.vendor_id) },
      }));
    }
  }

  // Other configured required sources: each needs evidence for the period.
  for (const r of req('other').filter((x) => x.required !== false)) {
    const ev = (src.other_evidence || []).filter((e) => e.requirement_id === r.id);
    out.push(control(`DATA-OTHER-${r.id.slice(0, 8)}`, 'Data completeness', `${r.label} received`, ev.length ? PASS : BLOCK, {
      count: ev.length,
      explanation: ev.length ? `${r.label} for ${monthLabel(end)} provided by ${ev[0].provided_by} (${ev[0].document_ref}).` : `${r.label} for ${monthLabel(end)} has not been provided.`,
      drill: null, action: `Provide the ${r.label} for the month.`,
      evidence: { ev: ev.map((e) => e.id) },
    }));
  }
  return out;
}

// --------------------------------------------------------------------- Recurring expenses
// Ed 2026-11-28: a permanent monthly control for every association (lib/close/recurring_expense.js).
// EXP-01 completeness: a contracted expense missing, or the same bill booked twice, BLOCKs; a
//   history-only recurring expense missing WARNs. EXP-02 reasonableness: fluctuation, coding,
//   period, unreleased accruals and multi-month charges WARN. Kat proposes; nothing posts.
const KIND_LABEL = { MISSING: 'Missing', DUPLICATE: 'Duplicate', FLUCTUATION: 'Fluctuation', MISCODED: 'Miscoded', WRONG_PERIOD: 'Wrong period', UNRELEASED_ACCRUAL: 'Unreleased accrual', ALLOCATION: 'Allocation' };
const findingEvidence = (x) => [x.kind, x.severity, x.vendor_id || x.vendor || null, x.account_number || null, x.amount_cents == null ? null : x.amount_cents,
  x.expected_cents == null ? null : x.expected_cents, x.resolution || x.expected_account || null, (x.refs || []).slice().sort()];
function expenseControls(exp, f, L) {
  if (!exp) return [];
  if (exp.error) {
    return [control('EXP-01', 'Recurring expenses', 'Every contracted and recurring expense is booked once', BLOCK, {
      explanation: `The recurring expense review could not read the books: ${exp.error}`, drill: L.je,
      action: 'Fix the read and run the review again. A failed read is never treated as nothing missing.', evidence: { error: true } })];
  }
  const a = analyzeRecurringExpenses(exp);
  const list = (xs) => xs.slice(0, 6).map((x) => `${KIND_LABEL[x.kind]}: ${x.text}`).join(' ') + (xs.length > 6 ? ` And ${xs.length - 6} more.` : '');
  const scope = `${a.reviewed.lines} expense ${a.reviewed.lines === 1 ? 'line' : 'lines'} (${$(a.reviewed.cents)}) reviewed against ${a.reviewed.contracts} ${a.reviewed.contracts === 1 ? 'contract' : 'contracts'} and ${a.history_months.length} ${a.history_months.length === 1 ? 'month' : 'months'} of history`
    + `${a.superseded_months.length ? ` (prior-system history for ${a.superseded_months.join(', ')} used as the baseline only)` : ''}.`
    + `${a.unattributed.lines ? ` ${a.unattributed.lines} ${a.unattributed.lines === 1 ? 'line' : 'lines'} (${$(a.unattributed.cents)}) carry no vendor and are not compared.` : ''}`;
  const comp = a.findings.filter((x) => ['MISSING', 'DUPLICATE'].includes(x.kind));
  const rest = a.findings.filter((x) => !['MISSING', 'DUPLICATE'].includes(x.kind));
  const compStatus = comp.some((x) => x.severity === 'BLOCK') ? BLOCK : comp.length ? WARNING : PASS;
  return [
    control('EXP-01', 'Recurring expenses', 'Every contracted and recurring expense is booked once', compStatus, {
      count: comp.length, amount_cents: comp.length ? comp.reduce((t, x) => t + Number(x.kind === 'MISSING' ? x.expected_cents || 0 : x.amount_cents || 0), 0) : null,
      explanation: comp.length ? `${list(comp)} ${scope}` : `Every contracted and monthly recurring expense is booked in ${monthLabel(f.period_end)}, and no bill is booked twice. ${scope}`,
      drill: L.bills,
      action: 'For each missing expense, book the bill in AP, record the bank draft, or accrue the estimate dated the month end; void a duplicate through the bill correction workflow. Kat prepares the entries for approval and posts nothing.',
      evidence: { findings: comp.map(findingEvidence), reviewed: a.reviewed, unattributed: a.unattributed },
    }),
    control('EXP-02', 'Recurring expenses', 'Recurring expenses agree with contract, history, coding and period', rest.length ? WARNING : PASS, {
      count: rest.length, amount_cents: rest.length ? rest.reduce((t, x) => t + Number(x.amount_cents || 0), 0) : null,
      explanation: rest.length ? list(rest)
        : `No recurring expense in ${monthLabel(f.period_end)} deviates materially from its contract or history, is coded away from the vendor's account, sits in the wrong period, leaves a prior accrual unreleased, or expenses a multi-month charge at once.`,
      drill: L.je,
      action: 'Confirm or correct each: a reclassification, a cutoff accrual or deferral, a prepaid schedule, or a note saying why it is right. Each correction goes through its own approval.',
      evidence: { findings: rest.map(findingEvidence) },
    }),
  ];
}

/**
 * Evaluate the whole checklist from gathered facts.
 * @returns {{ results: object[], summary: {pass, warning, block, total}, engine_version }}
 */
// ------------------------------------------------- accrued / prepaid expense subsidiary ledgers (migration 609)
// The same integrity controls as AR and AP: the subsidiary ledger equals the GL at the month end, by account and
// fund; every line carries its item or schedule; no stale accrual; no prepaid balance without an approved schedule.
// An account not yet registered as a control account is reported as a transition WARNING with exactly what is
// unsupported (it becomes a BLOCK once registered); the action never says to post a balancing entry.
function expenseSubledgerControls(x, L) {
  if (!x) return [];
  const drill = { label: 'Balance Sheet', href: L.trial.href.replace('view=trial', 'view=bs') };
  if (x.error) return [control('ACC-01', 'Accrued and prepaid expenses', 'Accrued and prepaid expense subsidiary ledgers tie the GL', BLOCK, { explanation: `The subsidiary ledgers could not be read: ${x.error}.`, drill })];
  const r = x.invariant; const out = [];
  const tie = (code, label, side, what) => {
    const rows = r[side].by_account_fund;
    if (!rows.length) return;
    const reg = rows.filter((w) => w.registered); const unreg = rows.filter((w) => !w.registered);
    const bad = reg.filter((w) => !w.ties);
    const unregBad = unreg.filter((w) => !w.ties);
    const status = bad.length ? BLOCK : unregBad.length ? WARNING : PASS;
    const fmtRow = (w) => `${w.account_number} ${w.fund_code}: GL ${$(w.gl_cents)} vs ${what} ${$(w.subledger_cents)}`;
    out.push(control(code, 'Accrued and prepaid expenses', label, status, {
      amount_cents: rows.reduce((t, w) => t + w.difference_cents, 0),
      explanation: status === PASS ? `Every ${what} ties its GL account at ${dayLabel(r.as_of)} (${rows.map(fmtRow).join('; ')}).`
        : `${bad.length ? `Control account(s) out of tie: ${bad.map(fmtRow).join('; ')}. ` : ''}${unregBad.length ? `Not yet a control account (transition): ${unregBad.map((w) => `${fmtRow(w)}, ${w.unsupported_lines} line(s) without subsidiary detail`).join('; ')}.` : ''}`,
      drill, action: 'Link each line to its accrual item or recognition schedule from the evidence (Kat prepares the exact links and lists the rest); register the account when its subsidiary ledger ties. Never post a balancing entry.',
      evidence: { rows: rows.map((w) => [w.account_number, w.fund_code, w.gl_cents, w.subledger_cents, w.registered]) },
    }));
  };
  tie('ACC-01', 'Accrued expenses tie their accrual items', 'accrued', 'accrual items');
  tie('PPD-01', 'Prepaid expenses tie their recognition schedules', 'prepaid', 'recognition schedules');
  const accLines = (x.exceptions || []).filter((e) => e.position === 'accrued_expense'); const ppdLines = (x.exceptions || []).filter((e) => e.position === 'prepaid_expense');
  if (r.accrued.by_account_fund.length) out.push(control('ACC-02', 'Accrued and prepaid expenses', 'No stale accrual', r.stale_items.length ? WARNING : PASS, {
    count: r.stale_items.length, amount_cents: r.stale_items.reduce((t, i) => t + i.open_cents, 0),
    explanation: r.stale_items.length ? `${r.stale_items.length} accrual(s) open past their limit or after their bill was booked: ${r.stale_items.slice(0, 6).map((i) => `${i.vendor || 'vendor'} ${i.service_period_start} to ${i.service_period_end} ${$(i.open_cents)} (${i.stale_reason})`).join('; ')}.`
      : `${r.items.filter((i) => i.open_cents).length} open accrual item(s), none stale.`,
    drill, action: 'Clear each stale accrual against its invoice or payment, or adjust it with its basis; an accrual never stays open after its obligation is settled.',
    evidence: { stale: r.stale_items.slice(0, 20).map((i) => [i.id, i.vendor, i.open_cents, i.stale_reason]) } }));
  if (accLines.length || ppdLines.length) out.push(control('ACC-03', 'Accrued and prepaid expenses', 'Every accrued / prepaid line is supported (exceptions for Kat)', WARNING, {
    count: accLines.length + ppdLines.length, amount_cents: [...accLines, ...ppdLines].reduce((t, e) => t + e.amount_cents, 0),
    explanation: `${x.exact_links} line(s) can be linked from exact evidence; ${accLines.length + ppdLines.length} cannot and need Kat's evidence: ${[...accLines, ...ppdLines].slice(0, 6).map((e) => `${e.reference} ${e.account_number} ${$(e.amount_cents)}`).join('; ')}.`,
    drill, action: 'Resolve each with its evidence (the accrual\'s vendor, service period and basis, or the prepaid\'s schedule); never plug.', evidence: { exceptions: [...accLines, ...ppdLines].slice(0, 30).map((e) => [e.reference, e.account_number, e.amount_cents]) } }));
  const flagged = r.schedules.filter((s) => s.flags.length);
  if (r.prepaid.by_account_fund.length) out.push(control('PPD-02', 'Accrued and prepaid expenses', 'Every prepaid balance has an approved schedule', flagged.length ? BLOCK : PASS, {
    count: flagged.length, explanation: flagged.length ? `${flagged.map((s) => `${s.description}: ${s.flags.join(', ')}`).slice(0, 6).join('; ')}.` : `${r.schedules.filter((s) => s.unamortized_cents).length} schedule(s) hold the prepaid balance; each is approved and non-negative.`,
    drill, action: 'Approve the draft schedule (coverage and monthly recognition), or correct the schedule that went negative.', evidence: { flagged: flagged.map((s) => [s.id, s.flags]) } }));
  return out;
}

// ------------------------------------------------- Kat's financial statement review (Ed 2026-12-01)
// lib/close/statement_review: the statements' substance before they reach the owner. One control per point of Ed's
// review (fund classification, budget mapping, chart hygiene, gaps, unusual entries, variance explanations,
// presentation). An accounting error BLOCKs until its correction (Kat's journal-entry run, prepared, never posted) is
// approved and posted, or the owner overrides with a reason; a reporting issue or a variance explanation is a WARNING
// the owner accepts. Every result names its owner and Kat's deadline; past it, the finding escalates to the owner.
const FS_CONTROLS = [
  ['FS-01', 'Revenue and expenses are in the right fund'],
  ['FS-02', 'Actuals are recorded in the accounts the budget uses'],
  ['FS-03', 'No duplicate or overlapping accounts and no unexplained negative expense'],
  ['FS-04', 'Budgeted expenses with little or no actual are explained'],
  ['FS-05', 'Large lump entries are on schedule and verified against the bank'],
  ['FS-06', 'Material budget variances carry an explanation from the records'],
  ['FS-07', 'Statement descriptions are clean'],
];
const FS_GROUP = 'Financial statement review';
function statementReviewControls(sr, f, L) {
  if (!sr) return [];
  const { analyzeStatementReview } = require('./statement_review');
  const drill = { label: 'Close readiness', href: L.trial.href.replace('view=trial', 'view=close') };
  // Not run in this checklist: the last review's results carry while the books are unchanged; otherwise not current.
  if (sr.carried) return FS_CONTROLS.map(([code]) => sr.carried.results.find((r) => r.code === code)).filter(Boolean).map((r) => ({ ...r, carried_from_run: sr.carried.run_id }));
  if (sr.not_current) return FS_CONTROLS.map(([code, label]) => ({ ...control(code, FS_GROUP, label, WARNING, { explanation: `Financial statement review not current: ${sr.not_current.reason}. Ed or Amanda requests it for this month (or starts the month-end close).`, drill, action: 'Request the financial statement review for this association and month.', evidence: { not_current: sr.not_current.reason } }), not_current: true }));
  if (sr.error) return FS_CONTROLS.map(([code, label]) => control(code, FS_GROUP, label, BLOCK, { explanation: `The financial statement review could not read the books: ${sr.error}.`, drill, action: 'Fix the read and run the review again; a failed read is never a clean review.', evidence: { error: true } }));
  const review = sr.review || analyzeStatementReview(sr.facts, { recurring: sr.recurring || null });
  const C = { accounting_error: 'Accounting error', reporting_issue: 'Reporting issue', legitimate_variance: 'Legitimate variance' };
  return FS_CONTROLS.map(([code, label]) => {
    const xs = review.findings.filter((x) => x.code === code);
    const errs = xs.filter((x) => x.classification === 'accounting_error');
    const status = errs.length ? BLOCK : xs.length ? WARNING : PASS;
    const r = control(code, FS_GROUP, label, status, {
      count: xs.length, amount_cents: xs.length ? xs.reduce((t, x) => t + Math.abs(Number(x.amount_cents || 0)), 0) : null,
      explanation: xs.length ? xs.slice(0, 8).map((x) => `[${C[x.classification]}] ${x.title}. ${x.cause}`).join(' ') + (xs.length > 8 ? ` And ${xs.length - 8} more.` : '')
        : `Nothing found for ${monthLabel(f.period_end)}.`,
      drill, action: xs.length ? xs.map((x) => x.action).filter((v, i, a) => a.indexOf(v) === i).slice(0, 4).join(' ') : null,
      evidence: { review_version: review.version, findings: xs.map((x) => ({ key: x.key, point: x.point, classification: x.classification, accounts: x.accounts, amount_cents: x.amount_cents, title: x.title, cause: x.cause, action: x.action, sources: x.sources || [], detail: x.detail || undefined,
        correction: x.correction ? { items: x.correction.items.map((i) => ({ id: i.id, posting_date: i.posting_date, prior_period_through: i.prior_period_through || null, label: i.label, lines: i.lines.map((l) => [l.account_number, l.fund_code, l.debit_cents, l.credit_cents]) })), total_cents: x.correction.total_cents } : null })) },
    });
    return { ...r, owner: errs.length ? 'Kat (prepares) / Ed (approves)' : 'Kat', due: review.due };
  });
}

// ------------------------------------------------- periods before the GL cutover (Ed 2026-11-29)
// A month that ends before communities.gl_cutover_date is the prior system's period (Vantaca): trustEd's books start
// from the conversion and its opening positions. Such a month is checked only for the conversion tie-out (CONV-*) and
// the opening-position ties (the converted trial balance balances; AR, owner credits, AP, accrued / prepaid and
// interfund tie their GL accounts at the conversion date). The operating close controls (bank reconciliations,
// statements, source feeds, schedules, cutoff, recurring expenses) are not applicable: they belong to months trustEd
// keeps. They are still listed, marked "not applicable before cutover", so the month shows what was and was not checked.
const PRE_CUTOVER_CODES = new Set(['GL-01', 'GL-02', 'GL-06', 'AR-01', 'AR-02', 'AR-03', 'AR-04', 'AR-05', 'AP-01', 'ACC-01', 'PPD-01', 'IF-01', 'CONV-01', 'CONV-02']);
const cutoverOf = (community) => (community && community.gl_cutover_date && /^\d{4}-\d{2}-\d{2}/.test(String(community.gl_cutover_date)) ? String(community.gl_cutover_date).slice(0, 10) : null);
function beforeCutover(community, f) { const c = cutoverOf(community); return !!(c && String(f.period_end).slice(0, 10) < c); }
function notApplicableBeforeCutover(r, cutover, f) {
  return { ...control(r.code, r.group, r.label, PASS, {
    explanation: `Not applicable before cutover: ${monthLabel(f.period_end)} is the prior system's period. trustEd's books start from the conversion opening positions effective ${dayLabel(cutover)}, so this month is checked only for the conversion tie-out and the opening-position ties.`,
    drill: r.drill, evidence: { not_applicable: 'before_cutover', gl_cutover_date: cutover, period_end: String(f.period_end).slice(0, 10) } }), not_applicable: 'before_cutover' };
}

function evaluateClose(input) {
  const f = input.facts;
  const L = links(input.community.id, f.period_end);
  const all = [
    ...glControls(f, L),
    ...cashControls(input.bank || {}, f, L),
    ...arControls(input.ar, L),
    ...apControls(input.ap || {}, L),
    ...vendorActivityControls(input.vendor_activity, f, L),
    ...recognitionControls(input.recognition || {}, f, L),
    ...cutoffControls(input.cutoff ? { ...input.cutoff, homeowner_ledger: !!(input.sources && input.sources.homeowner && input.sources.homeowner.applies) } : null, f, L),
    ...interfundControls(input.interfund, L),
    ...expenseControls(input.expenses, f, L),
    ...expenseSubledgerControls(input.expense_subledgers, L),
    ...conversionControls(input.conversion || {}, L),
    ...dataControls(input.sources || {}, input.bank || {}, input.recognition || {}, f, L, input.cutoff || null),
    ...statementReviewControls(input.statement_review, f, L),
  ];
  const pre = beforeCutover(input.community, f);
  const cutover = cutoverOf(input.community);
  const results = pre ? all.map((r) => (PRE_CUTOVER_CODES.has(r.code) ? r : notApplicableBeforeCutover(r, cutover, f))) : all;
  const summary = { pass: 0, warning: 0, block: 0, total: results.length, not_applicable: 0 };
  for (const r of results) { summary[r.status.toLowerCase()] += 1; if (r.not_applicable) summary.not_applicable += 1; }
  return { results, summary, engine_version: ENGINE_VERSION, scope: pre ? { before_cutover: true, gl_cutover_date: cutover } : { before_cutover: false, gl_cutover_date: cutover } };
}

module.exports = { evaluateClose, ENGINE_VERSION, STALE_CHECK_DAYS, PRE_CUTOVER_CODES, hash, _test: { vendorActivityControls, glControls, cashControls, arControls, apControls, recognitionControls, conversionControls, dataControls, cutoffControls, interfundControls, expenseControls, statementReviewControls }, FS_CONTROLS };

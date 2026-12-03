// ============================================================================
// lib/authorization/standing_rules.js  (Ed 2026-11-28: standing delegated authority)
// ----------------------------------------------------------------------------
// PURE rules of the standing-authority channel (lib/authorization/standing.js).
// No I/O: every decision here is testable from facts alone.
//
//   classes        which action class a run, a run item or a module action is
//   restricted     the classes that ALWAYS go to the owner through Tessa (the same
//                  list the database refuses to grant, migration 596)
//   evidence       every posting carries an explanation and a source
//   unusual        the detector that routes a transaction to Amanda's independent
//                  review instead of posting it
//   decide         execute / review / escalate / refuse, from the facts
//   approverLabel  "Kat Reed (AI accounting manager) under standing authority <id>":
//                  the AI employee and the authority, never a person's identity
//
// The policy itself (who holds which class, scope, limits, conditions) is DATA in
// delegated_authorities; nothing here grants authority.
// ============================================================================

const RESTRICTED = new Set(['refund', 'write_off', 'waiver', 'homeowner_credit', 'legal_posting_reversal', 'cash_transfer', 'payment_release', 'check_run', 'payout',
  'disbursement', 'vendor_bank_change', 'policy_change', 'rate_change', 'chart_of_accounts_change', 'discretionary_decision', 'period_close', 'period_reopen']);

const PERSONAS = {
  kat: { id: 'ai-team:kat', label: 'Kat Reed (AI accounting manager)' },
  emma: { id: 'ai-team:emma', label: 'Emma (AI accounts payable)' },
  reese: { id: 'ai-team:reese', label: 'Reese (AI resale and closings)' },
  amanda: { id: 'ai-team:amanda', label: 'Amanda (AI community manager)' },
};

// PAUSED classes. Interest was paused on 2026-12-01 and RESTORED on 2026-12-02 (Ed: "Interest should be a standard
// automated accounting function, not an approval workflow ... Remove the temporary approval restrictions that are
// preventing routine interest posting without removing the underlying accounting safeguards"). Interest now executes
// under Kat's standing interest authority ONLY through its hard gates (interestGateProblems below, enforced in
// lib/authorization/standing and again in monthly_runs.approveAndPost): the association's configured rate and grace
// match the documented decision; never Eaglewood; the month's payment history verified (the run's own blocking checks);
// no duplicate (the engine's once-per-owner-month guard and the posting reference); bankruptcy, returned payments and
// recorded holds held per owner (never included by default); open periods only; every posting audited and
// reversible. Waivers and credits stay restricted (itemClass). Re-pausing is a code change: add 'interest' here.
const PAUSED = new Set([]);
const PAUSE_REASON = 'interest posting under standing authority is paused by the owner: every interest run, correction and catch-up waits for his own approval';
// Never interest under standing authority here (Ed 2026-12-02: "Exclude Eaglewood").
const INTEREST_EXCLUDED_CODES = Object.freeze(['1003']);
/**
 * PURE: the hard gates of standing interest for one association. -> [problem text] (empty = may execute)
 *   community   { account_code, management_status }
 *   policyCheck the documented-decision check of the association's interest policy (interest_review.policyCheck)
 */
function interestGateProblems({ community = null, policyCheck = null } = {}) {
  const out = [];
  if (!community) out.push('the association is unknown');
  else {
    if (INTEREST_EXCLUDED_CODES.includes(String(community.account_code || ''))) out.push(`${community.name || 'this association'} is excluded from standing interest (owner instruction)`);
    if (['archived', 'terminated', 'terminating', 'prospect'].includes(String(community.management_status || ''))) out.push(`${community.name || 'this association'} is ${community.management_status}`);
  }
  if (!policyCheck || !policyCheck.ok) out.push(`interest policy: ${(policyCheck && policyCheck.text) || 'not configured'}`);
  return out;
}
function isPaused(cls) { return PAUSED.has(String(cls || '')); }

// Does this run carry interest of any kind? A monthly interest run, or a journal-entry run with an
// interest correction or catch-up item (homeowner charge_category 'interest', corrects_month, intcorr- ids).
// PURE; used by the executor (monthly_runs.approveAndPost) as the last line of the pause.
function isInterestWork(run) {
  if (!run) return false;
  if (run.process === 'interest') return true;
  const pv = run.preview || {};
  const items = [...(Array.isArray(pv.submitted) ? pv.submitted : []), ...(Array.isArray(pv.items) ? pv.items : [])];
  return items.some((i) => i && (/^intcorr-/.test(String(i.id || '')) || (i.homeowner && (i.homeowner.charge_category === 'interest' || i.homeowner.corrects_month))));
}

// A Kat run's class follows its process.
const PROCESS_CLASS = { journal_entry: 'journal_entry', cutoff_adjustment: 'accrual', recognition: 'recognition', reclassification: 'reclassification',
  interest: 'interest', bank_reconciliation: 'bank_reconciliation', account_reconciliation: 'account_reconciliation' };

// The owner-authorization request scopes and the standing class each maps to (Tessa's request path
// is refused for a covered class unless the item was escalated).
const SCOPE_CLASS = { check_receipt_records: 'check_receipt_record', check_receipt_allocations: 'check_allocation', ap_autodraft_records: 'ap_autodraft_record',
  closing_packages: 'ownership_transfer', legal_posting_reversals: 'legal_posting_reversal' };

/**
 * The class of ONE prepared item of a run. Journal-entry items are classified by what they do:
 * a void / linked correction / owner-ledger repair is a correction; a homeowner CHARGE is an
 * assessment charge; an interest correction (corrects_month) is interest under the policy; any
 * other homeowner CREDIT reduces what a member owes and is a restricted homeowner credit (waiver).
 */
function itemClass(process, item = {}) {
  if (process !== 'journal_entry') return PROCESS_CLASS[process] || null;
  if (item.void_journal || item.void_lineless || item.corrects || item.link_correction || item.ledger_only || item.attach_owner_row) return 'correction';
  // Subsidiary-ledger classification between an owner's positions (control accounts, 2026-11-28).
  if (Array.isArray(item.entries) && item.entries.some((e) => (e.classifications || []).length) && !item.entries.some((e) => (e.lines || []).length)) return 'reclassification';
  const h = item.homeowner;
  if (h) {
    // An interest CREDIT reduces what a member owes: a waiver or credit is the owner's decision (Ed 2026-12-02), never
    // standing interest.
    if (h.kind === 'credit') return 'homeowner_credit';
    if (h.corrects_month || h.charge_category === 'interest') return 'interest';
    // An attorney fee billed to an owner (Ed 2026-12-02): through the legal bill-back with the owner's approval,
    // never a routine charge. No standing authority covers this class, so it always escalates to him.
    if (h.charge_category === 'attorney_fee' || h.charge_category === 'attorney_fee_other') return 'legal_billback';
    return 'assessment_charge';
  }
  return 'journal_entry';
}

function isRestricted(cls) { return RESTRICTED.has(String(cls || '')); }

/** The active authority for (persona, class) that covers this community, or null. */
function activeAuthority(authorities, persona, cls, communityId = null) {
  return (authorities || []).find((a) => a.persona === persona && a.action_class === cls && !a.revoked_at && !a.superseded_at
    && (a.scope_all_communities || !communityId || (a.scope_community_ids || []).includes(communityId))) || null;
}

/** "Kat Reed (AI accounting manager) under standing authority <id> (<class> vN)". Never contains a person's identity. */
function approverLabel(persona, authority) {
  const p = PERSONAS[persona];
  if (!p) throw Object.assign(new Error(`standing authority executes only for an AI teammate (got ${persona})`), { code: 'not_teammate' });
  if (!authority || !authority.id) throw Object.assign(new Error('a standing-authority approval names its authority'), { code: 'approval_required' });
  const lbl = `${p.label} under standing authority ${authority.id} (${authority.action_class} v${authority.version || 1})`;
  if (lbl.includes('@')) throw Object.assign(new Error("a standing-authority approver is never a person's identity"), { code: 'approval_required' });
  return lbl;
}

// ---- evidence -----------------------------------------------------------------
const DOC_KEYS = ['document_id', 'source_document_id', 'library_document_id', 'email_id', 'message_id', 'internet_message_id', 'receipt_id', 'bank_transaction_id', 'invoice_id', 'statement_id', 'run_id'];
/** Does the evidence point at a document (not only free text)? */
function hasDocument(ev = {}) {
  if (!ev || typeof ev !== 'object') return false;
  if (DOC_KEYS.some((k) => String(ev[k] || '').trim())) return true;
  return /^(doc|document|email|bank|receipt|library|invoice|statement|ledger|schedule|policy|run|packet)[:\s#-]/i.test(String(ev.source || '').trim());
}
/** Explanation of the work: the explicit explanation, else the entry basis. */
function explanationOf(ev = {}) { return String((ev && (ev.explanation || ev.basis)) || '').trim(); }
/** Problems with the evidence of one posting (empty = supported). */
function evidenceProblems(ev) {
  const out = [];
  if (explanationOf(ev).length < 10) out.push('no explanation of the entry (10+ characters)');
  if (!String((ev && ev.source) || '').trim() && !hasDocument(ev)) out.push('no supporting source or document');
  return out;
}

// ---- the unusual-transaction detector -----------------------------------------
const CASH = (a) => !!a && (a.account_subtype === 'cash' || /^10\d\d/.test(String(a.account_number || '')));
const WRITE_OFF = (a) => !!a && /bad debt|write.?off|allowance for (doubtful|uncollectible)/i.test(String(a.account_name || ''));
const INTERFUND = (a) => !!a && (/interfund|due (to|from)/i.test(String(a.account_name || '')) || a.account_subtype === 'interfund');
const EQUITY = (a) => !!a && a.account_type === 'equity';
const dayNum = (d) => Math.floor(Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`) / 864e5);

/**
 * PURE: why this transaction is unusual. facts = {
 *   amount_cents, today (YYYY-MM-DD), manual (a hand-prepared entry, not a module posting),
 *   entries: [{ posting_date, lines: [{ account_number, debit_cents, credit_cents }] }],
 *   accounts: { [number]: { account_number, account_name, account_type, account_subtype } },
 *   accountUsage: { [number]: posted line count in this community } (omit to skip),
 *   vendorAccounts: [numbers this vendor was coded to before] (omit to skip), evidence,
 * }, cond = the authority's conditions (materiality_cents, backdate_days).
 * -> [{ code, route: 'review' | 'escalate', text }]
 */
function detectUnusual(facts = {}, cond = {}) {
  const flags = [];
  const add = (code, route, text) => { if (!flags.some((f) => f.code === code)) flags.push({ code, route, text }); };
  const amt = Number(facts.amount_cents || 0);
  const usd = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (cond.materiality_cents && amt > Number(cond.materiality_cents)) add('over_materiality', 'review', `${usd(amt)} is over the ${usd(cond.materiality_cents)} materiality threshold`);
  const accounts = facts.accounts || {};
  const entries = facts.entries || [];
  const today = facts.today ? String(facts.today).slice(0, 10) : null;
  const back = Number(cond.backdate_days || 0);
  for (const e of entries) {
    const lines = e.lines || [];
    const pd = String(e.posting_date || '').slice(0, 10);
    if (today && back && /^\d{4}-\d{2}-\d{2}$/.test(pd) && pd.slice(0, 7) < today.slice(0, 7) && dayNum(today) - dayNum(pd) > back) add('backdated', 'review', `dated ${pd}, more than ${back} days into a prior period`);
    const cash = new Map();
    for (const l of lines) {
      const a = accounts[l.account_number] || { account_number: l.account_number };
      const net = Number(l.debit_cents || 0) - Number(l.credit_cents || 0);
      if (WRITE_OFF(a)) add('write_off_account', 'escalate', `touches ${a.account_number} ${a.account_name || ''}: a write-off is the owner's decision`.trim());
      if (EQUITY(a)) add('equity_account', 'review', `touches equity / fund balance ${a.account_number}`);
      if (INTERFUND(a)) add('interfund_account', 'review', `touches interfund ${a.account_number}`);
      if (CASH(a)) cash.set(String(a.account_number), (cash.get(String(a.account_number)) || 0) + net);
      if (facts.accountUsage && Number(facts.accountUsage[l.account_number] || 0) === 0) add('account_never_used', 'review', `${l.account_number} has never been used in this association`);
      if (facts.vendorAccounts && a.account_type === 'expense' && !facts.vendorAccounts.includes(String(l.account_number))) add('vendor_new_account', 'review', `this vendor was never coded to ${l.account_number} before`);
    }
    const nets = [...cash.values()];
    if (cash.size >= 2 && nets.some((v) => v > 0) && nets.some((v) => v < 0)) add('cash_between_accounts', 'review', 'moves cash between bank or fund accounts');
  }
  if (facts.manual && amt >= 100000 && amt % 10000 === 0 && !hasDocument(facts.evidence)) add('round_amount_no_document', 'review', `a round ${usd(amt)} manual entry with no supporting document`);
  return flags;
}

/**
 * PURE: the decision for one standing-authority attempt.
 *   authority      the active authority (null = none covers it)
 *   classes        every class the work touches (the run class and each item's)
 *   covered        (cls) => an active executing authority covers it
 *   problems       validation failures (unbalanced, inactive account, duplicate, closed period, changed)
 *   unsupported    evidence problems
 *   flags          detectUnusual output
 *   amount_cents, used_today_cents
 *   reviewed       an independent review cleared it (Amanda): review flags no longer stop it
 * -> { decision: 'execute' | 'review' | 'escalate' | 'refuse', reasons: [{ code, text }] }
 * Order: restricted and missing authority escalate; validation failures refuse (nothing posts, the
 * owner is not asked to approve an invalid entry); limits escalate; write-off accounts escalate;
 * unsupported or unusual work goes to independent review unless already reviewed.
 */
function decide({ authority = null, classes = [], covered = () => true, problems = [], unsupported = [], flags = [], amount_cents = 0, used_today_cents = 0, reviewed = false } = {}) {
  const r = (code, text) => ({ code, text });
  const restricted = classes.filter(isRestricted);
  if (restricted.length) return { decision: 'escalate', reasons: restricted.map((c) => r('restricted_class', `${c} is reserved for the owner`)) };
  const paused = [...new Set(classes.filter(isPaused))];
  if (paused.length) return { decision: 'escalate', reasons: paused.map(() => r('interest_posting_paused', PAUSE_REASON)) };
  if (!authority) return { decision: 'escalate', reasons: [r('no_standing_authority', 'no active standing authority covers this work')] };
  if (authority.executes === false) return { decision: 'escalate', reasons: [r('not_executable', `${authority.action_class} is exercised by its own module, not this channel`)] };
  const uncovered = [...new Set(classes)].filter((c) => !covered(c));
  if (uncovered.length) return { decision: 'escalate', reasons: uncovered.map((c) => r('class_not_covered', `no active standing authority for ${c}`)) };
  if (problems.length) return { decision: 'refuse', reasons: problems.map((p) => r('validation', String(p))) };
  const amt = Number(amount_cents || 0);
  if (authority.per_transaction_cents != null && amt > Number(authority.per_transaction_cents)) return { decision: 'escalate', reasons: [r('over_limit', `${amt} cents is over the ${authority.per_transaction_cents} cent standing limit`)] };
  if (authority.per_day_cents != null && Number(used_today_cents || 0) + amt > Number(authority.per_day_cents)) return { decision: 'escalate', reasons: [r('over_daily_limit', `today's standing total would exceed ${authority.per_day_cents} cents`)] };
  const esc = flags.filter((f) => f.route === 'escalate');
  if (esc.length) return { decision: 'escalate', reasons: esc.map((f) => r(f.code, f.text)) };
  if (!reviewed) {
    const rev = [...unsupported.map((u) => r('unsupported', u)), ...flags.filter((f) => f.route === 'review').map((f) => r(f.code, f.text))];
    if (rev.length) return { decision: 'review', reasons: rev };
  } else if (unsupported.length) {
    // A review cannot supply missing evidence: an entry still needs its explanation and source to post.
    return { decision: 'refuse', reasons: unsupported.map((u) => r('unsupported', u)) };
  }
  return { decision: 'execute', reasons: [] };
}

/**
 * The approval phrase written into a posting's notes, true to its channel: "Approved in-app by <owner>"
 * only for the signed-in click; "Posted by <AI employee> under standing authority <id>" for standing
 * authority; "Approved by <approver>" for an owner authorization (the approver names email or chat).
 */
function approvalNote(approver, approval, { lower = false } = {}) {
  const ch = approval && approval.channel;
  const t = ch === 'in_app' ? `Approved in-app by ${approver}` : ch === 'standing_authority' ? `Posted by ${approver}` : `Approved by ${approver}`;
  return lower ? t.charAt(0).toLowerCase() + t.slice(1) : t;
}

module.exports = { approvalNote, RESTRICTED, PAUSED, PAUSE_REASON, INTEREST_EXCLUDED_CODES, interestGateProblems, isPaused, isInterestWork, PERSONAS, PROCESS_CLASS, SCOPE_CLASS, itemClass, isRestricted, activeAuthority, approverLabel, hasDocument, explanationOf, evidenceProblems, detectUnusual, decide };

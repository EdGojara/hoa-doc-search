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
  // A credit to an owner is classified by its SUBSTANCE before anything else (Ed 2026-12-03, closing the gap where a
  // homeowner credit that named an entry it "corrects" was classed a routine correction): receipt application, a policy
  // fee correction that passed every gate, or a restricted homeowner credit. Never 'correction'.
  // Ed 2026-12-03: "Kat is authorized to automatically recalculate and reverse excess interest when a previously
  // unidentified or missing payment is applied ... This is an accounting correction, not a discretionary credit or
  // waiver. No additional approval from me is required." The interest engine's own recalculation reversal is interest.
  if (isInterestReversal(item)) return 'interest';
  const hc = item.homeowner && item.homeowner.kind === 'credit';
  if (hc) {
    if (isReceiptApplication(item)) return 'receipt_application';
    if (isPolicyFeeCorrection(item)) return 'policy_fee_correction';
    return 'homeowner_credit';
  }
  // Owner activity posted as signed owner items: a negative item (a credit to an owner) that is not a receipt with its
  // identity is a homeowner credit, whatever else the entry does.
  if (ownerItemCredits(item)) return 'homeowner_credit';
  if (item.void_journal || item.void_lineless || item.corrects || item.link_correction || item.ledger_only || item.attach_owner_row) return 'correction';
  // Subsidiary-ledger classification between an owner's positions (control accounts, 2026-11-28).
  if (Array.isArray(item.entries) && item.entries.some((e) => (e.classifications || []).length) && !item.entries.some((e) => (e.lines || []).length)) return 'reclassification';
  const h = item.homeowner;
  if (h) {
    // An interest CREDIT reduces what a member owes: a waiver or credit is the owner's decision (Ed 2026-12-02), never
    // standing interest.
    // Applying cash ALREADY RECEIVED (Ed 2026-12-03: "Applying cash already received is not a discretionary homeowner
    // credit"): a credit that carries its receipt identity and only moves that receipt from unidentified receipts (2420)
    // or cash onto the owner's receivable. Anything else that credits an owner stays a restricted homeowner credit.
    if (h.corrects_month || h.charge_category === 'interest') return 'interest';
    // An attorney fee billed to an owner (Ed 2026-12-02): through the legal bill-back with the owner's approval,
    // never a routine charge. No standing authority covers this class, so it always escalates to him.
    if (h.charge_category === 'attorney_fee' || h.charge_category === 'attorney_fee_other') return 'legal_billback';
    return 'assessment_charge';
  }
  return 'journal_entry';
}

/**
 * PURE: is this homeowner credit the application of a receipt already received? All of:
 *   the owner credit names its receipt (homeowner.receipt.source_system and source_reference), it is not an
 *   interest, waiver or adjustment category, and every entry is exactly one credit to the receivable (1300) offset by
 *   one equal debit to unidentified receipts (2420) or a cash account (10xx). Nothing else qualifies.
 */
/**
 * PURE: is this the interest engine's recalculation reversal (lib/accounting/interest_corrections)? All of: an intcorr-
 * item for an interest month (homeowner charge_category 'interest' with corrects_month), and every entry only debits an
 * income account (4xxx) and credits the receivable (1300) by the same amount. A waiver, a fee or anything else never qualifies.
 */
function isInterestReversal(item = {}) {
  const h = item && item.homeowner;
  if (!/^intcorr-/.test(String((item && item.id) || '')) || !h || h.charge_category !== 'interest' || !h.corrects_month) return false;
  const entries = Array.isArray(item.entries) && item.entries.length ? item.entries : (Array.isArray(item.lines) ? [{ lines: item.lines }] : []);
  if (!entries.length) return false;
  return entries.every((e) => {
    const ls = e.lines || []; if (!ls.length) return false;
    let dr = 0, cr = 0;
    for (const l of ls) {
      const d = Number(l.debit_cents || 0), c = Number(l.credit_cents || 0), n = String(l.account_number || '');
      if (d > 0 && c === 0 && /^4\d{3}$/.test(n)) dr += d;
      else if (c > 0 && d === 0 && n === '1300') cr += c;
      else return false;
    }
    return dr > 0 && dr === cr;
  });
}
const RECEIPT_OFFSET = (n) => String(n) === '2420' || /^10\d\d$/.test(String(n));
function isReceiptApplication(item = {}) {
  const h = item && item.homeowner;
  if (!h || h.kind !== 'credit') return false;
  const rc = h.receipt || {};
  if (!String(rc.source_system || '').trim() || !String(rc.source_reference || '').trim()) return false;
  if (['interest', 'waiver', 'adjustment', 'credit', 'write_off'].includes(String(h.charge_category || ''))) return false;
  const entries = Array.isArray(item.entries) && item.entries.length ? item.entries : (Array.isArray(item.lines) ? [{ lines: item.lines }] : []);
  if (!entries.length) return false;
  return entries.every((e) => {
    const lines = e.lines || [];
    if (lines.length !== 2 || (e.owner_items || []).length || (e.classifications || []).length) return false;
    const cr = lines.find((l) => Number(l.credit_cents || 0) > 0 && !Number(l.debit_cents || 0));
    const dr = lines.find((l) => Number(l.debit_cents || 0) > 0 && !Number(l.credit_cents || 0));
    return !!(cr && dr && String(cr.account_number) === '1300' && RECEIPT_OFFSET(dr.account_number) && Number(cr.credit_cents) === Number(dr.debit_cents));
  });
}

/**
 * PURE: a policy fee correction (lib/accounting/policy_fee_corrections) is a homeowner credit whose prepared proposal
 * carries the gate's verdict (journal_entry_runs sets policy_correction only when every gate passed, and re-checks it
 * before posting): the computed correction = original - policy cap, a document, a section, the original entry, one
 * 1300 credit of exactly that amount offset by one debit. Anything else is not.
 */
function isPolicyFeeCorrection(item = {}) {
  const h = item && item.homeowner; const pc = item && item.policy_correction;
  if (!h || h.kind !== 'credit' || !pc || pc.gate !== 'passed') return false;
  const corr = Number(pc.correction_cents);
  if (!(corr > 0) || corr !== Number(pc.original_cents) - Number(pc.cap_cents)) return false;
  if (!pc.policy_document_id || !String(pc.policy_section || '').trim() || !pc.original_je_id || !pc.original_txn_id) return false;
  if (Number(h.amount_cents || corr) !== corr) return false;
  const entries = Array.isArray(item.entries) && item.entries.length ? item.entries : (Array.isArray(item.lines) ? [{ lines: item.lines }] : []);
  if (entries.length !== 1) return false;
  const lines = entries[0].lines || [];
  if (lines.length !== 2 || (entries[0].owner_items || []).length || (entries[0].classifications || []).length) return false;
  const cr = lines.find((l) => String(l.account_number) === '1300' && Number(l.credit_cents || 0) === corr && !Number(l.debit_cents || 0));
  const dr = lines.find((l) => String(l.account_number) !== '1300' && Number(l.debit_cents || 0) === corr && !Number(l.credit_cents || 0));
  return !!(cr && dr && String(dr.account_number) === String(pc.offset_account || dr.account_number));
}

/** PURE: does the entry credit an owner through signed owner items (a negative item without a receipt identity)? */
function ownerItemCredits(item = {}) {
  const entries = Array.isArray(item.entries) ? item.entries : [];
  const own = [...(item.owner_items || []), ...entries.flatMap((e) => e.owner_items || [])];
  return own.some((o) => Number(o.amount_cents) < 0 && !(o.receipt && String(o.receipt.source_system || '').trim() && String(o.receipt.source_reference || '').trim()));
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
const DOC_KEYS = ['document_id', 'source_document_id', 'library_document_id', 'email_id', 'message_id', 'internet_message_id', 'receipt_id', 'bank_transaction_id', 'invoice_id', 'statement_id', 'run_id',
  // Ed 2026-12-03: "Recognize the existing supporting evidence fields without weakening the evidence requirements": the
  // records Kat's financial statement review and corrections already cite (a posted entry, a payables bill, an insurance
  // program, an approved budget). Each names a record in trustEd, never free text.
  'source_reference', 'ap_invoice_id', 'journal_entry_id', 'program_id', 'budget_id'];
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
 *   deliveredThrough: the last period end whose financial statements were already delivered (omit = none),
 *   bankMatched: every cash leg of this unit is matched to an imported bank line (a transfer that already happened),
 *   receivables: [receivable control account numbers] (omit = 13xx other than the 1305 allowance),
 *   linked: the unit is a validated correction linked to its original entry (void, corrects, link_correction),
 *   ownerActivity: the unit posts owner activity through the subsidiary ledger (homeowner item),
 * }, cond = the authority's conditions (materiality_cents, backdate_days if still recorded).
 * -> [{ code, route: 'review' | 'escalate', text }]
 */
const RECEIVABLE = (n, list) => (Array.isArray(list) && list.length ? list.map(String).includes(String(n)) : /^13\d\d$/.test(String(n)) && String(n) !== '1305');
const WRITE_OFF_OFFSET = (n, a) => (a && (a.account_type === 'equity' || a.account_type === 'expense' || WRITE_OFF(a))) || /^3\d\d\d$/.test(String(n)) || String(n) === '1305' || /^[56]\d\d\d$/.test(String(n));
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
    // Ed 2026-12-03: "If financial statements have already been delivered, Amanda should review the correction before
    // posting." An entry dated on or before a delivered period end changes what was delivered (the balance sheet and the
    // year to date carry it), so it waits for Amanda's review; the closed-period lock still refuses closed months.
    const dt = facts.deliveredThrough ? String(facts.deliveredThrough).slice(0, 10) : null;
    if (dt && /^\d{4}-\d{2}-\d{2}$/.test(pd) && pd <= dt) add('statements_delivered', 'review', `dated ${pd}: the financial statements through ${dt} were already delivered`);
    // Write-off in substance (Ed 2026-12-03: "Distinguish legitimate accounting corrections and reversals from actual
    // write-offs"): a receivable credited against equity, an expense or the allowance, with no receipt and no owner
    // activity, removes an amount owed. It is the owner's decision whatever its accounts are named. A validated correction
    // linked to its original entry (void, corrects, link_correction) is not a write-off.
    if (!facts.linked && !facts.ownerActivity) {
      const credited = lines.filter((l) => Number(l.credit_cents || 0) > 0 && RECEIVABLE(l.account_number, facts.receivables));
      const offsets = lines.filter((l) => Number(l.debit_cents || 0) > 0 && WRITE_OFF_OFFSET(l.account_number, accounts[l.account_number]));
      const received = lines.some((l) => Number(l.debit_cents || 0) > 0 && (CASH(accounts[l.account_number] || { account_number: l.account_number }) || String(l.account_number) === '2420'));
      if (credited.length && offsets.length && !received) add('write_off_substance', 'escalate', `credits receivable ${credited.map((l) => l.account_number).join(', ')} against ${offsets.map((l) => l.account_number).join(', ')} with no receipt: a write-off is the owner's decision`);
    }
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
    // A transfer the bank statements already show on both accounts (bankMatched) records what happened; it moves no cash.
    if (cash.size >= 2 && nets.some((v) => v > 0) && nets.some((v) => v < 0) && !facts.bankMatched) add('cash_between_accounts', 'review', 'moves cash between bank or fund accounts');
  }
  if (facts.manual && amt >= 100000 && amt % 10000 === 0 && !hasDocument(facts.evidence)) add('round_amount_no_document', 'review', `a round ${usd(amt)} manual entry with no supporting document`);
  return flags;
}

/**
 * PURE: the counterparty or purpose of one unit, for the anti-splitting check (Ed 2026-12-03: "Prevent splitting
 * transactions to circumvent these limits"). The counterparty when the evidence names one (vendor, owner lot),
 * otherwise the purpose: the accounts it moves, by direction (cash and unidentified receipts excluded, so two
 * different expenses paid from the same bank account are not one purpose).
 */
function splitKey(unit = {}) {
  const ev = unit.evidence || {};
  const who = ev.vendor_id || ev.vendor || ev.property_id || unit.property_id || null;
  if (who) return `party:${String(who).toLowerCase()}`;
  const sig = new Map();
  for (const e of unit.entries || []) for (const l of e.lines || []) {
    const n = String(l.account_number || ''); if (!n || /^10\d\d$/.test(n) || n === '2420') continue;
    sig.set(n, (sig.get(n) || 0) + Math.sign(Number(l.debit_cents || 0) - Number(l.credit_cents || 0)));
  }
  const parts = [...sig.entries()].filter(([, v]) => v !== 0).map(([n, v]) => `${n}${v > 0 ? '+' : '-'}`).sort();
  return parts.length ? `purpose:${parts.join(',')}` : null;
}
// The classes Kat keys by hand, where one transaction could be cut into pieces under the limit. Bank lines, schedule
// months, checks, each owner's interest and module postings are separate source transactions by construction.
const SPLIT_CLASSES = new Set(['journal_entry', 'correction', 'reclassification', 'accrual', 'receipt_application', 'assessment_charge']);
const SPLIT_EXEMPT = { has: (cls) => !SPLIT_CLASSES.has(String(cls || '')) };
/**
 * PURE: groups of the same counterparty or purpose, in one association on one day, that together exceed the
 * per-transaction limit although each entry is within it. units: this work's units; prior: units already posted
 * today under standing authority in the same association ({ cls, amount_cents, key }); limitOf(cls) -> cents or null.
 * -> [{ key, cls, total_cents, limit_cents, count }]
 */
function splitGroups(units = [], prior = [], limitOf = () => null) {
  const g = new Map();
  const add = (cls, key, amt, mine) => {
    if (!key || SPLIT_EXEMPT.has(cls)) return;
    const k = `${cls}|${key}`; const x = g.get(k) || { key, cls, total_cents: 0, count: 0, mine: 0 };
    x.total_cents += Number(amt || 0); x.count += 1; if (mine) x.mine += 1; g.set(k, x);
  };
  for (const u of units) add(u.cls, splitKey(u), u.amount_cents, true);
  for (const p of prior) add(p.cls, p.key, p.amount_cents, false);
  const out = [];
  for (const x of g.values()) {
    const lim = limitOf(x.cls);
    if (x.mine && x.count >= 2 && lim != null && x.total_cents > Number(lim)) out.push({ key: x.key, cls: x.cls, total_cents: x.total_cents, limit_cents: Number(lim), count: x.count });
  }
  return out;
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

module.exports = { isInterestReversal, isPolicyFeeCorrection, ownerItemCredits, approvalNote, RESTRICTED, PAUSED, PAUSE_REASON, INTEREST_EXCLUDED_CODES, interestGateProblems, isPaused, isInterestWork, PERSONAS, PROCESS_CLASS, SCOPE_CLASS, itemClass, isRestricted, activeAuthority, approverLabel, hasDocument, explanationOf, evidenceProblems, detectUnusual, decide, isReceiptApplication, splitKey, splitGroups, SPLIT_EXEMPT, SPLIT_CLASSES };

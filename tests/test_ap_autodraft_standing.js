// tests/test_ap_autodraft_standing.js - Emma's standing authority for cleared automatic drafts (Ed 2026-11-28; 2026-12-03):
// a bill awaiting approval whose draft already cleared is approved, accrued and recorded in one standing execution (the
// approval undone if the recording fails); a bill ON HOLD whose draft already cleared is recorded only (never approved or
// released, the hold kept), and only when every condition holds; anything else on hold is refused. Offline.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const AD = require('../lib/authorization/ap_autodrafts');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

const bill = (o = {}) => ({ id: 'b1', community_id: 'c', vendor_id: 'v', vendors: { name: 'NRG Energy' }, vendor_invoice_number: '123', total_cents: 9817, amount_paid_cents: 0, status: 'awaiting_approval',
  due_date: '2026-10-20', invoice_date: '2026-10-01', is_ach_autopay: false, posting_journal_entry_id: null, account_number: '555-1', ...o });
const line = (o = {}) => ({ id: 'l1', posting_date: '2026-10-21', amount_cents: -9817, description: 'NRG RETAIL ACH DEBIT', ...o });
const facts = (o = {}) => ({ bill: bill(), line: line(), priorDraftBills: 0, duplicates: 0, lineRecorded: null, accrual: null, ...o });

let d = AD.draftChecks(facts());
check('a bill awaiting approval whose draft cleared: approve, accrue and record; no problems', d.mode === 'approve_accrue_record' && d.problems.length === 0, JSON.stringify(d));
d = AD.draftChecks(facts({ bill: bill({ status: 'on_hold' }) }));
// Ed 2026-12-03: "Emma can record a payment that has already cleared the bank, even if the invoice was on hold, provided the
// payment is verified and cannot be duplicated. This does not authorize releasing funds or removing an existing hold on future payments."
check('a verified cleared draft on a bill ON HOLD is recorded only (record_on_hold), no problems', d.mode === 'record_on_hold' && d.problems.length === 0, JSON.stringify(d));
d = AD.draftChecks(facts({ bill: bill({ status: 'on_hold' }), duplicates: 1 }));
check('on hold: an unmet condition (a possible duplicate) is a REFUSAL, never a review Amanda could clear', d.refusals.length === 1 && d.refusals[0].startsWith(AD.ON_HOLD_REFUSAL) && /same vendor/.test(d.refusals[0]), JSON.stringify(d));
d = AD.draftChecks(facts({ bill: bill({ status: 'on_hold', dedup_status: 'suspected_duplicate' }) }));
check('on hold as a suspected duplicate: refused (never recorded until a person clears the flag)', d.refusals.includes(AD.ON_HOLD_DUPLICATE), JSON.stringify(d));
d = AD.draftChecks(facts({ bill: bill({ status: 'on_hold' }), line: line({ amount_cents: -9800 }) }));
check('on hold: a bank line that does not match is refused', d.refusals.some((r) => /open amount/.test(r)));
check('a disputed bill goes to Amanda', AD.draftChecks(facts({ bill: bill({ status: 'disputed' }) })).problems.some((p) => /disputed/.test(p)));
check('the bank line must equal the open amount', AD.draftChecks(facts({ line: line({ amount_cents: -9800 }) })).problems.some((p) => /open amount/.test(p)));
check('outside the date window goes to Amanda', AD.draftChecks(facts({ line: line({ posting_date: '2026-12-20' }) })).problems.some((p) => /date window/.test(p)));
check('a vendor not shown to be a draft payee goes to Amanda', AD.draftChecks(facts({ line: line({ description: 'ACH DEBIT 0099' }) })).problems.some((p) => /recurring draft payee/.test(p)));
check('earlier bills paid by draft show the vendor is a draft payee', !AD.draftChecks(facts({ line: line({ description: 'ACH DEBIT 0099' }), priorDraftBills: 2 })).problems.length);
check('the bank line naming the account number shows it too', !AD.draftChecks(facts({ line: line({ description: 'UTILITY ACH 5551' }) })).problems.length);
check('another bill with the same vendor, number and amount goes to Amanda', AD.draftChecks(facts({ duplicates: 1 })).problems.some((p) => /same vendor, invoice number and amount/.test(p)));
check('a bank line already recorded goes to Amanda', AD.draftChecks(facts({ lineRecorded: 'JE-2026-00900' })).problems.some((p) => /already recorded/.test(p)));
check('a posting that is not the bill\'s own accrual goes to Amanda', AD.draftChecks(facts({ bill: bill({ posting_journal_entry_id: 'j9' }), accrual: { own: false } })).problems.some((p) => /own accrual/.test(p)));
check('a posting that is exactly its own accrual is fine', !AD.draftChecks(facts({ bill: bill({ posting_journal_entry_id: 'j9' }), accrual: { own: true } })).problems.length);
check('an approved, accrued bill is recorded (the existing path)', AD.draftChecks(facts({ bill: bill({ status: 'approved', posting_journal_entry_id: 'j9', is_ach_autopay: true }), accrual: { own: true } })).mode === 'record');
check('a paid or voided bill is never recorded again', AD.draftChecks(facts({ bill: bill({ status: 'paid' }) })).problems.length > 0 && AD.draftChecks(facts({ bill: bill({ status: 'voided' }) })).problems.length > 0);

// card purchases (2026-11-29): paid at the point of sale, often before the invoice is dated
const cardBill = bill({ vendors: { name: 'Sky High Signs' }, invoice_date: '2026-10-10', due_date: '2026-11-09' });
const cardLine = line({ posting_date: '2026-09-24', description: 'POS PURCHASE SKY HIGH SIGNS HOUSTON TX' });
check('a card purchase 16 days before the invoice date, naming the vendor, is accepted', !AD.draftChecks(facts({ bill: cardBill, line: cardLine })).problems.length, JSON.stringify(AD.draftChecks(facts({ bill: cardBill, line: cardLine }))));
check('the same timing on a non-card line is still outside the window', AD.draftChecks(facts({ bill: cardBill, line: line({ posting_date: '2026-09-24', description: 'ACH DEBIT SKY HIGH SIGNS' }) })).problems.some((p) => /date window/.test(p)));
check('a card purchase more than 30 days before the invoice date is outside the window', AD.draftChecks(facts({ bill: cardBill, line: line({ ...cardLine, posting_date: '2026-09-05' }) })).problems.some((p) => /date window/.test(p)));
check('a card purchase before the invoice must name the vendor', AD.draftChecks(facts({ bill: cardBill, line: line({ ...cardLine, description: 'POS PURCHASE 4411' }), priorDraftBills: 3 })).problems.some((p) => /name the vendor/.test(p)));
check('a card purchase must still match the amount exactly', AD.draftChecks(facts({ bill: cardBill, line: line({ ...cardLine, amount_cents: -9816 }) })).problems.some((p) => /open amount/.test(p)));
check('a card purchase still runs every duplicate check', AD.draftChecks(facts({ bill: cardBill, line: cardLine, duplicates: 1 })).problems.some((p) => /same vendor/.test(p)) && AD.draftChecks(facts({ bill: cardBill, line: cardLine, lineRecorded: 'JE-1' })).problems.some((p) => /already recorded/.test(p)));
check('the card account makes a line a card purchase even without a POS description', AD.isCardLine({ description: 'SAMS CLUB 8123' }, { account_name: 'Operating Debit Card' }) && !AD.isCardLine({ description: 'SAMS CLUB 8123' }, { account_name: 'Operating 2449' }));
check('a card line on the card account is accepted before the invoice date (facts.card)', !AD.draftChecks(facts({ bill: bill({ vendors: { name: "Sam's Club" }, invoice_date: '2026-10-10', due_date: '2026-10-10' }), line: line({ posting_date: '2026-09-30', description: 'SAMS CLUB 8123' }), card: true })).problems.length);
const fs = require('fs');
const src = fs.readFileSync(require.resolve('../lib/authorization/ap_autodrafts'), 'utf8');
const st = fs.readFileSync(require.resolve('../lib/authorization/standing'), 'utf8');
check('unmet conditions route to Amanda\'s review, never a silent refusal', /extra_flags: unmet\.map\(\(t\) => \(\{ code: 'autodraft_condition', route: 'review'/.test(st));
check('nothing initiates a payment: only ap_engine.recordPayment of a cleared bank line, naming it', /source_reference: `bank:\$\{item\.bank_transaction_id\}`/.test(src) && !/createPayment|initiatePayment|sendPayment/.test(src));
check('the same bank line is never recorded twice, whatever the approval path', /not recorded twice/.test(src));
check('approval and accrual go through the existing ap_engine path', /AE\.accrueInvoice/.test(src) && /AE\.approveInvoice/.test(src));

// report: bills marked paid without a payment behind them (stubbed reads)
(async () => {
  // ---- on hold stays on hold at execution, whatever the path (standing, Amanda-cleared, owner-authorized)
  const calls = { approve: 0, accrue: 0, record: 0, updates: 0 };
  const sbHold = (status) => ({ rpc: async () => ({ data: 'fp1', error: null }),
    from: (t) => { const b = { select() { return b; }, eq() { return b; }, neq() { return b; }, or() { return b; }, ilike() { return b; }, limit() { return b; }, in() { return b; },
      update() { calls.updates++; return b; }, insert() { calls.updates++; return b; },
      single() { return Promise.resolve({ data: t === 'ap_invoices' ? { ...bill({ status }), posting_journal_entry_id: null } : null, error: null }); }, maybeSingle() { return b.single(); },
      then(res) { return Promise.resolve({ data: [], error: null }).then(res); } }; return b; } });
  const ctxHold = (status) => ({ supabase: sbHold(status), apEngine: { approveInvoice: async () => { calls.approve++; }, accrueInvoice: async () => { calls.accrue++; return {}; } }, recordPayment: async () => { calls.record++; return {}; } });
  const item = { invoice_id: 'b1', bank_transaction_id: 'l1', amount_cents: 9817, posting_date: '2026-10-21', fingerprint: 'fp1', mode: 'approve_accrue_record' };
  const st = await AD.executeStanding(ctxHold('on_hold'), { items: [item], actor: 'Emma (AI accounts payable) under standing authority 00000000-0000-4000-8000-000000000001' });
  check('execution: a bill on hold is refused before anything happens (no approval, accrual, payment or status write), even with an item prepared to approve', !st.ok && st.results[0].code === 'bill_on_hold'
    && calls.approve === 0 && calls.accrue === 0 && calls.record === 0 && calls.updates === 0, JSON.stringify({ st, calls }));
  const own = await AD.executeAuthorized(ctxHold('on_hold'), { id: 'a1', status: 'authorized', scope: AD.SCOPE, authorized_by_email: 'owner@example.test', items: [item] });
  check('execution: the owner-authorized path refuses a bill on hold too (the hold is released in Payables first)', !own.ok && own.results[0].code === 'bill_on_hold' && calls.approve === 0 && calls.record === 0);
  const moved = await AD.executeStanding(ctxHold('approved'), { items: [item], actor: 'Emma (AI accounts payable) under standing authority 00000000-0000-4000-8000-000000000001' });
  check('execution: an item prepared to approve a bill that is no longer awaiting approval is refused (never re-approves)', !moved.ok && moved.results[0].code === 'bill_status_changed' && calls.approve === 0);
  const stSrc = fs.readFileSync(require.resolve('../lib/authorization/standing'), 'utf8');
  check('standing: an unverified on-hold item is a refusal (problems), never a review Amanda could clear or a request to the owner', /problems: refused/.test(stSrc) && /startsWith\(AD\.ON_HOLD_REFUSAL\)/.test(stSrc) && /AD\.ON_HOLD_DUPLICATE/.test(stSrc));

  // ---- record_on_hold and approve+record at execution, with the facts stubbed (a bill, its cleared bank line)
  const mkCtx = (status, { recordFails = false } = {}) => {
    const log = { approve: 0, accrue: 0, record: 0, updates: [], recordArgs: null };
    const tbl = { ap_invoices: { ...bill({ status }), posting_journal_entry_id: null }, bank_statement_transactions: { ...line(), bank_statement_import_id: 'imp1' } };
    const supabase = { rpc: async () => ({ data: 'fp1', error: null }),
      from: (t) => { let upd = null; const b = { select() { return b; }, eq() { return b; }, limit() { return b; }, in() { return b; },
        update(p) { upd = p; log.updates.push({ t, p }); return b; },
        single() { return Promise.resolve({ data: tbl[t] || null, error: null }); }, maybeSingle() { return b.single(); },
        then(res) { return Promise.resolve({ data: upd ? [] : t === 'bank_statement_imports' ? [{ bank_account_id: 'ba1' }] : [], error: null }).then(res); } }; return b; } };
    return { log, ctx: { supabase, draftFacts: async (_s, full, ln) => facts({ bill: full, line: ln }), ownership: { accountingStatusFor: async () => ({ enabled: true }) },
      apEngine: { approveInvoice: async () => { log.approve++; tbl.ap_invoices = { ...tbl.ap_invoices, status: 'approved' }; }, accrueInvoice: async () => { log.accrue++; return { journal_entry_id: 'je-acc' }; } },
      recordPayment: async (a) => { log.record++; log.recordArgs = a; if (recordFails) throw new Error('posting failed'); return { payment: { id: 'pay1', posting_journal_entry_id: 'je-pay' } }; } } };
  };
  const actor = 'Emma (AI accounts payable) under standing authority 00000000-0000-4000-8000-000000000001';
  let h = mkCtx('on_hold');
  let rr = await AD.executeStanding(h.ctx, { items: [{ ...item, mode: 'record_on_hold' }], actor });
  check('execution: a verified cleared draft on a bill on hold is recorded (accrued first), NEVER approved', rr.ok && h.log.record === 1 && h.log.accrue === 1 && h.log.approve === 0, JSON.stringify({ rr, log: h.log }));
  check('execution: it is recorded as money that already moved (activity recorded, the bank line as evidence), not initiated', h.log.recordArgs.activity === 'recorded' && h.log.recordArgs.evidence.bank_transaction_id === 'l1' && /ON HOLD/.test(h.log.recordArgs.notes));
  check('execution: the hold is kept (payment_hold_kept_at written; status never set to approved)', h.log.updates.some((u) => u.t === 'ap_invoices' && u.p.payment_hold_kept_at) && !h.log.updates.some((u) => u.p.status === 'approved') && rr.results[0].hold_kept === true);
  h = mkCtx('on_hold');
  rr = await AD.executeStanding(h.ctx, { items: [{ ...item, mode: 'approve_accrue_record' }], actor });
  check('execution: an item prepared to APPROVE a bill that is now on hold is refused before anything happens', !rr.ok && rr.results[0].code === 'bill_on_hold' && h.log.approve === 0 && h.log.record === 0);
  h = mkCtx('awaiting_approval');
  rr = await AD.executeStanding(h.ctx, { items: [{ ...item, mode: 'record_on_hold' }], actor });
  check('execution: an item prepared as record_on_hold for a bill no longer on hold is refused', !rr.ok && rr.results[0].code === 'bill_status_changed' && h.log.record === 0);
  h = mkCtx('awaiting_approval');
  rr = await AD.executeStanding(h.ctx, { items: [item], actor });
  check('execution: a bill awaiting approval is approved, accrued and recorded (approval is not release)', rr.ok && h.log.approve === 1 && h.log.record === 1 && !/action: 'released_for_payment'/.test(src));
  h = mkCtx('awaiting_approval', { recordFails: true });
  rr = await AD.executeStanding(h.ctx, { items: [item], actor });
  check('execution: when the recording fails, the approval made for it is undone (never left approved without its payment)', !rr.ok && h.log.approve === 1 && rr.results[0].approval_undone === true
    && h.log.updates.some((u) => u.t === 'ap_invoices' && u.p.status === 'awaiting_approval' && u.p.approved_at === null), JSON.stringify({ rr, u: h.log.updates }));
  const rows = { ap_invoices: [{ id: 'p1', community_id: 'c', vendor_invoice_number: 'A', total_cents: 100, amount_paid_cents: 100, status: 'paid' }, { id: 'p2', community_id: 'c', vendor_invoice_number: 'B', total_cents: 200, amount_paid_cents: 200, status: 'paid' }],
    ap_payment_applications: [{ id: 'a2', invoice_id: 'p2', applied_cents: 200, ap_payments: { id: 'y', status: 'completed', posting_journal_entry_id: 'j', payment_method: 'check', notes: '' } }] };
  const q = (t) => { const b = { _t: t, select() { return b; }, in() { return b; }, eq() { return b; }, order() { return b; }, range(a) { return Promise.resolve({ data: a === 0 ? rows[t] : [], error: null }); } }; return b; };
  const r = await AD.paidWithoutEvidence({ from: q });
  check('report: a bill marked paid with no payment application is flagged; one with its payment is not', r.flagged === 1 && r.by_community.c[0].invoice_id === 'p1' && /no payment application/.test(r.by_community.c[0].reasons[0]), JSON.stringify(r));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();

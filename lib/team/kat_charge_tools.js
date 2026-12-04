// ============================================================================
// lib/team/kat_charge_tools.js  (Ed 2026-12-02: Kat's work tools for homeowner charge requests)
// ----------------------------------------------------------------------------
// Thin adapters over the existing controlled paths (registered in lib/team/work_tools, listed in Kat's profile):
//   prepare_owner_charge     lib/accounting/owner_charges (identity, duplicate guard, one run per association,
//                            standing authority: posted under Kat's authority, Amanda's review or Ed's request)
//   present_interest_runs    lib/accounting/interest_presentation (refresh, held-owner catch-up, issues, ONE owner
//                            request); interest is never posted by Kat
//   prepare_legal_billback   lib/legal/kat_billback (Legal Invoice Review; Ed approves the treatment)
//   record_interest_hold     a specific recorded reason to hold an owner's interest (plan terms, counsel's written
//                            instruction, court order, bankruptcy stay) in the association's interest policy
//   rework_charge_requests   Kat works her open charge requests (lib/team/kat_charge_requests.rework)
//   prepare_policy_fee_correction  a fee charged above the association's documented policy amount, corrected down to it
//                            (lib/accounting/policy_fee_corrections: every gate, the computed amount, her run, standing
//                            authority class policy_fee_correction); never a waiver
// Every write honors ctx.dryRun.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const byOf = (ctx) => ({ provenance: 'teammate_independent', executor: `staff_request:${short((ctx.asker && ctx.asker.email) || 'staff', 80)}` });
async function communityFor(ctx, community) { const r = await require('../lookups').resolveCommunity(ctx.principal, community || (ctx.sourceEmail && ctx.sourceEmail.community_id)); return r.community || null; }
const requestRef = (ctx) => (ctx.requestObjectiveId || (ctx.sourceEmail && ctx.sourceEmail.id) ? { objective_id: ctx.requestObjectiveId || null, inbound_id: (ctx.sourceEmail && ctx.sourceEmail.id) || null, requester: (ctx.asker && ctx.asker.email) || null } : null);

const TOOLS = {
  prepare_owner_charge: {
    def: { name: 'prepare_owner_charge', description: 'Add fee charges to an owner account (certified letter fee, payment plan fee, clubhouse rental, late fee) through Kat\'s controlled journal-entry run: the lot is verified by association, property_id and account number; a charge already on the owner ledger or already prepared is refused; one run per association; standing authority then posts routine charges under Kat\'s authority, sends back-dated or unusual ones to Amanda\'s review and anything over a limit to Ed. Interest, attorney fees, credits and waivers are NOT charged here (returned as routed). Returns the run, the decision and what is still needed.', input_schema: { type: 'object', properties: { community: { type: 'string' }, charges: { type: 'array', items: { type: 'object', properties: { property_id: { type: 'string' }, account_number: { type: 'string' }, address: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD' }, description: { type: 'string' }, amount: { type: 'number' } }, required: ['property_id', 'account_number', 'date', 'description', 'amount'] } } }, required: ['community', 'charges'] } },
    write: true,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      const charges = (input.charges || []).map((c) => ({ property_id: c.property_id, account_number: c.account_number, address: c.address || null, date: String(c.date || '').slice(0, 10), text: short(c.description, 200), amount_cents: Math.round(Number(c.amount) * 100), request: requestRef(ctx) }));
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `prepare ${charges.length} charge(s) for ${com.name} and route them under standing authority` };
      const r = await require('../accounting/owner_charges').prepareOwnerCharges(ctx.supabase, { community_id: com.id, charges, by: byOf(ctx), requester: ctx.asker && ctx.asker.email });
      return { ok: true, community: com.name, runs: r.runs.map((x) => ({ run_id: x.run_id, decision: x.decision, posted: !!x.executed, review_id: x.review_id || null, authorization_id: x.authorization_id || null, reasons: x.reasons })), routed: r.routed, refused: r.refused,
        records: { accounting_run_ids: r.runs.map((x) => x.run_id).filter(Boolean), ...(r.runs.find((x) => x.authorization_id) ? { authorization_id: r.runs.find((x) => x.authorization_id).authorization_id } : {}) },
        note: 'Posted only when a run says posted: true. A review or an owner request is not completion; the requester is told once, when every charge is posted.' };
    },
  },
  present_interest_runs: {
    def: { name: 'present_interest_runs', description: 'Refresh and post prepared monthly interest runs under the standing interest authority: each run is refreshed on the current books, owners held in an already-posted month are prepared as catch-up items, the receipt and reconciliation issues that affect each run are listed, and each run with no blocking item posts under her authority (individual exception accounts stay held). Nothing is sent to Ed for approval. Name the association and the run months.', input_schema: { type: 'object', properties: { community: { type: 'string' }, run_months: { type: 'array', items: { type: 'string', description: 'YYYY-MM' } }, catch_up_months: { type: 'array', items: { type: 'string', description: 'YYYY-MM' } } }, required: ['community', 'run_months'] } },
    write: true,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      const spec = [{ community_id: com.id, run_dates: (input.run_months || []).map((m) => `${String(m).slice(0, 7)}-01`), catch_up_months: (input.catch_up_months || []).map((m) => String(m).slice(0, 7)) }];
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `refresh and present ${spec[0].run_dates.length} interest run(s) for ${com.name}` };
      const r = await require('../accounting/interest_presentation').presentInterestRuns(ctx.supabase, { spec, by: byOf(ctx), requested_by: (ctx.asker && ctx.asker.email) || 'staff', send: false });
      // Routine interest posts under Kat's standing interest authority (Ed 12/2-12/3): a verified run with no blocking
      // item is authorized here, the same path as the portfolio interest review; held accounts stay held.
      r.posting = [];
      const SA = require('../authorization/standing');
      for (const x of [...(r.runs || []), ...(r.catch_up || [])].filter((x) => x.run_id && x.verified && !(x.issues || []).some((i) => i.blocking))) {
        try { const sa = await SA.authorize({ supabase: ctx.supabase, persona: 'kat', action_class: 'interest', community_id: com.id, items: [{ run_id: x.run_id }], evidence: { explanation: `Interest under ${com.name}'s configured policy, payment history verified, exception owners held: Kat's interest run`, source: 'policy:community_accounting_automation.interest' } }); r.posting.push({ run_id: x.run_id, decision: sa.decision }); }
        catch (e) { r.posting.push({ run_id: x.run_id, decision: 'error', reason: String(e.message).slice(0, 300) }); }
      }
      return { ok: true, ...r, records: { accounting_run_ids: [...r.runs.map((x) => x.run_id), ...r.catch_up.map((c) => c.run_id)].filter(Boolean), ...(r.authorization_id ? { authorization_id: r.authorization_id } : {}) } };
    },
  },
  prepare_legal_billback: {
    def: { name: 'prepare_legal_billback', description: 'Prepare an attorney invoice\'s owner bill-back for Ed\'s review in Legal Invoice Review: the legal team refreshes the draft, then Kat verifies each owner allocation (lot identity, line amount) and checks the owner ledger and prior bill-backs so nothing is charged twice. Never posts: Ed approves the treatment.', input_schema: { type: 'object', properties: { community: { type: 'string' }, invoice_number: { type: 'string' } }, required: ['invoice_number'] } },
    write: true,
    async run(ctx, input) {
      const com = input.community ? await communityFor(ctx, input.community) : null;
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `prepare the bill-back of attorney invoice ${input.invoice_number}` };
      const r = await require('../legal/kat_billback').prepareBillback(ctx.supabase, { community_id: com ? com.id : null, invoice_number: input.invoice_number });
      if (r.ok && r.invoice) require('../lookups/principal').assertCommunity(ctx.principal, r.invoice.community_id);
      return { ...r, records: r.ok ? { ap_invoice_ids: [r.invoice.id] } : undefined };
    },
  },
  record_interest_hold: {
    def: { name: 'record_interest_hold', description: 'Record a SPECIFIC reason to hold one owner\'s interest, in the association\'s interest policy: plan_waives_interest (the payment plan terms), counsel_instruction (collections counsel\'s written instruction), court_order, bankruptcy_stay. Collections or a payment plan alone is never a reason (Ed 2026-12-02). Needs the evidence (the document or email id). The held owner is listed for Ed, never charged unless he approves it by name.', input_schema: { type: 'object', properties: { community: { type: 'string' }, property_id: { type: 'string' }, account_number: { type: 'string' }, reason_code: { type: 'string' }, reason: { type: 'string' }, evidence: { type: 'string' }, until: { type: 'string' } }, required: ['community', 'property_id', 'account_number', 'reason_code', 'reason', 'evidence'] } },
    write: true,
    async run(ctx, input) {
      const I = require('../ar/monthly_interest');
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      if (!I.HOLD_REASONS[input.reason_code]) return { ok: false, error: 'not_a_specific_reason', detail: `a hold names one of: ${Object.keys(I.HOLD_REASONS).join(', ')}` };
      if (short(input.evidence, 300).length < 6 || short(input.reason, 300).length < 10) return { ok: false, error: 'evidence_required', detail: 'name the document or email that records the reason, and the reason itself' };
      const lot = await require('../accounting/owner_charges').verifyLot(ctx.supabase, { community_id: com.id, property_id: input.property_id, account_number: input.account_number });
      if (!lot.ok) return { ok: false, error: 'lot_not_verified', detail: lot.error };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `hold interest on ${lot.identity.address} (${input.reason_code})` };
      const { data: auto, error } = await ctx.supabase.from('community_accounting_automation').select('id, settings').eq('community_id', com.id).eq('process', 'interest').maybeSingle();
      if (error || !auto) return { ok: false, error: 'no_interest_policy' };
      const holds = ((auto.settings || {}).interest_holds || []).filter((h) => h.property_id !== input.property_id);
      holds.push({ property_id: input.property_id, account_number: lot.identity.account_number, reason_code: input.reason_code, reason: short(input.reason, 300), evidence: short(input.evidence, 300), until: input.until || null, recorded_by: `Kat Reed (AI accounting manager), at the request of ${(ctx.asker && ctx.asker.email) || 'staff'}`, recorded_at: new Date().toISOString() });
      const up = await ctx.supabase.from('community_accounting_automation').update({ settings: { ...(auto.settings || {}), interest_holds: holds } }).eq('id', auto.id);
      if (up.error) return { ok: false, error: 'not_recorded', detail: up.error.message };
      return { ok: true, held: lot.identity, reason_code: input.reason_code, note: 'The next refresh of the interest runs lists this owner as held with the reason; Ed may still approve it by name.' };
    },
  },
  confirm_balance_cutoff: {
    def: { name: 'confirm_balance_cutoff', description: 'Confirm an association final balance cutoff for the statements, only when the records show the work done through it: no check receipt still scanned, matched or in exception; no adjustment run (journal entry, reclassification, cutoff) unposted; no interest run unposted (interest posts only on the owner approval). Records the confirmation (or not ready, with the open items) with the receipts-through date and the posted run ids; the statement runs read it as their gate.', input_schema: { type: 'object', properties: { community: { type: 'string' }, fiscal_year: { type: 'number' }, cutoff_date: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['community', 'fiscal_year', 'cutoff_date'] } },
    write: true,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `check and record the ${input.fiscal_year} balance cutoff ${input.cutoff_date} for ${com.name}` };
      const r = await require('../accounting/balance_cutoff').confirmCutoff(ctx.supabase, { community_id: com.id, fiscal_year: input.fiscal_year, cutoff_date: input.cutoff_date });
      return { ok: true, community: com.name, ...r, note: r.state === 'confirmed' ? 'Confirmed from the records.' : 'Not confirmed: the open items must be completed first (interest runs need the owner approval).' };
    },
  },
  confirm_remittance_accounts: {
    def: { name: 'confirm_remittance_accounts', description: 'Check the proposed bank payment-account crosswalk (which lot a NewFirst iRemit account number, often a pre-Vantaca C3 number, belongs to) against the property, current owner and earlier receipt records: confirm each mapping where they agree (under your standing authority, with the evidence), and hold for Amanda\'s review only those that conflict (an ownership change, an ambiguous lot or owner, a name that does not agree, an earlier receipt on another lot). A held mapping is never used to match a payment. Returns the counts by result and reason.', input_schema: { type: 'object', properties: { community: { type: 'string', description: 'optional: one association' } } } },
    write: true,
    async run(ctx, input) {
      let com = null;
      if (input && input.community) { com = await communityFor(ctx, input.community); if (!com) return { ok: false, error: 'community_not_found_or_outside_access' }; }
      const RA = require('../banking/remittance_accounts');
      const r = await RA.confirmRows(ctx.supabase, { community_id: com ? com.id : null, dryRun: !!ctx.dryRun });
      if (!ctx.dryRun && !r.skipped) r.review = await RA.review(ctx.supabase);
      return { ok: true, ...(com ? { community: com.name } : {}), ...r };
    },
  },
  review_portfolio_interest: {
    def: { name: 'review_portfolio_interest', description: 'Run the portfolio interest review: every homeowner account in WV, LOPF, CG, SCR, QR and AM from August 1 through this month (never Eaglewood), checking the configured rate and grace against the owner decisions and the governing documents, identifying posted, missing and miscalculated interest, preparing the monthly and catch-up runs, working the bank reconciliation and receipt blockers, and sending one owner request per association. Never posts interest. Returns the report.', input_schema: { type: 'object', properties: {} } },
    write: true,
    async run(ctx) {
      if (ctx.dryRun) return { ok: true, dry_run: true, would: 'run the portfolio interest review' };
      const IR = require('../accounting/interest_review');
      const r = await IR.runReview(ctx.supabase, { fiscal_year: 2027 });
      return { ok: true, objective_id: r.objective_id, report: IR.reportText(r.report) };
    },
  },
  // Ed 12/3: "give the right teammate controlled access to EXISTING functionality". Kat's ordinary journal entries
  // (lib/accounting/journal_entry_runs, Ed 2026-11-01) were reachable only from the app and scripts, so an assignment that
  // needed one (a deposit never recorded, a receipt in the wrong account, a correcting entry) blocked as "no tool". This
  // is that same controlled run: validated against the GL (control accounts refused, evidence required, balanced, no
  // pre-cutover date), PREPARED only. Nothing posts here: her standing authority decides it on the next sweep
  // (lib/accounting/kat_queue: routine posts and is read back, unusual goes to Amanda's review, restricted to Ed).
  prepare_journal_entry: {
    def: { name: 'prepare_journal_entry', description: 'Prepare an ordinary journal entry (for example a bank deposit never recorded, a receipt booked to the wrong account, or a correcting entry for a named posted entry) as Kat\'s controlled journal-entry run. Each entry: a posting date, a description, the evidence it rests on (the bank line, the document, the entry it corrects), and balanced lines by GL account number. Homeowner control accounts (1300, 2400, 1310, 2410) are refused here (the owner ledger has its own paths), as are dates before the GL cutover. NOTHING POSTS: the run is prepared and Kat\'s standing authority decides it on the next sweep (routine posts, unusual goes to Amanda\'s review, restricted to Ed). Returns the run id and any blocking exceptions to fix.', input_schema: { type: 'object', properties: { community: { type: 'string' }, entries: { type: 'array', items: { type: 'object', properties: { posting_date: { type: 'string', description: 'YYYY-MM-DD' }, description: { type: 'string' }, evidence: { type: 'string', description: 'the basis: bank line, document, the entry corrected, with dates and amounts' }, corrects_entry_reference: { type: 'string', description: 'JE-YYYY-NNNNN of the posted entry this corrects, if any' }, lines: { type: 'array', items: { type: 'object', properties: { account_number: { type: 'string' }, debit: { type: 'number' }, credit: { type: 'number' }, memo: { type: 'string' } }, required: ['account_number'] } } }, required: ['posting_date', 'description', 'evidence', 'lines'] } } }, required: ['community', 'entries'] } },
    write: true,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      const entries = Array.isArray(input.entries) ? input.entries.slice(0, 10) : [];
      if (!entries.length) return { ok: false, error: 'entries_required' };
      const cents = (n) => Math.round(Number(n || 0) * 100);
      const refs = [...new Set(entries.map((e) => String(e.corrects_entry_reference || '').trim()).filter(Boolean))];
      const byRef = {};
      if (refs.length) {
        const { data, error } = await ctx.supabase.from('journal_entries').select('id, reference').eq('community_id', com.id).in('reference', refs).limit(20);
        if (error) return { ok: false, error: 'entry_lookup_failed', detail: error.message };
        for (const j of data || []) byRef[j.reference] = j.id;
        const missing = refs.filter((r) => !byRef[r]);
        if (missing.length) return { ok: false, error: 'corrected_entry_not_found', detail: `not in ${com.name}: ${missing.join(', ')}` };
      }
      const src = ctx.sourceEmail && ctx.sourceEmail.id ? `email:${ctx.sourceEmail.id}` : (ctx.requestObjectiveId ? `request:${ctx.requestObjectiveId}` : 'kat');
      const items = entries.map((e) => {
        const lines = (e.lines || []).map((l) => ({ account_number: String(l.account_number || '').trim(), debit_cents: cents(l.debit), credit_cents: cents(l.credit), memo: short(l.memo || e.description, 200) }));
        const id = `kje-${require('crypto').createHash('sha256').update(JSON.stringify([com.id, String(e.posting_date).slice(0, 10), lines])).digest('hex').slice(0, 16)}`;
        return { id, label: short(e.description, 120), posting_date: String(e.posting_date || '').slice(0, 10), description: short(e.description, 300), evidence: { basis: short(e.evidence, 1500), source: src, ...(ctx.sourceEmail && ctx.sourceEmail.id ? { email_id: ctx.sourceEmail.id } : {}) },
          lines, ...(e.corrects_entry_reference ? { corrects_journal_entry_id: byRef[String(e.corrects_entry_reference).trim()] } : {}) };
      });
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `prepare ${items.length} journal entr${items.length === 1 ? 'y' : 'ies'} for ${com.name}; standing authority decides on the next sweep` };
      const M = require('../accounting/monthly_runs');
      const latest = items.map((i) => i.posting_date).sort().slice(-1)[0];
      const p = await M.prepare(ctx.supabase, { community_id: com.id, process: 'journal_entry', period_month: `${latest.slice(0, 7)}-01`, actor: `${M.KAT} (journal entry${ctx.asker && ctx.asker.email ? ` requested by ${ctx.asker.email}` : ''})`, items, by: byOf(ctx) });
      if (p.skipped || p.failed || !p.run) return { ok: false, error: 'not_prepared', detail: p.skipped || p.error || 'the run was not prepared' };
      const blocking = (p.run.exceptions || []).filter((x) => x && x.severity === 'blocking').map((x) => x.text);
      return { ok: !blocking.length, community: com.name, run_id: p.run.id, status: p.run.status, existing: !!p.existing, blocking,
        records: { accounting_run_ids: [p.run.id] },
        note: blocking.length ? 'Prepared with blocking exceptions: nothing can post until they are fixed (prepare it again with the corrections).' : 'Prepared, not posted. Kat\'s standing authority decides it on the next sweep; it is done only when the run reads back as posted.' };
    },
  },
  // Ed 2026-12-03: "Extend Kat's existing accounting correction authority to include documented policy-based fee
  // corrections. These are corrections of improperly assessed charges, not discretionary waivers."
  prepare_policy_fee_correction: {
    def: { name: 'prepare_policy_fee_correction', description: 'Correct a fee that was charged ABOVE the amount the association\'s own policy allows (for example a $35 returned-check fee where the collection policy allows $25), down to the policy amount. This is a correction of an improperly assessed charge, never a waiver or a discretionary credit. For each charge give the owner-ledger charge id (original_transaction_id, from homeowner_transactions), the lot (property_id) and its account number; and the policy: the section label and the provision quoted VERBATIM from the association\'s governing document or adopted policy (find it with governing_documents first). The system finds the document, checks the lot, the original posted entry, that the provision states one amount and covers this kind of fee, that a returned payment was a paper check or an ACH payment within the provision\'s scope (a check-only provision never covers an ACH return), that the charge exceeds the policy amount, that it was not corrected before and that the period is open; it COMPUTES the correction (charged amount less the policy amount: you never type it), prepares it in your journal-entry run (the owner credit posts through the subsidiary ledger, labeled a correction, with the evidence) and routes it under your standing authority. Returns, per charge, posted / in review / held awaiting authority / refused with the exact reasons. A refused charge is NOT corrected: report the reason (for example an ACH return) instead.', input_schema: { type: 'object', properties: { community: { type: 'string' }, charges: { type: 'array', items: { type: 'object', properties: { original_transaction_id: { type: 'string' }, property_id: { type: 'string' }, account_number: { type: 'string' } }, required: ['original_transaction_id', 'property_id', 'account_number'] } }, policy_section: { type: 'string', description: 'the section label as the document shows it, e.g. 1-E' }, policy_quote: { type: 'string', description: 'the provision, verbatim, including the fee amount' }, policy_document_id: { type: 'string', description: 'the library document id, if known' } }, required: ['community', 'charges', 'policy_section', 'policy_quote'] } },
    write: true,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      const charges = Array.isArray(input.charges) ? input.charges.slice(0, 25) : [];
      if (!charges.length) return { ok: false, error: 'charges_required', failure: 'input' };
      const claims = charges.map((c) => ({ original_transaction_id: String(c.original_transaction_id || '').trim(), property_id: String(c.property_id || '').trim(), account_number: String(c.account_number || '').trim(),
        policy_document_id: input.policy_document_id ? String(input.policy_document_id).trim() : null, section: short(input.policy_section, 60), quote: String(input.policy_quote || '').trim().slice(0, 2000) }));
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `check ${claims.length} charge(s) for ${com.name} against the cited policy and prepare the supported corrections under standing authority` };
      const PFC = require('../accounting/policy_fee_corrections');
      const r = await PFC.prepareCorrections(ctx.supabase, { community_id: com.id, claims, by: byOf(ctx) });
      if (ctx.deps && Array.isArray(ctx.deps.collect)) ctx.deps.collect.push({ tool: 'prepare_policy_fee_correction', community_id: com.id, ...r });
      const done = r.corrections.filter((c) => c.outcome === 'posted').length;
      return { ok: true, community: com.name, corrections: r.corrections, run: r.run, records: r.run && r.run.run_id ? { accounting_run_ids: [r.run.run_id] } : {},
        note: `${done} of ${r.corrections.length} posted. A correction is complete only when posted; a held, in-review or refused charge is reported with its reason, never as done.` };
    },
  },
  rework_charge_requests: {
    def: { name: 'rework_charge_requests', description: 'Work Kat\'s open homeowner charge requests through to their true stage: fees prepared and routed, interest matched to the presented runs, attorney fees to the bill-back; each request gets its stage and a due date. Replies only on completion.', input_schema: { type: 'object', properties: {} } },
    write: true,
    async run(ctx) {
      if (ctx.dryRun) return { ok: true, dry_run: true, would: 'rework the open charge requests' };
      return { ok: true, ...require('./kat_charge_requests').summarize(await require('./kat_charge_requests').rework(ctx.supabase, {})) };
    },
  },
};

module.exports = { TOOLS };

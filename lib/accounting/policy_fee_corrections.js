// ============================================================================
// lib/accounting/policy_fee_corrections.js  (Ed 2026-12-03: documented policy-based fee corrections)
// ----------------------------------------------------------------------------
// Ed: "Extend Kat's existing accounting correction authority to include documented policy-based fee corrections.
// These are corrections of improperly assessed charges, not discretionary waivers." and "Require supporting evidence,
// the original transaction, the applicable policy, the calculated correction and an open accounting period. Preserve
// the existing audit trail and approval controls."
//
// A fee charged above the amount the association's own policy allows is corrected down to that amount. Nothing here is
// a waiver, a credit of a properly levied fee or a write-off: those stay restricted (homeowner_credit, waiver, write_off)
// and go to the owner. The correction is a standing class of its own, policy_fee_correction (lib/authorization/
// standing_rules), separate from homeowner_credit, and is permitted ONLY when every gate below holds:
//
//   original    the owner-ledger charge (homeowner_transactions) and its posted journal entry: a fee category, in this
//               association, on this lot, one receivable debit and one offset credit of the charged amount
//   lot         association + property_id + account number (owner_charges.verifyLot), never a house number alone
//   policy      a document of THIS association in library_documents (a governing or policy category, current, not
//               superseded); the cited section label and the quoted provision appear verbatim in its indexed text; the
//               provision states exactly one fee amount (the cap) and speaks to this kind of fee
//   instrument  a returned-payment fee: the returned payment's instrument (paper check / ACH) is read from the owner
//               ledger (the reversal and the payment it reverses); it must be within the provision's scope (a check-only
//               provision never covers an ACH return)
//   amount      COMPUTED: original minus the cap; a typed amount that differs is refused; nothing when the charge does
//               not exceed the cap
//   once        no other policy correction of this charge (journal_entry_corrections kind policy_fee_correction,
//               migration 649, one per original charge in the database too)
//   period      the posting date is in an open accounting period
//
// The correction posts through Kat's EXISTING controlled journal-entry run (lib/accounting/journal_entry_runs): the
// entry's one 1300 line is the owner activity (the subsidiary-ledger engine writes the owner row in the same
// transaction; never a direct JE to the receivable), the offset is the original's own credit account, the description
// says "Correction", and the evidence cites the policy document, section, quote, the original entry and the instrument
// evidence. journal_entry_runs re-runs this gate when the run is prepared AND again right before it posts, and writes
// the correction log row (kind policy_fee_correction) after posting. Standing authority decides it like any other run.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const day = (d) => String(d || '').slice(0, 10);
const usd = (c) => `$${(Number(c) / 100).toFixed(2)}`;
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };

// The fee categories a policy can cap, and the words a provision must use to speak to that kind of fee.
const FEE_KINDS = Object.freeze({
  nsf_fee: { label: 'returned payment fee', re: /insufficient|not sufficient|\bnsf\b|returned|dishono(u)?red|bank return/i, instrument: true },
  late_fee: { label: 'late fee', re: /\blate\b/i },
  certified_letter: { label: 'certified letter fee', re: /certified/i },
  admin_fee: { label: 'administrative fee', re: /administrative|\badmin\b|processing/i },
  collection_fee: { label: 'collection fee', re: /collection/i },
});
// Document categories that can carry an association's fee policy (governing documents and adopted policies).
const POLICY_CATEGORY = /^(declaration|bylaws|resolution|rules|amend|collection|payment_plan|polic|governing|supplemental)/i;
const INSTRUMENTS = ['check', 'ach'];

/** PURE: whitespace and quote-mark normalization for verbatim comparison. */
function norm(s) {
  return String(s || '').replace(/[“”„″]/g, '"').replace(/[‘’′]/g, "'").replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** PURE: the distinct dollar amounts a provision states, in cents. */
function amountsIn(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/\$\s*([\d,]+(?:\.\d{1,2})?)/g)) out.add(Math.round(Number(m[1].replace(/,/g, '')) * 100));
  return [...out].filter((n) => Number.isFinite(n) && n > 0);
}

/**
 * PURE: the payment instruments a provision covers. A provision naming checks only covers paper checks; one naming ACH
 * or electronic payments covers ACH; a provision about any returned payment covers both. -> ['check'] | ['ach'] | both | []
 */
function scopeOf(quote) {
  const q = String(quote || '');
  const generic = /returned (payment|item|remittance)s?\b|any (payment|remittance)\b|dishono(u)?red payment|payment (is )?returned/i.test(q);
  const ach = /\bACH\b|electronic|e-?check|bank draft|automatic (payment|draft|debit)|auto-?pay|direct debit/i.test(q);
  const check = /(^|[^e-])\bchecks?\b|\bcheques?\b/i.test(q.replace(/e-?checks?/gi, ''));
  // A provision that names an instrument covers that instrument only, even if it also says "payment returned".
  if (generic && !check && !ach) return [...INSTRUMENTS];
  return [...(check ? ['check'] : []), ...(ach ? ['ach'] : [])];
}

/** PURE: the instrument one owner-ledger description shows, or null. */
function instrumentOfText(text) {
  const t = String(text || '');
  const ach = /e-?check|\bACH\b|recurring payment|auto-?pay|electronic|\bR0\d\b|bank draft|online payment/i.test(t);
  const check = /\bchk\b|chk\s*#|check\s*#|paper check|money order|cashier/i.test(t.replace(/e-?check/gi, ''));
  if (ach && !check) return 'ach';
  if (check && !ach) return 'check';
  return null;
}

/**
 * PURE: the returned payment's instrument from the owner ledger. rows = the lot's ledger rows near the fee date. The
 * reversal (payment_reversal, or a "returned" / "NSF" charge) on or within 5 days of the fee, and the payment(s) of the same
 * amount it reverses (up to 45 days before). -> { instrument: 'check'|'ach'|null, evidence: [{ id, date, text, shows }], why }
 */
function instrumentFrom(rows, feeDate, feeTxnId = null) {
  const fd = Date.parse(`${day(feeDate)}T00:00:00Z`);
  const dd = (r) => Math.round((Date.parse(`${day(r.transaction_date)}T00:00:00Z`) - fd) / 864e5);
  const isReversal = (r) => r.id !== feeTxnId && Number(r.amount_cents) > 0 && (r.charge_category === 'payment_reversal' || /payment returned|returned (check|payment)|\bnsf\b|insufficient/i.test(String(r.description || '')))
    && r.charge_category !== 'nsf_fee';
  const reversals = (rows || []).filter((r) => isReversal(r) && Math.abs(dd(r)) <= 5);
  if (!reversals.length) return { instrument: null, evidence: [], why: 'no returned payment is recorded on the owner ledger near the fee date' };
  const evidence = [];
  const seen = new Set();
  for (const rv of reversals) {
    evidence.push({ id: rv.id, date: day(rv.transaction_date), text: short(rv.description, 200), shows: instrumentOfText(rv.description), role: 'reversal' });
    const paid = (rows || []).filter((r) => (r.txn_type === 'payment' || r.charge_category === 'payment') && Number(r.amount_cents) === -Number(rv.amount_cents)
      && dd(r) <= dd(rv) && dd(rv) - dd(r) <= 45);
    for (const p of paid) if (!seen.has(p.id)) { seen.add(p.id); evidence.push({ id: p.id, date: day(p.transaction_date), text: short(p.description, 200), shows: instrumentOfText(p.description), role: 'payment' }); }
  }
  const shown = [...new Set(evidence.map((e) => e.shows).filter(Boolean))];
  if (shown.length === 1) return { instrument: shown[0], evidence, why: null };
  if (shown.length > 1) return { instrument: null, evidence, why: `the ledger shows conflicting instruments (${shown.join(' and ')}) for the returned payment` };
  return { instrument: null, evidence, why: 'the owner ledger does not show whether the returned payment was a paper check or an ACH payment' };
}

/**
 * PURE: every gate, from facts loaded by loadFacts. -> { ok, problems: [text], computed }
 * facts = { community, lot: { ok, error, identity }, original, originalJe, originalLines, priorCorrections, logReady,
 *           document, documentText, ledger, period: { ok, text }, claim: { section, quote, correction_cents?, document_id? } }
 */
function gate(facts = {}) {
  const p = [];
  const c = facts.claim || {};
  const o = facts.original;
  // Lot identity.
  if (!facts.lot || !facts.lot.ok) p.push(`lot identity: ${(facts.lot && facts.lot.error) || 'not verified'}`);
  // The original charge and its entry.
  if (!o) p.push('the original owner-ledger charge was not found in this association');
  const kind = o ? FEE_KINDS[o.charge_category] : null;
  if (o) {
    if (facts.community && o.community_id !== facts.community.id) p.push('the original charge is not in this association');
    if (facts.lot && facts.lot.ok && o.property_id !== facts.lot.identity.property_id) p.push('the original charge is not on this lot');
    if (o.txn_type !== 'charge' || !(Number(o.amount_cents) > 0)) p.push('the original is not a charge');
    if (!kind) p.push(`${o.charge_category || 'this category'} is not a fee a policy correction covers (${Object.keys(FEE_KINDS).join(', ')})`);
  }
  const je = facts.originalJe;
  if (o && !je) p.push('the original charge has no journal entry in this association');
  let offset = null;
  if (je) {
    if (je.status !== 'posted') p.push(`${je.reference} is ${je.status}; only a posted charge is corrected`);
    const lines = facts.originalLines || [];
    const ar = lines.filter((l) => String(l.account_number) === '1300');
    const other = lines.filter((l) => String(l.account_number) !== '1300');
    if (lines.length !== 2 || ar.length !== 1 || other.length !== 1 || Number(ar[0].debit_cents) !== Number(o && o.amount_cents) || Number(other[0].credit_cents) !== Number(o && o.amount_cents)) {
      p.push(`${je.reference} is not a single receivable charge of ${o ? usd(o.amount_cents) : 'the amount'} against one offset account; it needs a person's review`);
    } else offset = String(other[0].account_number);
  }
  // Once only.
  if (facts.logReady === false) p.push('the correction log needs migration 649 (kind policy_fee_correction), which is not applied; nothing posts until it is');
  for (const pc of facts.priorCorrections || []) if (!pc.self) p.push(`this charge was already corrected under a policy (correction ${pc.id}, entry ${pc.correcting_reference || pc.correcting_je_id})`);
  // The policy.
  const doc = facts.document;
  if (!doc) p.push('the cited policy document was not found among this association\'s documents');
  else {
    if (facts.community && doc.community_id !== facts.community.id) p.push('the cited document belongs to another association');
    if (!POLICY_CATEGORY.test(String(doc.category || ''))) p.push(`${doc.title || 'the document'} (${doc.category}) is not a governing document or adopted policy`);
    if (doc.superseded_at || doc.superseded_by_id || ['superseded', 'archived', 'draft'].includes(String(doc.status || ''))) p.push(`${doc.title || 'the document'} is not current (${doc.status || 'superseded'})`);
    if (c.document_id && c.document_id !== doc.id) p.push('the document the quote was found in is not the document cited');
  }
  const section = short(c.section, 60);
  const quote = String(c.quote || '').trim();
  if (section.length < 1) p.push('the policy section is required');
  if (quote.length < 20) p.push('the quoted provision is required (20+ characters, verbatim)');
  const text = norm(facts.documentText);
  const at = quote ? text.indexOf(norm(quote)) : -1;
  if (doc && quote && at < 0) p.push('the quoted provision does not appear verbatim in the cited document');
  if (doc && quote && at >= 0 && section && !text.slice(Math.max(0, at - 400), at + norm(quote).length).includes(norm(section))) p.push(`section ${section} is not where the quoted provision appears`);
  const caps = amountsIn(quote);
  if (quote && caps.length !== 1) p.push(`the quoted provision must state exactly one fee amount (it states ${caps.length ? caps.map(usd).join(', ') : 'none'})`);
  const cap = caps.length === 1 ? caps[0] : null;
  if (kind && quote && !kind.re.test(quote)) p.push(`the quoted provision does not speak to a ${kind.label}`);
  if (/waive|waiver|forgive|discretion/i.test(String(c.reason || ''))) p.push('a policy correction corrects an improperly assessed charge; a waiver is the board\'s or the owner\'s decision, not this class');
  // The instrument (returned-payment fees).
  let instrument = null; let scope = null; let instrumentEvidence = [];
  if (kind && kind.instrument && o) {
    scope = scopeOf(quote);
    const ins = instrumentFrom(facts.ledger || [], o.transaction_date, o.id);
    instrument = ins.instrument; instrumentEvidence = ins.evidence;
    if (!instrument) p.push(`instrument: ${ins.why}`);
    else if (!scope.length) p.push('the quoted provision does not say which returned payments it covers');
    else if (!scope.includes(instrument)) p.push(`the returned payment was ${instrument === 'ach' ? 'an ACH payment' : 'a paper check'}; the cited provision covers ${scope.map((s) => (s === 'ach' ? 'ACH payments' : 'checks')).join(' and ')} only`);
  }
  // The amount: computed, never typed.
  let correction = null;
  if (o && cap != null) {
    correction = Number(o.amount_cents) - cap;
    if (correction <= 0) p.push(`the ${usd(o.amount_cents)} charge does not exceed the ${usd(cap)} the policy allows; there is nothing to correct`);
  }
  if (c.correction_cents != null && correction != null && Number(c.correction_cents) !== correction) p.push(`the correction must be the computed ${usd(correction)} (${usd(o.amount_cents)} charged less the ${usd(cap)} policy amount), not ${usd(c.correction_cents)}`);
  // The period.
  if (!facts.period || !facts.period.ok) p.push(`accounting period: ${(facts.period && facts.period.text) || 'the posting date is not in an open period'}`);
  const ok = !p.length;
  return { ok, problems: p, computed: ok ? {
    community_id: facts.community.id, property_id: facts.lot.identity.property_id, account_number: facts.lot.identity.account_number, address: facts.lot.identity.address, association: facts.lot.identity.association,
    original_txn_id: o.id, original_date: day(o.transaction_date), original_je_id: je.id, original_reference: je.reference, fee_category: o.charge_category, fee_label: kind.label,
    original_cents: Number(o.amount_cents), cap_cents: cap, correction_cents: correction, offset_account: offset,
    policy_document_id: doc.id, policy_title: doc.title, policy_section: section, policy_quote: short(quote, 1000),
    instrument: instrument || 'not_applicable', instrument_scope: scope, instrument_evidence: instrumentEvidence,
    posting_date: day(facts.posting_date),
  } : null };
}

/** PURE: the item id of the correction of one charge: the same charge is the same item and posts once. */
const itemId = (originalTxnId) => `pfc-${String(originalTxnId)}`;

/** PURE: the journal-entry run item for a gate that passed. */
function itemFor(computed, claim = {}) {
  const k = computed;
  const desc = short(`Correction of ${k.fee_label} ${k.original_date} (${k.original_reference}) from ${usd(k.original_cents)} to the ${usd(k.cap_cents)} policy amount: ${k.address} (account ${k.account_number})`, 300);
  return {
    id: itemId(k.original_txn_id), label: short(`Policy fee correction ${k.address} (account ${k.account_number}): ${usd(k.correction_cents)}`, 120), posting_date: k.posting_date, description: desc,
    lines: [{ account_number: k.offset_account, debit_cents: k.correction_cents, credit_cents: 0, memo: short(`Correction of ${k.original_reference} to policy ${k.policy_section}`, 120) },
      { account_number: '1300', debit_cents: 0, credit_cents: k.correction_cents, memo: short(`Correction of ${k.fee_label} ${k.address}`, 120) }],
    homeowner: { property_id: k.property_id, charge_category: k.fee_category },
    evidence: {
      basis: short(`Correction, not a waiver: the ${k.fee_label} charged ${k.original_date} (${k.original_reference}, owner-ledger row ${k.original_txn_id}) was ${usd(k.original_cents)}; ${k.policy_title} section ${k.policy_section} allows ${usd(k.cap_cents)} ("${short(k.policy_quote, 300)}")${k.instrument !== 'not_applicable' ? `; the returned payment was ${k.instrument === 'ach' ? 'an ACH payment' : 'a paper check'} (${k.instrument_evidence.map((e) => `${e.date} ${short(e.text, 80)}`).join('; ')})` : ''}. Correction ${usd(k.correction_cents)} = ${usd(k.original_cents)} - ${usd(k.cap_cents)}.`, 1500),
      source: `document:${k.policy_document_id}`, document_id: k.policy_document_id, journal_entry_id: k.original_je_id, label: 'correction',
      ...(claim.reason ? { note: short(claim.reason, 300) } : {}),
    },
    policy_correction: { original_transaction_id: k.original_txn_id, property_id: k.property_id, account_number: k.account_number, policy_document_id: k.policy_document_id, section: k.policy_section, quote: k.policy_quote, correction_cents: k.correction_cents },
  };
}

/** The open-period check for a date (standing.periodProblems' rules). */
async function periodOf(supabase, communityId, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day(date))) return { ok: false, text: 'a posting date is required' };
  // Fail closed: a close lookup that errors is not "no close" (the posting path re-checks the period too).
  const { data: through, error: cErr } = await supabase.rpc('close_closed_through', { p_community: communityId }).then((r) => r, (e) => ({ data: null, error: e }));
  if (cErr) return { ok: false, text: `the period close could not be read (${short(cErr.message, 120)}); nothing posts until it can` };
  if (through && day(date) <= day(through)) return { ok: false, text: `${day(date)} is in a closed period (books closed through ${day(through)})` };
  const per = await must(supabase.from('accounting_periods').select('status').eq('community_id', communityId).lte('period_start', day(date)).gte('period_end', day(date)).limit(1), 'accounting period');
  if (!per.length) return { ok: false, text: `no accounting period covers ${day(date)}` };
  if (!['open', 'reopened'].includes(per[0].status)) return { ok: false, text: `${day(date)} is in a ${per[0].status} period` };
  return { ok: true };
}

/** The indexed text of a library document (its chunks), in order, bounded. */
async function documentText(supabase, documentId) {
  const rows = await must(supabase.from('documents').select('id, content').eq('metadata->>library_document_id', documentId).order('id', { ascending: true }).limit(400), 'document text');
  return rows.map((r) => r.content || '').join('\n');
}

/** Find the association's document whose indexed text contains the quote. -> library document id | null */
async function findDocumentByQuote(supabase, community, quote) {
  const words = norm(quote).split(' ').filter((w) => w.length > 3 && /^[a-z0-9$,.%-]+$/.test(w)).slice(0, 6);
  if (words.length < 3) return null;
  const probe = words.slice(0, 3).join('%');
  const rows = await must(supabase.from('documents').select('metadata, content').eq('metadata->>community', community.name).ilike('content', `%${probe}%`).limit(40), 'document search');
  const ids = [...new Set(rows.filter((r) => norm(r.content).includes(norm(quote).slice(0, 80)) && r.metadata && r.metadata.library_document_id).map((r) => r.metadata.library_document_id))];
  return ids.length === 1 ? ids[0] : null;
}

/**
 * Load the facts for one claim. claim = { community_id, original_transaction_id, property_id, account_number,
 * policy_document_id?, section, quote, correction_cents?, reason? }, posting_date. -> facts for gate()
 */
async function loadFacts(supabase, claim, { posting_date, selfReference = null } = {}) {
  const facts = { claim, posting_date };
  const com = await must(supabase.from('communities').select('id, name, account_code').eq('id', claim.community_id).limit(1), 'community');
  facts.community = com[0] || null;
  if (!facts.community) return facts;
  facts.lot = await require('./owner_charges').verifyLot(supabase, { community_id: claim.community_id, property_id: claim.property_id, account_number: claim.account_number || null });
  if (!claim.account_number) facts.lot = { ok: false, error: 'the account number is required with the lot (association + property_id + account number)' };
  const o = /^[0-9a-f-]{36}$/i.test(String(claim.original_transaction_id || '')) ? (await must(supabase.from('homeowner_transactions').select('id, community_id, property_id, transaction_date, txn_type, amount_cents, charge_category, description, raw_row_jsonb, journal_entry_id')
    .eq('id', claim.original_transaction_id).limit(1), 'original charge'))[0] : null;
  facts.original = o || null;
  if (o) {
    const jeId = o.journal_entry_id || (o.raw_row_jsonb && o.raw_row_jsonb.journal_entry_id) || null;
    if (jeId) {
      facts.originalJe = (await must(supabase.from('journal_entries').select('id, reference, status, posting_date, community_id').eq('id', jeId).eq('community_id', claim.community_id).limit(1), 'original entry'))[0] || null;
      if (facts.originalJe) facts.originalLines = (await must(supabase.from('journal_entry_lines').select('debit_cents, credit_cents, chart_of_accounts(account_number)').eq('journal_entry_id', jeId), 'original lines'))
        .map((l) => ({ account_number: l.chart_of_accounts && l.chart_of_accounts.account_number, debit_cents: Number(l.debit_cents || 0), credit_cents: Number(l.credit_cents || 0) }));
    }
    const lo = new Date(Date.parse(`${day(o.transaction_date)}T00:00:00Z`) - 50 * 864e5).toISOString().slice(0, 10);
    const hi = new Date(Date.parse(`${day(o.transaction_date)}T00:00:00Z`) + 6 * 864e5).toISOString().slice(0, 10);
    facts.ledger = await must(supabase.from('homeowner_transactions').select('id, transaction_date, txn_type, amount_cents, charge_category, description').eq('community_id', claim.community_id).eq('property_id', o.property_id)
      .gte('transaction_date', lo).lte('transaction_date', hi).order('transaction_date', { ascending: true }).limit(200), 'owner ledger');
    // Prior policy corrections of this charge (migration 649). Before 649: the log is not ready and nothing posts.
    const { data: prior, error: pe } = await supabase.from('journal_entry_corrections').select('id, correcting_je_id, original_txn_id').eq('kind', 'policy_fee_correction').eq('original_txn_id', o.id).limit(5);
    if (pe) { if (!/original_txn_id|does not exist|schema cache/i.test(pe.message || '')) throw new Error(`policy corrections: ${pe.message}`); facts.logReady = false; facts.priorCorrections = []; }
    else {
      facts.logReady = true;
      facts.priorCorrections = [];
      for (const r of prior || []) {
        const cj = (await must(supabase.from('journal_entries').select('reference, source_reference').eq('id', r.correcting_je_id).limit(1), 'prior correction'))[0] || {};
        facts.priorCorrections.push({ id: r.id, correcting_je_id: r.correcting_je_id, correcting_reference: cj.reference || null, self: !!(selfReference && cj.source_reference === selfReference) });
      }
    }
  }
  const docId = claim.policy_document_id || (claim.quote ? await findDocumentByQuote(supabase, facts.community, claim.quote) : null);
  if (docId && /^[0-9a-f-]{36}$/i.test(String(docId))) {
    facts.document = (await must(supabase.from('library_documents').select('id, community_id, category, status, title, superseded_at, superseded_by_id').eq('id', docId).limit(1), 'policy document'))[0] || null;
    if (facts.document) facts.documentText = await documentText(supabase, facts.document.id);
  }
  facts.period = await periodOf(supabase, claim.community_id, posting_date);
  return facts;
}

/** Evaluate one claim: the gate's verdict and, when it passes, the run item. */
async function evaluate(supabase, claim, { posting_date, selfReference = null } = {}) {
  const facts = await loadFacts(supabase, claim, { posting_date, selfReference });
  const g = gate(facts);
  return { ...g, item: g.ok ? itemFor(g.computed, claim) : null, document_id: facts.document ? facts.document.id : null };
}

/**
 * Kat prepares the policy corrections of one association (her work tool): each claim through the gate; the corrections
 * that pass go into ONE journal-entry run, routed under her standing authority (lib/authorization/standing): posted
 * under her authority, Amanda's review, or held. A class not yet granted is held (the run stays prepared), never sent to
 * the owner as a request from here. -> { corrections: [{ original_transaction_id, outcome, reasons, computed }], run }
 */
async function prepareCorrections(supabase, { community_id, claims = [], by, today = null, deps = {} }) {
  const M = deps.monthlyRuns || require('./monthly_runs');
  const SA = deps.standing || require('../authorization/standing');
  const date = today || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const out = { corrections: [], run: null };
  const items = [];
  for (const raw of claims.slice(0, 25)) {
    const claim = { ...raw, community_id };
    const r = await evaluate(supabase, claim, { posting_date: date, selfReference: `KATJE:${community_id}:${itemId(claim.original_transaction_id)}` });
    if (!r.ok) { out.corrections.push({ original_transaction_id: claim.original_transaction_id, outcome: 'refused', reasons: r.problems }); continue; }
    items.push(r.item);
    out.corrections.push({ original_transaction_id: claim.original_transaction_id, outcome: 'prepared', item_id: r.item.id, computed: { correction_cents: r.computed.correction_cents, original_cents: r.computed.original_cents, cap_cents: r.computed.cap_cents, instrument: r.computed.instrument, policy_document_id: r.computed.policy_document_id, section: r.computed.policy_section } });
  }
  if (!items.length) return out;
  const prepared = await M.prepare(supabase, { community_id, process: 'journal_entry', period_month: `${date.slice(0, 7)}-01`, actor: `${M.KAT} (policy fee corrections)`, items, by });
  if (prepared.skipped || prepared.failed || !prepared.run) {
    out.run = { run_id: prepared.run_id || null, decision: 'not_prepared', reasons: [prepared.skipped || prepared.error || 'not prepared'] };
    for (const c of out.corrections) if (c.outcome === 'prepared') { c.outcome = 'not_prepared'; c.reasons = out.run.reasons; }
    return out;
  }
  const run = prepared.run;
  const blocking = (run.exceptions || []).filter((e) => e && e.severity === 'blocking');
  out.run = { run_id: run.id, status: run.status, existing: !!prepared.existing };
  if (blocking.length) {
    out.run.decision = 'refuse'; out.run.reasons = blocking.map((b) => b.text);
    for (const c of out.corrections) if (c.outcome === 'prepared') { const mine = blocking.filter((b) => b.item_id === c.item_id).map((b) => b.text); if (mine.length || !blocking.some((b) => b.item_id)) { c.outcome = 'refused'; c.reasons = mine.length ? mine : out.run.reasons; } }
    return out;
  }
  if (run.status === 'posted') { out.run.decision = 'execute'; for (const c of out.corrections) if (c.outcome === 'prepared') c.outcome = 'posted'; return out; }
  if (run.status !== 'prepared') { out.run.decision = 'not_prepared'; out.run.reasons = [`run is ${run.status}`]; return out; }
  const evidence = { explanation: `Policy fee corrections (corrections of improperly assessed charges, not waivers): ${short(items.map((i) => i.label).join('; '), 700)}`, source: items[0].evidence.source, document_id: items[0].evidence.document_id };
  const sa = await SA.authorize({ supabase, persona: 'kat', action_class: 'policy_fee_correction', community_id, items: [{ run_id: run.id }], evidence, dryRun: !!deps.dryRun });
  const r0 = (sa.results || [])[0] || {};
  const decision = sa.decision === 'mixed' ? r0.decision : (r0.decision || sa.decision);
  const reasons = (r0.reasons || sa.reasons || []).map((x) => x.text || String(x));
  out.run.decision = decision; out.run.reasons = reasons;
  const notGranted = decision === 'escalate' && (r0.reasons || sa.reasons || []).some((x) => ['no_standing_authority', 'class_not_covered'].includes(x.code));
  if (decision === 'execute' && r0.ok !== false) { for (const c of out.corrections) if (c.outcome === 'prepared') c.outcome = 'posted'; }
  else if (decision === 'review') { out.run.review_id = sa.review && sa.review.objective_id; for (const c of out.corrections) if (c.outcome === 'prepared') { c.outcome = 'in_review'; c.reasons = reasons; } }
  else if (notGranted) { out.run.held = 'awaiting_authority'; for (const c of out.corrections) if (c.outcome === 'prepared') { c.outcome = 'held_awaiting_authority'; c.reasons = reasons; } }
  else if (decision === 'escalate') {
    // Over a limit, a write-off account or another reserved reason: the existing owner request path (Tessa), as for any run.
    try { const sent = await SA.escalate({ supabase, action_class: 'policy_fee_correction', escalation: sa.escalation }); out.run.authorization_id = sent && sent.id; } catch (e) { out.run.escalation_error = e.message; }
    for (const c of out.corrections) if (c.outcome === 'prepared') { c.outcome = 'escalated'; c.reasons = reasons; }
  } else for (const c of out.corrections) if (c.outcome === 'prepared') { c.outcome = decision === 'failed' ? 'failed' : 'refused'; c.reasons = reasons.length ? reasons : [r0.detail || decision]; }
  return out;
}

/** The posted policy corrections of these original charges (the verified result). -> Map(original_txn_id -> row) */
async function postedFor(supabase, originalTxnIds = []) {
  const ids = originalTxnIds.filter((x) => /^[0-9a-f-]{36}$/i.test(String(x)));
  if (!ids.length) return new Map();
  const { data, error } = await supabase.from('journal_entry_corrections').select('id, original_txn_id, correcting_je_id, correction_cents, policy_document_id, policy_section, instrument, created_at').eq('kind', 'policy_fee_correction').in('original_txn_id', ids).limit(100);
  if (error) { if (/original_txn_id|does not exist|schema cache/i.test(error.message || '')) return new Map(); throw new Error(`policy corrections: ${error.message}`); }
  const out = new Map();
  for (const r of data || []) {
    const je = (await must(supabase.from('journal_entries').select('reference, status').eq('id', r.correcting_je_id).limit(1), 'correction entry'))[0] || {};
    if (je.status === 'posted') out.set(r.original_txn_id, { ...r, reference: je.reference });
  }
  return out;
}

module.exports = { FEE_KINDS, POLICY_CATEGORY, norm, amountsIn, scopeOf, instrumentOfText, instrumentFrom, gate, itemId, itemFor, periodOf, loadFacts, evaluate, prepareCorrections, postedFor, findDocumentByQuote };

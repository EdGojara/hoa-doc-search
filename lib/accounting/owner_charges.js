// ============================================================================
// lib/accounting/owner_charges.js  (Ed 2026-12-02: Kat completes homeowner charge requests)
// ----------------------------------------------------------------------------
// Ed: "Kat needs to be able to prepare these charges, obtain approval where required, post them
// through the existing controlled accounting workflow and notify the requesting employee once
// completed. Do not bypass the current interest posting restrictions or other accounting controls."
//
// Nothing here posts by itself. A staff request for owner charges ("09/29/2026 - Certified Letter $25.00")
// becomes:
//   identity   each lot verified by association + property_id + account number, never a house number alone
//   route      the charge type decides the path:
//                fee (certified letter, payment plan, clubhouse rental, late fee): an owner charge item
//                  (homeowner { property_id, charge_category }: the entry's 1300 line IS the owner row, written
//                  by gl_post_entry in the same transaction; a direct JE to 1300 is never prepared)
//                interest: never charged here; it belongs to the prepared interest runs, which only the owner
//                  approves (interest posting is paused: lib/authorization/standing_rules PAUSED)
//                attorney fee: the legal bill-back with the owner's approval (lib/legal: Legal Invoice Review)
//                credit, waiver, refund, write-off: restricted classes, the owner's decision
//   duplicates the owner ledger (a same-amount charge of that kind near that date) and Kat's prepared and posted
//              runs (stable item ids: the same charge resubmitted is the same item and posts once)
//   run        ONE journal-entry run per association for the routine charges and one for those the detector will
//              route to review (back-dated beyond the authority's window, over materiality), so routine work is never
//              held behind an exception
//   decision   lib/authorization/standing.authorize under Kat's assessment_charge authority: execute (posted under
//              her authority, recorded as Kat, never as the owner), review (Amanda's independent review queue),
//              escalate (owner_run_authorization.requestPackage: Tessa's email to Ed), refuse (the reason)
// The completion notice is lib/team/kat_charge_requests.onRunPosted, called by monthly_runs.approveAndPost.
// ============================================================================

const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const day = (d) => String(d || '').slice(0, 10);
const usd = (c) => `$${(Number(c) / 100).toFixed(2)}`;

// Order matters: a restricted ask first, then the routed kinds, then the fees.
const CHARGE_TYPES = [
  { type: 'credit', re: /\b(credit|waive|waiver|refund|write.?off|reverse|reversal|remove)\b/i, route: 'restricted' },
  { type: 'attorney_fee', re: /\b(legal\s+fee|attorney|counsel)/i, route: 'legal_billback' },
  { type: 'interest', re: /\binterest\b/i, route: 'interest' },
  { type: 'certified_letter', re: /certified\s+letter/i, route: 'fee', account: '2300', category: 'certified_letter', label: 'Certified letter fee' },
  { type: 'payment_plan_fee', re: /payment\s+plan/i, route: 'fee', account: '2300', category: 'admin_fee', label: 'Payment plan fee' },
  { type: 'clubhouse_rental', re: /club\s*house/i, route: 'fee', account: '4070', category: 'other', label: 'Clubhouse rental' },
  { type: 'late_fee', re: /\blate\s+fee/i, route: 'fee', account: '4030', category: 'admin_fee', label: 'Late fee' },
];
const typeOf = (text) => CHARGE_TYPES.find((c) => c.re.test(String(text || ''))) || { type: 'unknown', route: 'unknown' };

/**
 * PURE: the charges a staff request lists, as Celina writes them: "MM/DD/YYYY - <what> $amount" one after another.
 * -> [{ date: 'YYYY-MM-DD', text, amount_cents|null, type, route }]
 */
function parseAsks(text) {
  const t = String(text || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const out = [];
  const re = /(\d{2})\/(\d{2})\/(\d{4})\s+-\s+(.+?)(?=\s+\d{2}\/\d{2}\/\d{4}\s+-\s|\s+Please\b|\s+Thank|\s+Kind\s+Regards|\s+Regards|$)/g;
  let m;
  while ((m = re.exec(t))) {
    const body = m[4].trim();
    const amt = /\$\s*([\d,]+\.\d{2})\s*$/.exec(body) || /\$\s*([\d,]+\.\d{2})/.exec(body);
    const what = body.replace(/\$\s*[\d,]+\.\d{2}\s*$/, '').trim();
    const k = typeOf(what);
    out.push({ date: `${m[3]}-${m[1]}-${m[2]}`, text: short(what, 200), amount_cents: amt ? Math.round(Number(amt[1].replace(/,/g, '')) * 100) : null, type: k.type, route: k.route });
  }
  return out;
}

/** PURE: the stable item id of one charge (same charge, same id: it can post only once). */
function chargeId(propertyId, date, type, amountCents) {
  return `chg-${String(propertyId).slice(0, 8)}-${String(date).replace(/-/g, '')}-${type}-${Number(amountCents)}`;
}

/** PURE: a street address compared on its house number and first street word ("19927 Black Canyon Drive" ~ "19927 Black Canyon Dr."). */
function sameStreet(a, b) {
  const k = (s) => { const m = /(\d+)\s+([A-Za-z]+)/.exec(String(s || '')); return m ? `${m[1]} ${m[2].toLowerCase()}` : null; };
  return !!k(a) && k(a) === k(b);
}

/**
 * The lot's identity: association + property_id + account number. Refused when the lot is not in the association,
 * has no account number, the account number given differs, or the address named is a different lot.
 * -> { ok, identity: { association, community_id, property_id, account_number, address } } | { ok:false, error }
 */
async function verifyLot(supabase, { community_id, property_id, account_number = null, address = null }) {
  if (!community_id || !property_id) return { ok: false, error: 'the association and the lot (property_id) are both required; a house number alone is never enough' };
  const { data: p, error } = await supabase.from('properties').select('id, community_id, street_address, trusted_account_number, vantaca_account_id, communities(name)').eq('id', property_id).maybeSingle();
  if (error) throw new Error(`properties: ${error.message}`);
  if (!p || p.community_id !== community_id) return { ok: false, error: 'that lot is not in this association' };
  if (!p.trusted_account_number) return { ok: false, error: `${p.street_address} has no account number on file; the lot cannot be identified for a charge` };
  if (account_number && ![p.trusted_account_number, p.vantaca_account_id].map(String).includes(String(account_number).trim())) return { ok: false, error: `account ${account_number} is not ${p.street_address} (its account is ${p.trusted_account_number})` };
  if (address && !sameStreet(address, p.street_address)) return { ok: false, error: `the address named (${short(address, 80)}) is not ${p.street_address}` };
  return { ok: true, identity: { association: p.communities && p.communities.name, community_id, property_id: p.id, account_number: p.trusted_account_number, address: p.street_address } };
}

/** PURE: one fee charge as a Kat journal-entry item (the 1300 line is the owner row; the engine writes it). */
function feeItem({ identity, charge, kind, source, request = null }) {
  const id = chargeId(identity.property_id, charge.date, kind.type, charge.amount_cents);
  const desc = short(`${kind.label}: ${charge.text}`, 200);
  return { id, label: `${kind.label} ${identity.address} (account ${identity.account_number}) ${charge.date}: ${usd(charge.amount_cents)}`, posting_date: charge.date, description: desc,
    lines: [{ account_number: '1300', debit_cents: charge.amount_cents, credit_cents: 0, memo: short(`${kind.label} ${identity.address}`, 120) },
      { account_number: kind.account, debit_cents: 0, credit_cents: charge.amount_cents, memo: short(`${kind.label} ${identity.address}`, 120) }],
    homeowner: { property_id: identity.property_id, charge_category: kind.category },
    evidence: { basis: `Staff request to add the ${kind.label.toLowerCase()} of ${usd(charge.amount_cents)} dated ${charge.date} to ${identity.address} (association ${identity.association}, account ${identity.account_number}): "${short(charge.text, 160)}".`, source, ...(request && request.inbound_id ? { email_id: request.inbound_id } : {}) },
    ...(request ? { request: { objective_id: request.objective_id || null, inbound_id: request.inbound_id || null, requester: request.requester || null } } : {}) };
}

/** Duplicate guard: the owner ledger (a same-amount charge near that date) and Kat's runs (the same item, prepared or posted). */
async function duplicates(supabase, { community_id, property_id, date, amount_cents, id }) {
  const out = [];
  const lo = new Date(`${date}T00:00:00Z`); lo.setUTCDate(lo.getUTCDate() - 7);
  const hi = new Date(`${date}T00:00:00Z`); hi.setUTCDate(hi.getUTCDate() + 7);
  const { data: rows, error } = await supabase.from('homeowner_transactions').select('id, transaction_date, amount_cents, description, txn_type').eq('community_id', community_id).eq('property_id', property_id)
    .eq('amount_cents', amount_cents).in('txn_type', ['charge', 'balance_brought_forward']).gte('transaction_date', lo.toISOString().slice(0, 10)).lte('transaction_date', hi.toISOString().slice(0, 10)).limit(5);
  if (error) throw new Error(`owner ledger: ${error.message}`);
  for (const r of rows || []) out.push(`the owner ledger already has ${usd(r.amount_cents)} on ${day(r.transaction_date)} (${short(r.description, 80)}, row ${r.id})`);
  const { data: je, error: jee } = await supabase.from('journal_entries').select('reference').eq('community_id', community_id).eq('source_reference', `KATJE:${community_id}:${id}`).neq('status', 'voided').limit(1);
  if (jee) throw new Error(`journal entries: ${jee.message}`);
  if ((je || []).length) out.push(`already posted as ${je[0].reference}`);
  return out;
}

/** The route the standing-authority detector will take for this date (back-dated beyond the window -> review). PURE. */
function routeGroup(date, today, conditions = {}) {
  const back = Number(conditions.backdate_days || 0);
  const RULES = require('../authorization/standing_rules');
  const f = RULES.detectUnusual({ amount_cents: 0, today, entries: [{ posting_date: date, lines: [] }] }, { backdate_days: back });
  return f.some((x) => x.code === 'backdated') ? 'review' : 'routine';
}

/**
 * Prepare (and route under standing authority) the fee charges of one or more requests in ONE association.
 *   charges: [{ property_id, account_number?, address?, date, text, amount_cents, type?, request? }]
 *   by:      monthly_runs provenance ({ provenance: 'teammate_independent', executor }), never defaulted
 * -> { runs: [{ run_id, group, decision, executed, review_id, authorization_id, reasons, items }], routed: [...], refused: [...] }
 */
async function prepareOwnerCharges(supabase, { community_id, charges = [], by, requester = null, source = 'staff request', today = null, deps = {} }) {
  const M = deps.monthlyRuns || require('./monthly_runs');
  const SA = deps.standing || require('../authorization/standing');
  const todayIso = today || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const out = { runs: [], routed: [], refused: [] };
  const policy = await SA.loadPolicy(supabase);
  const auth = require('../authorization/standing_rules').activeAuthority(policy.authorities || [], 'kat', 'assessment_charge', community_id);
  const groups = { routine: [], review: [] };
  for (const c of charges) {
    const kind = c.type ? (CHARGE_TYPES.find((k) => k.type === c.type) || typeOf(c.text)) : typeOf(c.text);
    const ref = { property_id: c.property_id, date: c.date, text: c.text, amount_cents: c.amount_cents, type: kind.type, request: c.request || null };
    if (kind.route !== 'fee') { out.routed.push({ ...ref, route: kind.route, why: kind.route === 'interest' ? 'interest is charged only through the prepared interest runs, on the owner\'s approval' : kind.route === 'legal_billback' ? 'an attorney fee is billed back through Legal Invoice Review with the owner\'s approval' : kind.route === 'restricted' ? 'a credit, waiver, refund or write-off is the owner\'s decision' : 'the charge type is not recognized' }); continue; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(c.date || '')) || !(Number.isInteger(c.amount_cents) && c.amount_cents > 0)) { out.refused.push({ ...ref, why: 'a date and a positive amount are required' }); continue; }
    const lot = await verifyLot(supabase, { community_id, property_id: c.property_id, account_number: c.account_number || null, address: c.address || null });
    if (!lot.ok) { out.refused.push({ ...ref, why: lot.error }); continue; }
    const item = feeItem({ identity: lot.identity, charge: c, kind, source: c.request && c.request.inbound_id ? `email:${c.request.inbound_id}` : source, request: c.request || null });
    const dup = await duplicates(supabase, { community_id, property_id: c.property_id, date: c.date, amount_cents: c.amount_cents, id: item.id });
    if (dup.length) { out.refused.push({ ...ref, item_id: item.id, identity: lot.identity, why: `possible duplicate: ${dup.join('; ')}`, duplicate: true }); continue; }
    groups[routeGroup(c.date, todayIso, (auth && auth.conditions) || {})].push({ item, ref: { ...ref, identity: lot.identity } });
  }
  for (const [group, list] of Object.entries(groups)) {
    if (!list.length) continue;
    const items = list.map((x) => x.item);
    const latest = items.map((i) => i.posting_date).sort().slice(-1)[0];
    const prepared = await M.prepare(supabase, { community_id, process: 'journal_entry', period_month: `${latest.slice(0, 7)}-01`, actor: `${M.KAT} (owner charges${requester ? ` requested by ${requester}` : ''})`, items, by });
    if (prepared.skipped || prepared.failed || !prepared.run) { out.runs.push({ run_id: prepared.run_id || null, group, decision: 'not_prepared', reasons: [prepared.skipped || prepared.error || 'not prepared'], items: list.map((x) => x.ref) }); continue; }
    const run = prepared.run;
    const row = { run_id: run.id, group, existing: !!prepared.existing, status: run.status, items: list.map((x) => ({ ...x.ref, item_id: x.item.id })) };
    const blocking = (run.exceptions || []).filter((e) => e && e.severity === 'blocking');
    if (blocking.length) { out.runs.push({ ...row, decision: 'refuse', reasons: blocking.map((b) => b.text) }); continue; }
    if (run.status !== 'prepared') { out.runs.push({ ...row, decision: run.status === 'posted' ? 'execute' : 'not_prepared', executed: run.status === 'posted', reasons: [`run is ${run.status}`] }); continue; }
    // Already in front of the owner (an earlier pass escalated it): never a second request for the same run.
    const pending = await require('./interest_presentation').pendingRequestFor(supabase, [run.id]);
    if (pending) { out.runs.push({ ...row, decision: 'escalate', authorization_id: pending.id, reasons: ['already sent to the owner for approval'] }); continue; }
    const evidence = { explanation: `Owner charges requested by staff${requester ? ` (${requester})` : ''}: ${short(items.map((i) => i.label).join('; '), 700)}`, source: list[0].item.evidence.source, ...(list[0].item.evidence.email_id ? { email_id: list[0].item.evidence.email_id } : {}) };
    const sa = await SA.authorize({ supabase, persona: 'kat', action_class: 'assessment_charge', community_id, items: [{ run_id: run.id }], evidence });
    const r0 = (sa.results || [])[0] || {};
    const res = { ...row, decision: sa.decision === 'mixed' ? r0.decision : sa.decision, reasons: (sa.reasons || r0.reasons || []).map((x) => x.text || String(x)) };
    if (res.decision === 'execute') res.executed = r0.ok !== false;
    if (res.decision === 'failed') res.reasons = [r0.detail || 'the posting failed'];
    if (sa.review) res.review_id = sa.review.objective_id || null;
    if (sa.escalation) {
      try { const sent = await SA.escalate({ supabase, action_class: 'assessment_charge', escalation: sa.escalation }); res.authorization_id = sent && sent.id; }
      catch (e) { res.escalation_error = e.message; }
    }
    out.runs.push(res);
  }
  return out;
}

module.exports = { CHARGE_TYPES, typeOf, parseAsks, chargeId, sameStreet, verifyLot, feeItem, duplicates, routeGroup, prepareOwnerCharges };

// ============================================================================
// lib/banking/remittance_accounts.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Kat confirms the bank payment-account crosswalk (bank_remittance_accounts, migration 650): which lot a NewFirst
// iRemit account number belongs to, usually a number from before Vantaca (C3).
//
// Ed: "Kat is responsible for confirming the mappings using our historical conversion records, property records, owner
// names and payment history. Amanda oversees the process and reviews exceptions. Do not require individual manual
// approval of 2,535 mappings when the supporting records agree. Where evidence conflicts, especially with ownership
// changes or ambiguous lots, hold only those mappings for review. ... Preserve the source evidence and audit trail."
//
// decide() is PURE: one proposed row + what the records say -> confirm, or hold with the specific conflict.
//   confirm  every check agrees: the lot is live and in the row's association; it has exactly one current owner; the
//            source (C3) record names that owner (the same name rule the payment intake uses) and does not mark the
//            account sold; no earlier posted iRemit receipt ties the number to a different lot.
//   hold     the row stays PROPOSED (never used to match a payment) with review_reason set, for Amanda's review:
//            lot_not_live, wrong_association, receipt_history_conflict, ambiguous_owner, ownership_changed,
//            owner_name_differs, no_source_name.
// confirmRows() writes Kat's result (bounded per pass): a confirmed row carries confirmed_by / confirmed_at /
// confirmed_provenance (teammate_independent: her standing authority) and the rule that passed is appended to its
// evidence; the source evidence (file names, sha256) is never removed. A confirmed or retired row is never changed here
// (the update is guarded on status = 'proposed'). One audit event per association per pass.
// review() opens ONE objective per association for Amanda listing the held rows, and resolves it when none are held.
// ============================================================================
'use strict';

const KAT = 'Kat Reed (AI accounting manager)';
const PREFIX = 'remittance_accounts_review:';
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const REASONS = {
  lot_not_live: 'the lot is not a live lot',
  wrong_association: 'the lot is not in this association',
  receipt_history_conflict: 'an earlier posted iRemit receipt from this number went to a different lot',
  ambiguous_owner: 'the lot does not have exactly one current owner on record',
  ownership_changed: 'the source record marks the account sold (an ownership change)',
  owner_name_differs: 'the source owner name does not agree with the lot\'s current owner (likely a prior owner\'s number)',
  no_source_name: 'the source record has no owner name to compare',
};

/**
 * PURE. row: { community_id, property_id, remittance_account, source_owner_name, source_status }
 * facts: { lot: { community_id, live } | null, currentOwnerNames: [names] | null (null: not exactly one current owner),
 *          receiptLots: [property_id] (earlier posted iRemit receipts from this number), namesAgree(a, list) }
 * -> { action: 'confirm', rule } | { action: 'hold', reason, text }
 */
function decide(row, facts) {
  const hold = (reason) => ({ action: 'hold', reason, text: REASONS[reason] });
  const lot = facts.lot;
  if (!lot || !lot.live) return hold('lot_not_live');
  if (lot.community_id !== row.community_id) return hold('wrong_association');
  if ((facts.receiptLots || []).some((p) => p !== row.property_id)) return hold('receipt_history_conflict');
  if (!facts.currentOwnerNames) return hold('ambiguous_owner');
  if (String(row.source_status || '').trim().toUpperCase() === 'S') return hold('ownership_changed');
  if (!String(row.source_owner_name || '').trim()) return hold('no_source_name');
  if (!facts.namesAgree(row.source_owner_name, facts.currentOwnerNames)) return hold('owner_name_differs');
  const receipts = (facts.receiptLots || []).length;
  return { action: 'confirm', rule: `the source record lists this number at this lot, names its current owner (the only current owner on record), is not marked sold${receipts ? ', and earlier posted iRemit receipts from this number went to this lot' : ', and no earlier receipt ties the number to another lot'}` };
}

// ---- facts (read only) ---------------------------------------------------------------------------------------------
async function factsFor(supabase, rows) {
  const pids = [...new Set(rows.map((r) => r.property_id))];
  const lots = {}; const tenures = {}; const names = {};
  for (let i = 0; i < pids.length; i += 200) {
    const g = pids.slice(i, i + 200);
    for (const p of await must(supabase.from('properties').select('id, community_id, excluded_at').in('id', g), 'lots')) lots[p.id] = { community_id: p.community_id, live: !p.excluded_at };
    const ten = await must(supabase.from('ownership_tenures').select('id, property_id').in('property_id', g).eq('kind', 'owner').is('end_date', null), 'current tenures');
    for (const t of ten) (tenures[t.property_id] = tenures[t.property_id] || []).push(t.id);
    const one = ten.filter((t) => tenures[t.property_id].length === 1);
    if (one.length) {
      const own = await must(supabase.from('property_ownerships').select('tenure_id, contacts(full_name)').in('tenure_id', one.map((t) => t.id)), 'current owners');
      for (const o of own) {
        const pid = one.find((t) => t.id === o.tenure_id).property_id; const c = o.contacts || {};
        if (c.full_name) (names[pid] = names[pid] || []).push(c.full_name);
      }
    }
  }
  const receiptLots = {};
  const byCom = {}; for (const r of rows) (byCom[r.community_id] = byCom[r.community_id] || new Set()).add(r.remittance_account);
  for (const [cid, set] of Object.entries(byCom)) {
    const accts = [...set];
    for (let i = 0; i < accts.length; i += 200) {
      const ids = await must(supabase.from('homeowner_receipt_identities').select('account_ref, homeowner_transaction_id').eq('community_id', cid).eq('source_system', 'iremit').in('account_ref', accts.slice(i, i + 200)), 'earlier iRemit receipts');
      const tx = ids.length ? await must(supabase.from('homeowner_transactions').select('id, property_id').in('id', ids.map((x) => x.homeowner_transaction_id).filter(Boolean)), 'receipt lots') : [];
      for (const x of ids) { const t = tx.find((y) => y.id === x.homeowner_transaction_id); if (t) (receiptLots[`${cid}|${x.account_ref}`] = receiptLots[`${cid}|${x.account_ref}`] || new Set()).add(t.property_id); }
    }
  }
  return (row) => ({ lot: lots[row.property_id] || null, currentOwnerNames: (tenures[row.property_id] || []).length === 1 ? (names[row.property_id] || []) : null,
    receiptLots: [...(receiptLots[`${row.community_id}|${row.remittance_account}`] || [])], namesAgree: require('./payment_file_intake').namesAgree });
}

/**
 * Kat's pass: proposed rows not checked yet (then held rows due a re-check, oldest first), bounded.
 * opts: { community_id, limit, recheckHours, dryRun, now, by } -> { checked, confirmed, held, by_reason, by_community }
 */
async function confirmRows(supabase, { community_id = null, limit = 600, recheckHours = 24, dryRun = false, now = new Date(), deps = {} } = {}) {
  const at = new Date(now).toISOString();
  const recheck = new Date(new Date(now).getTime() - recheckHours * 3600e3).toISOString();
  const load = () => {
    let q = supabase.from('bank_remittance_accounts').select('id, community_id, property_id, association_code, remittance_account, vantaca_account_id, source_owner_name, source_status, evidence, checked_at')
      .eq('status', 'proposed');
    if (community_id) q = q.eq('community_id', community_id);
    return q.or(`checked_at.is.null,checked_at.lt.${recheck}`).order('checked_at', { ascending: true, nullsFirst: true }).limit(limit);
  };
  const r = deps.rows ? { data: deps.rows, error: null } : await load();
  if (r.error) { if (/bank_remittance_accounts|PGRST205|does not exist/i.test(r.error.message)) return { checked: 0, confirmed: 0, held: 0, skipped: 'migration 650 not applied' }; throw new Error(`proposed mappings: ${r.error.message}`); }
  const rows = r.data || [];
  const out = { checked: rows.length, confirmed: 0, held: 0, by_reason: {}, by_community: {}, errors: [] };
  if (!rows.length) return out;
  const factOf = deps.factOf || await factsFor(supabase, rows);
  for (const row of rows) {
    const d = decide(row, factOf(row));
    const c = (out.by_community[row.community_id] = out.by_community[row.community_id] || { confirmed: 0, held: 0 });
    if (d.action === 'confirm') { out.confirmed++; c.confirmed++; } else { out.held++; c.held++; out.by_reason[d.reason] = (out.by_reason[d.reason] || 0) + 1; }
    if (dryRun) continue;
    const patch = d.action === 'confirm'
      ? { status: 'confirmed', confirmed_by: KAT, confirmed_at: at, confirmed_provenance: 'teammate_independent', checked_by: KAT, checked_at: at, review_reason: null,
        evidence: `${row.evidence} | Confirmed by ${KAT} ${at.slice(0, 10)} under her standing authority: ${d.rule}.`.slice(0, 8000) }
      : { checked_by: KAT, checked_at: at, review_reason: `${d.reason}: ${d.text}` };
    const up = await supabase.from('bank_remittance_accounts').update(patch).eq('id', row.id).eq('status', 'proposed');
    if (up.error) out.errors.push(`${row.id}: ${up.error.message}`);
  }
  if (!dryRun) {
    for (const [cid, c] of Object.entries(out.by_community)) {
      try {
        const A = require('../audit/record_event');
        const ev = A.buildAiAuditEvent({ community_id: cid, actor_persona: 'kat', actor_name: KAT, authority_class: 'bank_statement_intake', route: 'lib/banking/remittance_accounts', record_ownership: 'association_record',
          entity_type: 'bank_remittance_accounts', entity_id: cid, action: 'remittance_accounts.checked', new_value: { confirmed: c.confirmed, held: c.held },
          reason: 'Kat checked the proposed bank payment-account crosswalk against the property, owner and receipt records: confirmed where they agree, held for Amanda\'s review where they conflict (Ed 12/4).',
          evidence: { by_reason: out.by_reason, checked_at: at, provenance: 'teammate_independent' }, idempotency_key: `remittance_accounts_checked:${cid}:${at}` });
        const ins = await supabase.from('audit_events').insert({ ...ev, provenance: 'teammate_independent' });
        if (ins.error && /provenance/.test(ins.error.message || '')) await supabase.from('audit_events').insert(ev);
      } catch (e) { out.errors.push(`audit ${cid}: ${e.message}`); }
    }
  }
  return out;
}

/** Amanda's review: ONE objective per association listing its held mappings; resolved when none are held. */
async function review(supabase, { now = new Date(), deps = {} } = {}) {
  const R = deps.request || require('../amanda/request');
  const out = { opened: 0, attached: 0, resolved: 0, errors: [] };
  const held = await supabase.from('bank_remittance_accounts').select('community_id, remittance_account, property_id, review_reason').eq('status', 'proposed').not('review_reason', 'is', null).limit(5000);
  if (held.error) { if (/bank_remittance_accounts|PGRST205|does not exist/i.test(held.error.message)) return { ...out, skipped: 'migration 650 not applied' }; throw new Error(`held mappings: ${held.error.message}`); }
  const by = {}; for (const h of held.data || []) (by[h.community_id] = by[h.community_id] || []).push(h);
  for (const [cid, list] of Object.entries(by)) {
    const reasons = {}; for (const h of list) { const k = String(h.review_reason).split(':')[0]; reasons[k] = (reasons[k] || 0) + 1; }
    const summary = Object.entries(reasons).map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`).join(', ');
    const t = await R.attachOrOpen(supabase, { subjectKey: `${PREFIX}${cid}`, community: { id: cid }, domain: 'accounting', title: `Review ${list.length} held bank payment-account mappings`.slice(0, 200),
      nextAction: `amanda: review the mappings Kat held (${summary}); a held number is never used to match a payment, and its payments stay in unidentified receipts until it is resolved`.slice(0, 500),
      ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: 'normal', refs: { kind: 'remittance_accounts_review', held: list.length, by_reason: reasons } });
    if (!t.obj) { out.errors.push(`${cid}: ${t.reason || 'not opened'}`); continue; }
    if (t.obj.created) out.opened++; else out.attached++;
  }
  try {
    const open = await must(supabase.from('objectives').select('id, subject_key').like('subject_key', `${PREFIX}%`).in('status', ['open', 'waiting_human', 'waiting_third_party']).limit(100), 'open reviews');
    for (const o of open) {
      if (by[String(o.subject_key).slice(PREFIX.length)]) continue;
      const at = new Date(now).toISOString();
      const up = await supabase.from('objectives').update({ status: 'resolved', closed_at: at, closed_reason: `cleared: no held mappings (checked ${at.slice(0, 16)})`, next_action: null, next_action_due: null, updated_at: at }).eq('id', o.id);
      if (up.error) out.errors.push(`resolve ${o.id}: ${up.error.message}`); else out.resolved++;
    }
  } catch (e) { out.errors.push(`resolve: ${e.message}`); }
  return out;
}

/** The sweep step: Kat's pass, then Amanda's review list. */
async function sweep(supabase, { now = new Date(), deps = {} } = {}) {
  const confirmed = await confirmRows(supabase, { now, deps });
  const reviewed = confirmed.skipped ? { skipped: confirmed.skipped } : await review(supabase, { now, deps });
  return { confirmed, reviewed };
}

module.exports = { decide, factsFor, confirmRows, review, sweep, REASONS, PREFIX, KAT };

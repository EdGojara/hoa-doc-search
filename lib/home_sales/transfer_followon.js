// ============================================================================
// lib/home_sales/transfer_followon.js  (Ed 2026-11-29: Reese completes the record after a transfer)
// ----------------------------------------------------------------------------
// Ed: when a transfer completes, Reese also coordinates the follow-on changes,
// using the EXISTING services:
//   accounting   the seller / buyer owner-ledger split, the former owner's balance and the
//                transfer and capitalization fees are the transfer package's own work
//                (approve_ownership_proposal stamps the seller's ledger to the seller tenure;
//                Kat's closing-package run posts the capitalization fee, the configured closing
//                fees and any settlement interest, each keyed by the proposal so it posts once).
//                Here: what that left (a seller balance or credit, a failed fee posting, a held
//                proration or interest month) becomes an exception in Reese's queue.
//   portal       the seller's grant to THIS lot is revoked (the seller's account and other lots
//                stay; the same update as POST /api/portal-admin/users/:id/revoke-property);
//                the buyer is set up through the invite roster and the silent account create
//                (lib/portal/invite_roster + lib/portal/silent_create): an account with status
//                'invited', marked for a later invitation, and NOTHING is sent (launch hold).
//                An account that already exists gets this lot (insert-if-missing; a grant staff
//                revoked stays revoked). A buyer the roster cannot invite (no email, a shared or
//                management inbox, revoked access) is an exception in Reese's queue.
//   audit        one AI audit event per step (migration 617), under Reese's standing authority,
//                each with an idempotency key, so a re-run records nothing twice.
// Nothing here sends an email, a letter or an invitation, moves money, or changes a balance.
// ============================================================================
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const ymd = (d) => String(d || '').slice(0, 10);
const usd = (c) => `${Number(c) < 0 ? '-' : ''}$${(Math.abs(Number(c || 0)) / 100).toFixed(2)}`;
const prevDay = (d) => { const x = new Date(`${ymd(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };

/** PURE: the accounting exceptions a transferred row leaves for Reese (empty = clean). */
function accountingExceptions(row, result, capitalization) {
  const out = [];
  const st = (row && row.settlement) || null;
  if (st && Number(st.expected_seller_cents) > 0) out.push(`the former owner still owes ${usd(st.expected_seller_cents)} after the closing: follow up on collection with the former owner`);
  if (st && Number(st.expected_seller_cents) < 0) out.push(`the former owner keeps a ${usd(-st.expected_seller_cents)} credit: a refund is the owner's decision (nothing moves here)`);
  // A buyer's unpaid closing charges are an ordinary receivable on the new owner's statement, not an exception.
  for (const h of (st && st.interest_held) || []) out.push(`interest ${h.month} held for a person: ${h.reason}`);
  if (result && result.proration_error) out.push(`proration not posted: ${result.proration_error}`);
  if (result && result.proration === 'held_for_review') out.push('the proration is held for a person (staged against the transfer, nothing posted)');
  if (capitalization && capitalization.error) out.push(`the capitalization fee / closing charges were not posted: ${capitalization.error}`);
  else if (capitalization && capitalization.prepared && capitalization.status !== 'posted') out.push(`the closing charges run is ${capitalization.status || 'not posted'} (run ${String(capitalization.run_id || '').slice(0, 8)})`);
  return out;
}

async function auditStep(supabase, ev, deps) {
  try { return await (deps.recordAiAuditEvent || require('../audit/record_event').recordAiAuditEvent)(supabase, ev); }
  catch (e) { console.warn('[transfer-followon] audit event not recorded', JSON.stringify({ action: ev.action, error: e.message })); return { error: e.message }; }
}

// Seller contacts (ended by this transfer) and buyer contacts (current) of the lot.
async function parties(supabase, propertyId, settlementDate) {
  const own = await must(supabase.from('property_ownerships').select('contact_id, start_date, end_date').eq('property_id', propertyId).limit(200), 'ownerships');
  const settle = ymd(settlementDate); const before = prevDay(settle);
  const buyers = [...new Set(own.filter((o) => o.end_date == null).map((o) => o.contact_id))];
  const sellers = [...new Set(own.filter((o) => o.end_date != null && [before, settle].includes(ymd(o.end_date))).map((o) => o.contact_id))].filter((c) => !buyers.includes(c));
  return { buyers, sellers };
}

async function revokeSellerAccess(supabase, { propertyId, sellers, by }) {
  if (!sellers.length) return [];
  const users = await must(supabase.from('portal_users').select('id, contact_id').in('contact_id', sellers).limit(200), 'seller portal accounts');
  if (!users.length) return [];
  const grants = await must(supabase.from('portal_user_properties').select('portal_user_id, property_id').in('portal_user_id', users.map((u) => u.id)).eq('property_id', propertyId).is('revoked_at', null).limit(200), 'seller lot grants');
  const out = [];
  for (const g of grants) {
    await must(supabase.from('portal_user_properties').update({ revoked_at: new Date().toISOString(), revoked_by: by }).eq('portal_user_id', g.portal_user_id).eq('property_id', propertyId).is('revoked_at', null), 'revoke seller grant');
    const { error } = await supabase.from('portal_audit_log').insert({ portal_user_id: g.portal_user_id, action: 'property_revoked', resource_type: 'property', resource_id: propertyId, performed_by: by, notes: 'ownership transferred; the former owner\'s access to this lot ends' });
    if (error) console.warn('[transfer-followon] portal audit not written', JSON.stringify({ portal_user_id: g.portal_user_id, error: error.message }));
    out.push(g.portal_user_id);
  }
  return out;
}

async function setUpBuyerAccess(supabase, { communityId, propertyId, buyers, by, deps }) {
  if (!buyers.length) return { pending: [], granted: [], exceptions: ['no current owner on file after the transfer'] };
  const IR = deps.inviteRoster || require('../portal/invite_roster');
  const SC = deps.silentCreate || require('../portal/silent_create');
  const loaded = await IR.loadInviteRoster(supabase, communityId, { contactIds: buyers });
  if (!loaded.community) return { pending: [], granted: [], exceptions: ['the association was not found for the portal set-up'] };
  const roster = loaded.roster;
  const res = await SC.silentCreateRoster(supabase, { invite: roster.invite }, { performedBy: by, slug: loaded.community.slug || communityId, via: 'closing_transfer' });
  const pending = roster.invite.filter((r) => !(res.failures || []).some((f) => f.contact_id === r.contact_id)).map((r) => ({ contact_id: r.contact_id, action: r.action, portal_user_id: (res.byContact || {})[r.contact_id] || r.portal_user_id || null }));
  const granted = []; const exceptions = (res.failures || []).map((f) => `buyer portal set-up failed (${f.reason})`);
  for (const s of roster.skipped || []) {
    if (s.reason === 'already_has_account') {
      const u = await must(supabase.from('portal_users').select('id').eq('contact_id', s.contact_id).neq('status', 'revoked').limit(1), 'buyer account');
      if (u[0]) {
        const { error } = await supabase.from('portal_user_properties').upsert({ portal_user_id: u[0].id, property_id: propertyId, granted_by: by }, { onConflict: 'portal_user_id,property_id', ignoreDuplicates: true });
        if (error) exceptions.push(`the buyer's existing portal account did not get this lot: ${error.message}`); else granted.push({ contact_id: s.contact_id, portal_user_id: u[0].id });
        continue;
      }
    }
    exceptions.push(`buyer portal not set up: ${String(s.reason).replace(/_/g, ' ')}${s.detail ? ` (${s.detail})` : ''}`);
  }
  return { pending, granted, exceptions };
}

async function queueExceptions(supabase, { communityId, row, exceptions, deps }) {
  if (!exceptions.length) return null;
  const R = deps.request || require('../amanda/request');
  const t = await R.attachOrOpen(supabase, { subjectKey: `reese_closing_followup:${row.proposal_id}`, community: communityId ? { id: communityId } : null, domain: 'ops',
    title: `Closing follow-up: ${row.address || row.property_id} (settled ${ymd(row.settlement_date)})`.slice(0, 140),
    nextAction: `Reese: ${exceptions.join('; ')}`.slice(0, 500), refs: { closing_followup: { proposal_id: row.proposal_id, property_id: row.property_id, exceptions } },
    ownerPersona: 'reese', accountablePersona: 'reese', wakeReason: 'agent_followup' });
  if (!t.obj) { console.warn('[transfer-followon] exception not queued', JSON.stringify({ proposal: row.proposal_id, reason: t.reason })); return { opened: false, error: t.reason }; }
  return { opened: true, objective_id: t.obj.id, created: !!t.obj.created };
}

/**
 * After Reese's standing execution of a closing package: the follow-on record changes per transferred row.
 *   rows      the package rows (buildPackage)       results  executePackage's results
 *   authority Reese's ownership_transfer authority  capitalization  executePackage's capitalization outcome
 * -> [{ proposal_id, revoked: [portal_user_id], buyer_pending, buyer_granted, exceptions, queue }]
 * Never throws into the caller: a failed step is an exception in Reese's queue.
 */
async function afterTransfers(supabase, { communityId, rows = [], results = [], excluded = [], authority, capitalization = null, deps = {} }) {
  if (!authority || !authority.id) throw Object.assign(new Error("Reese's standing authority is required"), { code: 'approval_required' });
  const by = `ai-team:reese (standing authority ${authority.id})`;
  const out = [];
  for (const res of results.filter((r) => r.transferred)) {
    const row = rows.find((r) => r.proposal_id === res.proposal_id) || { proposal_id: res.proposal_id, address: res.address, settlement_date: res.settlement_date };
    const step = { proposal_id: res.proposal_id, revoked: [], buyer_pending: [], buyer_granted: [], exceptions: accountingExceptions(row, res, capitalization) };
    const base = { community_id: communityId, persona: 'reese', delegated_authority_id: authority.id, record_ownership: 'association_record', route: 'standing:ownership_transfer' };
    const evidence = { proposal_id: res.proposal_id, settlement_date: ymd(res.settlement_date), document_id: row.packet_document_id || null, basis: `Ownership transfer recorded at the ${ymd(res.settlement_date)} settlement` };
    await auditStep(supabase, { ...base, entity_type: 'ownership_change_proposal', entity_id: res.proposal_id, action: 'ownership_transfer.recorded', new_value: { path: res.path, proration: res.proration || null, home_sale_id: res.home_sale_id || null },
      reason: `Transfer recorded by Reese under standing authority at the ${ymd(res.settlement_date)} settlement`, evidence, idempotency_key: `reese:transfer:${res.proposal_id}` }, deps);
    try {
      const propertyId = row.property_id || (await must(supabase.from('ownership_change_proposals').select('property_id').eq('id', res.proposal_id).single(), 'proposal')).property_id;
      const p = await parties(supabase, propertyId, res.settlement_date);
      step.revoked = await revokeSellerAccess(supabase, { propertyId, sellers: p.sellers, by });
      for (const uid of step.revoked) await auditStep(supabase, { ...base, entity_type: 'portal_user', entity_id: uid, action: 'portal.seller_access_revoked', field: 'portal_user_properties', previous_value: { property_id: propertyId, access: 'active' }, new_value: { property_id: propertyId, access: 'revoked' },
        reason: 'The lot was sold; the former owner\'s portal access to it ends at the transfer', evidence, idempotency_key: `reese:portal_revoke:${res.proposal_id}:${uid}` }, deps);
      const b = await setUpBuyerAccess(supabase, { communityId, propertyId, buyers: p.buyers, by, deps });
      step.buyer_pending = b.pending; step.buyer_granted = b.granted; step.exceptions.push(...b.exceptions);
      for (const x of b.pending) await auditStep(supabase, { ...base, entity_type: 'contact', entity_id: x.contact_id, action: 'portal.buyer_invite_pending', new_value: { property_id: propertyId, portal_user_id: x.portal_user_id, account: x.action === 'create' ? 'created (invited, not sent)' : 'existing silent account', invitation: 'pending: not sent under the launch hold' },
        reason: 'The buyer\'s portal access is set up and the invitation waits for the public launch', evidence, idempotency_key: `reese:portal_buyer:${res.proposal_id}:${x.contact_id}` }, deps);
      for (const x of b.granted) await auditStep(supabase, { ...base, entity_type: 'contact', entity_id: x.contact_id, action: 'portal.buyer_lot_granted', new_value: { property_id: propertyId, portal_user_id: x.portal_user_id },
        reason: 'The buyer already has a portal account; this lot was added to it', evidence, idempotency_key: `reese:portal_grant:${res.proposal_id}:${x.contact_id}` }, deps);
    } catch (e) {
      step.exceptions.push(`portal follow-on failed: ${e.message}`);
      console.error('[transfer-followon] portal follow-on failed', JSON.stringify({ proposal: res.proposal_id, error: e.message }));
    }
    try { step.queue = await queueExceptions(supabase, { communityId, row, exceptions: step.exceptions, deps }); }
    catch (e) { step.queue = { opened: false, error: e.message }; console.error('[transfer-followon] queue failed', JSON.stringify({ proposal: res.proposal_id, error: e.message })); }
    out.push(step);
  }
  // A transfer that did not complete is Reese's too.
  for (const res of results.filter((r) => !r.transferred)) {
    const row = rows.find((r) => r.proposal_id === res.proposal_id) || { proposal_id: res.proposal_id, address: res.address, settlement_date: res.settlement_date };
    const exceptions = [`the transfer was not recorded: ${res.error || 'unknown error'}`];
    let queue = null;
    try { queue = await queueExceptions(supabase, { communityId, row, exceptions, deps }); } catch (e) { queue = { opened: false, error: e.message }; }
    out.push({ proposal_id: res.proposal_id, revoked: [], buyer_pending: [], buyer_granted: [], exceptions, queue });
  }
  // Transfers the package left out (a duplicate closing document, no packet on file, a pre-cutover closing on its
  // own path) are Reese's to resolve: one queue item each, keyed by the proposal, never a second transfer.
  for (const x of excluded) {
    let queue = null;
    try { queue = await queueExceptions(supabase, { communityId, row: { proposal_id: x.proposal_id, address: x.address, settlement_date: x.settlement_date }, exceptions: [`not in the closing package: ${x.reason}`], deps }); } catch (e) { queue = { opened: false, error: e.message }; }
    out.push({ proposal_id: x.proposal_id, excluded: true, revoked: [], buyer_pending: [], buyer_granted: [], exceptions: [`not in the closing package: ${x.reason}`], queue });
  }
  return out;
}

module.exports = { afterTransfers, accountingExceptions, parties, revokeSellerAccess, setUpBuyerAccess, queueExceptions };

// ============================================================================
// lib/team/historical_corrections.js  (Ed 2026-12-02: historical conversion corrections)
// ----------------------------------------------------------------------------
// Ed: "Have Reese record the historical ownership change ... This is a historical conversion correction. Do not
// generate transfer fees, prorations, accounting entries, welcome packets or new closing correspondence. Have Kat verify
// the balance and Amanda verify the completed correction. Use this same approach for other verified pre-conversion
// ownership changes that were missed during conversion, subject to our existing approval controls."
//
// TWO PATHS (Ed 2026-12-02, option a): a lot whose open owner period has a RECORDED start different from the effective
// date gets a pending transfer flagged as a conversion correction (627 prepare-only; lib/home_sales/conversion skips every
// fee, proration, capitalization, welcome and closing path; the Vantaca link moves on the transfer's new-account field and
// the prior period keeps the old reference); otherwise the 626 owner-of-record correction below.
// WHY THE CORRECTION PATH (no recorded start): a pre-conversion ownership change is a correction of WHO the record names, not a sale
// to record now. The existing owner-of-record correction (migrations 626 / 630 / 635, lib/home_sales/owner_of_record)
// does exactly that with operation reassign_tenure_owner: the open owner period KEEPS its ledger, account number and
// balance; the prior owner's rows end the day before the effective date onto a closed prior period; the new owner's row
// starts on the effective date; the database checks that no ledger row, balance, journal entry or control account moves.
// It never runs approve_ownership_proposal, so no transfer fee, proration, capitalization fee, welcome packet or closing
// correspondence path is reached at all. Approval stays the owner's (in the app, or his verified chat naming the request
// code: scripts/record_owner_chat_authorization.js --request <code>); Reese is the executor once he approves.
//
// THE REQUEST: one objective per lot and effective date (owner Reese, accountable Amanda), carrying the owner's words, the
// lot identity, the correction spec and the evidence, with the provenance of whoever relayed it. Reese's run:
//   1. verifies the lot by association, property_id and account number (never a house number alone)
//   2. proposes the reassign_tenure_owner correction (a dry run in the database; nothing changes)
//   3. requests the owner's approval (Owner Authorization Service, scope owner_of_record_corrections)
//   4. after the owner approved and the correction is APPLIED: revokes former-owner portal access (revoke only), hands the
//      balance to Kat for verification against the evidence (no adjustment without support), and opens Amanda's
//      verification of the completed correction. Steps that have no teammate path yet (the Vantaca account reference,
//      contact details and preferences, the mailing address, the NewFirst payor row and the statement preview) are
//      opened as owned items with the exact values, never done around a control.
// Idempotent: each step records its result on the objective and is not repeated.
// ============================================================================
const PERSONA = 'reese';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
const keyFor = (propertyId, effective) => `historical_correction:${propertyId}:${effective}`;
const dayBefore = (d) => new Date(Date.parse(`${d}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);

/** PURE: what is wrong with a request before anything is written. */
function requestProblems(r) {
  const p = [];
  if (!r || String(r.instruction || '').trim().length < 20) p.push('the owner\'s instruction (his words) is required');
  if (!UUID.test(String(r && r.property_id || ''))) p.push('the lot (property_id) is required');
  if (!DAY.test(String(r && r.effective_date || ''))) p.push('the effective date (YYYY-MM-DD) is required');
  const n = (r && r.new_owner) || {};
  if (!UUID.test(String(n.contact_id || '')) && String(n.full_name || '').trim().length < 3) p.push('the new owner (contact_id or full name) is required');
  const ev = (r && r.evidence) || {};
  if (String(ev.basis || '').trim().length < 10) p.push('evidence needs a basis (what the change rests on)');
  if (!ev.kind && !['deed_instrument', 'appraisal_record', 'resale_certificate', 'county_roll', 'document_id'].some((k) => ev[k])) p.push('evidence needs a record: kind (closing_packet, county_deed, appraisal_district or title_notice, for a transfer) or deed_instrument, appraisal_record, resale_certificate, county_roll or document_id (for a correction)');
  if (String(ev.effective_date_basis || '').trim().length < 5) p.push('evidence must say what fixes the effective date (effective_date_basis)');
  if (!['teammate_independent', 'claude_code_assisted', 'claude_code_direct', 'teammate_with_human_approval'].includes(String(r && r.relay_provenance || ''))) p.push('the relay\'s provenance is required');
  return p;
}

/**
 * Open (or find) the request objective. r: { instruction, instruction_source, property_id, effective_date, new_owner,
 * contact_updates?, vantaca_account_id?, evidence, reason?, relayed_by, relay_provenance }
 */
async function openRequest(supabase, r, { dryRun = false, deps = {} } = {}) {
  const problems = requestProblems(r);
  if (problems.length) return { ok: false, error: 'invalid_request', problems };
  const ident = (await require('../lookups/lot_identity').identifyProperties(supabase, [r.property_id])).get(String(r.property_id));
  if (!ident) return { ok: false, error: 'property_not_found' };
  if (!ident.account_number) return { ok: false, error: 'lot_has_no_account_number', detail: 'A correction names the lot by association, property_id and account number.' };
  const key = keyFor(ident.property_id, r.effective_date);
  if (dryRun) return { ok: true, dry_run: true, subject_key: key, lot: ident };
  const refs = { kind: 'historical_correction', instruction: short(r.instruction, 4000), instruction_source: short(r.instruction_source || 'owner instruction', 300),
    lot: { association: ident.association, community_id: ident.community_id, property_id: ident.property_id, account_number: ident.account_number, street_address: ident.street_address },
    effective_date: r.effective_date, prior_end_date: dayBefore(r.effective_date), new_owner: r.new_owner, contact_updates: r.contact_updates || null, vantaca_account_id: r.vantaca_account_id || null, statement_year: r.statement_year || null,
    evidence: r.evidence, reason: short(r.reason || 'Historical conversion correction approved by the owner', 1000), relayed_by: short(r.relayed_by || '', 200), provenance: r.relay_provenance, steps: {} };
  const t = await ((deps.attachOrOpen) || require('../amanda/request').attachOrOpen)(supabase, { subjectKey: key, community: { id: ident.community_id }, domain: 'ops',
    title: `Historical ownership correction: ${ident.street_address || ident.property_id} (account ${ident.account_number}), effective ${r.effective_date}`.slice(0, 300),
    nextAction: 'Reese proposes the owner-of-record correction and requests the owner\'s approval', ownerPersona: PERSONA, accountablePersona: 'amanda', wakeReason: 'human_request', priority: 'high', refs });
  if (!t.obj) return { ok: false, error: 'not_opened', detail: t.reason };
  if (t.obj.created) {
    await supabase.from('objectives').update({ subject_refs: refs, next_action_due: new Date().toISOString() }).eq('id', t.obj.id);
    await supabase.from('objective_events').insert({ objective_id: t.obj.id, actor: PERSONA, kind: 'note', summary: short(`Owner instruction recorded (${r.relay_provenance}, relayed by ${r.relayed_by || 'unknown'}): ${r.instruction}`, 2000) });
  }
  return { ok: true, objective_id: t.obj.id, created: !!t.obj.created, subject_key: key, lot: ident };
}

async function step(supabase, o, name, result) {
  const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
  const refs = (cur && cur.subject_refs) || {};
  refs.steps = { ...(refs.steps || {}), [name]: { ...result, at: new Date().toISOString() } };
  await supabase.from('objectives').update({ subject_refs: refs, last_activity_at: new Date().toISOString() }).eq('id', o.id);
  await supabase.from('objective_events').insert({ objective_id: o.id, actor: PERSONA, kind: 'note', summary: short(`${name}: ${JSON.stringify(result)}`, 2000) });
  return refs;
}

/**
 * Reese's run on one request (her internal invocation; never a staff route). provenance: who is running it
 * ('teammate_independent' when production Reese wakes on it, 'claude_code_assisted' when a Claude Code session started it).
 */
async function runRequest(supabase, objectiveId, { provenance = 'teammate_independent', via = 'server', deps = {}, now = new Date() } = {}) {
  const o = await must(supabase.from('objectives').select('id, status, community_id, subject_key, subject_refs').eq('id', objectiveId).maybeSingle(), 'request');
  if (!o || !o.subject_refs || o.subject_refs.kind !== 'historical_correction') return { ok: false, error: 'not_a_historical_correction' };
  let refs = o.subject_refs; const steps = refs.steps || {};
  const lot = refs.lot;
  const OR = deps.ownerOfRecord || require('../home_sales/owner_of_record');
  const A = deps.audit || ((row) => auditRow(supabase, row));
  const actor = { actor_persona: PERSONA, actor_name: 'Reese (AI closings and transfers)', authority_class: 'closing_coordination', route: 'lib/team/historical_corrections', record_ownership: 'workpaper', provenance };
  // 1. Propose (once). WHICH PATH (Ed 2026-12-02, option a): when the open owner period has a RECORDED start that differs
  // from the effective date (two real ownership periods: the prior owner's ends the day before, the new owner's starts on
  // it), Reese prepares a pending transfer under her 627 prepare-only authority, flagged as a historical conversion
  // correction (lib/home_sales/conversion: no fee, proration, capitalization, entry, welcome packet or closing
  // correspondence). Otherwise (no recorded start) the 626 owner-of-record correction reassigns the open period.
  if (!steps.proposed) {
    const owners = await must(supabase.from('v_current_property_owners').select('owner_contact_id, owner_name, tenure_id').eq('property_id', lot.property_id).limit(5), 'owner of record');
    const tenures = [...new Set(owners.map((x) => x.tenure_id).filter(Boolean))];
    if (tenures.length !== 1) return blocked(supabase, o, `the lot has ${tenures.length} current owner periods; exactly one is required`);
    const tenure = await must(supabase.from('ownership_tenures').select('id, start_date, vantaca_account_id').eq('id', tenures[0]).maybeSingle(), 'owner period');
    const recordedStart = tenure && tenure.start_date ? String(tenure.start_date).slice(0, 10) : null;
    if (recordedStart && recordedStart !== refs.effective_date) {
      const RP = deps.reesePrepare || require('../home_sales/reese_prepare');
      const ev = { ...(refs.evidence || {}), conversion_correction: true, instruction: short(refs.instruction, 1500), request_objective_id: o.id, prepared_by: 'Reese (AI closings and transfers)', provenance };
      if (!RP.EVIDENCE_KINDS.includes(ev.kind)) return blocked(supabase, o, `the transfer path needs evidence.kind (${RP.EVIDENCE_KINDS.join(', ')}) with that kind's fields; the open owner period starts ${recordedStart}, not ${refs.effective_date}`);
      const cu = refs.contact_updates || {};
      const buyer = { name: refs.new_owner.full_name, email: cu.email || refs.new_owner.email || null, phone: cu.phone || null, mailing_address: cu.mailing_address || refs.new_owner.mailing_address || lot.street_address || null };
      const r = await RP.prepareTransfer(supabase, { propertyId: lot.property_id, settlementDate: refs.effective_date, buyer, evidence: ev,
        reason: `Historical conversion correction on the owner's instruction: ${short(refs.instruction, 400)}`, idempotencyKey: `reese:conversion:${lot.property_id}:${refs.effective_date}` });
      if (r.action === 'refused') return blocked(supabase, o, `the transfer was refused: ${short(r.reason, 400)}`);
      // The Vantaca link moves through the transfer's own new-account field (approve_ownership_proposal gives it to the
      // new owner period and the lot; the prior owner's period keeps its reference). Set before the owner is asked, so it
      // is part of what he approves (the proposal's fingerprint).
      if (refs.vantaca_account_id && r.proposal_id) await must(supabase.from('ownership_change_proposals').update({ vantaca_account_id: refs.vantaca_account_id }).eq('id', r.proposal_id).eq('status', 'pending').select('id'), 'new account reference');
      refs = await step(supabase, o, 'proposed', { path: 'transfer', proposal_id: r.proposal_id, existing: r.action === 'already', review_flags: r.review_flags || [], prior_vantaca: tenure.vantaca_account_id || null, new_vantaca: refs.vantaca_account_id || null, before: owners.map((x) => x.owner_name) });
      await A({ ...actor, community_id: lot.community_id, entity_type: 'ownership_change_proposal', entity_id: r.proposal_id, action: 'historical_correction.transfer_prepared', new_value: { settlement_date: refs.effective_date, prior_end_date: refs.prior_end_date, conversion_correction: true },
        reason: `Reese prepared the historical ownership change for account ${lot.account_number} as a conversion-correction transfer for the owner's approval.`, evidence: { objective_id: o.id, lot, provenance }, idempotency_key: `hist_corr:transfer:${r.proposal_id}` });
    } else {
      const spec = { tenure_id: tenures[0], effective_date: refs.effective_date, new_owner: refs.new_owner.contact_id ? { contact_id: refs.new_owner.contact_id } : { full_name: refs.new_owner.full_name, mailing_address: refs.new_owner.mailing_address || lot.street_address || null } };
      let p;
      try {
        p = await OR.propose(supabase, { propertyId: lot.property_id, operation: 'reassign_tenure_owner', spec, restampRowIds: [], evidence: refs.evidence, reason: `${refs.reason}. Owner instruction: ${short(refs.instruction, 600)}`, proposedBy: 'ai-team:reese', provenance, via });
      } catch (e) { return blocked(supabase, o, `the correction was refused: ${short(e.message, 400)}`); }
      refs = await step(supabase, o, 'proposed', { path: 'correction', correction_id: p.id, existing: !!p.existing, fingerprint: p.fingerprint || null, before: owners.map((x) => x.owner_name) });
      await A({ ...actor, community_id: lot.community_id, entity_type: 'owner_of_record_corrections', entity_id: p.id, action: 'historical_correction.proposed', new_value: { operation: 'reassign_tenure_owner', effective_date: refs.effective_date, prior_end_date: refs.prior_end_date },
        reason: `Reese proposed the historical ownership correction for ${lot.street_address || lot.property_id} (account ${lot.account_number}) on the owner's instruction.`, evidence: { objective_id: o.id, lot, provenance }, idempotency_key: `hist_corr:proposed:${p.id}` });
    }
  }
  const viaTransfer = refs.steps.proposed.path === 'transfer';
  // Former-owner portal access, before the approval when the owner's instruction names the revoke and the request
  // carries the recorded deed (Ed 2026-12-02). Once; also on a request already waiting for the owner.
  const preRevoke = async () => {
    if ((refs.steps || {}).pre_approval_revoke || !/\brevoke\b/i.test(String(refs.instruction || '')) || !['county_deed', 'appraisal_district'].includes((refs.evidence || {}).kind)) return;
    const ctx = { supabase, principal: Object.freeze({ kind: 'staff', user_id: 'ai-team:reese', communities: [lot.community_id], properties: 'all', capabilities: new Set(['homeowner_search']) }), persona: PERSONA, deps: { initiatedBy: provenance.startsWith('claude_code') ? 'claude_code' : null } };
    const r = await (deps.runWorkTool || require('./work_tools').runWorkTool)('revoke_former_owner_access', ctx, { property_id: lot.property_id, instruction_objective_id: o.id });
    refs = await step(supabase, o, 'pre_approval_revoke', { revoked: (r.revoked || []).map((x) => x.portal_user_id), kept: (r.kept || []).map((x) => ({ id: x.portal_user_id, reason: x.reason })), error: r.ok ? null : (r.detail || r.error) });
  };
  await preRevoke();
  // 2. Ask the owner (once). Never approved here.
  if (!(refs.steps || {}).approval_requested) {
    let r;
    try {
      if (viaTransfer) {
        const code = require('crypto').randomBytes(4).toString('hex').toUpperCase();
        const subject = `Owner authorization ${code}: historical ownership correction, account ${lot.account_number}`;
        const { data, error } = await supabase.rpc('owner_authorization_request_ownership_transfers', { p_subject: subject, p_summary: `Historical conversion correction (no fee, proration, entry, welcome packet or closing correspondence): ${short(refs.instruction, 500)}`,
          p_proposal_ids: [refs.steps.proposed.proposal_id], p_owner_email: require('../auth/owner_email').OWNER_EMAIL, p_requested_by: 'ai-team:reese', p_hours: 168 });
        if (error) throw new Error(error.message);
        r = { id: data.id, code, subject };
      } else r = await OR.requestApproval(supabase, { correctionId: refs.steps.proposed.correction_id, requestedBy: 'ai-team:reese', label: `historical correction, account ${lot.account_number}` });
    } catch (e) { return blocked(supabase, o, `the approval request was refused: ${short(e.message, 400)}`); }
    refs = await step(supabase, o, 'approval_requested', { authorization_id: r.id, code: r.code, subject: r.subject });
    await supabase.from('objectives').update({ status: 'waiting_human', next_action: `The owner approves request ${r.code} (Ownership Review, or his verified chat naming the code). Nothing changes until he does.`, next_action_due: null }).eq('id', o.id);
    return { ok: true, stage: 'awaiting_owner', code: r.code, authorization_id: r.id, path: viaTransfer ? 'transfer' : 'correction' };
  }
  // 3. Done? Only the owner's approval applies it.
  if (viaTransfer) {
    const pr = await must(supabase.from('ownership_change_proposals').select('id, status').eq('id', refs.steps.proposed.proposal_id).maybeSingle(), 'transfer');
    if (!pr || pr.status !== 'approved') return { ok: true, stage: pr && pr.status === 'rejected' ? 'rejected' : 'awaiting_owner', code: refs.steps.approval_requested.code };
  } else {
    const corr = await must(supabase.from('owner_of_record_corrections').select('id, status, applied_at').eq('id', refs.steps.proposed.correction_id).maybeSingle(), 'correction');
    if (!corr || corr.status !== 'applied') return { ok: true, stage: corr && corr.status === 'withdrawn' ? 'withdrawn' : 'awaiting_owner', code: refs.steps.approval_requested.code };
  }
  // 4. After the correction is applied: the follow-through, each once.
  const out = { stage: 'follow_through', done: [] };
  if (!(refs.steps || {}).portal_access) {
    const ctx = { supabase, principal: Object.freeze({ kind: 'staff', user_id: 'ai-team:reese', communities: [lot.community_id], properties: 'all', capabilities: new Set(['homeowner_search']) }), persona: PERSONA, deps: { initiatedBy: provenance.startsWith('claude_code') ? 'claude_code' : null } };
    const r = await (deps.runWorkTool || require('./work_tools').runWorkTool)('revoke_former_owner_access', ctx, { property_id: lot.property_id });
    refs = await step(supabase, o, 'portal_access', { revoked: (r.revoked || []).map((x) => x.portal_user_id), kept: (r.kept || []).map((x) => ({ id: x.portal_user_id, reason: x.reason })), error: r.ok ? null : r.error });
    out.done.push('portal_access');
  }
  const R = deps.attachOrOpen || require('../amanda/request').attachOrOpen;
  const item = async (name, owner, title, next) => {
    if ((refs.steps || {})[name]) return;
    const t = await R(supabase, { subjectKey: `${o.subject_key}:${name}`, community: { id: lot.community_id }, domain: owner === 'kat' ? 'accounting' : 'ops', title: title.slice(0, 300), nextAction: next.slice(0, 1500), ownerPersona: owner, accountablePersona: 'amanda', wakeReason: 'human_request', priority: 'high',
      refs: { kind: 'historical_correction_step', step: name, request_objective_id: o.id, lot, correction_id: refs.steps.proposed.correction_id || null, proposal_id: refs.steps.proposed.proposal_id || null } });
    refs = await step(supabase, o, name, { objective_id: t.obj ? t.obj.id : null });
    out.done.push(name);
  };
  const acct = `account ${lot.account_number}`;
  await item('kat_balance', 'kat', `Verify the balance after the historical ownership correction (${acct})`, `Kat: the historical ${viaTransfer ? `transfer ${refs.steps.proposed.proposal_id}` : `owner-of-record correction ${refs.steps.proposed.correction_id}`} is applied (the trustEd account number stays on the lot). Verify the owner balance against the evidence; no adjustment without support. No transfer fee, proration or entry is due: this is a conversion correction.`);
  const PC = deps.postCorrection || require('./post_correction');
  const basisKind = viaTransfer ? 'ownership_transfer' : 'owner_of_record_correction';
  const basisId = viaTransfer ? refs.steps.proposed.proposal_id : refs.steps.proposed.correction_id;
  // Contact, preferences and mailing: Reese's own path (migration 643), the 549 controls; else an owned item.
  if (!(refs.steps || {}).contact_details && refs.contact_updates) {
    const cr = await PC.updateOwnerContact(supabase, { basisKind, basisId, propertyId: lot.property_id, updates: refs.contact_updates, reason: `Owner instruction (historical correction): ${short(refs.instruction, 600)}`, provenance });
    if (cr.ok) { refs = await step(supabase, o, 'contact_details', { contact_id: cr.contact_id, mailing_change: cr.result && cr.result.mailing_change, letters_flagged: cr.result && cr.result.letters_flagged }); out.done.push('contact_details'); }
    else await item('contact_and_mailing', 'amanda', `Update the new owner's contact details and mailing address (${acct})`, `Reese could not update the contact herself (${cr.error}${cr.detail ? `: ${cr.detail}` : ''}). A person updates it through the mailing-address control: ${short(JSON.stringify(refs.contact_updates || {}), 800)}.`);
  }
  // A residency row that still names a former owner is flagged for a person, never ended.
  if (!(refs.steps || {}).residency_check) {
    const rows = await PC.flagResidencies(supabase, { propertyId: lot.property_id });
    refs = await step(supabase, o, 'residency_check', { flagged: rows.map((x) => x.id) });
    if (rows.length) await item('residency_review', 'amanda', `Residency names the former owner (${acct})`, `A person reviews ${rows.length} open residency row(s) naming the former owner (${rows.map((x) => `${x.id} ${x.residency_type}`).join('; ')}). Nothing was ended.`);
  }
  // The revised NewFirst payor row: a DRAFT for the owner's review, never written to a file or sent.
  if (!(refs.steps || {}).payor_draft) {
    let pd = null; try { pd = await PC.payorDraft(supabase, { propertyId: lot.property_id, communityId: lot.community_id }); } catch (e) { pd = { error: short(e.message, 200) }; }
    refs = await step(supabase, o, 'payor_draft', pd || { none: true });
    if (pd && pd.line) await item('payor_review', 'amanda', `Review the revised NewFirst payor row (${acct})`, `DRAFT payor row for the owner's queue, never sent: ${pd.line}${pd.lockbox_verified ? '' : ' (association ID pending at the bank)'}`);
  }
  // A statement PREVIEW through the statement runs (the year's confirmed config: the amount is unchanged). Never mails.
  if (!(refs.steps || {}).statement_preview) {
    const year = Number(refs.statement_year || (new Date().getUTCFullYear() + 1));
    const sp = await PC.statementPreview(supabase, { communityId: lot.community_id, fiscalYear: year, provenance, deps });
    refs = await step(supabase, o, 'statement_preview', sp);
    if (!sp.ok) await item('statement_review', 'amanda', `Statement preview after the historical correction (${acct})`, `Reese could not build the ${year} preview (${sp.error}${sp.detail ? `: ${sp.detail}` : ''}). Amanda builds it through the statement runs; the assessment amount stays as confirmed.`);
  }
  if (refs.vantaca_account_id && !viaTransfer) await item('vantaca_reference', 'amanda', `Update the Vantaca account reference (${acct})`, `The current Vantaca account reference becomes ${refs.vantaca_account_id}, the former one kept in history. No teammate path changes it on this path; a person does it under the existing control.`);
  await item('amanda_verification', 'amanda', `Verify the completed historical correction (${acct})`, 'Amanda verifies the completed correction from the records: Homeowner 360, statement, mailing, portal access and the NewFirst payor row, through the completion-evidence standard.');
  await supabase.from('objectives').update({ status: 'open', next_action: 'Follow-through opened: Kat verifies the balance; Amanda verifies the completed correction; the remaining updates are owned items.', next_action_due: null }).eq('id', o.id);
  return { ok: true, ...out };
}

async function blocked(supabase, o, why) {
  const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
  const refs = (cur && cur.subject_refs) || {};
  if (!(refs.blocker && refs.blocker.what === why)) {
    await supabase.from('objectives').update({ status: 'waiting_third_party', subject_refs: { ...refs, blocker: { what: why, at: new Date().toISOString() } } }).eq('id', o.id);
    await supabase.from('objective_events').insert({ objective_id: o.id, actor: PERSONA, kind: 'status_change', summary: short(`Blocked: ${why}`, 2000) });
  }
  return { ok: false, error: 'blocked', detail: why };
}

async function auditRow(supabase, row) {
  const A = require('../audit/record_event');
  const { provenance, ...rest } = row;
  const built = { ...A.buildAiAuditEvent(rest), provenance };
  let r = await supabase.from('audit_events').insert(built).select('id').single();
  if (r.error && /provenance/.test(r.error.message || '')) { const { provenance: _p, ...base } = built; r = await supabase.from('audit_events').insert(base).select('id').single(); }
  if (r.error && String(r.error.code) === '23505') return null;
  if (r.error) throw new Error(`audit event not recorded: ${r.error.message}`);
  return r.data.id;
}

/** The wake: open requests whose next step is Reese's (bounded). */
async function dueRequests(supabase, { limit = 5 } = {}) {
  return must(supabase.from('objectives').select('id, subject_refs, status').like('subject_key', 'historical_correction:%').eq('owner_persona', PERSONA).in('status', OPEN).order('created_at', { ascending: true }).limit(limit), 'historical corrections');
}

module.exports = { openRequest, runRequest, requestProblems, dueRequests, keyFor, dayBefore };

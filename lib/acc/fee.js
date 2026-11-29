// ============================================================================
// lib/acc/fee.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// THE ACC PROCESSING FEE, once per application, never silently missing.
//
// Scar (CAN-ARC-2026-0004, decided 2026-11-23): the community bills the homeowner
// a processing fee on a final decision, but it never posted. The send path posted it
// with source_module 'acc_decision', which journal_entries_source_module_check did not
// allow (migration 613 adds it); the handler caught the refusal and only logged it.
// Nothing on the case, nobody told.
//
// Ed's standard (2026-11-29): "one processing fee per application, not one fee every
// time Annie reviews or revises a decision." The fee is keyed to the APPLICATION
// (applicationKey): a re-review, a reconsideration, a revised decision or the
// improvements one application was split into (lib/acc/multi_item) never add a second
// fee; a new application does.
//
//   applicationKey(dec)            the application a case belongs to
//   feePlan(supabase, dec)         { applies, amount_cents, property_id, already, reason }
//   chargeFee(supabase, dec, { decisionType, actorId, dryRun, createCharge, resolveProperty, openException })
//     dryRun: the whole posting runs through the engine and is rolled back (lib/accounting/posting
//     dry_run): the send path checks it BEFORE anything is sent, so an approval never goes out with
//     a fee that cannot post. A real failure is recorded on the case (work item event) and opens one
//     Amanda exception; the engine posts the entry and the owner's ledger row in one transaction, so
//     there is never a partial fee.
// ============================================================================

const SOURCE_MODULE = 'acc_decision';
const SPLIT = /^split:([0-9a-f-]{36}):\d+$/i;

/** The application a case belongs to: the parent of a split improvement, else the case itself. */
function applicationKey(dec) {
  const m = String((dec && dec.intake_source_ref) || '').match(SPLIT);
  return m ? m[1] : (dec && dec.id) || null;
}

/** Keep one decided row per application (the earliest decision), for counts and billing. */
function onePerApplication(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const k = applicationKey(r) || `row:${by.size}`;
    const prev = by.get(k);
    if (!prev || String(r.decided_at || '') < String(prev.decided_at || '')) by.set(k, r);
  }
  return [...by.values()];
}

/**
 * Billing (Bedrock's reimbursables / activity invoice): decided rows of a period, one per application,
 * and none for an application already decided (in any of its cases) before the period. rows need
 * id, intake_source_ref, decided_at.
 */
async function billableOncePerApplication(supabase, rows, periodStartIso) {
  const once = onePerApplication(rows);
  const split = [...new Set(once.map((r) => { const m = String(r.intake_source_ref || '').match(SPLIT); return m ? m[1] : null; }).filter(Boolean))];
  if (!split.length || !periodStartIso) return once;
  const earlier = new Set();
  for (const parent of split) {
    const { data, error } = await supabase.from('acc_decisions').select('id').eq('status', 'decided').lt('decided_at', periodStartIso)
      .or(`id.eq.${parent},intake_source_ref.like.split:${parent}:%`).limit(1);
    if (error) { console.warn('[acc fee] earlier-decision check failed (counted):', error.message); continue; }
    if (data && data.length) earlier.add(parent);
  }
  return once.filter((r) => !earlier.has(applicationKey(r)) || applicationKey(r) === r.id);
}

// Already charged for this application? Both posting shapes: the engine's entry (owner ledger) and the
// pre-engine ar_charges row. The source reference is the application key; earlier code used the case id.
async function existingFee(supabase, dec) {
  const refs = [...new Set([applicationKey(dec), dec.id].filter(Boolean))];
  const je = await supabase.from('journal_entries').select('id, reference, posting_date').eq('community_id', dec.community_id)
    .eq('source_module', SOURCE_MODULE).in('source_reference', refs).neq('status', 'voided').limit(1);
  if (je.error) throw new Error(`fee lookup failed: ${je.error.message}`);
  if (je.data && je.data.length) return { journal_entry_id: je.data[0].id, reference: je.data[0].reference };
  const ar = await supabase.from('ar_charges').select('id').eq('community_id', dec.community_id).eq('source_module', SOURCE_MODULE).in('source_reference', refs).limit(1);
  if (ar.error) throw new Error(`fee lookup failed: ${ar.error.message}`);
  if (ar.data && ar.data.length) return { ar_charge_id: ar.data[0].id };
  return null;
}

async function feePlan(supabase, dec, { resolveProperty } = {}) {
  const { data: comm, error } = await supabase.from('communities').select('acc_fee_payer, acc_fee_cents').eq('id', dec.community_id).maybeSingle();
  if (error) throw new Error(`fee policy lookup failed: ${error.message}`);
  const cents = comm ? Number(comm.acc_fee_cents) || 0 : 0;
  if (!comm || comm.acc_fee_payer !== 'homeowner' || cents <= 0) return { applies: false, reason: 'the association does not bill the homeowner a processing fee' };
  const already = await existingFee(supabase, dec);
  if (already) return { applies: true, amount_cents: cents, already, reason: 'already charged for this application' };
  const resolve = resolveProperty || require('../entity_resolution').resolveProperty;
  const prop = await resolve(supabase, dec.community_id, dec.homeowner_address);
  if (!prop || !prop.id) return { applies: true, amount_cents: cents, error: `the property "${dec.homeowner_address}" could not be resolved` };
  return { applies: true, amount_cents: cents, property_id: prop.id };
}

// One fee posting at a time per application in this process (the database check above is the other half).
const _chains = new Map();
function serialized(key, fn) {
  const prev = _chains.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  _chains.set(key, run);
  return run.finally(() => { if (_chains.get(key) === run) _chains.delete(key); });
}

async function recordFailure(supabase, dec, detail, { openException } = {}) {
  console.error(`[acc fee] NOT posted for ${dec.reference_number || dec.id}: ${detail}`);
  try {
    const { data: item } = await supabase.from('work_items').select('id').eq('source_ref', `acc:${dec.id}`).order('created_at', { ascending: false }).limit(1);
    if (item && item[0]) await supabase.from('work_item_events').insert({ work_item_id: item[0].id, event: 'updated', actor: 'Annie Reeves (AI architectural review)', detail: { kind: 'fee_not_posted', reason: detail, application: applicationKey(dec) } });
  } catch (e) { console.warn('[acc fee] case event not recorded:', e.message); }
  const open = openException || (async (x) => require('../amanda/request').attachOrOpen(supabase, x));
  try {
    const t = await open({ subjectKey: `acc_fee:${applicationKey(dec)}`, community: dec.community_name || null, domain: 'accounting', priority: 'high',
      title: `ACC processing fee not posted: ${dec.reference_number || 'application'}`.slice(0, 140),
      nextAction: `The decision on ${dec.reference_number || 'this application'} was issued but its homeowner processing fee did not post: ${detail}. Post it once (one fee per application) after the cause is fixed.`.slice(0, 500),
      refs: { acc_decision_id: dec.id, application: applicationKey(dec), reason: detail }, ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
    if (t && !t.obj) console.error('[acc fee] the exception could not be opened:', t.reason);
  } catch (e) { console.error('[acc fee] the exception could not be opened:', e.message); }
}

/**
 * Charge the application's processing fee (or, dryRun, prove it would post). Never throws on a
 * posting failure in real mode: returns { posted:false, error } after recording it.
 */
async function chargeFee(supabase, dec, { decisionType, actorId = null, dryRun = false, createCharge, resolveProperty, openException, today = new Date().toISOString().slice(0, 10) } = {}) {
  const key = applicationKey(dec);
  return serialized(key, async () => {
    let plan;
    try { plan = await feePlan(supabase, dec, { resolveProperty }); }
    catch (e) { if (!dryRun) await recordFailure(supabase, dec, e.message, { openException }); return { attempted: true, posted: false, dry_run: dryRun, error: e.message }; }
    if (!plan.applies) return { attempted: false, reason: plan.reason };
    if (plan.already) return { attempted: false, already_charged: true, amount_cents: plan.amount_cents, ...plan.already };
    if (plan.error) { if (!dryRun) await recordFailure(supabase, dec, plan.error, { openException }); return { attempted: true, posted: false, dry_run: dryRun, error: plan.error }; }
    const post = createCharge || require('../accounting/ar_engine').createCharge;
    try {
      const r = await post({ community_id: dec.community_id, property_id: plan.property_id, charge_type_code: 'acc_fee', amount_cents: plan.amount_cents,
        due_date: today, charge_date: today, description: `ACC application ${dec.reference_number || ''} processing fee`.replace(/\s+/g, ' ').trim(),
        source_module: SOURCE_MODULE, source_reference: key, posted_by_user_id: actorId, ...(dryRun ? { dry_run: true } : {}),
        raw: { acc_decision_id: dec.id, application: key, decision_type: decisionType || null } });
      if (dryRun) return { attempted: true, dry_run: true, would_post: true, amount_cents: plan.amount_cents, property_id: plan.property_id };
      return { attempted: true, posted: true, amount_cents: plan.amount_cents, property_id: plan.property_id, charge_id: r && r.charge ? r.charge.id : null, journal_entry_id: r && r.journal_entry ? r.journal_entry.id : null, application: key };
    } catch (e) {
      if (!dryRun) await recordFailure(supabase, dec, e.message, { openException });
      return { attempted: true, posted: false, dry_run: dryRun, error: e.message, amount_cents: plan.amount_cents };
    }
  });
}

module.exports = { applicationKey, onePerApplication, billableOncePerApplication, existingFee, feePlan, chargeFee, SOURCE_MODULE };

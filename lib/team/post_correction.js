// ============================================================================
// lib/team/post_correction.js  (Ed 2026-12-02: the follow-through after an approved historical correction)
// ----------------------------------------------------------------------------
// Ed: "Update the homeowner's contact information and communication preferences as previously provided ... Prepare the
// revised NewFirst payor record and assessment statement ... Have Kat verify the balance and Amanda verify the
// completed correction."
//
// Each step reuses the existing path, and only after the owner approved (an approved transfer or an applied
// owner-of-record correction):
//   updateOwnerContact   set_contact_details_teammate (migration 643): email, phone, general and billing preference
//                        and the mailing address of the owner of record, with the 549 controls (history, letter flags
//                        and holds, audit as reese with provenance). Before 643 is applied: an owned item with the values.
//   flagResidencies      a residency row (property_residencies) that still names a FORMER owner of the lot is flagged
//                        for a person (an owned item), never ended.
//   payorDraft           the revised NewFirst payor row (lib/banking/newfirst_payor_file.payorLine, remittance number
//                        from lib/payments/lockbox) as a DRAFT on an owned item for the owner's review. Never written to
//                        a file, never sent.
//   statementPreview     a PREVIEW statement run through Amanda's statement runs (lib/statements/statement_runs,
//                        mode preview, the year's confirmed batch config: the assessment amount is the config's,
//                        unchanged). Builds files only; never mails. Without a batch config: an owned item.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
const MISSING = /set_contact_details_teammate|does not exist|schema cache|PGRST202|42883/i;

/** PURE: the structured mailing address from a request ({street, city, state, zip} or one line), else the lot's own. */
function mailingFrom(value, lot) {
  if (value && typeof value === 'object' && value.street) return { street: value.street, unit: value.unit || null, city: value.city, state: value.state, zip: value.zip, country: value.country || null };
  const parsed = value ? require('../mail/mailing_address').parseUSLine(String(value)) : null;
  if (parsed) return { ...parsed, unit: null, country: null };
  // "mailing = the lot address": the property's own street, city, state and ZIP.
  if (lot && (!value || String(value).trim().toLowerCase().startsWith(String(lot.street_address || '').trim().toLowerCase()))) {
    if (lot.city && lot.state && lot.zip) return { street: lot.street_address, unit: lot.unit || null, city: lot.city, state: lot.state, zip: lot.zip, country: null };
  }
  return null;
}

async function updateOwnerContact(supabase, { basisKind, basisId, propertyId, updates = {}, reason, provenance = 'teammate_independent' }) {
  const owners = await must(supabase.from('v_current_property_owners').select('owner_contact_id, owner_name').eq('property_id', propertyId).limit(5), 'owner of record');
  if (owners.length !== 1 || !owners[0].owner_contact_id) return { ok: false, error: 'owner_of_record_not_single', detail: `${owners.length} owners of record on the lot` };
  const lot = await must(supabase.from('properties').select('street_address, unit, city, state, zip').eq('id', propertyId).maybeSingle(), 'lot');
  const m = updates.mailing_address != null || updates.mailing ? mailingFrom(updates.mailing || updates.mailing_address, lot) : null;
  if ((updates.mailing_address != null || updates.mailing) && !m) return { ok: false, error: 'mailing_address_unreadable', detail: 'Give the mailing address as street, city, state and ZIP.' };
  const pref = updates.preferences || {};
  const { data, error } = await supabase.rpc('set_contact_details_teammate', {
    p_contact_id: owners[0].owner_contact_id, p_basis_kind: basisKind, p_basis_id: basisId,
    p_street: m ? m.street : null, p_unit: m ? m.unit : null, p_city: m ? m.city : null, p_state: m ? m.state : null, p_zip: m ? m.zip : null, p_country: m ? m.country : null,
    p_email: updates.email || null, p_phone: updates.phone || null, p_general_preference: pref.general || null, p_billing_preference: pref.billing || null,
    p_reason: short(reason, 1000), p_persona: 'reese', p_provenance: provenance, p_route: 'lib/team/post_correction' });
  if (error) return MISSING.test(`${error.message} ${error.code}`) ? { ok: false, error: 'migration_643_not_applied' } : { ok: false, error: 'refused', detail: error.message };
  return { ok: true, contact_id: owners[0].owner_contact_id, result: data };
}

async function flagResidencies(supabase, { propertyId }) {
  const former = await must(supabase.from('property_ownerships').select('contact_id').eq('property_id', propertyId).not('end_date', 'is', null).limit(20), 'former owners');
  const current = new Set((await must(supabase.from('v_current_property_owners').select('owner_contact_id').eq('property_id', propertyId).limit(10), 'owners')).map((x) => x.owner_contact_id));
  const ids = [...new Set(former.map((x) => x.contact_id).filter((c) => c && !current.has(c)))];
  if (!ids.length) return [];
  return must(supabase.from('property_residencies').select('id, contact_id, residency_type, start_date').eq('property_id', propertyId).is('end_date', null).in('contact_id', ids).limit(10), 'residencies');
}

async function payorDraft(supabase, { propertyId, communityId }) {
  const { data: com, error } = await supabase.from('communities').select('name').eq('id', communityId).maybeSingle();
  if (error) throw new Error(error.message);
  const LB = require('../payments/lockbox');
  const lb = LB.lockboxFor(com && com.name);
  const o = await must(supabase.from('v_current_property_owners').select('owner_name, vantaca_account_id, trusted_account_number').eq('property_id', propertyId).limit(1), 'owner');
  if (!o[0]) return null;
  const row = { remittance: LB.remittanceNumber(o[0], lb), name: o[0].owner_name, association_id: lb ? lb.association_code : require('../banking/newfirst_payor_file').PENDING_ASSOCIATION_ID };
  return { row, line: require('../banking/newfirst_payor_file').payorLine(row), lockbox_verified: !!lb };
}

async function statementPreview(supabase, { communityId, fiscalYear, provenance = 'teammate_independent', deps = {} }) {
  const SR = deps.statementRuns || require('../statements/statement_runs');
  if (!(await SR.ready(supabase))) return { ok: false, error: 'statement_runs_not_installed' };
  try {
    const r = await SR.requestRun(supabase, { community_id: communityId, fiscal_year: fiscalYear, mode: 'preview', balance_cutoff: new Date().toISOString().slice(0, 10),
      by: { who: 'Reese (AI closings and transfers), after a historical correction', provenance, executor: 'teammate:reese' } });
    if (r.run && !deps.noExecute) setImmediate(() => SR.executeRun(supabase, r.run.id).catch((e) => console.error('[post_correction] preview build failed:', e.message)));
    return { ok: true, run_id: r.run ? r.run.id : r.run_id };
  } catch (e) { return { ok: false, error: e.code || 'not_built', detail: short(e.message, 300) }; }
}

module.exports = { mailingFrom, updateOwnerContact, flagResidencies, payorDraft, statementPreview };

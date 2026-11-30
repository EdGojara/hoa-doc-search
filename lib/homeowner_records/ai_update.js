// ============================================================================
// lib/homeowner_records/ai_update.js  (Ed 2026-11-29: routine homeowner record maintenance)
// ----------------------------------------------------------------------------
// Ed: "Routine homeowner record maintenance supported by verified documentation
// should not require human intervention. Appropriate controls, source
// documentation and audit trails should exist, but we should not require a
// human login to perform routine management functions."
//
// The standing-authority adapter for the class homeowner_record_update (mailing
// address and contact methods only, from a verified source document, no money
// effect). lib/authorization/standing.authorize() runs it like every other class:
//
//   prepare   loads the facts (the contact, who entered its current address, the
//             value on file, whether the evidence is the homeowner's own message,
//             whether the owner is at legal / with counsel) and flags:
//               staff_entered         the mailing address was entered by an employee -> review
//               conflicts_on_file     a different primary email / phone is on file and the
//                                     evidence is not the homeowner's own message -> review
//               opt_out_on_file       an SMS opt-in while an opt-out is on file -> review
//               owner_at_legal        the owner is at legal, in bankruptcy, with an attorney
//                                     or in foreclosure -> escalate (Amanda's queue, for Ed)
//             and refuses: no verifiable source (requires_source), an opt-in without the
//             homeowner's own message.
//             An OPT-OUT is never flagged: it is always honoured.
//   execute   the database record functions of migration 619 (set_contact_mailing_address_ai,
//             contact_info_ai_update), which re-check the authority, the evidence, the
//             staff-entered rule and the idempotency key, and write the AI audit event (617).
//   escalate  an item in Amanda's queue marked for Ed (no email: exceptions only, through Amanda).
//
// The staff paths (Homeowner 360 set_contact_mailing_address, the contacts routes) are untouched.
// ============================================================================
const crypto = require('crypto');

const PERSONAS = ['amanda', 'reese', 'claire'];
const CLASS = 'homeowner_record_update';
const LEGAL_STATES = ['at_legal', 'in_bankruptcy', 'lien_filed', 'judgment'];
const LEGAL_COLLECTIONS = ['with_attorney', 'bankruptcy', 'lien_filed', 'foreclosure'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
const digits = (s) => { const d = String(s || '').replace(/\D/g, ''); return d.length === 11 && d[0] === '1' ? d.slice(1) : d; };

/** PURE: the deterministic idempotency key of one item (the same request from the same source = one write). */
function itemKey(persona, item) {
  const ev = item.evidence || {};
  const what = item.kind === 'mailing_address' ? ['mail', norm(item.address && item.address.street), norm(item.address && item.address.unit), norm(item.address && item.address.city), norm(item.address && item.address.state), norm(item.address && item.address.zip)]
    : ['contact', item.change && item.change.op, norm(item.change && item.change.channel), norm(item.change && item.change.value), !!(item.change && item.change.make_primary)];
  const src = [ev.document_id || '', ev.email_message_id || '', ev.document_path || ''];
  return `hru:${persona}:${item.contact_id}:${crypto.createHash('sha256').update(JSON.stringify([...what, ...src])).digest('hex').slice(0, 32)}`;
}

/** PURE: problems with one item's shape (empty = well formed). */
function shapeProblems(item) {
  const out = [];
  if (!item || typeof item !== 'object') return ['an item is an object'];
  if (!UUID.test(String(item.contact_id || ''))) out.push('contact_id is required');
  if (!['mailing_address', 'contact_method'].includes(item.kind)) out.push('kind is mailing_address or contact_method');
  if (item.kind === 'mailing_address' && !(item.address && String(item.address.street || '').trim() && String(item.address.city || '').trim())) out.push('the address needs a street and city');
  if (item.kind === 'contact_method') {
    const c = item.change || {};
    if (!['add_email', 'add_phone', 'opt_out', 'opt_in'].includes(c.op)) out.push('change.op is add_email, add_phone, opt_out or opt_in');
    if (['add_email', 'add_phone'].includes(c.op) && !String(c.value || '').trim()) out.push('change.value is required');
    if (c.op === 'opt_out' && !['sms', 'email'].includes(c.channel)) out.push('an opt-out names its channel (sms or email)');
    if (c.op === 'opt_in' && c.channel !== 'sms') out.push('only an SMS opt-in is recorded');
  }
  if (String(item.reason || '').trim().length < 3) out.push('a reason is required');
  return out;
}

/** PURE: does the evidence name a verifiable source (a document, an email message or a document path)? */
function hasSource(ev = {}) { return !!(ev && (UUID.test(String(ev.document_id || '')) || UUID.test(String(ev.email_message_id || '')) || String(ev.document_path || '').trim())); }

/**
 * PURE: the flags and problems of one item from its facts.
 *   facts = { contact, legal: null | { text }, ownMessage, sameAddress }
 * -> { flags: [{ code, route, text }], problems: [text] }
 */
function assess(item, facts = {}) {
  const flags = []; const problems = [];
  const c = facts.contact || {};
  const ch = item.change || {};
  const optOut = item.kind === 'contact_method' && ch.op === 'opt_out';
  if (!hasSource(item.evidence)) problems.push('no verifiable source: name the document, the email message or the document path (requires_source)');
  if (String((item.evidence || {}).basis || '').trim().length < 10) problems.push('the evidence needs its basis (10+ characters)');
  if (optOut) return { flags, problems };   // always honoured: no review, no conflict, no legal hold
  if (facts.legal) flags.push({ code: 'owner_at_legal', route: 'escalate', text: `the owner's account is ${facts.legal.text}: a record change waits for Ed` });
  if (item.kind === 'mailing_address') {
    if (!facts.sameAddress && c.mailing_address_source === 'staff') flags.push({ code: 'staff_entered', route: 'review', text: `an employee entered the current mailing address (${c.mailing_address_updated_at ? String(c.mailing_address_updated_at).slice(0, 10) : 'date not recorded'}); an AI change goes to independent review and applies only with newer evidence` });
  } else if (ch.op === 'opt_in') {
    if (!facts.ownMessage) problems.push("an opt-in needs the homeowner's own message (an inbound email from an address on file)");
    else if (c.sms_opt_out) flags.push({ code: 'opt_out_on_file', route: 'review', text: 'an SMS opt-out is on file; reversing it goes to independent review' });
  } else if (ch.make_primary) {
    const cur = ch.op === 'add_email' ? c.primary_email : c.primary_phone;
    const differs = ch.op === 'add_email' ? norm(cur) && norm(cur) !== norm(ch.value) : digits(cur) && digits(cur) !== digits(ch.value);
    if (differs && !facts.ownMessage) flags.push({ code: 'conflicts_on_file', route: 'review', text: `a different primary ${ch.op === 'add_email' ? 'email' : 'phone'} is on file and the evidence is not the homeowner's own message` });
  }
  return { flags, problems };
}

async function contactFacts(supabase, item) {
  const c = await must(supabase.from('contacts').select('id, full_name, primary_email, secondary_email, primary_phone, mailing_street, mailing_unit, mailing_city, mailing_state, mailing_zip, mailing_address, mailing_address_source, mailing_address_updated_at, sms_opt_in, sms_opt_out, email_opt_out').eq('id', item.contact_id).maybeSingle(), 'contact');
  if (!c) return { missing: true };
  const own = await must(supabase.from('property_ownerships').select('property_id, is_primary, properties!inner(community_id)').eq('contact_id', c.id).is('end_date', null).order('is_primary', { ascending: false }).limit(50), 'current ownerships');
  const propertyIds = own.map((o) => o.property_id);
  const communityId = own[0] && own[0].properties ? own[0].properties.community_id : null;
  let legal = null;
  if (propertyIds.length) {
    const st = await must(supabase.from('property_enforcement_states').select('property_id, state').in('property_id', propertyIds).is('ended_at', null).in('state', LEGAL_STATES).limit(5), 'enforcement states');
    const col = await must(supabase.from('ar_account_collections').select('property_id, collection_status').in('property_id', propertyIds).in('collection_status', LEGAL_COLLECTIONS).limit(5), 'collections');
    if (st.length || col.length) legal = { text: [...st.map((s) => s.state), ...col.map((x) => x.collection_status)].join(', ').replace(/_/g, ' ') };
  }
  let ownMessage = false;
  const ev = item.evidence || {};
  if (UUID.test(String(ev.email_message_id || ''))) {
    const m = await must(supabase.from('email_messages').select('id, direction, sender_email, resolved_contact_id').eq('id', ev.email_message_id).maybeSingle(), 'source email');
    const from = m && m.direction === 'inbound' ? norm(m.sender_email) : '';
    if (from) {
      const methods = await must(supabase.from('contact_methods').select('value').eq('contact_id', c.id).eq('method_type', 'email').limit(50), 'contact methods');
      const onFile = new Set([c.primary_email, c.secondary_email, ...methods.map((x) => x.value)].map(norm).filter(Boolean));
      const adding = item.kind === 'contact_method' && item.change && item.change.op === 'add_email' ? norm(item.change.value) : null;
      ownMessage = onFile.has(from) || (!!adding && adding === from && m.resolved_contact_id === c.id);
    }
  }
  const a = item.address || {};
  const sameAddress = item.kind === 'mailing_address' && [['mailing_street', a.street], ['mailing_unit', a.unit], ['mailing_city', a.city], ['mailing_state', a.state], ['mailing_zip', a.zip]].every(([k, v]) => norm(c[k]) === norm(v));
  return { contact: c, communityId, legal, ownMessage, sameAddress };
}

const ADAPTER = {
  async prepare(ctx, items) {
    const out = [];
    for (const raw of items) {
      const item = { ...raw };
      const persona = ctx.persona || item.persona || null;
      const problems = shapeProblems(item);
      let facts = {};
      if (!problems.length) {
        facts = await contactFacts(ctx.supabase, item);
        if (facts.missing) problems.push('homeowner not found');
      }
      item.idempotency_key = item.idempotency_key || itemKey(persona || 'ai', item);
      const a = problems.length ? { flags: [], problems: [] } : assess(item, facts);
      const ev = item.evidence || {};
      out.push({ target_id: item.contact_id, community_id: facts.communityId || null, fingerprint: item.idempotency_key, problems: [...problems, ...a.problems], extra_flags: a.flags,
        amount_cents: 0, largest_cents: 0, item,
        units: [{ id: item.idempotency_key, cls: CLASS, amount_cents: 0, entries: [], dates: [], manual: false,
          evidence: { explanation: short(ev.basis || item.reason, 500), source: ev.document_id ? `document:${ev.document_id}` : ev.email_message_id ? `email:${ev.email_message_id}` : ev.document_path ? `document:${ev.document_path}` : '',
            document_id: ev.document_id || null, email_id: ev.email_message_id || null } }] });
    }
    return out;
  },
  async execute(ctx, prepared, { authority, persona, evidence }) {
    if (!PERSONAS.includes(persona)) throw Object.assign(new Error(`${persona} does not maintain homeowner records`), { code: 'not_teammate' });
    const it = prepared.item;
    const review = evidence && evidence.reviewed ? { by: evidence.reviewed.by, note: evidence.reviewed.note, objective_id: evidence.reviewed.objective_id } : null;
    const ev = { ...(it.evidence || {}) };
    let res;
    if (it.kind === 'mailing_address') {
      const a = it.address;
      res = await ctx.supabase.rpc('set_contact_mailing_address_ai', { p_contact_id: it.contact_id, p_street: a.street, p_unit: a.unit || null, p_city: a.city, p_state: a.state || null, p_zip: a.zip || null, p_country: a.country || null,
        p_reason: short(it.reason, 1000), p_persona: persona, p_authority: authority.id, p_evidence: ev, p_idempotency_key: it.idempotency_key, p_review: review, p_route: `standing:${CLASS}` });
    } else {
      res = await ctx.supabase.rpc('contact_info_ai_update', { p_contact_id: it.contact_id, p_change: it.change, p_reason: short(it.reason, 1000), p_persona: persona, p_authority: authority.id,
        p_evidence: ev, p_idempotency_key: it.idempotency_key, p_review: review, p_route: `standing:${CLASS}` });
    }
    if (res.error) return { ok: false, detail: res.error.message };
    const d = res.data || {};
    const ok = ['changed', 'confirmed', 'unchanged', 'duplicate'].includes(d.status);
    return { ok, detail: ok ? d.status : `${d.status}: ${d.detail || d.reason || ''}`.trim(), result: { status: d.status, change_id: d.change_id || null, kind: d.kind || it.kind, letters_flagged: d.letters_flagged } };
  },
  async escalate(ctx, prepared, escalation) {
    const SA = require('../authorization/standing');
    const first = prepared[0];
    const r = await SA.openReview(ctx.supabase, { persona: escalation.persona, action_class: CLASS, community_id: first.community_id, items: prepared.map((p) => p.item),
      evidence: (first.item && first.item.evidence) || {}, reasons: [{ code: 'escalation_for_ed', text: 'needs the owner: Amanda brings it to Ed as one decision' }, ...(escalation.reasons || [])] });
    return { id: r.objective_id || null, review: r };
  },
};

module.exports = { ADAPTER, CLASS, PERSONAS, itemKey, shapeProblems, assess, hasSource, contactFacts, LEGAL_STATES, LEGAL_COLLECTIONS };

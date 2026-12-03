// ============================================================================
// lib/authorization/owner_chat_save.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Ed: "distinguish between preparing and saving work and granting final
// approval. I should not have to manually enter information into the platform
// that you already have and that I have instructed you to save. Preserve the
// approval controls without creating unnecessary manual work for me."
//
// SAVE ON THE OWNER'S CHAT INSTRUCTION. When the owner, in his own words in his
// authenticated chat (verified by lib/authorization/owner_chat verifyLine: genuine
// owner line, verbatim quote, age limit, intact chain, line hashes), tells us to
// SAVE something, it is saved through the same function the owner screen uses,
// audit-logged under the actor below with the chat source. Two kinds only:
//   draft                          a draft that changes nothing until the owner
//                                  acts on it in the app (payment_terms_draft)
//   owner_approved_configuration   configuration the owner approved in chat that
//                                  turns nothing on for homeowners (payment_fee_schedule:
//                                  cards may not be turned on here)
// REFUSED, always: publish, activate, enable, launch, release, approve,
// authorize, pay, refund, post, disburse, transfer, waive, send, or anything not
// registered below. Those stay the owner's own act in the app.
//
// The actor is never the owner: performed_by / created_by / set_by carry ACTOR.
// ============================================================================
'use strict';

const ACTOR = "Claude Code, saving on Ed's verified chat instruction";
// Words that mark a final approval or a homeowner-facing switch. An action name
// or payload key containing one is refused.
const FINAL_ACT = /publish|activat|enabl|launch|releas|approv|authoriz|pay(ment)?_?(run|out|send)|^pay$|refund|post(ing)?$|disburs|transfer|waive|send|go_?live|accept_terms/i;

const ACTIONS = {
  payment_terms_draft: {
    kind: 'draft',
    // Words the owner's message must contain (owner_chat scope referents).
    refs: ['Payment Terms', 'draft'],
    check(p) {
      const o = p || {};
      const allowed = ['version_label', 'body', 'esign_consent_text'];
      const extra = Object.keys(o).filter((k) => !allowed.includes(k));
      if (extra.length) return `payment_terms_draft takes only ${allowed.join(', ')}; refused: ${extra.join(', ')}`;
      if (!String(o.version_label || '').trim() || !String(o.body || '').trim()) return 'version_label and body are required';
      return null;
    },
  },
  payment_fee_schedule: {
    kind: 'owner_approved_configuration',
    refs: ['payment fee schedule'],
    check(p) {
      const o = p || {};
      const allowed = ['ach', 'credit_card', 'debit_card', 'community_ids'];
      const extra = Object.keys(o).filter((k) => !allowed.includes(k));
      if (extra.length) return `payment_fee_schedule takes only ${allowed.join(', ')}; refused: ${extra.join(', ')}`;
      // Turning on card acceptance is a homeowner-facing switch: the owner's own act in the app.
      for (const m of ['credit_card', 'debit_card']) if (o[m] && o[m].enabled === true) return `${m} enabled: turning a card method on is the owner's own act in the app`;
      if (!Array.isArray(o.community_ids) || !o.community_ids.length) return 'community_ids (the confirmed target list) is required';
      return null;
    },
  },
  // Ed 12/3: "Start live Stripe onboarding for the remaining associations
  // tonight. Complete everything possible using our existing records and bring
  // me only the missing information or identity verification that requires my
  // participation." Runs ONLY the existing "Set up online payments" function
  // (lib/payments/connect_onboarding.js) on the server, where the Stripe key
  // lives: create or reuse the Express account, prefill from records, make the
  // hosted link. It enables nothing for homeowners and takes no identity or bank
  // data (those go only into Stripe's hosted form, entered by the owner).
  stripe_connect_onboarding_start: {
    kind: 'owner_instructed_setup',
    server: true,
    refs: ['Stripe onboarding'],
    check(p) {
      const o = p || {};
      const allowed = ['community_id', 'community_ids'];
      const extra = Object.keys(o).filter((k) => !allowed.includes(k));
      if (extra.length) return `stripe_connect_onboarding_start takes only ${allowed.join(', ')}; refused: ${extra.join(', ')}`;
      const ids = o.community_ids !== undefined ? o.community_ids : (o.community_id !== undefined ? [o.community_id] : []);
      if (!Array.isArray(ids) || !ids.length) return 'community_id or community_ids (the confirmed target list) is required';
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const bad = ids.filter((x) => !UUID.test(String(x)));
      if (bad.length) return `not a community id: ${bad.join(', ')}`;
      return null;
    },
  },
};

// The actor recorded when the onboarding function runs on the owner's chat instruction.
const ONBOARDING_ACTOR = "Claude Code, on Ed's verified chat instruction";

// Server-side entry points the local script calls (the Stripe key is only on the
// server). Same pattern as api/phone.js opsKey: an HMAC of the service key with a
// purpose string, so it grants nothing the service key does not.
const crypto = require('crypto');
function opsKeyFor(serviceKey = process.env.SUPABASE_KEY) {
  return serviceKey ? crypto.createHmac('sha256', serviceKey).update('trusted-owner-chat-save-v1').digest('hex') : '';
}
function opsKeyMatches(got, serviceKey) {
  const want = opsKeyFor(serviceKey);
  const a = Buffer.from(String(got || '')); const b = Buffer.from(want);
  return want.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
/** The verified evidence the local script sends (owner_chat verifyLine output). */
function evidenceShapeOk(ev) {
  return !!(ev && ev.channel === 'owner_chat' && ev.session_id && ev.message_uuid && ev.message_timestamp && /^[0-9a-f]{64}$/i.test(String(ev.line_sha256 || '')) && String(ev.quote || '').length >= 10);
}

/** PURE: may this action be saved on a chat instruction? -> { ok, kind, refs } | { ok:false, error } */
function checkAction(action, payload) {
  const name = String(action || '');
  if (!name) return { ok: false, error: 'an action is required' };
  if (FINAL_ACT.test(name)) return { ok: false, error: `"${name}" is a final approval or activation: the owner does that himself in the app` };
  const a = ACTIONS[name];
  if (!a) return { ok: false, error: `"${name}" is not a registered draft or owner-approved configuration save` };
  const keys = payload && typeof payload === 'object' ? Object.keys(payload) : [];
  const bad = keys.filter((k) => FINAL_ACT.test(k) || /^(status|effective_date|published_at|payments|verified_at|verified_by)$/.test(k));
  if (bad.length) return { ok: false, error: `the payload carries a final-act field (${bad.join(', ')}): refused` };
  const why = a.check(payload);
  if (why) return { ok: false, error: why };
  return { ok: true, kind: a.kind, refs: a.refs, server: !!a.server };
}

const chatRef = (ev) => `chat session=${ev.session_id} message=${ev.message_uuid} at=${ev.message_timestamp} line_sha256=${ev.line_sha256} quote="${String(ev.quote || '').slice(0, 200)}"`;

async function audit(supabase, row) {
  const { error } = await supabase.from('portal_audit_log').insert({ performed_by: ACTOR, ...row });
  if (error) throw new Error(`audit not written: ${error.message}`);
}

/**
 * Carry out a checked save. evidence = owner_chat verifyLine evidence (already verified).
 * -> { ok, ... } with what was saved.
 */
async function runSave(supabase, action, payload, evidence) {
  const c = checkAction(action, payload);
  if (!c.ok) return c;
  if (!evidence || evidence.channel !== 'owner_chat' || !evidence.message_uuid || !evidence.line_sha256) return { ok: false, error: 'verified owner_chat evidence is required' };
  if (action === 'payment_terms_draft') {
    const T = require('../payments/terms');
    const r = await T.saveDraft(supabase, payload, { by: ACTOR });
    if (!r.ok) return r;
    await audit(supabase, { action: 'payment_terms_draft_saved', resource_type: 'payment_terms_version', resource_id: r.id,
      notes: `label=${String(payload.version_label).slice(0, 60)} sha256=${r.content_sha256}; status draft, not published; ${chatRef(evidence)}` });
    return { ok: true, id: r.id, content_sha256: r.content_sha256 };
  }
  if (action === 'payment_fee_schedule') {
    const FA = require('../payments/fee_admin');
    // No card_warning_acknowledged: a save that would turn a card on is refused by applyFeesToAll.
    const r = await FA.applyFeesToAll(supabase, { body: { ...payload, card_warning_acknowledged: false }, by: ACTOR });
    if (!r.ok && r.status) return r;
    await audit(supabase, { action: 'payment_fees_set_on_owner_chat', resource_type: 'community', resource_id: null,
      notes: `batch=${r.batch} ${r.results.length} associations, ${r.failed} failed; homeowner payments switch untouched; ${chatRef(evidence)}` });
    return r;
  }
  if (ACTIONS[action].server) return { ok: false, error: `${action} runs on the server (the Stripe key lives there): use scripts/save_on_owner_chat_instruction.js --apply, which calls its server entry point` };
  return { ok: false, error: 'unreachable' };
}

module.exports = { ACTOR, ONBOARDING_ACTOR, ACTIONS, FINAL_ACT, checkAction, runSave, chatRef, opsKeyFor, opsKeyMatches, evidenceShapeOk };

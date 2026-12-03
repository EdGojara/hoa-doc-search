// ============================================================================
// lib/payments/fee_admin.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// The owner's writes of communities.portal_module_config.payment_fees: the
// single-association save and "Apply this schedule to all associations" on the
// portal adoption screen (api/portal_admin.js routes, owner only). Both go
// through prepareFees + writeFees, so they validate and write identically.
//
// writeFees changes ONLY portal_module_config.payment_fees. Every other key
// (homeowner_financials / the payments switch, balance, pilot, invitation
// release, tiles) is copied exactly as read. Nothing here touches balances,
// Stripe settings or any other column.
//
// Turning a card method ON (credit_card / debit_card enabled: true where the
// stored config did not accept it) needs the owner's acknowledgement of
// CARD_ENABLE_WARNING; the audit entry records the methods and the text.
//
// Apply-to-all targets: associations Bedrock manages now
// (lib/community/lifecycle isOperational) that are not demo. Archived,
// terminated, past-last-day and prospect communities are excluded, as is every
// is_demo community.
// ============================================================================
'use strict';
const crypto = require('crypto');
const FQ = require('./fee_quote');
const { CARD_ENABLE_WARNING, feePreview } = require('./stripe_costs');

const CARD_METHODS = ['credit_card', 'debit_card'];

// Request body -> raw v2 config for validation. 'enabled' passes through only
// when sent (absent = the defaults: bank on, cards off).
function feeBodyV2(b) {
  const pick = (r) => (r && typeof r === 'object' && !Array.isArray(r)) ? {
    ...(r.enabled === undefined ? {} : { enabled: r.enabled }),
    percent_bps: r.percent_bps, fixed_cents: r.fixed_cents,
    min_cents: r.min_cents == null || r.min_cents === '' ? null : r.min_cents,
    max_cents: r.max_cents == null || r.max_cents === '' ? null : r.max_cents,
  } : null;
  const o = b || {};
  return { version: 2, ach: pick(o.ach), credit_card: pick(o.credit_card), debit_card: pick(o.debit_card) };
}

const feeAuditText = (c) => FQ.METHODS.map((m) => {
  const r = c[m];
  return `${m} ${r.enabled ? 'on' : 'off'} ${r.percent_bps}bps+${r.fixed_cents}c min ${r.min_cents == null ? '-' : r.min_cents + 'c'} max ${r.max_cents == null ? '-' : r.max_cents + 'c'}`;
}).join('; ');

// Validate a fee body. -> { ok:true, config, warnings } | { ok:false, status, error, detail }
function prepareFees(body) {
  const v = FQ.validateFeeConfig(feeBodyV2(body));
  if (!v.ok) return { ok: false, status: 400, error: v.error, detail: v.detail };
  return { ok: true, config: v.config, warnings: feePreview(v.config).warnings };
}

// Card methods `config` accepts that the stored config (raw, any version) did not.
function cardsTurnedOn(storedRaw, config) {
  const prev = FQ.validateFeeConfig(storedRaw);
  const wasOn = prev.ok ? FQ.enabledMethods(prev.config) : [];
  const nowOn = FQ.enabledMethods(config);
  return CARD_METHODS.filter((m) => nowOn.includes(m) && !wasOn.includes(m));
}

// The new portal_module_config: the stored one with payment_fees replaced, and
// nothing else changed. Pure.
function withFees(storedCfg, config, { by, at }) {
  const fees = { ...config, set_by: by, set_at: at };
  return { cfg: { ...(storedCfg && typeof storedCfg === 'object' ? storedCfg : {}), payment_fees: fees }, fees };
}

// Write one community's payment_fees + its audit entry.
// community: { id, portal_module_config } as just read.
// -> { ok:true, fees, cards_on, audit_written } | { ok:false, error }
async function writeFees(supabase, community, config, { by, note = '', now = new Date() }) {
  const stored = community.portal_module_config || {};
  const cardsOn = cardsTurnedOn(stored.payment_fees, config);
  const { cfg, fees } = withFees(stored, config, { by, at: now.toISOString() });
  const { error: upErr } = await supabase.from('communities').update({ portal_module_config: cfg }).eq('id', community.id);
  if (upErr) return { ok: false, error: upErr.message };
  const notes = `v2 ${feeAuditText(fees)}${note}`
    + (cardsOn.length ? `. Card methods turned ON: ${cardsOn.join(', ')}; owner acknowledged: ${CARD_ENABLE_WARNING}` : '');
  const { error: aErr } = await supabase.from('portal_audit_log').insert({
    action: 'payment_fees_set', resource_type: 'community', resource_id: community.id, performed_by: by, notes,
  });
  if (aErr) console.error(`[fee_admin] payment_fees_set audit not written community=${community.id}: ${aErr.message}`);
  return { ok: true, fees, cards_on: cardsOn, audit_written: !aErr };
}

// Which associations "apply to all" writes. Pure on the roster rows.
// -> { targets: [{id,name}], excluded: [{id,name,reason}] }
function splitTargets(rows, { today = null } = {}) {
  const { isOperational } = require('../community/lifecycle');
  const targets = []; const excluded = [];
  for (const c of rows || []) {
    if (c.is_demo === true) excluded.push({ id: c.id, name: c.name, reason: 'demo' });
    else if (!isOperational(c, today)) excluded.push({ id: c.id, name: c.name, reason: c.management_status === 'prospect' ? 'prospect' : 'not managed (archived or ended)' });
    else targets.push({ id: c.id, name: c.name });
  }
  return { targets, excluded };
}

async function applyAllTargets(supabase, opts = {}) {
  const { data, error } = await supabase.from('communities')
    .select('id, name, management_status, management_end_date, is_demo').order('name').limit(1000);
  if (error) throw new Error(`community roster unavailable: ${error.message}`);
  return splitTargets(data, opts);
}

// body: the fee body + community_ids (the targets the owner was shown and
// confirmed) + card_warning_acknowledged.
// -> { ok, batch, results, failed, warnings } | { ok:false, status, error, ... }
async function applyFeesToAll(supabase, { body, by, now = new Date() }) {
  const p = prepareFees(body);
  if (!p.ok) return p;
  const { targets } = await applyAllTargets(supabase);
  if (!targets.length) return { ok: false, status: 409, error: 'no_targets', detail: 'No associations to apply the schedule to.' };
  const shown = Array.isArray(body && body.community_ids) ? body.community_ids.map(String).sort() : null;
  const ids = targets.map((t) => t.id).sort();
  if (!shown || shown.length !== ids.length || shown.some((id, i) => id !== ids[i])) {
    return { ok: false, status: 409, error: 'targets_changed', detail: 'The list of associations changed. Review it again.', targets };
  }
  const { data: rows, error: rErr } = await supabase.from('communities').select('id, portal_module_config').in('id', ids);
  if (rErr) throw new Error(`community config read failed: ${rErr.message}`);
  const turning = [...new Set((rows || []).flatMap((r) => cardsTurnedOn((r.portal_module_config || {}).payment_fees, p.config)))];
  if (turning.length && !(body && body.card_warning_acknowledged === true)) {
    return { ok: false, status: 409, error: 'card_warning_ack_required', methods: turning, warning: CARD_ENABLE_WARNING };
  }
  const batch = crypto.randomUUID();
  const results = [];
  for (const t of targets) {
    try {
      // Re-read right before writing, so a concurrent change to another key is kept.
      const { data: row, error } = await supabase.from('communities').select('id, portal_module_config').eq('id', t.id).maybeSingle();
      if (error) throw new Error(error.message);
      if (!row) { results.push({ community_id: t.id, name: t.name, ok: false, error: 'community_not_found' }); continue; }
      const w = await writeFees(supabase, row, p.config, { by, now, note: ` (applied to all associations, batch ${batch})` });
      results.push(w.ok ? { community_id: t.id, name: t.name, ok: true, cards_turned_on: w.cards_on, audit_written: w.audit_written }
        : { community_id: t.id, name: t.name, ok: false, error: w.error });
    } catch (e) {
      results.push({ community_id: t.id, name: t.name, ok: false, error: e.message });
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  return { ok: failed === 0, batch, results, failed, warnings: p.warnings };
}

module.exports = { CARD_ENABLE_WARNING, CARD_METHODS, feeBodyV2, feeAuditText, prepareFees, cardsTurnedOn, withFees, writeFees, splitTargets, applyAllTargets, applyFeesToAll };

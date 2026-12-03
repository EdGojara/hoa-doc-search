// tests/test_owner_chat_save.js  (Ed 2026-12-03)
// Saving on the owner's verified chat instruction: drafts and owner-approved
// configuration only; publish, activate, launch, money and approvals refused.
'use strict';
const assert = require('assert');
const S = require('../lib/authorization/owner_chat_save');

let failed = 0;
const results = [];
const t = (name, fn) => results.push((async () => {
  try { await fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack || e.message); }
})());

const TERMS = { version_label: '2026-12 v4 draft', body: 'text', esign_consent_text: 'consent text long enough' };
const FEES = { ach: { enabled: true, percent_bps: 100, fixed_cents: 195, min_cents: 299, max_cents: 1195 },
  credit_card: { enabled: false, percent_bps: 375, fixed_cents: 0, min_cents: null, max_cents: null },
  debit_card: { enabled: false, percent_bps: 0, fixed_cents: 0, min_cents: null, max_cents: null }, community_ids: ['c1'] };
const EV = { channel: 'owner_chat', session_id: 's', message_uuid: 'm', message_timestamp: '2026-12-03T22:46:14Z', line_sha256: 'h', quote: 'q' };

t('drafts and owner-approved configuration are allowed', () => {
  assert.deepStrictEqual(S.checkAction('payment_terms_draft', TERMS), { ok: true, kind: 'draft', refs: ['Payment Terms', 'draft'], server: false });
  assert.strictEqual(S.checkAction('payment_fee_schedule', FEES).kind, 'owner_approved_configuration');
});

t('publish, activate, launch, money and approval actions are refused', () => {
  for (const a of ['payment_terms_publish', 'publish', 'activate_payments', 'enable_homeowner_payments', 'launch', 'invitation_release',
    'approve_budget', 'authorize_run', 'refund', 'disburse', 'transfer_funds', 'payout_send', 'waive_interest', 'send_statement', 'go_live']) {
    const r = S.checkAction(a, {});
    assert.strictEqual(r.ok, false, a); assert.match(r.error, /owner does that himself|not a registered/, a);
  }
  assert.match(S.checkAction('anything_else', {}).error, /not a registered/);
  assert.match(S.checkAction('', {}).error, /required/);
});

t('a draft save cannot carry publish fields', () => {
  for (const k of ['status', 'effective_date', 'publish', 'published_at']) {
    assert.strictEqual(S.checkAction('payment_terms_draft', { ...TERMS, [k]: 'x' }).ok, false, k);
  }
  assert.strictEqual(S.checkAction('payment_terms_draft', { version_label: 'x' }).ok, false, 'body required');
});

t('a fee save cannot turn a card on or carry the payments switch', () => {
  assert.match(S.checkAction('payment_fee_schedule', { ...FEES, credit_card: { ...FEES.credit_card, enabled: true } }).error, /owner's own act/);
  assert.match(S.checkAction('payment_fee_schedule', { ...FEES, debit_card: { ...FEES.debit_card, enabled: true } }).error, /owner's own act/);
  assert.strictEqual(S.checkAction('payment_fee_schedule', { ...FEES, payments: true }).ok, false);
  assert.strictEqual(S.checkAction('payment_fee_schedule', { ...FEES, card_warning_acknowledged: true }).ok, false);
  assert.strictEqual(S.checkAction('payment_fee_schedule', { ...FEES, community_ids: [] }).ok, false);
});

t('runSave refuses without verified evidence and refuses a final act before touching the database', async () => {
  const sb = { from() { throw new Error('database touched'); }, rpc() { throw new Error('database touched'); } };
  assert.strictEqual((await S.runSave(sb, 'payment_terms_publish', TERMS, EV)).ok, false);
  assert.strictEqual((await S.runSave(sb, 'payment_terms_draft', TERMS, null)).ok, false);
  assert.strictEqual((await S.runSave(sb, 'payment_terms_draft', TERMS, { ...EV, channel: 'email' })).ok, false);
});

t('the actor is never the owner', () => {
  assert.ok(!/@/.test(S.ACTOR)); assert.match(S.ACTOR, /^Claude Code, saving on Ed's verified chat instruction$/);
});

Promise.all(results).then(() => {
  if (failed) { console.log(`\n${failed} owner chat save check(s) failed`); process.exit(1); }
  console.log('\nall owner chat save checks passed');
});

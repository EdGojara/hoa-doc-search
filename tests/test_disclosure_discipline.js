#!/usr/bin/env node
// tests/test_disclosure_discipline.js  (Ed Gojara 2026-12-03, permanent, platform-wide)
// "Accuracy and transparency do not require us to disclose every internal operational detail."
// ONE definition (lib/ai/customer_writing_standard: EXTERNAL_DISCLOSURE_STANDARD + scanExternalDisclosure),
// included by every external drafter, and a deterministic FLAG (never a rewrite) on the clearest
// violations: processor pricing, margins / internal costs, internal system limitations, internal ids.
// Internal mail keeps full detail. No network.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const W = require('../lib/ai/customer_writing_standard');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok  ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const codes = (t) => W.scanExternalDisclosure(t).map((x) => x.code);

(async () => {
  await check('the standard is scoped to outside readers, keeps required disclosures, and has no em-dashes', () => {
    const s = W.EXTERNAL_DISCLOSURE_STANDARD;
    assert.ok(/outside Bedrock/.test(s) && /keeps full detail/.test(s), 'scope');
    assert.ok(/law requires/.test(s) && /material to the reader's rights, obligations and decisions/.test(s), 'required + material disclosures stay');
    assert.ok(/never permits hiding material information/.test(s), 'no concealment');
    assert.ok(/Stripe/.test(s) && /margins/.test(s), 'pricing + margins');
    assert.ok(!/[—–]/.test(s), 'no em/en dashes');
  });

  await check('the channel-neutral customer writing standard carries the disclosure standard (voice, board portal, partner portal)', () => {
    assert.ok(W.CUSTOMER_WRITING_STANDARD.includes(W.EXTERNAL_DISCLOSURE_STANDARD));
  });

  await check('clear violations are flagged, with the matched text', () => {
    for (const [t, code] of [
      ['Stripe charges us 2.9% plus 30 cents per transaction, so the fee covers that.', 'processor_pricing'],
      ["Stripe's fees are 2.9% + 30c on every card payment.", 'processor_pricing'],
      ['We pay Stripe a percentage of each payment.', 'processor_pricing'],
      ['Our margin on the payment service fee is very small.', 'margin_or_internal_cost'],
      ['Honestly it costs us more than we charge.', 'margin_or_internal_cost'],
      ["Unfortunately our system can't split a payment between two accounts yet.", 'system_limitation'],
      ['There is a bug in the portal that shows the wrong balance.', 'system_limitation'],
      ['A portal glitch caused the duplicate notice.', 'system_limitation'],
      ['Autopay is still in development, the feature is not built yet.', 'system_limitation'],
      ["We haven't built that report yet.", 'system_limitation'],
      ['Our development team is working on a fix.', 'system_limitation'],
      ['Reference 6a1da3ad-0000-4000-8000-123456789abc for this charge.', 'internal_id'],
      ['This was corrected in migration 631.', 'internal_id'],
      ['The property_id on your record was wrong.', 'internal_id'],
    ]) assert.ok(codes(t).includes(code), `${t} -> ${JSON.stringify(W.scanExternalDisclosure(t))}`);
    const hit = W.scanExternalDisclosure('Stripe charges us 2.9%.')[0];
    assert.strictEqual(hit.text, 'Stripe charges us'); assert.ok(hit.label);
  });

  await check('routine homeowner, board and vendor language is NOT flagged (low false positives)', () => {
    for (const t of [
      'You can pay online through Stripe at no cost to you.',
      'A 3% payment service fee applies to card payments, which are processed securely by Stripe.',
      'Bank transfers through Stripe with no fees are also available.',
      'We will restripe the parking lot; the stripe cost is in the proposal.',
      'The developer is still building Section 4 and the amenity center is not built yet.',
      'Section 3 is under development by the builder.',
      'Our pest control vendor found a bug problem near the pool pump.',
      'The gate system cannot read your tag; the gate vendor will reprogram it.',
      'Your 2027 assessment is $1,425.00, due January 1. Your account number is on the statement.',
      'Thank you for the invoice. It is approved and scheduled for an upcoming check run.',
      'Please note that you may have certain rights under Section 209.006-007 of the Texas Property Code.',
      'The margin of the lot along the greenbelt is maintained by the association.',
      'The Board approved the 2027 budget at the November meeting; the reserve contribution is $120,000.',
      'Hi Marcia, the pool reopens Saturday. Thank you, Amanda',
    ]) assert.deepStrictEqual(W.scanExternalDisclosure(t), [], t);
  });

  await check('the one external screen holds outside mail on a disclosure hit; internal mail keeps full detail', () => {
    const IR = require('../lib/amanda/internal_replies');
    const t = "Thanks for checking. Our system can't post that split yet, Stripe charges us 2.9% so we pass it through.";
    const ext = IR.screenCorrespondence(t, { external: true });
    assert.ok(ext.includes('disclosure_system_limitation') && ext.includes('disclosure_processor_pricing'), JSON.stringify(ext));
    assert.deepStrictEqual(IR.screenCorrespondence(t, { external: false }), [], 'internal mail is not screened for disclosure');
    assert.deepStrictEqual(IR.screenCorrespondence('Could you send the coupon read test results for 101 and 102?', { external: true }), []);
  });

  await check('the external send check tells the checker about disclosure only for outside mail', () => {
    const IR = require('../lib/amanda/internal_replies');
    const args = { inbound: { sender_name: 'Pat', sender_email: 'pat@vendor.com', subject: 'x' }, thread: 'x', draft: 'y' };
    assert.ok(/payment processor pricing/.test(IR.checkPrompt({ ...args, audience: 'external' })));
    assert.ok(!/payment processor pricing/.test(IR.checkPrompt({ ...args, audience: 'colleague' })));
  });

  await check('the external reply path flags (does not rewrite) a disclosure hit for the reviewer', async () => {
    const ER = require('../lib/team/external_reply');
    const body = "Hi Pat,\n\nOur system can't generate that report yet, so I'll send it by hand.\n\nThank you,\nAmanda";
    const anthropic = { messages: { create: async () => ({ content: [{ type: 'text', text: JSON.stringify({ subject: 'Re: report', body }) }] }) } };
    const d = await ER.draftExternal({ persona: 'amanda', email: { subject: 'report', received_at: new Date().toISOString() }, route: { to_people: [{ name: 'Pat', address: 'pat@vendor.com' }], cc_people: [] }, threadText: 'x', instruction: { from: 'Ed', text: 'reply' } }, { anthropic });
    assert.strictEqual(d.body, body, 'never rewritten');
    assert.ok(d.disclosure_issues.length && /internal system limitation/.test(d.disclosure_issues[0]), JSON.stringify(d.disclosure_issues));
  });

  await check('every external drafter includes the one standard (a drafter that drops it fails here)', () => {
    const root = path.join(__dirname, '..');
    for (const f of ['server.js', 'lib/email/draft_reply.js', 'lib/email/persona_reply.js', 'lib/email/emma_reply.js', 'lib/email/compose_draft.js',
      'lib/community/amanda_reply.js', 'lib/team/persona_configs.js', 'lib/team/external_reply.js', 'lib/enforcement/drv_reply.js', 'lib/amanda/email_console.js', 'lib/team/initiate_external.js']) {
      assert.ok(/EXTERNAL_DISCLOSURE_STANDARD/.test(fs.readFileSync(path.join(root, f), 'utf8')), `${f} does not include EXTERNAL_DISCLOSURE_STANDARD`);
    }
    for (const f of ['lib/voice/reason.js', 'api/board_portal.js', 'api/partner_portal.js']) {
      assert.ok(/CUSTOMER_WRITING_STANDARD/.test(fs.readFileSync(path.join(root, f), 'utf8')), `${f} dropped CUSTOMER_WRITING_STANDARD`);
    }
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();

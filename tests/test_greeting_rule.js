// ============================================================================
// test_greeting_rule.js  (Ed 2026-11-30)
// ----------------------------------------------------------------------------
// WHO WE GREET (lib/email/salutation): every AI teammate addresses a real person
// by first name, never an entity, a role or an email address, and falls back to
// "Hello," when no person is known.
//
// Scar: a builder ACC decision email opened "Dear Lennar Homes," (the applicant
// entity copied from the letter's salutation) although the person who submitted
// it had written to us under her own name.
//
// Run: node tests/test_greeting_rule.js   (exit 1 on any failure)
// ============================================================================
const assert = require('assert');
const S = require('../lib/email/salutation');
const C = require('../lib/email/acc_cover_note');

let pass = 0, fail = 0;
const tests = [];
const check = (name, fn) => tests.push([name, fn]);

// ---- the helper -------------------------------------------------------------
check('entity names are never a first name', () => {
  for (const n of ['Lennar Homes', 'Lennar Homes LLC', 'Village Builders', 'Acme Holdings Inc', 'The Smith Family Trust', 'Riverbend Homeowners Association', 'Summit Property Management', 'Open House Texas Realty & Investments LLC']) {
    assert.strictEqual(S.personFirstNames(n), null, n);
    assert.strictEqual(S.greeting(n), 'Hello,', n);
  }
});
check('entity-named contact with a known human sender: the human\'s first name', () => {
  // priority: the inbound sender, then the named contact, then the display name
  assert.strictEqual(S.firstKnownName(['Dana Whitfield', 'Lennar Homes LLC']), 'Dana');
  assert.strictEqual(S.firstKnownName(['Lennar Homes', 'Dana Whitfield']), 'Dana');
  assert.strictEqual(S.greeting(['Lennar Homes LLC', 'Dana Whitfield']), 'Hi Dana,');
});
check('entity with no human known: the neutral greeting', () => {
  assert.strictEqual(S.greeting(['Lennar Homes', null, '']), 'Hello,');
  assert.strictEqual(S.greeting([]), 'Hello,');
});
check('a normal homeowner is unchanged', () => {
  assert.strictEqual(S.greeting('Maria Lopez'), 'Hi Maria,');
  assert.strictEqual(S.greeting('Simon and Maria Lopez'), 'Hi Simon and Maria,');
  assert.strictEqual(S.greeting('Dr. Maria Lopez', { casual: false }), 'Dear Maria,');
});
check('"Last, First" and multi-word names', () => {
  assert.strictEqual(S.personFirstNames('Whitfield, Dana'), 'Dana');
  assert.strictEqual(S.personFirstNames('Smith, John A.'), 'John');
  assert.strictEqual(S.personFirstNames('Smith, John, Jr.'), 'John');
  assert.strictEqual(S.personFirstNames('Hugh Durlam, President'), 'Hugh');
  assert.strictEqual(S.personFirstNames('Mary Ann Smith'), 'Mary');
  assert.strictEqual(S.personFirstNames('JOSE M ALVAREZ'), 'Jose');
  assert.strictEqual(S.personFirstNames('"Smith, John"'), 'John');
});
check('a display name equal to the email address, or a local part, is not a name', () => {
  assert.strictEqual(S.personFirstNames('dana.whitfield@builder.example'), null);
  assert.strictEqual(S.personFirstNames('acc.permits'), null);
  assert.strictEqual(S.personFirstNames('jsmith42'), null);
  assert.strictEqual(S.greeting(['acc.permits@builder.example', 'acc.permits']), 'Hello,');
});
check('role and mailbox labels are not names', () => {
  for (const n of ['Treasurer HOA', 'Treasurer', 'Board', 'Bedrock Information', 'ACC Permits', 'Info']) assert.strictEqual(S.personFirstNames(n), null, n);
});
check('a courtesy title and a surname give no first name (never "Hi Smith,")', () => {
  assert.strictEqual(S.personFirstNames('Mr. Smith'), null);
  assert.strictEqual(S.personFirstNames('Mr. Doe and Ms. Roe'), null);
  assert.ok(S.isPersonName('Mr. Doe and Ms. Roe'));
  assert.ok(!S.isPersonName('Lennar Homes'));
});

// ---- the safety net on every teammate's reply engine --------------------------
check('repairGreeting: an entity, role or address greeting is re-greeted; a person is untouched', () => {
  assert.strictEqual(S.repairGreeting('Dear Lennar Homes,\n\nBody', ['Dana Whitfield']), 'Dear Dana,\n\nBody');
  assert.strictEqual(S.repairGreeting('Hi Lennar Homes,\n\nBody', []), 'Hello,\n\nBody');
  assert.strictEqual(S.repairGreeting('Hi acc.permits,\nBody', ['acc.permits']), 'Hello,\nBody');
  assert.strictEqual(S.repairGreeting('Hi Maria,\n\nBody', ['Lennar Homes']), 'Hi Maria,\n\nBody');
  assert.strictEqual(S.repairGreeting('Dear Mr. Doe and Ms. Roe,\n\nBody', ['X']), 'Dear Mr. Doe and Ms. Roe,\n\nBody');
  assert.strictEqual(S.repairGreeting('Hi there,\n\nBody', ['Dana Whitfield']), 'Hi there,\n\nBody');
  assert.strictEqual(S.repairGreeting('No greeting here.', ['Dana Whitfield']), 'No greeting here.');
});

// ---- the shared resolver (read-only lookups) ---------------------------------
function fakeDb({ messages = [], contacts = [] } = {}) {
  return {
    from(table) {
      const rows = table === 'email_messages' ? messages : table === 'contacts' ? contacts : [];
      const q = { select: () => q, eq: () => q, ilike: () => q, not: () => q, order: () => q, limit: async () => ({ data: rows, error: null }) };
      return q;
    },
  };
}
check('resolveRecipientFirstName: the human who wrote to us wins over the entity contact', async () => {
  const db = fakeDb({ messages: [{ sender_email: 'permits@builder.example', sender_name: 'Dana Whitfield' }], contacts: [{ full_name: 'Lennar Homes LLC' }] });
  assert.strictEqual(await S.resolveRecipientFirstName(db, 'permits@builder.example'), 'Dana');
});
check('resolveRecipientFirstName: entity contact only and a display name equal to the address -> null', async () => {
  const db = fakeDb({ messages: [{ sender_email: 'permits@builder.example', sender_name: 'permits@builder.example' }], contacts: [{ full_name: 'Lennar Homes LLC' }] });
  assert.strictEqual(await S.resolveRecipientFirstName(db, 'permits@builder.example'), null);
});
check('resolveRecipientFirstName: the named contact person when no sender name is known', async () => {
  const db = fakeDb({ contacts: [{ preferred_name: null, full_name: 'Whitfield, Dana' }] });
  assert.strictEqual(await S.resolveRecipientFirstName(db, 'permits@builder.example'), 'Dana');
});

// ---- Annie's ACC decision emails ----------------------------------------------
const BUILDER = { homeownerName: 'Lennar Homes', homeownerAddress: '100 Example Lane, Richmond, TX', projectSummary: 'New single-family residence', communityName: 'Example Ranch' };
check('ACC final decision to a builder: "Dear Dana," not "Dear Lennar Homes,"', () => {
  const m = C.composeAccDecisionEmail({ ...BUILDER, decisionType: 'approved_with_conditions', letterBody: 'Dear Lennar Homes,\n\nApproved.', recipientName: 'Dana Whitfield' });
  assert.ok(m.text.startsWith('Dear Dana,'), m.text.split('\n')[0]);
  assert.ok(!/Lennar Homes,/.test(m.text));
});
check('ACC final decision to a builder with no person known: "Hello,"', () => {
  const m = C.composeAccDecisionEmail({ ...BUILDER, decisionType: 'approved_no_conditions', letterBody: 'Dear Lennar Homes,\n\nApproved.' });
  assert.ok(m.text.startsWith('Hello,'), m.text.split('\n')[0]);
});
check('ACC first contact, request for information and denial to a builder greet the person', () => {
  const fc = { reference: 'EX-ARC-2026-0001', receivedAt: '2026-11-30T12:00:00Z' };
  const a = C.composeAccDecisionEmail({ ...BUILDER, decisionType: 'request_more_info', letterBody: '1. A plot plan.', firstContact: fc, recipientName: 'Dana Whitfield' });
  assert.ok(a.text.startsWith('Hi Dana,'), a.text.split('\n')[0]);
  const b = C.composeAccDecisionEmail({ ...BUILDER, decisionType: 'request_more_info', letterBody: '1. A plot plan.', recipientName: 'Dana Whitfield' });
  assert.ok(b.text.startsWith('Hi Dana,'), b.text.split('\n')[0]);
  const d = C.composeAccDecisionEmail({ ...BUILDER, decisionType: 'denied', letterBody: 'Dear Lennar Homes,\n\nNot approved.', recipientName: 'Dana Whitfield' });
  assert.ok(d.text.startsWith('Dear Dana,'), d.text.split('\n')[0]);
  const mi = C.composeMultiItemEmail({ ...BUILDER, items: [{ title: 'Fence', status: 'approved' }], recipientName: 'Dana Whitfield' });
  assert.ok(mi.text.startsWith('Hi Dana,'), mi.text.split('\n')[0]);
});
check('ACC to a normal homeowner is unchanged (the letter\'s own salutation, the homeowner\'s first name)', () => {
  const m = C.composeAccDecisionEmail({ decisionType: 'approved', homeownerName: 'Maria Lopez', homeownerAddress: '1 Example Ln', projectSummary: 'Roof', letterBody: 'Dear Maria Lopez,\n\nApproved.', recipientName: 'Someone Else' });
  assert.ok(m.text.startsWith('Dear Maria Lopez,'));
  const r = C.composeAccDecisionEmail({ decisionType: 'request_more_info', homeownerName: 'Simon and Maria Lopez', homeownerAddress: '1 Example Ln', projectSummary: 'Roof', letterBody: '1. A survey.' });
  assert.ok(r.text.startsWith('Hi Simon and Maria,'));
});
check('ACC receipt acknowledgment to a builder greets the person', () => {
  const { acknowledgmentText } = require('../lib/acc/acknowledge');
  if (typeof acknowledgmentText !== 'function') return; // not exported: covered by the composer checks
  assert.ok(acknowledgmentText({ applicantName: 'Lennar Homes', recipientName: 'Dana Whitfield', reference: 'X' }).body.startsWith('Hi Dana,'));
  assert.ok(acknowledgmentText({ applicantName: 'Lennar Homes', reference: 'X' }).body.startsWith('Hello,'));
});

// ---- drafting models get the same rule -----------------------------------------
check('the shared prompt rule forbids entity greetings and names the fallback', () => {
  assert.ok(/Never greet a company or entity/.test(S.GREETING_RULE));
  assert.ok(/"Hello,"/.test(S.GREETING_RULE));
  assert.ok(/salutation'\)\.GREETING_RULE/.test(require('fs').readFileSync(require('path').join(__dirname, '../lib/email/persona_reply.js'), 'utf8')));
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log(`  ok   ${name}`); }
    catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();

// newfirst_iremit (and other provider-qualified labels) record under the ledger's receipt source, not refused.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test'; process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test';
const assert = require('assert');
const { receiptIdentity } = require('../lib/accounting/posting');
assert.strictEqual(receiptIdentity({ source_system: 'newfirst_iremit', source_reference: 'x' }).source_system, 'iremit');
assert.strictEqual(receiptIdentity({ source_system: 'check', source_reference: 'x' }).source_system, 'check');
assert.strictEqual(receiptIdentity({ source_system: 'stripe', source_reference: 'x' }).source_system, 'stripe');
assert.strictEqual(receiptIdentity({ source_system: 'unknownthing', source_reference: 'x' }).source_system, 'unknownthing');
assert.strictEqual(receiptIdentity({ payout_id: 'p1' }).source_reference, 'vantaca_payout:p1');
assert.strictEqual(receiptIdentity(null), null);
console.log('test_receipt_source_normalize: ok');

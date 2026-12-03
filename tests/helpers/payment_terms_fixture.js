// Test fixture: a PUBLISHED Payment Terms row built from the v3 DRAFT text
// (tests/fixtures/payment-terms). Fixture only; nothing here is published.
'use strict';
const fs = require('fs');
const path = require('path');
const T = require('../../lib/payments/terms');

const TEXT = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'payment-terms', 'draft_v3_2026-12-03.txt'), 'utf8');
const p = T.prepareDraft({ version_label: 'test-v3', body: TEXT, esign_consent_text: T.DEFAULT_ESIGN_TEXT });
if (!p.ok) throw new Error(`terms fixture invalid: ${p.error}`);
const PUBLISHED_TERMS = { id: '11111111-2222-4333-8444-555555555555', ...p.draft, status: 'published',
  effective_date: '2026-12-07', published_at: '2026-12-03T00:00:00Z', published_by: 'owner@test' };

module.exports = { TERMS_TEXT: TEXT, PUBLISHED_TERMS, TERMS_ID: PUBLISHED_TERMS.id };

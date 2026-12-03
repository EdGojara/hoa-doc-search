// ============================================================================
// lib/ai/customer_writing_standard.js  (Ed 2026-09-20)
// ----------------------------------------------------------------------------
// ONE shared, channel-neutral customer-facing writing standard for Trusted AI.
// It lives here (not in the voice stack) on purpose: it applies to voice, chat,
// email, board Amanda and Ask CLMA alike, so no non-voice surface should have to
// depend on voice-specific architecture just to obtain writing style.
//
// Two parts, used together:
//   CUSTOMER_WRITING_STANDARD  the instruction, included in customer-facing
//                              system prompts.
//   stripEmDashes(text)        a deterministic backstop applied to customer-facing
//                              OUTPUT, because the model does not reliably obey the
//                              "no em dashes" instruction on its own (same lesson
//                              as CLAUDE.md: when instruction-following fails, add a
//                              check, not another paragraph). It only normalizes
//                              punctuation. It never changes wording, facts,
//                              citations, numbers, or meaning.
// ============================================================================

// ----------------------------------------------------------------------------
// DISCLOSURE DISCIPLINE (Ed Gojara 2026-12-03, permanent, platform-wide)
// ----------------------------------------------------------------------------
// Ed: "Accuracy and transparency do not require us to disclose every internal
// operational detail." The ONE definition for every AI teammate writing to
// someone OUTSIDE Bedrock (homeowners, boards, vendors, banks, title companies,
// partners). Internal mail to Bedrock staff and teammates keeps full detail, so
// the rule names its own scope and is safe to include in a mixed prompt.
//
// Two parts, same shape as the writing standard above:
//   EXTERNAL_DISCLOSURE_STANDARD  the instruction, included in every external
//                                 drafter's prompt (CUSTOMER_WRITING_STANDARD
//                                 carries it; drafters that do not use that
//                                 string include this constant directly).
//   scanExternalDisclosure(text)  a deterministic FLAG for the clearest
//                                 violations (processor pricing, margins and
//                                 internal costs, internal system limitations,
//                                 internal identifiers). It never rewrites:
//                                 a hit holds the draft for a person.
// The client-report content standard (lib/statements/status.js, Ed 2026-12-02)
// is the same principle for printed reports and keeps its own report checks.
// ----------------------------------------------------------------------------
const EXTERNAL_DISCLOSURE_STANDARD = `DISCLOSURE DISCIPLINE (Ed Gojara 2026-12-03). Applies whenever the reader is outside Bedrock: homeowners, boards, vendors, banks, title companies and other outside parties. Mail to Bedrock staff and teammates keeps full detail.
Accuracy and transparency do not require disclosing every internal operational detail.
- Include the disclosures the law requires and the information material to the reader's rights, obligations and decisions.
- Keep internal findings, control weaknesses, development or system issues, accounting investigations and operational procedures out of the message. They stay in Bedrock's internal records.
- Do not volunteer disclaimers, speculative risks, or descriptions of what our systems can or cannot do.
- Do not disclose Bedrock's margins, internal costs, payment processor (Stripe) pricing, or proprietary business processes.
- Do not create obligations, guarantees or commitments beyond what the context shows has been approved.
- When you are unsure whether something should be disclosed, leave it out; a person reviews that decision.
- This never permits hiding material information, misstating facts, or leaving out a required disclosure. Required statutory wording is used exactly as given.`;

const CUSTOMER_WRITING_STANDARD =
  'Write naturally and conversationally. Do not use em dashes. Use normal '
  + 'punctuation such as commas, periods, colons, and parentheses. Avoid '
  + 'repetitive AI-style constructions, unnecessarily formal language, excessive '
  + 'structure, and other patterns that make responses sound machine-generated.'
  + '\n\n' + EXTERNAL_DISCLOSURE_STANDARD;

// The clearest violations, read deterministically from an EXTERNAL draft. Kept narrow on
// purpose (false positives cost a person's review): "developer" (the declarant), "bug" (pest
// control), "under development" (land) and a homeowner's own payment service fee are NOT flagged.
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const DISCLOSURE_FLAGS = [
  // payment processor pricing: what Stripe charges Bedrock or the association
  // ("Stripe" capitalized only: a parking-lot stripe is not the processor; "through Stripe at no cost" is not pricing)
  { code: 'processor_pricing', re: /\b(?:Stripe|STRIPE)(?:'s)?\s+(?:(?!no\b|without\b|free\b|at\b|with\b)[a-z]+\s+){0,2}?(?:fees?|pricing|rates?|costs?|cut)\b/ },
  { code: 'processor_pricing', re: /\b(?:Stripe|[Oo]ur (?:payment )?processor|[Tt]he (?:payment )?processor)\s+(?:charges|takes|keeps|bills)\s+(?:us|Bedrock|the [Aa]ssociation|\d|a\s+(?:fee|percent|percentage|cut))/ },
  { code: 'processor_pricing', re: /\b(?:[Ww]e|Bedrock)\s+(?:pay|are charged|get charged)\s+(?:Stripe|the processor|our processor)\b/ },
  // Bedrock's margins and internal cost structure
  { code: 'margin_or_internal_cost', re: /\b(?:our|bedrock'?s|profit|gross|net|operating)\s+(?:profit\s+)?margins?\b/i },
  { code: 'margin_or_internal_cost', re: /\b(?:our|bedrock'?s)\s+(?:internal\s+)?(?:cost structure|markup|mark-up|wholesale cost|cost basis)\b/i },
  { code: 'margin_or_internal_cost', re: /\b(?:it|this|that)\s+costs\s+(?:us|bedrock)\b/i },
  // internal system limitations and development work
  { code: 'system_limitation', re: /\b(?:our|bedrock'?s|trusted'?s?)\s+(?:own\s+)?(?:system|software|platform|portal|database|accounting system|app)\s+(?:can(?:no|')t|cannot|doesn'?t|does not|isn'?t able|is not able|won'?t|is unable|has a (?:bug|limitation|glitch))/i },
  { code: 'system_limitation', re: /\b(?:software|system|portal|platform|website)\s+(?:bug|glitch|defect|limitation|outage)s?\b/i },
  { code: 'system_limitation', re: /\b(?:a|the|this|known)\s+bug\s+(?:in|with|on|that|which|where|caused|causing|affecting|prevent\w*)\s+(?:our|the|trusted|it)\b/i },
  { code: 'system_limitation', re: /\bglitch(?:es)?\b/i },
  { code: 'system_limitation', re: /\b(?:feature|tool|functionality|module|integration|automation|portal|system|software)\b[^.\n]{0,30}?\b(?:(?:is|isn'?t|is not|has not been|hasn'?t been)\s+(?:yet\s+)?built|not (?:yet )?built|not built yet|(?:under|in) development|being (?:built|developed))\b/i },
  { code: 'system_limitation', re: /\bwe\s+(?:haven'?t|have not|are still|'re still)\s+(?:yet\s+)?(?:built|building|developing|coded|coding|automated)\b/i },
  { code: 'system_limitation', re: /\b(?:our|the)\s+(?:development|dev|engineering)\s+team\b/i },
  // internal identifiers: record UUIDs, migrations, pull requests, database tables
  { code: 'internal_id', re: UUID_RE },
  { code: 'internal_id', re: /\b(?:migration|mig)\s+#?\d{3,4}\b|\b(?:PR|pull request)\s+#\d+\b/i },
  { code: 'internal_id', re: /\b(?:outbound_email_drafts|audit_events|work_objectives|delegated_authorities|email_messages|journal_entries|[a-z]+_(?:id|uuid))\b/ },
];
const DISCLOSURE_LABELS = {
  processor_pricing: 'payment processor (Stripe) pricing',
  margin_or_internal_cost: "Bedrock's margins or internal costs",
  system_limitation: 'an internal system limitation or development detail',
  internal_id: 'an internal identifier',
};

/**
 * PURE: the clearest disclosure-discipline violations in an EXTERNAL draft.
 * -> [{ code, text, label }] (one per code, first match); [] = nothing to review.
 * Flags only; the caller holds the draft for a person. Never rewrites.
 */
function scanExternalDisclosure(text) {
  const t = String(text || '');
  const seen = new Map();
  for (const { code, re } of DISCLOSURE_FLAGS) {
    if (seen.has(code)) continue;
    const m = t.match(re);
    if (m) seen.set(code, { code, text: m[0], label: DISCLOSURE_LABELS[code] });
  }
  return [...seen.values()];
}

// Replace em dashes (and en dashes used as punctuation) with natural punctuation.
// Deterministic and content-preserving: only dash characters and adjacent
// whitespace are touched.
function stripEmDashes(text) {
  if (text == null) return text;
  let s = String(text);
  // Em dash (U+2014) and horizontal bar (U+2015) acting as a clause break -> comma.
  s = s.replace(/\s*[—―]\s*/g, ', ');
  // En dash (U+2013) used as punctuation between spaces -> comma; tight en dash
  // (number ranges, "5–10") -> hyphen so ranges stay readable.
  s = s.replace(/\s+–\s+/g, ', ').replace(/–/g, '-');
  // Tidy artifacts the replacement can create.
  s = s.replace(/,\s*,/g, ',').replace(/\s+([.,;:!?])/g, '$1');
  return s;
}

module.exports = { CUSTOMER_WRITING_STANDARD, EXTERNAL_DISCLOSURE_STANDARD, scanExternalDisclosure, DISCLOSURE_FLAGS, stripEmDashes };

// ============================================================================
// lib/accounting/kat_answer.js  (Ed 2026-11-28)
// ----------------------------------------------------------------------------
// Kat answering an accounting question = the AI team's shared answer engine
// (lib/team/answer_engine.js) as the Kat persona (lib/team/capabilities.js: the
// books, bank activity and pre-conversion history, statements, receivables,
// payables, bank rec standing). Kept as a name so callers read naturally; there is
// no Kat-specific loop.
// ============================================================================
const Engine = require('../team/answer_engine');

/** -> { ok, answer, evidence[], resolved, needs[], handoffs[], proposed_actions[], ... } */
function answerQuestion(opts = {}) { return Engine.answer({ ...opts, persona: 'kat' }); }

module.exports = { answerQuestion };

// ============================================================================
// lib/accounting/kat_reply.js  (Ed 2026-07-19)
// ----------------------------------------------------------------------------
// Katherine "Kat" Reed — the Accounting Manager's inbound handler. A manager
// (or Ed) emails kat@ ("Kat, where do the Lakes of Pine Forest books stand?"
// or "reconcile / close Waterview for the month") -> Kat identifies the
// community, runs the reconciliation dashboard over live trustEd data (TB
// balance, AR subledger tie, bank rec, budget), and drafts a REPLY-FIRST
// status: here's what's clean, here are the exceptions. Reply-first keeps a
// human in the loop; the draft is queued for review like every other agent
// (outbound stays manual). Kat REPORTS and RECOMMENDS — she never posts,
// forgives a balance, or moves money; every dollar change is a human decision.
// ============================================================================
const { reconciliationStatus, money } = require('./reconciliation_status');

// A books-STATUS request (where the books stand, reconcile, close, tie out) gets the deterministic
// reconciliation report below, zero model calls. Every other question to Kat (Ed 2026-11-28) is
// answered from the records by the shared answer engine as Kat (lib/team/inbox_answer).
const REC_STATUS = /\b(reconcil\w*|close (?:the |out )?(?:books|month|period)|month[-\s]?end|tie[-\s]?out|trial balance|where (?:do|does|are|is)\b.{0,60}\b(?:books?|stand)|books? (?:clean|status|stand))\b/i;
// Work that merely MENTIONS reconciliations ("identify and apply the receipts, complete the reconciliations, confirm the
// entry ids") is work for Kat's engine, never the books-status report (Ed 2026-12-03: four hand-offs got a status dump).
const WORK_ASK = /\b(apply|post|identify|import|investigate|correct|record|clear|refresh|reverse|verify|confirm (?:here|in this thread|with)|find where)\b/i;
function isRecStatusRequest(text) { const t = String(text || ''); return REC_STATUS.test(t) && !WORK_ASK.test(t); }

const ACCT_INTENT = /\b(reconcil\w*|close|month[-\s]?end|tie[-\s]?out|trial balance|balance sheet|financ|budget|books?|statement|aging|subledger|where.*stand)\b/i;

function katSignoff() {
  return '\n\nReply and I\'ll go deeper on any line, or loop in the team if you want a person on it.';
}

async function matchCommunity(text, supabase) {
  const { data: comms } = await supabase.from('communities').select('id, name');
  const low = String(text || '').toLowerCase();
  const sorted = (comms || []).slice().sort((a, b) => b.name.length - a.name.length);   // longest first
  for (const c of sorted) { const n = String(c.name || '').toLowerCase(); if (n && low.includes(n)) return c; }
  for (const c of sorted) {
    const toks = String(c.name || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2 && !['the', 'of', 'at', 'and', 'lakes', 'estates'].includes(w));
    if (toks.length >= 1 && toks.every((t) => low.includes(t))) return c;
  }
  return null;
}

function statusLine(label, ok, detail) {
  return `  ${ok ? '✓' : '⚠'} ${label}${detail ? ` — ${detail}` : ''}`;
}

async function draftKatReply({ email, supabase, deps = {} }) {
  // A question from an authorized Bedrock person that is not a books-status request: Kat answers
  // it from the records (the AI team's shared answer engine). Her drafts stay drafts for review.
  const asked = require('../community/amanda_staff_assist').requestTextFrom(email);
  const IA = require('../team/inbox_answer');
  if (!isRecStatusRequest(asked) && IA.isEngineMail(email, asked, 'kat')) {
    const d = await IA.answerInbound({ supabase, persona: 'kat', email, text: asked, deps });
    if (d) return { ...d, careful: true };
  }
  const text = [email.subject, email.body, email.body_preview].filter(Boolean).join('\n');
  const senderName = require('../email/salutation').firstKnownName([email.sender_name]) || 'there';
  const isAccounting = ACCT_INTENT.test(text);
  const community = await matchCommunity(text, supabase);

  // Not an accounting request and no community named -> let the generic path handle it.
  // Only produce the reconciliation report on genuine accounting INTENT — asking
  // where the books stand, to reconcile, close, tie out, etc. Merely NAMING a
  // community is not that: Celina's "the correct total to draft is $6,182.20"
  // mentions Waterview but is a specific correction, and the old `|| community`
  // condition fired a full books-status dump that ignored what she wrote (Ed
  // 2026-09-09). No accounting intent -> hand it to the general drafter, which
  // reads the message and answers the actual ask.
  if (!isAccounting) return { draftable: false };

  if (!community) {
    return {
      draftable: true, careful: true,
      subject: `Re: ${email.subject || 'accounting'}`,
      body: `Hi ${senderName},\n\nHappy to pull that together — which community should I run the numbers for? Once I know, I'll tie out the GL, AR, bank rec, and budget and send you where it stands.${katSignoff()}`,
      review_hint: 'Kat: accounting request, community not identified',
    };
  }

  let st;
  try { st = await reconciliationStatus(supabase, community.id); }
  catch (e) {
    return { draftable: true, careful: true, subject: `Re: ${email.subject || community.name}`,
      body: `Hi ${senderName},\n\nI started reconciling ${community.name} and hit a problem I don't want to report around, so I've flagged it for the team rather than send you numbers I'm not sure of.${katSignoff()}` };
  }

  const lines = [
    statusLine('Trial balance', st.tb.ok, st.tb.ok ? `balances (${money(st.tb.debits)})` : `OUT by ${money(st.tb.diff)}`),
    // Unconverted community: the tie-out isn't run, so say "not checked" (never ✓, never "off").
    st.ar.state === 'not_ready'
      ? `  – AR subledger: not checked yet, the ledger conversion isn't posted`
      : statusLine('AR subledger', st.ar.ok, st.ar.ok ? `ties to GL (${money(st.ar.subledger)})` : (st.ar.diff == null ? 'tie-out failed to run' : `off ${money(st.ar.diff)} vs GL`)),
    statusLine('Bank reconciliation', st.bank.ok, st.bank.ok ? `all accounts reconciled${st.bank.through ? ` through ${st.bank.through}` : ''}` : (st.bank.accounts.length ? 'incomplete' : 'none on file')),
    statusLine('Budget', st.budget.ok, st.budget.ok ? `FY${st.budget.fiscal_year} loaded (${st.budget.lines} lines)` : `no FY${st.budget.fiscal_year} budget`),
  ].join('\n');

  const body = `Hi ${senderName},\n\n`
    + `Here's where ${community.name}'s books stand:\n\n${lines}\n\n`
    + (st.all_clean
      ? `Everything ties — the books are clean and ready to close.\n`
      : (st.exceptions.length ? `Open items to clear before close:\n${st.exceptions.map((x) => `  • ${x}`).join('\n')}\n` : '')
        + ((st.notes || []).length ? `${st.exceptions.length ? '\n' : ''}Not checked yet:\n${st.notes.map((x) => `  • ${x}`).join('\n')}\n` : ''))
    + `\nWant me to go deeper on any of these, or draft the close package?`
    + katSignoff();

  return {
    draftable: true, careful: true,
    subject: `${community.name} — books ${st.all_clean ? 'clean' : (st.exceptions.length ? `${st.exceptions.length} open item${st.exceptions.length === 1 ? '' : 's'}` : 'not fully checked')}`,
    body,
    review_hint: `Kat reconciliation: ${st.all_clean ? 'CLEAN' : `${st.exceptions.length} exception(s), ${(st.notes || []).length} not checked`}`,
  };
}

module.exports = { draftKatReply, isRecStatusRequest };

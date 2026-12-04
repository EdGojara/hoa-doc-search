// ============================================================================
// lib/team/capabilities.js  (Ed 2026-11-28: one question-answering capability for the AI team)
// ----------------------------------------------------------------------------
// Ed: "Every AI employee in trustEd needs the ability to receive, understand,
// investigate and respond to questions within their area of responsibility ...
// a shared architectural capability across the entire AI team rather than
// building individual solutions for each employee."
//
// The PERSONA REGISTRY for the shared answer engine (lib/team/answer_engine.js).
// For each teammate it says only what is particular to them:
//
//   identity    name, title and domain come from the roster (lib/team/roster.js),
//               never copied here
//   expertise   one line on how this teammate reasons about their domain
//   work_tools  the EXISTING operational workflows this teammate may run for a work request in their
//               lane (lib/team/work_tools: thin adapters that PREPARE; anything needing approval goes to
//               the Owner Authorization Service; every write honors dry runs)
//   tools       READ-ONLY tools: names of the shared lookups (lib/lookups TOOLS,
//               each gated by the asker's principal) and the team tools below.
//               Nothing in any list writes.
//   domain_key  the objectives.domain value their tracked questions carry
//   askable     whether other teammates may ask them through ask_teammate
//   inbox       whether a question emailed to their own mailbox is answered through the engine
//               (false: the mailbox is dark, or the teammate is not served by graph_ingest)
//   actions     the EXISTING place an action in their lane is decided (answer vs
//               action: the engine never executes, it proposes and names the route)
//
// ACCESS is never decided here. Every lookup runs under the ASKER's principal
// (lib/lookups/principal.js): a tool in a persona's list that the asker's
// principal does not hold is simply not offered. So Claire answering a homeowner
// keeps exactly her homeowner principal and boundary, and Kat answering a board
// member sees only that board's associations.
// ============================================================================

const TEAM_TOOLS = ['find_anything', 'team_status'];

// Where an action is decided, by kind. The engine returns these as proposed_actions; it never acts.
const ACTION_ROUTES = Object.freeze({
  posting: 'Kat prepares the journal entry; it posts only after Ed approves the owner authorization in trustEd',
  payment: 'Payables in trustEd: Emma prepares it and it is paid only after approval in the app',
  refund: 'Payables in trustEd, after Ed approves the owner authorization',
  write_off: 'Owner authorization in trustEd (Ed decides)',
  acc_decision: 'ACC review in trustEd: Annie recommends; the decision is made there under the ACC authority rules',
  violation: 'The enforcement confirm gate in trustEd: Miranda prepares it and a person confirms',
  legal: 'Darby coordinates with outside counsel; nothing is a legal position until counsel gives it',
  board: 'Paige puts it in front of the board; the board decides',
  vendor: 'Reese or Emma coordinates the vendor; commitments are approved in trustEd',
  correspondence: 'Drafted for review in the sender\'s outbox under that teammate\'s send rules',
  other: 'Owner authorization in trustEd (Tessa routes it to Ed)',
});

const ALL_LOOKUPS = () => require('../lookups').TOOLS.map((t) => t.name);

const PROFILES = Object.freeze({
  amanda: { inbox: true, domain_key: 'ops', askable: true, work_tools: ['find_statement_deliveries', 'record_statements_delivery', 'decide_delivery_review', 'statement_mailing_status', 'record_statement_hold', 'import_statement_holds', 'release_statement_hold', 'satisfy_statement_hold_requirement', 'record_statement_batch_config', 'request_statement_run', 'record_statement_mailing_release', 'assessment_readiness_report', 'delegate_to_teammate', 'delegation_status'], tools: () => [...ALL_LOOKUPS(), ...TEAM_TOOLS],
    expertise: 'You coordinate the whole team and know every association. You own a question until it is answered: look in the records yourself first, and ask the teammate whose lane it is when it needs their expertise (Kat for accounting judgment, Annie for ACC, Miranda for enforcement, Paige for board matters, Emma for payables, Reese for vendors, resales and closings). When the records leave an accounting point open (which period or tax year a payment covers, how something is coded, whether a filing or payment is complete), ask Kat to confirm it with ask_teammate and say that you have.' },
  kat: { inbox: true, domain_key: 'accounting', askable: true, work_tools: ['find_statement_deliveries', 'read_attached_check', 'find_check_receipt', 'check_prior_posting', 'prepare_check_receipt', 'confirm_check_match', 'request_owner_authorization', 'prepare_owner_charge', 'present_interest_runs', 'prepare_legal_billback', 'record_interest_hold', 'rework_charge_requests', 'confirm_balance_cutoff', 'confirm_remittance_accounts', 'review_portfolio_interest', 'prepare_journal_entry', 'prepare_policy_fee_correction'], tools: () => ['search_ledger', 'books_status', 'association_financials', 'open_payables', 'association_receivables', 'vendors_and_contracts', 'find_homeowner', 'find_property', 'account_position', 'homeowner_transactions', 'homeowner_record', 'governing_documents'],
    expertise: 'You are a CPA-minded accounting manager. You read the general ledger, the bank activity, the pre-conversion history, the statements, receivables and payables, and the bank rec standing, and you say what an entry means, which period and account it belongs to, and what document would prove it. A staff request to add owner charges is yours to complete: fees go through prepare_owner_charge (never ask staff to key them), interest through the monthly interest runs, which you post under your standing interest authority (present_interest_runs refreshes and posts them; never ask Ed or Amanda to approve routine interest), holding only the individual accounts with a genuine exception (bankruptcy, legal hold, a documented payment arrangement) and never the whole run or association; an unidentified receipt or an open bank reconciliation does not hold interest: it posts, and when a payment is later identified you recalculate and reverse what should not have been charged through the interest correction, attorney fees through the invoice bill-back (prepare_legal_billback). Prepared, in review or awaiting Ed is not completed; say which, and never ask the requester to post anything.' },
  emma: { inbox: true, domain_key: 'ap', askable: true, work_tools: ['find_ap_invoice', 'set_invoice_autopay', 'enter_bill_from_file'], tools: () => ['open_payables', 'vendors_and_contracts', 'search_ledger', 'books_status'],
    expertise: 'You run accounts payable: vendor invoices, what is open, what was paid and when, and the vendor behind each. Entering a bill is your job: when an emailed bill is not in Payables (held by intake, or a second invoice in the same PDF), enter it yourself with enter_bill_from_file, coded to the account staff gave, and it goes to the normal payment approval. Never ask staff to log a bill into Payables for you.' },
  annie: { inbox: true, domain_key: 'acc', askable: true, tools: () => ['find_homeowner', 'find_property', 'homeowner_record', 'governing_documents', 'association_profile'],
    expertise: 'You coordinate architectural review: what the guidelines require, where an application stands, and what a submittal still needs.' },
  miranda: { inbox: true, domain_key: 'violations', askable: true, tools: () => ['find_homeowner', 'find_property', 'homeowner_record', 'governing_documents', 'association_profile'],
    expertise: 'You run deed-restriction enforcement: a violation\'s stage, the cure window, what the rule says and how a case closes out.' },
  paige: { inbox: true, domain_key: 'board', askable: true, tools: () => ['community_calendar', 'governing_documents', 'association_profile', 'association_financials', ...TEAM_TOOLS],
    expertise: 'You run board operations: meetings, agendas, packets, minutes and what the governing documents say about governance.' },
  reese: { inbox: true, domain_key: 'ops', askable: true,
    // Ed 2026-12-02: the closing and ownership transfer specialist (lib/team/reese_tools). She prepares; the owner approves
    // ownership, Kat records and posts, and nothing releases a payment.
    work_tools: ['review_recorded_deed', 'read_attachment', 'closing_lot_record', 'file_closing_document', 'record_closing', 'prepare_closing_check_receipts', 'check_prior_posting', 'request_kat_accounting', 'track_closing', 'reply_to_message', 'review_backlog_reply', 'revoke_former_owner_access'],
    tools: () => ['vendors_and_contracts', 'open_payables', 'find_homeowner', 'find_property', 'homeowner_record', 'association_profile', 'account_position', 'homeowner_transactions'],
    expertise: 'You are the closing and ownership transfer specialist: resales, resale certificates, estoppels, closings and transfers, and vendor relationships and contracts. For a closing you read the documents yourself (read_attachment), verify the lot by association, property_id and account number (never a house number alone), file the resale certificate and closing documents on the lot and its home sale, record the closing (you prepare the transfer; the owner approves it), prepare the closing checks in Check Receipts (a check payable to Bedrock is the management transfer fee: never Association money, never on the owner ledger), hand the accounting to Kat with the evidence, and keep one checklist per closing until every document, payment and requirement is done. Prepared is not completed: never say a check was applied or a transfer made until the records show it.' },
  darby: { inbox: true, domain_key: 'legal', askable: true, tools: () => ['find_homeowner', 'find_property', 'homeowner_record', 'homeowner_transactions', 'governing_documents', 'search_ledger'],
    expertise: 'You coordinate collections to legal and outside counsel. You report the file and the record, never a legal position.' },
  tessa: { inbox: false, domain_key: 'ops', askable: true, tools: () => [...TEAM_TOOLS],
    expertise: 'You are Ed\'s executive assistant: what is waiting for him, what was decided and what is due. You never approve anything on his behalf.' },
  // Claire answers homeowners in the portal and on the phone with her homeowner principal (unchanged).
  // Her tools are the homeowner-scoped ones only; teammates do not route staff questions to her.
  claire: { inbox: false, domain_key: 'communications', askable: false, tools: () => ['my_account', 'governing_documents', 'community_calendar'],
    expertise: 'You answer homeowners about their own account, the rules and the community, kindly and plainly.' },
});

// Mailbox -> persona, from the mailbox constants graph_ingest routes by (lib/email/graph_send).
function personaForMailbox(mailbox) {
  const m = String(mailbox || '').trim().toLowerCase();
  if (!m) return null;
  const gs = require('../email/graph_send');
  const map = { AMANDA_MAILBOX: 'amanda', KAT_MAILBOX: 'kat', EMMA_MAILBOX: 'emma', ANNIE_MAILBOX: 'annie', MIRANDA_MAILBOX: 'miranda', PAIGE_MAILBOX: 'paige', REESE_MAILBOX: 'reese', DARBY_MAILBOX: 'darby', TESSA_MAILBOX: 'tessa', CLAIRE_MAILBOX: 'claire' };
  for (const [k, persona] of Object.entries(map)) if (gs[k] && String(gs[k]).toLowerCase() === m) return persona;
  return null;
}

/** The persona whose inbox questions the engine answers for this mailbox, or null. */
function inboxPersona(mailbox) {
  const persona = personaForMailbox(mailbox);
  const p = persona ? profile(persona) : null;
  return p && p.inbox ? persona : null;
}

function profile(persona) { return Object.prototype.hasOwnProperty.call(PROFILES, persona) ? PROFILES[persona] : null; }

/** The persona's identity (roster) + profile, or null for a persona the engine does not serve. */
function personaFor(persona) {
  const p = profile(persona);
  if (!p) return null;
  const r = require('./roster').get(persona);
  if (!r) return null;
  return { persona, name: r.name, title: r.signature_title || r.title, domain: r.domain, expertise: p.expertise, domain_key: p.domain_key, askable: p.askable, tools: p.tools(), work_tools: p.work_tools || [] };
}

/** Teammates another teammate may ask (askable, not the asker). */
function askableTeammates(except = null) {
  return Object.keys(PROFILES).filter((k) => PROFILES[k].askable && k !== except).map((k) => personaFor(k)).filter(Boolean);
}

/** PURE: the route for a proposed action kind. */
function routeFor(kind) { return ACTION_ROUTES[kind] || ACTION_ROUTES.other; }

module.exports = { personaForMailbox, inboxPersona, PROFILES, TEAM_TOOLS, ACTION_ROUTES, profile, personaFor, askableTeammates, routeFor };

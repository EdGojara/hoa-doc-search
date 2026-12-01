// ============================================================================
// lib/email/mailboxes.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// The platform's own mailbox identities: every role constant and the canonical
// ingest list. Moved verbatim out of lib/email/graph_send.js (which re-exports
// them unchanged) so lib/email/mailbox_guard.js can derive its default
// allow-list from them without loading the whole send module.
// ============================================================================
const CLAIRE_MAILBOX = process.env.CLAIRE_MAILBOX || 'claire@bedrocktx.com';
const EMMA_MAILBOX = process.env.EMMA_MAILBOX || 'emma@bedrocktx.com';
const TESSA_MAILBOX = process.env.TESSA_MAILBOX || 'tessa@bedrocktx.com';   // Ed's EA
const ED_MAILBOX = process.env.ED_MAILBOX || 'egojara@bedrocktx.com';        // Ed himself (ghostwritten sends)
const ANNIE_MAILBOX = process.env.ANNIE_MAILBOX || 'annie@bedrocktx.com';    // ACC/ARC specialist (Annie Reeves)
const MIRANDA_MAILBOX = process.env.MIRANDA_MAILBOX || 'miranda@bedrocktx.com'; // DRV specialist (Miranda Pierce)
const PAIGE_MAILBOX = process.env.PAIGE_MAILBOX || 'paige@bedrocktx.com';     // Board operations (Paige Chandler)
const REESE_MAILBOX = process.env.REESE_MAILBOX || 'reese@bedrocktx.com';     // Resale / estoppels / closings / transfers (Reese Calloway)
const KAT_MAILBOX = process.env.KAT_MAILBOX || 'kat@bedrocktx.com';           // Accounting Manager — close/reconciliation/financials, over Emma (Katherine "Kat" Reed)
const DARBY_MAILBOX = process.env.DARBY_MAILBOX || 'darby@bedrocktx.com';     // Legal & Collections Coordinator — paralegal / counsel liaison (Darby Woods)
const PHOEBE_MAILBOX = process.env.PHOEBE_MAILBOX || 'phoebe@bedrocktx.com';  // Community Engagement Coordinator — resident submissions / newsletter (Phoebe Hart)
// Internal Bedrock-ops team (company-facing, not community-facing). Dark today.
const MAGGIE_MAILBOX = process.env.MAGGIE_MAILBOX || 'maggie@bedrocktx.com';  // Director of Growth & Community Relations (Maggie Sullivan)
const VIVIAN_MAILBOX = process.env.VIVIAN_MAILBOX || 'vivian@bedrocktx.com';  // Human Resources Director (Vivian Hale)
// TWO ADDRESSES, ON PURPOSE (verified against Graph 2026-08-19).
//   amanda@bedrocktx.com          — the ALIAS. What people write to, what her
//                                    signature shows. Mail to it routes fine.
//   amandaalbright@bedrocktx.com  — the mailbox IDENTITY. Graph resolves users
//                                    by UPN / primary SMTP, never by alias, so
//                                    /users/amanda@... returns 404 ErrorInvalidUser
//                                    while /users/amandaalbright@... returns a real
//                                    result. This constant feeds Graph, so it must
//                                    be the identity.
// Do not "tidy" these into one. The 404 on the alias looks exactly like a
// missing mailbox and sent me chasing a mailbox that had existed all along.
const AMANDA_MAILBOX = process.env.AMANDA_MAILBOX || 'amandaalbright@bedrocktx.com';  // Senior Community Manager — escalation tier for tough/cross-domain issues (Amanda Albright)
// Language front office — same lane as Claire, in another language (Ed 2026-09-13
// created these mailboxes in M365). Body drafts in English for review and
// translates to the resident's language at send (lib/email/translate.js).
const ISABELLA_MAILBOX = process.env.ISABELLA_MAILBOX || 'isabella@bedrocktx.com'; // Front office (Español) — Isabella Reyes
const MEI_MAILBOX = process.env.MEI_MAILBOX || 'mei@bedrocktx.com';                 // Front office (中文) — Mei Chen
const PRIYA_MAILBOX = process.env.PRIYA_MAILBOX || 'priya@bedrocktx.com';           // Front office (हिन्दी) — Priya Sharma
const BILLING_MAILBOX = process.env.BILLING_MAILBOX || 'billing@bedrocktx.com'; // staff -> Tessa billing-item intake (Tessa processes)

// ---------------------------------------------------------------------------
// THE canonical "pull every AI inbox" list (Ed 2026-09-07: "make sure this is
// the case for all the emails"). The /pull endpoint used to hand-list mailboxes
// and had silently dropped darby@ and phoebe@ — so a reply to those inboxes was
// never ingested and never owned by anyone (the exact way Noreen's reply to
// Claire went missing). This is the ONE list every ingest path pulls, so adding
// a teammate's mailbox is a one-line change here, not a scavenger hunt across
// endpoints. Uses the Graph IDENTITY address (amandaalbright@, not the alias).
// Excludes tessa@ (Ed's owner-only EA, ingested on her own gated surface) and
// the dark internal-ops boxes (maggie@/vivian@). info@ is the shared front door.
const TEAM_INGEST_MAILBOXES = [
  'info@bedrocktx.com',
  'welcome@bedrocktx.com', // Public website and general inquiries; routes through existing front-door triage.
  CLAIRE_MAILBOX, EMMA_MAILBOX, KAT_MAILBOX, ANNIE_MAILBOX, MIRANDA_MAILBOX,
  AMANDA_MAILBOX, REESE_MAILBOX, DARBY_MAILBOX, PAIGE_MAILBOX, PHOEBE_MAILBOX,
  // Language front office (Ed 2026-09-13). Mail here is owned by the persona at
  // that mailbox (personaFor in email_triage.js).
  ISABELLA_MAILBOX, MEI_MAILBOX, PRIYA_MAILBOX,
  // Functional inbox addresses that exist in M365 (verified via Graph 2026-09-07).
  // Mail here routes to the owning specialist by FUNCTIONAL_INBOX in persona.js:
  // violations@ -> Miranda, accounting@ -> Kat, jobs@ -> Vivian (HR). (acc@/
  // builders@/arc@ don't exist — ACC mail routes to Annie by classification.)
  'violations@bedrocktx.com', 'accounting@bedrocktx.com', 'jobs@bedrocktx.com',
  // Internal-ops teammates' own inboxes (HR + Growth). (Ed 2026-09-07.)
  VIVIAN_MAILBOX, MAGGIE_MAILBOX,
];

module.exports = { CLAIRE_MAILBOX, EMMA_MAILBOX, TESSA_MAILBOX, ED_MAILBOX, ANNIE_MAILBOX, MIRANDA_MAILBOX, PAIGE_MAILBOX, REESE_MAILBOX, KAT_MAILBOX, DARBY_MAILBOX, PHOEBE_MAILBOX, MAGGIE_MAILBOX, VIVIAN_MAILBOX, AMANDA_MAILBOX, ISABELLA_MAILBOX, MEI_MAILBOX, PRIYA_MAILBOX, BILLING_MAILBOX, TEAM_INGEST_MAILBOXES };

// ============================================================================
// lib/ap/line_rules.js  (Ed 2026-10-14: split Bedrock invoices by the contract)
// ----------------------------------------------------------------------------
// A contract-driven coding rule for a vendor's invoice LINES at one community
// (vendor_line_rules, migration 527): "Onsite Staff (4 days week)" -> 5855 Clubhouse
// Office Staffing, "Monthly Management Fee" -> 5810, "Website and homeowner/board
// Portals" -> 5030. A rule codes the line deterministically and BEFORE history-based
// classification: Canyon Gate's October onsite-staff line was coded to 5810 because a
// September reclass had taught the history that account. A rule names the clause it
// rests on, so the coding is auditable.
//
// One line matching rules for two different accounts is ambiguous: no rule applies and
// the line falls through to the classifier, flagged for review.
// ============================================================================

function compile(pattern) { try { return new RegExp(pattern, 'i'); } catch (_) { return null; } }

/** PURE. The rule for one line, or null (none, or ambiguous). */
function ruleForLine(rules, description) {
  const text = String(description || '');
  const hits = (rules || []).filter((r) => { const re = compile(r.pattern); return re && re.test(text); });
  const accounts = new Set(hits.map((r) => r.gl_account_id));
  if (accounts.size !== 1) return hits.length ? { ambiguous: true, hits } : null;
  return hits[0];
}

async function loadRules(supabase, { communityId, vendorId }) {
  if (!supabase || !communityId || !vendorId) return [];
  const { data, error } = await supabase.from('vendor_line_rules')
    .select('id, pattern, gl_account_id, basis, chart_of_accounts:gl_account_id(account_number, account_name)')
    .eq('community_id', communityId).eq('vendor_id', vendorId).eq('is_active', true).limit(200);
  if (error) {
    // Before migration 527 the table does not exist: no rules, never a failed intake.
    if (!/vendor_line_rules/.test(error.message || '')) console.warn('[line_rules] load failed:', error.message, { communityId, vendorId });
    return [];
  }
  return data || [];
}

// ============================================================================
// Built-in rules for the management company's own ACTIVITY lines (Ed 2026-11-29).
// ----------------------------------------------------------------------------
// A Bedrock activity invoice bills reimbursables and owner charges from the
// contract rate card (contract_reimbursables / contract_owner_charges): ARC
// application fees, certified letters, copies, postage, NSF and payment-plan
// fees, electronic voting, notice mailings. No contract line rule covered them,
// so a whole activity bill fell back to the management-fee account. These rules
// code each line by its rate-card CATEGORY (or, without one, its description) to
// an account ROLE, and the role resolves to the association's own account BY
// NAME in its chart, never by number. They reproduce how earlier months were
// coded by hand:
//   owner fee clearing  owner charges the association recovers from the owner:
//                       certified letters where the community charges the owner
//                       (communities.certified_fee_autopost, migration 394), ARC
//                       fees where the owner pays (acc_fee_payer 'homeowner',
//                       migration 331), NSF and payment-plan fees. Dr Accrued
//                       Liability, the pass-through clearing the owner charge
//                       credited (lib/accounting/account_2300_rec settles it).
//   ACC review          ARC fees the association pays: Administrative Expenses
//                       (as hand-coded), else an ACC/architectural review account
//   legal notice        certified letters the association pays, notice mailings:
//                       Administrative Notices, else a legal-notice account
//   copies              Printing & Copying, else Office Supplies
//   postage             Postage
//   electronic voting   an election/voting account, else Meeting Expense
// A community contract rule (vendor_line_rules) still wins over these. A line no
// rule covers, or a role the association's chart has no account for (or two),
// is never guessed: the caller fails closed into review.
// ============================================================================
const ACTIVITY_ROLES = [
  { role: 'acc_review', cat: /(^|_)(arc|acc)(_|$)|architectural/, rx: /\b(arc|acc)\b|architectural/i },
  { role: 'certified_letter', cat: /certified/, rx: /certified/i },
  { role: 'owner_fee', cat: /^(nsf_charge|insufficient_check_charge|returned_check[a-z_]*|payment_plan_fee)$/, rx: /insufficient (check|funds)|\bnsf\b|returned (check|payment)|payment plan/i },
  { role: 'postage', cat: /postage/, rx: /postage/i },
  { role: 'copies', cat: /cop(y|ies)|printing/, rx: /\bcop(y|ies)\b|printing/i },
  { role: 'electronic_voting', cat: /voting|election/, rx: /electronic voting|e-?voting|election/i },
  { role: 'notice_mailing', cat: /annual_statement|notice_mailing|community_mailings/, rx: /annual statement|notice mailings?/i },
];

// Account targets per account role: name patterns in order of preference, within an account type.
const ROLE_ACCOUNTS = {
  owner_fee_clearing: [{ type: 'liability', names: [/^accrued liabilit(y|ies)$/i] }],
  acc_review: [{ type: 'expense', names: [/^admini?strative expenses?$/i, /\b(acc|arc)\b.*review|architectural/i] }],
  legal_notice: [{ type: 'expense', names: [/^admini?strative notices?$/i, /legal notices?/i] }],
  copies: [{ type: 'expense', names: [/printing|copies|copying/i, /^office supplies$/i] }],
  postage: [{ type: 'expense', names: [/^postage\b/i] }],
  electronic_voting: [{ type: 'expense', names: [/election|voting/i, /^meeting expenses?$/i] }],
};

/** PURE. The activity role of one Bedrock invoice line, or null. Category first, then description. */
function activityRoleForLine({ category, description } = {}) {
  const cat = String(category || '').toLowerCase();
  const hit = (cat && ACTIVITY_ROLES.find((r) => r.cat.test(cat))) || ACTIVITY_ROLES.find((r) => r.rx.test(String(description || '')));
  return hit ? hit.role : null;
}

/** PURE. The account role a line codes to, given the community's owner-charge settings. */
function accountRoleFor(role, community = {}) {
  if (role === 'owner_fee') return 'owner_fee_clearing';
  if (role === 'acc_review') return (community && community.acc_fee_payer === 'homeowner') ? 'owner_fee_clearing' : 'acc_review';
  if (role === 'certified_letter') return (community && community.certified_fee_autopost === true) ? 'owner_fee_clearing' : 'legal_notice';
  if (role === 'notice_mailing') return 'legal_notice';
  return role;
}

/**
 * PURE. Resolve an account role in a chart ({ id, account_number, account_name, account_type,
 * is_active, is_summary }). Returns { account }, or { missing } / { ambiguous } with the reason.
 */
function resolveRoleAccount(accounts, accountRole) {
  const targets = ROLE_ACCOUNTS[accountRole];
  if (!targets) return { missing: `no account role '${accountRole}'` };
  const label = accountRole.replace(/_/g, ' ');
  const usable = (accounts || []).filter((a) => a && a.is_active !== false && a.is_summary !== true);
  for (const t of targets) {
    for (const re of t.names) {
      const hits = usable.filter((a) => a.account_type === t.type && re.test(String(a.account_name || '').trim()));
      if (hits.length === 1) return { account: hits[0] };
      if (hits.length > 1) return { ambiguous: `${hits.length} ${t.type} accounts match the ${label} role (${hits.map((a) => a.account_number).join(', ')})` };
    }
  }
  return { missing: `the chart of accounts has no ${label} account` };
}

/**
 * PURE. Code one Bedrock activity line: { gl_account_id, coded } or { review } (why it cannot be coded).
 * rules: the community's contract line rules (they win); accounts: its chart; community: owner-charge settings.
 */
function codeActivityLine({ category, description } = {}, { rules = [], accounts = [], community = {} } = {}) {
  const rule = ruleForLine(rules, description);
  if (rule && !rule.ambiguous && rule.gl_account_id) return { gl_account_id: rule.gl_account_id, coded: `contract rule /${rule.pattern}/` };
  if (rule && rule.ambiguous) return { review: `"${description}" matches contract line rules for more than one account` };
  const role = activityRoleForLine({ category, description });
  if (!role) return { review: `no coding rule for "${description}"${category ? ` (${category})` : ''}` };
  const acctRole = accountRoleFor(role, community);
  const r = resolveRoleAccount(accounts, acctRole);
  if (r.account) return { gl_account_id: r.account.id, coded: `${acctRole.replace(/_/g, ' ')}: ${r.account.account_number} ${r.account.account_name}` };
  return { review: `"${description}": ${r.ambiguous || r.missing}` };
}

module.exports = { ruleForLine, loadRules, ACTIVITY_ROLES, ROLE_ACCOUNTS, activityRoleForLine, accountRoleFor, resolveRoleAccount, codeActivityLine };

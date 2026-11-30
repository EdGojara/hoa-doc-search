// ============================================================================
// lib/team/operator_core.js  (Ed 2026-08-28)
// ----------------------------------------------------------------------------
// The operator core, shared by the whole team. These are the persona-agnostic
// capabilities that turn a persona from a reply-writer into an operator:
//
//   propertyContext        this sender's account facts (violations, AR, ACC)
//   assembleGrounding      governing docs (§209 + CC&Rs) + community profile
//   pickAudience / resolveAudience   who is this — homeowner/board/vendor/staff
//   audienceGetsCommunityFacts       the disclosure policy, one place
//   boardDataContext       the governance dataset a fiduciary is entitled to
//   reservedAsk            the shared code gate (Claire's screen())
//   cleanModelBody         strip markdown + a model-appended signature
//   classifyDisposition / dispositionForCareful   routine vs exception
//
// Amanda composes these today. The other personas adopt them when turned on —
// nothing here is wired to a live path on its own. This exists so the capability
// is shared, not copied per teammate (the silo the roster header warns about):
// improve the core, and every persona that has adopted it improves at once.
//
// Everything here is best-effort and destructures `error` (never a bare `data`,
// the confident-zero scar). Community-wide reads paginate WITH an order.
// ============================================================================

const { screen } = require('../claire/guardrails');
const { isRoleLabel, signatureFirstName, latestMessageText, roleOf } = require('../amanda/reply_focus');
const { classifyDisposition, dispositionForCareful, detectLegalThreat, LEGAL_THREAT_REASON, detectHarmEmergency, HARM_REASON, HARM_DRAFT_INSTRUCTION } = require('./exception_router');

// Greet the person who WROTE, not the account. A resident's email often sits on
// a household/account contact with a different name (Lorena wrote in, but her
// email is on the "Maria & William De Slavick" account) — greeting the resolved
// account name addresses the wrong human. So prefer the incoming message's
// sender display name; fall back to the resolved contact, then a neutral "there".
// Reject anything that isn't a plausible personal first name (an email address,
// a functional-mailbox word).
// A hard rule for every lane: don't recreate the gatekeeper, and don't invent
// contact details. Ed has corrected the "route it to Martha" reflex more than
// once (it just props up the human choke point), and a fabricated phone/email —
// worse, a wrong authority number in a welfare emergency — is a real hazard.
const CONTACT_ROUTING_RULE = `NEVER name a specific staff member, offer to route to a named person, or give any individual staffer's direct email or phone — a named handoff just recreates the gatekeeper. Route to the team or function instead (for example "our compliance team" or "our office"). NEVER invent or guess a phone number, email, or website; give a specific contact only if it appears in the CONTEXT provided. Directing someone to 911 in a genuine emergency is always appropriate.`;

// The failure mode Ed sees in human staff: promise big, then never follow up.
// The team must be the opposite — under-promise, and commit only to what will
// actually happen. Encoded because he has corrected it repeatedly.
const NO_OVERPROMISE_RULE = `DO NOT OVER-PROMISE. Never promise an outcome you cannot guarantee — that a problem will be fixed, that another owner will comply or be penalized, that a request will be approved, or that "we will take care of it." Never invent a deadline or timeline the team has not actually committed to (no "within a few business days", no "by Friday", no "you'll hear back from someone soon") unless that timeline is a real stated policy or SLA in the CONTEXT. Commit ONLY to concrete steps you are genuinely taking right now (logging the report, routing it to the right team, reviewing the file). Be honest about what is outside the association's control. Under-promising and following through beats over-promising and going quiet — the second is exactly how residents and boards stop trusting a manager.`;

// Read the whole conversation, not one message in a vacuum. A reply that gives
// first-contact advice on the fifth message ("please file a complaint with
// Animal Control") when the resident already did that twice reads as generic and
// dismissive. This pulls the prior messages in the thread so the drafter answers
// the ACTUAL state — what's been tried, what was already said. Best-effort: ''
// when there's no history or the read fails.
//
// At ingest the message has no row id yet (it is inserted after drafting), so a
// lookup by id alone returned '' and Amanda drafted a reply to Kevin Thoms without
// ever seeing the recommendation he was answering (Ed 2026-10-16). Callers pass
// the message's own conversation_id and sender_email as the fallback, and
// excludeGraphId keeps the message itself out of its own history.
async function threadHistory(supabase, sourceMessageId, { conversationId = null, senderEmail = null, excludeGraphId = null } = {}) {
  if (!supabase || (!sourceMessageId && !conversationId && !senderEmail)) return '';
  try {
    let c = null;
    if (sourceMessageId) {
      const cur = await supabase.from('email_messages').select('conversation_id, sender_email').eq('id', sourceMessageId).limit(1);
      c = cur.data && cur.data[0];
    }
    if (!c && (conversationId || senderEmail)) c = { conversation_id: conversationId, sender_email: senderEmail };
    if (!c) return '';
    const conv = c.conversation_id;
    const sender = c.sender_email;
    // The saga often spans MORE than one thread — the resident writes again with
    // a new subject. So pull BOTH this conversation AND this person's other
    // recent correspondence (same sender_email), so the reply reflects the whole
    // relationship, not one thread in isolation.
    const byConv = conv ? await supabase.from('email_messages')
      .select('id, graph_id, direction, sender_name, received_at, sent_at, body_full, body_preview')
      .eq('conversation_id', conv).order('received_at', { ascending: true }).limit(12) : { data: [] };
    const bySender = sender ? await supabase.from('email_messages')
      .select('id, graph_id, direction, sender_name, received_at, sent_at, body_full, body_preview')
      .eq('sender_email', sender).order('received_at', { ascending: false }).limit(12) : { data: [] };
    const merged = new Map();
    for (const m of [...(byConv.data || []), ...(bySender.data || [])]) merged.set(m.id, m);
    const data = [...merged.values()].sort((a, b) => String(a.received_at || a.sent_at || '').localeCompare(String(b.received_at || b.sent_at || '')));
    const prior = data.filter((m) => m.id !== sourceMessageId && !(excludeGraphId && m.graph_id === excludeGraphId)).slice(-12);
    if (!prior.length) return '';
    const fmt = (d) => { try { return new Date(d).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (_) { return ''; } };
    const lines = prior.map((m) => {
      const who = m.direction === 'outbound' ? 'Bedrock (us)' : `Resident (${m.sender_name || 'resident'})`;
      const when = fmt(m.received_at || m.sent_at);
      // Our own replies carry what the next message answers (a recommendation and its
      // conditions), so they get more room; quoted history below the new text is cut.
      const own = m.direction === 'outbound';
      const text = own ? String(m.body_full || m.body_preview || '') : latestMessageText(m.body_full || m.body_preview || '');
      const body = text.replace(/\s+/g, ' ').trim().slice(0, own ? 2500 : 600);
      return `[${who}${when ? ', ' + when : ''}]: ${body}`;
    });
    return lines.join('\n');
  } catch (_) { return ''; }
}

// Never a role label: the display name "Treasurer HOA" was greeted "Hi Treasurer"
// (Ed 2026-10-16). When the display name is a role, the name the sender signed
// with is used; callers with a database also try the Board roster
// (lib/amanda/reply_focus.js resolveSenderFirstName).
function greetingName(email, contactName) {
  const clean = (s) => {
    s = String(s || '').trim();
    if (!s || s.includes('@') || isRoleLabel(s)) return null;
    if (/^(info|admin|support|billing|accounting|sales|no.?reply|noreply|bedrock|mailer|postmaster|team|office|do.?not.?reply)\b/i.test(s)) return null;
    // A person's first name only, never an entity ("Lennar Homes") or an address
    // local part; "Last, First" gives First (lib/email/salutation, Ed 2026-11-30).
    const f = require('../email/salutation').personFirstNames(s);
    const first = f ? f.split(' and ')[0] : '';
    return /^[A-Za-z][A-Za-z'’-]{1,}$/.test(first) ? first : null;
  };
  const signed = signatureFirstName(latestMessageText((email && (email.body || email.body_full || email.body_preview)) || ''));
  return clean(email && email.sender_name) || signed || clean(contactName) || 'there';
}

const { BEDROCK_MGMT_CO_ID } = require('../company');

// The reserved-decision gate, in code before the model. role lets a lane widen
// or narrow later; today every persona holds the same line (see guardrails.js).
function reservedAsk(email, role = 'homeowner') {
  const text = [email && email.subject, email && email.body, email && email.body_preview]
    .filter(Boolean).join('\n');
  return screen(text, role);
}

// This sender's own account facts. Never another resident's — the caller passes
// exactly one propertyId, resolved from the sender.
async function propertyContext(supabase, { propertyId }) {
  const ctx = { violations: [], ar_balance: null, acc: [], flags: [] };
  if (!propertyId) return ctx;
  try {
    const { data } = await supabase.from('violations')
      .select('current_stage, opened_at, enforcement_categories(label)')
      .eq('property_id', propertyId).not('current_stage', 'in', '(cured,closed,voided)').limit(25);
    ctx.violations = (data || []).map((v) => ({ stage: v.current_stage, category: v.enforcement_categories && v.enforcement_categories.label, opened_at: v.opened_at }));
  } catch (e) { /* defensive */ }
  try {
    // The CURRENT owner's balance (one row per lot), never a former owner's.
    const bal = await require('../ar/current_owner_ledger').currentOwnerBalance(supabase, propertyId);
    if (bal) ctx.ar_balance = Number(bal.balance_cents || 0) / 100;
  } catch (e) { console.warn('[operator_core] balance not read:', e.message); }
  try {
    // Open ACC cases at this lot. acc_decisions has no property_id: a case belongs
    // to the lot by community + canonical address (lib/acc/address_cases).
    const { data: prop, error } = await supabase.from('properties').select('community_id, street_address').eq('id', propertyId).maybeSingle();
    if (error) throw error;
    if (prop) {
      const rows = await require('../acc/address_cases').accCasesForAddress(supabase,
        { communityId: prop.community_id, address: prop.street_address, openOnly: true });
      ctx.acc = rows.slice(0, 10);
    }
  } catch (e) { console.warn('[operator_core] ACC cases not read:', e.message); }
  return ctx;
}

// Governing docs (§209 + CC&Rs, via the shared hybrid retrieval) + the community
// profile. The same recipe the voice brain assembles. Best-effort: a miss
// degrades the answer, it never throws.
async function assembleGrounding({ email, communityName }) {
  const question = [email.subject, email.body, email.body_preview].filter(Boolean).join('\n').slice(0, 4000);
  let docContext = '';
  let profileBlock = '';
  try {
    const { getRelevantChunks } = require('../hybrid_retrieval');
    // 24000, not 9000: the retriever self-limits to its top chunks (~20k), and a
    // 9k slice silently dropped provisions ranked past it — a corner-lot tree rule
    // sat at char 10,487 and never reached the model (the Waterview miss, 2026-09-08).
    docContext = (await getRelevantChunks(question, communityName) || '').slice(0, 24000);
  } catch (e) { console.warn('[operator_core] doc retrieval failed:', e.message); }
  try {
    const { buildCommunityContextBlock } = require('../../api/communities');
    profileBlock = (await buildCommunityContextBlock(communityName) || '').slice(0, 4000);
  } catch (e) { console.warn('[operator_core] community profile failed:', e.message); }
  return { docContext, profileBlock };
}

// Audience is the confidentiality-and-authority gate, not a tone setting. Pure
// mapping from resolved signals; tested with no DB.
function pickAudience({ senderEmail, isBoardMember, isOwner, isVendor }) {
  if (/@bedrocktx\.com$/i.test(String(senderEmail || ''))) return 'staff';
  if (isBoardMember) return 'board';
  if (isOwner) return 'homeowner';
  if (isVendor) return 'vendor';
  return 'other';
}

async function resolveAudience({ email, supabase, communityId, propertyId }) {
  const senderEmail = (email && (email.sender_email || email.from_email || email.from)) || '';
  const e = String(senderEmail).trim();
  let isBoardMember = false;
  let isVendor = false;
  try {
    if (e && communityId) {
      const { data, error } = await supabase.from('board_members')
        .select('email').ilike('email', e)
        .eq('community_id', communityId).eq('is_active', true).limit(1);
      if (!error) isBoardMember = !!(data && data.length);
      // A Board officer writing from the association's role mailbox (treasurer@,
      // president@) whose roster row holds a personal address. Board when an active
      // member holds that position AND the roster already uses this mailbox's domain
      // for the community. Kevin Thoms wrote from treasurer@canyongateatcincoranch.com
      // with only his personal address on the roster, so Amanda drafted to him as
      // audience "other" with the Board context withheld (Ed 2026-10-16).
      const role = !isBoardMember ? roleOf({ sender_email: e }) : null;
      const domain = (e.split('@')[1] || '').toLowerCase();
      if (role && domain) {
        const { data: seats, error: se } = await supabase.from('board_members').select('email, position')
          .eq('community_id', communityId).eq('is_active', true).limit(50);
        if (!se) {
          const onDomain = (seats || []).some((b) => String(b.email || '').toLowerCase().endsWith('@' + domain));
          const holder = (seats || []).some((b) => String(b.position || '').replace(/[^a-z]/gi, '').toLowerCase() === role);
          isBoardMember = onDomain && holder;
        } else console.warn('[operator_core] role-mailbox board lookup failed:', se.message);
      }
    }
  } catch (err) { console.warn('[operator_core] board lookup failed:', err.message); }
  try {
    if (e && !isBoardMember) {
      const { data, error } = await supabase.from('vendors')
        .select('id').eq('management_company_id', BEDROCK_MGMT_CO_ID).neq('is_active', false)
        .or(`email.ilike.${e},contact_email.ilike.${e}`).limit(1);
      if (!error) isVendor = !!(data && data.length);
    }
  } catch (err) { console.warn('[operator_core] vendor lookup failed:', err.message); }
  return pickAudience({ senderEmail, isBoardMember, isOwner: !!propertyId, isVendor });
}

// The disclosure policy, in ONE place: who may see the association's internal
// community data. Vendors and unproven senders never do.
function audienceGetsCommunityFacts(audience) {
  return audience === 'homeowner' || audience === 'board' || audience === 'staff';
}

// The governance dataset a fiduciary is entitled to, from canonical sources.
// The CALLER must gate this to audience === 'board'; this function only assembles.
async function boardDataContext(supabase, communityId) {
  if (!communityId) return '';
  const money = (c) => '$' + (Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const parts = [];

  try {
    // Current owners only, one row per lot (v_current_owner_balance), largest first.
    const rows = await require('../ar/current_owner_ledger').currentOwnerBalancesForCommunity(supabase, communityId);
    const del = rows.filter((r) => Number(r.balance_cents || 0) > 0)
      .sort((a, b) => b.balance_cents - a.balance_cents);
    const total = del.reduce((a, r) => a + Number(r.balance_cents || 0), 0);
    const top = del.slice(0, 10).map((r) => money(r.balance_cents)).join(', ');
    parts.push(`DELINQUENCY: ${money(total)} outstanding across ${del.length} account(s). Largest balances: ${top || 'none'}.`);
  } catch (e) { parts.push(`DELINQUENCY: unavailable (${e.message}).`); }

  try {
    const { data, error } = await supabase.from('v_current_enforcement_state')
      .select('state').eq('community_id', communityId);
    if (!error && Array.isArray(data)) {
      const by = {}; for (const r of data) if (r.state) by[r.state] = (by[r.state] || 0) + 1;
      const flagged = Object.entries(by).filter(([s]) => /legal|collect|bankrupt/i.test(s)).map(([s, n]) => `${n} ${s}`).join(', ');
      if (flagged) parts.push(`ENFORCEMENT STATE: ${flagged}.`);
    }
  } catch (e) { /* view may not be community-scoped here; skip */ }

  try {
    const { data, error } = await supabase.from('v_trial_balance')
      .select('account_number, total_debits_cents, total_credits_cents').eq('community_id', communityId);
    if (error) throw error;
    const byNum = Object.fromEntries((data || []).map((r) => [String(r.account_number), r]));
    const net = (r) => (r ? Number(r.total_debits_cents || 0) - Number(r.total_credits_cents || 0) : 0);
    // Account roles (migration 469) name the operating cash, Stripe clearing and AR
    // accounts. Stripe clearing is cash in transit, never cash on hand.
    const { data: roleRows, error: roleErr } = await supabase.from('community_account_roles')
      .select('role, chart_of_accounts(account_number)').eq('community_id', communityId);
    if (roleErr) console.warn('[operator_core] account roles unavailable:', roleErr.message);
    const roleNum = {};
    for (const r of roleRows || []) if (r.chart_of_accounts) roleNum[r.role] = String(r.chart_of_accounts.account_number);
    const opNum = roleNum.operating_cash || '1000';
    const arNum = roleNum.homeowner_ar || '1300';
    const inTransit = new Set(roleNum.stripe_clearing ? [roleNum.stripe_clearing] : []);
    const opCash = net(byNum[opNum]);
    const totalCash = Object.entries(byNum).filter(([n]) => /^10\d\d$/.test(n) && !inTransit.has(n)).reduce((a, [, r]) => a + net(r), 0);
    const transit = [...inTransit].reduce((a, n) => a + net(byNum[n]), 0);
    const arControl = net(byNum[arNum]);
    parts.push(`FINANCIALS: operating cash (${opNum}) ${money(opCash)}; total cash on hand ${money(totalCash)}`
      + (inTransit.size ? `; cash in transit at Stripe (${[...inTransit].join(', ')}) ${money(transit)}, not yet in the bank` : '')
      + `; AR control (${arNum}) ${money(arControl)}.`);
  } catch (e) { parts.push(`FINANCIALS: unavailable (${e.message}).`); }

  try {
    const rows = [];
    for (let f = 0; f < 20000; f += 1000) {
      const { data, error } = await supabase.from('violations')
        .select('current_stage').eq('community_id', communityId)
        .not('current_stage', 'in', '(cured,closed,voided)')
        .order('id', { ascending: true }).range(f, f + 999);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    const by = {}; for (const r of rows) by[r.current_stage] = (by[r.current_stage] || 0) + 1;
    parts.push(`OPEN ENFORCEMENT: ${rows.length} open (${Object.entries(by).map(([s, n]) => `${n} ${s}`).join(', ') || 'none'}).`);
  } catch (e) { parts.push(`OPEN ENFORCEMENT: unavailable (${e.message}).`); }
  try {
    const { count, error } = await supabase.from('acc_decisions')
      .select('id', { count: 'exact', head: true }).eq('community_id', communityId)
      .in('status', require('../acc/address_cases').ACC_OPEN_STATUSES);
    if (error) throw error;
    parts.push(`OPEN ACC / ARCHITECTURAL: ${count || 0} pending review.`);
  } catch (e) { parts.push(`OPEN ACC / ARCHITECTURAL: unavailable (${e.message}).`); }

  try {
    const { data, error } = await supabase.from('vendor_contracts')
      .select('vendor_name_raw, service_category, service_description, end_date, annualized_amount, status')
      .eq('community_id', communityId).eq('status', 'active').order('end_date', { ascending: true }).limit(100);
    if (error) throw error;
    const active = data || [];
    const soon = active.filter((c) => c.end_date && (new Date(c.end_date) - new Date()) < 90 * 864e5 && (new Date(c.end_date) - new Date()) > -1);
    parts.push(`VENDOR CONTRACTS: ${active.length} active`
      + (soon.length ? `. Expiring within 90 days: ${soon.map((c) => `${c.vendor_name_raw || c.service_category} (ends ${c.end_date})`).join('; ')}.` : '. None expiring within 90 days.'));
  } catch (e) { parts.push(`VENDOR CONTRACTS: unavailable (${e.message}).`); }

  return parts.join('\n');
}

// The persona signature (name, title, logo, honest-AI mark) is appended at SEND
// time. The model sometimes signs its own name/title too (doubling the block) or
// reaches for markdown (rendered literally by the plain-text email pipeline).
// Strip both. sigNames are the persona's name/title lines to strip; the generic
// company/email/phone lines are always stripped.
function cleanModelBody(text, sigNames = []) {
  const t = String(text || '')
    .replace(/^\s*subject:.*(?:\r?\n)+/i, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\r\n/g, '\n');
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
  const extra = new Set(sigNames.map(norm).filter(Boolean));
  const isSig = (line) => {
    const l = norm(line);
    if (l === 'bedrock association management' || l === 'bedrock') return true;
    if (/@bedrocktx\.com/i.test(line)) return true;
    if (/^\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}$/.test(line.trim())) return true;
    return extra.has(l);
  };
  const lines = t.split('\n');
  while (lines.length) {
    const last = lines[lines.length - 1].trim();
    if (last === '' || isSig(last)) { lines.pop(); continue; }
    break;
  }
  return lines.join('\n').trim();
}

module.exports = {
  BEDROCK_MGMT_CO_ID,
  reservedAsk, propertyContext, assembleGrounding,
  pickAudience, resolveAudience, audienceGetsCommunityFacts,
  boardDataContext, cleanModelBody,
  classifyDisposition, dispositionForCareful, detectLegalThreat, LEGAL_THREAT_REASON,
  detectHarmEmergency, HARM_REASON, HARM_DRAFT_INSTRUCTION, greetingName, CONTACT_ROUTING_RULE, NO_OVERPROMISE_RULE, threadHistory,
};

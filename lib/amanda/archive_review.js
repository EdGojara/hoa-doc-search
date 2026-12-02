// ============================================================================
// lib/amanda/archive_review.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Amanda reviews the company archive on her own. Ed: "TrustEd should be able to
// use archived business correspondence to identify assignments, homeowner
// issues, vendor commitments, board instructions, outstanding work and follow-up
// requirements." and: "have Amanda independently identify an outstanding business
// issue from an authorized archived staff email, associate it with the correct
// community or homeowner, assign responsibility and create a follow-up."
//
// One run, every step audited under Amanda's own identity (audit_events,
// actor_persona 'amanda', authority_class 'archive_business_review', evidence with
// provenance 'teammate_independent'), never a staff member's:
//   1. READ     recent archive mail through lib/email/archive_reader.js
//               (read-only, purpose-bound, audited)
//   2. SCREEN   the reader's confidentiality screen ran first; privileged and
//               sensitive mail never reaches step 3 (counts recorded per category)
//   3. IDENTIFY the model sees only screened messages and names outstanding
//               business issues within Ed's purposes
//   4. ASSOCIATE deterministic: the homeowner by email or street address, the
//               community by name; no association, no follow-up
//   5. ASSIGN   deterministic: the teammate whose role covers the domain
//   6. FOLLOW UP an objective (owner, deadline, Amanda accountable; overdue work
//               escalates through the manager loop), tagged archive_internal
//
// It sends nothing, modifies nothing in any mailbox, and never acts or writes as
// the employee whose archived email it read. Archive-derived text stays internal:
// objectives are staff and teammate records, never homeowner-facing.
// Scheduled daily (lib/scheduler.js 'amanda_archive_review'; runs only when
// SCHEDULER_ENABLED names it). Off switch: AMANDA_ARCHIVE_REVIEW=off.
// ============================================================================
const crypto = require('crypto');
const { createArchiveReader, PURPOSES, ARCHIVE_MAILBOXES } = require('../email/archive_reader');

const JOB = 'amanda.archive_review';
const AUTHORITY_CLASS = 'archive_business_review';
const DOMAINS = ['ap', 'legal', 'violations', 'acc', 'board', 'accounting', 'communications', 'ops'];
// Who is responsible, by the domain the issue belongs to (lib/team/roster roles).
const PERSONA_FOR_DOMAIN = { ap: 'emma', accounting: 'kat', legal: 'darby', violations: 'miranda', acc: 'annie', board: 'paige', communications: 'amanda', ops: 'amanda' };
const TYPE_FOR = { ap: 'vendor', accounting: 'other', legal: 'collections', violations: 'drv', acc: 'arc', board: 'board', communications: 'homeowner_issue', ops: 'other' };
const AUTOMATED = /^(no-?reply|noreply|donotreply|do-not-reply|notifications?|mailer-daemon|postmaster|alerts?)@/i;

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 24);
const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const addr = (x) => String((x && x.emailAddress && x.emailAddress.address) || '').toLowerCase();

function enabled(env = process.env) { return String(env.AMANDA_ARCHIVE_REVIEW || '').toLowerCase() !== 'off'; }

async function auditStep(supabase, R, { action, entityId, communityId = null, evidence, key, reason }) {
  return R.recordAiAuditEvent(supabase, {
    actor_persona: 'amanda', authority_class: AUTHORITY_CLASS, community_id: communityId,
    entity_type: 'archive_review', entity_id: entityId, action, reason, route: JOB,
    record_ownership: 'workpaper', evidence: { provenance: 'teammate_independent', job: JOB, ...evidence }, idempotency_key: key,
  });
}

function promptFor(messages) {
  const blocks = messages.map((m, i) => {
    const body = clip(m.body && m.body.content ? m.body.content : m.bodyPreview, 2500);
    return `[#${i} | ${String(m.receivedDateTime || '').slice(0, 10)} | from: ${addr(m.from)} | to: ${(m.toRecipients || []).map(addr).join(', ')} | subject: ${clip(m.subject, 200)}]\n${body}`;
  }).join('\n\n---\n\n');
  const system = `You are Amanda Albright, Senior Community Manager at Bedrock Association Management, reviewing the company's archived business email (internal; never shown to homeowners).
Identify OUTSTANDING business issues that still need someone to act: an assignment someone was given, a homeowner issue not yet resolved, a vendor commitment to track, a board instruction to carry out, outstanding work, or a promised follow-up. Skip anything already done, FYIs, newsletters, automated notices, and anything personal, HR, medical or legal-privileged (it should not be here; skip it if it is).
For each issue return:
- source_index: the [#N] it came from
- purpose: one of ${PURPOSES.join(' | ')}
- domain: one of ${DOMAINS.join(' | ')} (ap = vendor bills; accounting; legal = collections/counsel; violations = deed restrictions; acc = architectural; board; communications = homeowner matters; ops = vendors, projects and everything else)
- title: under 100 characters, plain words, no quotes, no personal details
- next_action: one sentence, what must happen next
- community_name: the community it concerns, exactly as written, or null
- homeowner_email: the homeowner's email if the issue concerns one homeowner and it appears in the email, else null
- property_address: the street address if it concerns one property, else null
- due_in_days: 1 to 30
- priority: high | normal | low
Only what the email says. Return STRICT JSON {"issues":[...]} and nothing else; {"issues":[]} if none.`;
  return { system, user: `EMAILS:\n${blocks}` };
}

async function identify(messages, deps) {
  if (!messages.length) return [];
  const { system, user } = promptFor(messages);
  const ai = deps.anthropic || new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY });
  const model = (deps.aiRoute || require('../ai/router').route)('amanda.archive_review');
  const resp = await ai.messages.create({ model, max_tokens: 2000, system, messages: [{ role: 'user', content: user }] });
  const t = (resp.content || []).map((c) => c.text || '').join('');
  let out = { issues: [] };
  try { out = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch (_) { return []; }
  return (out.issues || []).filter((x) => x && Number.isInteger(x.source_index) && messages[x.source_index]
    && PURPOSES.includes(x.purpose) && DOMAINS.includes(x.domain) && x.title && x.next_action);
}

// Deterministic association: homeowner by email, else by street address in the named
// community; community by name. -> { community, contactId, propertyId, rule } or null.
async function associate(supabase, issue, msg, deps) {
  const R = deps.request || require('./request');
  const hint = [issue.community_name, msg.subject].filter(Boolean).join(' ');
  let community = (await R.resolveCommunity(supabase, { text: hint })).community || null;
  let contactId = null; let propertyId = null; let rule = community ? 'community_named' : null;
  const email = String(issue.homeowner_email || '').trim().toLowerCase();
  if (email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !email.endsWith('@bedrocktx.com')) {
    const c = await supabase.from('contacts').select('id').or(`primary_email.ilike."${email}",secondary_email.ilike."${email}"`).limit(2);
    if (!c.error && c.data && c.data.length === 1) {
      contactId = c.data[0].id;
      const po = await supabase.from('property_ownerships').select('property_id, properties:property_id(id, community_id)').eq('contact_id', contactId).is('end_date', null).limit(2);
      const props = (po.data || []).map((r) => r.properties).filter(Boolean);
      const inCommunity = community ? props.filter((p) => p.community_id === community.id) : props;
      if (inCommunity.length === 1) {
        propertyId = inCommunity[0].id;
        if (!community) { const cc = await supabase.from('communities').select('id, name, management_status, management_end_date, is_demo').eq('id', inCommunity[0].community_id).limit(1); community = (cc.data && cc.data[0]) || null; }
      }
      rule = 'homeowner_email';
    }
  }
  if (!propertyId && community && issue.property_address) {
    // The one lot-identity rule (lib/lookups/lot_identity, Ed 2026-12-01): house number + full street name, one lot only.
    try {
      const lot = await require('../lookups/lot_identity').resolveLot(supabase, { address: clip(issue.property_address, 120), communityId: community.id });
      if (lot.status === 'resolved') { propertyId = lot.lot.property_id; rule = rule === 'homeowner_email' ? rule : 'property_address'; }
    } catch (e) { console.warn('[archive_review] property lookup failed:', e.message); }
  }
  if (!community || community.is_demo) return null;
  return { community, contactId, propertyId, rule };
}

/**
 * One review. opts: { supabase, logger, now, sinceHours, maxPerMailbox, mailboxes, trigger, triggeredBy, deps }
 * deps (tests): { fetchImpl, getToken, anthropic, aiRoute, request }
 */
async function run({ supabase, logger = console, now = Date.now(), sinceHours = 26, maxPerMailbox = 40, mailboxes = ARCHIVE_MAILBOXES, trigger = 'scheduler', triggeredBy = null, deps = {} } = {}) {
  const out = { read: 0, screened_out: 0, by_category: {}, considered: 0, identified: 0, unassociated: 0, follow_ups: [], skipped_seen: 0, errors: [] };
  if (!enabled()) return { ...out, skipped: 'AMANDA_ARCHIVE_REVIEW=off' };
  if (!deps.fetchImpl && !require('../email/graph_send').isConfigured()) return { ...out, skipped: 'graph_not_configured' };
  const R = require('../audit/record_event');
  const reader = createArchiveReader({ supabase, actor: { persona: 'amanda', authorityClass: AUTHORITY_CLASS }, job: JOB, purpose: PURPOSES,
    fetchImpl: deps.fetchImpl, getToken: deps.getToken, provenance: 'teammate_independent' });
  const sinceISO = new Date(now - sinceHours * 3600e3).toISOString();
  const runId = hash(`${JOB}:${sinceISO}:${mailboxes.join(',')}`);

  // 1 + 2: read (screened inside the reader, audited per read), then record the screen step.
  const kept = new Map();
  for (const box of mailboxes) {
    let res;
    try { res = await reader.list(box, { sinceISO, top: 25, max: maxPerMailbox }); }
    catch (e) { if (e.code === 'audit_failed') throw e; out.errors.push(`${box}: ${e.message}`); continue; }
    out.read += res.messages.length + res.screen.excluded; out.screened_out += res.screen.excluded;
    for (const [c, n] of Object.entries(res.screen.by_category)) out.by_category[c] = (out.by_category[c] || 0) + n;
    await auditStep(supabase, R, { action: 'archive_screen', entityId: box, key: `archive_review:screen:${runId}:${hash(box)}`,
      reason: 'Confidentiality screen on archived mail before any review (privileged and sensitive mail excluded).',
      evidence: { mailbox: box, read_audit_id: res.audit_id, kept: res.screen.kept, excluded: res.screen.excluded, by_category: res.screen.by_category, trigger, triggered_by: triggeredBy } });
    for (const m of res.messages) {
      const id = m.internetMessageId || m.id;
      if (!id || kept.has(id)) continue;
      if (AUTOMATED.test(addr(m.from))) continue;
      kept.set(id, m);
    }
  }

  // Skip messages Amanda already reviewed (their identify key exists in the audit trail).
  const all = [...kept.entries()].map(([id, m]) => ({ id, h: hash(id), m }));
  const seen = new Set();
  for (let i = 0; i < all.length; i += 100) {
    const keys = all.slice(i, i + 100).map((x) => `archive_review:reviewed:${x.h}`);
    const q = await supabase.from('audit_events').select('idempotency_key').in('idempotency_key', keys);
    if (q.error) throw new Error(`could not check reviewed messages: ${q.error.message}`);
    for (const r of q.data || []) seen.add(r.idempotency_key);
  }
  const fresh = all.filter((x) => !seen.has(`archive_review:reviewed:${x.h}`));
  out.skipped_seen = all.length - fresh.length;
  out.considered = fresh.length;

  // 3-6, in batches.
  for (let i = 0; i < fresh.length; i += 8) {
    const batch = fresh.slice(i, i + 8);
    let issues = [];
    try { issues = await identify(batch.map((x) => x.m), deps); }
    catch (e) { out.errors.push(`identify: ${e.message}`); continue; }
    for (const x of batch) {
      await auditStep(supabase, R, { action: 'archive_message_reviewed', entityId: x.m.archive_mailbox, key: `archive_review:reviewed:${x.h}`,
        reason: 'Amanda reviewed this screened archived message for outstanding business issues.',
        evidence: { mailbox: x.m.archive_mailbox, internet_message_id: x.id, issues_found: issues.filter((s) => batch[s.source_index] === x).length } });
    }
    for (const [n, issue] of issues.entries()) {
      const src = batch[issue.source_index];
      const ik = `${src.h}:${n}`;
      out.identified += 1;
      await auditStep(supabase, R, { action: 'archive_issue_identified', entityId: src.id, key: `archive_review:identified:${ik}`,
        reason: `Outstanding business issue identified (${issue.purpose}).`,
        evidence: { mailbox: src.m.archive_mailbox, internet_message_id: src.id, purpose: issue.purpose, domain: issue.domain, title: clip(issue.title, 100) } });
      let a = null;
      try { a = await associate(supabase, issue, src.m, deps); } catch (e) { out.errors.push(`associate: ${e.message}`); }
      if (!a) {
        out.unassociated += 1;
        await auditStep(supabase, R, { action: 'archive_issue_unassociated', entityId: src.id, key: `archive_review:unassociated:${ik}`,
          reason: 'No community or homeowner could be matched from the records; no follow-up opened.',
          evidence: { internet_message_id: src.id, community_hint: clip(issue.community_name, 80) || null } });
        continue;
      }
      await auditStep(supabase, R, { action: 'archive_issue_associated', entityId: src.id, communityId: a.community.id, key: `archive_review:associated:${ik}`,
        reason: `Associated by ${a.rule}.`, evidence: { internet_message_id: src.id, community_id: a.community.id, contact_id: a.contactId, property_id: a.propertyId, rule: a.rule } });
      const persona = PERSONA_FOR_DOMAIN[issue.domain] || 'amanda';
      await auditStep(supabase, R, { action: 'archive_issue_assigned', entityId: src.id, communityId: a.community.id, key: `archive_review:assigned:${ik}`,
        reason: `Responsibility assigned by domain (${issue.domain} -> ${persona}); Amanda accountable.`, evidence: { internet_message_id: src.id, owner_persona: persona, accountable_persona: 'amanda', domain: issue.domain } });
      const due = new Date(now + Math.min(Math.max(parseInt(issue.due_in_days, 10) || 7, 1), 30) * 864e5).toISOString();
      const refs = { source: 'company_archive', archive_internal: true, archive_mailbox: src.m.archive_mailbox, internet_message_id: src.id,
        purpose: issue.purpose, provenance: 'teammate_independent', job: JOB, association: a.rule,
        escalation: { due_at: due, escalate_to: 'amanda', then: 'owner_digest', rule: 'overdue next_action_due wakes the manager loop' } };
      const opened = await (deps.request || require('./request')).attachOrOpen(supabase, {
        subjectKey: `archive:${ik}`, community: a.community, domain: issue.domain, title: clip(issue.title, 100), nextAction: clip(issue.next_action, 300),
        refs, ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'archive_review', priority: issue.priority || 'normal' });
      if (!opened.obj) { out.errors.push(`follow-up: ${opened.reason}`); continue; }
      if (opened.obj.created) {
        const up = await supabase.from('objectives').update({ next_action_due: due, objective_type: TYPE_FOR[issue.domain] || 'other',
          resident_contact_id: a.contactId, resident_property_id: a.propertyId, goal: `Close the ${issue.purpose.replace('_', ' ')} found in archived business email.` }).eq('id', opened.obj.id);
        if (up.error) out.errors.push(`follow-up details: ${up.error.message}`);
      }
      await auditStep(supabase, R, { action: 'archive_follow_up_created', entityId: opened.obj.id, communityId: a.community.id, key: `archive_review:follow_up:${ik}`,
        reason: opened.obj.created ? 'Follow-up opened for the identified issue.' : 'The issue joined an open follow-up on the same subject.',
        evidence: { objective_id: opened.obj.id, created: !!opened.obj.created, internet_message_id: src.id, owner_persona: persona, next_action_due: due } });
      out.follow_ups.push({ objective_id: opened.obj.id, created: !!opened.obj.created, community: a.community.name, owner_persona: persona, due });
    }
  }
  logger.log('[amanda.archive_review]', JSON.stringify({ ...out, follow_ups: out.follow_ups.length }));
  return out;
}

module.exports = { run, enabled, identify, associate, promptFor, JOB, AUTHORITY_CLASS, PERSONA_FOR_DOMAIN };

// ============================================================================
// lib/team/external_reply.js  (Ed 2026-12-01: internal mail that asks a teammate to
// respond to an external party goes to the external reply path)
// ----------------------------------------------------------------------------
// When lib/team/reply_route decides external_reply, the teammate:
//
//   1. checks the reply has not already gone out or been staged (an outbound reply
//      in the same conversation to those people after the message, or an open /
//      sent Draft Queue row for them on the same subject): never a duplicate;
//   2. drafts the reply TO the external people, in its own voice, from the complete
//      authorized thread (lib/team/thread_context.renderThread: recipients, quoted
//      history, every date with its computed age) and the internal notes it already
//      has (the answer engine's findings), never quoting internal deliberation;
//   3. stages it in the Draft Queue (outbound_email_drafts, status 'draft') as a
//      threaded reply from its own mailbox, To / Cc as the instruction says, with
//      the reason; and records the held item (lib/team/held_replies, kind
//      'external') so the approval has an owner and a due time.
//
// Nothing is sent here. External mail keeps the existing rule: a person approves it
// in the Draft Queue. No authority is widened.
// ============================================================================
const { route: aiRoute } = require('../ai/router');
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

const normSubject = (s) => require('../amanda/email_console').normSubject(s);

/** Already replied or staged for these people? -> { kind: 'sent'|'staged', id, at } | null */
async function existingReply(supabase, { email, route, persona }) {
  const want = new Set(route.to.map((a) => a.toLowerCase()));
  const since = email.received_at || email.created_at || null;
  if (email.conversation_id) {
    let q = supabase.from('email_messages').select('id, recipients, received_at, created_at, mailbox').eq('conversation_id', email.conversation_id).eq('direction', 'outbound');
    if (since) q = q.gte('created_at', since);
    const { data, error } = await q.limit(20);
    if (error) throw new Error(`reply check failed: ${error.message}`);
    const hit = (data || []).find((m) => (m.recipients || []).some((r) => want.has(String(r).toLowerCase())));
    if (hit) return { kind: 'sent', id: hit.id, at: hit.created_at || hit.received_at };
  }
  const subj = normSubject(email.subject);
  const { data: drafts, error: de } = await supabase.from('outbound_email_drafts').select('id, status, to_email, cc, subject, created_at, persona').in('status', ['draft', 'sent', 'send_requested', 'claimed', 'unverified']).gte('created_at', since || new Date(Date.now() - 14 * 864e5).toISOString()).limit(200);
  if (de) throw new Error(`draft check failed: ${de.message}`);
  const hit = (drafts || []).find((d) => normSubject(d.subject) === subj && String(d.to_email || '').toLowerCase().split(/[,;]\s*/).some((a) => want.has(a)));
  return hit ? { kind: hit.status === 'draft' ? 'staged' : 'sent', id: hit.id, at: hit.created_at } : null;
}

function prompt({ persona, route, threadText, notes, instruction }) {
  const r = require('./roster').get(persona) || {};
  const name = r.name || 'Amanda Albright'; const title = r.signature_title || 'Community Manager';
  const toNames = route.to_people.map((p) => p.name || p.address).join(' and ');
  return `You are ${name}, ${title} at Bedrock Association Management. A Bedrock colleague (${instruction.from}) asked you to respond to people OUTSIDE Bedrock. Write that reply, from you, to ${toNames}.

THEIR INSTRUCTION TO YOU: ${instruction.text}

WHO RECEIVES IT: To: ${route.to_people.map((p) => (p.name ? `${p.name} <${p.address}>` : p.address)).join(', ')}${route.cc_people.length ? `; Cc: ${route.cc_people.map((p) => (p.name ? `${p.name} <${p.address}>` : p.address)).join(', ')}` : ''}

THE COMPLETE CONVERSATION (every date with its computed age; use those ages, never estimate one):
${String(threadText || '').slice(0, 22000)}

${notes ? `YOUR INTERNAL NOTES (from Bedrock's records; use the facts, never quote or describe internal deliberation, recommendations to Ed, or anything about counsel to the external reader):
${String(notes).slice(0, 5000)}

` : ''}RULES:
- Answer what the external people actually asked, in the order they asked it. Be specific to their message.
- State nothing as done, decided, agreed or true unless the conversation or the notes show it. Where a decision belongs to Bedrock and is not made, say it will follow, do not decide it.
- No commitments on payments, contracts, pricing or legal positions.
- You have no calendar and cannot attend anything: never offer a call or a meeting.
- Answer only what this thread is about; do not bring in other open items with the same people unless the instruction asks.
- Greet them by first name. Courteous, direct, plain English. No em-dashes, use commas.
- Close with "Thank you," and your first name. Your signature is added automatically.
- Do not repeat the quoted thread; it is attached below your reply automatically.

${require('../ai/customer_writing_standard').EXTERNAL_DISCLOSURE_STANDARD}

Return ONLY a JSON object: {"subject": "Re: <their subject>", "body": "<the reply, greeting through sign-off>"}`;
}

/** Draft the external reply. -> { subject, body } | { degraded: true, error } */
async function draftExternal({ persona, email, route, threadText, notes = '', instruction }, deps = {}) {
  const c = deps.anthropic || (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  if (!c) return { degraded: true, error: 'no_model' };
  let r;
  try { r = await c.messages.create({ model: aiRoute('team.amanda_email_draft'), max_tokens: 1800, messages: [{ role: 'user', content: prompt({ persona, route, threadText, notes, instruction }) }] }); }
  catch (e) { return { degraded: true, error: `model_failed: ${short(e.message, 160)}` }; }
  const text = (r && r.content && r.content[0] && r.content[0].text) || '';
  const p = require('../ai/model_json').parseModelJson(text, { strings: ['body'] });
  if (!p.ok) return { degraded: true, error: `draft_unreadable (${p.error})` };
  const T = require('../tone');
  const body = T.stripEmDashes(String(p.value.body).trim());
  const subject = T.stripEmDashes(String(p.value.subject || '').trim()) || (/^re:/i.test(String(email.subject || '')) ? email.subject : `Re: ${email.subject || ''}`);
  // The same deterministic date check the internal gate runs.
  const D = require('./dates');
  const dateIssues = D.ageClaimIssues(body, { sources: [threadText, notes], when: [email.received_at] });
  // Disclosure discipline (Ed 2026-12-03): flagged for the reviewer, never rewritten.
  const disclosure = require('../ai/customer_writing_standard').scanExternalDisclosure(`${subject}\n${body}`)
    .map((x) => `DISCLOSURE REVIEW: mentions ${x.label} ("${x.text}")`);
  return { subject, body, date_issues: dateIssues, disclosure_issues: disclosure };
}

/**
 * The external reply path, end to end (dedupe, draft, stage, record). Never throws.
 * -> { action: 'staged'|'already_replied'|'already_staged'|'failed'|'would_stage', draft_queue_id?, held?, reason, draft? }
 * deps.dryRun: decide and draft, write nothing.
 */
async function prepareExternalReply({ supabase, persona, email, route, thread = null, notes = '', instructionText = '', deps = {} }) {
  const HR = deps.heldReplies || require('./held_replies');
  try {
    // deps.ignoreExisting (dry runs only): show what would be drafted even though a reply exists; nothing is written.
    const existing = deps.dryRun && deps.ignoreExisting ? null : await existingReply(supabase, { email, route, persona });
    if (existing) {
      if (!deps.dryRun) await HR.closeHeld(supabase, { email, persona, summary: `the reply to ${route.to.join(', ')} already ${existing.kind === 'sent' ? 'went out' : 'waits in the Draft Queue'} (${existing.id})` });
      return { action: existing.kind === 'sent' ? 'already_replied' : 'already_staged', existing, reason: `a reply to ${route.to.join(', ')} already ${existing.kind === 'sent' ? 'went out' : 'waits in the Draft Queue'}; nothing new staged` };
    }
    const TC = require('./thread_context');
    const th = thread || await TC.loadThread(supabase, email, { persona });
    const threadText = TC.renderThread(th, { email });
    const d = await (deps.draft || draftExternal)({ persona, email, route, threadText, notes, instruction: { from: email.sender_name || email.sender_email, text: instructionText || TC.newText(email.body_full || email.body_preview, 1500) } }, deps);
    if (d.degraded) {
      const held = deps.dryRun ? null : await HR.recordHeld(supabase, { email, persona, kind: 'failed', reasons: [`external reply not drafted: ${d.error}`], route });
      return { action: 'failed', reason: d.error, held };
    }
    const gs = require('../email/graph_send');
    const mailbox = persona === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
    const why = [`Routed as an EXTERNAL reply: ${route.reason}.`, `Instruction from ${email.sender_name || email.sender_email}: "${short(instructionText || TC.newText(email.body_full || email.body_preview, 400), 300)}".`,
      `Prepared by ${(require('./roster').get(persona) || {}).name || persona} from the complete thread; waiting for a person to review and send.`,
      d.date_issues && d.date_issues.length ? `CHECK DATES: ${d.date_issues.join('; ')}` : null,
      d.disclosure_issues && d.disclosure_issues.length ? d.disclosure_issues.join('; ') : null].filter(Boolean).join(' ');
    const row = {
      persona, from_mailbox: mailbox, to_email: route.to.join(', '), to_name: route.to_people.length === 1 ? route.to_people[0].name || null : null,
      cc: route.cc.length ? route.cc.join(', ') : null, subject: d.subject, body_text: d.body,
      draft_kind: persona === 'amanda' ? 'amanda_reply' : 'agent_reply', related_type: 'email_triage', related_id: email.id || null, source_email_ref: email.id || null,
      inbound_email_id: email.id || null, conversation_id: email.conversation_id || null, community_id: email.community_id || null,
      ai_drafted: true, status: 'draft', created_by: `${persona} (AI teammate, external reply route)`, draft_reason: why, disposition: 'needs_review',
      policy: { route: { kind: route.kind, to: route.to, cc: route.cc, reason: route.reason, instruction: route.instruction }, approval: 'a person approves external mail in the Draft Queue', date_issues: d.date_issues || [], disclosure_issues: d.disclosure_issues || [] },
    };
    if (deps.dryRun) return { action: 'would_stage', draft: row, reason: route.reason };
    let ins = await supabase.from('outbound_email_drafts').insert(row).select('id').single();
    if (ins.error && /column|schema cache/i.test(ins.error.message || '')) { const { inbound_email_id: _i, conversation_id: _c, policy: _p, disposition: _d, ...base } = row; ins = await supabase.from('outbound_email_drafts').insert(base).select('id').single(); }
    if (ins.error) {
      if (String(ins.error.code) === '23505') return { action: 'already_staged', reason: 'an open reply to this message already waits in the Draft Queue' };
      const held = await HR.recordHeld(supabase, { email, persona, kind: 'failed', reasons: [`external reply drafted but not staged: ${ins.error.message}`], route });
      return { action: 'failed', reason: ins.error.message, held };
    }
    const held = await HR.recordHeld(supabase, { email, persona, kind: 'external', reasons: [route.reason, ...(d.date_issues || []), ...(d.disclosure_issues || [])], draftQueueId: ins.data.id, route, workObjectiveId: deps.workObjectiveId || null });
    return { action: 'staged', draft_queue_id: ins.data.id, held, reason: route.reason };
  } catch (e) {
    const held = deps.dryRun ? null : await HR.recordHeld(supabase, { email, persona, kind: 'failed', reasons: [`external reply path failed: ${e.message}`], route });
    return { action: 'failed', reason: e.message, held };
  }
}

module.exports = { prepareExternalReply, draftExternal, existingReply, prompt };

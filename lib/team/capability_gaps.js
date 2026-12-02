// ============================================================================
// lib/team/capability_gaps.js  (Ed 2026-12-01: "She should not be asking administrative staff
// to compensate for her technical limitations.")
// ----------------------------------------------------------------------------
// Scar: Celina asked Kat to add two charges to 19951 Big Canyon. Kat's email tools prepare
// check receipts only, so the answer engine listed "Who will execute the manual charge
// posting" as MISSING INFORMATION, the reply asked Celina, the send check passed it, and a
// follow-up was scheduled to ask her again.
//
// A missing TOOL is never missing INFORMATION. It is a capability gap:
//   * isCapabilityItem()   recognizes the item ("who will post / execute ...", "no tool to ...",
//                          "someone with access", "manually post / enter ...")
//   * handsBack()          recognizes a draft that hands the teammate's own work to the colleague
//   * recordGap()          files ONE engineering item per teammate and capability on Ed's
//                          attention queue (objectives, waiting_human, high), linked to the work
//   * the work itself stays the teammate's objective, state blocked, with the gap as the blocker
//     (never waiting_on_sender, so no follow-up re-asks the colleague), and the requester is told
//     the honest stage: what was prepared, what remains, that nothing is needed from them.
// PURE except recordGap.
// ============================================================================
const crypto = require('crypto');
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

const EXEC_VERB = '(?:execute|post|enter|record|process|apply|make|book|add|run|submit|do|handle|complete|key)';
const CAPABILITY_RE = new RegExp([
  `\\bwho\\s+(?:will|should|can|is\\s+(?:going\\s+)?to|would)\\s+(?:be\\s+)?${EXEC_VERB}`,
  `\\b(?:someone|somebody|a\\s+person|staff|a\\s+(?:staff\\s+)?member)\\s+(?:with\\s+(?:access|permission)|who\\s+(?:can|has\\s+access))`,
  `\\bmanual(?:ly)?\\s+(?:charge\\s+)?(?:post|posting|entr|enter|charge|adjustment|journal)`,
  '\\b(?:no|not\\s+have\\s+(?:a|the)|lack\\w*\\s+(?:a|the)|without\\s+(?:a|the))\\s+(?:\\w+\\s+){0,3}(?:tool|access|permission|capability)\\b',
  '\\b(?:cannot|can\\s*not|can\'t|unable\\s+to|not\\s+able\\s+to)\\s+(?:\\w+\\s+){0,2}(?:post|execute|enter|record)\\b[^.]{0,60}\\b(?:my|her|his|the)\\s+(?:tools?|access|permissions?)',
  '\\boutside\\s+(?:my|her|his)\\s+(?:tools?|access|lane)\\b',
  `\\b(?:please|can\\s+you|could\\s+you)\\s+(?:manually\\s+)?${EXEC_VERB}\\s+(?:the|these|this|it)\\b[^.]{0,40}\\b(?:charge|entry|entries|posting|journal|adjustment)`,
].join('|'), 'i');

/** PURE: is this "missing" item really a missing tool or executor? */
function isCapabilityItem(item) { return CAPABILITY_RE.test(`${(item && item.item) || item || ''} ${(item && item.why) || ''}`); }

// A reply that hands the teammate's own work to a colleague: asks who will do it, or asks them to do it.
const HANDBACK_RE = new RegExp([
  `\\bwho\\s+(?:will|should|can|is\\s+(?:going\\s+)?to|would)\\s+(?:be\\s+)?${EXEC_VERB}\\b[^?]{0,120}\\?`,
  `\\b(?:could|can|would)\\s+you\\s+(?:please\\s+)?(?:manually\\s+)?(?:post|enter|execute|record|key\\s+in|book)\\b[^?]{0,80}\\b(?:charge|entry|entries|posting|journal|adjustment|payment|ledger)`,
  '\\b(?:i|we)\\s+(?:do\\s+not|don\'t|cannot|can\'t)\\s+have\\s+(?:a|the)\\s+(?:\\w+\\s+){0,3}(?:tool|access)\\b[^.]{0,120}\\b(?:you|someone|staff)\\b',
].join('|'), 'i');
/** PURE: does this draft ask a colleague to do (or assign) the teammate's own work? */
function handsBack(text) { return HANDBACK_RE.test(String(text || '')); }

// Capability CLASSES (Ed 2026-12-02): eight engineering items were filed for one missing capability ("posting a manual
// GL charge", "posting the prepared interest journal entries", ...) because the key was the wording. A gap is keyed by
// the class of work it names; only an unrecognized capability falls back to its wording.
const CAPABILITY_CLASSES = [
  { cls: 'owner_charge_posting', re: /\b(charge|charges|interest|attorney|legal\s+fee|late\s+fee|certified|payment\s+plan|club\s*house|owner\s+ledger|journal\s+entr|gl)\b/i },
  { cls: 'check_receipt', re: /\b(check|receipt|deposit)\b/i },
  { cls: 'vendor_payable', re: /\b(invoice|bill|vendor|payable|void)\b/i },
  { cls: 'correspondence', re: /\b(email|reply|letter|send)\b/i },
];
/** PURE: the capability class a gap names, or null. */
function capabilityClass(capability) { const c = CAPABILITY_CLASSES.find((x) => x.re.test(String(capability || ''))); return c ? c.cls : null; }

/** PURE: the gap key (one per teammate and capability class; the wording only when the class is unknown). */
function gapKey(persona, capability) {
  const cls = capabilityClass(capability);
  if (cls) return `capability_gap:${String(persona || 'teammate').toLowerCase()}:class:${cls}`;
  const norm = String(capability || '').toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\b(the|a|an|for|to|of|on|at|who|will|should|execute|manual|manually)\b/g, ' ').replace(/\s+/g, ' ').trim();
  return `capability_gap:${String(persona || 'teammate').toLowerCase()}:${crypto.createHash('sha256').update(norm || 'unspecified').digest('hex').slice(0, 16)}`;
}

/** PURE: the step a capability item names, as a step ("Who will execute the manual charge posting (...)" -> "the manual charge posting"). */
function stepOf(item) {
  const t = String((item && item.item) || item || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  return t.replace(/^\s*who\s+(?:will|should|can|is\s+(?:going\s+)?to|would)\s+(?:be\s+)?\w+\s+/i, '').replace(/^(?:someone|somebody|a person)\s+(?:with\s+(?:access|permission)\s+)?to\s+/i, '').replace(/[?.]\s*$/, '').trim() || 'the last step';
}

/** PURE: the honest reply for a capability gap (nothing asked of the requester). */
function gapReply({ first = 'there', topic = 'your request', prepared = [], remaining = '', name = 'I' }) {
  const done = prepared.length ? `What I have done: ${prepared.join('; ')}.\n\n` : '';
  return `Hi ${first},\n\nAn update on ${topic}. ${done}What remains: ${stepOf(remaining)}. I cannot complete that step from email yet, so I have raised it with Ed as an engineering item and I am keeping this on my own list until it is done. Nothing is needed from you.\n\nI will reply here when it is complete.`;
}

/**
 * File the engineering item on Ed's attention queue (one per teammate and capability; a repeat adds a note).
 * -> { objective_id, created } | { error }. Never throws.
 */
async function recordGap(supabase, { persona, capability, request = null, workObjectiveId = null, sourceMessageId = null, communityId = null, dryRun = false } = {}) {
  try {
    const key = gapKey(persona, capability);
    const name = (() => { try { return (require('./roster').get(persona) || {}).name || persona; } catch (_) { return persona; } })();
    const title = `Engineering: ${String(name).split(' ')[0]} cannot ${short(capability, 120)} from email`;
    if (dryRun) return { dry_run: true, subject_key: key, title };
    const t = await require('../amanda/request').attachOrOpen(supabase, { subjectKey: key, community: communityId ? { id: communityId } : null, domain: (require('./capabilities').profile(persona) || {}).domain_key || 'ops',
      title, nextAction: `Ed: engineering item. Give ${String(name).split(' ')[0]} a tool for this step (${short(capability, 200)}), or decide who owns it. ${String(name).split(' ')[0]} keeps the work open; staff are not asked to do it.`,
      ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'human_request', priority: 'high',
      refs: { kind: 'capability_gap', capability: short(capability, 300), persona, requests: workObjectiveId ? [workObjectiveId] : [], source_message_ids: sourceMessageId ? [sourceMessageId] : [] } });
    if (!t.obj) return { error: t.reason || 'not opened' };
    const { data: cur } = await supabase.from('objectives').select('subject_refs, next_action_due').eq('id', t.obj.id).maybeSingle();
    const refs = (cur && cur.subject_refs) || {};
    const add = (arr, v) => (v && !(arr || []).includes(v) ? [...(arr || []), v].slice(-50) : (arr || []));
    // Every engineering item carries a due date (Ed 2026-12-02): two business days for the owner's decision.
    const due = require('./business_days').addBusinessDays(new Date().toISOString(), 2);
    await supabase.from('objectives').update({ status: 'waiting_human', priority: 'high', subject_refs: { ...refs, capability_class: capabilityClass(capability) || null, requests: add(refs.requests, workObjectiveId), source_message_ids: add(refs.source_message_ids, sourceMessageId) }, last_activity_at: new Date().toISOString(), ...(t.obj.created || !cur || !cur.next_action_due ? { next_action_due: due } : {}) }).eq('id', t.obj.id);
    await supabase.from('objective_events').insert({ objective_id: t.obj.id, actor: persona, kind: 'note', summary: short(`${t.obj.created ? 'Capability gap' : 'Again'}: ${capability}${request ? ` (request: ${request})` : ''}${workObjectiveId ? ` work ${workObjectiveId}` : ''}`, 1000) });
    return { objective_id: t.obj.id, created: !!t.obj.created };
  } catch (e) { return { error: e.message }; }
}

module.exports = { capabilityClass, CAPABILITY_CLASSES, stepOf, isCapabilityItem, handsBack, gapKey, gapReply, recordGap, CAPABILITY_RE, HANDBACK_RE };

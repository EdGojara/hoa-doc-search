// ============================================================================
// lib/events/project_decisions.js  (Ed 2026-09-08)
// ----------------------------------------------------------------------------
// "trustEd needs the full picture of what's going on so the AI team can do its
// job." The projects and vendor decisions that actually run a community happen
// in STAFF email, not in a form, so the structured project tracker drifts from
// reality (the newsletter printed "Board Deciding" for a soccer-field irrigation
// the board had already approved).
//
// This reads the company archive mailboxes (a tenant journal / BCC rule copies
// business mail there) and extracts the real project/vendor DECISIONS, each tied
// to the source email. It PROPOSES; a person confirms before anything
// resident-facing publishes. Grounded ONLY in the email text.
//
// ARCHIVE ACCESS (Ed 2026-12-01, clarified): read-only, through
// lib/email/archive_reader.js only: purpose-bound, GET-only, every message
// screened for privileged and sensitive content BEFORE it reaches the model, and
// every read audited under the staff member who ran the scan. Excluded messages
// never reach extractDecisions. What reaches residents is only the confirmed
// project name and status (lib/newsletters/community_numbers.js); the quote,
// source and who decided stay internal.
// ============================================================================
const { route: aiRoute } = require('../../lib/ai/router');
const Anthropic = require('../../lib/ai/anthropic');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const { createArchiveReader, ARCHIVE_MAILBOXES } = require('../email/archive_reader');

const PURPOSE = ['vendor_commitments', 'board_instructions', 'outstanding_work'];
const STAFF_DOMAIN = 'bedrocktx.com';

// The project/decision vocabulary that flags a thread worth reading. Deliberately
// broad on recall (an AI pass filters precision) but skips pure homeowner/AR noise.
const PROJECT_TERMS = [
  'approved the', 'i approved', 'approve the estimate', 'estimate', 'proposal', 'bid',
  'project', 'irrigation', 'field', 'sidewalk', 'lighting', 'repair', 'replacement',
  'install', 'landscaping', 'fence', 'pool', 'gate', 'sign', 'tree removal', 'reserve',
];

// Gather candidate staff project threads for a community from the archives, through
// the read-only, screened, audited reader. Only messages that PASSED the screen
// come back from the reader; excluded ones are counted in `screen`.
async function gatherStaffThreads({ communityName, reader, terms = PROJECT_TERMS, perTerm = 8 }) {
  const seen = new Map();
  const screenTotals = { kept: 0, excluded: 0, by_category: {} };
  const errors = [];
  for (const box of ARCHIVE_MAILBOXES) {
    for (const term of terms) {
      let res = { messages: [], screen: { kept: 0, excluded: 0, by_category: {} } };
      try { res = await reader.list(box, { search: `${term} ${communityName}`, top: perTerm, max: perTerm }); }
      catch (e) { if (e && e.code === 'audit_failed') throw e; errors.push(`${box}: ${e.message}`); continue; }
      screenTotals.kept += res.screen.kept; screenTotals.excluded += res.screen.excluded;
      for (const [c, n] of Object.entries(res.screen.by_category || {})) screenTotals.by_category[c] = (screenTotals.by_category[c] || 0) + n;
      for (const m of res.messages) {
        const from = (m.from && m.from.emailAddress && m.from.emailAddress.address || '').toLowerCase();
        const text = `${m.subject || ''} ${m.bodyPreview || ''}`;
        // Community gate: the mail must actually reference this community (archive
        // mail is portfolio-wide and untagged).
        const first = String(communityName).split(/\s+/)[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!new RegExp(first, 'i').test(text)) continue;
        const key = `${(m.subject || '').replace(/^(re|fw|fwd):\s*/i, '').trim().toLowerCase()}`;
        const prev = seen.get(key);
        const bodyLen = (m.body && m.body.content || '').length;
        const staff = from.endsWith('@' + STAFF_DOMAIN);
        if (!prev || bodyLen > (prev._bodyLen || 0) || (staff && !prev._staff)) {
          m._bodyLen = bodyLen; m._staff = staff; seen.set(key, m);
        }
      }
    }
  }
  return { threads: [...seen.values()], screen: screenTotals, errors };
}

function plain(html) {
  return String(html || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

const DECISION_STATUSES = ['approved', 'declined', 'deferred', 'in_progress', 'completed', 'proposed'];

// AI-extract the concrete project/vendor decisions from the gathered threads.
async function extractDecisions({ communityName, threads }) {
  if (!threads.length) return [];
  const blocks = threads.slice(0, 25).map((m, i) => {
    const from = (m.from && m.from.emailAddress && m.from.emailAddress.address) || '?';
    const body = plain(m.body && m.body.content || m.bodyPreview || '').slice(0, 2500);
    return `[#${i} | ${String(m.receivedDateTime || '').slice(0, 10)} | from: ${from} | subject: ${m.subject || ''}]\n${body}`;
  }).join('\n\n---\n\n');

  const sys = `You extract concrete PROJECT and VENDOR decisions for an HOA community from staff email, so a community's project tracker reflects reality. Return ONLY what the emails actually say — never infer a decision, amount, or approval that is not written.

For each real project/vendor decision you find, return an object:
- project: short name of the work (e.g. "Soccer field irrigation repair", "2026 Christmas lighting", "Main line leak repair")
- status: one of ${DECISION_STATUSES.join(' | ')} (approved = someone with authority approved/authorized it; proposed = an estimate/bid received but not yet approved; in_progress = work underway; completed = done; declined/deferred as stated)
- amount: dollar amount if stated, else null
- vendor: vendor/company name if stated, else null
- decided_by: who approved/decided, by name, if stated (e.g. "Martha Bravo", "board (Vince, Alexis)"), else null
- date: the decision/email date (YYYY-MM-DD) from the source
- source_index: the [#N] index of the email this came from
- quote: a SHORT verbatim snippet (< 20 words) from the email that establishes the decision

Rules: one entry per distinct project (merge a thread's messages). Skip pure homeowner ACC/violation/account matters, invoices with no decision, and generic vendor solicitations. If nothing qualifies, return an empty array. Return STRICT JSON: {"decisions": [...]}. No prose.`;

  const resp = await anthropic.messages.create({
    model: aiRoute('events.project_decisions'), max_tokens: 1500, system: sys,
    messages: [{ role: 'user', content: `Community: ${communityName}\n\nEMAILS:\n${blocks}` }],
  });
  let out = { decisions: [] };
  try {
    const t = (resp.content || []).map((c) => c.text || '').join('');
    out = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  } catch (_) {}
  const decisions = (out.decisions || []).filter((d) => d && d.project && DECISION_STATUSES.includes(d.status));
  // Attach the real source email metadata so every decision is verifiable.
  return decisions.map((d) => {
    const src = threads[d.source_index];
    return {
      project: d.project, status: d.status, amount: d.amount || null, vendor: d.vendor || null,
      decided_by: d.decided_by || null, date: d.date || (src && String(src.receivedDateTime || '').slice(0, 10)) || null,
      quote: d.quote || null,
      source: src ? {
        from: (src.from && src.from.emailAddress && src.from.emailAddress.address) || null,
        subject: src.subject || null, received_at: src.receivedDateTime || null, graph_id: src.id || null,
      } : null,
    };
  });
}

// actor: the signed-in staff member running the scan ({ userId, name }) or an AI
// teammate ({ persona, authorityClass }). Every archive read is audited under it.
async function scanProjectDecisions({ communityName, supabase, actor, job = 'newsletter.project_decisions', reader = null }) {
  const r = reader || createArchiveReader({ supabase, actor, job, purpose: PURPOSE });
  const { threads, screen, errors } = await gatherStaffThreads({ communityName, reader: r });
  const decisions = await extractDecisions({ communityName, threads });
  return { communityName, scanned: threads.length, screen, errors, decisions };
}

const dedupKey = (project) => String(project || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 80);
const toCents = (amt) => {
  if (amt == null) return null;
  const n = Number(String(amt).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};

// Persist extracted decisions as PENDING proposals for human review. Idempotent:
// a re-scan refreshes a still-pending row in place, but NEVER overwrites one a
// person already confirmed or dismissed — their judgment stands. Best-effort:
// tolerant of the table not existing yet (migration 413 pending).
async function persistProposals(supabase, communityId, decisions) {
  if (!communityId || !decisions || !decisions.length) return { inserted: 0, updated: 0, skipped: 0 };
  let inserted = 0, updated = 0, skipped = 0;
  try {
    const keys = decisions.map((d) => dedupKey(d.project));
    const { data: existing, error } = await supabase.from('project_email_decisions')
      .select('id, dedup_key, review_status').eq('community_id', communityId).in('dedup_key', keys);
    if (error) { console.warn('[project_decisions] persist skipped:', error.message); return { inserted, updated, skipped, error: error.message }; }
    const byKey = new Map((existing || []).map((r) => [r.dedup_key, r]));
    for (const d of decisions) {
      const key = dedupKey(d.project);
      const row = {
        community_id: communityId, project: d.project, status: d.status,
        amount_cents: toCents(d.amount), vendor: d.vendor || null, decided_by: d.decided_by || null,
        decided_on: d.date || null, quote: d.quote || null, source: d.source || null, dedup_key: key,
      };
      const prev = byKey.get(key);
      if (!prev) { const { error: e } = await supabase.from('project_email_decisions').insert(row); if (!e) inserted++; }
      else if (prev.review_status === 'pending') { const { error: e } = await supabase.from('project_email_decisions').update(row).eq('id', prev.id); if (!e) updated++; }
      else skipped++; // confirmed/dismissed — leave the human's call alone
    }
  } catch (e) { console.warn('[project_decisions] persist threw:', e.message); }
  return { inserted, updated, skipped };
}

module.exports = { scanProjectDecisions, gatherStaffThreads, extractDecisions, PURPOSE, persistProposals, dedupKey, DECISION_STATUSES };

// ============================================================================
// lib/events/project_decisions.js  (Ed 2026-09-08)
// ----------------------------------------------------------------------------
// "trustEd needs the full picture of what's going on so the AI team can do its
// job." The projects and vendor decisions that actually run a community happen
// in STAFF email (Martha Bravo / mbravo@ the community manager, Celina / cdeleon@,
// and the rest of the team), not in a form — so the structured project tracker
// drifts from reality and the newsletter printed "Board Deciding" for a soccer-
// field irrigation the board had already approved.
//
// This reads the STAFF correspondence that already sits in the archive mailboxes
// (archive1emails@ / archive2@ — everything is BCC'd there by a tenant transport
// rule) and extracts the real project/vendor DECISIONS, each tied to the source
// email. It PROPOSES; a human confirms before anything resident-facing publishes
// (a wrong "Approved" in a newsletter is a real mistake). Same shape as the
// key-events scanner — email in, structured community record out, source cited.
//
// Grounded ONLY in the email text: never invents a project, amount, or approval.
//
// DISABLED (Ed 2026-12-01): "Remove archive1emails@ and archive2@ from TrustEd's
// allowed mailbox list ... Disable the newsletter and project-decisions scans that
// depend on reading those archives until there is an approved, narrower source of
// information. Do not substitute another mailbox or use a different route."
// The scan has NO source now: scanProjectDecisions() returns a visible disabled
// state and makes no Graph call. Do not point it at another mailbox; a new source
// needs Ed's explicit approval first. (lib/email/mailbox_guard.js also refuses the
// archive mailboxes outright.)
// ============================================================================
const { route: aiRoute } = require('../../lib/ai/router');
const Anthropic = require('../../lib/ai/anthropic');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });


// The disabled state every caller sees (newsletter Project Watch scan).
const SOURCE_DISABLED_REASON = 'archive source disabled by owner decision 12/1';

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

// Disabled: no approved source. Returns the disabled state; reads no mailbox.
async function scanProjectDecisions({ communityName }) {
  console.warn('[project_decisions] scan skipped:', SOURCE_DISABLED_REASON, JSON.stringify({ communityName: communityName || null }));
  return { communityName, scanned: 0, decisions: [], source_disabled: true, disabled_reason: SOURCE_DISABLED_REASON };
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

module.exports = { scanProjectDecisions, SOURCE_DISABLED_REASON, extractDecisions, persistProposals, dedupKey, DECISION_STATUSES };

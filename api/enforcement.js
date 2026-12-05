// ============================================================================
// Enforcement API
// ----------------------------------------------------------------------------
// Endpoints under /api/enforcement/* — backs the escalation engine
// (lib/enforcement/escalation.js) and the observation → violation promotion
// flow.
//
//   POST /api/enforcement/decide
//     Preview-only. Body { property_id, category_id, community_id?,
//                          is_cure_lapse?, current_stage? }
//     Returns the escalation decision (stage, mail_type, cure_days,
//     requires_hearing, rationale) WITHOUT writing anything.
//     Used by the UI to show "if you opened a violation here, this is what
//     would happen" before staff commits.
//
//   POST /api/enforcement/open-violation
//     Creates an actual violations row + an interaction record. Body:
//       { observation_id }       — required; pulls property + category from it
//       override_stage?          — staff can override the engine's recommendation
//                                   (rare; logged in violation.notes)
//       override_rationale?      — required if override_stage is set
//     Returns { violation_id, decision, observation_updated }
//     Side effects: observation.reviewer_status set to 'confirmed' if pending;
//     interaction row of type 'observation_note' created to record the open.
//     Letter generation happens in Phase 5 (PDF + queue + mail-out).
//
// ============================================================================

const { route: aiRoute, executedModel: aiExecuted } = require('../lib/ai/router');
const express = require('express');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const { decideEscalation, filterRecentSameCategory } = require('../lib/enforcement/escalation');
const { defaultWeightForSource } = require('../lib/enforcement/source_weights');
const { expandCategoryToAliases } = require('../lib/enforcement/category_aliases');
const { getLegalFlag } = require('../lib/enforcement/legal_flag');
const { mailingAddressOf } = require('../lib/mail/mailing_address');
const { renderViolationLetterPdf } = require('../lib/enforcement/violation_letter');
const { partitionMailable } = require('../lib/enforcement/stale_letter_guard');
// Canonical append-only audit trail (migration 545); throws so callers fail closed.
const { recordAuditEvent, routeOf: auditRouteOf } = require('../lib/audit/record_event');
const { renderForceMowLetterPdf } = require('../lib/lawn_force_mow_renderer');
const { renderPostcardReminderPdf } = require('../lib/enforcement/postcard_reminder');
const { parseVantacaViolations, parseVantacaViolationsPdf, extractVantacaSummaryTotals } = require('../lib/enforcement/vantaca_violation_import');
const { reconcileResolvedRows, planApply, markStaleCourtesyClosed } = require('../lib/enforcement/vantaca_reconcile');
const { buildReport: buildViolationsReport, buildReportData: buildViolationsReportData } = require('../lib/enforcement/violation_report');
const { sendEmail, isConfigured: isEmailConfigured } = require('../lib/notifications/email');
const { sendSms,   isConfigured: isSmsConfigured }   = require('../lib/notifications/sms');
const { safeErrorMessage } = require('./_safe_error');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Bedrock management company id — matches the seed in 001_foundation.sql
// and the constant used elsewhere. Scoped here so violation-letter endpoints
// can stamp library_documents with the right management_company_id without
// trusting client input.
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');

// Supabase storage bucket for generated violation letters. Created lazily —
// we attempt creation on first letter generation if missing.
const LETTERS_BUCKET = 'violation-letters';
let _bucketEnsured = false;
// Fetch ALL properties for a community, paginating past the PostgREST
// 1000-row response cap. Used by every Vantaca import path that builds
// an address/account → property lookup map. Communities like Waterview
// (1,171 properties) would silently miss 171 properties before this.
// See CLAUDE.md "Supabase 1000-row silent truncation" scar.
async function _fetchAllPropertiesForCommunity(communityId, selectCols = 'id, street_address, unit, vantaca_account_id') {
  const out = [];
  let offset = 0;
  const PAGE = 1000;
  while (true) {
    const { data, error } = await supabase
      .from('properties')
      .select(selectCols)
      .eq('community_id', communityId)
      .range(offset, offset + PAGE - 1);
    if (error) {
      console.warn('[enforcement._fetchAllPropertiesForCommunity] page failed at offset', offset, ':', error.message);
      break;
    }
    const page = data || [];
    out.push(...page);
    if (page.length < PAGE) break;
    offset += PAGE;
    if (out.length > 50000) break; // safety cap — no community has 50k properties
  }
  return out;
}

// Fetch ALL violations for a community (paginated — Waterview can exceed the
// 1000-row PostgREST cap; CLAUDE.md scar). Returns the fields the
// reconciliation engine needs to decide stage + the 180-day cert window.
async function _fetchAllViolationsForCommunity(communityId) {
  const out = [];
  let offset = 0;
  const PAGE = 1000;
  while (true) {
    const { data, error } = await supabase
      .from('violations')
      .select('id, property_id, primary_category_id, current_stage, current_stage_started_at, opened_at, resolved_at')
      .eq('community_id', communityId)
      .range(offset, offset + PAGE - 1);
    if (error) {
      console.warn('[enforcement._fetchAllViolationsForCommunity] page failed at offset', offset, ':', error.message);
      break;
    }
    const page = data || [];
    out.push(...page);
    if (page.length < PAGE) break;
    offset += PAGE;
    if (out.length > 200000) break; // safety cap
  }
  return out;
}

async function _ensureLettersBucket() {
  if (_bucketEnsured) return;
  try {
    const { data, error } = await supabase.storage.createBucket(LETTERS_BUCKET, { public: false });
    // If the bucket already exists, error.message contains 'already exists' or 'duplicate' — fine.
    if (error && !/already exists|duplicate/i.test(error.message || '')) {
      console.warn('[enforcement] bucket creation note:', error.message);
    }
  } catch (e) {
    console.warn('[enforcement] bucket creation threw:', e.message);
  }
  _bucketEnsured = true;
}

const router = express.Router();

// ---------------------------------------------------------------------------
// GET /api/enforcement/health — one comprehensive enforcement-data-health
// report across ALL divergence classes, per community, so there is a single
// number to drive to zero and keep at zero (Ed 2026-09-18: "you need a better
// way to track these"). Powered by lib/enforcement/health.js — the same source
// the CLI audit uses, so the two can never disagree.
// ---------------------------------------------------------------------------
router.get('/health', async (req, res) => {
  try {
    const { enforcementHealth } = require('../lib/enforcement/health');
    const communityId = req.query.community_id || null;
    const report = await enforcementHealth(supabase, { communityId });
    res.json(report);
  } catch (err) {
    console.error('[enforcement.health]', err);
    res.status(500).json({ error: err.message || 'health check failed' });
  }
});

// ---------------------------------------------------------------------------
// _fireSupplementalNotices — multi-channel evidence trail
// Fires email + SMS supplemental notices alongside the postal mailing of a
// violation letter. The mail is the legal artifact; email + SMS are belt-
// and-suspenders evidence that the homeowner had multiple opportunities to
// learn about the notice. Each send writes a delivery_receipts row.
//
// TCPA: SMS only goes when contacts.sms_opt_in=TRUE and not opted out.
// CAN-SPAM: email is transactional under the existing customer relationship;
// we still respect explicit email_opt_out.
// Safe-fallback throughout — if Resend/Twilio env vars are missing, the
// sends are skipped and the failure (with reason='not_configured') is
// recorded so the evidence trail still shows the attempt.
// ---------------------------------------------------------------------------
async function _fireSupplementalNotices(args) {
  const { interactionId, communityId, community, propertyId, property,
          violationId, violation, categoryLabel, postmarkIso, cureBy,
          pdfBuffer, letterPath } = args;
  const stage = violation && violation.current_stage;
  const isCertified = stage === 'certified_209' || stage === 'fine_assessed';
  const communityName = (community && community.name) || 'your Association';
  const propAddr = property
    ? `${property.street_address || ''}${property.unit ? ' #' + property.unit : ''}`
    : 'your property';
  const cureByLong = cureBy
    ? new Date(cureBy).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
    : 'the date specified in the letter';

  // Owner contact — for email + phone + opt-in flags
  let contact = null;
  // F2 (Ed 2026-12-04): the columns are primary_email / primary_phone. The old
  // select named email/phone, PostgREST failed the whole query, the unchecked
  // error read as "no contact", and no supplemental email or SMS ever went out.
  if (property && property.owner_contact_id) {
    const { data, error } = await supabase
      .from('contacts')
      .select('id, full_name, primary_email, primary_phone, notification_phone, sms_opt_in, sms_opt_out, email_opt_out')
      .eq('id', property.owner_contact_id)
      .maybeSingle();
    if (error) {
      console.error(`[supplemental] owner contact lookup failed violation=${violationId} contact=${property.owner_contact_id}: ${error.message}`);
    } else if (data) {
      contact = { ...data, email: data.primary_email || null, phone: data.primary_phone || null };
    }
  }

  // Signed URL for the letter PDF — used by both email and SMS. 30-day
  // expiry so the URL stays valid through the cure window.
  let letterUrl = null;
  if (letterPath) {
    try {
      const { data: signed } = await supabase.storage
        .from('violation-letters')
        .createSignedUrl(letterPath, 60 * 60 * 24 * 30);
      if (signed) letterUrl = signed.signedUrl;
    } catch (_) {}
  }

  // ---------- Email ----------
  if (contact && contact.email && !contact.email_opt_out) {
    const subject = isCertified
      ? `Formal notice (certified) regarding ${propAddr}, ${communityName}`
      : `Compliance concern regarding ${propAddr}, ${communityName}`;
    // A person by first name; never the last word of an entity ("Dear LLC,") and never a
    // guess (lib/email/salutation, Ed 2026-11-30). No person known: the formal fallback.
    const greetFirst = require('../lib/email/salutation').firstKnownName([contact.full_name]);
    const greeting = greetFirst ? `Dear ${greetFirst},` : 'Dear Property Owner,';
    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1a1a1a; line-height: 1.55;">
        <h2 style="color: #1A3050; margin-bottom: 4px;">${communityName}</h2>
        <p style="color: #5a5a5a; margin-top: 0; font-size: 13px;">via Bedrock Association Management</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 14px 0;" />
        <p>${greeting}</p>
        <p>${isCertified
          ? `This is a courtesy email accompanying a certified §209 notice mailed today regarding a covenant matter at <strong>${propAddr}</strong>. The certified letter is the legal artifact; this email is supplemental so you don't first learn of the matter when the certified envelope arrives.`
          : `We're writing about a compliance concern noted recently at <strong>${propAddr}</strong>. A letter is being mailed to you today. This email is the same notice in advance so you can address it promptly.`}</p>
        <p><strong>Matter:</strong> ${categoryLabel || 'covenant compliance'}<br/>
           <strong>Please cure by:</strong> ${cureByLong}<br/>
           <strong>Postmark date:</strong> ${postmarkIso}</p>
        ${letterUrl ? `<p style="margin: 18px 0;"><a href="${letterUrl}" style="background: #1A3050; color: #fff; padding: 10px 18px; border-radius: 6px; text-decoration: none; font-weight: 600;">View the full letter (PDF)</a></p>` : ''}
        <p>If you have questions, please reply to this email or call <a href="tel:8325882485" style="color: #1A3050;">(832) 588-2485</a>. We'd rather resolve this with you than continue escalation.</p>
        <p style="font-size: 12px; color: #5a5a5a; margin-top: 24px; border-top: 1px solid #e2e8f0; padding-top: 12px;">
          This is a transactional communication regarding your property. To stop receiving non-essential email from us, reply with "OPT OUT" in the subject line.
        </p>
      </div>
    `;
    const text = `${greeting}\n\n${isCertified
      ? `This is a courtesy email accompanying a certified §209 notice mailed today regarding a covenant matter at ${propAddr}. The certified letter is the legal artifact; this email is supplemental.`
      : `We're writing about a compliance concern noted recently at ${propAddr}. A letter is being mailed to you today. This email is the same notice in advance.`}\n\nMatter: ${categoryLabel || 'covenant compliance'}\nPlease cure by: ${cureByLong}\nPostmark date: ${postmarkIso}\n${letterUrl ? `\nView the full letter: ${letterUrl}\n` : ''}\nQuestions: reply or call (832) 588-2485.\n\n${communityName} via Bedrock Association Management`;

    // Attach PDF for courtesy notices (lightweight + frequent). Certified
    // notices link only — the certified mailing IS the legal artifact and
    // an attached PDF dilutes that.
    let attachments;
    if (pdfBuffer && !isCertified) {
      attachments = [{
        filename: `Bedrock-Notice-${(propAddr || 'property').replace(/[^A-Za-z0-9]+/g, '-')}.pdf`,
        content: pdfBuffer.toString('base64'),
      }];
    }

    const result = await sendEmail({ to: contact.email, subject, html, text, attachments, tags: [
      { name: 'stage',     value: stage || 'unknown' },
      { name: 'community', value: communityName.replace(/[^A-Za-z0-9]+/g, '_').slice(0, 30) },
    ] });
    try {
      await supabase.from('delivery_receipts').insert({
        interaction_id: interactionId,
        contact_id:     contact.id,
        community_id:   communityId,
        property_id:    propertyId,
        violation_id:   violationId,
        channel:        'email',
        to_address:     contact.email,
        status:         result.ok ? 'sent' : 'failed',
        vendor:         'resend',
        vendor_message_id: result.vendor_message_id || null,
        sent_at:        new Date().toISOString(),
        failure_reason: result.ok ? null : (result.error || null),
        raw_response:   result.raw || null,
      });
    } catch (recErr) { console.warn('[supplemental] email receipt insert failed:', recErr.message); }
  }

  // ---------- SMS ----------
  const smsPhone = contact && (contact.notification_phone || contact.phone);
  const smsAllowed = contact && contact.sms_opt_in && !contact.sms_opt_out && smsPhone;
  if (smsAllowed) {
    const body = isCertified
      ? `${communityName}: A CERTIFIED §209 notice was mailed to you today regarding ${propAddr}. Please cure by ${new Date(cureBy).toLocaleDateString('en-US')}. View letter: ${letterUrl || '(see your mail)'}\nQuestions: (832) 588-2485`
      : `${communityName}: A compliance notice was mailed to you regarding ${propAddr}. Please cure by ${new Date(cureBy).toLocaleDateString('en-US')}. View letter: ${letterUrl || '(see your mail)'}\nQuestions: (832) 588-2485`;
    const result = await sendSms({ to: smsPhone, body });
    try {
      await supabase.from('delivery_receipts').insert({
        interaction_id: interactionId,
        contact_id:     contact.id,
        community_id:   communityId,
        property_id:    propertyId,
        violation_id:   violationId,
        channel:        'sms',
        to_address:     result.to || smsPhone,
        status:         result.ok ? 'sent' : 'failed',
        vendor:         'twilio',
        vendor_message_id: result.vendor_message_id || null,
        sent_at:        new Date().toISOString(),
        failure_reason: result.ok ? null : (result.error || null),
        raw_response:   result.raw || null,
      });
    } catch (recErr) { console.warn('[supplemental] sms receipt insert failed:', recErr.message); }
  }
}

// ---------------------------------------------------------------------------
// Helper: fetch the active priority weight for (community, category).
// Returns 'standard' if no row exists (sane default).
// ---------------------------------------------------------------------------
async function _getPriorityWeight(communityId, categoryId) {
  if (!communityId || !categoryId) return 'standard';
  const { data } = await supabase
    .from('community_enforcement_priorities')
    .select('priority_weight')
    .eq('community_id', communityId)
    .eq('category_id', categoryId)
    .is('end_date', null)
    .maybeSingle();
  return (data && data.priority_weight) || 'standard';
}

// ---------------------------------------------------------------------------
// Helper: fetch prior violations of a category on a property in the last
// N months. Returns the array shape decideEscalation expects.
// ---------------------------------------------------------------------------
async function _getRecentSameCategory(propertyId, categoryId, months = 12) {
  if (!propertyId || !categoryId) return [];
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - months);
  const { data } = await supabase
    .from('violations')
    .select('id, opened_at, primary_category_id, current_stage, quality_status, confidence_weight, source')
    .eq('property_id', propertyId)
    .eq('primary_category_id', categoryId)
    .gte('opened_at', cutoff.toISOString())
    .neq('quality_status', 'superseded')   // exclude corrected-out rows
    // A cured/closed/voided violation CLOSES that enforcement chain — the owner
    // complied (or the board dismissed it). A new violation after it is a fresh
    // first occurrence and must reset to Courtesy 1, not keep escalating. Only
    // still-open priors count toward §209 escalation.
    // NOTE: a cured/voided row KEEPS its courtesy/certified current_stage (we
    // only set resolved_via + resolved_at on resolution). So current_stage
    // alone is not enough — resolved_at IS NULL is the true "open" flag. Without
    // it, closed Vantaca notices (resolved_at set, stage still courtesy_N) get
    // counted as live escalation priors.
    .not('current_stage', 'in', '(cured,closed,voided)')
    .is('resolved_at', null)
    .order('opened_at', { ascending: false });
  return data || [];
}

// ---------------------------------------------------------------------------
// Re-stage an OPEN violation after its escalation inputs changed (e.g. a prior
// in the same category was cured, closing that chain). Recomputes the stage
// from the CURRENT (corrected) prior set and DOWNGRADES if the engine now lands
// lower. Reuses the exact production escalation path — never a parallel copy.
//
// Guards (never silently mutate a §209 record):
//   - Acts only on courtesy_1 / courtesy_2 (informal). Refuses certified_209 /
//     fine_assessed (a certified notice was issued — cannot be un-sent) and
//     terminal stages (cured/closed/voided — nothing to re-stage).
//   - Only ever DOWNGRADES (new rank < current). Never auto-escalates an
//     already-open case.
// Returns { changed, from, to, reason }.
// ---------------------------------------------------------------------------
const _STAGE_RANK = { courtesy_1: 0, courtesy_2: 1, certified_209: 2, fine_assessed: 3 };
async function _restageOpenViolation(violationId, opts = {}) {
  const { data: v } = await supabase
    .from('violations')
    .select('id, property_id, community_id, primary_category_id, current_stage, opened_at, quality_status, source')
    .eq('id', violationId)
    .maybeSingle();
  if (!v) return { changed: false, reason: 'not_found' };
  if (!['courtesy_1', 'courtesy_2'].includes(v.current_stage)) {
    return { changed: false, reason: `stage_${v.current_stage}_not_restageable` };
  }
  if (v.quality_status === 'superseded') return { changed: false, reason: 'superseded' };
  // Only re-stage violations OUR engine staged. A Vantaca-imported stage encodes
  // that system's own escalation history (priors that may not be mirrored in
  // trustEd) — downgrading it from our partial view would be wrong. (null source
  // = legacy native, treated as ours, per the engine's low-trust convention.)
  if (v.source && v.source !== 'trustEd_native') return { changed: false, reason: 'imported_stage_authoritative' };
  if (!v.primary_category_id || !v.property_id) return { changed: false, reason: 'missing_category_or_property' };

  const [priorityWeight, priorViolations] = await Promise.all([
    _getPriorityWeight(v.community_id, v.primary_category_id),
    _getRecentSameCategory(v.property_id, v.primary_category_id, 12),
  ]);
  const priors = (priorViolations || []).filter((p) => p.id !== v.id); // exclude self
  const decision = decideEscalation({ prior_violations: priors, priority_weight: priorityWeight, is_cure_lapse: false, occurrence_date: v.opened_at });
  const newStage = decision.stage;
  if (!newStage || newStage === v.current_stage) {
    return { changed: false, reason: 'no_change', from: v.current_stage, to: v.current_stage };
  }
  // Only ever downgrade — re-stage corrects over-escalation; it never silently
  // escalates an existing open case (that path stays a deliberate staff action).
  if ((_STAGE_RANK[newStage] ?? 99) >= (_STAGE_RANK[v.current_stage] ?? 0)) {
    return { changed: false, reason: 'not_a_downgrade', from: v.current_stage, to: newStage };
  }

  if (opts.dryRun) return { changed: true, from: v.current_stage, to: newStage, reason: 'dry_run', rationale: decision.rationale };

  // Re-anchor the cure clock to the original open date + the new cure window so
  // the deadline stays tied to the notice date, not the recompute moment.
  const cureEnd = decision.cure_days > 0
    ? new Date(new Date(v.opened_at).getTime() + decision.cure_days * 24 * 60 * 60 * 1000).toISOString()
    : null;
  const { error: uErr } = await supabase
    .from('violations')
    .update({ current_stage: newStage, current_stage_started_at: new Date().toISOString(), cure_period_ends_at: cureEnd })
    .eq('id', v.id)
    .eq('current_stage', v.current_stage); // optimistic guard against a concurrent change
  if (uErr) return { changed: false, reason: uErr.message };

  // Audit trail on the property timeline (best-effort — a logging hiccup must
  // never crash the re-stage; the stage change is already committed).
  try {
    await supabase.from('interactions').insert({
      community_id: v.community_id, property_id: v.property_id, violation_id: v.id,
      type: 'observation_note', direction: 'internal',
      subject: `Stage recalculated: ${v.current_stage} → ${newStage}`,
      content: `${opts.reason || 'Escalation recomputed'}. ${decision.rationale}`,
      sent_at: new Date().toISOString(),
    });
  } catch (e) { console.warn('[restage] audit interaction insert failed:', e.message); }
  return { changed: true, from: v.current_stage, to: newStage, reason: opts.reason || 'recomputed' };
}

// Re-stage every still-open violation in a category on a property (used when a
// prior is cured/closed — that may reset the chain for its siblings).
async function _restageCategoryOpenSiblings(propertyId, categoryId, excludeId, reason) {
  if (!propertyId || !categoryId) return [];
  const { data: siblings } = await supabase
    .from('violations')
    .select('id')
    .eq('property_id', propertyId)
    .eq('primary_category_id', categoryId)
    .neq('id', excludeId)
    .in('current_stage', ['courtesy_1', 'courtesy_2']);
  const out = [];
  for (const s of siblings || []) {
    const r = await _restageOpenViolation(s.id, { reason });
    if (r.changed) out.push({ id: s.id, from: r.from, to: r.to });
  }
  return out;
}

// ---------------------------------------------------------------------------
// POST /api/enforcement/decide — preview-only
// ---------------------------------------------------------------------------
router.post('/decide', express.json(), async (req, res) => {
  try {
    const body = req.body || {};
    const propertyId = body.property_id;
    const categoryId = body.category_id;
    if (!propertyId || !categoryId) {
      return res.status(400).json({ error: 'property_id and category_id required' });
    }

    // Look up community_id from the property if not provided
    let communityId = body.community_id;
    if (!communityId) {
      const { data: prop } = await supabase
        .from('properties')
        .select('community_id')
        .eq('id', propertyId)
        .maybeSingle();
      communityId = prop && prop.community_id;
    }

    const [priorityWeight, priorViolations] = await Promise.all([
      _getPriorityWeight(communityId, categoryId),
      _getRecentSameCategory(propertyId, categoryId, 12),
    ]);

    const decision = decideEscalation({
      prior_violations: priorViolations,
      priority_weight: priorityWeight,
      is_cure_lapse: !!body.is_cure_lapse,
      current_stage: body.current_stage || null,
    });

    res.json({
      decision,
      priority_weight: priorityWeight,
      prior_count_12mo: priorViolations.length,
      prior_violations: priorViolations.map((v) => ({
        id: v.id, opened_at: v.opened_at, current_stage: v.current_stage,
      })),
    });
  } catch (err) {
    console.error('[enforcement.decide]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/open-violation
// ---------------------------------------------------------------------------
router.post('/open-violation', express.json(), async (req, res) => {
  try {
    // Capture actor from JWT — do NOT trust body.opened_by_user_id any
    // longer. Pre-team-management code accepted whatever the client sent.
    const { requireActingUser } = require('./_acting_user');
    const actor = await requireActingUser(req, res);
    if (!actor) return;

    const body = req.body || {};
    const observationId = body.observation_id;
    if (!observationId) return res.status(400).json({ error: 'observation_id required' });

    // Pull the observation + its photo + AI metadata + property + category
    const { data: obs, error: obsErr } = await supabase
      .from('property_observations')
      .select('id, property_id, community_id, category_id, inspection_id, inspection_photo_id, severity, ai_description, ai_recommended_action, reviewer_status')
      .eq('id', observationId)
      .maybeSingle();
    if (obsErr || !obs) return res.status(404).json({ error: 'observation not found' });
    if (!obs.property_id) {
      return res.status(400).json({ error: 'observation has no property_id; resolve property linkage before opening violation' });
    }
    if (!obs.category_id) {
      return res.status(400).json({ error: 'observation has no category_id; staff must assign category before opening violation' });
    }

    // Fetch context for the engine
    const [priorityWeight, priorViolations] = await Promise.all([
      _getPriorityWeight(obs.community_id, obs.category_id),
      _getRecentSameCategory(obs.property_id, obs.category_id, 12),
    ]);

    let decision = decideEscalation({
      prior_violations: priorViolations,
      priority_weight: priorityWeight,
      is_cure_lapse: false,
    });

    if (!decision.should_open) {
      return res.status(400).json({
        error: 'engine decided not to open violation',
        decision,
        priority_weight: priorityWeight,
      });
    }

    // Allow staff override (very rare; logged for auditability)
    const overrideStage = body.override_stage;
    const overrideRationale = body.override_rationale;
    if (overrideStage) {
      if (!overrideRationale) {
        return res.status(400).json({ error: 'override_rationale required when override_stage is set' });
      }
      // Update the decision payload to reflect the override (so the persisted
      // violation reflects what was actually done)
      const validStages = ['courtesy_1','courtesy_2','certified_209','fine_assessed'];
      if (!validStages.includes(overrideStage)) {
        return res.status(400).json({ error: 'invalid override_stage' });
      }
      // A case never OPENS at Fine Assessed: a fine is assessed only by the
      // fine approver on a Certified case (Ed 2026-10-24).
      if (overrideStage === 'fine_assessed') {
        return res.status(409).json({ error: 'fine_requires_approval', message: 'A violation cannot be opened at Fine Assessed. A fine can only be assessed by the fine approver after a Certified §209 notice.' });
      }
      decision = {
        ...decision,
        stage: overrideStage,
        // Override certified-mail flag when stage requires it
        mail_type: overrideStage === 'certified_209' || overrideStage === 'fine_assessed' ? 'certified_mail' : 'first_class_mail',
        rationale: `Engine recommended ${decision.stage} (${decision.rationale}). Staff override → ${overrideStage}. Reason: ${overrideRationale}`,
      };
    }

    const cureEnd = decision.cure_days > 0
      ? new Date(Date.now() + decision.cure_days * 24 * 60 * 60 * 1000).toISOString()
      : null;

    // ── Continuation guard (Ed 2026-06-23) ───────────────────────────────────
    // If an OPEN violation of the same (or aliased) category already exists on
    // this property, this re-inspection is CONTINUATION evidence — not a new
    // case. Log it on the existing violation and return WITHOUT creating a
    // second violation that would run a parallel §209 cure clock. If the
    // existing case's cure window has expired, this re-observation AUTO-ADVANCES
    // it one courtesy step (courtesy_1 → courtesy_2); the §209 certified step is
    // gated for staff. (Cross-CATEGORY judgment calls — e.g.
    // "Fence damage" vs "Fences" — are handled by the manual "Fold into
    // existing" action; this guard only auto-folds same/aliased category.)
    try {
      const aliasIds = await expandCategoryToAliases(obs.category_id);
      const matchIds = aliasIds && aliasIds.length ? aliasIds : [obs.category_id];
      const { data: openPriors } = await supabase.from('violations')
        .select('id, current_stage, continuation_count, cure_period_ends_at, current_stage_started_at, opened_from_observation_id')
        .eq('property_id', obs.property_id)
        .in('primary_category_id', matchIds)
        .not('current_stage', 'in', '(cured,closed,voided)')
        .is('resolved_at', null);   // resolved_at IS NULL = the true open flag (cured rows keep their stage)
      if (openPriors && openPriors.length) {
        const stageRank = { courtesy_1: 0, courtesy_2: 1, certified_209: 2, fine_assessed: 3 };
        const target = openPriors.sort((a, b) => (stageRank[b.current_stage] || 0) - (stageRank[a.current_stage] || 0))[0];

        // Auto-escalation: if the existing case's cure window has EXPIRED and
        // it's still uncured (this re-observation proves it), advance one
        // courtesy step. GATE at §209 — courtesy_2 → certified stays a staff
        // decision (we only flag it eligible). Still inside the cure window →
        // just log continuation; the owner still has time to cure.
        const now = new Date();
        // Internal escalation cadence (Ed 2026-09-15, ALL communities): on a
        // re-observation, escalate the COURTESY steps once 10 days have passed
        // since the current stage started, even though the courtesy letter states
        // a 20-day cure to the owner. The 10-day figure is an INTERNAL cadence for
        // courtesy (pre-certified) notices, decoupled from cure_period_ends_at.
        // HARD LINES that stay: the certified step is never auto-advanced here
        // (courtesy_2 only flags ELIGIBLE for staff), the certified notice keeps
        // its statutory 30-day cure when a human issues it, and anything already
        // at certified_209 or fine_assessed just gets a continuation, never an
        // escalation (it never matches the courtesy branches below).
        const ESCALATION_MIN_DAYS = 10;
        const stageStarted = target.current_stage_started_at ? new Date(target.current_stage_started_at) : null;
        const daysAtStage = stageStarted ? (now.getTime() - stageStarted.getTime()) / 86400000 : Infinity;
        const readyToEscalate = daysAtStage >= ESCALATION_MIN_DAYS;
        // Courtesy 1 -> Courtesy 2 follows the SAME rules as inspection confirm
        // (Ed 2026-10-23): a later observation advances it even inside the cure
        // period, once the first notice has gone out, at most once per inspection,
        // and the Courtesy 1 deadline is kept. Courtesy 2 -> §209 is unchanged: it
        // is only flagged for staff review.
        const { decideReobservationOutcome, seenEarlierInThisInspection } = require('../lib/enforcement/reobservation_outcome');
        const sameInspection = await seenEarlierInThisInspection(supabase, {
          violationId: target.id, openedFromObservationId: target.opened_from_observation_id,
          inspectionId: obs.inspection_id, excludeObservationId: obs.id,
        });
        let advancedTo = null, eligibleForCertified = false, c1Outcome = null;
        let advanceMessage = null;
        if (target.current_stage === 'courtesy_1') {
          c1Outcome = (await decideReobservationOutcome(supabase, target, { sameInspection })).outcome;
          if (c1Outcome === 'advance_courtesy_2') {
            // The ONE shared workflow: letter first (Drafts), then the stage.
            const r = await _advanceWithStageLetter({ violationId: target.id, toStage: 'courtesy_2', actor, source: 'staff_open_violation', reason: 'Re-observed on a later inspection, still not corrected', observationId: obs.id, inspectionId: obs.inspection_id });
            if (r.ok && r.advanced) advancedTo = 'courtesy_2';
            advanceMessage = r.message;
          }
        } else if (readyToEscalate && !sameInspection && target.current_stage === 'courtesy_2') {
          // §209 eligibility needs the second notice actually mailed.
          eligibleForCertified = (await decideReobservationOutcome(supabase, target, {})).outcome === 'eligible_209';
          if (!eligibleForCertified) advanceMessage = 'Not eligible for §209: the Courtesy 2 letter has not been mailed.';
        }

        const outcomeNote = advancedTo
          ? 'Re-observed on a later inspection, advanced to Courtesy 2 (a reminder; the Courtesy 1 deadline is unchanged). The Courtesy 2 letter is in Drafts for approval.'
          : advanceMessage ? 'Re-observed. ' + advanceMessage
          : eligibleForCertified
            ? 'Re-observed past the 10-day internal window at Courtesy 2, ELIGIBLE for the certified notice (staff review before sending; the certified notice keeps its 30-day cure).'
            : sameInspection
              ? 'Re-observed on the same inspection that already acted on this case, continuation logged; stage and cure clock unchanged.'
              : c1Outcome === 'awaiting_first_mail'
                ? 'Re-observed, but the first courtesy notice has not been mailed yet, continuation logged; stage and cure clock unchanged.'
                : 'Re-observed within the 10-day internal window at Courtesy 2, or already certified, continuation logged; stage and cure clock unchanged.';

        try {
          await supabase.from('violation_continuations').insert({
            violation_id: target.id,
            observation_id: obs.id,
            inspection_photo_id: obs.inspection_photo_id || null,
            inspection_id: obs.inspection_id || null,
            source: 'inspection',
            notes: 'Auto-logged: ' + outcomeNote,
          });
        } catch (e) { if (e.code !== '23505') throw e; } // already continues a violation — fine
        const newCount = (Number(target.continuation_count) || 0) + 1;
        await supabase.from('violations').update({
          continuation_count: newCount, last_continued_at: now.toISOString(),
        }).eq('id', target.id);
        if (obs.reviewer_status === 'pending') {
          await supabase.from('property_observations').update({
            reviewer_status: 'confirmed', reviewed_at: now.toISOString(), reviewer_user_id: actor.id,
          }).eq('id', obs.id);
        }
        await supabase.from('interactions').insert({
          community_id: obs.community_id, property_id: obs.property_id, violation_id: target.id,
          observation_id: obs.id, inspection_id: obs.inspection_id, type: 'observation_note', direction: 'internal',
          subject: advancedTo ? 'Re-observed — advanced to Courtesy 2'
            : (eligibleForCertified ? 'Re-observed — eligible for §209 certified' : 'Re-observed — still uncured'),
          content: outcomeNote,
          sent_at: now.toISOString(),
        });
        return res.json({
          ok: true, folded: true, violation_id: target.id,
          target_stage: advancedTo || target.current_stage,
          advanced_to: advancedTo, eligible_for_certified: eligibleForCertified,
          continuation_count: newCount,
        });
      }
    } catch (e) {
      console.warn('[enforcement.open-violation] continuation guard failed; proceeding to create:', e.message);
    }

    // Insert the violation row
    const { data: violation, error: vErr } = await supabase
      .from('violations')
      .insert({
        property_id: obs.property_id,
        community_id: obs.community_id,
        opened_from_observation_id: obs.id,
        primary_category_id: obs.category_id,
        board_priority_at_open: priorityWeight === 'disabled' ? 'standard' : priorityWeight,
        current_stage: decision.stage,
        current_stage_started_at: new Date().toISOString(),
        cure_period_ends_at: cureEnd,
        opened_at: new Date().toISOString(),
        opened_by_user_id: actor.id,
      })
      .select()
      .single();
    if (vErr) return res.status(500).json({ error: vErr.message });

    // Update observation status to confirmed (if still pending)
    let observationUpdated = false;
    if (obs.reviewer_status === 'pending') {
      const { error: oErr } = await supabase
        .from('property_observations')
        .update({
          reviewer_status: 'confirmed',
          reviewed_at: new Date().toISOString(),
          reviewer_user_id: actor.id,
        })
        .eq('id', obs.id);
      if (!oErr) observationUpdated = true;
    }

    // Drop an interaction record so the property timeline shows the open event.
    // Letter generation (Phase 5) will create a separate letter_* interaction
    // when the actual mail goes out — this one is just the operational record.
    await supabase.from('interactions').insert({
      community_id: obs.community_id,
      property_id: obs.property_id,
      violation_id: violation.id,
      observation_id: obs.id,
      inspection_id: obs.inspection_id,
      type: 'observation_note',
      direction: 'internal',
      subject: `Violation opened: ${decision.stage}`,
      content: decision.rationale,
      sent_at: new Date().toISOString(),
    });

    res.json({
      ok: true,
      violation_id: violation.id,
      decision,
      priority_weight: priorityWeight,
      prior_count_12mo: priorViolations.length,
      observation_updated: observationUpdated,
    });
  } catch (err) {
    console.error('[enforcement.open-violation]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/generate-letter
// Body: { violation_id, sender_name?, sender_title?, force_regenerate? }
//
// Generates a Bedrock-branded PDF for an open violation, uploads to Supabase
// storage, creates the corresponding interaction record (letter_courtesy_1 /
// letter_courtesy_2 / letter_209), and returns a signed URL the UI can open
// in a new tab.
//
// Caching: if a letter for THIS violation at THIS stage already exists,
// returns the existing signed URL instead of generating a new one. Pass
// force_regenerate: true to bypass the cache and re-render with current
// code (used by the 'Regenerate' button when the letter template changes).
// On force_regenerate, the prior interaction row is deleted so the audit
// trail reflects only the latest letter.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/manual
// Multipart form endpoint that creates a manual-entry violation outside the
// normal drive-by inspection capture flow. Used for:
//   - Neighbor-reported issues (photos forwarded via email)
//   - Board-reported issues (board sends "look at 123 Main")
//   - Force-mow walk-up observations that can't wait for a full inspection
//
// Architecture: we don't have a "violation without observation" path; the
// schema requires every property_observation to have an inspection_id +
// inspection_photo_id, and every violation gets its evidence trail from
// observations. So this endpoint constructs a SYNTHETIC spot_check
// inspection that wraps the manual entry:
//   inspections (mode='spot_check', status='closed')
//     └─ inspection_photos (one per uploaded photo)
//         └─ property_observations (one per photo, reviewer_status='confirmed')
//             └─ violations (one, linked via opened_from_observation_id)
//
// Photos are optional — some manual entries are phoned in with description
// only. If zero photos, we still create the inspection + one observation
// (no inspection_photo_id link — handled below) and the violation. Letter
// generation is decoupled (manual approval step, per Ed 2026-05-29).
// ---------------------------------------------------------------------------

// ===========================================================================
// GET /api/enforcement/violations/duplicate-check
// Returns existing open + recently-closed violations for a (property,
// category) pair. Used by the manual violation modal to warn the operator
// before they file a duplicate when multiple staff are splitting a community.
//
// Query params:
//   property_id  (required)
//   category_id  (required)
//
// Response:
//   {
//     has_open: bool,
//     has_recent_closed: bool,
//     duplicates: [{
//       id, current_stage, opened_at, days_ago,
//       opened_by_email, category_label, source
//     }]
//   }
//
// "Open" = current_stage NOT IN (cured, closed, voided)
// "Recent closed" = cured/closed within the last 30 days
// ===========================================================================
router.get('/violations/duplicate-check', async (req, res) => {
  try {
    const propertyId = req.query.property_id;
    const categoryId = req.query.category_id;
    if (!propertyId || !categoryId) {
      return res.status(400).json({ error: 'property_id and category_id required' });
    }

    // Pull every violation at (property, category) so we can classify in JS.
    // At per-property scale (< 50 violations lifetime even on the worst
    // offenders) this is fine — we're not iterating the whole table.
    const { data: vios, error } = await supabase
      .from('violations')
      .select(`
        id, current_stage, opened_at, resolved_at, source,
        opened_by_user_id, enforcement_categories(label)
      `)
      .eq('property_id', propertyId)
      .eq('primary_category_id', categoryId)
      .order('opened_at', { ascending: false })
      .limit(20);
    if (error) {
      console.error('[duplicate-check] query failed:', error.message);
      return res.status(500).json({ error: safeErrorMessage(error) });
    }

    const now = Date.now();
    const THIRTY_DAYS_MS = 30 * 86400 * 1000;
    const OPEN_STAGES = new Set();
    // Anything not in this set counts as "open"
    const CLOSED_STAGES = new Set(['cured', 'closed', 'voided']);

    // Resolve opened_by user emails in one batch (avoids N+1)
    const userIds = [...new Set((vios || []).map((v) => v.opened_by_user_id).filter(Boolean))];
    let userEmailById = new Map();
    if (userIds.length > 0) {
      try {
        const { data: profiles } = await supabase
          .from('user_profiles')
          .select('id, email, full_name')
          .in('id', userIds);
        userEmailById = new Map(
          (profiles || []).map((p) => [p.id, p.full_name || p.email || null])
        );
      } catch (_) { /* tolerate */ }
    }

    const duplicates = [];
    let has_open = false;
    let has_recent_closed = false;

    for (const v of (vios || [])) {
      // resolved_at set = closed even if current_stage still reads courtesy/certified.
      const isClosed = CLOSED_STAGES.has(v.current_stage) || !!v.resolved_at;
      const openedAt = v.opened_at ? new Date(v.opened_at).getTime() : null;
      const daysAgo = openedAt ? Math.floor((now - openedAt) / 86400000) : null;

      if (!isClosed) {
        has_open = true;
        duplicates.push({
          id: v.id,
          status: 'open',
          current_stage: v.current_stage,
          opened_at: v.opened_at,
          days_ago: daysAgo,
          opened_by: userEmailById.get(v.opened_by_user_id) || null,
          category_label: v.enforcement_categories && v.enforcement_categories.label,
          source: v.source,
        });
      } else {
        const resolvedAt = v.resolved_at ? new Date(v.resolved_at).getTime() : openedAt;
        const sinceResolved = resolvedAt ? now - resolvedAt : Infinity;
        if (sinceResolved <= THIRTY_DAYS_MS) {
          has_recent_closed = true;
          duplicates.push({
            id: v.id,
            status: 'recently_closed',
            current_stage: v.current_stage,
            opened_at: v.opened_at,
            resolved_at: v.resolved_at,
            days_ago: daysAgo,
            days_since_resolved: Math.floor(sinceResolved / 86400000),
            opened_by: userEmailById.get(v.opened_by_user_id) || null,
            category_label: v.enforcement_categories && v.enforcement_categories.label,
            source: v.source,
          });
        }
      }
    }

    res.json({ has_open, has_recent_closed, duplicates });
  } catch (err) {
    console.error('[duplicate-check]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/violations/manual', upload.array('photos', 6), async (req, res) => {
  try {
    const { requireActingUser } = require('./_acting_user');
    const actor = await requireActingUser(req, res);
    if (!actor) return;

    // Multipart fields come through as strings on req.body. multer.array()
    // attaches files as req.files.
    const body = req.body || {};
    const communityId = body.community_id;
    const propertyId = body.property_id;
    const categoryId = body.primary_category_id;
    const source = body.source || 'manual_entry'; // subtype label for notes
    const severity = body.severity || 'moderate'; // ['clean','minor','moderate','severe']
    const description = body.description || '';
    const files = req.files || [];

    // ---- Validation ------------------------------------------------------
    if (!communityId) return res.status(400).json({ error: 'community_id required' });
    if (!propertyId)  return res.status(400).json({ error: 'property_id required' });
    if (!categoryId)  return res.status(400).json({ error: 'primary_category_id required' });
    if (!['clean', 'minor', 'moderate', 'severe'].includes(severity)) {
      return res.status(400).json({ error: 'invalid severity (allowed: clean|minor|moderate|severe)' });
    }
    if (files.length > 6) {
      return res.status(400).json({ error: 'max 6 photos per manual violation' });
    }
    // A case never OPENS at Fine Assessed: a fine is assessed only by the fine
    // approver on a Certified case (Ed 2026-10-24). Refused before any write.
    if (body.override_stage === 'fine_assessed') {
      return res.status(409).json({ error: 'fine_requires_approval', message: 'A violation cannot be opened at Fine Assessed. A fine can only be assessed by the fine approver after a Certified §209 notice.' });
    }

    // Verify the property actually belongs to the named community — never
    // trust client-provided community_id without cross-check. This stops a
    // staff member from accidentally (or maliciously) filing a violation
    // against the wrong community's property.
    const { data: propRow, error: propErr } = await supabase
      .from('properties')
      .select('id, community_id')
      .eq('id', propertyId)
      .maybeSingle();
    if (propErr) {
      console.error('[enforcement.manual] property lookup failed:', propErr.message);
      return res.status(500).json({ error: safeErrorMessage(propErr) });
    }
    if (!propRow) return res.status(404).json({ error: 'property not found' });
    if (propRow.community_id !== communityId) {
      return res.status(400).json({ error: 'property does not belong to specified community' });
    }

    // ---- Self-help 10-day categories need the community's self-help authority
    // BEFORE the case is opened. The letter for them is drafted after the
    // response, so a missing config used to leave an open case with no letter
    // and no message to staff (Quail Ridge, 520 Shady Dale, 2026-10-06).
    {
      const sh = require('../lib/enforcement/self_help_config');
      const { data: catRow, error: catErr } = await supabase
        .from('enforcement_categories').select('slug, label').eq('id', categoryId).maybeSingle();
      if (catErr) {
        console.error('[enforcement.manual] category lookup failed:', catErr.message);
        return res.status(500).json({ error: safeErrorMessage(catErr) });
      }
      const remedy = catRow && sh.remedyFor(catRow.slug);
      if (remedy) {
        const { data: shComm, error: shErr } = await supabase
          .from('communities').select(sh.SELECT).eq('id', communityId).maybeSingle();
        if (shErr) {
          console.error('[enforcement.manual] self-help config lookup failed:', shErr.message);
          return res.status(500).json({ error: safeErrorMessage(shErr) });
        }
        const missing = sh.missingFields(shComm, remedy);
        if (missing.length) {
          console.warn('[enforcement.manual] refused self-help case: config missing', { communityId, propertyId, slug: catRow.slug, missing });
          return res.status(400).json({
            error: sh.explainMissing(shComm && shComm.name, catRow.label, missing),
            code: 'self_help_config_missing',
            missing,
          });
        }
      }
    }

    // ---- Server-side duplicate guard (race-condition backstop) -----------
    // The frontend modal also checks via GET /duplicate-check before submit,
    // but two operators could pass that check simultaneously and both
    // submit. This guard fires at INSERT time. Bypassed when the operator
    // explicitly sends allow_duplicate=true (i.e., they saw the warning and
    // confirmed it's intentional).
    const allowDuplicate = body.allow_duplicate === 'true' || body.allow_duplicate === true;
    if (!allowDuplicate) {
      const { data: existingOpen } = await supabase
        .from('violations')
        .select('id, current_stage, opened_at, opened_by_user_id, source')
        .eq('property_id', propertyId)
        .eq('primary_category_id', categoryId)
        .not('current_stage', 'in', '("cured","closed","voided")')
        .is('resolved_at', null)   // resolved_at IS NULL = the true open flag (cured rows keep their stage)
        .order('opened_at', { ascending: false })
        .limit(1);
      if (existingOpen && existingOpen.length > 0) {
        const e = existingOpen[0];
        const daysAgo = e.opened_at
          ? Math.floor((Date.now() - new Date(e.opened_at).getTime()) / 86400000)
          : null;
        // Cleanup any uploaded files BEFORE returning — multer already
        // wrote them to memory, but we haven't pushed to storage yet here.
        return res.status(409).json({
          error: 'duplicate_open_violation',
          message: 'An open violation already exists for this property in this category. Set allow_duplicate=true to file anyway.',
          existing_violation: {
            id: e.id,
            current_stage: e.current_stage,
            opened_at: e.opened_at,
            days_ago: daysAgo,
            source: e.source,
          },
        });
      }
    }

    // Resolve board priority for the (community, category) — same engine
    // path the inspection-driven flow uses. Falls back to 'standard' when
    // no row is configured.
    const priorityWeight = await _getPriorityWeight(communityId, categoryId);

    // ---- 1) Synthetic inspection wrapper -------------------------------
    // Migration 054 dropped 'spot_check' from the inspections.mode CHECK
    // (production allows 'drive_by','resale','mounted_camera' only). We use
    // 'drive_by' as the closest match and put the actual differentiator on
    // route_label ("Manual entry: <source>") so reports can still filter
    // manual entries from real drive-bys by route_label LIKE 'Manual %'.
    // A follow-up migration could re-add 'manual_entry' as a first-class
    // mode if Ed wants cleaner filtering at scale.
    const inspectionRouteLabel = `Manual entry: ${source.replace(/_/g, ' ')}`
      + (description ? ` — ${description.slice(0, 60)}` : '');
    const { data: inspection, error: insErr } = await supabase
      .from('inspections')
      .insert({
        community_id: communityId,
        operator_id: actor.id || null,
        mode: 'drive_by',
        route_label: inspectionRouteLabel.slice(0, 200),
        status: 'closed',                              // closes immediately
        started_at: new Date().toISOString(),
        ended_at:   new Date().toISOString(),
        notes: description || null,
      })
      .select('id')
      .single();
    if (insErr) {
      console.error('[enforcement.manual] inspection insert failed:', insErr.message);
      return res.status(500).json({ error: safeErrorMessage(insErr) });
    }
    const inspectionId = inspection.id;

    // ---- 2) Upload photos + 3) create photo rows + 4) observations ------
    // We collect observation ids so the violation can be linked to the
    // first one as the "opened_from_observation_id" anchor. Upload errors
    // are non-fatal IF at least one observation lands — manual violations
    // shouldn't be blocked by a single bad-camera-orientation photo.
    let firstObservationId = null;
    const uploadedPhotoCount = { ok: 0, failed: 0 };
    const uploadedPaths = []; // track for rollback on hard failure
    // For each successful upload, capture what we need to run the async AI
    // cross-check after the response is sent. We keep the buffer in scope
    // so the AI doesn't have to re-fetch from storage.
    const photoWork = []; // [{ observation_id, buffer, mime_type }, ...]

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const safeName = String(file.originalname || `photo_${i}.jpg`).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
      const storagePath = `inspections/${inspectionId}/${Date.now()}_${i}_${safeName}`;

      const { error: stErr } = await supabase.storage
        .from('documents')
        .upload(storagePath, file.buffer, {
          contentType: file.mimetype || 'image/jpeg',
          upsert: false,
        });
      if (stErr) {
        console.warn('[enforcement.manual] storage upload failed for photo', i, stErr.message);
        uploadedPhotoCount.failed++;
        continue;
      }
      uploadedPaths.push(storagePath);

      const { data: photoRow, error: phErr } = await supabase
        .from('inspection_photos')
        .insert({
          inspection_id: inspectionId,
          storage_path: storagePath,
          captured_at: new Date().toISOString(),
          // GPS / heading intentionally NULL — manual entries didn't capture
          // them and we don't want to fake values
          reviewer_confirmed_property_id: propertyId,
          reviewer_user_id: actor.id || null,
          reviewed_at: new Date().toISOString(),
          notes: 'Manual entry — staff-confirmed property',
        })
        .select('id')
        .single();
      if (phErr || !photoRow) {
        console.warn('[enforcement.manual] inspection_photo insert failed:', phErr && phErr.message);
        uploadedPhotoCount.failed++;
        continue;
      }

      const { data: obsRow, error: obsErr } = await supabase
        .from('property_observations')
        .insert({
          inspection_id: inspectionId,
          inspection_photo_id: photoRow.id,
          property_id: propertyId,
          community_id: communityId,
          category_id: categoryId,
          severity: severity,
          ai_description: null,
          reviewer_status: 'confirmed',                // staff entered it directly
          reviewer_user_id: actor.id || null,
          reviewer_notes: description || null,
          reviewed_at: new Date().toISOString(),
        })
        .select('id')
        .single();
      if (obsErr || !obsRow) {
        console.warn('[enforcement.manual] property_observation insert failed:', obsErr && obsErr.message);
        uploadedPhotoCount.failed++;
        continue;
      }

      if (!firstObservationId) firstObservationId = obsRow.id;
      uploadedPhotoCount.ok++;
      // Stash for the async AI cross-check below
      photoWork.push({
        observation_id: obsRow.id,
        buffer: file.buffer,
        mime_type: file.mimetype || 'image/jpeg',
      });
    }

    // ---- Fallback observation when no photos uploaded -------------------
    // Manual violations CAN be filed with description only (phone-in case).
    // In that case we create one observation without an inspection_photo_id.
    // Schema requires inspection_photo_id NOT NULL, so we have to create a
    // placeholder photo row with no storage_path... actually
    // inspection_photos.storage_path is NOT NULL too. So if no photos
    // uploaded, we MUST create at least a stub photo. We use a placeholder
    // path that we'll never actually fetch from storage.
    if (!firstObservationId) {
      const placeholderPath = `inspections/${inspectionId}/_no_photo_placeholder.txt`;
      const { data: stubPhoto, error: stubErr } = await supabase
        .from('inspection_photos')
        .insert({
          inspection_id: inspectionId,
          storage_path: placeholderPath,
          captured_at: new Date().toISOString(),
          reviewer_confirmed_property_id: propertyId,
          reviewer_user_id: actor.id || null,
          reviewed_at: new Date().toISOString(),
          notes: 'Manual entry without photo — description only',
        })
        .select('id')
        .single();
      if (stubErr || !stubPhoto) {
        console.error('[enforcement.manual] stub photo insert failed:', stubErr && stubErr.message);
        return res.status(500).json({ error: 'failed to record observation' });
      }
      const { data: stubObs, error: stubObsErr } = await supabase
        .from('property_observations')
        .insert({
          inspection_id: inspectionId,
          inspection_photo_id: stubPhoto.id,
          property_id: propertyId,
          community_id: communityId,
          category_id: categoryId,
          severity: severity,
          ai_description: null,
          reviewer_status: 'confirmed',
          reviewer_user_id: actor.id || null,
          reviewer_notes: description || 'Manual entry, no photo provided',
          reviewed_at: new Date().toISOString(),
        })
        .select('id')
        .single();
      if (stubObsErr || !stubObs) {
        console.error('[enforcement.manual] stub observation insert failed:', stubObsErr && stubObsErr.message);
        return res.status(500).json({ error: 'failed to record observation' });
      }
      firstObservationId = stubObs.id;
    }

    // ---- 5) Insert the violation ----------------------------------------
    // current_stage='courtesy_1' is the default starting point for manual
    // entries unless the staff explicitly overrides via body.override_stage.
    // quality_status='verified' — full weight, staff put eyes on it.
    const overrideStage = body.override_stage;
    const validStages = ['courtesy_1', 'courtesy_2', 'certified_209', 'fine_assessed'];
    // fine_assessed was refused at the top of this handler (Ed 2026-10-24).
    const stage = (overrideStage && validStages.includes(overrideStage) && overrideStage !== 'fine_assessed') ? overrideStage : 'courtesy_1';

    const { data: violation, error: vErr } = await supabase
      .from('violations')
      .insert({
        property_id: propertyId,
        community_id: communityId,
        opened_from_observation_id: firstObservationId,
        primary_category_id: categoryId,
        board_priority_at_open: (priorityWeight === 'disabled' || !priorityWeight) ? 'standard' : priorityWeight,
        current_stage: stage,
        current_stage_started_at: new Date().toISOString(),
        opened_at: new Date().toISOString(),
        opened_by_user_id: actor.id || null,
        source: 'manual_entry',
        quality_status: 'verified',          // staff entered directly = full weight
        confidence_weight: 1.0,
        reviewed_by_user_id: actor.id || null,
        reviewed_at: new Date().toISOString(),
        review_notes: description || `Manual entry via ${source}`,
      })
      .select('id, current_stage, opened_at')
      .single();
    if (vErr) {
      console.error('[enforcement.manual] violation insert failed:', vErr.message);
      // Roll back uploaded storage so we don't leak orphan files
      if (uploadedPaths.length > 0) {
        try { await supabase.storage.from('documents').remove(uploadedPaths); } catch (_) {}
      }
      // The open-violation unique index (migration 340) blocked a DUPLICATE:
      // there is already an open violation of this category at this property.
      // Don't leak the raw Postgres constraint text — tell staff the case
      // already exists and point them to it so they reissue/regenerate the
      // existing letter instead of opening a second case. (Ed 2026-07-30,
      // Martha: certified §209 reissue on 9607 Eaglewood Window AC Unit.)
      if (vErr.code === '23505' && /one_open_per_property_category/.test(vErr.message || '')) {
        let existingId = null, existingStage = null, label = 'that';
        try {
          const { data: ex } = await supabase.from('violations')
            .select('id, current_stage')
            .eq('property_id', propertyId).eq('primary_category_id', categoryId)
            .not('current_stage', 'in', '(cured,closed,voided)')
            .order('opened_at', { ascending: false }).limit(1).maybeSingle();
          if (ex) { existingId = ex.id; existingStage = ex.current_stage; }
          const { data: cat } = await supabase.from('enforcement_categories').select('label').eq('id', categoryId).maybeSingle();
          if (cat && cat.label) label = cat.label;
        } catch (_) {}
        return res.status(409).json({
          error: `There's already an open "${label}" violation at this property, so a second one can't be opened for the same issue. Open the existing case and use its Letter button to regenerate or reissue the notice.`,
          code: 'already_open',
          existing_violation_id: existingId,
          existing_stage: existingStage,
        });
      }
      return res.status(500).json({ error: safeErrorMessage(vErr) });
    }

    res.json({
      ok: true,
      violation_id: violation.id,
      current_stage: violation.current_stage,
      opened_at: violation.opened_at,
      inspection_id: inspectionId,
      photos_uploaded: uploadedPhotoCount.ok,
      photos_failed: uploadedPhotoCount.failed,
      observation_id: firstObservationId,
      board_priority: priorityWeight,
      ai_review_pending: photoWork.length > 0,
    });

    // ---- 5b) Draft the courtesy letter into the Drafts queue (fire-and-forget)
    // A manual violation must enter the same review -> print -> mail pipeline as
    // a drive capture; otherwise it's recorded but no notice ever goes out (Ed
    // 2026-07-02, Waterview 19718 Norfolk Ridge). Renders + uploads the letter
    // and logs a DRAFT interaction (status='draft') so it shows in Drafts. Runs
    // after the response so the operator isn't held on the PDF render.
    (async () => {
      try {
        const mailType = ['certified_209', 'fine_assessed'].includes(violation.current_stage) ? 'certified_mail' : 'first_class_mail';
        const r = await _draftLetterForBumpedViolation(
          {
            id: violation.id, property_id: propertyId, primary_category_id: categoryId,
            opened_at: violation.opened_at,
            board_priority_at_open: (priorityWeight === 'disabled' || !priorityWeight) ? 'standard' : priorityWeight,
            opened_from_observation_id: firstObservationId,
          },
          { stage: violation.current_stage, mail_type: mailType },
          communityId,
          {
            subject: `Violation letter (${violation.current_stage}) — manual entry (${source.replace(/_/g, ' ')})`,
            ai_description: (description && description.trim().length >= 10) ? description.trim() : undefined,
            severity,
          },
        );
        if (r && r.error) console.warn('[enforcement.manual] letter draft failed:', r.error);
        else console.log('[enforcement.manual] drafted courtesy letter for violation', violation.id);
      } catch (e) { console.warn('[enforcement.manual] letter draft threw:', e.message); }
    })();

    // ---- 6) Async AI cross-check (fire-and-forget) ----------------------
    // Runs AFTER the response is sent so the operator sees the violation
    // create immediately. For each manual photo: re-run categorizePhoto,
    // record AI's view alongside staff's, flag the violation if AI sees a
    // different category OR no violation at all. Low-confidence AI is
    // logged but doesn't flag (uncertain ≠ wrong).
    //
    // Errors here NEVER throw the response — we already returned. They
    // log + skip and the next photo is processed.
    if (photoWork.length > 0) {
      (async () => {
        try {
          // Load the full category list once so each call shares it
          const { data: catRows } = await supabase
            .from('enforcement_categories')
            .select('slug, label, description');
          const categories = (catRows || []).filter((c) => c.slug);

          // The staff's category in slug form — for the agree/disagree compare
          const staffCatRow = categories.find((c) => {
            // We have categoryId (UUID); look up its slug by re-fetching once
            return false; // placeholder; we'll resolve below
          });
          let staffCategorySlug = null;
          try {
            const { data: cRow } = await supabase
              .from('enforcement_categories')
              .select('slug')
              .eq('id', categoryId)
              .maybeSingle();
            staffCategorySlug = cRow && cRow.slug;
          } catch (_) {}

          // Pull community + property context for richer AI prompting
          let context = {};
          try {
            const [{ data: comm }, { data: prop }] = await Promise.all([
              supabase.from('communities').select('name').eq('id', communityId).maybeSingle(),
              supabase.from('properties').select('street_address').eq('id', propertyId).maybeSingle(),
            ]);
            if (comm) context.community_name = comm.name;
            if (prop) context.property_address = prop.street_address;
          } catch (_) {}

          let disagreementCount = 0;
          const disagreementNotes = [];

          for (const p of photoWork) {
            try {
              const ai = await categorizePhoto({
                image_buffer: p.buffer,
                image_media_type: p.mime_type,
                categories,
                context,
              });
              if (!ai) {
                console.warn('[enforcement.manual] AI returned null for obs', p.observation_id);
                continue;
              }

              // Persist AI's view onto the observation alongside staff's
              await supabase
                .from('property_observations')
                .update({
                  ai_description: ai.description || null,
                  ai_recommended_action: ai.recommended_action || null,
                  ai_confidence: ai.confidence || null,
                })
                .eq('id', p.observation_id);

              // Agree/disagree analysis. Only treat as disagreement when AI
              // confidence is medium or high — low-confidence AI = "I'm not
              // sure" which doesn't override staff judgment.
              if (ai.confidence === 'low') continue;

              if (ai.is_violation === false || ai.severity === 'clean') {
                disagreementCount++;
                disagreementNotes.push(
                  `AI (${ai.confidence}) doesn't see a violation in this photo: "${(ai.description || '').slice(0, 120)}"`
                );
                continue;
              }

              if (staffCategorySlug && ai.category_slug && ai.category_slug !== staffCategorySlug) {
                disagreementCount++;
                disagreementNotes.push(
                  `AI (${ai.confidence}) sees ${ai.category_slug} not ${staffCategorySlug}: "${(ai.description || '').slice(0, 120)}"`
                );
              }
            } catch (perPhotoErr) {
              console.warn('[enforcement.manual] AI cross-check failed for obs', p.observation_id, perPhotoErr.message);
            }
          }

          // If ANY photo had a real disagreement, flag the violation for
          // re-review and append AI's view to review_notes. Staff's
          // assessment is preserved (we never overwrite their category or
          // current_stage) — we just surface the disagreement.
          if (disagreementCount > 0) {
            try {
              const { data: existing } = await supabase
                .from('violations')
                .select('review_notes')
                .eq('id', violation.id)
                .maybeSingle();
              const priorNotes = (existing && existing.review_notes) || '';
              const aiSummary = `[AI cross-check ${new Date().toISOString().slice(0, 10)}] `
                + `${disagreementCount}/${photoWork.length} photo${photoWork.length === 1 ? '' : 's'} `
                + `flagged disagreement. ${disagreementNotes.join(' · ')}`;
              const newNotes = priorNotes ? `${priorNotes}\n\n${aiSummary}` : aiSummary;
              await supabase
                .from('violations')
                .update({
                  quality_status: 'flagged_internal',
                  review_notes: newNotes.slice(0, 3000), // cap to avoid runaway
                })
                .eq('id', violation.id);
              console.log('[enforcement.manual] AI flagged violation', violation.id,
                'with', disagreementCount, 'disagreement(s)');
            } catch (flagErr) {
              console.error('[enforcement.manual] failed to flag violation', violation.id, flagErr.message);
            }
          } else {
            console.log('[enforcement.manual] AI agrees with staff on violation', violation.id);
          }
        } catch (asyncErr) {
          console.error('[enforcement.manual] async AI cross-check failed:', asyncErr.message);
        }
      })();
    }
  } catch (err) {
    console.error('[enforcement.manual] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/generate-letter', express.json(), async (req, res) => {
  // Hoisted so the catch block can name the stage in its friendly error. Was a
  // block-scoped const inside try → the catch's `letterType` reference threw
  // "ReferenceError: letterType is not defined", turning every validation
  // failure into a raw 500 crash instead of the actionable 400 message.
  // (Ed 2026-07-21 — Waterview certified letters "wouldn't download/print".)
  let letterType = null;
  try {
    const body = req.body || {};
    const violationId = body.violation_id;
    const forceRegenerate = !!body.force_regenerate;
    if (!violationId) return res.status(400).json({ error: 'violation_id required' });

    // Fetch violation + property + community + category in one round trip.
    // slug is needed so we can dispatch force-mow 10-day letters to the
    // dedicated renderer (lib/lawn_force_mow_renderer.js) instead of the
    // standard §209 violation_letter pipeline. Different statutory
    // structure, different community-config requirements.
    const { data: violation, error: vErr } = await supabase
      .from('violations')
      .select(`
        id, property_id, community_id, current_stage, cure_period_ends_at, cure_days_override,
        opened_at, opened_from_observation_id, primary_category_id, board_priority_at_open, quality_status, source,
        enforcement_categories ( slug, label, description ),
        communities ( name )
      `)
      .eq('id', violationId)
      .maybeSingle();
    if (vErr || !violation) return res.status(404).json({ error: 'violation not found' });

    // APPROVAL AT LETTER TIME (Ed 2026-07-30): the raw AI-flag flood must never
    // AUTO-draft letters — that's blocked at the source (AUTO_DRAFT_LETTERS_ON_
    // INSPECTION=false in api/inspections.js). But this endpoint is only ever
    // reached by a deliberate staff action (the "Generate letter" button, behind
    // the staff gate). A human choosing to draft a letter for a violation IS the
    // review of it — so instead of REFUSING an unreviewed AI violation (which
    // just dead-ended staff mid-edit with "not approved"), we record the click
    // as the approval: mark it verified, stamped with who + when, then proceed.
    // Vantaca/manual violations are already established cases and skip this.
    if (violation.quality_status === 'unreviewed' && violation.source === 'trustEd_native') {
      try {
        const { getActingUser } = require('./_acting_user');
        const actor = await getActingUser(req).catch(() => null);
        await supabase.from('violations').update({
          quality_status: 'verified',
          reviewed_by_user_id: actor ? actor.id : null,
          reviewed_at: new Date().toISOString(),
        }).eq('id', violation.id);
        violation.quality_status = 'verified';
      } catch (e) {
        console.warn('[generate-letter] auto-verify on letter generation failed (non-fatal):', e.message);
      }
    }

    // Self-help 10-day tracks (lawn force-mow, trash cleanup) use the dedicated
    // renderer, not the standard §209 courtesy pipeline. Detected up front so
    // the stage cache below can be bypassed — a self-help letter is NOT a
    // stage letter, so a prior cached courtesy/§209 PDF must never be served
    // for it (the Abigail bug: the property held a stale courtesy_1 draft).
    const categorySlug = violation.enforcement_categories && violation.enforcement_categories.slug;
    const isSelfHelp10Day = categorySlug === 'lawn_force_mow_10day' || categorySlug === 'trash_cleanup_10day' || categorySlug === 'tree_hazard_10day';
    const selfHelpRemedy = categorySlug === 'trash_cleanup_10day' ? 'cleanup'
                         : categorySlug === 'tree_hazard_10day' ? 'tree'
                         : 'lawn';

    // Map stage to interaction type
    const stageToType = {
      courtesy_1:    'letter_courtesy_1',
      courtesy_2:    'letter_courtesy_2',
      certified_209: 'letter_209',
      fine_assessed: 'letter_209',  // fines piggyback on §209 letter shell
    };
    letterType = stageToType[violation.current_stage];
    if (!letterType) {
      return res.status(400).json({ error: `violation is in stage '${violation.current_stage}' — no letter applies` });
    }

    // Check for an existing letter interaction at this stage.
    const { data: priorLetter } = await supabase
      .from('interactions')
      .select('id, subject, content, sent_at')
      .eq('violation_id', violationId)
      .eq('type', letterType)
      .order('sent_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (priorLetter && priorLetter.content && !forceRegenerate && !isSelfHelp10Day) {
      // Cached path: return the existing signed URL. Skipped for self-help
      // letters — they're not stage-cached, so always render fresh.
      const { data: sd } = await supabase.storage.from(LETTERS_BUCKET).createSignedUrl(priorLetter.content, 60 * 60);
      if (sd && sd.signedUrl) {
        return res.json({ ok: true, regenerated: false, letter_url: sd.signedUrl, interaction_id: priorLetter.id });
      }
    }

    // Force-regenerate path: schedule deletion of prior interaction + PDF,
    // but only EXECUTE the deletion after the new letter has been successfully
    // rendered + uploaded + inserted (see end of handler). Without this
    // atomic guarantee, a render error mid-way leaves the violation with no
    // interaction at all — the letter disappears from BOTH Drafts queue and
    // Mail Queue and the operator can't recover. (Ed hit this on 2026-05-20:
    // regenerated a letter, render threw, letter vanished from both queues.)
    // CRITICAL: a letter that was already SENT is a permanent, immutable record
    // of what the homeowner received — it must NEVER be deleted or overwritten by
    // a regenerate. (Root cause of the lost Still Creek sent PDFs, Ed 2026-07-18:
    // regenerate grabbed the prior letter with no status filter and deleted it,
    // sent letters included.) Only a still-unsent DRAFT may be replaced. If the
    // prior is sent, we leave it fully intact and the new render becomes a fresh
    // re-notice draft alongside the sealed sent record.
    let priorToDelete = null;
    if (forceRegenerate && priorLetter && !priorLetter.sent_at) {
      priorToDelete = priorLetter;
    }

    // Fetch property + owner from the view
    const { data: pRow, error: pErr } = await supabase
      .from('v_current_property_owners')
      .select('property_id, street_address, unit, city, state, zip, lot_number, owner_name, owner_email, owner_phone, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip')
      .eq('property_id', violation.property_id)
      .maybeSingle();
    if (pErr || !pRow) return res.status(404).json({ error: 'property not found' });

    // Latest confirmed observation for evidence photo.
    // Photo download has TWO fallback paths:
    //   1. violation.opened_from_observation_id (the canonical path)
    //   2. Most recent inspection_photo at this property — used when (1)
    //      got nulled by ON DELETE SET NULL (i.e., earlier inspection
    //      was discarded but the violation/letter survived).
    let observation = null;
    let photoBuffer = null;
    let photoStoragePath = null;
    if (violation.opened_from_observation_id) {
      const { data: obs } = await supabase
        .from('property_observations')
        .select('id, ai_description, reviewer_notes, severity, created_at, inspection_photo_id, inspection_photos(captured_at, storage_path)')
        .eq('id', violation.opened_from_observation_id)
        .maybeSingle();
      if (obs) {
        // For manual entries the AI cross-check may not have finished yet
        // (it's async, ~3-6 sec after submit). Fall back to the staff's
        // reviewer_notes (what they typed in the Description field) so the
        // letter renderer's required-min-10-chars validator passes.
        // Final fallback: a generic placeholder so a letter can still be
        // drafted even if neither AI nor staff entered text — better to
        // have a draftable letter than block the workflow entirely.
        const description = obs.ai_description
          || obs.reviewer_notes
          || `Condition observed at the property consistent with ${(violation.enforcement_categories && violation.enforcement_categories.label) || 'the noted category'}.`;
        // Freshest evidence: the latest re-inspection photo + date, not the
        // opening observation's, so a continued violation's letter shows NOW.
        // (Ed 2026-09-08.)
        const { latestEvidence } = require('../lib/enforcement/latest_evidence');
        const ev = await latestEvidence(supabase, violation.id, obs);
        observation = {
          ai_description: description,
          severity: obs.severity,
          captured_at: ev.captured_at || obs.created_at,
        };
        if (ev.storage_path) photoStoragePath = ev.storage_path;
      }
    }
    // Fallback: pull the most recent close-up/single inspection_photo
    // confirmed at this property for this category. Saves the letter from
    // going photo-less when the original observation was deleted.
    if (!photoStoragePath) {
      try {
        const { data: latestPhoto } = await supabase
          .from('inspection_photos')
          .select('storage_path, captured_at')
          .eq('reviewer_confirmed_property_id', violation.property_id)
          .in('photo_role', ['close_up', 'single'])
          .order('captured_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (latestPhoto && latestPhoto.storage_path) {
          photoStoragePath = latestPhoto.storage_path;
          if (!observation) {
            observation = { captured_at: latestPhoto.captured_at };
          }
        }
      } catch (_) {}
    }
    if (photoStoragePath) {
      try {
        const { data: dl } = await supabase.storage
          .from('documents')
          .download(photoStoragePath);
        if (dl) {
          const ab = await dl.arrayBuffer();
          photoBuffer = Buffer.from(ab);
        }
      } catch (e) {
        console.warn('[letter] photo download failed:', e.message);
      }
    }

    // Final description guarantee. Imported/carryover violations (e.g. 68 of
    // Waterview's 70 certified §209 cases came over from Vantaca) have NO trustEd
    // observation, so `observation` is still null here and the letter validator
    // rejects it ("ai_description required"). The category label IS the violation
    // for these, so fall back to a category-based finding — same wording as the
    // has-observation fallback above. Uses the label ONLY (never the category's
    // internal `description`, which holds staff/enforcement notes). This lets
    // staff produce the letter when they choose to; it does not auto-send.
    if (!observation || !observation.ai_description || String(observation.ai_description).trim().length < 10) {
      const catLabel = (violation.enforcement_categories && violation.enforcement_categories.label) || 'the noted deed restriction';
      observation = { ...(observation || {}), ai_description: `Condition observed at the property consistent with ${catLabel}.` };
    }

    // Phase 7 — enrich context for the new template
    //   - community.legal_name (HOA primary header)
    //   - community.letter_sender_name / _title (per-community sign-off override)
    //   - governing_doc (community_enforcement_priorities row for this category)
    //   - prior_violations (history list rendered on §209 letters)
    let commLegalName = null;
    let commAuthorityCitation = null;
    const commLetterFees = { c1: null, c2: null, c209: null, fine: null, curec1: null, curec2: null, curec209: null };
    // Force-mow community config (migration 126) — only used when the
    // category is lawn_force_mow_10day. Captured here so we only round-trip
    // the communities table once.
    const commForceMow = {
      declaration_doc_number:  null,
      declaration_county:      null,
      declaration_short_name:  null,
      force_mow_section_full:  null,
      cleanup_section_full:    null,
      force_mow_admin_fee_cents: null,
    };
    let senderName = body.sender_name || null;
    let senderTitle = body.sender_title || null;
    try {
      const { data: comm } = await supabase
        .from('communities')
        .select('name, legal_name, letter_sender_name, letter_sender_title, enforcement_authority_citation, letter_fee_courtesy_1_cents, letter_fee_courtesy_2_cents, letter_fee_certified_209_cents, letter_fee_fine_assessed_cents, letter_cure_days_courtesy_1, letter_cure_days_courtesy_2, letter_cure_days_certified_209, declaration_doc_number, declaration_county, declaration_short_name, force_mow_section_full, cleanup_section_full, force_mow_admin_fee_cents')
        .eq('id', violation.community_id)
        .maybeSingle();
      if (comm) {
        commLegalName = comm.legal_name || null;
        commAuthorityCitation = comm.enforcement_authority_citation || null;
        commLetterFees.c1       = comm.letter_fee_courtesy_1_cents;
        commLetterFees.c2       = comm.letter_fee_courtesy_2_cents;
        commLetterFees.c209     = comm.letter_fee_certified_209_cents;
        commLetterFees.fine     = comm.letter_fee_fine_assessed_cents;
        commLetterFees.curec1   = comm.letter_cure_days_courtesy_1;
        commLetterFees.curec2   = comm.letter_cure_days_courtesy_2;
        commLetterFees.curec209 = comm.letter_cure_days_certified_209;
        if (!senderName)  senderName  = comm.letter_sender_name || null;
        if (!senderTitle) senderTitle = comm.letter_sender_title || null;
        commForceMow.declaration_doc_number   = comm.declaration_doc_number || null;
        commForceMow.declaration_county       = comm.declaration_county || null;
        commForceMow.declaration_short_name   = comm.declaration_short_name || comm.name || null;
        commForceMow.force_mow_section_full   = comm.force_mow_section_full || null;
        commForceMow.cleanup_section_full     = comm.cleanup_section_full || null;
        commForceMow.force_mow_admin_fee_cents = (comm.force_mow_admin_fee_cents != null) ? comm.force_mow_admin_fee_cents : 2500;
      }
    } catch (_) {}

    let govDoc = null;
    try {
      const { data: prio } = await supabase
        .from('community_enforcement_priorities')
        .select('governing_doc_reference, governing_doc_section_title, governing_doc_quote, governing_doc_page')
        .eq('community_id', violation.community_id)
        .eq('category_id', violation.primary_category_id)
        .is('end_date', null)
        .maybeSingle();
      if (prio && (prio.governing_doc_reference || prio.governing_doc_section_title || prio.governing_doc_quote)) {
        govDoc = {
          reference:     prio.governing_doc_reference,
          section_title: prio.governing_doc_section_title,
          quote:         prio.governing_doc_quote,
          page:          prio.governing_doc_page,
        };
      }
    } catch (_) {}

    // Auto-lookup the governing-doc section from the community's CC&Rs in the
    // knowledge substrate. Only fires when the manual override above didn't
    // produce a citation. Returns null silently if no doc / no key / no match.
    if (!govDoc) {
      try {
        const { lookupGoverningDoc } = require('../lib/enforcement/governing_doc_lookup');
        const auto = await lookupGoverningDoc({
          communityId:         violation.community_id,
          categorySlug:        violation.enforcement_categories && violation.enforcement_categories.slug,
          categoryLabel:       violation.enforcement_categories && violation.enforcement_categories.label,
          categoryDescription: violation.enforcement_categories && violation.enforcement_categories.description,
          aiDescription:       observation && observation.ai_description,
        });
        if (auto) {
          govDoc = {
            reference:      auto.reference,
            section_title:  auto.section_title,
            quote:          auto.quote,
            page:           auto.page,
            document_title: auto.document_title,
          };
        }
      } catch (_) {}
    }

    let priorViolations = [];
    try {
      const yearAgo = new Date(); yearAgo.setMonth(yearAgo.getMonth() - 12);
      const { data: pv } = await supabase
        .from('violations')
        .select('opened_at, current_stage')
        .eq('property_id', violation.property_id)
        .eq('primary_category_id', violation.primary_category_id)
        .neq('id', violation.id)
        .gte('opened_at', yearAgo.toISOString())
        // A §209 letter must only cite prior notices that STILL STAND. A
        // voided/cured/closed notice is not a valid prior — citing it as the
        // basis for escalation is indefensible (17715 Sunset River Lane, two
        // voided notices printed under a certified letter, 2026-06-29). Mirror
        // the escalation query (_getRecentSameCategory): exclude terminal stages
        // AND any row with resolved_at set (voided/cured rows keep their
        // courtesy/certified current_stage; resolved_at IS NULL is the true
        // "still stands" flag).
        .not('current_stage', 'in', '(cured,closed,voided)')
        .is('resolved_at', null)
        .neq('quality_status', 'superseded')
        .order('opened_at', { ascending: false })
        .limit(10);
      priorViolations = pv || [];
    } catch (_) {}

    // ----- DISPATCH: force-mow 10-day letter has its own renderer -------
    // The lawn_force_mow_10day track is governed by §202.018 / Declaration
    // self-help, not the standard §209 escalation pipeline. Different
    // statutory wording, different required community-config fields, locked
    // gold-standard template per CLAUDE.md catastrophic-output discipline.
    // We branch here so the self-help categories (detected above) get the
    // dedicated renderer; all other categories fall through to the standard
    // violation_letter path. Each remedy cites its OWN Declaration article —
    // no fallback between force-mow and cleanup.
    let pdfBuffer = null;
    if (isSelfHelp10Day) {
      // Validate community has the declaration fields populated for THIS
      // remedy. Without them we can't cite the right Article or doc number —
      // too risky to draft with placeholders on a certified self-help notice.
      const authorizingSection = selfHelpRemedy === 'cleanup'
        ? commForceMow.cleanup_section_full
        : commForceMow.force_mow_section_full;
      const sectionField = selfHelpRemedy === 'cleanup' ? 'cleanup_section_full' : 'force_mow_section_full';
      const missing = [];
      if (!commForceMow.declaration_doc_number)  missing.push('declaration_doc_number');
      if (!commForceMow.declaration_county)      missing.push('declaration_county');
      if (!authorizingSection)                   missing.push(sectionField);
      if (missing.length > 0) {
        return res.status(400).json({
          error: `${selfHelpRemedy === 'cleanup' ? 'cleanup' : 'force-mow'} letter requires community self-help config that is not yet set: `
                 + missing.join(', ')
                 + `. Set these in Community Profile → Self-help letters for ${(violation.communities && violation.communities.name) || 'this community'}, then retry.`,
          missing_fields: missing,
        });
      }

      const today = new Date();
      const todayIso = today.toISOString().slice(0, 10);
      // Observation date — fall back to the violation's opened_at when the
      // observation captured_at is missing
      const obsDateRaw = (observation && observation.captured_at) || violation.opened_at;
      const obsIso = obsDateRaw ? new Date(obsDateRaw).toISOString().slice(0, 10) : todayIso;

      // Owner block: name on line 1, mailing address on subsequent lines.
      // Handles owner-occupied (mailing == property) and rentals
      // (separate mailing line via alt_mailing_address_block, set on the
      // optional field — schema allows null).
      const ownerName = pRow.owner_name || 'Property Owner';
      const propAddr = `${pRow.street_address || ''}${pRow.unit ? ' #' + pRow.unit : ''}`;
      const cityStateZip = `${pRow.city || ''}, ${pRow.state || 'TX'} ${pRow.zip || ''}`.replace(/\s+,/g, ',').trim();
      // Address lines from the one mailing-address resolver (mig 549).
      const homeownerBlock = [ownerName, ...mailingAddressOf(pRow, pRow).lines].join('\n');
      const propertyAddressFull = `${propAddr}, ${cityStateZip}`;

      // Hearing-rights gating: §209.006-007 paragraph required when no
      // prior notice for the same violation in the past 6 months. Look at
      // interactions for this property + category to compute it. Defaults
      // to TRUE (safer to include the disclosure than omit it).
      let includeHearingRights = true;
      try {
        const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();
        const { data: priorNotices } = await supabase
          .from('interactions')
          .select('id, sent_at')
          .eq('property_id', violation.property_id)
          .gte('sent_at', sixMonthsAgo)
          .in('type', ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_force_mow_10day']);
        // Cross-reference to violations of the same category — only count
        // letters tied to a force-mow violation here
        if (priorNotices && priorNotices.length > 0) {
          const { data: sameCatVios } = await supabase
            .from('violations')
            .select('id')
            .eq('property_id', violation.property_id)
            .eq('primary_category_id', violation.primary_category_id)
            .gte('opened_at', sixMonthsAgo);
          // Conservative: any same-category violation in window OR any
          // recent letter → suppress (already informed)
          if ((sameCatVios && sameCatVios.length > 0) || priorNotices.length > 0) {
            // Strict reading of §209: NO notice for SAME violation in 6mo
            // means we can omit. Easier to be safe and include — attorney
            // can scrub on review if they want it leaner.
            includeHearingRights = true;
          }
        }
      } catch (_) { /* default TRUE */ }

      const feeCents = commForceMow.force_mow_admin_fee_cents != null ? commForceMow.force_mow_admin_fee_cents : 2500;
      const feeFormatted = `$${(feeCents / 100).toFixed(2)}`;

      const forceMowInput = {
        community_legal_name:    commLegalName || (violation.communities && violation.communities.name) || 'the Association',
        community_short_name:    commForceMow.declaration_short_name,
        letter_date:             todayIso,
        homeowner_names_block:   homeownerBlock,
        property_address_full:   propertyAddressFull,
        property_address_short:  propAddr,
        declaration_doc_number:  commForceMow.declaration_doc_number,
        declaration_county:      commForceMow.declaration_county,
        declaration_section_full: authorizingSection,
        observation_date:        obsIso,
        observed_condition:      (observation && observation.ai_description) || (
            selfHelpRemedy === 'cleanup' ? 'Accumulation of trash, debris, and unsightly materials on the Lot.'
          : selfHelpRemedy === 'tree'    ? 'A dead, failing, or hazardous tree on the Lot is at risk of falling, creating an unsafe condition that endangers persons and property.'
          : 'Lawn in need of mowing, edging, and weed control consistent with the standard maintained by the community.'),
        admin_fee_amount:        feeFormatted,
        include_hearing_rights:  includeHearingRights,
        remedy_mode:             selfHelpRemedy,
        // Evidence photo of the condition (downloaded above as photoBuffer)
        photo_buffer:            photoBuffer || null,
        photo_captured_at:       (observation && observation.captured_at) || null,
      };

      try {
        pdfBuffer = await renderForceMowLetterPdf(forceMowInput);
      } catch (renderErr) {
        console.error('[enforcement.generate-letter] self-help render failed:', renderErr.message);
        return res.status(500).json({
          error: 'self-help letter render failed',
          detail: renderErr.message,
          code: renderErr.code || null,
        });
      }
    } else {
    // Generate the PDF (standard violation letter)
    pdfBuffer = await renderViolationLetterPdf({
      violation: {
        id: violation.id,
        current_stage: violation.current_stage,
        cure_period_ends_at: violation.cure_period_ends_at,
        opened_at: violation.opened_at,
        category_label: violation.enforcement_categories && violation.enforcement_categories.label,
        category_description: violation.enforcement_categories && violation.enforcement_categories.description,
        board_priority_at_open: violation.board_priority_at_open,
      },
      fixed_cure_by: (violation.current_stage === 'courtesy_2' && !(Number(violation.cure_days_override) > 0)) ? (violation.cure_period_ends_at || null) : null,
      cure_days_override: violation.cure_days_override || null, // migration 247 — operator grace override
      property: {
        street_address: pRow.street_address,
        unit:           pRow.unit,
        city:           pRow.city,
        state:          pRow.state,
        zip:            pRow.zip,
        lot_number:     pRow.lot_number,
      },
      owner: {
        full_name: pRow.owner_name,
        // The one mailing-address resolver (lib/mail/mailing_address.js, mig 549):
        // the owner's mailing address, else the whole property address when no
        // mailing address is on file (owner-occupied), so the validator's
        // "required" rule doesn't block letter generation.
        mailing_address: mailingAddressOf(pRow, pRow).text,
      },
      community: {
        name:       violation.communities && violation.communities.name,
        legal_name: commLegalName,
        enforcement_authority_citation: commAuthorityCitation,
        letter_fee_courtesy_1_cents:    commLetterFees.c1,
        letter_fee_courtesy_2_cents:    commLetterFees.c2,
        letter_fee_certified_209_cents: commLetterFees.c209,
        letter_fee_fine_assessed_cents: commLetterFees.fine,
        letter_cure_days_courtesy_1:    commLetterFees.curec1,
        letter_cure_days_courtesy_2:    commLetterFees.curec2,
        letter_cure_days_certified_209: commLetterFees.curec209,
      },
      observation,
      governing_doc:    govDoc,
      prior_violations: priorViolations,
      photo_buffer:     photoBuffer,
      options: {
        sender_name:  senderName,
        sender_title: senderTitle,
      },
    });
    } // end else (standard violation letter path)

    // Upload to storage bucket. Path: violation_id/stage-yyyymmdd-HHMMSS.pdf
    await _ensureLettersBucket();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const storagePath = `${violation.id}/${violation.current_stage}-${stamp}.pdf`;
    const { error: upErr } = await supabase.storage
      .from(LETTERS_BUCKET)
      .upload(storagePath, pdfBuffer, { contentType: 'application/pdf', upsert: false });
    if (upErr) return res.status(500).json({ error: 'upload failed: ' + upErr.message });

    // Record the interaction. Mail method depends on stage.
    const isCertified = violation.current_stage === 'certified_209' || violation.current_stage === 'fine_assessed';
    const { data: inter, error: iErr } = await supabase
      .from('interactions')
      .insert({
        community_id:    violation.community_id,
        property_id:     violation.property_id,
        violation_id:    violation.id,
        observation_id:  violation.opened_from_observation_id,
        type:            letterType,
        direction:       'outbound',
        subject:         isSelfHelp10Day
          ? `10-day certified ${selfHelpRemedy === 'cleanup' ? 'cleanup' : 'force-mow'} letter`
          : `Violation letter (${violation.current_stage})`,
        content:         storagePath,         // canonical storage location; signed URLs derived on demand
        // Self-help 10-day notices always go certified, regardless of stage.
        delivery_method: (isCertified || isSelfHelp10Day) ? 'certified_mail' : 'first_class_mail',
        status:          'draft',             // explicit — regenerated letters always go to the Drafts queue
        // sent_at stays NULL — only stamped at lock-and-batch (postmark time)
      })
      .select()
      .single();
    if (iErr) return res.status(500).json({ error: 'interaction insert failed: ' + iErr.message });

    // ATOMIC REGENERATE: only NOW that the new interaction is safely in the
    // database do we delete the prior one (and its storage PDF). If anything
    // above this point threw, the prior letter survives — operator can find
    // it back in Drafts queue or Mail Queue.
    if (priorToDelete) {
      if (priorToDelete.content && /\.pdf$/i.test(String(priorToDelete.content))) {
        try { await supabase.storage.from('violation-letters').remove([priorToDelete.content]); } catch (_) {}
      }
      try {
        await supabase.from('interactions').delete().eq('id', priorToDelete.id);
      } catch (e) {
        console.warn('[enforcement.generate-letter] post-insert delete of prior interaction failed:', e.message);
      }
    }

    // Sweep any OTHER draft letters for this violation. A violation has ONE
    // current stage, so a draft at a DIFFERENT stage — left behind when a
    // reduce/advance changed the stage — is stale. priorToDelete above only
    // catches a same-stage prior; without this sweep the Drafts queue shows two
    // letters for one violation (Ed 2026-06-26: Erika Helms had a stale
    // courtesy_2 draft sitting next to the live courtesy_1).
    try {
      const { data: staleDrafts } = await supabase
        .from('interactions')
        .select('id, content')
        .eq('violation_id', violation.id)
        .eq('status', 'draft')
        .like('type', 'letter_%')
        .neq('id', inter.id);
      for (const s of (staleDrafts || [])) {
        if (s.content && /\.pdf$/i.test(String(s.content))) {
          try { await supabase.storage.from('violation-letters').remove([s.content]); } catch (_) {}
        }
        try { await supabase.from('interactions').delete().eq('id', s.id); } catch (_) {}
      }
    } catch (e) { console.warn('[enforcement.generate-letter] stale-draft sweep failed:', e.message); }

    // Signed URL for immediate download
    const { data: sd } = await supabase.storage.from(LETTERS_BUCKET).createSignedUrl(storagePath, 60 * 60);

    res.json({
      ok: true,
      regenerated: true,
      violation_id: violation.id,
      interaction_id: inter.id,
      letter_url: sd && sd.signedUrl,
      letter_type: letterType,
      delivery_method: isCertified ? 'certified_mail' : 'first_class_mail',
      mailed_to: mailingAddressOf(pRow, pRow).text,
    });
  } catch (err) {
    // Validation failures are OPERATOR-actionable, not server faults. Surface the
    // specific reasons in plain language (never a blank "an error") + a clear
    // next step, and return 400 so it doesn't read as a crash. The imported-
    // violation-can't-certify case is the common one. (Ed 2026-07-14.)
    if (err && Array.isArray(err.validationErrors) && err.validationErrors.length) {
      const reasons = err.validationErrors;
      const noPriors = reasons.some((r) => /prior_notices is empty/i.test(r));
      const plain = reasons.map((r) => r
        .replace(/^violations\[\d+\]\.?\s*/i, '')
        .replace(/ai_description required.*/i, 'no written description of what was observed')
        .replace(/observation_captured_at required.*/i, 'no observation date on record')
        .replace(/prior_notices is empty.*/i, 'no prior courtesy/notice history recorded in trustEd (a §209 certified letter must cite documented prior contact)'));
      const stageName = letterType === 'letter_209' ? 'certified §209' : (letterType || '').replace('letter_', '').replace('_', ' ');
      const hint = noPriors
        ? 'This violation was imported (e.g. from Vantaca), so trustEd has no prior-notice trail to cite. Record the prior notices on this violation, or issue the certified letter manually with today\'s date.'
        : 'Add the missing details on the violation, then retry.';
      return res.status(400).json({
        // Fold the actionable next step INTO error so every call site that shows
        // j.error surfaces the full plain-language reason (not a blank "an error").
        error: `This ${stageName} letter can't be drafted from trustEd yet:\n• ${plain.join('\n• ')}\n\n→ ${hint}`,
        validation_errors: reasons,
        stage: 'letter_validation',
        hint,
      });
    }
    console.error('[enforcement.generate-letter]', err);
    console.error('[enforcement.generate-letter] stack:', err.stack);
    res.status(500).json({
      error: err.message,
      stage: 'letter_render',
      hint: 'Letter render failed. The prior letter (if any) is preserved in its original queue. Check server logs for the stack trace.',
    });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/drafts
//   Query params: ?community_id=  ?inspection_id=  ?limit=50
//   Returns DRAFT interactions (subject starts with '[DRAFT]') + joined
//   violation + property + photo data, ready for the review UI.
//
//   Subject prefix '[DRAFT]' is the gate set in Phase 6c. When a letter is
//   approved + sent (POST /approve-draft below), the prefix is removed and
//   sent_at is bumped to the approval time, so the same interactions
//   row represents the actual send event.
// ---------------------------------------------------------------------------
router.get('/drafts', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    const inspectionId = req.query.inspection_id;
    const limit = Math.min(200, Number(req.query.limit) || 50);
    const offset = Math.max(0, Number(req.query.offset) || 0);

    // Match ONLY real violation-letter types. `letter_%` (used before) also caught
    // `letter_other` — orphaned non-violation letters with no violation/property
    // that render blank ("letter not ready") and sort to the top (Ed 2026-07-17).
    const DRAFT_LETTER_TYPES = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_postcard_reminder'];

    // Total count for the same filter so the UI can page with "X of Y" and never
    // silently cap (Ed 2026-07-17). Each page stays small — loading all 200+ at
    // once blanked the view, so the client pages with Load more.
    let countQ = supabase.from('interactions').select('id', { count: 'exact', head: true })
      .eq('status', 'draft').in('type', DRAFT_LETTER_TYPES);
    if (communityId) countQ = countQ.eq('community_id', communityId);
    if (inspectionId) countQ = countQ.eq('inspection_id', inspectionId);
    const { count: total } = await countQ;

    let q = supabase
      .from('interactions')
      .select(`
        id, subject, content, type, delivery_method, sent_at, created_at, status,
        community_id, property_id, violation_id, observation_id, inspection_id,
        bundle_id, letter_fee_cents
      `)
      .eq('status', 'draft')
      // Violation-letter drafts ONLY (not letter_other / email drafts, which have
      // no violation and render blank).
      .in('type', DRAFT_LETTER_TYPES)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (communityId) q = q.eq('community_id', communityId);
    if (inspectionId) q = q.eq('inspection_id', inspectionId);
    const { data: drafts, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    if (!drafts || drafts.length === 0) return res.json({ drafts: [], total: total || 0 });

    // Bulk-fetch violations, properties, observations, photos so we can join
    // in JS (Supabase's nested-select can't handle this many cross-table joins
    // cleanly).
    const violationIds = [...new Set(drafts.map((d) => d.violation_id).filter(Boolean))];
    const propertyIds  = [...new Set(drafts.map((d) => d.property_id).filter(Boolean))];
    const observationIds = [...new Set(drafts.map((d) => d.observation_id).filter(Boolean))];

    const [vRes, pRes, oRes] = await Promise.all([
      supabase.from('violations')
        .select('id, primary_category_id, current_stage, resolved_at, quality_status, cure_period_ends_at, cure_days_override, board_priority_at_open, enforcement_categories(label)')
        .in('id', violationIds.length ? violationIds : ['00000000-0000-0000-0000-000000000000']),
      supabase.from('v_current_property_owners')
        .select('property_id, street_address, unit, city, owner_name, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip')
        .in('property_id', propertyIds.length ? propertyIds : ['00000000-0000-0000-0000-000000000000']),
      supabase.from('property_observations')
        .select('id, severity, ai_description, ai_confidence, reviewer_notes, inspection_photo_id, inspection_photos(captured_at, storage_path)')
        .in('id', observationIds.length ? observationIds : ['00000000-0000-0000-0000-000000000000']),
    ]);
    const violationById = new Map((vRes.data || []).map((v) => [v.id, v]));
    const propertyById  = new Map((pRes.data || []).map((p) => [p.property_id, p]));
    const observationById = new Map((oRes.data || []).map((o) => [o.id, o]));

    // FALLBACK PHOTO LOOKUP — Ed 2026-06-10 bug fix.
    // The single-letter generator (line ~1149) falls back to the most recent
    // confirmed inspection_photo at the property when the violation's
    // opened_from_observation_id chain is empty. The drafts queue was not
    // mirroring that fallback, so letters that visibly contained a photo
    // were rendering "no photo" in the queue. Identical fallback logic here:
    // latest photo at the property with photo_role in ('close_up','single')
    // where reviewer_confirmed_property_id matches. No category filter
    // (matches the letter generator's behavior exactly).
    const latestPhotoByProperty = new Map();
    if (propertyIds.length) {
      const { data: latestPhotos } = await supabase
        .from('inspection_photos')
        .select('storage_path, captured_at, reviewer_confirmed_property_id')
        .in('reviewer_confirmed_property_id', propertyIds)
        .in('photo_role', ['close_up', 'single'])
        .order('captured_at', { ascending: false });
      for (const ph of (latestPhotos || [])) {
        if (!latestPhotoByProperty.has(ph.reviewer_confirmed_property_id)) {
          latestPhotoByProperty.set(ph.reviewer_confirmed_property_id, ph);
        }
      }
    }

    // Generate signed URLs for both letter PDFs and observation photos (in parallel)
    const enrichedAll = await Promise.all(drafts.map(async (d) => {
      const v = violationById.get(d.violation_id);
      const p = propertyById.get(d.property_id);
      const o = observationById.get(d.observation_id);
      let photoPath = o && o.inspection_photos && o.inspection_photos.storage_path;
      // Fallback — observation chain empty, use latest confirmed property photo
      if (!photoPath) {
        const fallbackPhoto = latestPhotoByProperty.get(d.property_id);
        if (fallbackPhoto && fallbackPhoto.storage_path) {
          photoPath = fallbackPhoto.storage_path;
        }
      }
      // Row thumbnail is displayed ~90px wide — sign a small resized transform
      // (~10KB) for the list img so the queue isn't downloading a ~1MB full-res
      // photo per row, AND a full-res URL for the click-to-zoom lightbox.
      // (Ed 2026-07-31 — "letters take long to load".)
      let photoUrl = null, photoUrlFull = null;
      if (photoPath) {
        try {
          const [thumb, full] = await Promise.all([
            supabase.storage.from('documents').createSignedUrl(photoPath, 60 * 60, { transform: { width: 220, quality: 55, resize: 'contain' } }),
            supabase.storage.from('documents').createSignedUrl(photoPath, 60 * 60),
          ]);
          if (thumb && thumb.data) photoUrl = thumb.data.signedUrl;
          if (full && full.data) photoUrlFull = full.data.signedUrl;
        } catch (_) {}
      }
      let letterUrl = null;
      if (d.content) {
        try {
          const { data: sd } = await supabase.storage.from('violation-letters').createSignedUrl(d.content, 60 * 60);
          if (sd) letterUrl = sd.signedUrl;
        } catch (_) {}
      }
      return {
        interaction_id: d.id,
        violation_id:   d.violation_id,
        property_id:    d.property_id,
        observation_id: d.observation_id,
        inspection_id:  d.inspection_id,
        drafted_at:     d.created_at,
        letter_type:    d.type,
        delivery_method: d.delivery_method,
        bundle_id:      d.bundle_id,
        letter_fee_cents: d.letter_fee_cents,
        letter_url:     letterUrl,
        violation: v ? {
          current_stage: v.current_stage,
          cure_period_ends_at: v.cure_period_ends_at,
          cure_days_override: v.cure_days_override || null,
          board_priority_at_open: v.board_priority_at_open,
          category_label: v.enforcement_categories && v.enforcement_categories.label,
        } : null,
        property: p ? {
          street_address: p.street_address,
          unit:           p.unit,
          city:           p.city,
        } : null,
        owner: p ? {
          full_name: p.owner_name,
          mailing_address: mailingAddressOf(p, p, { allowPropertyFallback: false }).text || null,
        } : null,
        // Ed 2026-06-10 bug #2: previously this was `o ? {...} : null`, which
        // discarded the photo_url whenever the observation chain was empty
        // even when the fallback lookup HAD resolved a photo at the property.
        // Now the observation object is returned whenever there's either a
        // real observation row OR a resolved photo_url, so the UI thumbnail
        // matches what the letter generator's fallback embeds in the PDF.
        observation: (o || photoUrl) ? {
          severity: o ? o.severity : null,
          ai_description: o ? o.ai_description : null,
          ai_confidence: o ? o.ai_confidence : null,
          reviewer_notes: o ? o.reviewer_notes : null,
          captured_at: o && o.inspection_photos && o.inspection_photos.captured_at,
          photo_url: photoUrl,
          photo_url_full: photoUrlFull,
        } : null,
      };
    }));

    // Drop stale drafts whose underlying violation was voided/resolved after
    // the letter was drafted (deduped, discarded, or cured). The interaction
    // stays status='draft' but the case is closed — it should not sit in the
    // send queue. Drafts with no violation yet (observation-only) are kept.
    const liveDrafts = enrichedAll.filter((d) => {
      if (!d.violation_id) return true;
      const v = violationById.get(d.violation_id);
      if (!v) return true;
      // Superseded (de-duped / corrected-out) cases are closed too, even though
      // current_stage still reads courtesy/certified — don't queue their letters.
      if (v.quality_status === 'superseded') return false;
      return !v.resolved_at && !['voided', 'closed', 'cured'].includes(v.current_stage);
    });
    const hidden = enrichedAll.length - liveDrafts.length;
    if (hidden > 0) console.warn(`[enforcement.drafts] hid ${hidden} draft(s) for voided/resolved violations`);

    res.json({ drafts: liveDrafts, total: total || 0, offset, limit });
  } catch (err) {
    console.error('[enforcement.drafts]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/drafts/generate-missing   Body/query: { community_id?, dry_run? }
//
// Safety net for the silent-draft-loss bug (Ed 2026-09-01, Quail Ridge): the
// /inspections confirm endpoint drafts the courtesy letter in a fire-and-forget
// promise AFTER responding. Under a bulk confirm those detached renders can be
// lost (39 QR violations opened, zero letters). The violation is open, the photo
// shows "✓ Confirmed", and NOTHING is in the Drafts queue — a silent failure.
//
// This finds OPEN violations that have NO letter interaction at all (never got
// their first notice) and generates the draft via the SAME canonical helper the
// cure-lapse + manual paths use (_draftLetterForBumpedViolation) — awaited and
// reliable, not fire-and-forget. Recovers what was lost AND is the ongoing
// backstop the drafts queue can call after a batch confirm.
//
// GUARDS: courtesy_1 / courtesy_2 ONLY. certified_209 / fine_assessed are §209
// artifacts that stay staff-gated — never auto-drafted by a sweep; they're
// counted and reported for manual handling. Community-scoped. dry_run returns
// the counts without drafting.
// ---------------------------------------------------------------------------
router.post('/drafts/generate-missing', express.json(), async (req, res) => {
  try {
    const communityId = req.body.community_id || req.query.community_id || null;
    const dryRun = req.body.dry_run === true || req.query.dry_run === '1';
    // ONLY the fresh first-notice case. courtesy_1 is a violation that just opened
    // and never got its letter — exactly the confirm-loss bug. courtesy_2 needs a
    // documented prior courtesy_1 (the §209 letter validator refuses otherwise),
    // and certified/fine are staff-gated §209 artifacts — all of those need staff
    // review, so they're counted as needs_review, never swept.
    const AUTO_STAGES = ['courtesy_1'];
    const REVIEW_STAGES = ['courtesy_2', 'certified_209', 'fine_assessed'];
    const LETTER_TYPES = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_postcard_reminder'];

    // 1) Open violations in scope (paginated — CLAUDE.md 1000-row scar).
    const { fetchAllQuery } = require('../lib/db/fetch_all');
    let openViolations = await fetchAllQuery(() => {
      let q = supabase.from('violations')
        .select('id, property_id, community_id, primary_category_id, current_stage, opened_at, opened_from_observation_id, board_priority_at_open')
        .not('current_stage', 'in', '(cured,closed,voided)')
        .is('resolved_at', null);
      if (communityId) q = q.eq('community_id', communityId);
      return q;
    }, { orderBy: 'opened_at' });

    if (!openViolations.length) {
      return res.json({ ok: true, community_id: communityId, candidates: 0, generated: 0, gated: 0, skipped_has_letter: 0, errors: [], dry_run: dryRun });
    }

    // 2) Which of these already have ANY letter interaction? Those are NOT
    //    missing — skip them (a draft exists, or a notice already went out).
    const violIds = openViolations.map((v) => v.id);
    const haveLetter = new Set();
    for (let i = 0; i < violIds.length; i += 200) {
      const slice = violIds.slice(i, i + 200);
      const { data: inters, error: iErr } = await supabase.from('interactions')
        .select('violation_id').in('violation_id', slice).in('type', LETTER_TYPES);
      if (iErr) throw iErr;
      (inters || []).forEach((r) => haveLetter.add(r.violation_id));
    }

    const missing = openViolations.filter((v) => !haveLetter.has(v.id));
    const needsReview = missing.filter((v) => REVIEW_STAGES.includes(v.current_stage));
    const toDraft = missing.filter((v) => AUTO_STAGES.includes(v.current_stage));

    if (dryRun) {
      return res.json({
        ok: true, community_id: communityId, dry_run: true,
        open_total: openViolations.length,
        candidates: toDraft.length,
        needs_review: needsReview.length,
        skipped_has_letter: openViolations.length - missing.length,
      });
    }

    // 3) Generate the missing courtesy drafts — SEQUENTIALLY (each render is a
    //    PDF; a bulk parallel burst is what lost them in the first place).
    let generated = 0;
    const errors = [];
    for (const v of toDraft) {
      const mailType = 'first_class_mail'; // courtesy stages are first-class
      const r = await _draftLetterForBumpedViolation(
        v,
        { stage: v.current_stage, mail_type: mailType },
        v.community_id,
        { subject: `Violation letter (${v.current_stage}) — recovered missing draft` },
      );
      if (r && r.error) errors.push({ violation_id: v.id, error: r.error });
      else generated++;
    }

    res.json({
      ok: true,
      community_id: communityId,
      open_total: openViolations.length,
      candidates: toDraft.length,
      generated,
      needs_review: needsReview.length,
      skipped_has_letter: openViolations.length - missing.length,
      errors,
    });
  } catch (err) {
    console.error('[enforcement.drafts.generate-missing]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// POST /api/enforcement/drafts/auto-bundle
// Body: { community_id? }
//
// Group multiple draft letters at the same property + same stage into one
// envelope. Mrs. Henderson's three findings from one inspection walk get
// rendered into a single bundle PDF (one wide shot, three labeled items,
// one admin fee) instead of three separate envelopes hitting the same
// mailbox. Empty-chair lens win.
//
// What it does:
//   1. Find draft letter interactions where bundle_id IS NULL
//   2. Group by (property_id, type) — type encodes the stage
//   3. For groups of size N>1, regenerate one bundle PDF using the
//      bundle-aware letter generator, upload to storage, then update
//      all N interactions with the same bundle_id + same content path.
//      First interaction in the bundle carries letter_fee_cents (single
//      admin fee per envelope); others get fee_cents=0.
//   4. Singletons get a singleton bundle_id assigned for uniformity.
//
// Returns { bundles_created, drafts_bundled, singletons, skipped }.
// Safe to call repeatedly; bundles that already have bundle_id are skipped.
// ---------------------------------------------------------------------------
router.post('/drafts/auto-bundle', express.json(), async (req, res) => {
  try {
    const summary = await runAutoBundle({
      communityId: req.body && req.body.community_id,
      force: !!(req.body && req.body.force),
      propertyId: req.body && req.body.property_id,
    });
    res.json(summary);
  } catch (err) {
    console.error('[enforcement.drafts.auto-bundle]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// _assembleBundlePdf — READ-ONLY assembly + render of ONE consolidated letter
// PDF for a group of letter interactions at the same property + stage. No DB
// writes. Used by BOTH the draft auto-bundler (letter_date = now, placeholder)
// AND the Mail Queue lock-and-batch postmark step (letter_date = postmark), so
// the letter a homeowner receives is rendered by the exact same code that
// produced the draft the operator reviewed — the only difference is the date.
// (Ed 2026-07-23: lock-and-batch was re-rendering per violation and undoing the
// bundle, so 217 bundles printed as 267 envelopes.)
// Returns { ok:true, pdfBuffer, stage, community, pRow, orderedGroup, propertyId }
// or { ok:false, reason }.
// ---------------------------------------------------------------------------
async function _assembleBundlePdf({ group, letterDate }) {
  const { renderViolationLetterBundlePdf } = require('../lib/enforcement/violation_letter');
  const first = group[0];
  const propertyId = first.property_id;
  const communityIdForGroup = first.community_id;
  let stage = first.type === 'letter_courtesy_1' ? 'courtesy_1'
            : first.type === 'letter_courtesy_2' ? 'courtesy_2'
            : 'certified_209';

  const violationIds = group.map((g) => g.violation_id).filter(Boolean);
  const observationIds = group.map((g) => g.observation_id).filter(Boolean);
  const [vRes, oRes, pRes, cRes] = await Promise.all([
    supabase.from('violations')
      .select('id, primary_category_id, current_stage, cure_period_ends_at, cure_days_override, opened_at, board_priority_at_open, opened_from_observation_id, enforcement_categories(slug, label, description)')
      .in('id', violationIds.length ? violationIds : ['00000000-0000-0000-0000-000000000000']),
    supabase.from('property_observations')
      .select('id, ai_description, reviewer_notes, severity, created_at, inspection_photo_id, inspection_photos(captured_at, storage_path, paired_wide_photo_id)')
      .in('id', observationIds.length ? observationIds : ['00000000-0000-0000-0000-000000000000']),
    supabase.from('v_current_property_owners')
      .select('property_id, street_address, unit, city, state, zip, lot_number, owner_name, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip')
      .eq('property_id', propertyId).maybeSingle(),
    supabase.from('communities')
      .select('id, name, legal_name, letter_sender_name, letter_sender_title, letter_fee_courtesy_1_cents, letter_fee_courtesy_2_cents, letter_fee_certified_209_cents, letter_fee_fine_assessed_cents, letter_cure_days_courtesy_1, letter_cure_days_courtesy_2, letter_cure_days_certified_209, letter_payment_url, letter_pay_to_name, letter_pay_to_address, enforcement_authority_citation')
      .eq('id', communityIdForGroup).maybeSingle(),
  ]);

  // A failed lookup must fail the bundle, never render a letter missing items
  // (supabase-js RETURNS errors; unchecked, they read as "no rows"). Ed 2026-09-22.
  for (const [nm, r] of [['violations', vRes], ['observations', oRes], ['property', pRes], ['community', cRes]]) {
    if (r.error) return { ok: false, reason: `${nm} lookup failed: ${r.error.message}` };
  }
  const vById = new Map((vRes.data || []).map((v) => [v.id, v]));
  const oById = new Map((oRes.data || []).map((o) => [o.id, o]));
  const _missing = group.filter((g) => !vById.has(g.violation_id));
  if (_missing.length) return { ok: false, reason: `${_missing.length} violation(s) in this envelope could not be loaded` };
  const _memberStages = group.map((g) => vById.get(g.violation_id)).filter(Boolean).map((v) => v.current_stage);
  if (_memberStages.length) {
    const _rank = { courtesy_1: 0, courtesy_2: 1, certified_209: 2, fine_assessed: 3 };
    const _top = _memberStages.reduce((a, b) => ((_rank[b] ?? -1) > (_rank[a] ?? -1) ? b : a));
    if (_rank[_top] != null) stage = _top === 'fine_assessed' ? 'certified_209' : _top;
  }
  const pRow = pRes.data;
  const community = cRes.data;
  if (!pRow || !community) return { ok: false, reason: 'property or community missing' };

  const orderedGroup = [...group].sort((a, b) => {
    const va = vById.get(a.violation_id);
    const vb = vById.get(b.violation_id);
    return new Date((va && va.opened_at) || 0) - new Date((vb && vb.opened_at) || 0);
  });

  // FRESHEST evidence per violation — the latest re-inspection photo + date, not
  // the opening observation's, so a Second Notice shows the property as it looks
  // NOW (Ed 2026-09-08: a 2nd notice rendered the Aug 3 photo for a Sept 1 drive).
  const { latestEvidence } = require('../lib/enforcement/latest_evidence');
  const evByViolation = new Map();
  for (const d of orderedGroup) {
    const v = vById.get(d.violation_id);
    if (v && !evByViolation.has(v.id)) evByViolation.set(v.id, await latestEvidence(supabase, v.id, oById.get(d.observation_id)));
  }
  const { downloadEvidencePhoto } = require('../lib/enforcement/evidence_photo');
  let widePhotoBuffer = null;
  try {
    for (const d of orderedGroup) {
      const v = vById.get(d.violation_id);
      const ev = v && evByViolation.get(v.id);
      if (ev && ev.paired_wide_photo_id) {
        const { data: wide, error: wErr } = await supabase.from('inspection_photos').select('storage_path').eq('id', ev.paired_wide_photo_id).maybeSingle();
        if (wErr) throw new Error('wide photo lookup failed: ' + wErr.message);
        if (wide && wide.storage_path) {
          widePhotoBuffer = await downloadEvidencePhoto(supabase, wide.storage_path, { label: 'the property (wide shot)' });
          break;
        }
      }
    }
  } catch (e) { return { ok: false, reason: e.message }; }

  const violationsCtx = [];
  for (const d of orderedGroup) {
    const v = vById.get(d.violation_id);
    const o = oById.get(d.observation_id);
    if (!v) return { ok: false, reason: `violation ${d.violation_id} could not be loaded` };
    let govDoc = null;
    try {
      const { data: prioRow } = await supabase.from('community_enforcement_priorities')
        .select('governing_doc_reference, governing_doc_section_title, governing_doc_quote, governing_doc_page')
        .eq('community_id', communityIdForGroup).eq('category_id', v.primary_category_id).is('end_date', null).maybeSingle();
      if (prioRow && (prioRow.governing_doc_reference || prioRow.governing_doc_section_title || prioRow.governing_doc_quote)) {
        govDoc = { reference: prioRow.governing_doc_reference, section_title: prioRow.governing_doc_section_title, quote: prioRow.governing_doc_quote, page: prioRow.governing_doc_page };
      }
    } catch (_) {}
    if (!govDoc) {
      try {
        const { lookupGoverningDoc } = require('../lib/enforcement/governing_doc_lookup');
        const auto = await lookupGoverningDoc({
          communityId: communityIdForGroup,
          categorySlug: v.enforcement_categories && v.enforcement_categories.slug,
          categoryLabel: v.enforcement_categories && v.enforcement_categories.label,
          categoryDescription: v.enforcement_categories && v.enforcement_categories.description,
          aiDescription: o && o.ai_description,
        });
        if (auto) govDoc = { reference: auto.reference, section_title: auto.section_title, quote: auto.quote, page: auto.page, document_title: auto.document_title };
      } catch (_) {}
    }
    const yearAgo = new Date(); yearAgo.setMonth(yearAgo.getMonth() - 12);
    const { data: priors } = await supabase.from('violations')
      .select('opened_at, current_stage').eq('property_id', propertyId).eq('primary_category_id', v.primary_category_id)
      .neq('id', v.id).gte('opened_at', yearAgo.toISOString()).neq('quality_status', 'superseded')
      .order('opened_at', { ascending: false }).limit(5);
    const ev = evByViolation.get(v.id) || {};
    let closeUpBuf = null;
    if (ev.storage_path) {
      try { closeUpBuf = await downloadEvidencePhoto(supabase, ev.storage_path, { label: (v.enforcement_categories && v.enforcement_categories.label) || 'a violation' }); }
      catch (e) { return { ok: false, reason: e.message }; }
    }
    const bundleFinding = (o && o.ai_description && o.ai_description.trim().length >= 10)
      ? o.ai_description
      : _cleanFinding((o && o.reviewer_notes) || '', v.enforcement_categories && v.enforcement_categories.label);
    violationsCtx.push({
      violation_id: v.id,
      category_label: v.enforcement_categories && v.enforcement_categories.label,
      ai_description: bundleFinding,
      observation_captured_at: ev.captured_at || (o && o.created_at),
      governing_doc: govDoc,
      prior_notices: (priors || []).map((pv) => ({ date: pv.opened_at, stage: pv.current_stage })),
      close_up_photo_buffer: closeUpBuf,
    });
  }

  const { loadOverrides: _loadCopyOverrides } = require('../lib/enforcement/letter_copy');
  const _bundleCopyOverrides = await _loadCopyOverrides(supabase, communityIdForGroup, stage);
  const _bundleCureOverride = orderedGroup
    .map((d) => Number((vById.get(d.violation_id) || {}).cure_days_override) || 0)
    .reduce((a, b) => Math.max(a, b), 0) || null;
  const pdfBuffer = await renderViolationLetterBundlePdf({
    property: { street_address: pRow.street_address, unit: pRow.unit, city: pRow.city, state: pRow.state, zip: pRow.zip, lot_number: pRow.lot_number },
    owner: { full_name: pRow.owner_name, mailing_address: mailingAddressOf(pRow, pRow).text },
    community, stage, cure_days_override: _bundleCureOverride,
    // A Courtesy 2 reminder keeps the case deadline. If bundled cases differ, the
    // later date is printed so no owner's deadline is shortened.
    fixed_cure_by: (stage === 'courtesy_2' && !_bundleCureOverride)
      ? (orderedGroup.map((d) => (vById.get(d.violation_id) || {}).cure_period_ends_at).filter(Boolean).sort().pop() || null)
      : null,
    letter_date: letterDate,
    wide_photo_buffer: widePhotoBuffer,
    violations: violationsCtx,
    copy_overrides: _bundleCopyOverrides,
    options: { sender_name: community.letter_sender_name, sender_title: community.letter_sender_title },
  });
  return { ok: true, pdfBuffer, stage, community, pRow, orderedGroup, propertyId };
}

// ---------------------------------------------------------------------------
// _groupLettersIntoEnvelopes — the ONE rule for which letters share an envelope:
// same property + same letter stage, except (a) self-help 10-day letters, which
// are always standalone (different renderer), and (b) letter_209 in communities
// that opted to mail certified letters separately (migration 133). Used by the
// draft auto-bundler AND the Mail Queue print step, so the envelope a homeowner
// receives is grouped by exactly the rule that built the draft the operator
// reviewed. (Ed 2026-09-22: print trusted a stored bundle_id instead and mailed
// 5310 Prairie Dog Fork's three courtesy items as three separate letters.)
// Returns Map key -> letters[]. Letters with no property or self-help are omitted
// (callers render those one-per-envelope).
// ---------------------------------------------------------------------------
async function _groupLettersIntoEnvelopes(letters, selfHelpVioIds = null) {
  if (!selfHelpVioIds) {
    selfHelpVioIds = new Set();
    const vioIds = [...new Set(letters.map((d) => d.violation_id).filter(Boolean))];
    for (let i = 0; i < vioIds.length; i += 200) {
      const { data: vios, error: vErr } = await supabase.from('violations').select('id, enforcement_categories(slug)').in('id', vioIds.slice(i, i + 200));
      if (vErr) throw new Error('self-help lookup failed: ' + vErr.message);
      for (const v of (vios || [])) { if (v.enforcement_categories && _SELF_HELP_SLUGS.has(v.enforcement_categories.slug)) selfHelpVioIds.add(v.id); }
    }
  }
  // Per-community §209 bundling-opt-out config (migration 133). When TRUE,
  // letter_209 letters (covers both certified_209 and fine_assessed) are
  // treated as singletons regardless of how many are at the same property.
  // Other types (courtesy_1, courtesy_2) still combine as before.
  //
  // Why: Texas §209 procedural defensibility — each violation needs its own
  // §209.0064 cure-rights statement and §209.007 hearing-rights paragraph.
  // A bundled letter CAN include all required citations per violation, but
  // a defending attorney can argue the bundle "obscures" per-violation cure
  // rights and create a procedural defense at the §209 hearing. Operators
  // choose per community.
  const communityIdsInScope = [...new Set(letters.map((d) => d.community_id).filter(Boolean))];
  const separateCertifiedCommunities = new Set();
  if (communityIdsInScope.length > 0) {
    try {
      const { data: commRows, error: commErr } = await supabase
        .from('communities')
        .select('id, bundle_certified_letters_separately')
        .in('id', communityIdsInScope);
      if (commErr) throw commErr;
      for (const c of (commRows || [])) {
        if (c.bundle_certified_letters_separately) separateCertifiedCommunities.add(c.id);
      }
    } catch (e) {
      // If the column doesn't exist yet (migration 133 not applied), fall
      // back to existing behavior — combine everything. Loud-warn so the
      // operator can spot it in logs.
      console.warn('[envelopes] community config lookup failed (migration 133 not applied?):', e.message);
    }
  }

  // Group by (property_id, type). For letter_209 letters in opt-out
  // communities, we use a unique-per-draft key so each one ends up in its
  // own group of 1 → falls through the singletons branch below and gets
  // its own bundle_id without merging.
  const groups = new Map();
  for (const d of letters) {
    if (!d.property_id) continue;
    // Self-help 10-day letters are standalone (rendered by lib/lawn_force_mow_
    // renderer). Never let the bundle assembler touch them — not by merging,
    // and not by force re-rendering a singleton — or they reprint as a generic
    // §209 notice. They flow through the mail queue's per-interaction path,
    // which renders self-help correctly.
    if (d.violation_id && selfHelpVioIds.has(d.violation_id)) continue;
    const isSeparateCertified = d.type === 'letter_209'
      && separateCertifiedCommunities.has(d.community_id);
    const key = isSeparateCertified
      ? `${d.property_id}|${d.type}|${d.id}`  // unique → singleton path
      : `${d.property_id}|${d.type}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(d);
  }

  return groups;
}

// Auto-bundle / regenerate draft letters. Groups draft letters by property+type
// into single-envelope bundles. force=true re-renders groups that are ALREADY
// correctly bundled (to pick up a letter-template / address-format change or a
// stage correction) AND re-renders loose singletons. property_id / community_id
// scope the run. Returns a summary; throws on fatal error. Callable directly
// (bulk regenerate script) as well as from the route above.
// Debounced, property-scoped draft re-render. Category/description edits during
// verification must be INSTANT — the operator's request returns after the DB
// write, and the (expensive) letter re-render is coalesced into ONE background
// run a few seconds after edits stop. Rapid successive edits on the same
// property reset the timer, so N edits => 1 render instead of N. The mailed
// letter is re-rendered again at postmark time, so a briefly-stale draft
// preview is never what ships. (Ed 2026-08-25 — inspection edits felt slow.)
const _bundleRebuildTimers = new Map();
function scheduleBundleRebuild(propertyId, delayMs = 4000) {
  if (!propertyId) return;
  const prev = _bundleRebuildTimers.get(propertyId);
  if (prev) clearTimeout(prev);
  const t = setTimeout(async () => {
    _bundleRebuildTimers.delete(propertyId);
    try { await runAutoBundle({ propertyId, force: true }); }
    catch (e) { console.warn('[auto-bundle] debounced rebuild failed for property', propertyId, '-', e.message); }
  }, delayMs);
  if (t && typeof t.unref === 'function') t.unref();   // don't keep the process alive for a pending rebuild
  _bundleRebuildTimers.set(propertyId, t);
}

async function runAutoBundle({ communityId = null, force = false, propertyId = null } = {}) {
    const propertyFilter = propertyId;
    const letterTypes = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209'];

    // Pull ALL draft-status letters at the courtesy / §209 levels regardless
    // of current bundle_id. Ed 2026-06-13 caught the bug: the old query
    // filtered to bundle_id IS NULL, which means once a draft got a
    // singleton bundle_id assigned, it never re-bundled with NEW drafts
    // arriving later at the same property. Each new photo at the same
    // address created its own loose envelope. Now we re-evaluate every draft
    // every run and only regenerate when the grouping is actually wrong
    // (idempotency check below skips groups already correctly bundled).
    let q = supabase
      .from('interactions')
      .select('id, type, community_id, property_id, violation_id, observation_id, inspection_id, content, bundle_id, letter_fee_cents')
      .eq('status', 'draft')
      .in('type', letterTypes);
    if (communityId) q = q.eq('community_id', communityId);
    if (propertyFilter) q = q.eq('property_id', propertyFilter);
    const { data: drafts, error } = await q;
    if (error) throw new Error(error.message);   // callable directly — no res in scope
    if (!drafts || drafts.length === 0) {
      return { bundles_created: 0, drafts_bundled: 0, singletons: 0, skipped: 0 };
    }

    // SELF-HEAL stage/type mismatches BEFORE grouping. A violation that advanced
    // (courtesy_1 → certified_209) keeps its old-stage letter draft until it's
    // regenerated; grouping by that stale type lands a certified violation in a
    // COURTESY bundle — a §209 procedural defect (16323 Crooked Arrow: a
    // certified_209 trash violation carried a letter_courtesy_1 draft and bundled
    // with a courtesy inoperable-vehicle letter). Correct each draft's type to
    // match its violation's CURRENT stage so grouping splits stages correctly and
    // the re-render below produces the right letter. (Ed 2026-07-29.)
    const STAGE_TO_LETTER = { courtesy_1: 'letter_courtesy_1', courtesy_2: 'letter_courtesy_2', certified_209: 'letter_209', fine_assessed: 'letter_209' };
    const vioIds = [...new Set(drafts.map((d) => d.violation_id).filter(Boolean))];
    // Self-help 10-day letters use a DIFFERENT renderer (lib/lawn_force_mow_renderer)
    // and must never merge into a standard multi-violation bundle — the bundle
    // renderer would reprint them as a generic §209 notice. Their interaction
    // .type is a stage type (letter_courtesy_1 etc.), so bundling can't tell by
    // type; key on the violation's CATEGORY. (Ed 2026-07-31.)
    const SELF_HELP_SLUGS = new Set(['lawn_force_mow_10day', 'trash_cleanup_10day', 'tree_hazard_10day']);
    const selfHelpVioIds = new Set();
    if (vioIds.length) {
      const { data: vios } = await supabase.from('violations').select('id, current_stage, enforcement_categories(slug)').in('id', vioIds);
      const stageById = Object.fromEntries((vios || []).map((v) => [v.id, v.current_stage]));
      for (const v of (vios || [])) { if (v.enforcement_categories && SELF_HELP_SLUGS.has(v.enforcement_categories.slug)) selfHelpVioIds.add(v.id); }
      for (const d of drafts) {
        const want = d.violation_id ? STAGE_TO_LETTER[stageById[d.violation_id]] : null;
        if (want && want !== d.type) {
          try {
            // status guard: an operator may approve this letter while the rebuild runs —
            // never rewrite an approved/sent letter (Ed 2026-09-22).
            await supabase.from('interactions').update({ type: want, bundle_id: null }).eq('id', d.id).eq('status', 'draft');
            console.warn(`[auto-bundle] corrected letter type ${d.type} → ${want} for violation ${d.violation_id} (stage advanced without regenerating the letter)`);
            d.type = want; d.bundle_id = null; // reflect in memory so grouping + force-render use the corrected stage
          } catch (e) { console.warn('[auto-bundle] stage/type self-heal failed for', d.id, e.message); }
        }
      }
    }

    const groups = await _groupLettersIntoEnvelopes(drafts, selfHelpVioIds);

    const { renderViolationLetterBundlePdf } = require('../lib/enforcement/violation_letter');
    const cryptoMod = require('crypto');

    let bundlesCreated = 0;
    let draftsBundled = 0;
    let singletons = 0;
    const skipped = [..._misrouted];

    for (const [, group] of groups) {
      try {
        if (group.length === 1) {
          // Singleton. Normally just ensure it has a bundle_id (idempotent
          // re-run). Under force, fall through to RE-RENDER it as a 1-item
          // bundle so a format/stage change reaches loose drafts too.
          if (!force) {
            if (group[0].bundle_id) continue;
            const bundleId = cryptoMod.randomUUID();
            await supabase.from('interactions')
              .update({ bundle_id: bundleId })
              .eq('id', group[0].id).eq('status', 'draft');
            singletons += 1;
            continue;
          }
          // force: do not early-return — render below as a single-item bundle.
        }

        // Multi-draft group — check if already correctly bundled. If every
        // member shares the same bundle_id, the auto-bundle already happened
        // and we skip. Otherwise (mixed bundle_ids OR some NULL OR all
        // different singletons), we re-bundle with one shared bundle_id and
        // regenerate the consolidated PDF.
        const distinctBundleIds = new Set(group.map((g) => g.bundle_id).filter(Boolean));
        const allShareOne = distinctBundleIds.size === 1 && group.every((g) => g.bundle_id);
        if (allShareOne && !force) continue; // force re-renders an already-bundled group

        // Multi-violation bundle: render one consolidated PDF via the shared
        // helper (identical to the Mail Queue postmark render, see
        // _assembleBundlePdf). Placeholder date; lock-and-batch re-stamps it.
        const _rb = await _assembleBundlePdf({ group, letterDate: new Date() });
        if (!_rb.ok) { skipped.push({ key: group.map((g) => g.id).join(`,`), reason: _rb.reason }); continue; }
        const { pdfBuffer, stage, community, orderedGroup, propertyId } = _rb;

        // Upload bundle PDF
        const bundleId = cryptoMod.randomUUID();
        const LETTERS_BUCKET = 'violation-letters';
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const letterPath = `${propertyId}/bundle-${stage}-${stamp}.pdf`;
        const { error: upErr } = await supabase.storage
          .from(LETTERS_BUCKET)
          .upload(letterPath, pdfBuffer, { contentType: 'application/pdf', upsert: false });
        if (upErr && !/already exists/i.test(upErr.message)) {
          skipped.push({ key: group.map((g) => g.id).join(','), reason: 'upload failed: ' + upErr.message });
          continue;
        }

        // Per-stage fee (one per bundle, not per violation)
        const feeCents = stage === 'courtesy_1'    ? Number(community.letter_fee_courtesy_1_cents    || 0)
                       : stage === 'courtesy_2'    ? Number(community.letter_fee_courtesy_2_cents    || 2500)
                       : Number(community.letter_fee_certified_209_cents || 3500);

        // Update all interactions in the bundle. First one carries the fee;
        // others = 0 so the audit per-row totals still sum correctly.
        for (let i = 0; i < orderedGroup.length; i++) {
          const d = orderedGroup[i];
          const isFirst = i === 0;
          await supabase.from('interactions')
            .update({
              bundle_id: bundleId,
              content: letterPath,
              letter_fee_cents: isFirst ? feeCents : 0,
            })
            .eq('id', d.id).eq('status', 'draft');
        }

        bundlesCreated += 1;
        draftsBundled += orderedGroup.length;
      } catch (e) {
        skipped.push({ reason: e.message });
      }
    }

    return { bundles_created: bundlesCreated, drafts_bundled: draftsBundled, singletons, skipped };
}

// POST /api/enforcement/drafts/approve
// Body: { interaction_ids: [uuid, ...] }
// Flips status from 'draft' to 'approved'. The letter is now ready for the
// Mail Queue to pick up (filter: status='approved' AND printed_at IS NULL).
// sent_at stays NULL until lock-and-batch actually postmarks the letter —
// before that, "sent" would be a lie in property-timeline queries.
// ---------------------------------------------------------------------------
router.post('/drafts/approve', express.json(), async (req, res) => {
  try {
    const { requireActingUser } = require('./_acting_user');
    const actor = await requireActingUser(req, res);
    if (!actor) return;

    const ids = (req.body && req.body.interaction_ids) || [];
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'interaction_ids (array) required' });
    }
    const { error: upErr, count } = await supabase
      .from('interactions')
      .update({
        status: 'approved',
        approved_by_user_id: actor.id,
      }, { count: 'exact' })
      .in('id', ids)
      .eq('status', 'draft');
    if (upErr) return res.status(500).json({ error: upErr.message });
    res.json({ approved: count || 0, requested: ids.length });
  } catch (err) {
    console.error('[enforcement.drafts.approve]', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/enforcement/drafts/unapprove — pull a letter back OUT of the Mail
// Queue and return it to Drafts. (Ed 2026-07-15: "can you delete or go back to
// unapprove when it is already approved" — approving is one click and mistakes
// happen; there was no way back short of mailing it.)
//
// HARD LINE: only while NOTHING has left the building. Approved + not locked +
// not printed + never sent = it's still just a draft someone marked ready, so
// un-approving costs nothing. The moment it has a postmark (sent_at) or a print
// (printed_at), it is a §209 RECORD of a notice we mailed — un-approving or
// deleting it would falsify the enforcement trail, and §209 defensibility rests
// entirely on being able to prove what was sent and when. A mailed letter is
// undone by curing/voiding the violation, never by editing history.
//
// Returns it to 'draft' rather than deleting, so it lands back in the existing
// review flow — Reject is already there if you want it gone.
router.post('/drafts/unapprove', express.json(), async (req, res) => {
  try {
    const { requireActingUser } = require('./_acting_user');
    const actor = await requireActingUser(req, res);
    if (!actor) return;

    const ids = (req.body && req.body.interaction_ids) || [];
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'interaction_ids (array) required' });
    }
    // Tell the operator WHICH ones can't come back, and why — never a silent partial.
    const { data: rows } = await supabase
      .from('interactions')
      .select('id, status, sent_at, printed_at, subject')
      .in('id', ids);
    const blocked = (rows || []).filter((r) => r.sent_at || r.printed_at || r.status === 'sent');
    const eligible = (rows || []).filter((r) => !r.sent_at && !r.printed_at && r.status === 'approved').map((r) => r.id);

    let count = 0;
    if (eligible.length) {
      const { error: upErr, count: c } = await supabase
        .from('interactions')
        .update({ status: 'draft', approved_by_user_id: null }, { count: 'exact' })
        .in('id', eligible)
        .eq('status', 'approved')
        .is('sent_at', null)
        .is('printed_at', null);
      if (upErr) return res.status(500).json({ error: upErr.message });
      count = c || 0;
    }
    res.json({
      unapproved: count,
      requested: ids.length,
      blocked: blocked.map((b) => ({
        id: b.id, subject: b.subject,
        reason: b.printed_at ? 'already printed' : (b.sent_at ? 'already postmarked/mailed' : 'already locked'),
      })),
      detail: blocked.length
        ? `${count} returned to Drafts. ${blocked.length} could not be pulled back — already mailed or printed, and a sent §209 notice is a record we can't rewrite. Resolve those on the violation instead.`
        : `${count} returned to Drafts.`,
    });
  } catch (err) {
    console.error('[enforcement.drafts.unapprove]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/drafts/reject
// Body: { interaction_id, reason? }
// Soft-discard: deletes the draft interaction + closes the violation as
// 'voided' (no letter sent, observation stays for audit trail).
// ---------------------------------------------------------------------------
router.post('/drafts/reject', express.json(), async (req, res) => {
  try {
    const interactionId = req.body && req.body.interaction_id;
    const reason = (req.body && req.body.reason) || null;
    if (!interactionId) return res.status(400).json({ error: 'interaction_id required' });
    const { data: inter } = await supabase
      .from('interactions')
      .select('id, violation_id, observation_id, content, bundle_id, property_id, community_id, type')
      .eq('id', interactionId)
      .maybeSingle();
    if (!inter) return res.status(404).json({ error: 'draft not found' });

    // Is this a BUNDLED item with siblings that stay? In a bundle every item
    // SHARES one rendered PDF (same content path). Two bugs when dropping one
    // (Ed 2026-07-29, staff: "won't drop the Lawn Height violation" + "it keeps
    // unbundling when printing"): (1) deleting inter.content deletes the WHOLE
    // bundle's letter, and (2) the shared PDF still shows the dropped violation
    // because nothing regenerates it. So: only delete the PDF for a true
    // singleton, and re-run the bundler for the property afterward so the
    // remaining items get a fresh PDF WITHOUT the dropped one (or the last one
    // renders as a clean singleton).
    let survivingSiblings = 0;
    if (inter.bundle_id) {
      const { count } = await supabase.from('interactions')
        .select('id', { count: 'exact', head: true })
        .eq('bundle_id', inter.bundle_id).eq('status', 'draft').neq('id', interactionId);
      survivingSiblings = count || 0;
    }

    // Delete the rendered PDF only when nothing else points at it — a singleton,
    // or the last item in the bundle. If siblings remain, the bundler below
    // replaces the shared PDF; deleting it here would blank their letter.
    if (survivingSiblings === 0 && inter.content && /\.pdf$/i.test(String(inter.content))) {
      try { await supabase.storage.from('violation-letters').remove([inter.content]); } catch (_) {}
    }

    // Void the violation
    if (inter.violation_id) {
      await supabase.from('violations')
        .update({
          current_stage: 'voided',
          resolved_via: 'voided',
          resolved_at: new Date().toISOString(),
          resolved_notes: reason || 'Rejected from Drafts review',
        })
        .eq('id', inter.violation_id);
    }
    // Mark the observation rejected
    if (inter.observation_id) {
      await supabase.from('property_observations')
        .update({
          reviewer_status: 'rejected',
          reviewer_notes: reason || 'Rejected from Drafts review',
          reviewed_at: new Date().toISOString(),
        })
        .eq('id', inter.observation_id);
    }
    // Flip the draft to status='rejected' so it disappears from the queue
    // but stays on the property timeline as an audit-trail record.
    await supabase.from('interactions')
      .update({
        status: 'rejected',
        notes: reason || 'Rejected from Drafts review',
      })
      .eq('id', interactionId);

    // If this was one item of a multi-violation bundle, regenerate the bundle
    // for the property so the remaining letter(s) reflect the drop — the shared
    // PDF is rebuilt WITHOUT the dropped violation, and a bundle that's now down
    // to one item renders as a clean singleton. Without this the printed letter
    // still shows the dropped violation and the bundle breaks apart on print.
    let rebundled = false;
    if (inter.bundle_id && survivingSiblings > 0 && inter.property_id) {
      try {
        await runAutoBundle({ communityId: inter.community_id || null, propertyId: inter.property_id, force: true });
        rebundled = true;
      } catch (e) { console.warn('[enforcement.drafts.reject] rebundle after drop failed:', e.message); }
    }
    res.json({ ok: true, rebundled, surviving_in_bundle: survivingSiblings });
  } catch (err) {
    console.error('[enforcement.drafts.reject]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// MAIL QUEUE
// ---------------------------------------------------------------------------
// GET  /api/enforcement/mail-queue/summary
//   Counts of pending (approved but not yet printed) letters by delivery
//   method + community.
//
// POST /api/enforcement/mail-queue/batch-pdf
//   Body: { delivery_method, community_id?, interaction_ids? }
//   Merges all pending letter PDFs for that delivery_method (optionally
//   filtered to a community OR a specific set of interaction IDs) into a
//   single multi-page PDF, returns it as application/pdf with
//   Content-Disposition: attachment. Sets printed_at = NOW on the included
//   interactions so they don't re-export next time.
// ---------------------------------------------------------------------------
router.get('/mail-queue/summary', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    // Postcards ride the same Mail Queue but are not bundled — one per
    // violation, just a printed reminder.
    const letterTypes = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_postcard_reminder'];
    let q = supabase
      .from('interactions')
      .select('id, delivery_method, community_id, communities:community_id(name)')
      .in('type', letterTypes)
      .in('status', ['approved', 'sent'])
      .is('printed_at', null);
    if (communityId) q = q.eq('community_id', communityId);
    const { data, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    const summary = { first_class_mail: 0, certified_mail: 0, locked_first_class: 0, locked_certified: 0, by_community: {} };
    (data || []).forEach((row) => {
      if (row.delivery_method === 'first_class_mail') summary.first_class_mail += 1;
      if (row.delivery_method === 'certified_mail')   summary.certified_mail   += 1;
      const cName = (row.communities && row.communities.name) || 'Unknown community';
      if (!summary.by_community[cName]) summary.by_community[cName] = { first_class: 0, certified: 0 };
      if (row.delivery_method === 'first_class_mail') summary.by_community[cName].first_class += 1;
      if (row.delivery_method === 'certified_mail')   summary.by_community[cName].certified  += 1;
    });
    // LOCKED = postmarked + PDF generated but not yet confirmed mailed. These
    // stay visible (and re-downloadable) so a missed/failed download can't
    // strand a letter. (Falls back gracefully if migration 248 isn't applied.)
    // locked_batches groups the locked letters by PRINT SESSION (printed_at) so
    // the operator re-downloads / confirms exactly the batch they printed
    // together, not everything merged (Ed 2026-07-02: "do it by how we approved
    // and printed rather than all of the PDF combined").
    summary.locked_batches = [];
    try {
      let lq = supabase
        .from('interactions')
        .select('id, delivery_method, printed_at, postmark_date')
        .in('type', letterTypes)
        .not('printed_at', 'is', null)
        .is('mailed_at', null)
        .neq('status', 'rejected') // a held/pulled letter (e.g. on a voided case) is NOT awaiting confirmation — it must not reappear in the locked queue (Ed 2026-09-18: three voided-case letters kept popping up)
        .order('printed_at', { ascending: false });
      if (communityId) lq = lq.eq('community_id', communityId);
      const { data: locked } = await lq;
      const batchMap = new Map(); // key: printed_at|delivery_method
      (locked || []).forEach((row) => {
        if (row.delivery_method === 'first_class_mail') summary.locked_first_class += 1;
        if (row.delivery_method === 'certified_mail')   summary.locked_certified   += 1;
        const key = `${row.printed_at}|${row.delivery_method}`;
        if (!batchMap.has(key)) {
          batchMap.set(key, {
            printed_at: row.printed_at,
            delivery_method: row.delivery_method,
            postmark_date: row.postmark_date || null,
            count: 0,
          });
        }
        batchMap.get(key).count += 1;
      });
      // Newest print session first.
      summary.locked_batches = Array.from(batchMap.values())
        .sort((a, b) => new Date(b.printed_at) - new Date(a.printed_at));
    } catch (_) { /* mailed_at column not present yet — locked counts stay 0 */ }
    res.json({ summary, total_pending: (data || []).length });
  } catch (err) {
    console.error('[mail-queue.summary]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/mail-queue/redownload
//   Re-merge the stored PDFs of LOCKED letters (printed_at set, mailed_at NULL)
//   into one combined PDF WITHOUT changing any state. Recovers a missed/failed
//   download — a locked batch can be re-downloaded any number of times until
//   it's confirmed mailed, so a download can never strand a letter again.
// ---------------------------------------------------------------------------
const _MAIL_LETTER_TYPES = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_postcard_reminder'];
router.post('/mail-queue/redownload', express.json(), async (req, res) => {
  try {
    const deliveryMethod = (req.body && req.body.delivery_method) || 'first_class_mail';
    const communityId = req.body && req.body.community_id;
    const printedAt = req.body && req.body.printed_at; // scope to ONE print session
    let q = supabase
      .from('interactions')
      .select('id, content, created_at')
      .in('type', _MAIL_LETTER_TYPES)
      .eq('delivery_method', deliveryMethod)
      .not('printed_at', 'is', null)
      .is('mailed_at', null)
      .neq('status', 'rejected') // don't re-download a held/pulled letter back into a batch
      .order('created_at', { ascending: true });
    if (communityId) q = q.eq('community_id', communityId);
    if (printedAt) q = q.eq('printed_at', printedAt);
    const { data: letters, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    if (!letters || !letters.length) {
      return res.status(404).json({ error: 'No locked letters to re-download — they may already be confirmed mailed.' });
    }
    const { PDFDocument } = require('pdf-lib');
    const { uniqueLettersByPdf } = require('../lib/enforcement/letter_batch');
    const out = await PDFDocument.create();
    let merged = 0;
    // Merge each unique bundle PDF once — siblings share one PDF, so a per-
    // interaction merge prints the bundle N times ("217 → 267 envelopes"). Shared
    // helper so the three print paths can't drift again. (Ed 2026-07-29.)
    for (const L of uniqueLettersByPdf(letters)) {
      try {
        const { data: blob } = await supabase.storage.from('violation-letters').download(L.content);
        if (!blob) continue;
        const src = await PDFDocument.load(Buffer.from(await blob.arrayBuffer()));
        const pages = await out.copyPages(src, src.getPageIndices());
        pages.forEach((p) => out.addPage(p));
        merged++;
      } catch (e) { console.warn('[mail-queue.redownload] skip', L.id, e.message); }
    }
    if (!merged) return res.status(500).json({ error: 'Could not assemble any letter PDFs from storage.' });
    const mergedBytes = await out.save();
    const methodLabel = deliveryMethod === 'certified_mail' ? 'CERTIFIED' : 'first-class';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="bedrock-mail-batch-${methodLabel}-redownload-${stamp}.pdf"`);
    res.setHeader('X-Bedrock-Included', merged);
    res.end(Buffer.from(mergedBytes));
  } catch (err) {
    console.error('[mail-queue.redownload]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/mail-queue/batch-manifest
//   The line-item list of exactly which letters are in one locked print batch,
//   so a batch is auditable instead of a black box: address, what the letter is
//   about, its stage, and a link to that specific letter's PDF. Cross-checks
//   whether any letter is missing its stored PDF (it would be absent from the
//   merged download) and how many properties got more than one letter (normal
//   when a house has multiple distinct violations). (Ed 2026-07-23.)
// ---------------------------------------------------------------------------
const _MAIL_TYPE_LABEL = { letter_courtesy_1: 'Courtesy 1', letter_courtesy_2: 'Courtesy 2', letter_209: 'Certified §209', letter_postcard_reminder: 'Reminder postcard' };
router.get('/mail-queue/batch-manifest', async (req, res) => {
  try {
    const deliveryMethod = req.query.delivery_method || 'first_class_mail';
    const printedAt = req.query.printed_at;
    const communityId = req.query.community_id;
    if (!printedAt) return res.status(400).json({ error: 'printed_at is required' });
    // Page through so a large community batch (>1000) is never silently truncated.
    let letters = [], fromRow = 0;
    for (;;) {
      let q = supabase.from('interactions')
        .select('id, type, content, postmark_date, property_id, bundle_id, properties(street_address), violations(enforcement_categories(label))')
        .in('type', _MAIL_LETTER_TYPES)
        .eq('delivery_method', deliveryMethod)
        .eq('printed_at', printedAt)
        .is('mailed_at', null)
        .order('id', { ascending: true }).range(fromRow, fromRow + 999);
      if (communityId) q = q.eq('community_id', communityId);
      const { data, error } = await q;
      if (error) return res.status(500).json({ error: error.message });
      letters = letters.concat(data || []);
      if (!data || data.length < 1000) break;
      fromRow += 1000;
    }
    const propsSeen = {};
    const items = (letters || []).map((L) => {
      propsSeen[L.property_id] = (propsSeen[L.property_id] || 0) + 1;
      return {
        id: L.id,
        address: L.properties ? L.properties.street_address : null,
        category: (L.violations && L.violations.enforcement_categories && L.violations.enforcement_categories.label) || null,
        letter_type: _MAIL_TYPE_LABEL[L.type] || L.type,
        has_pdf: !!L.content,
        _content: L.content || null, _property_id: L.property_id || null, _bundle_id: L.bundle_id || null,
      };
    });
    items.sort((a, b) => String(a.address || '').localeCompare(String(b.address || ''), undefined, { numeric: true }));
    // One row per PRINTED envelope: letters sharing one combined PDF are one
    // envelope (the same rule Re-download uses to print each house once).
    const { groupManifestEnvelopes } = require('../lib/enforcement/mail_manifest');
    const env = groupManifestEnvelopes(items.map((i) => ({ id: i.id, address: i.address, category: i.category, letter_type: i.letter_type, content: i._content, property_id: i._property_id, bundle_id: i._bundle_id })));
    for (const i of items) { delete i._content; delete i._property_id; delete i._bundle_id; }
    res.json({
      count: items.length,
      envelope_count: env.envelope_count,
      combined_envelopes: env.combined_envelopes,
      properties_with_multiple_envelopes: env.properties_with_multiple_envelopes,
      integrity_warnings: env.integrity_warnings,
      envelopes: env.envelopes.map(({ property_id, content, bundle_id, ...e }) => e),
      distinct_properties: Object.keys(propsSeen).length,
      properties_with_multiple: Object.values(propsSeen).filter((n) => n > 1).length,
      missing_pdf: items.filter((i) => !i.has_pdf).length,
      items,
    });
  } catch (err) {
    console.error('[mail-queue.batch-manifest]', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/enforcement/mail-queue/letter-pdf/:id — open ONE letter's stored PDF
// (signs + redirects on click, so the manifest doesn't sign every URL on load).
router.get('/mail-queue/letter-pdf/:id', async (req, res) => {
  try {
    const { data: row, error } = await supabase.from('interactions').select('content').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!row || !row.content) return res.status(404).json({ error: 'no PDF on file for this letter' });
    const { data: su, error: sErr } = await supabase.storage.from('violation-letters').createSignedUrl(row.content, 3600);
    if (sErr || !su || !su.signedUrl) return res.status(404).json({ error: 'letter PDF not found in storage' });
    res.redirect(su.signedUrl);
  } catch (err) {
    console.error('[mail-queue.letter-pdf]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/mail-queue/confirm-mailed
//   Second step of the two-step flow: after the locked batch is printed and
//   physically mailed, the operator confirms it. Sets mailed_at on every LOCKED
//   letter (printed_at set, mailed_at NULL) for the delivery method so they
//   leave the "awaiting confirmation" section. Nothing is deleted — confirmed
//   letters remain in the system (sent history), re-viewable.
// ---------------------------------------------------------------------------
router.post('/mail-queue/confirm-mailed', express.json(), async (req, res) => {
  try {
    // One recording path (Ed 2026-10-29): the employee's own login and the date
    // the letters ACTUALLY went in the mail are required; the click time is never
    // used as a mailing date. Evidence + cure-deadline checks go through the same
    // lib/enforcement/record_mailing.js the Mailing confirmation screen uses.
    const { requireStaff } = require('./_require_admin');
    const staff = await requireStaff(req, res); if (!staff) return;
    const mailedOn = String((req.body && req.body.mailed_on) || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(mailedOn)) {
      return res.status(400).json({ error: 'mailed_on_required', detail: 'Enter the date the letters actually went in the mail.' });
    }
    const todayCentral = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    if (mailedOn > todayCentral) return res.status(400).json({ error: 'mailed_on_future', detail: 'The mailing date cannot be in the future.' });
    const deliveryMethod = (req.body && req.body.delivery_method) || 'first_class_mail';
    const communityId = req.body && req.body.community_id;
    const printedAt = req.body && req.body.printed_at; // scope to ONE print session
    let q = supabase
      .from('interactions')
      .select('id, type, subject, violation_id, status, community_id, property_id, printed_at, mailed_at, postmark_date, delivery_method')
      .in('type', _MAIL_LETTER_TYPES)
      .eq('delivery_method', deliveryMethod)
      .not('printed_at', 'is', null)
      .is('mailed_at', null)
      .neq('status', 'rejected'); // a held/rejected letter never re-enters the mail run
    if (communityId) q = q.eq('community_id', communityId);
    if (printedAt) q = q.eq('printed_at', printedAt);
    const { data: letters, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    if (!letters || !letters.length) return res.json({ confirmed: 0, held: 0 });

    // Truth cross-check at send time: a letter sealed before an over-escalation
    // correction (or a void) is stale — hold it, never mail, never bill. This is
    // the machine-readable enforcement of the old prose "do not mail" note that
    // the mail run used to ignore (17715 Sunset River Lane's certified §209).
    const { mailable: _cleared, stale } = await partitionMailable(supabase, letters);
    const now = new Date().toISOString();

    // A certified-stage letter is never confirmed as mailed in a first-class run
    // (Ed 2026-10-23). It stays printed and unmailed until an admin records the
    // real mailing with an explicit correction reason (📮 Mailing).
    const { deliveryMismatch, letterStageOf } = require('../lib/enforcement/letter_stage');
    // A letter under a mail hold (letter_mail_holds) is never confirmed as mailed
    // here; it stays printed and unmailed until an admin releases the hold.
    const { loadMailingContext } = require('../lib/enforcement/mailing_evidence');
    const holdCtx = await loadMailingContext(supabase, _cleared.map((l) => l.id), communityId ? [communityId] : []);
    const onHold = _cleared.filter((l) => holdCtx.holds.has(l.id));
    if (onHold.length) console.warn(`[confirm-mailed] skipped ${onHold.length} letter(s) under a mail hold`);
    const misrouted = _cleared.filter((l) => !holdCtx.holds.has(l.id) && deliveryMismatch(l, deliveryMethod));
    const mailable = _cleared.filter((l) => !holdCtx.holds.has(l.id) && !deliveryMismatch(l, deliveryMethod));
    if (misrouted.length) {
      try {
        const { error: nErr } = await supabase.from('interactions').insert(misrouted.map((l) => ({
          community_id: communityId || null,
          violation_id: l.violation_id || null,
          type: 'observation_note',
          subject: 'Letter held at mail run — wrong delivery method',
          content: `Not confirmed as mailed: this is a ${letterStageOf(l)} letter and must go by certified mail, not ${deliveryMethod}. It stays printed and unmailed until the real mailing is recorded with a correction reason.`,
          created_at: now,
        })));
        if (nErr) console.warn('[confirm-mailed] misroute-note insert failed:', nErr.message);
      } catch (e) { console.warn('[confirm-mailed] misroute-note insert failed:', e.message); }
      console.warn(`[confirm-mailed] held ${misrouted.length} certified letter(s) from a ${deliveryMethod} run`);
    }

    if (stale.length) {
      await supabase.from('interactions')
        .update({ status: 'rejected' })
        .in('id', stale.map((l) => l.id));
      // Leave an audit note per held letter so the hold is visible in the timeline.
      const notes = stale.map((l) => ({
        community_id: communityId || null,
        violation_id: l.violation_id || null,
        type: 'observation_note',
        subject: 'Letter held at mail run — stale',
        content: `Held from the ${deliveryMethod} mail run and not mailed: ${l.reason}. The case moved after this letter was sealed, so mailing it would send an escalation the case no longer supports. No fee was charged.`,
        created_at: now,
      }));
      // (No `source`: interactions.source only allows its intake values, and a
      // refused insert here used to vanish without a word.)
      try {
        const { error: nErr } = await supabase.from('interactions').insert(notes);
        if (nErr) console.warn('[confirm-mailed] hold-note insert failed:', nErr.message);
      } catch (e) { console.warn('[confirm-mailed] hold-note insert failed:', e.message); }
      console.warn(`[confirm-mailed] held ${stale.length} stale letter(s):`, stale.map((l) => `${l.id.slice(0, 8)} (${l.reason})`).join('; '));
    }

    if (mailable.length) {
      // Nothing can be recorded as mailed before it was printed.
      const firstPrinted = mailable.map((l) => new Date(l.printed_at).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' })).sort()[0];
      if (firstPrinted && mailedOn < firstPrinted) {
        return res.status(400).json({ error: 'mailed_before_print', detail: `The mailing date cannot be before the letters were printed (${firstPrinted}).` });
      }
      // Record each print run through the one path: evidence, the real date in
      // mailed_at (only where empty), cure-deadline review holds, timeline notes.
      const { recordRunConfirmation } = require('../lib/enforcement/record_mailing');
      const runs = new Map();
      for (const l of mailable) {
        const k = `${l.community_id}|${l.printed_at}`;
        if (!runs.has(k)) runs.set(k, []);
        runs.get(k).push(l);
      }
      let reviews = 0;
      for (const [k, ls] of runs) {
        const [cid, pAt] = k.split('|');
        const outcomes = Object.fromEntries(ls.map((l) => [l.id, 'mailed']));
        try {
          const r = await recordRunConfirmation({ db: supabase, staff, communityId: cid, method: deliveryMethod, printedAt: pAt, mailedOn, outcomes, batchLetters: ls, note: 'Confirmed from the Mail Queue' });
          reviews += r.cure_deadline_reviews || 0;
        } catch (e) {
          console.error('[confirm-mailed] could not record run', k, e.message);
          return res.status(500).json({ error: 'not_recorded', detail: e.code === 'evidence_not_saved' ? e.message : 'The mailing could not be recorded. Nothing was changed for the remaining runs.' });
        }
      }
      res.locals.cureReviews = reviews;
      const mailedIso = `${mailedOn}T12:00:00+00:00`;

      // The mail piece becomes "mailed" only now, at the person's confirmation,
      // with the date they entered; lock-and-batch leaves it queued.
      try {
        const { data: pcs, error: pErr } = await supabase.from('letter_mail_pieces')
          .select('id, status, events').in('interaction_id', mailable.map((l) => l.id));
        if (pErr) throw pErr;
        for (const p of (pcs || []).filter((x) => x.status === 'queued')) {
          const { error: e2 } = await supabase.from('letter_mail_pieces').update({
            status: 'submitted', submitted_at: mailedIso, mailed_at: mailedIso,
            events: [...(Array.isArray(p.events) ? p.events : []), { ts: now, type: 'mailing_confirmed', by: staff.full_name || staff.email, note: `Confirmed mailed on ${mailedOn} in the ${deliveryMethod} run` }],
          }).eq('id', p.id).eq('status', 'queued');
          if (e2) console.warn('[confirm-mailed] piece update failed:', p.id, e2.message);
        }
      } catch (e) { console.warn('[confirm-mailed] mail-piece confirmation failed:', e.message); }

      // The certified-letter fee posts on a CONFIRMED certified mailing, never at print.
      if (deliveryMethod === 'certified_mail') {
        try {
          const { sweepCertifiedViolationFees } = require('../lib/enforcement/certified_fee');
          sweepCertifiedViolationFees(supabase, { postedByUserId: staff.user.id })
            .then((sum) => { if (sum.posting) console.log(`[certified-fee] posted ${sum.posting} fee(s), $${(sum.total_cents / 100).toFixed(2)}`); })
            .catch((e) => console.warn('[certified-fee] sweep failed (non-fatal):', e.message));
        } catch (e) { console.warn('[certified-fee] sweep not started:', e.message); }
      }
    }
    res.json({ confirmed: mailable.length, held: stale.length, held_wrong_method: misrouted.length, on_hold: onHold.length, mailed_on: mailedOn, cure_deadline_reviews: res.locals.cureReviews || 0 });
  } catch (err) {
    console.error('[mail-queue.confirm-mailed]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/mail-queue/letters
//   Lists each approved-but-not-printed letter individually so staff can see
//   WHICH letters are queued up to mail (rather than just counts) and revert
//   ones that shouldn't be there — e.g., letters approved during testing,
//   letters belonging to inspections that were later discarded.
// ---------------------------------------------------------------------------
router.get('/mail-queue/letters', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    const letterTypes = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_postcard_reminder'];
    let q = supabase
      .from('interactions')
      .select(`
        id, type, delivery_method, status, sent_at, postmark_date, subject, created_at,
        community_id, property_id, violation_id, inspection_id, bundle_id,
        communities:community_id(name)
      `)
      .in('type', letterTypes)
      .in('status', ['approved', 'sent'])
      .is('printed_at', null)
      .order('created_at', { ascending: false })
      .limit(500);
    if (communityId) q = q.eq('community_id', communityId);
    const { data: letters, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    if (!letters || letters.length === 0) return res.json({ letters: [] });

    const propertyIds = [...new Set(letters.map((l) => l.property_id).filter(Boolean))];
    const { data: props } = propertyIds.length
      ? await supabase.from('v_current_property_owners')
          .select('property_id, street_address, unit, owner_name')
          .in('property_id', propertyIds)
      : { data: [] };
    const propById = new Map((props || []).map((p) => [p.property_id, p]));

    // Sign a 1-hour URL for each letter PDF so the Mail Queue UI can preview
    // before deciding whether to cancel an approval. interactions.content
    // holds the storage path for letter types.
    const enriched = await Promise.all(letters.map(async (l) => {
      const p = propById.get(l.property_id);
      let letter_url = null;
      // For letters, interactions.content stores the PDF storage path.
      // Skip postcard-reminder if content is not a path-like string.
      const candidatePath = l.subject && typeof l === 'object' && l.id ? null : null; // noop placeholder
      const { data: full } = await supabase
        .from('interactions')
        .select('content')
        .eq('id', l.id)
        .maybeSingle();
      const storagePath = full && full.content;
      if (storagePath && /\.pdf$/i.test(String(storagePath))) {
        try {
          const { data: sd } = await supabase.storage
            .from('violation-letters')
            .createSignedUrl(storagePath, 60 * 60);
          letter_url = sd && sd.signedUrl;
        } catch (_) {}
      }
      return {
        id:               l.id,
        type:             l.type,
        delivery_method:  l.delivery_method,
        status:           l.status,
        subject:          l.subject,
        created_at:       l.created_at,
        sent_at:          l.sent_at,
        community_name:   (l.communities && l.communities.name) || null,
        property_address: p ? `${p.street_address}${p.unit ? ' #' + p.unit : ''}` : null,
        owner_name:       p ? p.owner_name : null,
        property_id:      l.property_id,
        violation_id:     l.violation_id,
        bundle_id:        l.bundle_id,
        letter_url,
      };
    }));

    res.json({ letters: enriched });
  } catch (err) {
    console.error('[mail-queue.letters]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/mail-queue/cancel
//   Body: { interaction_id }
//   Reverts an approved letter back to draft status so it disappears from
//   Mail Queue and reappears in the Drafts queue for further review. Used
//   when a letter was approved by mistake or belongs to a discarded
//   inspection. Refuses if the letter has already been sent (postmark_date
//   set) — those are audit-grade and must be cancelled via a separate
//   void-letter workflow.
// ---------------------------------------------------------------------------
router.post('/mail-queue/cancel', express.json(), async (req, res) => {
  try {
    const interactionId = req.body && req.body.interaction_id;
    if (!interactionId) return res.status(400).json({ error: 'interaction_id required' });

    const { data: inter, error: getErr } = await supabase
      .from('interactions')
      .select('id, status, postmark_date, printed_at')
      .eq('id', interactionId)
      .maybeSingle();
    if (getErr || !inter) return res.status(404).json({ error: 'interaction not found' });
    if (inter.printed_at) return res.status(409).json({ error: 'letter already printed — cannot cancel' });
    if (inter.postmark_date) return res.status(409).json({ error: 'letter already postmarked — cannot cancel' });
    if (!['approved', 'sent'].includes(inter.status)) {
      return res.status(409).json({ error: `letter is ${inter.status}, not approved — nothing to cancel` });
    }

    const { error: updErr } = await supabase
      .from('interactions')
      .update({ status: 'draft', sent_at: null })
      .eq('id', interactionId);
    if (updErr) return res.status(500).json({ error: updErr.message });

    res.json({ ok: true, interaction_id: interactionId, new_status: 'draft' });
  } catch (err) {
    console.error('[mail-queue.cancel]', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/mail-queue/batch-pdf', express.json(), async (req, res) => {
  try {
    const body = req.body || {};
    const deliveryMethod = body.delivery_method;
    const communityId = body.community_id || null;
    const explicitIds = Array.isArray(body.interaction_ids) ? body.interaction_ids : null;
    if (!deliveryMethod || !['first_class_mail', 'certified_mail'].includes(deliveryMethod)) {
      return res.status(400).json({ error: "delivery_method must be 'first_class_mail' or 'certified_mail'" });
    }
    const letterTypes = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_postcard_reminder'];

    let q = supabase
      .from('interactions')
      .select('id, content, type, subject, sent_at, community_id, property_id')
      .in('type', letterTypes)
      .eq('delivery_method', deliveryMethod)
      .in('status', ['approved', 'sent'])
      .is('printed_at', null)
      .order('sent_at', { ascending: true });
    if (communityId) q = q.eq('community_id', communityId);
    if (explicitIds) q = q.in('id', explicitIds);
    const { data: letters, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    if (!letters || letters.length === 0) {
      return res.status(404).json({ error: 'No pending letters match those filters.' });
    }

    // Download all the PDFs from storage
    const { PDFDocument } = require('pdf-lib');
    const out = await PDFDocument.create();
    let included = [];
    let skipped = [];
    // Dedupe by shared PDF path: a bundle's N interactions share one letter PDF,
    // so a per-interaction merge would print the bundle N times (un-bundling /
    // extra envelopes). Merge each unique letter once. (Ed 2026-07-29.)
    const seenPdf = new Set();
    for (const L of letters) {
      if (!L.content) { skipped.push({ id: L.id, reason: 'no storage path' }); continue; }
      if (seenPdf.has(L.content)) { included.push(L.id); continue; }  // same bundle PDF already merged
      seenPdf.add(L.content);
      try {
        const { data: blob } = await supabase.storage.from('violation-letters').download(L.content);
        if (!blob) { skipped.push({ id: L.id, reason: 'storage missing' }); continue; }
        const ab = await blob.arrayBuffer();
        const src = await PDFDocument.load(ab);
        const copied = await out.copyPages(src, src.getPageIndices());
        copied.forEach((page) => out.addPage(page));
        included.push(L.id);
      } catch (e) {
        skipped.push({ id: L.id, reason: e.message });
      }
    }
    if (included.length === 0) {
      return res.status(500).json({ error: 'Could not load any letter PDFs.', skipped });
    }
    const mergedBytes = await out.save();

    // Mark all included letters as printed
    const stamp = new Date().toISOString();
    await supabase
      .from('interactions')
      .update({ printed_at: stamp })
      .in('id', included);

    // Stream the PDF back to the browser
    const filenameStamp = stamp.replace(/[:.]/g, '-').slice(0, 19);
    const methodLabel = deliveryMethod === 'certified_mail' ? 'CERTIFIED' : 'first-class';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="bedrock-mail-batch-${methodLabel}-${filenameStamp}.pdf"`);
    res.setHeader('X-Bedrock-Included', included.length);
    res.setHeader('X-Bedrock-Skipped', skipped.length);
    res.end(Buffer.from(mergedBytes));
  } catch (err) {
    console.error('[mail-queue.batch-pdf]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/mail-queue/lock-and-batch
// Body: { delivery_method, community_id?, interaction_ids?, postmark_date? }
//
// LEGAL-CRITICAL ENDPOINT. This is the version of batch-pdf that should be
// used for certified §209 letters — and arguably for all letters. It:
//   1. Re-generates each letter PDF with letter_date = postmark_date (today
//      by default), so the cure-by + hearing-request dates in the letter
//      MATCH the actual postmark date. § 209.006(b)(2)(B) keys the 30-day
//      clock to mailing date; this endpoint closes the legal-challenge
//      surface that exists when a letter is drafted today but mailed in
//      three days.
//   2. Updates the corresponding violations' cure_period_ends_at to anchor
//      from the postmark date.
//   3. Stamps interaction.postmark_date + sent_at + printed_at = NOW so the
//      audit trail records the actual legal mailing date.
//   4. Merges the regenerated PDFs into one batch PDF and streams it back.
//
// Per-community letter fees + cure days drive the dates + amounts; defaults
// kick in when the community row hasn't been customized.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// GET /api/enforcement/interactions/:id/delivery-receipts
// Returns the full multi-channel delivery trail for one interaction. Powers
// the property-detail Evidence panel: "mail postmarked May 19, email sent
// May 19 (opened May 20), SMS delivered May 19." When a homeowner calls
// claiming they never got the letter, the operator opens this panel and
// shows — not argues — that three channels reached them on three dates.
// ---------------------------------------------------------------------------
router.get('/interactions/:id/delivery-receipts', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('delivery_receipts')
      .select('id, channel, to_address, status, vendor, vendor_message_id, sent_at, delivered_at, opened_at, clicked_at, failed_at, failure_reason, notes')
      .eq('interaction_id', req.params.id)
      .order('sent_at', { ascending: true });
    if (error) throw error;
    res.json({ receipts: data || [] });
  } catch (err) {
    console.error('[enforcement.delivery-receipts]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/violations/:id/delivery-receipts
// Same shape but scoped to all interactions tied to one violation.
// Used by the violation-evidence view (every letter ever sent + every
// channel attempt on each of those letters).
// ---------------------------------------------------------------------------
router.get('/violations/:id/delivery-receipts', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('delivery_receipts')
      .select('id, interaction_id, channel, to_address, status, vendor, vendor_message_id, sent_at, delivered_at, opened_at, clicked_at, failed_at, failure_reason, notes')
      .eq('violation_id', req.params.id)
      .order('sent_at', { ascending: true });
    if (error) throw error;
    res.json({ receipts: data || [] });
  } catch (err) {
    console.error('[enforcement.violations.delivery-receipts]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/interactions/:id/file
// Serves the EXACT stored letter PDF — the immutable record of what was
// rendered/mailed — via a short-lived signed URL redirect. It NEVER
// regenerates: viewing a sent letter must always show what actually went out,
// not a fresh render off today's data. (Ed 2026-07-18: "I want to see the pdf
// we sent and never change those.") Read-only; touches no data.
// ---------------------------------------------------------------------------
router.get('/interactions/:id/file', async (req, res) => {
  try {
    // Prefer the SEALED archive copy (the locked, hash-verified record of what
    // actually mailed) over the mutable working bucket. Only fall back to the
    // working bucket when a letter hasn't been sealed yet (drafts, or pre-archive
    // sends the backfill hasn't reached).
    let bucket = null, path = null;
    try {
      const { data: arch } = await supabase
        .from('sent_letter_archive')
        .select('archive_path')
        .eq('interaction_id', req.params.id)
        .order('sealed_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (arch && arch.archive_path) { bucket = SENT_ARCHIVE_BUCKET; path = arch.archive_path; }
    } catch (_) { /* ledger table may not exist pre-migration — fall through */ }

    if (!path) {
      const { data: it, error } = await supabase
        .from('interactions')
        .select('content')
        .eq('id', req.params.id)
        .maybeSingle();
      if (error) throw error;
      if (!it || !it.content) return res.status(404).json({ error: 'no file on record for this letter' });
      bucket = 'violation-letters'; path = it.content;
    }

    const { data: sd, error: sErr } = await supabase.storage.from(bucket).createSignedUrl(path, 60 * 30);
    if (sErr || !sd || !sd.signedUrl) return res.status(404).json({ error: 'sealed file is no longer available in storage' });
    return res.redirect(sd.signedUrl);
  } catch (err) {
    console.error('[enforcement.interactions.file]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/observations/:id/photo
// Serves the inspection photo behind a violation (the shot the letter was
// built from) via a signed URL redirect. Read-only.
// ---------------------------------------------------------------------------
router.get('/observations/:id/photo', async (req, res) => {
  try {
    const { data: o, error } = await supabase
      .from('property_observations')
      .select('inspection_photos(storage_path)')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) throw error;
    const path = o && o.inspection_photos && o.inspection_photos.storage_path;
    if (!path) return res.status(404).json({ error: 'no photo on record' });
    const { data: sd, error: sErr } = await supabase.storage
      .from('documents')
      .createSignedUrl(path, 60 * 30);
    if (sErr || !sd || !sd.signedUrl) return res.status(404).json({ error: 'photo is no longer available in storage' });
    return res.redirect(sd.signedUrl);
  } catch (err) {
    console.error('[enforcement.observations.photo]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/mail-queue/lock-and-batch', express.json(), async (req, res) => {
  try {
    const { requireActingUser } = require('./_acting_user');
    const actor = await requireActingUser(req, res);
    if (!actor) return;

    const body = req.body || {};
    const deliveryMethod = body.delivery_method;
    const communityId = body.community_id || null;
    const explicitIds = Array.isArray(body.interaction_ids) ? body.interaction_ids : null;
    if (!deliveryMethod || !['first_class_mail', 'certified_mail'].includes(deliveryMethod)) {
      return res.status(400).json({ error: "delivery_method must be 'first_class_mail' or 'certified_mail'" });
    }
    // Postmark date — today by default. Operator can override (e.g. mailing
    // a batch tomorrow morning, lock it tonight with tomorrow's date).
    const postmarkIso = body.postmark_date
      ? new Date(body.postmark_date).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);
    const postmarkDate = new Date(postmarkIso + 'T12:00:00Z'); // noon UTC anchor

    const letterTypes = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209'];

    let q = supabase
      .from('interactions')
      .select('id, content, type, subject, community_id, property_id, violation_id, observation_id, status, bundle_id')
      .in('type', letterTypes)
      .eq('delivery_method', deliveryMethod)
      .in('status', ['approved', 'sent'])
      .is('printed_at', null)
      .order('sent_at', { ascending: true });
    if (communityId) q = q.eq('community_id', communityId);
    if (explicitIds) q = q.in('id', explicitIds);
    const { data: letters, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    // No letter is printed or mailed for a community Bedrock no longer manages (lib/community/lifecycle).
    {
      const LC = require('../lib/community/lifecycle');
      const verdict = new Map();
      for (const cid of [...new Set((letters || []).map((l) => l.community_id).filter(Boolean))]) verdict.set(cid, LC.evaluate('enforcement', await LC.getLifecycle(cid)));
      const held = new Set((letters || []).filter((l) => verdict.get(l.community_id) && !verdict.get(l.community_id).allowed).map((l) => l.id));
      if (held.size) { for (let i = letters.length - 1; i >= 0; i--) if (held.has(letters[i].id)) letters.splice(i, 1); console.warn('[enforcement] lock-and-batch held', held.size, 'letter(s) for communities no longer managed'); }
    }
    // A certified-stage letter (certified §209 / fine) is never printed in a first-class run: a
    // certified statutory notice must go by certified mail (Ed 2026-10-23). Held, reported, unchanged.
    const _misrouted = [];
    {
      const { deliveryMismatch, letterStageOf } = require('../lib/enforcement/letter_stage');
      for (let i = (letters || []).length - 1; i >= 0; i--) {
        if (deliveryMismatch(letters[i], deliveryMethod)) { _misrouted.push({ id: letters[i].id, reason: `this is a ${letterStageOf(letters[i])} letter and must go by certified mail, not ${deliveryMethod}; held, nothing printed` }); letters.splice(i, 1); }
      }
      if (_misrouted.length) console.warn('[enforcement] lock-and-batch held', _misrouted.length, 'certified-stage letter(s) from a non-certified run');
    }
    if (!letters || letters.length === 0) {
      return res.status(404).json({ error: 'No pending letters match those filters.' });
    }

    const { renderViolationLetterPdf } = require('../lib/enforcement/violation_letter');
    const { PDFDocument } = require('pdf-lib');
    const out = await PDFDocument.create();

    // Cache joined community config + property data across iterations
    const communityCache = new Map();
    async function getCommunity(id) {
      if (communityCache.has(id)) return communityCache.get(id);
      // Try the full select first; fall back to a column-conservative select
      // when a not-yet-run migration leaves new columns absent (so the Mail
      // Queue keeps working even before migration 066 is applied).
      let data = null;
      try {
        const r = await supabase
          .from('communities')
          .select('id, name, legal_name, letter_sender_name, letter_sender_title, letter_fee_courtesy_1_cents, letter_fee_courtesy_2_cents, letter_fee_certified_209_cents, letter_fee_fine_assessed_cents, letter_payment_url, letter_pay_to_name, letter_pay_to_address, letter_cure_days_courtesy_1, letter_cure_days_courtesy_2, letter_cure_days_certified_209, logo_storage_path, logo_mime_type, enforcement_authority_citation, declaration_doc_number, declaration_county, declaration_short_name, force_mow_section_full, cleanup_section_full, force_mow_admin_fee_cents')
          .eq('id', id)
          .maybeSingle();
        if (r.error) throw r.error;
        data = r.data;
      } catch (_) {
        const r2 = await supabase
          .from('communities')
          .select('id, name, legal_name, letter_sender_name, letter_sender_title, letter_fee_courtesy_1_cents, letter_fee_courtesy_2_cents, letter_fee_certified_209_cents, letter_fee_fine_assessed_cents, letter_payment_url, letter_pay_to_name, letter_pay_to_address, letter_cure_days_courtesy_1, letter_cure_days_courtesy_2, letter_cure_days_certified_209, declaration_doc_number, declaration_county, declaration_short_name, force_mow_section_full, cleanup_section_full, force_mow_admin_fee_cents')
          .eq('id', id)
          .maybeSingle();
        data = r2.data;
      }
      communityCache.set(id, data);
      return data;
    }

    // Community-logo buffer cache (one fetch per community per batch).
    const logoCache = new Map();
    async function getCommunityLogo(community) {
      if (!community || !community.logo_storage_path) return null;
      if (logoCache.has(community.id)) return logoCache.get(community.id);
      try {
        const { data: blob } = await supabase.storage.from('documents').download(community.logo_storage_path);
        const buf = blob ? Buffer.from(await blob.arrayBuffer()) : null;
        logoCache.set(community.id, buf);
        return buf;
      } catch (_) {
        logoCache.set(community.id, null);
        return null;
      }
    }

    const included = [];
    const skipped = [];

    // Bundle-aware postmark (Ed 2026-07-23): letters that share a bundle_id are
    // ONE physical envelope covering all that property's violations at a stage.
    // Auto-bundle already grouped them; lock-and-batch used to re-render each
    // interaction alone, undoing the bundle (217 bundles printed as 267). Now we
    // pre-render each multi-member bundle ONCE, with the postmark date, via the
    // SAME helper that produced the draft — so the mailed letter matches the
    // reviewed draft. Singletons are untouched (rendered per-interaction below).
    // Envelopes are grouped by the SAME rule as the draft auto-bundler
    // (_groupLettersIntoEnvelopes: property + stage), NOT by the stored bundle_id,
    // which can be stale when a letter was approved while a later violation at the
    // same house was still being bundled. And a bundle that fails to render is
    // HELD — never printed as separate one-violation letters. (Ed 2026-09-22:
    // 5310 Prairie Dog Fork's three courtesy items silently fell back to three
    // separate letters, two of them without their photo.)
    const _bundleRender = new Map(); // bundle_id -> { pdfBuffer, letterPath }
    const _heldIds = new Set();
    const cryptoMod = require('crypto');
    const _envelopes = await _groupLettersIntoEnvelopes(letters);
    for (const [, members] of _envelopes) {
      if (members.length < 2) continue; // one letter → normal per-interaction path
      // One shared bundle_id per physical envelope, persisted so fee / notice /
      // printout de-dup (all keyed on bundle_id below) and the record agree.
      const ids = new Set(members.map((m) => m.bundle_id).filter(Boolean));
      const bid = ids.size === 1 && members.every((m) => m.bundle_id) ? [...ids][0] : cryptoMod.randomUUID();
      if (members.some((m) => m.bundle_id !== bid)) {
        const { error: bErr } = await supabase.from('interactions').update({ bundle_id: bid }).in('id', members.map((m) => m.id));
        if (bErr) {
          for (const m of members) { _heldIds.add(m.id); skipped.push({ id: m.id, reason: 'could not group this address into one envelope (' + bErr.message + ') — nothing printed for it; print again' }); }
          continue;
        }
        for (const m of members) m.bundle_id = bid;
      }
      let rr = null, lastReason = null;
      for (let attempt = 0; attempt < 2 && !(rr && rr.ok); attempt++) {
        try { rr = await _assembleBundlePdf({ group: members, letterDate: postmarkDate }); if (!rr.ok) lastReason = rr.reason; }
        catch (e) { rr = null; lastReason = e.message; }
      }
      let upErr = null, bundlePath = null;
      if (rr && rr.ok) {
        const stamp = postmarkIso.replace(/-/g, '');
        // bundle id in the name: a second print run for the same house + stage on
        // the same day must not overwrite the file an earlier, already-mailed
        // envelope points to (19831 Big Canyon, Ed 2026-09-22).
        bundlePath = `${members[0].property_id}/bundle-${rr.stage}-postmark-${stamp}-${bid.slice(0, 8)}.pdf`;
        ({ error: upErr } = await supabase.storage.from('violation-letters')
          .upload(bundlePath, rr.pdfBuffer, { contentType: 'application/pdf', upsert: true }));
        if (upErr) lastReason = 'upload failed: ' + upErr.message;
      }
      if (!rr || !rr.ok || upErr) {
        console.warn('[lock-and-batch] bundle HELD (not printed)', bid, lastReason);
        for (const m of members) {
          _heldIds.add(m.id);
          skipped.push({ id: m.id, reason: `combined letter for this address could not be built (${lastReason}) — held, nothing printed for it; print again` });
        }
        continue;
      }
      // Keep a SHA-256 of the combined bytes: every member is checked against it
      // before anything is sealed or printed (Issue #5).
      _bundleRender.set(bid, require('../lib/enforcement/bundle_print_guard').bundleRecord(rr.pdfBuffer, bundlePath));
    }
    // Each once-per-envelope action (add to printout, admin fee, supplemental
    // email/SMS) fires on the FIRST bundle member that actually succeeds — never
    // a pre-designated one — so a member hitting a data error can't drop the
    // whole bundle from the mailing.
    const _bundleAppended = new Set(), _bundleFeeCharged = new Set(), _bundleNotified = new Set();

    for (const L of letters) {
      if (_heldIds.has(L.id)) continue; // already reported in skipped
      try {
        // Fetch violation + joined data needed for regeneration
        const { data: vio } = await supabase
          .from('violations')
          .select('id, property_id, community_id, current_stage, primary_category_id, opened_at, board_priority_at_open, opened_from_observation_id, cure_days_override, source, cure_period_ends_at')
          .eq('id', L.violation_id)
          .maybeSingle();
        if (!vio) { skipped.push({ id: L.id, reason: 'violation not found' }); continue; }

        const community = await getCommunity(vio.community_id);
        if (!community) { skipped.push({ id: L.id, reason: 'community not found' }); continue; }

        // Render the letter at ITS OWN stage (from the interaction TYPE), not the
        // violation's possibly-advanced current_stage: an approved courtesy_1
        // letter must print AS a courtesy_1 even if the case later moved on.
        // (Ed 2026-07-20 — Still Creek letters wouldn't print.)
        const LETTER_STAGE = { letter_courtesy_1: 'courtesy_1', letter_courtesy_2: 'courtesy_2', letter_209: 'certified_209' };
        const renderStage = LETTER_STAGE[L.type] || vio.current_stage;

        // §209 "documented prior contact" for a courtesy_2 / certified letter is
        // the prior NOTICES sent for THIS CASE — the same PROPERTY under the
        // category's confirmed ALIAS GROUP, because one enforcement case can span
        // more than one violation ROW: a re-observation under a sibling category
        // continues the case (the alias-aware "one case per property+category"
        // model). Looking only at this exact violation_id missed the courtesy_1
        // mailed on the predecessor row, so every legitimately-escalated
        // courtesy_2 failed to print. (Ed 2026-07-20 — Still Creek + Eaglewood.)
        let catGroup = [vio.primary_category_id];
        try {
          const { expandCategoryToAliases } = require('../lib/enforcement/category_aliases');
          const g = await expandCategoryToAliases(vio.primary_category_id);
          if (g && g.length) catGroup = g;
        } catch (_) { /* alias table optional — fall back to the exact category */ }
        const { data: priorSent } = await supabase.from('interactions')
          .select('type, sent_at, postmark_date, delivery_method, quality_status, violations:violation_id(primary_category_id)')
          .eq('property_id', vio.property_id).in('type', letterTypes)
          .not('sent_at', 'is', null).neq('id', L.id)
          .neq('quality_status', 'flagged')  // a wrong-address / flagged letter is NOT valid notice
          .order('sent_at', { ascending: true });
        const priorNoticeRows = (priorSent || [])
          .filter((p) => p.violations && catGroup.includes(p.violations.primary_category_id))
          .map((p) => ({ opened_at: p.postmark_date || p.sent_at, current_stage: LETTER_STAGE[p.type], mail_type: p.delivery_method }));
        // CARRIED-IN PRIOR HISTORY (Ed 2026-09-01). A Vantaca-imported violation
        // arrives already at courtesy_2 / certified because the prior manager
        // (Vantaca) sent the earlier notices — trustEd has no courtesy_1 letter
        // to cite, but the homeowner WAS noticed. Without this, every imported
        // escalated case failed the §209 "documented prior contact" check and
        // could not print. Supply the carried-in history so the letter renders
        // and truthfully references the prior notice given under prior management.
        // Do NOT synthesize for a trustEd-native/manual case with no notice — that
        // is a genuine gap that must be caught, not papered over.
        if (priorNoticeRows.length === 0
            && ['courtesy_2', 'certified_209', 'fine_assessed'].includes(renderStage)
            && vio.source === 'vantaca_import') {
          priorNoticeRows.push({
            opened_at: vio.opened_at,
            current_stage: renderStage === 'courtesy_2' ? 'courtesy_1' : 'courtesy_2',
            mail_type: 'first_class_mail',
            carried_in: true,
          });
        }

        // Cure-by date anchored to the postmark date + per-community cure days
        const cureDays = renderStage === 'courtesy_1' ? Number(community.letter_cure_days_courtesy_1 || 20)
                       : renderStage === 'courtesy_2' ? Number(community.letter_cure_days_courtesy_2 || 20)
                       : Number(community.letter_cure_days_certified_209 || 30);
        // Courtesy 2 is a reminder: it keeps the deadline already on the case
        // (from the Courtesy 1 letter) unless extra time was granted on the case.
        const _c2KeepsDeadline = renderStage === 'courtesy_2' && !(Number(vio.cure_days_override) > 0) && !!vio.cure_period_ends_at;
        const cureBy = _c2KeepsDeadline
          ? new Date(vio.cure_period_ends_at).toISOString()
          : new Date(postmarkDate.getTime() + cureDays * 24 * 60 * 60 * 1000).toISOString();

        // Property + owner. owner_contact_id is needed for multi-channel
        // supplemental notices (email/SMS lookups go through contacts).
        const { data: pRow } = await supabase
          .from('v_current_property_owners')
          .select('property_id, street_address, unit, city, state, zip, lot_number, owner_name, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip, owner_contact_id')
          .eq('property_id', vio.property_id)
          .maybeSingle();
        if (!pRow) { skipped.push({ id: L.id, reason: 'property not found' }); continue; }

        // Category + governing doc
        const { data: catRow } = await supabase
          .from('enforcement_categories')
          .select('slug, label, description')
          .eq('id', vio.primary_category_id)
          .maybeSingle();
        let govDoc = null;
        try {
          const { data: prioRow } = await supabase
            .from('community_enforcement_priorities')
            .select('governing_doc_reference, governing_doc_section_title, governing_doc_quote, governing_doc_page')
            .eq('community_id', vio.community_id)
            .eq('category_id', vio.primary_category_id)
            .is('end_date', null)
            .maybeSingle();
          if (prioRow && (prioRow.governing_doc_reference || prioRow.governing_doc_section_title || prioRow.governing_doc_quote)) {
            govDoc = {
              reference:     prioRow.governing_doc_reference,
              section_title: prioRow.governing_doc_section_title,
              quote:         prioRow.governing_doc_quote,
              page:          prioRow.governing_doc_page,
            };
          }
        } catch (_) {}

        // Observation + photo
        let observation = null;
        let closeUpBuffer = null;
        let wideBuffer = null;
        if (vio.opened_from_observation_id) {
          const { data: obs, error: obsErr } = await supabase
            .from('property_observations')
            .select('ai_description, reviewer_notes, severity, created_at, inspection_photo_id, inspection_photos(captured_at, storage_path, paired_wide_photo_id)')
            .eq('id', vio.opened_from_observation_id)
            .maybeSingle();
          if (obsErr) throw new Error('observation lookup failed: ' + obsErr.message);
          if (obs) {
            // Manual entries (staff-typed, description-only) never get an
            // AI-generated ai_description — the finding lives in reviewer_notes,
            // often pasted as a whole drafted letter. The letter validator
            // requires a finding (min 10 chars), so fall back to the cleaned
            // reviewer_notes when ai_description is empty. Without this, every
            // manual violation letter fails to regenerate at Lock+Print time
            // ("Could not regenerate any letter PDFs"). Ed 2026-07-02.
            const finding = (obs.ai_description && obs.ai_description.trim().length >= 10)
              ? obs.ai_description
              : _cleanFinding(obs.reviewer_notes || '', catRow && catRow.label);
            // Freshest evidence: latest re-inspection photo + date, not the
            // opening observation's (Ed 2026-09-08).
            const { latestEvidence } = require('../lib/enforcement/latest_evidence');
            const ev = await latestEvidence(supabase, vio.id, obs);
            observation = { ai_description: finding, severity: obs.severity, captured_at: ev.captured_at || obs.created_at };
            // Photos. A bundled letter already rendered its photos in the
            // pre-pass, so skip the download. For a single letter, a photo on
            // record that can't be loaded THROWS -> the letter is held with the
            // reason, never printed without its evidence (Ed 2026-09-22).
            if (!(L.bundle_id && _bundleRender.has(L.bundle_id))) {
              const { downloadEvidencePhoto } = require('../lib/enforcement/evidence_photo');
              if (ev.storage_path) closeUpBuffer = await downloadEvidencePhoto(supabase, ev.storage_path, { label: (catRow && catRow.label) || 'this violation' });
              const widePhotoId = ev.paired_wide_photo_id;
              if (widePhotoId) {
                const { data: wide, error: wErr } = await supabase.from('inspection_photos').select('storage_path').eq('id', widePhotoId).maybeSingle();
                if (wErr) throw new Error('wide photo lookup failed: ' + wErr.message);
                if (wide && wide.storage_path) wideBuffer = await downloadEvidencePhoto(supabase, wide.storage_path, { label: 'the property (wide shot)' });
              }
            }
          }
        }

        // Priors for §209 history block
        const yearAgo = new Date(); yearAgo.setMonth(yearAgo.getMonth() - 12);
        const { data: priors } = await supabase
          .from('violations')
          .select('opened_at, current_stage')
          .eq('property_id', vio.property_id)
          .eq('primary_category_id', vio.primary_category_id)
          .neq('id', vio.id)
          .gte('opened_at', yearAgo.toISOString())
          .neq('quality_status', 'superseded')
          .order('opened_at', { ascending: false })
          .limit(5);

        // Fetch the community logo for co-branded letterhead (cached per batch)
        const communityLogoBuffer = await getCommunityLogo(community);

        // Same description guarantee as /generate-letter: imported/carryover
        // violations have no trustEd observation, so without this the batch
        // re-render fails validation ("ai_description required") and the letter
        // silently drops out of the printed batch. Category label = the violation.
        if (!observation || !observation.ai_description || String(observation.ai_description).trim().length < 10) {
          const catLabel = (catRow && catRow.label) || 'the noted deed restriction';
          observation = { ...(observation || {}), ai_description: `Condition observed at the property consistent with ${catLabel}.` };
        }

        // Self-help 10-day certified letters (force-mow / cleanup) are a DIFFERENT
        // letter from a §209 covenant notice — §202.018 / Declaration self-help
        // authority, a 10-day cure, and a notice of intent to enter, NOT the §209
        // 30-day cure + hearing letter. They're persisted as type 'letter_209'
        // (because 'letter_force_mow_10day' isn't a valid interactions.type), so
        // this batch path can't tell them apart by type — it must key on the
        // CANONICAL category. Without this, a correctly-drafted force-mow letter
        // reprinted as a generic 30-day §209 notice at mail time. (Ed 2026-07-21.)
        const selfHelpSlug = catRow && catRow.slug;
        const isSelfHelp10Day = selfHelpSlug === 'lawn_force_mow_10day' || selfHelpSlug === 'trash_cleanup_10day' || selfHelpSlug === 'tree_hazard_10day';

        // If this letter is part of a pre-rendered multi-violation bundle, use
        // the ONE consolidated PDF instead of rendering this violation alone.
        const _br = L.bundle_id ? _bundleRender.get(L.bundle_id) : null;
        let pdfBuffer, letterPath;
        // ONE chain (Issue #5): a bundle member uses the combined letter and is
        // NEVER re-rendered alone. The old separate `if (!_br && selfHelp) … else`
        // let the else overwrite every bundle member with a one-violation letter.
        if (_br) {
          pdfBuffer = _br.pdfBuffer; letterPath = _br.letterPath;
        } else if (isSelfHelp10Day) {
          const remedyMode = selfHelpSlug === 'trash_cleanup_10day' ? 'cleanup'
                           : selfHelpSlug === 'tree_hazard_10day'    ? 'tree'
                           : 'lawn';
          // tree + lawn both cite the general self-help section (force_mow_section_full).
          const authorizingSection = remedyMode === 'cleanup' ? community.cleanup_section_full : community.force_mow_section_full;
          // No fallback between cleanup/force-mow articles — citing the wrong
          // Declaration section on a certified self-help notice is real exposure.
          if (!authorizingSection || !community.declaration_doc_number || !community.declaration_county) {
            skipped.push({ id: L.id, reason: `self-help ${remedyMode} config missing (declaration_doc_number / county / section) — set in Community Profile before mailing` });
            continue;
          }
          const shortAddr = `${pRow.street_address}${pRow.unit ? ' #' + pRow.unit : ''}`;
          const cityStateZip = `${pRow.city || ''}, ${pRow.state || 'TX'} ${pRow.zip || ''}`.replace(/^,\s*/, '').replace(/\s+/g, ' ').trim();
          const adminFeeCents = community.force_mow_admin_fee_cents != null ? community.force_mow_admin_fee_cents : 2500;
          // Hearing rights on the first certified notice for this case only.
          const priorCertified = priorNoticeRows.filter((p) => p.current_stage === 'certified_209').length;
          pdfBuffer = await renderForceMowLetterPdf({
            community_legal_name:    community.legal_name || community.name,
            community_short_name:    community.declaration_short_name || community.name,
            letter_date:             postmarkIso,                 // anchor the 10-day clock to the postmark, not the draft date
            certified_mail_number:   null,
            // Recipient = the owner's current mailing address (one resolver, mig 549).
            homeowner_names_block:   [pRow.owner_name || '[Owner Name]', ...mailingAddressOf(pRow, pRow).lines].filter(Boolean).join('\n'),
            property_address_full:   [shortAddr, cityStateZip].filter(Boolean).join(', '),
            property_address_short:  shortAddr,
            declaration_doc_number:  community.declaration_doc_number,
            declaration_county:      community.declaration_county,
            declaration_section_full: authorizingSection,
            observation_date:        (vio.opened_at || '').slice(0, 10),
            observed_condition:      (observation && observation.ai_description)
              || (remedyMode === 'cleanup' ? 'Accumulation of trash, debris, and unsightly materials on the Lot.'
                : remedyMode === 'tree'    ? 'A dead, failing, or hazardous tree on the Lot is at risk of falling, creating an unsafe condition that endangers persons and property.'
                : 'Lawn requires mowing, edging, and weed control.'),
            admin_fee_amount:        `$${(adminFeeCents / 100).toFixed(2)}`,
            include_hearing_rights:  priorCertified === 0,
            remedy_mode:             remedyMode,
            // Evidence photo of the condition (already fetched + downloaded above)
            photo_buffer:            closeUpBuffer || null,
            photo_captured_at:       (observation && observation.captured_at) || null,
          });
        } else {
          // Regenerate the §209 / courtesy letter PDF anchored at the postmark date
          pdfBuffer = await renderViolationLetterPdf({
            violation: {
              id: vio.id,
              current_stage: renderStage,
              cure_period_ends_at: cureBy,
              opened_at: vio.opened_at,
              category_label: catRow && catRow.label,
              board_priority_at_open: vio.board_priority_at_open,
            },
            fixed_cure_by: _c2KeepsDeadline ? cureBy : null,
            cure_days_override: vio.cure_days_override || null, // migration 247 — survives mailing
            property: {
              street_address: pRow.street_address, unit: pRow.unit,
              city: pRow.city, state: pRow.state, zip: pRow.zip, lot_number: pRow.lot_number,
            },
            owner: { full_name: pRow.owner_name, mailing_address: mailingAddressOf(pRow, pRow).text },
            community,
            observation,
            governing_doc: govDoc,
            prior_violations: priorNoticeRows,
            wide_photo_buffer: wideBuffer,
            photo_buffer: closeUpBuffer,
            community_logo_buffer: communityLogoBuffer,
            options: {
              letter_date: postmarkDate,
              sender_name:  community.letter_sender_name,
              sender_title: community.letter_sender_title,
            },
          });
        }

        // FAIL CLOSED (Issue #5): a bundle member may only seal / count / print the
        // combined letter's exact bytes (SHA-256, not object identity). Checked
        // here, BEFORE any upload, fee, status='sent', seal, receipt, notice or
        // batch append for this member.
        if (_br && !require('../lib/enforcement/bundle_print_guard').bundleBytesIntact(pdfBuffer, _br)) {
          console.error('[lock-and-batch] bundle integrity check FAILED; member held', L.id, L.bundle_id);
          skipped.push({ id: L.id, reason: 'combined letter integrity check failed (bytes differ from the reviewed combined letter): held, nothing printed or recorded for it' });
          continue;
        }

        // Upload the per-violation PDF (bundle members are already uploaded once
        // in the pre-pass — skip re-upload and reuse the shared bundle path).
        if (!_br) {
          const LETTERS_BUCKET = 'violation-letters';
          const stamp = postmarkIso.replace(/-/g, '');
          letterPath = `${vio.id}/${vio.current_stage}-postmark-${stamp}.pdf`;
          const { error: upErr } = await supabase.storage
            .from(LETTERS_BUCKET)
            .upload(letterPath, pdfBuffer, { contentType: 'application/pdf', upsert: true });
          if (upErr) {
            skipped.push({ id: L.id, reason: 'upload failed: ' + upErr.message });
            continue;
          }
        }

        // Load the finalized letter PDF once — its page count is recorded on the
        // interaction (for Bedrock billing: pages printed) AND reused for the
        // merged batch PDF below, so we parse it a single time.
        const src = await PDFDocument.load(pdfBuffer);
        const letterPageCount = src.getPageIndices().length;

        // One admin fee per envelope. For a bundle, the first member to reach
        // here carries the full stage fee; the rest are 0.
        let _letterFeeCents = renderStage === 'courtesy_1' ? Number(community.letter_fee_courtesy_1_cents || 0)
          : renderStage === 'courtesy_2' ? Number(community.letter_fee_courtesy_2_cents || 2500)
          : Number(community.letter_fee_certified_209_cents || 3500);
        if (_br) {
          if (_bundleFeeCharged.has(L.bundle_id)) _letterFeeCents = 0;
          else _bundleFeeCharged.add(L.bundle_id);
        }

        // Update violation's cure_period_ends_at + the interaction's
        // content path + postmark_date + sent_at
        const nowIso = new Date().toISOString();
        await supabase.from('violations')
          .update({ cure_period_ends_at: cureBy })
          .eq('id', vio.id);
        await supabase.from('interactions')
          .update({
            content: letterPath,
            postmark_date: postmarkIso,
            sent_at: nowIso,
            status: 'sent',
            page_count: letterPageCount,
            // One admin fee per physical envelope: the first bundle member to
            // reach here carries it, the rest are 0 (matches draft auto-bundle).
            letter_fee_cents: _letterFeeCents,
          })
          .eq('id', L.id);

        // SEAL the exact mailed bytes into the write-once archive + hash ledger.
        // This is the locked record of what went out (Ed 2026-07-18). Best-effort
        // so it never blocks the mailing; the backfill script reconciles any miss.
        await _sealSentLetter({
          interaction_id: L.id, community_id: vio.community_id, violation_id: vio.id,
          property_id: vio.property_id, letter_type: L.type, sent_at: nowIso,
          postmark_iso: postmarkIso, pdfBuffer, source_path: letterPath,
        });

        // Seal the EVIDENCE photo behind this letter (the §209 proof: image +
        // capture timestamp + GPS), so the chain photo→violation→letter is all
        // immutable. Seal the SAME photo the letter shows — the LATEST re-inspection
        // when the case was continued, not the opening observation. (Ed 2026-09-08:
        // a 2nd notice sealed the Aug 3 photo though the property was re-driven
        // Sept 1.) Non-fatal.
        try {
          const { latestEvidence } = require('../lib/enforcement/latest_evidence');
          const { data: _openObs } = vio.opened_from_observation_id
            ? await supabase.from('property_observations').select('inspection_photo_id').eq('id', vio.opened_from_observation_id).maybeSingle()
            : { data: null };
          const _ev = await latestEvidence(supabase, vio.id, _openObs);
          if (_ev && _ev.inspection_photo_id) {
            await _sealEvidencePhoto(_ev.inspection_photo_id, {
              violation_id: vio.id, community_id: vio.community_id, property_id: vio.property_id, role: 'primary',
            });
          }
        } catch (_) {}

        // Mail channel delivery receipt — records the postmark side of the
        // evidence trail. Every channel send produces a delivery_receipts
        // row so the homeowner-complaint defense ("I never got it") can
        // surface all attempts on the property-detail evidence panel.
        try {
          await supabase.from('delivery_receipts').insert({
            interaction_id: L.id,
            community_id:   vio.community_id,
            property_id:    vio.property_id,
            violation_id:   vio.id,
            channel:        deliveryMethod,
            to_address:     mailingAddressOf(pRow, pRow).text,
            status:         'sent',
            vendor:         'usps',
            vendor_message_id: null, // certified tracking number is stamped post-mailing via a separate workflow
            sent_at:        nowIso,
            notes:          'Postmarked ' + postmarkIso,
          });
        } catch (recErr) { console.warn('[lock-and-batch] mail receipt insert failed:', recErr.message); }

        // Multi-channel supplemental notices — email + SMS to the homeowner
        // owner contact, where channel preferences allow. These are TRANSACTIONAL
        // (related to an existing customer relationship under the CC&Rs), so
        // email goes by default; SMS requires explicit sms_opt_in. Each send
        // logs a delivery_receipts row regardless of vendor success.
        // Fire once per physical envelope: for a bundle only on the first member
        // to succeed (the notice carries the consolidated PDF covering every
        // violation), so the homeowner gets one supplemental email/SMS.
        if (!_br || !_bundleNotified.has(L.bundle_id)) {
          if (_br) _bundleNotified.add(L.bundle_id);
          try {
            await _fireSupplementalNotices({
              interactionId: L.id,
              communityId:   vio.community_id,
              community,
              propertyId:    vio.property_id,
              property:      pRow,
              violationId:   vio.id,
              violation:     vio,
              categoryLabel: catRow && catRow.label,
              postmarkIso,
              cureBy,
              pdfBuffer,
              letterPath,
            });
          } catch (notifErr) {
            console.warn('[lock-and-batch] supplemental notices failed:', notifErr.message);
          }
        }

        // Append to merged batch PDF — for a bundle, only ONCE (first member to
        // succeed). The shared consolidated PDF already covers every violation in
        // the bundle, so the other members must not add a duplicate page set.
        if (!_br || !_bundleAppended.has(L.bundle_id)) {
          const copied = await out.copyPages(src, src.getPageIndices());
          copied.forEach((page) => out.addPage(page));
          if (_br) _bundleAppended.add(L.bundle_id);
        }
        included.push(L.id);
      } catch (e) {
        skipped.push({ id: L.id, reason: e.message });
      }
    }

    if (included.length === 0) {
      return res.status(500).json({ error: 'Could not regenerate any letter PDFs.', skipped });
    }

    // Mark all included letters as printed + stamp the locking user
    const printedAt = new Date().toISOString();
    await supabase
      .from('interactions')
      .update({
        printed_at: printedAt,
        locked_by_user_id: actor.id,
      })
      .in('id', included);

    // Log a letter_mail_pieces row per letter with provider='manual' so
    // every mailed letter (whether via Lob or printed-and-stuffed manually)
    // has a unified audit trail. Same UI treats both paths identically.
    try {
      const { data: includedInters } = await supabase
        .from('interactions')
        .select('id, community_id, property_id, violation_id, type, subject, bundle_id')
        .in('id', included);
      // The letter's ACTUAL stage (its subject), not its type: every violation letter is typed
      // letter_209, which recorded first-class courtesy letters as certified_209 mailings.
      const { letterStageOf } = require('../lib/enforcement/letter_stage');
      const stageMap = {
        letter_courtesy_1: 'courtesy_1',
        letter_courtesy_2: 'courtesy_2',
        letter_209:        'certified_209',
        letter_fine:       'fine_assessed',
        letter_hearing:    'hearing_notice',
        letter_force_mow:  'force_mow',
      };
      const pieces = (includedInters || []).map(inter => ({
        interaction_id: inter.id,
        community_id:   inter.community_id,
        property_id:    inter.property_id,
        violation_id:   inter.violation_id,
        bundle_id:      inter.bundle_id,
        stage_at_send:  letterStageOf(inter) || stageMap[inter.type] || 'certified_209',
        provider:       'manual',
        delivery_method: deliveryMethod === 'certified_mail' ? 'certified_mail' : 'first_class',
        return_receipt_requested: deliveryMethod === 'certified_mail',
        // Printed is not mailed: the piece stays queued until a person confirms
        // the mailing (confirm-mailed / record-mailing). The postmark is the plan.
        status:         'queued',
        submitted_at:   null,
        mailed_at:      null,
        events: [{
          ts: printedAt,
          type: 'manual_print_batch',
          note: `Locked + printed in batch by user ${actor.id}, planned postmark ${postmarkIso}; awaiting mailing confirmation`,
        }],
      }));
      if (pieces.length > 0) {
        const { error: mpErr } = await supabase.from('letter_mail_pieces')
          .upsert(pieces, { onConflict: 'interaction_id' });
        if (mpErr) console.warn('[mail-queue.lock-and-batch] letter_mail_pieces upsert failed:', mpErr.message);
      }
      // The certified-letter fee is NOT posted here: printing is not mailing. It
      // posts from confirm-mailed (or a recorded mailing) once the letter is
      // confirmed in the mail (Ed 2026-10-23; two held letters were charged twice
      // at print).
    } catch (e) {
      console.warn('[mail-queue.lock-and-batch] mail piece logging failed (non-fatal):', e.message);
    }

    const mergedBytes = await out.save();
    const filenameStamp = postmarkIso.replace(/-/g, '');
    const methodLabel = deliveryMethod === 'certified_mail' ? 'CERTIFIED' : 'first-class';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="bedrock-mail-batch-${methodLabel}-locked-${filenameStamp}.pdf"`);
    res.setHeader('X-Bedrock-Included', included.length);
    res.setHeader('X-Bedrock-Skipped', skipped.length);
    // Held letters + WHY, so the operator sees them instead of a bare count
    // (they stay in the queue, unprinted). Header-size bounded.
    let _skipDetail = encodeURIComponent(JSON.stringify(skipped.slice(0, 40)));
    if (_skipDetail.length > 6000) _skipDetail = encodeURIComponent(JSON.stringify(skipped.slice(0, 40).map((x) => ({ id: x.id, reason: String(x.reason || '').slice(0, 80) }))));
    res.setHeader('X-Bedrock-Skipped-Detail', _skipDetail.slice(0, 7000));
    res.setHeader('X-Bedrock-Postmark', postmarkIso);
    res.end(Buffer.from(mergedBytes));
  } catch (err) {
    console.error('[mail-queue.lock-and-batch]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// AI DOC-REFERENCE EXTRACTOR
// ---------------------------------------------------------------------------
// Given a community + an enforcement category, scan the community's loaded
// governing documents (declaration_ccrs / bylaws / rules_and_regulations /
// design_document) and ask the AI to identify the specific section that
// addresses this category. Writes the result back to
// community_enforcement_priorities.governing_doc_* so the next letter for
// that (community, category) cites the actual section + quote.
//
// Two flavors:
//   POST /api/enforcement/extract-doc-references/:community_id/:category_id
//     One-shot for a specific pair (used by a UI "suggest reference" button).
//
//   POST /api/enforcement/extract-doc-references/:community_id
//     Batch — scans every category that has priority_weight != 'disabled' and
//     no governing_doc_reference yet (or force=true to redo all).
//
// Uses the existing knowledge_documents + knowledge_chunks vector-search
// infrastructure (migration 011). If the community's CC&Rs haven't been
// ingested as knowledge_documents (source_type='governing_document'),
// returns a hint to ingest first — no error.
// ---------------------------------------------------------------------------

async function _extractDocRefForCategory(communityId, categoryId, options = {}) {
  const Anthropic = require('../lib/ai/anthropic');
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { ok: false, reason: 'ANTHROPIC_API_KEY not set' };

  // 1. Get the category + community context
  const { data: cat } = await supabase
    .from('enforcement_categories')
    .select('id, slug, label, description')
    .eq('id', categoryId)
    .maybeSingle();
  if (!cat) return { ok: false, reason: 'category not found' };

  const { data: comm } = await supabase
    .from('communities')
    .select('id, name, legal_name, management_company_id')
    .eq('id', communityId)
    .maybeSingle();
  if (!comm) return { ok: false, reason: 'community not found' };

  // 2. Find this community's governing-doc knowledge_chunks via vector search.
  //    Build the query embedding from the category label + description so the
  //    semantic search lands on the relevant section.
  const OpenAI = require('openai');
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  if (!process.env.OPENAI_API_KEY) {
    return { ok: false, reason: 'OPENAI_API_KEY not set (needed for embedding query)' };
  }

  const queryText = `${cat.label}. ${cat.description || ''} — covenant or rule for this in an HOA's CC&Rs, bylaws, or rules and regulations.`;
  let queryEmbedding;
  try {
    const embedResp = await openai.embeddings.create({
      model: 'text-embedding-ada-002',
      input: queryText,
    });
    queryEmbedding = embedResp.data[0].embedding;
  } catch (e) {
    return { ok: false, reason: 'embedding failed: ' + e.message };
  }

  // 3. Vector search the knowledge base for the most relevant chunks
  const { data: chunks, error: matchErr } = await supabase.rpc('match_knowledge_chunks', {
    query_embedding: queryEmbedding,
    mgmt_co_id:      comm.management_company_id,
    match_count:     6,
    source_filter:   ['governing_document'],
    community_filter: comm.id,   // scope to THIS community (was cross-community; also keeps demo/prod isolated)
  });
  if (matchErr) return { ok: false, reason: 'search failed: ' + matchErr.message };
  if (!chunks || chunks.length === 0) {
    return { ok: false, reason: 'no governing docs found in knowledge base — ingest CC&Rs / Bylaws first (source_type=governing_document)' };
  }

  // 4. Ask the AI to identify the best section + extract a clean quote
  const client = new Anthropic({ apiKey });
  const chunkBlocks = chunks.map((c, i) =>
    `--- Chunk ${i + 1}  (${c.document_title}, page ${c.page_number || '?'}${c.section_heading ? ', ' + c.section_heading : ''}) ---\n${c.text}`
  ).join('\n\n');

  const systemPrompt = `You are reviewing excerpts from an HOA's governing documents to identify the most relevant section that addresses a specific enforcement category. Your job is to extract a clean citation + short verbatim quote that a violation letter can reference.

Voice: just return the JSON. No preamble, no commentary.

If no chunk clearly addresses the category, set "found": false and explain briefly in "notes".

Always respond with valid JSON:
{
  "found": true|false,
  "reference":     "DCC&Rs Article IV, Section 4.3",   // canonical citation
  "section_title": "Landscaping Standards",             // human-readable heading
  "quote":         "Each Owner shall maintain the Lot in a neat, clean...",  // 1-2 sentences max, verbatim
  "page":          14,                                  // page number from chunk metadata
  "chunk_index":   2,                                   // which provided chunk was used (1-based)
  "confidence":    "low|medium|high",
  "notes":         "optional"
}`;

  const userText = `Community: ${comm.name}
Enforcement category: ${cat.label}
${cat.description ? 'Description: ' + cat.description : ''}

Below are 6 excerpts from the community's governing documents (CC&Rs, Bylaws, or Rules & Regulations). Identify which excerpt most directly addresses this category and extract the citation + a brief verbatim quote.

${chunkBlocks}`;

  let raw;
  try {
    const resp = await client.messages.create({
      model: aiRoute('drv.doc_ref_for_category'),
      max_tokens: 500,
      system: systemPrompt,
      messages: [{ role: 'user', content: userText }],
    });
    raw = (resp.content || []).find((b) => b.type === 'text');
    raw = raw && raw.text || '';
  } catch (e) {
    return { ok: false, reason: 'the AI call failed: ' + e.message };
  }

  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return { ok: false, reason: 'no JSON in the AI response', raw };
  let parsed;
  try { parsed = JSON.parse(jsonMatch[0]); }
  catch (e) { return { ok: false, reason: 'JSON parse failed', raw }; }

  if (!parsed.found) return { ok: true, found: false, notes: parsed.notes, raw };

  // 5. Write back to community_enforcement_priorities (active row)
  const { error: upErr } = await supabase
    .from('community_enforcement_priorities')
    .update({
      governing_doc_reference:     parsed.reference || null,
      governing_doc_section_title: parsed.section_title || null,
      governing_doc_quote:         parsed.quote || null,
      governing_doc_page:          parsed.page || null,
      governing_doc_source:        'ai_extracted',
      governing_doc_extracted_at:  new Date().toISOString(),
    })
    .eq('community_id', communityId)
    .eq('category_id', categoryId)
    .is('end_date', null);
  if (upErr) return { ok: false, reason: 'update failed: ' + upErr.message };

  return {
    ok: true, found: true,
    reference:     parsed.reference,
    section_title: parsed.section_title,
    quote:         parsed.quote,
    page:          parsed.page,
    confidence:    parsed.confidence,
  };
}

// ---------------------------------------------------------------------------
// GET /api/enforcement/categories — list of canonical enforcement categories.
// Used by UI dropdowns (manual prior-violation entry, category override, etc.)
// ---------------------------------------------------------------------------
router.get('/categories', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('enforcement_categories')
      .select('id, slug, label, description, observation_template, default_priority_weight, display_order')
      .order('display_order', { ascending: true });
    if (error) return res.status(500).json({ error: error.message });
    res.json({ categories: data || [] });
  } catch (err) {
    console.error('[enforcement.categories]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/enforcement/categories/:id
// Body: { description?, label?, default_priority_weight?, display_order? }
// Lets the operator tune what the AI looks for per category. The label
// change ripples to every existing observation (joins by id). Description
// is what the AI prompt cites when classifying — wording it tightly is
// the highest-leverage way to improve detection accuracy.
// ---------------------------------------------------------------------------
router.patch('/categories/:id', express.json(), async (req, res) => {
  try {
    const allowedFields = ['description', 'label', 'observation_template', 'default_priority_weight', 'display_order'];
    const patch = {};
    for (const k of allowedFields) {
      if (req.body && Object.prototype.hasOwnProperty.call(req.body, k)) {
        patch[k] = req.body[k];
      }
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'no editable fields supplied' });
    if (patch.default_priority_weight && !['standard','elevated','aggressive','disabled'].includes(patch.default_priority_weight)) {
      return res.status(400).json({ error: 'invalid default_priority_weight' });
    }
    const { data, error } = await supabase
      .from('enforcement_categories')
      .update(patch)
      .eq('id', req.params.id)
      .select('*').single();
    if (error) throw error;
    res.json({ ok: true, category: data });
  } catch (err) {
    console.error('[enforcement.categories.patch]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/category-priorities?community_id=X
// Returns the currently-active priority weight for every category at this
// community. Falls back to category.default_priority_weight when no
// community-specific override exists.
// ---------------------------------------------------------------------------
router.get('/category-priorities', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id_required' });
    const [catRes, prioRes] = await Promise.all([
      supabase.from('enforcement_categories')
        .select('id, slug, label, description, observation_template, default_priority_weight, display_order')
        .order('display_order', { ascending: true }),
      supabase.from('community_enforcement_priorities')
        .select('category_id, priority_weight, set_by_board_vote_date, board_meeting_minutes_ref, notes, governing_doc_reference, governing_doc_section_title, governing_doc_quote, governing_doc_page')
        .eq('community_id', communityId)
        .is('end_date', null),
    ]);
    if (catRes.error) throw catRes.error;
    if (prioRes.error) throw prioRes.error;
    const prioMap = new Map((prioRes.data || []).map(p => [p.category_id, p]));
    const rows = (catRes.data || []).map(c => {
      const p = prioMap.get(c.id);
      return {
        ...c,
        effective_priority: (p && p.priority_weight) || c.default_priority_weight,
        is_overridden: !!p,
        board_vote_date: p && p.set_by_board_vote_date,
        board_minutes_ref: p && p.board_meeting_minutes_ref,
        priority_notes: p && p.notes,
        // Per-(community, category) citation override — when populated,
        // the letter renderer uses these EXACT values and never calls
        // the auto-lookup. This is the encode-Ed pattern: lock the
        // correct citation once, system never gets it wrong again.
        governing_doc_reference:     p && p.governing_doc_reference     || null,
        governing_doc_section_title: p && p.governing_doc_section_title || null,
        governing_doc_quote:         p && p.governing_doc_quote         || null,
        governing_doc_page:          p && p.governing_doc_page          || null,
        has_citation_override: !!(p && p.governing_doc_reference),
      };
    });
    res.json({ community_id: communityId, categories: rows });
  } catch (err) {
    console.error('[enforcement.category-priorities.get]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/enforcement/category-priorities
// Body: { community_id, category_id, priority_weight, board_vote_date?,
//         board_minutes_ref?, notes? }
// End-dates any current row + inserts a new active row. Preserves the
// "why was this enforced" answer even after board recalibration.
// ---------------------------------------------------------------------------
router.put('/category-priorities', express.json(), async (req, res) => {
  try {
    const {
      community_id, category_id, priority_weight, board_vote_date,
      board_minutes_ref, notes,
      governing_doc_reference, governing_doc_section_title,
      governing_doc_quote, governing_doc_page,
    } = req.body || {};
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    if (!category_id) return res.status(400).json({ error: 'category_id_required' });
    if (!['standard','elevated','aggressive','disabled'].includes(priority_weight)) {
      return res.status(400).json({ error: 'invalid priority_weight' });
    }
    // End-date the current active row (if any). Preserves audit trail
    // — both priority recalibrations AND citation corrections show up
    // as historical rows with end_date set.
    const today = new Date().toISOString().slice(0, 10);
    await supabase.from('community_enforcement_priorities')
      .update({ end_date: today })
      .eq('community_id', community_id)
      .eq('category_id', category_id)
      .is('end_date', null);
    // Insert the new active row with both priority + citation fields.
    // Citation fields are nullable — operator may set priority alone,
    // citation alone, or both. Empty strings normalized to NULL so the
    // 'has citation' check is unambiguous.
    const _norm = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null;
    const _normNum = (v) => {
      const n = parseInt(v, 10);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const { data, error } = await supabase.from('community_enforcement_priorities')
      .insert({
        community_id, category_id, priority_weight,
        set_by_board_vote_date:      board_vote_date || null,
        board_meeting_minutes_ref:   board_minutes_ref || null,
        notes:                       notes || null,
        governing_doc_reference:     _norm(governing_doc_reference),
        governing_doc_section_title: _norm(governing_doc_section_title),
        governing_doc_quote:         _norm(governing_doc_quote),
        governing_doc_page:          _normNum(governing_doc_page),
      })
      .select('*').single();
    if (error) throw error;
    res.json({ ok: true, priority: data });
  } catch (err) {
    console.error('[enforcement.category-priorities.put]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// VIOLATION QUALITY ACTIONS
// ---------------------------------------------------------------------------
// PATCH /api/enforcement/violations/:id/quality
//   Body: { quality_status: 'verified' | 'unreviewed' | 'disputed_by_owner' |
//                            'flagged_internal',
//           confidence_weight?: 0-1,
//           review_notes?: string,
//           user_id?: string }
//   Updates the violation's quality fields + records reviewer + timestamp.
//   For 'superseded' (which means "this is being corrected"), use the
//   /violations/:id/correct endpoint instead so an audit row is created.
// ---------------------------------------------------------------------------
router.patch('/violations/:id/quality', express.json(), async (req, res) => {
  try {
    const violationId = req.params.id;
    const body = req.body || {};
    const allowedStatuses = ['verified', 'unreviewed', 'disputed_by_owner', 'flagged_internal'];
    if (body.quality_status && !allowedStatuses.includes(body.quality_status)) {
      return res.status(400).json({ error: 'invalid quality_status (use /correct for superseded)' });
    }
    const patch = { reviewed_at: new Date().toISOString() };
    if (body.quality_status) patch.quality_status = body.quality_status;
    if (typeof body.confidence_weight === 'number') {
      patch.confidence_weight = Math.max(0, Math.min(1, body.confidence_weight));
    } else if (body.quality_status === 'verified') {
      patch.confidence_weight = 1.0;   // verified always promotes to full weight
    }
    if (body.review_notes != null) patch.review_notes = body.review_notes;
    if (body.user_id) patch.reviewed_by_user_id = body.user_id;

    const { data, error } = await supabase
      .from('violations')
      .update(patch)
      .eq('id', violationId)
      .select('id, quality_status, confidence_weight, reviewed_at, reviewed_by_user_id, review_notes')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, violation: data });
  } catch (err) {
    console.error('[violations.quality]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:id/correct
// Body: { correction_type, reason, replacement: {...} | null, user_id? }
//   Records a correction row + sets the original to status='superseded'
//   (which makes confidence_weight=0 effective for escalation math).
//   If correction_type is 'reclassified' / 'wrong_property' and the body
//   includes a replacement object, creates a new violation with the
//   corrected fields and links it via replacement_violation_id.
// ---------------------------------------------------------------------------
router.post('/violations/:id/correct', express.json(), async (req, res) => {
  try {
    const originalId = req.params.id;
    const body = req.body || {};
    const validTypes = ['voided','reclassified','wrong_property','duplicate',
                        'resolved_at_inspection','reissued','merged_into','split_from'];
    if (!validTypes.includes(body.correction_type)) {
      return res.status(400).json({ error: 'invalid correction_type', allowed: validTypes });
    }
    if (!body.reason) {
      return res.status(400).json({ error: 'reason is required for any correction' });
    }
    // Fetch original for snapshot
    const { data: original, error: oErr } = await supabase
      .from('violations')
      .select('*')
      .eq('id', originalId)
      .maybeSingle();
    if (oErr || !original) return res.status(404).json({ error: 'violation not found' });

    // Optionally create a replacement violation. BUT if the property already
    // has an OPEN case in the target category, FOLD into that one instead of
    // opening a parallel violation (Ed: reclassifying into an existing category
    // must not create a conflict). Escalating up stays the deliberate Advance
    // check; we only re-stage the folded case DOWN below if it's now over-staged.
    let replacementId = null;
    let foldedIntoExisting = false;
    if (body.replacement && (body.correction_type === 'reclassified' ||
                              body.correction_type === 'wrong_property' ||
                              body.correction_type === 'reissued')) {
      const r = body.replacement;
      const newPropId = r.property_id || original.property_id;
      const newCommId = r.community_id || original.community_id;
      const newCatId = r.primary_category_id || original.primary_category_id;
      const { data: existingOpen } = await supabase.from('violations')
        .select('id')
        .eq('property_id', newPropId)
        .eq('primary_category_id', newCatId)
        .neq('id', originalId)
        .not('current_stage', 'in', '(cured,closed,voided)')
        .is('resolved_at', null)   // resolved_at IS NULL = the true open flag (cured rows keep their stage)
        .neq('quality_status', 'superseded')
        .order('opened_at', { ascending: false })
        .limit(1);
      if (existingOpen && existingOpen.length) {
        replacementId = existingOpen[0].id;
        foldedIntoExisting = true;
        try {
          await supabase.from('interactions').insert({
            community_id: newCommId, property_id: newPropId, violation_id: replacementId,
            type: 'observation_note', direction: 'internal',
            subject: 'Reclassified into existing open case',
            content: `Violation ${originalId} reclassified (${body.correction_type}) into a category that already had an open case — folded here instead of opening a parallel violation. Reason: ${body.reason}`,
            sent_at: new Date().toISOString(),
          });
        } catch (_) { /* note is best-effort */ }
      } else {
        const { data: created, error: cErr } = await supabase
          .from('violations')
          .insert({
            property_id:         newPropId,
            community_id:        newCommId,
            primary_category_id: newCatId,
            board_priority_at_open: r.board_priority_at_open || original.board_priority_at_open,
            current_stage:       r.current_stage || original.current_stage,
            opened_at:           r.opened_at || original.opened_at,
            opened_from_observation_id: original.opened_from_observation_id,
            source:              'manual_entry',
            confidence_weight:   1.0,
            quality_status:      'verified',
            review_notes:        `Replacement for corrected violation ${originalId}. Reason: ${body.reason}`,
          })
          .select('id')
          .single();
        if (cErr) return res.status(500).json({ error: 'failed to create replacement: ' + cErr.message });
        replacementId = created.id;
      }
    }

    // Mark original superseded
    await supabase.from('violations')
      .update({
        quality_status: 'superseded',
        confidence_weight: 0,
        reviewed_at: new Date().toISOString(),
        reviewed_by_user_id: body.user_id || null,
        review_notes: `Superseded via ${body.correction_type}: ${body.reason}`,
      })
      .eq('id', originalId);
    await _rejectDraftLettersForViolation(originalId, `superseded via ${body.correction_type}`);

    // Drop a correction row
    const { data: correction, error: corrErr } = await supabase
      .from('violation_corrections')
      .insert({
        original_violation_id: originalId,
        correction_type: body.correction_type,
        replacement_violation_id: replacementId,
        reason: body.reason,
        corrected_by_user_id: body.user_id || null,
        original_state: original,
        notes: body.notes || null,
      })
      .select()
      .single();
    if (corrErr) return res.status(500).json({ error: 'failed to record correction: ' + corrErr.message });

    // Superseding/voiding a violation removes it from its category's prior count
    // — a still-open sibling may now be over-staged (e.g. two found on one drive,
    // one corrected away). Re-stage open siblings down to their correct stage.
    // Same downgrade-only, certified-safe cascade used on cure. Best-effort.
    let restaged = [];
    try {
      restaged = await _restageCategoryOpenSiblings(
        original.property_id, original.primary_category_id, originalId,
        `Sibling corrected (${body.correction_type})`
      );
    } catch (e) {
      console.warn('[violations.correct] sibling re-stage failed (correction still recorded):', e.message);
    }

    // If we folded into an existing case in the target category, recompute its
    // stage too (downgrade-only; escalating up stays the manual Advance check).
    if (foldedIntoExisting && replacementId) {
      try { await _restageOpenViolation(replacementId, { reason: 'Reclassified violation folded into this open case' }); }
      catch (e) { console.warn('[violations.correct] folded-case re-stage failed:', e.message); }
    }

    res.json({
      ok: true,
      correction,
      replacement_violation_id: replacementId,
      folded_into_existing: foldedIntoExisting,
      restaged,
    });
  } catch (err) {
    console.error('[violations.correct]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:id/reverse-correction
// Undo the most recent correction on a violation, restoring it from the
// snapshot the correction saved. Staff hit "⚠ Correct → Reclassified" expecting
// to CHANGE a category, but that path supersedes the record without reclassifying
// — so a mis-click silently kills a live case (Laurie 2026-07-23, 4919 Harbor
// Glen: a certified §209 case superseded, nothing reclassified). This is the
// one-click recovery: it restores the exact prior state, no data archaeology.
// ---------------------------------------------------------------------------
router.post('/violations/:id/reverse-correction', express.json(), async (req, res) => {
  try {
    const violationId = req.params.id;
    // Most recent correction whose ORIGINAL is this violation and that we haven't
    // already reversed.
    const { data: corrs, error: cErr } = await supabase
      .from('violation_corrections')
      .select('id, correction_type, replacement_violation_id, original_state, reason, notes, created_at')
      .eq('original_violation_id', violationId)
      .order('created_at', { ascending: false })
      .limit(5);
    if (cErr) return res.status(500).json({ error: cErr.message });
    const corr = (corrs || []).find((c) => !/^REVERSED/i.test(String(c.notes || '')));
    if (!corr) return res.status(404).json({ error: 'no_reversible_correction', detail: 'This record has no correction left to undo.' });
    const snap = corr.original_state || {};
    if (!snap || typeof snap !== 'object' || !snap.id) {
      return res.status(422).json({ error: 'no_snapshot', detail: 'This correction did not save a prior-state snapshot, so it can\'t be auto-reversed.' });
    }

    // Restore the fields the correction overwrote. Only the columns the /correct
    // path touches — never blindly re-write the whole row from an old snapshot
    // (other fields may have legitimately changed since).
    const restore = {
      quality_status: snap.quality_status ?? 'unreviewed',
      confidence_weight: (typeof snap.confidence_weight === 'number') ? snap.confidence_weight : 1.0,
      review_notes: snap.review_notes ?? null,
      reviewed_at: snap.reviewed_at ?? null,
      reviewed_by_user_id: snap.reviewed_by_user_id ?? null,
    };
    // If the correction was an in-place category change, put the category back too.
    if (snap.primary_category_id) restore.primary_category_id = snap.primary_category_id;
    const { error: uErr } = await supabase.from('violations').update(restore).eq('id', violationId);
    if (uErr) return res.status(500).json({ error: uErr.message });

    // Best-effort: if this correction CREATED a fresh replacement violation (not a
    // fold into a pre-existing case), void that orphan so the reversal is clean.
    // We only void one that names this correction's original as its parent, so we
    // never touch a case that already existed. Folds leave the existing case alone.
    if (corr.replacement_violation_id) {
      const { data: repl } = await supabase.from('violations')
        .select('id, review_notes, current_stage').eq('id', corr.replacement_violation_id).maybeSingle();
      const createdByThis = repl && /Replacement for corrected violation/i.test(String(repl.review_notes || ''));
      if (createdByThis && !['voided', 'cured', 'closed'].includes(repl.current_stage)) {
        await supabase.from('violations').update({
          current_stage: 'voided', resolved_via: 'voided', resolved_at: new Date().toISOString(),
          resolved_notes: `Voided — the correction that created it (${corr.id}) was reversed.`,
        }).eq('id', repl.id);
      }
    }

    await supabase.from('violation_corrections').update({
      notes: `REVERSED ${new Date().toISOString().slice(0, 10)} by staff — restored prior state.${corr.notes ? ' | ' + corr.notes : ''}`,
    }).eq('id', corr.id);

    res.json({ ok: true, reversed_correction_id: corr.id, correction_type: corr.correction_type, restored: restore });
  } catch (err) {
    console.error('[violations.reverse-correction]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:id/unvoid
// Bring a VOIDED violation back to an open case. Staff self-serve for the
// merge-void trap: reclassifying into an already-open category used to fold the
// record in and VOID it, and those folds leave no correction row (so
// reverse-correction can't touch them). This restores the record to an open
// courtesy_1 case so staff can work it. (Laurie 2026-07-23, 4706 Lakes of Pine
// Forest — "can we unvoid those so she can work with them.")
// ---------------------------------------------------------------------------
router.post('/violations/:id/unvoid', express.json(), async (req, res) => {
  try {
    const violationId = req.params.id;
    const { data: v, error: vErr } = await supabase.from('violations')
      .select('id, opened_at, current_stage, resolved_notes, enforcement_categories(label)')
      .eq('id', violationId).maybeSingle();
    if (vErr) return res.status(500).json({ error: vErr.message });
    if (!v) return res.status(404).json({ error: 'violation not found' });
    if (v.current_stage !== 'voided') {
      return res.status(409).json({ error: 'not_voided', detail: 'This case isn\'t voided — nothing to un-void.' });
    }
    const who = (() => { try { return (req.body && req.body.user_name) || null; } catch (_) { return null; } })();
    const note = `Un-voided ${new Date().toISOString().slice(0, 10)}${who ? ' by ' + who : ''} — restored to an open courtesy_1 case to work it.`
      + (v.resolved_notes ? ` (Was: ${String(v.resolved_notes).slice(0, 160)})` : '');
    const { error: uErr } = await supabase.from('violations').update({
      current_stage: 'courtesy_1',
      current_stage_started_at: v.opened_at || new Date().toISOString(),
      resolved_via: null,
      resolved_at: null,
      resolved_notes: null,
      review_notes: note,
    }).eq('id', violationId);
    if (uErr) return res.status(500).json({ error: uErr.message });
    res.json({ ok: true, violation_id: violationId, new_stage: 'courtesy_1', category_label: (v.enforcement_categories && v.enforcement_categories.label) || null });
  } catch (err) {
    console.error('[violations.unvoid]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:id/change-category
// Body: { category_id, description?, user_id? }
// Change a violation's category IN PLACE — keep the same case, stage, cure
// clock, and history. This is what staff mean by "fix the category" (Laurie
// 2026-07-23). It is deliberately NON-destructive: it never supersedes or voids
// the record. If the property already has ANOTHER open case in the target
// category, it does NOT auto-merge — it returns a `duplicate_open_case` warning
// and lets the operator decide (merging a case, especially a certified one, is a
// §209 judgment, not an automatic side effect of a typo fix).
// ---------------------------------------------------------------------------
router.post('/violations/:id/change-category', express.json(), async (req, res) => {
  try {
    const violationId = req.params.id;
    const newCategoryId = (req.body || {}).category_id;
    const newDescription = ((req.body || {}).description || '').trim();
    if (!newCategoryId) return res.status(400).json({ error: 'category_id required' });

    const { data: v, error: vErr } = await supabase.from('violations')
      .select('*, enforcement_categories(label)').eq('id', violationId).maybeSingle();
    if (vErr) return res.status(500).json({ error: vErr.message });
    if (!v) return res.status(404).json({ error: 'violation not found' });
    if (['voided', 'cured', 'closed'].includes(v.current_stage) || v.quality_status === 'superseded') {
      return res.status(409).json({ error: 'not_active', detail: 'This record is closed/superseded — undo that first, then change the category.' });
    }
    const { data: newCat, error: ncErr } = await supabase.from('enforcement_categories')
      .select('id, label').eq('id', newCategoryId).maybeSingle();
    if (ncErr) return res.status(500).json({ error: ncErr.message });
    if (!newCat) return res.status(400).json({ error: 'invalid category_id' });

    const priorLabel = (v.enforcement_categories && v.enforcement_categories.label) || '(unknown)';
    if (v.primary_category_id === newCategoryId) {
      return res.json({ ok: true, unchanged: true, category_label: newCat.label });
    }

    // Snapshot BEFORE the change so "↩ Undo" can restore the old category + state.
    const snapshot = { ...v };
    delete snapshot.enforcement_categories;

    // CHECK DUP FIRST — before mutating anything. If the property already has
    // ANOTHER open case in the target category, re-pointing this one collides
    // with the one-open-case-per-(property,category) index (migration 340): the
    // UPDATE throws, the response is a 500, and the WRONG label stays in place.
    // That is the 5818 Acacia Rose Court bug — and it lived here, in the
    // violation-first path, even after the observation-first PATCH path was
    // fixed. Both paths must behave the same: recategorizing must CHANGE the one
    // record, never leave two, and never throw (Ed 2026-09-18: "anything that
    // gets recategorized, the old one is not in the system — it should change,
    // not create 2 violations").
    const { data: dup } = await supabase.from('violations')
      .select('id, current_stage, opened_at')
      .eq('property_id', v.property_id)
      .eq('primary_category_id', newCategoryId)
      .neq('id', violationId)
      .not('current_stage', 'in', '(cured,closed,voided)')
      .is('resolved_at', null)
      .neq('quality_status', 'superseded')
      .order('opened_at', { ascending: true })
      .limit(1).maybeSingle();

    const obsId = v.opened_from_observation_id;

    if (dup) {
      // The corrected category already has a live case. Re-pointing would create
      // a second one, so instead: the case being reclassified is a wrong-label
      // duplicate of the existing correct case. Retire the wrong-label one in
      // favor of the real case — EXCEPT never auto-void a certified §209 /
      // fine_assessed case (merging those is a human §209 decision, not a side
      // effect of a typo fix). For certified, change nothing and surface the
      // conflict for the operator.
      if (['certified_209', 'fine_assessed'].includes(v.current_stage)) {
        return res.status(409).json({
          error: 'duplicate_open_case_certified',
          detail: `This is a certified §209 case, and the property already has an open ${newCat.label} case (${dup.id}). Merging certified cases is a manual §209 decision — resolve it by hand rather than changing the category here.`,
          duplicate_open_case: { id: dup.id, current_stage: dup.current_stage, opened_at: dup.opened_at },
        });
      }
      // Courtesy stage: void the wrong-label case, keep the existing correct one,
      // reject the wrong-label case's drafts, and move the observation onto the
      // correct case so it doesn't re-open the phantom on a future confirm.
      await supabase.from('violations')
        .update({ current_stage: 'voided', resolved_via: 'voided', resolved_at: new Date().toISOString(),
                  review_notes: `Category corrected to ${newCat.label}; that category already has open case ${dup.id}. This ${priorLabel} case was a wrong-label duplicate and was voided in favor of it.` })
        .eq('id', violationId);
      await supabase.from('interactions')
        .update({ status: 'rejected', notes: '[category-change: wrong-label duplicate voided]' })
        .eq('violation_id', violationId).ilike('type', 'letter%').in('status', ['draft', 'awaiting_approval', 'approved']);
      if (obsId) {
        // Move the observation onto the corrected category so a future confirm
        // continues the real case (dup) rather than re-opening this voided one.
        const auditNote = `[Category corrected ${new Date().toISOString().slice(0, 10)}: ${priorLabel} → ${newCat.label}; wrong-label case voided in favor of ${dup.id}]`;
        const { data: obs } = await supabase.from('property_observations').select('reviewer_notes').eq('id', obsId).maybeSingle();
        const opatch = { category_id: newCategoryId, reviewer_notes: obs && obs.reviewer_notes ? `${auditNote}\n${obs.reviewer_notes}` : auditNote };
        if (newDescription) opatch.ai_description = newDescription;
        await supabase.from('property_observations').update(opatch).eq('id', obsId);
      }
      await supabase.from('violation_corrections').insert({
        original_violation_id: violationId, correction_type: 'reclassified', replacement_violation_id: dup.id,
        reason: `Category corrected: ${priorLabel} → ${newCat.label}; corrected category already open (${dup.id}). Wrong-label case voided.`,
        corrected_by_user_id: (req.body || {}).user_id || null, original_state: snapshot,
        notes: 'Category corrected; the wrong-label case was voided in favor of the existing correct case, its drafts rejected.',
      });
      scheduleBundleRebuild(v.property_id);
      return res.json({ ok: true, action: 'voided_wrong_label', category_label: newCat.label, prior_label: priorLabel, kept_case: dup.id });
    }

    // No collision — change the category in place (keeps the same case, stage,
    // cure clock, and history).
    const { error: uErr } = await supabase.from('violations')
      .update({ primary_category_id: newCategoryId }).eq('id', violationId);
    if (uErr) return res.status(500).json({ error: uErr.message });

    // Best-effort: move the linked observation to the new category + description
    // so any future letter renders consistently.
    if (obsId) {
      const auditNote = `[Category changed ${new Date().toISOString().slice(0, 10)}: ${priorLabel} → ${newCat.label} by operator]`;
      const { data: obs } = await supabase.from('property_observations')
        .select('reviewer_notes').eq('id', obsId).maybeSingle();
      const patch = { category_id: newCategoryId, reviewer_notes: obs && obs.reviewer_notes ? `${auditNote}\n${obs.reviewer_notes}` : auditNote };
      if (newDescription) patch.ai_description = newDescription;
      await supabase.from('property_observations').update(patch).eq('id', obsId);
    }

    // Audit-trail correction row (keeps the case ACTIVE; enables undo).
    await supabase.from('violation_corrections').insert({
      original_violation_id: violationId,
      correction_type: 'reclassified',
      replacement_violation_id: null,
      reason: `Category changed in place: ${priorLabel} → ${newCat.label}`,
      corrected_by_user_id: (req.body || {}).user_id || null,
      original_state: snapshot,
      notes: 'In-place category change (record kept active).',
    });

    const duplicate_open_case = null; // no collision reached this branch

    // Re-render this property's DRAFT letter(s) from the NEW category so the
    // reviewed preview matches what ships. Without this the draft PDF stays a
    // frozen snapshot of the OLD category. (Ed 2026-07-30 — same fix as
    // /drafts/:id/reclassify.)
    //
    // DEBOUNCED, not synchronous. Ed 2026-08-25: operators complained every
    // category/description edit hung "a long time between edits" because it
    // blocked the response on a full letter re-render. The render is (a) wasted
    // during Step-1 triage (nobody's viewing the letter PDF yet) and (b)
    // redundant for the MAILED letter, which the mail-queue lock-and-batch step
    // re-renders with the real postmark date regardless. So we update the record
    // now, return immediately, and schedule ONE background rebuild a few seconds
    // after edits settle — a flurry of edits collapses into a single render.
    scheduleBundleRebuild(v.property_id);

    res.json({ ok: true, category_label: newCat.label, prior_label: priorLabel, duplicate_open_case });
  } catch (err) {
    console.error('[violations.change-category]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/property-violations?community_id=  — the violations
// REGISTER by property. Ed 2026-08-25: "there is nowhere I can see this" — a
// sortable list of every home with its violation status and when the last one
// was. Reads v_property_summary, which already carries open_violations,
// worst_open_stage, last_violation_at, etc. Paginated + ordered (Waterview is
// 1,171 homes — past the PostgREST 1000-row cap).
// ---------------------------------------------------------------------------
router.get('/property-violations', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id required' });
    const COLS = [
      'property_id', 'community_id', 'street_address', 'unit', 'owner_name', 'owner_contact_id',
      'resident_name', 'residency_type', 'owner_occupied',
      'open_violations', 'worst_open_stage', 'lifetime_violations', 'violations_last_12mo',
      'last_violation_at', 'last_inspected_at', 'ar_enforcement_stage', 'ar_at_legal',
    ].join(', ');
    const out = [];
    const page = 1000;
    for (let from = 0; from < 100000; from += page) {
      const { data, error } = await supabase.from('v_property_summary').select(COLS)
        .eq('community_id', communityId)
        .order('street_address', { ascending: true })
        .range(from, from + page - 1);
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < page) break;
    }
    res.json({ ok: true, properties: out, count: out.length });
  } catch (err) {
    console.error('[enforcement.property-violations]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/properties/:propertyId/violations — one home's
// violations for the expandable row on the register. Each carries its stage,
// dates, and the latest letter's status so an operator can see what's happening
// without leaving for the 360. (Ed 2026-08-25: "expand and see the violations
// here as well as 360".)
// ---------------------------------------------------------------------------
// Read-only context for the violation rows (Home Sales review panel, register).
// A short note: what the inspector/AI saw, else staff review/resolution notes.
function _violationNote(v, obs) {
  const txt = (obs && (obs.reviewer_notes || obs.ai_description)) || v.review_notes || v.resolved_notes || '';
  const t = String(txt).replace(/\s+/g, ' ').trim();
  return t ? (t.length > 240 ? t.slice(0, 237) + '...' : t) : null;
}
// Next step on the §209 ladder, described, never taken. Certified §209 / fine /
// self-help cases are human-only (Ed's rule), so no automatic step is implied.
const _LETTER_LABEL = { letter_courtesy_1: 'Courtesy notice 1', letter_courtesy_2: 'Courtesy notice 2', letter_209: 'Certified §209 notice' };
function _nextActionText(v, letter, isProtected) {
  if (letter && ['draft', 'approved'].includes(letter.status)) {
    return `${_LETTER_LABEL[letter.type] || 'Notice'} ${letter.status === 'draft' ? 'drafted' : 'approved'}, not yet mailed`;
  }
  if (isProtected) return 'Staff review only (certified §209 / fine / self-help stage)';
  const cure = v.cure_period_ends_at ? String(v.cure_period_ends_at).slice(0, 10) : null;
  const next = { courtesy_1: 'Courtesy notice 2', courtesy_2: 'Certified §209 notice' }[v.current_stage];
  if (!next) return null;
  return cure ? `${next} if still in violation after the cure period ends ${cure}` : `${next} if still in violation at re-inspection`;
}

router.get('/properties/:propertyId/violations', async (req, res) => {
  try {
    const propertyId = req.params.propertyId;
    const { data: vios, error } = await supabase.from('violations')
      .select('id, current_stage, opened_at, cure_period_ends_at, resolved_at, resolved_via, resolved_notes, review_notes, opened_from_observation_id, source, quality_status, enforcement_categories(label, slug)')
      .eq('property_id', propertyId)
      .neq('quality_status', 'superseded')
      .order('opened_at', { ascending: false }).limit(300);
    if (error) throw error;
    const ids = (vios || []).map((v) => v.id);
    // Short description: the observation the case was opened from (what was seen).
    const obsIds = [...new Set((vios || []).map((v) => v.opened_from_observation_id).filter(Boolean))];
    const obsById = new Map();
    for (let i = 0; i < obsIds.length; i += 200) {
      const { data: os, error: oe } = await supabase.from('property_observations')
        .select('id, ai_description, reviewer_notes').in('id', obsIds.slice(i, i + 200));
      if (oe) throw oe;
      for (const o of (os || [])) obsById.set(o.id, o);
    }
    const letterByVio = new Map();
    for (let i = 0; i < ids.length; i += 200) {
      const { data: ls } = await supabase.from('interactions')
        .select('violation_id, type, status, created_at')
        .in('violation_id', ids.slice(i, i + 200))
        .in('type', ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209'])
        .order('created_at', { ascending: false });
      for (const l of (ls || [])) if (!letterByVio.has(l.violation_id)) letterByVio.set(l.violation_id, l);
    }
    const out = (vios || []).map((v) => {
      const l = letterByVio.get(v.id);
      const open = !['cured', 'closed', 'voided'].includes(v.current_stage) && !v.resolved_at;
      // Protected = certified §209 / fine / 10-day self-help. The quick Remove
      // button is hidden for these (Ed's rule — human-only, via the case file).
      const slug = v.enforcement_categories && v.enforcement_categories.slug;
      const isProtected = ['certified_209', 'fine_assessed'].includes(v.current_stage) || _SELF_HELP_SLUGS.has(slug);
      return {
        id: v.id,
        category: (v.enforcement_categories && v.enforcement_categories.label) || '—',
        stage: v.current_stage, open, protected: isProtected,
        opened_at: v.opened_at, cure_period_ends_at: v.cure_period_ends_at,
        resolved_at: v.resolved_at, resolved_via: v.resolved_via, source: v.source,
        letter_status: l ? l.status : null, letter_date: l ? l.created_at : null,
        letter_type: l ? l.type : null,
        notes: _violationNote(v, obsById.get(v.opened_from_observation_id)),
        next_action: open ? _nextActionText(v, l, isProtected) : null,
      };
    });
    res.json({ ok: true, violations: out });
  } catch (err) {
    console.error('[enforcement.properties.violations]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/reconcile?community_id=&window_days=  — re-inspection
// reconciliation PREVIEW (read-only). Ed 2026-08-25: the cure-lapse engine has
// never run, so courtesy cases pile up — never escalated when still violating,
// never closed when cured. This computes, from the recent drive(s), what SHOULD
// happen, WITHOUT changing anything:
//   • ESCALATE — open courtesy case, cure period lapsed, and re-observed in the
//     window (still violating) -> should advance to the next courtesy notice.
//   • CURE — open courtesy case whose property WAS inspected in the window but
//     the category was NOT re-flagged (came back clean) -> should close as cured.
//   • PROTECTED — certified §209 / fine / 10-day self-help. NEVER auto-touched
//     (Ed's hard rule; they may have been served outside trustEd). Info only.
// Only trustEd_native, courtesy-tier cases are ever candidates.
// ---------------------------------------------------------------------------
const _SELF_HELP_SLUGS = new Set(['lawn_force_mow_10day', 'trash_cleanup_10day', 'tree_hazard_10day']);
router.get('/reconcile', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id required' });
    const windowDays = Math.min(180, Math.max(7, Number(req.query.window_days) || 60));
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const now = Date.now();

    // Open violations for the community (paginated, ordered).
    const open = [];
    for (let from = 0; from < 100000; from += 1000) {
      const { data, error } = await supabase.from('violations')
        .select('id, property_id, primary_category_id, current_stage, source, opened_at, cure_period_ends_at, current_stage_started_at, enforcement_categories(slug, label)')
        .eq('community_id', communityId)
        .not('current_stage', 'in', '(cured,closed,voided)').is('resolved_at', null).neq('quality_status', 'superseded')
        .order('opened_at', { ascending: true }).range(from, from + 999);
      if (error) throw error;
      open.push(...(data || []));
      if (!data || data.length < 1000) break;
    }

    // Recent observations in the window: which (property,category) were re-flagged,
    // and which properties were inspected at all.
    const augObs = [];
    for (let from = 0; from < 100000; from += 1000) {
      const { data, error } = await supabase.from('property_observations')
        .select('property_id, category_id, created_at')
        .eq('community_id', communityId).gte('created_at', since)
        .order('created_at', { ascending: true }).range(from, from + 999);
      if (error) throw error;
      augObs.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    // Latest sighting time per property, and per property+category. Comparing to
    // a violation's opened_at excludes its OWN originating observation (a
    // re-inspection is a LATER sighting, not the one that opened the case) — the
    // self-citation trap that otherwise flags every case as "re-observed".
    const maxByProp = new Map(), maxByPC = new Map();
    for (const o of augObs) {
      const t = new Date(o.created_at).getTime();
      if (t > (maxByProp.get(o.property_id) || 0)) maxByProp.set(o.property_id, t);
      const k = `${o.property_id}|${o.category_id}`;
      if (t > (maxByPC.get(k) || 0)) maxByPC.set(k, t);
    }

    // Property display info for the candidate rows.
    const propIds = [...new Set(open.map((v) => v.property_id).filter(Boolean))];
    const propInfo = new Map();
    for (let i = 0; i < propIds.length; i += 300) {
      const { data } = await supabase.from('v_property_summary')
        .select('property_id, street_address, unit, owner_name, owner_contact_id')
        .in('property_id', propIds.slice(i, i + 300));
      for (const p of (data || [])) propInfo.set(p.property_id, p);
    }

    const isProtected = (v) => ['certified_209', 'fine_assessed'].includes(v.current_stage)
      || (v.enforcement_categories && _SELF_HELP_SLUGS.has(v.enforcement_categories.slug));
    const isCourtesyOurs = (v) => ['courtesy_1', 'courtesy_2'].includes(v.current_stage)
      && (!v.source || v.source === 'trustEd_native') && !isProtected(v);

    const escalate = [], cure = [];
    const protectedCount = { certified_209: 0, fine_assessed: 0, ten_day: 0 };
    const row = (v) => {
      const p = propInfo.get(v.property_id) || {};
      return {
        violation_id: v.id, property_id: v.property_id,
        address: (p.street_address || '—') + (p.unit ? ' #' + p.unit : ''),
        owner: p.owner_name || null, owner_contact_id: p.owner_contact_id || null,
        category: (v.enforcement_categories && v.enforcement_categories.label) || '—',
        stage: v.current_stage, opened_at: v.opened_at, cure_period_ends_at: v.cure_period_ends_at,
      };
    };
    for (const v of open) {
      if (isProtected(v)) {
        if (v.current_stage === 'certified_209') protectedCount.certified_209++;
        else if (v.current_stage === 'fine_assessed') protectedCount.fine_assessed++;
        else protectedCount.ten_day++;
        continue;
      }
      if (!isCourtesyOurs(v)) continue;
      // Require the re-sighting to be from a LATER DRIVE, not another photo in
      // the SAME pass. Photos in one drive span minutes, so a raw timestamp
      // compare makes a just-opened case look "re-inspected & clean" (Ed
      // 2026-08-25: 8/11 Trash Cans wrongly showed cure). A 2-day gap cleanly
      // separates same-drive noise from a genuine later re-inspection (drives
      // are days/weeks apart) and errs toward "leave" (never a false cure).
      const REINSPECT_GAP_MS = 2 * 24 * 60 * 60 * 1000;
      const openedT = new Date(v.opened_at).getTime() + REINSPECT_GAP_MS;
      const reObserved = (maxByPC.get(`${v.property_id}|${v.primary_category_id}`) || 0) > openedT;
      const propReInspected = (maxByProp.get(v.property_id) || 0) > openedT;
      // Internal 10-day escalation cadence (Ed 2026-09-15, all communities):
      // ready to escalate once 10 days have passed at the current stage, even
      // though the courtesy letter states a 20-day cure to the owner. reObserved
      // (a later drive, 2-day gap) still guards against same-drive escalation,
      // and protected stages (certified_209 / fine_assessed / 10-day self-help)
      // were already excluded above, so those only ever get a continuation.
      const stageStartedMs = v.current_stage_started_at ? new Date(v.current_stage_started_at).getTime() : new Date(v.opened_at).getTime();
      const tenDaysAtStage = (now - stageStartedMs) >= (10 * 24 * 60 * 60 * 1000);
      if (reObserved && tenDaysAtStage) {
        escalate.push({ ...row(v), next_stage: v.current_stage === 'courtesy_1' ? 'courtesy_2' : 'certified_209 (needs your review — not automatic)' });
      } else if (propReInspected && !reObserved) {
        cure.push(row(v));
      }
    }

    res.json({
      ok: true, community_id: communityId, window_days: windowDays,
      counts: { escalate: escalate.length, cure: cure.length,
        protected: protectedCount.certified_209 + protectedCount.fine_assessed + protectedCount.ten_day },
      protected: protectedCount,
      escalate, cure,
    });
  } catch (err) {
    console.error('[enforcement.reconcile]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/reconcile/apply  { action:'escalate'|'cure',
//   violation_ids:[...], user_name? } — apply the reviewed reconciliation.
// EVERY id is re-guarded server-side (a stale client list must never move a
// protected case): courtesy tier only, trustEd_native only, never a 10-day
// self-help category, never superseded. Escalate ONLY advances courtesy_1 ->
// courtesy_2 (drafting the 2nd notice); courtesy_2 -> certified is refused as
// needs_human. Cure closes the case as resolved_via='cured'. Certified §209 /
// fine / 10-day can never be reached here. (Ed 2026-08-25 hard rule.)
// ---------------------------------------------------------------------------
router.post('/reconcile/apply', express.json(), async (req, res) => {
  try {
    const action = (req.body || {}).action;
    const ids = Array.isArray((req.body || {}).violation_ids) ? (req.body || {}).violation_ids : [];
    const actor = ((req.body || {}).user_name || 'staff').toString().slice(0, 80);
    if (!['escalate', 'cure'].includes(action)) return res.status(400).json({ error: 'action must be escalate or cure' });
    if (!ids.length) return res.status(400).json({ error: 'no violation_ids' });

    const applied = [], skipped = [];
    for (const id of ids.slice(0, 500)) {
      const { data: v } = await supabase.from('violations')
        .select('id, property_id, community_id, primary_category_id, current_stage, source, opened_at, board_priority_at_open, quality_status, enforcement_categories(slug)')
        .eq('id', id).maybeSingle();
      if (!v) { skipped.push({ id, reason: 'not_found' }); continue; }
      // HARD GUARDS — re-checked on the server for every id.
      if (!['courtesy_1', 'courtesy_2'].includes(v.current_stage)) { skipped.push({ id, reason: `protected_stage_${v.current_stage}` }); continue; }
      if (v.source && v.source !== 'trustEd_native') { skipped.push({ id, reason: 'imported_not_ours' }); continue; }
      if (v.enforcement_categories && _SELF_HELP_SLUGS.has(v.enforcement_categories.slug)) { skipped.push({ id, reason: 'ten_day_self_help_protected' }); continue; }
      if (v.quality_status === 'superseded') { skipped.push({ id, reason: 'superseded' }); continue; }

      if (action === 'cure') {
        const { error } = await supabase.from('violations')
          .update({ current_stage: 'cured', resolved_via: 'cured', resolved_at: new Date().toISOString(),
            resolved_notes: `Re-inspected clean via reconciliation (${actor}) — not observed on a later drive.` })
          .eq('id', id).in('current_stage', ['courtesy_1', 'courtesy_2']); // optimistic guard vs concurrent change
        if (error) { skipped.push({ id, reason: 'update_failed: ' + error.message }); continue; }
        applied.push({ id, action: 'cured' });
        continue;
      }

      // action === 'escalate' — only courtesy_1 -> courtesy_2 is automatic.
      if (v.current_stage !== 'courtesy_1') { skipped.push({ id, reason: 'only_courtesy_1_auto_advances' }); continue; }
      const priorityWeight = await _getPriorityWeight(v.community_id, v.primary_category_id);
      const decision = decideEscalation({ prior_violations: [], priority_weight: priorityWeight, is_cure_lapse: true, current_stage: v.current_stage });
      // Never auto anything but a courtesy_2 target.
      if (decision.needs_board_review || !decision.should_open || decision.stage !== 'courtesy_2') {
        skipped.push({ id, reason: `needs_human_${decision.stage || 'review'}` });
        continue;
      }
      // The ONE shared workflow: letter first (Drafts), then the stage; a failure
      // leaves the case at Courtesy 1 with the reason. (Ed 2026-10-23)
      let _recActor = null;
      try { const { getActingUser } = require('./_acting_user'); _recActor = await getActingUser(req); } catch (_) {}
      const r = await _advanceWithStageLetter({ violationId: id, toStage: 'courtesy_2', actor: _recActor || { full_name: actor }, source: 'reconciliation', reason: 'Re-observed on a later drive (reconciliation)' });
      if (!r.ok) { skipped.push({ id, reason: r.code + ': ' + r.message }); continue; }
      applied.push({ id, action: r.advanced ? 'advanced_to_courtesy_2' : 'already_courtesy_2', letter_drafted: !!r.letter_interaction_id, letter_interaction_id: r.letter_interaction_id || null });
    }

    res.json({ ok: true, action, applied_count: applied.length, skipped_count: skipped.length, applied, skipped });
  } catch (err) {
    console.error('[enforcement.reconcile.apply]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/interactions/:id/record-mailing
// Body: { mailed_date: 'YYYY-MM-DD', delivery_method?, certified_tracking_number?,
//         reason?, user_name? }
// Record that a letter was physically mailed — with its TRUE date, method, and
// proof. Built because a manually-mailed certified §209 letter (mailed by hand
// on 7/15, outside the mail-queue lock-and-batch) got the wrong date: the record
// only got a printed/sent stamp when it was belatedly locked days later, so it
// read as mailed on the lock date, not the real mail date. This lets staff stamp
// the actual mail date + certified tracking number at the moment they mail it, so
// every piece of mail carries a correct, provable history (Ed 2026-07-23: "all
// mail needs proper history and records"). The cure clock recomputes from the
// TRUE mail date — the deadline that governs is the one on the letter the owner
// actually received.
// ---------------------------------------------------------------------------
router.post('/interactions/:id/record-mailing', express.json(), async (req, res) => {
  try {
    // ADMIN ONLY. This rewrites a §209 letter's mail date + cure clock, re-renders
    // the PDF, and appends a corrected seal. While the platform is still
    // stabilizing, that power stays with the owner — a general staffer must not
    // be able to alter a sealed enforcement record. (Ed 2026-07-23.)
    const { requireAdmin } = require('./_require_admin');
    const admin = await requireAdmin(req, res); if (!admin) return;

    const { id } = req.params;
    const body = req.body || {};
    const mailedDate = String(body.mailed_date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(mailedDate)) {
      return res.status(400).json({ error: 'mailed_date_required', detail: 'Provide the actual mail date as YYYY-MM-DD.' });
    }
    // Noon UTC keeps the calendar date stable across the Central offset (no
    // midnight date-shift). postmark_date is a plain date column.
    const stampIso = `${mailedDate}T12:00:00+00:00`;
    const whoName = (admin.full_name || admin.email || body.user_name || 'Admin');

    const { data: ix, error: iErr } = await supabase.from('interactions')
      .select('id, type, subject, status, violation_id, community_id, property_id, observation_id, postmark_date, sent_at, printed_at, delivery_method, certified_tracking_number, notes')
      .eq('id', id).maybeSingle();
    if (iErr) return res.status(500).json({ error: iErr.message });
    if (!ix) return res.status(404).json({ error: 'interaction_not_found' });
    if (!/^letter/.test(String(ix.type || ''))) {
      return res.status(400).json({ error: 'not_a_letter', detail: 'Mailing can only be recorded on a letter.' });
    }

    const method = body.delivery_method || ix.delivery_method || 'certified_mail';
    const tracking = (body.certified_tracking_number || '').trim() || ix.certified_tracking_number || null;
    // A certified-stage letter recorded as mailed by anything but certified mail
    // is an explicit correction and needs its reason on the record (Ed 2026-10-23).
    const { deliveryMismatch, letterStageOf } = require('../lib/enforcement/letter_stage');
    if (deliveryMismatch(ix, method) && !String(body.reason || '').trim()) {
      return res.status(400).json({ error: 'correction_reason_required', detail: `This is a ${letterStageOf(ix)} letter, which must go by certified mail. Recording it as ${method} is a correction: give the reason.` });
    }
    const wasSent = ix.status === 'sent';
    const auditParts = [`[Mailing recorded ${new Date().toISOString().slice(0, 10)} by ${whoName}: physically mailed ${mailedDate} via ${method}${tracking ? ', tracking ' + tracking : ''}.`];
    if (wasSent) auditParts.push(` Corrected prior stamp (postmark ${ix.postmark_date || '-'}, sent ${(ix.sent_at || '-').slice(0, 10)}).`);
    if (body.reason) auditParts.push(` Reason: ${body.reason}.`);
    auditParts.push(']');
    const audit = auditParts.join('');

    const { error: uErr } = await supabase.from('interactions').update({
      status: 'sent',
      delivery_method: method,
      certified_tracking_number: tracking,
      postmark_date: mailedDate,
      sent_at: stampIso,
      printed_at: stampIso,
      mailed_at: stampIso,
      notes: ix.notes ? `${audit}\n${ix.notes}` : audit,
    }).eq('id', id);
    if (uErr) return res.status(500).json({ error: uErr.message });

    // Keep the mail piece in step with what was actually mailed: its stage, method,
    // date and tracking, with the prior values kept in its event history.
    try {
      const { data: pc, error: pcErr } = await supabase.from('letter_mail_pieces')
        .select('id, stage_at_send, delivery_method, status, mailed_at, tracking_number, events').eq('interaction_id', id).maybeSingle();
      if (pcErr) throw pcErr;
      if (pc) {
        const pieceMethod = (method === 'certified_mail' || method === 'certified_return_receipt') ? method : (method === 'first_class_mail' ? 'first_class' : pc.delivery_method);
        const stageNow = letterStageOf(ix);
        await supabase.from('letter_mail_pieces').update({
          stage_at_send: stageNow,
          delivery_method: pieceMethod,
          mailed_at: stampIso,
          submitted_at: stampIso,
          status: ['queued', 'submitted'].includes(pc.status) ? 'submitted' : pc.status,
          tracking_number: tracking || pc.tracking_number || null,
          events: [...(Array.isArray(pc.events) ? pc.events : []), {
            ts: new Date().toISOString(), type: 'mailing_recorded', by: whoName,
            prior: { stage_at_send: pc.stage_at_send, delivery_method: pc.delivery_method, status: pc.status, mailed_at: pc.mailed_at, tracking_number: pc.tracking_number },
            note: audit,
          }],
        }).eq('id', pc.id);
      }
    } catch (e) { console.warn('[record-mailing] mail piece sync failed:', e.message); }
    if (method === 'certified_mail' || method === 'certified_return_receipt') {
      try {
        const { sweepCertifiedViolationFees } = require('../lib/enforcement/certified_fee');
        sweepCertifiedViolationFees(supabase, { postedByUserId: admin.id || null })
          .catch((e) => console.warn('[certified-fee] sweep failed (non-fatal):', e.message));
      } catch (_) { /* best-effort */ }
    }

    // Recompute the cure clock on the linked violation from the TRUE mail date.
    let cureInfo = null;
    if (ix.violation_id) {
      const { data: v } = await supabase.from('violations')
        .select('id, current_stage, community_id, cure_days_override').eq('id', ix.violation_id).maybeSingle();
      if (v && ['courtesy_1', 'courtesy_2', 'certified_209'].includes(v.current_stage)) {
        const { data: comm } = await supabase.from('communities')
          .select('letter_cure_days_courtesy_1, letter_cure_days_courtesy_2, letter_cure_days_certified_209')
          .eq('id', v.community_id).maybeSingle();
        const cureDays = Number(v.cure_days_override)
          || (v.current_stage === 'courtesy_1' ? Number(comm && comm.letter_cure_days_courtesy_1) || 20
            : v.current_stage === 'courtesy_2' ? Number(comm && comm.letter_cure_days_courtesy_2) || 20
            : Number(comm && comm.letter_cure_days_certified_209) || 30);
        const cureEnds = new Date(Date.parse(stampIso) + cureDays * 86400000).toISOString();
        await supabase.from('violations').update({
          current_stage_started_at: stampIso,
          cure_period_ends_at: cureEnds,
        }).eq('id', ix.violation_id);
        cureInfo = { cure_days: cureDays, cure_period_ends_at: cureEnds.slice(0, 10) };
      }
    }

    // Re-render the letter PDF at the TRUE mail date (cure clock is already
    // corrected above, so the rendered deadline matches), then APPEND a corrected
    // seal. The sealed archive is write-once + immutable by design, so we never
    // edit the old seal — we add a new one, and the viewer serves the most recent.
    // This keeps the document + the immutable record consistent with the dates,
    // through the exact same render engine every letter uses. (Ed 2026-07-23.)
    let pdfRegenerated = false;
    if (ix.violation_id && /^letter/.test(String(ix.type || ''))) {
      try {
        const group = [{ id: ix.id, violation_id: ix.violation_id, observation_id: ix.observation_id, community_id: ix.community_id, property_id: ix.property_id, type: ix.type }];
        const rr = await _assembleBundlePdf({ group, letterDate: new Date(stampIso) });
        if (rr && rr.ok && rr.pdfBuffer) {
          const stamp = mailedDate.replace(/-/g, '');
          const contentPath = `${ix.violation_id}/${rr.stage}-postmark-${stamp}.pdf`;
          const { error: upErr } = await supabase.storage.from('violation-letters')
            .upload(contentPath, rr.pdfBuffer, { contentType: 'application/pdf', upsert: true });
          if (upErr) throw new Error('working-copy upload: ' + upErr.message);
          let pageCount = null;
          try { const { PDFDocument } = require('pdf-lib'); const doc = await PDFDocument.load(rr.pdfBuffer); pageCount = doc.getPageIndices().length; } catch (_) { /* page count best-effort */ }
          await supabase.from('interactions').update({ content: contentPath, page_count: pageCount }).eq('id', id);
          // Append the corrected seal (never overwrite the original).
          await _sealSentLetter({
            interaction_id: id, community_id: ix.community_id, violation_id: ix.violation_id,
            property_id: ix.property_id, letter_type: ix.type, sent_at: stampIso,
            postmark_iso: mailedDate, pdfBuffer: rr.pdfBuffer, source_path: contentPath,
          });
          pdfRegenerated = true;
        }
      } catch (e) {
        // Never lose the date/cure correction over a render hiccup — surface it.
        console.warn('[record-mailing] PDF re-render/reseal skipped:', e.message);
      }
    }

    res.json({ ok: true, interaction_id: id, mailed_date: mailedDate, delivery_method: method, certified_tracking_number: tracking, was_correction: wasSent, cure: cureInfo, pdf_regenerated: pdfRegenerated });
  } catch (err) {
    console.error('[enforcement.record-mailing]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/manual
// Body: { property_id, category_id, opened_at, current_stage, source?,
//         confidence_weight?, notes?, user_id? }
//   Manually creates a prior violation. Used to backfill known-existing
//   violations that aren't in trustEd (e.g., Vantaca records not yet imported,
//   verbal history from a homeowner). Defaults to source='manual_entry',
//   confidence_weight=0.8, quality_status='verified'.
// ---------------------------------------------------------------------------
router.post('/violations/manual', express.json(), async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.property_id || !body.category_id || !body.opened_at) {
      return res.status(400).json({ error: 'property_id, category_id, opened_at required' });
    }
    const validStages = ['courtesy_1','courtesy_2','certified_209','fine_assessed','cured','closed','voided'];
    const stage = body.current_stage || 'courtesy_1';
    if (!validStages.includes(stage)) {
      return res.status(400).json({ error: 'invalid current_stage' });
    }
    // An OPEN case is never created at Fine Assessed (Ed 2026-10-24); a closed
    // historical record of a past fine is still allowed.
    if (stage === 'fine_assessed' && !body.resolved_at) {
      return res.status(409).json({ error: 'fine_requires_approval', message: 'An open violation cannot be created at Fine Assessed. A fine can only be assessed by the fine approver after a Certified §209 notice.' });
    }
    // Look up community_id from property
    const { data: prop } = await supabase
      .from('properties')
      .select('community_id')
      .eq('id', body.property_id)
      .maybeSingle();
    if (!prop) return res.status(404).json({ error: 'property not found' });

    // Source weight defaults live in lib/enforcement/source_weights.js —
    // single source of truth across every import path. NEVER hardcode a
    // weight here; the helper enforces consistency so the next "Vantaca
    // was actually full-trust" realization only needs ONE file changed.
    const source = body.source || 'manual_entry';
    const weight = (typeof body.confidence_weight === 'number')
      ? Math.max(0, Math.min(1, body.confidence_weight))
      : defaultWeightForSource(source);

    const { data, error } = await supabase
      .from('violations')
      .insert({
        property_id:        body.property_id,
        community_id:       prop.community_id,
        primary_category_id: body.category_id,
        board_priority_at_open: body.board_priority_at_open || 'standard',
        current_stage:      stage,
        cure_period_ends_at: body.cure_period_ends_at || null,
        opened_at:          body.opened_at,
        resolved_at:        body.resolved_at || null,
        resolved_via:       body.resolved_via || null,
        resolved_notes:     body.resolved_notes || null,
        source,
        confidence_weight:  weight,
        quality_status:     body.quality_status || 'verified',
        reviewed_at:        new Date().toISOString(),
        reviewed_by_user_id: body.user_id || null,
        review_notes:       body.notes || 'Manually entered prior violation',
      })
      .select()
      .single();
    if (error) return res.status(500).json({ error: error.message });

    res.json({ ok: true, violation: data });
  } catch (err) {
    console.error('[violations.manual]', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/extract-doc-references/:community_id/:category_id', async (req, res) => {
  try {
    const result = await _extractDocRefForCategory(req.params.community_id, req.params.category_id);
    return res.json(result);
  } catch (err) {
    console.error('[extract-doc-references.single]', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/extract-doc-references/:community_id', express.json(), async (req, res) => {
  try {
    const communityId = req.params.community_id;
    const force = !!(req.body && req.body.force);

    // List active enforcement priorities for this community + their current state
    const { data: prios, error: prioErr } = await supabase
      .from('community_enforcement_priorities')
      .select('category_id, priority_weight, governing_doc_reference, enforcement_categories(label)')
      .eq('community_id', communityId)
      .is('end_date', null);
    if (prioErr) return res.status(500).json({ error: prioErr.message });

    const targets = (prios || []).filter((p) => p.priority_weight !== 'disabled' &&
                                                 (force || !p.governing_doc_reference));
    if (targets.length === 0) {
      return res.json({ processed: 0, skipped: (prios || []).length, message: 'Nothing to extract (all categories have references already, or pass force=true).' });
    }

    const results = [];
    for (const t of targets) {
      const r = await _extractDocRefForCategory(communityId, t.category_id);
      results.push({
        category: t.enforcement_categories && t.enforcement_categories.label,
        category_id: t.category_id,
        ...r,
      });
      // gentle pacing to keep the AI + OpenAI happy
      await new Promise((r) => setTimeout(r, 300));
    }
    const found = results.filter((r) => r.ok && r.found).length;
    const notFound = results.filter((r) => r.ok && !r.found).length;
    const errored = results.filter((r) => !r.ok).length;
    res.json({ processed: results.length, found, not_found: notFound, errored, results });
  } catch (err) {
    console.error('[extract-doc-references.batch]', err);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// FINE SCHEDULE + FINE ASSESSMENT (Phase 7c)
// ---------------------------------------------------------------------------
// Most TX HOAs have a fine schedule in their CC&Rs but the board has
// historically declined to fine. The schema is built to default-OFF: a
// community must explicitly turn fines_enabled = TRUE (with board minutes
// reference) before auto-fines fire. Per-category overrides let boards
// fine for some things but not others.
// ===========================================================================

// ---------------------------------------------------------------------------
// GET /api/enforcement/fine-schedule/:community_id
//   Returns the resolved per-(category) schedule for the community plus the
//   community-level toggle state. Backs the Fine Schedule UI.
// ---------------------------------------------------------------------------
router.get('/fine-schedule/:community_id', async (req, res) => {
  try {
    const communityId = req.params.community_id;
    const { data: comm } = await supabase
      .from('communities')
      .select('id, name, fines_enabled, fines_enabled_set_by_board_date, fines_enabled_board_minutes_ref, fines_disabled_reason')
      .eq('id', communityId)
      .maybeSingle();
    if (!comm) return res.status(404).json({ error: 'community not found' });

    const { data: resolved, error: rErr } = await supabase
      .from('v_resolved_fine_schedule')
      .select('*')
      .eq('community_id', communityId);
    if (rErr) return res.status(500).json({ error: rErr.message });

    res.json({ community: comm, schedule: resolved || [] });
  } catch (err) {
    console.error('[fine-schedule.get]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/enforcement/fine-schedule/:community_id/community-toggle
//   Body: { fines_enabled, board_minutes_ref?, board_vote_date?, disabled_reason? }
//   Master toggle for the community. Records who/when/why.
// ---------------------------------------------------------------------------
router.patch('/fine-schedule/:community_id/community-toggle', express.json(), async (req, res) => {
  try {
    // Turning fines on or off is the root of fine authority: fine approver only.
    const { requireStaff } = require('./_require_admin');
    const user = await requireStaff(req, res);
    if (!user) return;
    const FA = require('../lib/enforcement/fine_authority');
    if (!FA.isFineApprover(user, req.params.community_id)) return res.status(403).json(FA.NOT_APPROVER);
    const communityId = req.params.community_id;
    const body = req.body || {};
    if (typeof body.fines_enabled !== 'boolean') {
      return res.status(400).json({ error: 'fines_enabled (boolean) required' });
    }
    const patch = {
      fines_enabled: body.fines_enabled,
    };
    if (body.fines_enabled) {
      patch.fines_enabled_board_minutes_ref = body.board_minutes_ref || null;
      patch.fines_enabled_set_by_board_date = body.board_vote_date || new Date().toISOString().slice(0, 10);
      patch.fines_disabled_reason = null;
    } else {
      patch.fines_disabled_reason = body.disabled_reason || 'Board has not authorized fine enforcement';
    }
    const { data, error } = await supabase
      .from('communities')
      .update(patch)
      .eq('id', communityId)
      .select('id, fines_enabled, fines_enabled_set_by_board_date, fines_enabled_board_minutes_ref, fines_disabled_reason')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, community: data });
  } catch (err) {
    console.error('[fine-schedule.community-toggle]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/enforcement/fine-schedule/:community_id/row
//   Body: { category_id?: null|uuid, fines_enabled, first_offense_amount,
//           second_offense_amount, third_offense_amount, recurring_offense_amount,
//           board_minutes_ref?, board_vote_date?, notes? }
//   Upserts a per-(category-or-default) schedule row. Time-bounded: ends the
//   active row (if any) and inserts the new one so history is preserved.
//   category_id = null means this is the COMMUNITY-DEFAULT row.
// ---------------------------------------------------------------------------
router.put('/fine-schedule/:community_id/row', express.json(), async (req, res) => {
  try {
    // The fine schedule is what makes a fine possible: fine approver only.
    const { requireStaff } = require('./_require_admin');
    const user = await requireStaff(req, res);
    if (!user) return;
    const FA = require('../lib/enforcement/fine_authority');
    if (!FA.isFineApprover(user, req.params.community_id)) return res.status(403).json(FA.NOT_APPROVER);
    const communityId = req.params.community_id;
    const body = req.body || {};
    const categoryId = body.category_id || null;
    const today = new Date().toISOString().slice(0, 10);

    // End-date any active row for this (community, category) pair
    let endQ = supabase.from('community_category_fine_schedule')
      .update({ effective_end_date: today, updated_at: new Date().toISOString() })
      .eq('community_id', communityId)
      .is('effective_end_date', null);
    if (categoryId) endQ = endQ.eq('category_id', categoryId);
    else            endQ = endQ.is('category_id', null);
    await endQ;

    // Insert the new active row
    const { data: created, error: cErr } = await supabase
      .from('community_category_fine_schedule')
      .insert({
        community_id: communityId,
        category_id: categoryId,
        fines_enabled: body.fines_enabled !== false,   // default true if the row exists
        first_offense_amount:     body.first_offense_amount   != null ? Number(body.first_offense_amount)   : null,
        second_offense_amount:    body.second_offense_amount  != null ? Number(body.second_offense_amount)  : null,
        third_offense_amount:     body.third_offense_amount   != null ? Number(body.third_offense_amount)   : null,
        recurring_offense_amount: body.recurring_offense_amount != null ? Number(body.recurring_offense_amount) : null,
        set_by_board_vote_date:   body.board_vote_date || null,
        board_meeting_minutes_ref: body.board_minutes_ref || null,
        set_by_user_id: FA.actorId(user),
        notes: body.notes || null,
      })
      .select()
      .single();
    if (cErr) return res.status(500).json({ error: cErr.message });
    res.json({ ok: true, schedule_row: created });
  } catch (err) {
    console.error('[fine-schedule.row]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:id/assess-fine
//   Body: {} (nothing in the body decides the fine). Fine approver only.
//   Puts a fine into the posting queue for a Certified §209 case, at the
//   amount on the board's fine schedule for this offense number. Refused with
//   a plain-English reason unless lib/enforcement/fine_authority.js says the
//   board has authorized it (fines on for the community AND a real schedule
//   row for the category). There is NO override: board_resolution_ref,
//   override_reason, amount and user_id in the body are ignored.
//   Queueing is not a charge. Posting to a homeowner account is closed until
//   the notice-and-hearing record exists (see PATCH /fine-queue/:id).
//   Side effects (only when allowed):
//     - violation.current_stage = 'fine_assessed' (guarded on the prior stage)
//     - fine_posting_queue row (status='queued'), assessed_by = signed-in user
//     - internal_note interaction recording who assessed it
// ---------------------------------------------------------------------------
router.post('/violations/:id/assess-fine', express.json(), async (req, res) => {
  try {
    const { requireStaff } = require('./_require_admin');
    const user = await requireStaff(req, res);
    if (!user) return;
    const FA = require('../lib/enforcement/fine_authority');
    const violationId = req.params.id;
    const { data: v, error: vErr } = await supabase
      .from('violations')
      .select('id, property_id, community_id, primary_category_id, current_stage, current_stage_started_at, cure_period_ends_at, quality_status, resolved_at')
      .eq('id', violationId)
      .maybeSingle();
    if (vErr) throw vErr;
    if (!v) return res.status(404).json({ error: 'violation_not_found', message: 'The violation could not be found.' });
    if (!FA.isFineApprover(user, v.community_id)) return res.status(403).json(FA.NOT_APPROVER);

    // Offense number: alias-aware, excludes this case, superseded and voided cases.
    const aliasIds = await expandCategoryToAliases(v.primary_category_id);
    const offenseCount = await FA.countOffenses({ supabase, violation: v, aliasIds });

    const authority = await FA.checkFineAuthority({ supabase, violation: v, offenseCount });
    if (!authority.ok) {
      return res.status(409).json({ error: authority.reason, message: authority.message, offense_count: offenseCount });
    }
    const amount = authority.amount;
    const actorId = FA.actorId(user);
    const nowTs = new Date().toISOString();

    // Stage first, guarded so a concurrent change is refused, then the queue
    // row; if the queue row fails the stage change is undone.
    const { data: upd, error: upErr } = await supabase.from('violations').update({
      current_stage: 'fine_assessed',
      current_stage_started_at: nowTs,
      cure_period_ends_at: null,
    }).eq('id', violationId).eq('current_stage', v.current_stage).select('id');
    if (upErr) throw upErr;
    if (!upd || !upd.length) return res.status(409).json({ error: 'stage_changed', message: 'The case changed while the fine was being assessed. Reload and try again.' });

    const { data: queueEntry, error: qErr } = await supabase
      .from('fine_posting_queue')
      .insert({
        violation_id: violationId,
        property_id: v.property_id,
        community_id: v.community_id,
        amount,
        assessed_by_user_id: actorId,
        notes: `Assessed per ${authority.source} fine schedule (offense ${offenseCount}) by ${FA.actorName(user)}. Not posted: posting needs the notice and hearing record.`,
      })
      .select()
      .single();
    if (qErr) {
      console.error('[violations.assess-fine] queue insert failed, undoing stage:', qErr.message);
      await supabase.from('violations')
        .update({ current_stage: v.current_stage, current_stage_started_at: v.current_stage_started_at || null, cure_period_ends_at: v.cure_period_ends_at || null })
        .eq('id', violationId).eq('current_stage', 'fine_assessed');
      return res.status(500).json({ error: 'queue_failed', message: 'The fine could not be queued, so the case was left unchanged.' });
    }

    const { error: iErr } = await supabase.from('interactions').insert({
      community_id: v.community_id,
      property_id: v.property_id,
      violation_id: violationId,
      type: 'internal_note',
      direction: 'internal',
      subject: `Fine assessed: $${amount.toFixed(2)} (offense #${offenseCount})`,
      content: `${FA.actorName(user)} assessed this fine per the ${authority.source} fine schedule. It is queued, not posted to the homeowner account.`,
      sent_by_user_id: actorId,
      sent_at: nowTs,
      status: 'sent',
    });
    if (iErr) console.warn('[violations.assess-fine] audit note failed:', iErr.message);

    res.json({
      ok: true,
      violation_id: violationId,
      fine_amount: amount,
      offense_count: offenseCount,
      queue_entry_id: queueEntry.id,
      schedule_source: authority.source,
      posted: false,
    });
  } catch (err) {
    console.error('[violations.assess-fine]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:id/resolve
//   Manually close an open violation. Ed 2026-06-10: needed for the cases
//   where a violation gets cured WITHOUT a fresh inspection finding —
//   homeowner emails/texts a photo saying "we mowed", manager spots the
//   cure during a drive-by without logging a full inspection, or the
//   board says "let's drop this one" for a documented reason.
//
//   The system already auto-closes when a new inspection at the property
//   finds the category clean. This endpoint covers the explicit-manual
//   close path so staff don't have to log a fake inspection to close
//   one violation.
//
//   Body: { resolved_via, resolved_notes }
//     resolved_via: 'manual_cured' (default) | 'manual_board_dismissed' |
//                   'manual_owner_confirmed' | 'manual_other'
//     resolved_notes: free text required for audit trail
//
//   Refuses if violation is already in a terminal stage. Single source of
//   truth: this is the ONLY way to set current_stage='cured' or 'closed'
//   from outside the AI-analyze observation chain.
// ---------------------------------------------------------------------------
const ALLOWED_RESOLVE_VIA = new Set([
  'manual_cured',
  'manual_board_dismissed',
  'manual_owner_confirmed',
  'manual_other',
]);
router.post('/violations/:id/resolve', express.json(), async (req, res) => {
  try {
    const violationId = req.params.id;
    const body = req.body || {};
    const resolvedVia = body.resolved_via || 'manual_cured';
    const resolvedNotes = (body.resolved_notes || '').trim();
    if (!ALLOWED_RESOLVE_VIA.has(resolvedVia)) {
      return res.status(400).json({ error: `resolved_via must be one of: ${[...ALLOWED_RESOLVE_VIA].join(', ')}` });
    }
    if (!resolvedNotes) {
      return res.status(400).json({ error: 'resolved_notes required for audit trail' });
    }

    const { data: v, error: vErr } = await supabase
      .from('violations')
      .select('id, current_stage, property_id, community_id, primary_category_id, resolved_at')
      .eq('id', violationId)
      .maybeSingle();
    if (vErr || !v) return res.status(404).json({ error: 'violation not found' });
    // resolved_at set = already closed (cured rows keep their courtesy stage).
    if (v.resolved_at || v.current_stage === 'cured' || v.current_stage === 'closed' || v.current_stage === 'voided') {
      return res.status(400).json({ error: `violation already resolved/closed` });
    }

    const targetStage = (resolvedVia === 'manual_board_dismissed' || resolvedVia === 'manual_other')
      ? 'closed'
      : 'cured';

    // violations.resolved_via is CHECK-constrained to ('cured','fine','withdrawn',
    // 'voided') (migration 050). Map the endpoint's granular reason onto that set;
    // the specific reason rides along in resolved_notes so nothing is lost.
    const RESOLVED_VIA_DB = {
      manual_cured: 'cured',
      manual_owner_confirmed: 'cured',
      manual_board_dismissed: 'withdrawn',
      manual_other: 'withdrawn',
    };
    const resolvedViaDb = RESOLVED_VIA_DB[resolvedVia] || 'cured';

    const { error: uErr } = await supabase
      .from('violations')
      .update({
        current_stage: targetStage,
        resolved_via: resolvedViaDb,
        resolved_at: new Date().toISOString(),
        resolved_notes: `[${resolvedVia}] ${resolvedNotes}`,
      })
      .eq('id', violationId);
    if (uErr) return res.status(500).json({ error: uErr.message });

    // Auto-reset: this cure/close may close the enforcement chain for its
    // category. Recompute any still-open violation in the same category down to
    // its correct (lower) stage. Downgrade-only; never touches a §209 certified
    // notice. Best-effort — a re-stage hiccup never fails the cure itself.
    let restaged = [];
    try {
      restaged = await _restageCategoryOpenSiblings(
        v.property_id, v.primary_category_id, violationId,
        `Prior violation ${targetStage} (${resolvedVia})`
      );
    } catch (e) {
      console.warn('[enforcement.resolve] sibling re-stage failed (cure still recorded):', e.message);
    }

    res.json({ ok: true, violation_id: violationId, new_stage: targetStage, resolved_via: resolvedVia, restaged });
  } catch (err) {
    console.error('[enforcement.resolve]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/stale-violations?community_id=&min_age_days=30&quiet_days=30
//   Ed 2026-09-01. Surfaces open violations that have gone QUIET — opened a
//   while ago and NOT re-observed on recent drives. The most likely reason a
//   violation stops being seen is the homeowner fixed it, but the record was
//   never closed — a dormant backlog that inflates every enforcement count and
//   (with the re-inspection escalation) would draft second notices for issues
//   that are already cured. This is a REVIEW surface: it never closes anything;
//   the operator picks the ones that are actually resolved. Re-observation is
//   ALIAS-AWARE (a re-obs under a sibling category still counts as "seen").
// ---------------------------------------------------------------------------
router.get('/stale-violations', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id required' });
    const minAge = Math.max(0, Number(req.query.min_age_days) || 30);
    const quietDays = Math.max(1, Number(req.query.quiet_days) || 30);
    const { fetchAllQuery } = require('../lib/db/fetch_all');
    const nowMs = Date.now();
    const ageCut = new Date(nowMs - minAge * 86400000).toISOString();
    const quietCut = new Date(nowMs - quietDays * 86400000).toISOString();

    // Open violations older than minAge.
    const open = await fetchAllQuery(() => supabase.from('violations')
      .select('id, property_id, primary_category_id, current_stage, source, opened_at, last_continued_at, continuation_count')
      .eq('community_id', communityId)
      .not('current_stage', 'in', '(cured,closed,voided)')
      .is('resolved_at', null)
      .lt('opened_at', ageCut), { orderBy: 'opened_at' });
    if (!open.length) return res.json({ community_id: communityId, min_age_days: minAge, quiet_days: quietDays, total: 0, candidates: [] });

    // Recent observations (last quietDays) → which cases were re-seen.
    const recentObs = await fetchAllQuery(() => supabase.from('property_observations')
      .select('property_id, category_id, created_at')
      .eq('community_id', communityId).gte('created_at', quietCut), { orderBy: 'created_at' });

    // Confirmed alias groups so a re-obs under a sibling label still counts.
    const parent = new Map();
    const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    const union = (a, b) => { if (!parent.has(a)) parent.set(a, a); if (!parent.has(b)) parent.set(b, b); parent.set(find(a), find(b)); };
    const { data: aliasRows } = await supabase.from('enforcement_category_aliases').select('canonical_category_id, alias_category_id').eq('status', 'confirmed');
    (aliasRows || []).forEach((r) => { if (r.canonical_category_id && r.alias_category_id) union(r.canonical_category_id, r.alias_category_id); });
    const gk = (c) => (parent.has(c) ? find(c) : c);
    const reobserved = new Set();
    recentObs.forEach((o) => reobserved.add(`${o.property_id}|${gk(o.category_id)}`));

    // Candidates = open+old violations NOT re-observed in the quiet window.
    const candidates = open.filter((v) => !reobserved.has(`${v.property_id}|${gk(v.primary_category_id)}`));
    if (!candidates.length) return res.json({ community_id: communityId, min_age_days: minAge, quiet_days: quietDays, total: 0, candidates: [] });

    // Enrich: address + owner, category label, whether any letter ever went out.
    const propIds = [...new Set(candidates.map((v) => v.property_id))];
    const catIds = [...new Set(candidates.map((v) => v.primary_category_id))];
    const vIds = candidates.map((v) => v.id);
    const propMap = new Map(); const catMap = new Map(); const letterMap = new Map();
    for (let i = 0; i < propIds.length; i += 300) {
      const { data } = await supabase.from('v_current_property_owners').select('property_id, street_address, unit, owner_name').in('property_id', propIds.slice(i, i + 300));
      (data || []).forEach((p) => propMap.set(p.property_id, p));
    }
    { const { data } = await supabase.from('enforcement_categories').select('id, label').in('id', catIds); (data || []).forEach((c) => catMap.set(c.id, c.label)); }
    for (let i = 0; i < vIds.length; i += 200) {
      const { data } = await supabase.from('interactions').select('violation_id, type, mailed_at').in('violation_id', vIds.slice(i, i + 200)).in('type', ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209']);
      (data || []).forEach((l) => { const cur = letterMap.get(l.violation_id) || { any: false, mailed: false }; cur.any = true; if (l.mailed_at) cur.mailed = true; letterMap.set(l.violation_id, cur); });
    }
    const daysSince = (d) => Math.floor((nowMs - new Date(d).getTime()) / 86400000);
    const rows = candidates.map((v) => {
      const lastActivity = v.last_continued_at || v.opened_at;
      const p = propMap.get(v.property_id) || {};
      const lt = letterMap.get(v.id) || { any: false, mailed: false };
      return {
        violation_id: v.id, property_id: v.property_id,
        street_address: p.street_address || null, unit: p.unit || null, owner_name: p.owner_name || null,
        category: catMap.get(v.primary_category_id) || null,
        current_stage: v.current_stage, source: v.source,
        opened_at: v.opened_at, age_days: daysSince(v.opened_at),
        last_activity_at: lastActivity, quiet_days: daysSince(lastActivity),
        continuation_count: v.continuation_count || 0,
        has_letter: lt.any, letter_mailed: lt.mailed,
      };
    }).sort((a, b) => b.quiet_days - a.quiet_days);

    res.json({ community_id: communityId, min_age_days: minAge, quiet_days: quietDays, total: rows.length, candidates: rows });
  } catch (err) {
    console.error('[enforcement.stale-violations]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/stale-violations/close
//   Body: { violation_ids: [], resolved_notes? }
//   Bulk-closes the operator-selected stale violations as presumed-cured. Uses
//   the SAME close logic as /violations/:id/resolve (update + sibling restage);
//   reversible via the normal restage/re-open path. Never touches a certified
//   §209 / fine — those need a deliberate single-case decision, not a sweep.
// ---------------------------------------------------------------------------
router.post('/stale-violations/close', express.json(), async (req, res) => {
  try {
    const ids = Array.isArray(req.body.violation_ids) ? req.body.violation_ids.filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'violation_ids required' });
    const note = (req.body.resolved_notes || 'Presumed cured — not re-observed on recent drives (stale-review close).').trim();
    const closed = []; const skipped = []; const errors = [];
    for (const id of ids) {
      const { data: v } = await supabase.from('violations')
        .select('id, current_stage, property_id, primary_category_id, resolved_at').eq('id', id).maybeSingle();
      if (!v) { skipped.push({ id, reason: 'not_found' }); continue; }
      if (v.resolved_at || ['cured', 'closed', 'voided'].includes(v.current_stage)) { skipped.push({ id, reason: 'already_resolved' }); continue; }
      // Certified §209 / fines stay a deliberate single-case decision.
      if (['certified_209', 'fine_assessed'].includes(v.current_stage)) { skipped.push({ id, reason: 'staff_gated_stage' }); continue; }
      const { error: uErr } = await supabase.from('violations').update({
        current_stage: 'cured', resolved_via: 'cured', resolved_at: new Date().toISOString(),
        resolved_notes: `[manual_cured] ${note}`,
      }).eq('id', id);
      if (uErr) { errors.push({ id, error: uErr.message }); continue; }
      try { await _restageCategoryOpenSiblings(v.property_id, v.primary_category_id, id, 'Prior violation cured (stale-review close)'); } catch (_) {}
      closed.push(id);
    }
    res.json({ ok: true, closed: closed.length, skipped, errors, closed_ids: closed });
  } catch (err) {
    console.error('[enforcement.stale-violations.close]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:id/send-to-attorney
//   Body: { firm?, matter_ref?, notes?, user_id? }
//   Marks a §209 covenant violation as handed to the association's attorney.
//   VIOLATION-level (not the account/collections at_legal state). Stays open
//   and still 'certified_209' — this is a flag, not a stage change — so the
//   case keeps its history. Once flagged, the Schedule calendar stops showing
//   its cure deadline (counsel owns that clock). If it later comes back, staff
//   mark it cured via /resolve; the flag persists as history on the cured row.
//   Guard: only a certified §209 case that's still open can be sent.
// ---------------------------------------------------------------------------
router.post('/violations/:id/send-to-attorney', express.json(), async (req, res) => {
  try {
    const violationId = req.params.id;
    const body = req.body || {};
    const { data: v, error: vErr } = await supabase
      .from('violations')
      .select('id, current_stage, resolved_at, sent_to_attorney_at')
      .eq('id', violationId)
      .maybeSingle();
    if (vErr || !v) return res.status(404).json({ error: 'violation not found' });
    if (v.resolved_at || ['cured', 'closed', 'voided'].includes(v.current_stage)) {
      return res.status(400).json({ error: 'violation already resolved/closed' });
    }
    // Any OPEN case can go to the attorney — not just certified §209. We inherit
    // accounts already at legal that never ran through our certified-letter
    // pipeline, and DRV cases can be referred to counsel at any stage. The stage
    // stays as-is; the sent_to_attorney flag takes it off the Schedule calendar.
    if (v.sent_to_attorney_at) {
      return res.status(400).json({ error: 'already marked sent to the attorney' });
    }
    const { data: updated, error: uErr } = await supabase
      .from('violations')
      .update({
        sent_to_attorney_at:        (body.at_attorney_since ? new Date(body.at_attorney_since).toISOString() : new Date().toISOString()),
        sent_to_attorney_by_user_id: body.user_id || null,
        attorney_firm:              (body.firm || body.attorney_name || '').trim() || null,
        attorney_matter_ref:        (body.matter_ref || '').trim() || null,
        attorney_notes:             (body.notes || '').trim() || null,
      })
      .eq('id', violationId)
      .select('id, sent_to_attorney_at, attorney_firm, attorney_matter_ref')
      .single();
    if (uErr) return res.status(500).json({ error: uErr.message });
    res.json({ ok: true, violation: updated });
  } catch (err) {
    console.error('[enforcement.send-to-attorney]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:id/unset-attorney
//   Clears the sent-to-attorney flag — for a mark made in error. This does NOT
//   resolve the violation (a case that came back because it was CURED should be
//   marked cured via /resolve, which keeps the attorney flag as history). Use
//   this only to undo a mistaken mark; the case returns to its plain §209 state.
// ---------------------------------------------------------------------------
router.post('/violations/:id/unset-attorney', express.json(), async (req, res) => {
  try {
    const violationId = req.params.id;
    const { data: v, error: vErr } = await supabase
      .from('violations')
      .select('id, sent_to_attorney_at')
      .eq('id', violationId)
      .maybeSingle();
    if (vErr || !v) return res.status(404).json({ error: 'violation not found' });
    if (!v.sent_to_attorney_at) return res.status(400).json({ error: 'not marked sent to the attorney' });
    const { error: uErr } = await supabase
      .from('violations')
      .update({
        sent_to_attorney_at: null,
        sent_to_attorney_by_user_id: null,
        attorney_firm: null,
        attorney_matter_ref: null,
        attorney_notes: null,
      })
      .eq('id', violationId);
    if (uErr) return res.status(500).json({ error: uErr.message });
    res.json({ ok: true, violation_id: violationId });
  } catch (err) {
    console.error('[enforcement.unset-attorney]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/fine-queue?community_id=&status=
//   Lists fines in the posting queue. Default: queued + recently posted.
// ---------------------------------------------------------------------------
router.get('/fine-queue', async (req, res) => {
  try {
    const { requireStaff } = require('./_require_admin');
    const user = await requireStaff(req, res);
    if (!user) return;
    const communityId = req.query.community_id;
    const status = req.query.status || 'queued';
    let q = supabase
      .from('fine_posting_queue')
      .select(`
        id, violation_id, property_id, community_id, amount, status,
        assessed_at, posted_to_vantaca_at, vantaca_charge_ref, notes,
        violations:violation_id ( primary_category_id, current_stage,
          enforcement_categories ( label ) ),
        communities:community_id ( name )
      `)
      .order('assessed_at', { ascending: false })
      .limit(200);
    if (communityId) q = q.eq('community_id', communityId);
    if (status !== 'all') q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw error;

    // Fetch property addresses in one round trip
    const propIds = [...new Set((data || []).map((d) => d.property_id))];
    let propMap = new Map();
    if (propIds.length > 0) {
      const { data: props, error: pErr } = await supabase
        .from('v_current_property_owners')
        .select('property_id, street_address, unit, owner_name, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip')
        .in('property_id', propIds);
      if (pErr) console.warn('[fine-queue.list] address lookup failed:', pErr.message);
      (props || []).forEach((p) => propMap.set(p.property_id, p));
    }
    const enriched = (data || []).map((q) => ({
      ...q,
      property: propMap.get(q.property_id) || null,
      category_label: q.violations && q.violations.enforcement_categories
        && q.violations.enforcement_categories.label,
    }));
    res.json({ queue: enriched });
  } catch (err) {
    console.error('[fine-queue.list]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/enforcement/fine-queue/:id
//   Body: { status?, vantaca_charge_ref?, notes? }
//   Any signed-in staffer may edit notes. Only the fine approver may change
//   status or the Vantaca reference, and only along the allowed moves in
//   lib/enforcement/fine_authority.js (queued -> reversed|error,
//   error -> queued|reversed, posted -> reversed). 'posted' is REFUSED (409
//   notice_and_hearing_not_recorded) until the notice-and-hearing record
//   exists. Who acted always comes from the session; body.user_id is ignored.
// ---------------------------------------------------------------------------
router.patch('/fine-queue/:id', express.json(), async (req, res) => {
  try {
    const { requireStaff } = require('./_require_admin');
    const user = await requireStaff(req, res);
    if (!user) return;
    const FA = require('../lib/enforcement/fine_authority');
    const id = req.params.id;
    const { data: entry, error: eErr } = await supabase
      .from('fine_posting_queue')
      .select('id, violation_id, property_id, community_id, amount, status')
      .eq('id', id)
      .maybeSingle();
    if (eErr) throw eErr;
    const plan = FA.planFineQueuePatch({ user, entry, body: req.body || {} });
    if (!plan.ok) return res.status(plan.status).json(plan.body);

    // Guarded on the status we read, so two people can't race a change.
    const { data, error } = await supabase
      .from('fine_posting_queue')
      .update(plan.patch)
      .eq('id', id)
      .eq('status', entry.status)
      .select()
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ error: 'status_changed', message: 'This fine changed while you were editing it. Reload and try again.' });

    if (plan.statusChange) {
      const { error: aErr } = await supabase.from('interactions').insert({
        community_id: entry.community_id,
        property_id: entry.property_id,
        violation_id: entry.violation_id,
        type: 'internal_note',
        direction: 'internal',
        subject: `Fine ${plan.statusChange.to}: $${Number(entry.amount || 0).toFixed(2)}`,
        content: `${FA.actorName(user)} changed this fine from ${plan.statusChange.from} to ${plan.statusChange.to}.`,
        sent_by_user_id: plan.actor_id,
        sent_at: new Date().toISOString(),
        status: 'sent',
      });
      if (aErr) console.warn('[fine-queue.patch] audit note failed:', aErr.message);
    }
    res.json({ ok: true, queue_entry: data });
  } catch (err) {
    console.error('[fine-queue.patch]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ===========================================================================
// BUNDLE 5 — Cure-period expiry processor (closes the lifecycle)
// ---------------------------------------------------------------------------
// When a violation's cure_period_ends_at passes without resolution, this
// processor:
//   - bumps current_stage per the cure-lapse path in decideEscalation()
//     (courtesy_1 → courtesy_2 → certified_209 → fine_assessed or
//      certified_209-with-needs-board-review when fines are paused)
//   - sets new current_stage_started_at + cure_period_ends_at
//   - auto-drafts the new-stage letter (PDF + Drafts queue entry)
//   - for fine_assessed stage, also creates the fine_posting_queue entry
//   - skips disputed / flagged / superseded violations (they need human
//     attention before escalation)
//
// Designed for daily cron execution but also exposed as a manual-trigger
// endpoint with dry_run mode for staff to preview what would happen.
// ===========================================================================

// Helper: returns the list of violations whose cure period has expired
// and which qualify for automatic escalation.
async function _findExpiredViolations(communityId = null, limit = 200) {
  const now = new Date().toISOString();
  let q = supabase
    .from('violations')
    .select('id, property_id, community_id, primary_category_id, current_stage, cure_period_ends_at, opened_at, opened_from_observation_id, board_priority_at_open, quality_status')
    .in('current_stage', ['courtesy_1', 'courtesy_2', 'certified_209'])
    .lt('cure_period_ends_at', now)
    .is('resolved_at', null)
    .in('quality_status', ['verified', 'unreviewed'])  // skip disputed/flagged/superseded
    .order('cure_period_ends_at', { ascending: true })
    .limit(limit);
  if (communityId) q = q.eq('community_id', communityId);   // explicit (manual) run may target a demo org
  else q = await require('../lib/demo/demo_guard').excludeDemo(q, 'community_id'); // scheduled sweep never escalates demo
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

// Helper: compute the new cure date based on stage + decision
function _newCureDate(decision) {
  if (!decision.cure_days || decision.cure_days <= 0) return null;
  return new Date(Date.now() + decision.cure_days * 24 * 60 * 60 * 1000).toISOString();
}

// Helper: regenerate the letter PDF + draft interaction for a violation
// after its stage has been bumped. Reuses the existing generator with the
// updated context. Returns { letter_path, interaction_id } or { error }.
// Turn a free-text finding into a clean, concise "what was observed" line for
// the letter. Staff sometimes paste a WHOLE drafted letter into the manual-
// violation Description; the letter template already supplies the greeting,
// §-citation, ask, cure period and hearing rights, so a pasted letter renders
// as a letter-inside-a-letter (Ed 2026-07-02, 19718 Norfolk Ridge). Strips
// carriage returns (they render as "Ð" garbage) + markdown, and when the text
// looks like a full letter, keeps only the observation sentence(s).
// When a violation is voided or superseded (folded into another, reclassified,
// corrected), any DRAFT letter still pointing at it is now orphaned — it would
// sit in the Drafts queue forever and, if mailed, dun a homeowner for a case
// that no longer stands. This shared helper rejects those drafts (removes the
// rendered PDF, flips status='rejected') so the queue stays truthful. Call it
// at every void/supersede site that doesn't already handle its own draft.
// (Ed 2026-07-18 — after 4 orphaned trash drafts surfaced on superseded
// violations during the Still Creek citation re-run.)
const _DRAFT_LETTER_TYPES = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_postcard_reminder'];
async function _rejectDraftLettersForViolation(violationId, reason) {
  if (!violationId) return 0;
  try {
    const { data: drafts, error } = await supabase
      .from('interactions')
      .select('id, content')
      .eq('violation_id', violationId)
      .eq('status', 'draft')
      .in('type', _DRAFT_LETTER_TYPES);
    if (error) { console.warn('[enforcement] orphan-draft lookup failed:', error.message); return 0; }
    if (!drafts || !drafts.length) return 0;
    for (const d of drafts) {
      if (d.content && /\.pdf$/i.test(String(d.content))) {
        try { await supabase.storage.from('violation-letters').remove([d.content]); } catch (_) {}
      }
    }
    const { error: upErr } = await supabase.from('interactions')
      .update({ status: 'rejected' })
      .eq('violation_id', violationId)
      .eq('status', 'draft')
      .in('type', _DRAFT_LETTER_TYPES);
    if (upErr) { console.warn('[enforcement] orphan-draft reject failed:', upErr.message); return 0; }
    console.log(`[enforcement] auto-rejected ${drafts.length} orphaned draft(s) for voided/superseded violation ${violationId} (${reason || 'no reason'})`);
    return drafts.length;
  } catch (e) {
    console.warn('[enforcement] orphan-draft cleanup failed:', e.message);
    return 0;
  }
}

// ---------------------------------------------------------------------------
// SEAL A SENT LETTER — write-once archive + SHA-256 ledger (Ed 2026-07-18).
// At the moment a letter is mailed, copy the EXACT rendered bytes into the
// separate `sent-letters-archive` bucket (never overwritten) and record the
// hash in sent_letter_archive. This is the locked, provable record of what went
// out — independent of the mutable working bucket where drafts get re-rendered.
// Best-effort + loud on failure so it never blocks a mailing; the backfill
// script (_seal_sent_letters) is the reconcile safety net that catches any miss.
// ---------------------------------------------------------------------------
const SENT_ARCHIVE_BUCKET = 'sent-letters-archive';
async function _sealSentLetter({ interaction_id, community_id, violation_id, property_id, letter_type, sent_at, postmark_iso, pdfBuffer, source_path }) {
  try {
    if (!pdfBuffer || !interaction_id || !community_id || !violation_id) return;
    const crypto = require('crypto');
    const sha = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
    const stamp = String(postmark_iso || new Date().toISOString().slice(0, 10)).replace(/-/g, '').slice(0, 8);
    const archivePath = `${community_id}/${violation_id}/${interaction_id}-${stamp}.pdf`;
    const { error: upErr } = await supabase.storage
      .from(SENT_ARCHIVE_BUCKET)
      .upload(archivePath, pdfBuffer, { contentType: 'application/pdf', upsert: false });
    // "already exists" is fine — write-once means the first seal stands.
    if (upErr && !/exists|already|duplicate/i.test(upErr.message)) {
      console.warn('[seal] archive upload failed (non-fatal):', upErr.message);
      return;
    }
    const { error: insErr } = await supabase.from('sent_letter_archive').insert({
      interaction_id, community_id, violation_id, property_id: property_id || null,
      letter_type: letter_type || null, sent_at: sent_at || null, postmark_date: postmark_iso || null,
      archive_path: archivePath, source_path: source_path || null, sha256: sha, bytes: pdfBuffer.length,
    });
    if (insErr && !/duplicate|unique|exists/i.test(insErr.message) && !/relation .* does not exist/i.test(insErr.message)) {
      console.warn('[seal] archive ledger insert failed (non-fatal):', insErr.message);
    }
    console.log(`[seal] sealed sent letter ${interaction_id} → ${archivePath} (sha256 ${sha.slice(0, 12)}…)`);
  } catch (e) {
    console.warn('[seal] _sealSentLetter failed (non-fatal):', e.message);
  }
}

// ---------------------------------------------------------------------------
// SEAL AN EVIDENCE PHOTO — write-once archive + SHA-256 + capture timestamp
// (Ed 2026-07-18). The proof behind a §209 case: the exact inspection photo,
// when it was taken (captured_at) and where (GPS), sealed so it can't be lost
// or altered — critical for anything that escalates to legal. Self-contained
// (fetches the photo row, downloads, hashes, uploads, ledgers). Best-effort so
// it never blocks a mailing; the backfill script reconciles any miss. Also
// seals the paired wide-shot (the "which house" context photo).
// ---------------------------------------------------------------------------
const EVIDENCE_ARCHIVE_BUCKET = 'evidence-archive';
async function _sealEvidencePhoto(photoId, ctx = {}, _isWide = false) {
  try {
    if (!photoId || !ctx.community_id || !ctx.violation_id) return;
    const { data: ph } = await supabase.from('inspection_photos')
      .select('storage_path, captured_at, gps_lat, gps_lng, gps_accuracy_m, compass_heading_deg, paired_wide_photo_id')
      .eq('id', photoId).maybeSingle();
    if (!ph || !ph.storage_path) return;
    const ext = (String(ph.storage_path).match(/\.([a-z0-9]+)$/i) || [, 'jpg'])[1];
    const archivePath = `${ctx.community_id}/${ctx.violation_id}/${photoId}.${ext}`;
    const { data: existing } = await supabase.storage.from(EVIDENCE_ARCHIVE_BUCKET).download(archivePath);
    if (!existing) {
      const { data: blob } = await supabase.storage.from('documents').download(ph.storage_path);
      if (!blob) { console.warn('[seal-evidence] source photo missing:', ph.storage_path); return; }
      const crypto = require('crypto');
      const buf = Buffer.from(await blob.arrayBuffer());
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const { error: upErr } = await supabase.storage.from(EVIDENCE_ARCHIVE_BUCKET).upload(archivePath, buf, { contentType: blob.type || 'image/jpeg', upsert: false });
      if (upErr && !/exists|already/i.test(upErr.message)) { console.warn('[seal-evidence] upload failed:', upErr.message); return; }
      const { error: insErr } = await supabase.from('evidence_archive').insert({
        violation_id: ctx.violation_id, community_id: ctx.community_id, property_id: ctx.property_id || null,
        photo_id: photoId, role: _isWide ? 'wide' : (ctx.role || 'primary'),
        captured_at: ph.captured_at || null, gps_lat: ph.gps_lat, gps_lng: ph.gps_lng,
        gps_accuracy_m: ph.gps_accuracy_m, compass_heading_deg: ph.compass_heading_deg,
        archive_path: archivePath, source_path: ph.storage_path, sha256: sha, bytes: buf.length,
      });
      if (insErr && !/duplicate|unique|exists/i.test(insErr.message) && !/relation .* does not exist/i.test(insErr.message)) {
        console.warn('[seal-evidence] ledger insert failed:', insErr.message);
      }
      console.log(`[seal-evidence] sealed photo ${photoId} for violation ${ctx.violation_id} (sha ${sha.slice(0, 12)}…, taken ${String(ph.captured_at).slice(0, 16)})`);
    }
    // seal the paired wide-shot too (once — guard recursion)
    if (!_isWide && ph.paired_wide_photo_id) await _sealEvidencePhoto(ph.paired_wide_photo_id, ctx, true);
  } catch (e) {
    console.warn('[seal-evidence] _sealEvidencePhoto failed (non-fatal):', e.message);
  }
}

function _cleanFinding(text, categoryLabel) {
  if (!text) return null;
  let t = String(text).replace(/\r/g, '').replace(/\*\*|__|[`>#]/g, '').trim();
  const looksLikeLetter = /\bdear\b/i.test(t) || /sincerely|should you have questions|request a hearing|no further action/i.test(t);
  // Drop a leading "Dear <names>," greeting line (it ends in a comma, so the
  // sentence splitter would otherwise glue it onto the first real sentence).
  t = t.replace(/^\s*dear\b[^\n]*\n+/i, '').trim();
  if (looksLikeLetter) {
    const sentences = t.replace(/\n+/g, ' ').split(/(?<=[.!?])\s+/);
    const obs = sentences.filter((s) =>
      /\b(observed|noted|notic\w+|found|there (is|are|was|were)|has been|have been|appears?|appearing|exceeds|growing|leaking|damaged|overgrown)\b/i.test(s)
      && !/association is responsible|governing document|per\s+(\*\*)?section|declaration of covenants|please resolve|we ask that|you also have the right|no further action|prior to any fines|contact our office/i.test(s));
    t = obs.length ? obs.slice(0, 2).join(' ') : (categoryLabel ? `${categoryLabel} observed at this property requiring the owner's attention.` : t.slice(0, 300));
  }
  t = t.replace(/\n{2,}/g, ' ').replace(/[ \t]+/g, ' ').replace(/\s+\n/g, '\n').trim();
  return t.slice(0, 600) || null;
}

async function _draftLetterForBumpedViolation(violation, decision, communityId, opts = {}) {
  try {
    // Pull the joined data the letter generator needs
    const [pRowRes, catRes, commRes, prioRes, observationRes] = await Promise.all([
      supabase.from('v_current_property_owners')
        .select('street_address, unit, city, state, zip, lot_number, owner_name, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip')
        .eq('property_id', violation.property_id).maybeSingle(),
      supabase.from('enforcement_categories')
        .select('slug, label, description')
        .eq('id', violation.primary_category_id).maybeSingle(),
      supabase.from('communities')
        .select('name, legal_name, letter_sender_name, letter_sender_title, enforcement_authority_citation, letter_fee_courtesy_1_cents, letter_fee_courtesy_2_cents, letter_fee_certified_209_cents, letter_fee_fine_assessed_cents, letter_cure_days_courtesy_1, letter_cure_days_courtesy_2, letter_cure_days_certified_209')
        .eq('id', communityId).maybeSingle(),
      supabase.from('community_enforcement_priorities')
        .select('governing_doc_reference, governing_doc_section_title, governing_doc_quote, governing_doc_page')
        .eq('community_id', communityId)
        .eq('category_id', violation.primary_category_id)
        .is('end_date', null).maybeSingle(),
      violation.opened_from_observation_id
        ? supabase.from('property_observations')
            .select('ai_description, severity, created_at, inspection_photos(captured_at, storage_path)')
            .eq('id', violation.opened_from_observation_id).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);
    const pRow = pRowRes.data;
    const catRow = catRes.data;
    const commRow = commRes.data;
    const prioRow = prioRes.data;
    const obsRow = observationRes.data;
    if (!pRow) return { error: 'property not found' };

    // Pull prior violations for the history list on certified
    const yearAgo = new Date(); yearAgo.setMonth(yearAgo.getMonth() - 12);
    const { data: pv } = await supabase
      .from('violations')
      .select('opened_at, current_stage')
      .eq('property_id', violation.property_id)
      .eq('primary_category_id', violation.primary_category_id)
      .neq('id', violation.id)
      .gte('opened_at', yearAgo.toISOString())
      .order('opened_at', { ascending: false })
      .limit(10);

    // Documented prior NOTICES actually MAILED on THIS violation — the correct
    // §209 "prior notice" source. A courtesy_2 must cite its mailed courtesy_1;
    // a certified cites the mailed courtesies. Sourced from this case's OWN
    // letter interactions that reached the homeowner (mailed_at set / status
    // sent), NOT from other violation rows — an unmailed draft is not a prior
    // notice. The letter being drafted now isn't inserted yet, so every mailed
    // letter here is genuinely prior. (Ed 2026-09-01 — enables courtesy_2 on
    // re-inspection to legally cite the first notice.)
    const _TYPE_TO_STAGE = { letter_courtesy_1: 'courtesy_1', letter_courtesy_2: 'courtesy_2', letter_209: 'certified_209', letter_postcard_reminder: 'courtesy_1' };
    const { data: ownLetters } = await supabase
      .from('interactions')
      .select('type, sent_at, created_at, mailed_at, delivery_method, status')
      .eq('violation_id', violation.id)
      .in('type', Object.keys(_TYPE_TO_STAGE))
      .order('created_at', { ascending: true });
    const ownPriorNotices = (ownLetters || [])
      .filter((l) => l.mailed_at || l.status === 'sent')
      .map((l) => ({ opened_at: l.mailed_at || l.sent_at || l.created_at, current_stage: _TYPE_TO_STAGE[l.type], mail_type: l.delivery_method || 'first_class_mail' }));

    // Download photo if present — the LATEST re-inspection when continued, not the
    // opening observation. (Ed 2026-09-08.)
    const { latestEvidence: _latestEv6 } = require('../lib/enforcement/latest_evidence');
    const _ev6 = await _latestEv6(supabase, violation.id, obsRow);
    let photoBuffer = null;
    if (_ev6 && _ev6.storage_path) {
      try {
        const { data: dl } = await supabase.storage.from('documents').download(_ev6.storage_path);
        if (dl) photoBuffer = Buffer.from(await dl.arrayBuffer());
      } catch (_) {}
    }

    let govDoc = (prioRow && (prioRow.governing_doc_reference || prioRow.governing_doc_section_title || prioRow.governing_doc_quote))
      ? {
          reference:     prioRow.governing_doc_reference,
          section_title: prioRow.governing_doc_section_title,
          quote:         prioRow.governing_doc_quote,
          page:          prioRow.governing_doc_page,
        }
      : null;
    // Auto-lookup the section from the community's CC&Rs when no manual override exists.
    if (!govDoc) {
      try {
        const { lookupGoverningDoc } = require('../lib/enforcement/governing_doc_lookup');
        const auto = await lookupGoverningDoc({
          communityId:         communityId,
          categorySlug:        catRow && catRow.slug,
          categoryLabel:       catRow && catRow.label,
          categoryDescription: catRow && catRow.description,
          aiDescription:       obsRow && obsRow.ai_description,
        });
        if (auto) {
          govDoc = {
            reference:      auto.reference,
            section_title:  auto.section_title,
            quote:          auto.quote,
            page:           auto.page,
            document_title: auto.document_title,
          };
        }
      } catch (_) {}
    }

    // SELF-HELP 10-DAY letters (force-mow / cleanup / tree) are a DIFFERENT letter
    // from a §209 courtesy/certified notice — Declaration self-help authority, a
    // 10-day cure, and a notice of intent to enter, NOT the 30-day §209 notice
    // that asserts documented prior notices. This auto-draft path (manual create +
    // cure-lapse) rendered the STANDARD letter for them, so a tree_hazard_10day
    // manual entry got a 30-day §209 notice claiming prior notices (Ed 2026-07-31,
    // 19723 Canyon Gate Court). Route self-help categories to the self-help
    // renderer. Third path to get this fix — see /generate-letter + lock-and-batch.
    const _sh = require('../lib/enforcement/self_help_config');
    const remedyMode = catRow && _sh.remedyFor(catRow.slug);
    if (remedyMode) {
      const { data: shComm } = await supabase.from('communities')
        .select(_sh.SELECT)
        .eq('id', communityId).maybeSingle();
      const authorizingSection = shComm && shComm[_sh.sectionField(remedyMode)];
      if (!shComm || _sh.missingFields(shComm, remedyMode).length) {
        return { error: `self-help ${remedyMode} config missing for this community (declaration_doc_number / county / self-help section) — set in Community Profile before drafting.` };
      }
      const _propAddr = `${pRow.street_address || ''}${pRow.unit ? ' #' + pRow.unit : ''}`;
      const _csz = `${pRow.city || ''}, ${pRow.state || 'TX'} ${pRow.zip || ''}`.replace(/\s+,/g, ',').trim();
      const _homeownerBlock = [pRow.owner_name || 'Property Owner', ...mailingAddressOf(pRow, pRow).lines].join('\n');
      const _feeCents = (shComm.force_mow_admin_fee_cents != null) ? shComm.force_mow_admin_fee_cents : 2500;
      const _today = new Date().toISOString().slice(0, 10);
      const _obsCond = _cleanFinding(opts.ai_description || (obsRow && obsRow.ai_description), catRow && catRow.label)
        || (remedyMode === 'cleanup' ? 'Accumulation of trash, debris, and unsightly materials on the Lot.'
          : remedyMode === 'tree' ? 'A dead, failing, or hazardous tree on the Lot is at risk of falling, creating an unsafe condition that endangers persons and property.'
          : 'Lawn requires mowing, edging, and weed control.');
      let _shPdf;
      try {
        _shPdf = await renderForceMowLetterPdf({
          community_legal_name: shComm.legal_name || shComm.name,
          community_short_name: shComm.declaration_short_name || shComm.name,
          letter_date: _today,
          homeowner_names_block: _homeownerBlock,
          property_address_full: `${_propAddr}, ${_csz}`,
          property_address_short: _propAddr,
          declaration_doc_number: shComm.declaration_doc_number,
          declaration_county: shComm.declaration_county,
          declaration_section_full: authorizingSection,
          observation_date: String(violation.opened_at || _today).slice(0, 10),
          observed_condition: _obsCond,
          admin_fee_amount: `$${(_feeCents / 100).toFixed(2)}`,
          include_hearing_rights: true,
          remedy_mode: remedyMode,
          photo_buffer: photoBuffer,
          photo_captured_at: (_ev6 && _ev6.captured_at) || (obsRow && obsRow.inspection_photos && obsRow.inspection_photos.captured_at) || null,
        });
      } catch (e) { return { error: 'self-help letter render failed: ' + e.message }; }
      await _ensureLettersBucket();
      const _stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const _path = `${violation.id}/selfhelp-${remedyMode}-${_stamp}.pdf`;
      const { error: _upErr } = await supabase.storage.from(LETTERS_BUCKET).upload(_path, _shPdf, { contentType: 'application/pdf', upsert: false });
      if (_upErr && !/already exists|duplicate/i.test(_upErr.message)) return { error: 'self-help letter upload failed: ' + _upErr.message };
      // Type is a stage type so the Mail Queue picks it up; self-help always goes
      // CERTIFIED, and lock-and-batch re-renders by CATEGORY, so the mailed copy
      // stays the self-help letter.
      const _stageToType = { courtesy_1: 'letter_courtesy_1', courtesy_2: 'letter_courtesy_2', certified_209: 'letter_209', fine_assessed: 'letter_209' };
      const { data: _inter } = await supabase.from('interactions').insert({
        community_id: communityId, property_id: violation.property_id, violation_id: violation.id,
        observation_id: violation.opened_from_observation_id,
        type: _stageToType[decision.stage] || 'letter_courtesy_1',
        direction: 'outbound',
        subject: `10-day certified self-help ${remedyMode} letter`,
        content: _path, delivery_method: 'certified_mail', status: 'draft', ai_drafted: true, ai_model: 'self_help_10day',
      }).select('id').single();
      return { letter_path: _path, interaction_id: _inter && _inter.id };
    }

    let newCureEnd = _newCureDate(decision);
    let _keptDeadline = null;
    if (decision.stage === 'courtesy_2') {
      // A Courtesy 2 reminder states the deadline already on the case.
      const { data: _cv } = await supabase.from('violations').select('cure_period_ends_at, cure_days_override').eq('id', violation.id).maybeSingle();
      if (_cv && _cv.cure_period_ends_at && !(Number(_cv.cure_days_override) > 0)) { _keptDeadline = _cv.cure_period_ends_at; newCureEnd = _keptDeadline; }
    }
    const pdfBuffer = await renderViolationLetterPdf({
      fixed_cure_by: _keptDeadline,
      violation: {
        id: violation.id,
        current_stage: decision.stage,
        cure_period_ends_at: newCureEnd,
        opened_at: violation.opened_at,
        category_label: catRow && catRow.label,
        category_description: catRow && catRow.description,
        board_priority_at_open: violation.board_priority_at_open,
      },
      property: pRow,
      owner: {
        full_name:       pRow.owner_name,
        mailing_address: mailingAddressOf(pRow, pRow).text,
      },
      community: {
        name:       commRow && commRow.name,
        legal_name: commRow && commRow.legal_name,
        enforcement_authority_citation: commRow && commRow.enforcement_authority_citation,
        letter_fee_courtesy_1_cents:    commRow && commRow.letter_fee_courtesy_1_cents,
        letter_fee_courtesy_2_cents:    commRow && commRow.letter_fee_courtesy_2_cents,
        letter_fee_certified_209_cents: commRow && commRow.letter_fee_certified_209_cents,
        letter_fee_fine_assessed_cents: commRow && commRow.letter_fee_fine_assessed_cents,
        letter_cure_days_courtesy_1:    commRow && commRow.letter_cure_days_courtesy_1,
        letter_cure_days_courtesy_2:    commRow && commRow.letter_cure_days_courtesy_2,
        letter_cure_days_certified_209: commRow && commRow.letter_cure_days_certified_209,
      },
      observation: (() => {
        // The letter renderer requires a specific finding (ai_description). A
        // manual violation has no AI photo analysis, so use the staff-provided
        // description (opts.ai_description), then the observation's own, then a
        // category-label fallback so a courtesy notice can always be drafted.
        const findingText = _cleanFinding(opts.ai_description || (obsRow && obsRow.ai_description), catRow && catRow.label)
          || (catRow && catRow.label ? `${catRow.label} observed at this property requiring the owner's attention.` : null);
        if (!findingText) return null;
        return {
          ai_description: findingText,
          severity: obsRow ? obsRow.severity : (opts.severity || null),
          captured_at: obsRow ? ((obsRow.inspection_photos && obsRow.inspection_photos.captured_at) || obsRow.created_at) : (violation.opened_at || new Date().toISOString()),
        };
      })(),
      governing_doc: govDoc,
      prior_violations: [...ownPriorNotices, ...(pv || [])],
      photo_buffer: photoBuffer,
      options: {
        sender_name:  (commRow && commRow.letter_sender_name)  || null,
        sender_title: (commRow && commRow.letter_sender_title) || null,
      },
    });
    // Render check without saving anything (diagnostics, and the shared advance
    // workflow's pre-flight). (Ed 2026-10-23)
    if (opts.renderOnly) return { ok: true, render_only: true, bytes: pdfBuffer.length };

    await _ensureLettersBucket();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const letterPath = `${violation.id}/${decision.stage}-${stamp}.pdf`;
    const { error: upErr } = await supabase.storage.from(LETTERS_BUCKET)
      .upload(letterPath, pdfBuffer, { contentType: 'application/pdf', upsert: false });
    if (upErr && !/already exists|duplicate/i.test(upErr.message)) {
      return { error: 'letter upload failed: ' + upErr.message };
    }

    // Log a DRAFT interaction
    const stageToType = {
      courtesy_1: 'letter_courtesy_1',
      courtesy_2: 'letter_courtesy_2',
      certified_209: 'letter_209',
      fine_assessed: 'letter_209',
    };
    const { data: inter, error: insErr } = await supabase.from('interactions').insert({
      community_id: communityId,
      property_id: violation.property_id,
      violation_id: violation.id,
      observation_id: opts.observationId || violation.opened_from_observation_id,
      inspection_id: opts.inspectionId || null,
      type: stageToType[decision.stage] || 'ai_draft',
      direction: 'outbound',
      subject: opts.subject || `Violation letter (${decision.stage}) — cure-lapse escalation`,
      content: letterPath,
      delivery_method: (decision.mail_type === 'certified_mail') ? 'certified_mail' : 'first_class_mail',
      status: 'draft',
      ai_drafted: true,
      ai_model: 'cure_lapse_processor',
    }).select('id').single();
    // A refused insert used to return "success" with no letter (Ed 2026-10-23).
    if (insErr || !inter) {
      try { await supabase.storage.from(LETTERS_BUCKET).remove([letterPath]); } catch (_) {}
      return { error: 'letter record could not be saved: ' + ((insErr && insErr.message) || 'no row returned') };
    }

    return { letter_path: letterPath, interaction_id: inter.id };
  } catch (e) {
    return { error: e.message };
  }
}


// ===========================================================================
// _advanceWithStageLetter — THE one way a case moves up to Courtesy 2 or to
// Certified §209, from every entry point (inspection confirm, manual Advance,
// the staff open-violation path, reconciliation, alias merge, cure lapse).
// (Ed 2026-10-23: a case must never silently advance without its letter.)
//
//   1. The notice before must actually have been MAILED (a confirmed mailing),
//      or the case was imported with that history from Vantaca.
//   2. The letter for the new stage is PREPARED FIRST, as a draft in the Drafts
//      queue. Nothing is ever mailed here.
//   3. Only then does the stage change, guarded against a concurrent change. If
//      the letter cannot be prepared, the stage does NOT change and the failure
//      is written on the case timeline with the reason.
//   4. Idempotent: if a live letter for the new stage already exists, no second
//      letter is made; a repeated click, a duplicate photo or an overlapping job
//      just returns what is there.
//   5. recoverOnly: a case already AT the stage with no letter (the historical
//      gap) gets its letter prepared without any stage change.
// The deadline on the case is never touched here (a Courtesy 2 keeps the
// Courtesy 1 deadline; a certified letter's deadline is set when it is printed).
// ===========================================================================
const _ADV_PREV = { courtesy_2: 'courtesy_1', certified_209: 'courtesy_2' };
const _ADV_LABEL = { courtesy_1: 'Courtesy 1', courtesy_2: 'Courtesy 2', certified_209: 'Certified §209' };
const _ADV_DEAD = new Set(['rejected', 'voided', 'failed', 'cancelled', 'superseded', 'error']);
// Plain wording for a prior letter that does not count as mailed.
function _mailingLabel(letter, eff, letterMailState) {
  if (eff.state === 'presumed_not_mailed') return 'presumed not mailed until staff confirm the mailing date';
  if (eff.state === 'not_mailed') return 'confirmed by staff as not mailed yet';
  if (eff.state === 'on_hold') return 'on hold, not to be mailed';
  if (eff.state === 'excluded') return 'pulled from the mailing';
  return letterMailState(letter).label;
}
// auditHook (optional, the manual Advance passes it): called right after the stage
// moves; if it throws, the stage change is undone, a letter made by this call is
// withdrawn, and { ok:false, code:'audit_failed' } is returned.
async function _advanceWithStageLetter({ violationId, toStage, actor = null, source = 'staff', reason = null, observationId = null, inspectionId = null, recoverOnly = false, auditHook = null }, deps = {}) {
  // deps lets the integration tests run this against an in-memory database.
  const db = deps.db || supabase;
  const draftLetter = deps.draft || _draftLetterForBumpedViolation;
  const { letterStageOf, letterMailState } = require('../lib/enforcement/letter_stage');
  const fromStage = _ADV_PREV[toStage];
  if (!fromStage) return { ok: false, code: 'unsupported_stage', message: `Advancing to ${toStage} is not handled here.` };
  const { data: v, error: vErr } = await db.from('violations')
    .select('id, property_id, community_id, primary_category_id, current_stage, current_stage_started_at, opened_at, opened_from_observation_id, board_priority_at_open, resolved_at, quality_status, source')
    .eq('id', violationId).maybeSingle();
  if (vErr) throw vErr;
  if (!v) return { ok: false, code: 'not_found', message: 'Case not found.' };
  if (v.resolved_at || ['cured', 'closed', 'voided'].includes(v.current_stage)) return { ok: false, code: 'closed', message: 'The case is closed.' };
  const atTarget = v.current_stage === toStage;
  if (!atTarget && v.current_stage !== fromStage) return { ok: false, code: 'wrong_stage', message: `The case is at ${_ADV_LABEL[v.current_stage] || v.current_stage}, not ${_ADV_LABEL[fromStage]}.` };
  if (recoverOnly && !atTarget) return { ok: false, code: 'not_at_stage', message: `The case is not at ${_ADV_LABEL[toStage]}.` };

  const { data: letters, error: lErr } = await db.from('interactions')
    .select('id, type, subject, status, sent_at, printed_at, mailed_at, postmark_date, delivery_method, created_at')
    .eq('violation_id', v.id).like('type', 'letter%');
  if (lErr) throw lErr;
  const live = (letters || []).filter((l) => !_ADV_DEAD.has(String(l.status || '')));
  const ofStage = (st) => live.filter((l) => letterStageOf(l) === st);
  const who = (actor && (actor.full_name || actor.email)) || (source === 'inspection_confirm' ? 'Inspection review' : 'System');
  const now = new Date().toISOString();
  const note = async (subject, content) => {
    const { error } = await db.from('interactions').insert({
      community_id: v.community_id, property_id: v.property_id, violation_id: v.id,
      observation_id: observationId || null, inspection_id: inspectionId || null,
      type: 'observation_note', direction: 'internal', subject, content,
      sent_by_user_id: (actor && actor.id) || null, sent_at: now,
    });
    if (error) console.warn('[advance-with-letter] note insert failed:', error.message);
    return !error;
  };

  // Idempotent: the letter for the new stage already exists.
  const existing = ofStage(toStage)[0];
  if (existing && atTarget) return { ok: true, already: true, stage: toStage, letter_interaction_id: existing.id, message: `${_ADV_LABEL[toStage]} letter already on file (${letterMailState(existing).label}).` };

  // Mailing evidence for the notice before (Ed: eligibility depends on actual
  // notice and mailing, not the stage label). A Vantaca import carries its history.
  // "Mailed" is the staff-confirmed answer (lib/enforcement/mailing_evidence): a
  // held letter, one staff said was not mailed, or one in a presumed-not-mailed
  // print window does not count, even if a confirm click stamped mailed_at.
  const carriedIn = v.source === 'vantaca_import' && !ofStage(fromStage).length;
  const { effectiveMailing, loadMailingContext } = require('../lib/enforcement/mailing_evidence');
  const mailCtx = deps.mailCtx || await loadMailingContext(db, ofStage(fromStage).map((l) => l.id), [v.community_id]);
  const priorMailed = ofStage(fromStage).find((l) => effectiveMailing({ ...l, community_id: v.community_id }, mailCtx).state === 'mailed');
  if (!priorMailed && !carriedIn) {
    const p = ofStage(fromStage)[0];
    return {
      ok: false, code: 'prior_notice_not_mailed',
      message: p
        ? `${atTarget ? 'Cannot prepare the ' + _ADV_LABEL[toStage] + ' letter' : 'Not advanced'}: the ${_ADV_LABEL[fromStage]} letter is "${_mailingLabel(p, effectiveMailing({ ...p, community_id: v.community_id }, mailCtx), letterMailState)}". Confirm its mailing on the Mailing confirmation screen${atTarget ? ', or Reduce the case to ' + _ADV_LABEL[fromStage] : ''}, then try again.`
        : `${atTarget ? 'Cannot prepare the ' + _ADV_LABEL[toStage] + ' letter' : 'Not advanced'}: no ${_ADV_LABEL[fromStage]} letter has been mailed on this case${atTarget ? '. Reduce the case to ' + _ADV_LABEL[fromStage] + ' or record the earlier mailing' : ''}.`,
    };
  }

  // A cure deadline under review (the earlier letter went out after the date its
  // deadline was counted from) holds escalation until an admin resolves it.
  const { loadOpenReviewHolds } = require('../lib/enforcement/mailing_evidence');
  const reviewHolds = deps.reviewHolds || await loadOpenReviewHolds(db, { violationIds: [v.id] });
  if (reviewHolds.some((h) => h.violation_id === v.id && !h.resolved_at)) {
    return {
      ok: false, code: 'cure_deadline_review_pending',
      message: `${atTarget ? 'Cannot prepare the ' + _ADV_LABEL[toStage] + ' letter' : 'Not advanced'}: the cure deadline on this case is under review because the earlier letter was mailed after the date its deadline was counted from. Ed must resolve the deadline first.`,
    };
  }

  // 1) Prepare the letter first (unless one already exists), while the stage is unchanged.
  let letterId = existing ? existing.id : null;
  if (!letterId) {
    const decision = { stage: toStage, mail_type: toStage === 'certified_209' ? 'certified_mail' : 'first_class_mail' };
    const dr = await draftLetter(v, decision, v.community_id, {
      subject: `Violation letter (${toStage}) — ${source.replace(/_/g, ' ')}`, observationId, inspectionId,
    });
    if (!dr || dr.error || !dr.interaction_id) {
      const err = (dr && dr.error) || 'no letter returned';
      await note(`${_ADV_LABEL[toStage]} letter could not be prepared`,
        `${who}: the ${_ADV_LABEL[toStage]} letter could not be prepared, so the case was ${atTarget ? 'left as it is' : 'NOT advanced and stays at ' + _ADV_LABEL[fromStage]}. Reason: ${err}. Fix the cause and use "Prepare letter" (or Advance) again.`);
      return { ok: false, code: 'letter_failed', message: `The ${_ADV_LABEL[toStage]} letter could not be prepared (${err}). The case was not changed.`, error: err };
    }
    letterId = dr.interaction_id;
  }

  // 2) Move the stage, guarded. A lost race withdraws the letter just made.
  if (!atTarget) {
    const { data: upd, error: uErr } = await db.from('violations')
      .update({ current_stage: toStage, current_stage_started_at: now })
      .eq('id', v.id).eq('current_stage', fromStage).select('id');
    if (uErr || !upd || !upd.length) {
      if (!existing) await db.from('interactions').update({ status: 'rejected' }).eq('id', letterId).eq('status', 'draft');
      if (uErr) return { ok: false, code: 'stage_update_failed', message: 'The stage could not be changed: ' + uErr.message + '. The prepared letter was withdrawn.' };
      return { ok: true, already: true, raced: true, stage: toStage, message: 'The case was already changed by someone else; nothing more was done.' };
    }
    if (auditHook) {
      try {
        await auditHook({ violation: v, fromStage, toStage, letterId, at: now });
      } catch (e) {
        console.error('[advance-with-letter] audit event failed, undoing advance:', e.message);
        const { error: rbErr } = await db.from('violations')
          .update({ current_stage: fromStage, current_stage_started_at: v.current_stage_started_at || null })
          .eq('id', v.id).eq('current_stage', toStage);
        if (rbErr) console.error('[advance-with-letter] undo FAILED, case advanced without its audit event:', { id: v.id, error: rbErr.message });
        if (!existing) await db.from('interactions').update({ status: 'rejected' }).eq('id', letterId).eq('status', 'draft');
        return { ok: false, code: 'audit_failed', message: 'The audit record could not be written, so the stage was not changed' + (existing ? '.' : ' and the prepared letter was withdrawn.') };
      }
    }
  }

  // 3) Audit: who, when, from, to, why, and which letter.
  await note(atTarget ? `${_ADV_LABEL[toStage]} letter prepared (was missing)` : `Stage advanced: ${fromStage} → ${toStage}`,
    `${who} (${source.replace(/_/g, ' ')})${atTarget ? ' prepared the missing ' + _ADV_LABEL[toStage] + ' letter' : ' advanced this case from ' + _ADV_LABEL[fromStage] + ' to ' + _ADV_LABEL[toStage]} on ${now}.`
    + (reason ? ` Reason: ${String(reason).trim()}.` : '')
    + ` Prior notice: ${priorMailed ? _ADV_LABEL[fromStage] + ' mailed ' + String(effectiveMailing({ ...priorMailed, community_id: v.community_id }, mailCtx).mailed_on || priorMailed.postmark_date || priorMailed.mailed_at).slice(0, 10) : 'carried in from Vantaca'}.`
    + ` The ${_ADV_LABEL[toStage]} letter is in Drafts for approval; nothing was mailed.`);
  return { ok: true, advanced: !atTarget, recovered: atTarget, stage: toStage, letter_interaction_id: letterId,
    message: atTarget ? `${_ADV_LABEL[toStage]} letter prepared and placed in Drafts for approval.` : `Advanced to ${_ADV_LABEL[toStage]}. Its letter is in Drafts for approval; nothing was mailed.` };
}

// ---------------------------------------------------------------------------
// GET /api/enforcement/cure-pipeline?community_id=&horizon_days=30
// Returns ACTIVE violations grouped by days-remaining bucket so the
// operator can see what's coming due before it lapses. Complements the
// /cure-lapse/pending endpoint (which only shows already-expired).
//
// Buckets:
//   overdue       — cure_period_ends_at < now
//   due_this_week — 0-7 days remaining
//   coming_soon   — 8-14 days remaining
//   on_track      — 15+ days remaining (within horizon)
//
// Response: { counts: {bucket: n}, violations: [{...,days_remaining,bucket}] }
// ---------------------------------------------------------------------------
router.get('/cure-pipeline', async (req, res) => {
  try {
    const communityId = req.query.community_id || null;
    const horizonDays = Math.min(180, Math.max(1, Number(req.query.horizon_days) || 30));
    const limit = Math.min(2000, Number(req.query.limit) || 500);
    const horizonIso = new Date(Date.now() + horizonDays * 24 * 60 * 60 * 1000).toISOString();

    let q = supabase
      .from('violations')
      .select('id, property_id, community_id, primary_category_id, current_stage, cure_period_ends_at, opened_at, board_priority_at_open, enforcement_categories(label)')
      .in('current_stage', ['courtesy_1', 'courtesy_2', 'certified_209'])
      .not('cure_period_ends_at', 'is', null)
      .lte('cure_period_ends_at', horizonIso)
      .is('resolved_at', null)
      .in('quality_status', ['verified', 'unreviewed'])
      .order('cure_period_ends_at', { ascending: true })
      .limit(limit);
    if (communityId) q = q.eq('community_id', communityId);
    const { data: violations, error } = await q;
    if (error) throw error;
    const rows = violations || [];

    // Enrich with property + community
    const propIds = [...new Set(rows.map(v => v.property_id).filter(Boolean))];
    const commIds = [...new Set(rows.map(v => v.community_id).filter(Boolean))];
    const propMap = new Map();
    const commMap = new Map();
    if (propIds.length) {
      const { data: props } = await supabase
        .from('v_current_property_owners')
        .select('property_id, street_address, unit, owner_name')
        .in('property_id', propIds);
      (props || []).forEach(p => propMap.set(p.property_id, p));
    }
    if (commIds.length) {
      const { data: comms } = await supabase
        .from('communities')
        .select('id, name')
        .in('id', commIds);
      (comms || []).forEach(c => commMap.set(c.id, c));
    }

    // Fetch the relevant letter interaction for each violation so we know
    // whether the cure clock is actually RUNNING (letter mailed) or just
    // a placeholder (violation opened, letter still in Drafts/Mail Queue).
    // The cure_period_ends_at field gets populated at violation creation
    // (from opened_at + cure_days) but the legal cure clock only starts at
    // POSTMARK. Surface the distinction in the UI so the operator doesn't
    // think a violation is on track when the letter hasn't even gone out.
    const violationIds = rows.map(v => v.id).filter(Boolean);
    const letterStatusByVio = new Map();
    if (violationIds.length > 0) {
      const { data: inters } = await supabase
        .from('interactions')
        .select('violation_id, type, status, printed_at, sent_at, postmark_date, created_at')
        .in('violation_id', violationIds)
        .in('type', ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_fine'])
        .order('created_at', { ascending: false });
      // Keep the MOST RECENT letter per violation (first in the desc-ordered list)
      for (const i of (inters || [])) {
        if (!letterStatusByVio.has(i.violation_id)) {
          letterStatusByVio.set(i.violation_id, i);
        }
      }
    }

    const _classifyLetterStatus = (inter) => {
      if (!inter) return 'no_letter';            // violation has no letter draft at all yet
      if (inter.status === 'rejected') return 'rejected';
      if (inter.printed_at) return 'mailed';      // batch was locked + printed → mailed (or Lob accepted)
      if (inter.status === 'approved') return 'in_mail_queue';  // approved, waiting for batch
      if (inter.status === 'draft' || inter.status === 'pending') return 'in_drafts';
      return 'unknown';
    };

    const now = Date.now();
    const counts = { overdue: 0, due_this_week: 0, coming_soon: 0, on_track: 0 };
    const mailCounts = { mailed: 0, in_mail_queue: 0, in_drafts: 0, no_letter: 0, other: 0 };
    const enriched = rows.map(v => {
      const ms = new Date(v.cure_period_ends_at).getTime() - now;
      const days_remaining = Math.ceil(ms / (24 * 60 * 60 * 1000));
      let bucket;
      if (days_remaining < 0) bucket = 'overdue';
      else if (days_remaining <= 7) bucket = 'due_this_week';
      else if (days_remaining <= 14) bucket = 'coming_soon';
      else bucket = 'on_track';
      counts[bucket] = (counts[bucket] || 0) + 1;
      const letterInter = letterStatusByVio.get(v.id);
      const letter_status = _classifyLetterStatus(letterInter);
      if (mailCounts[letter_status] != null) mailCounts[letter_status] += 1;
      else mailCounts.other += 1;
      return {
        ...v,
        days_remaining,
        bucket,
        property: propMap.get(v.property_id) || null,
        community: commMap.get(v.community_id) || null,
        category_label: v.enforcement_categories ? v.enforcement_categories.label : null,
        letter_status,
        letter_printed_at: letterInter ? letterInter.printed_at : null,
        letter_postmark_date: letterInter ? letterInter.postmark_date : null,
      };
    });

    res.json({ counts, mail_counts: mailCounts, total: enriched.length, horizon_days: horizonDays, violations: enriched });
  } catch (err) {
    console.error('[cure-pipeline]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/cure-lapse/pending?community_id=&limit=50
// Returns the list of violations eligible for escalation. Used by the UI
// to show "X violations have expired cure periods" indicator.
// ---------------------------------------------------------------------------
router.get('/cure-lapse/pending', async (req, res) => {
  try {
    const communityId = req.query.community_id || null;
    const limit = Math.min(500, Number(req.query.limit) || 100);
    const violations = await _findExpiredViolations(communityId, limit);

    // Enrich with address + days overdue
    const propIds = [...new Set(violations.map((v) => v.property_id))];
    let propMap = new Map();
    if (propIds.length > 0) {
      const { data: props } = await supabase
        .from('v_current_property_owners')
        .select('property_id, street_address, unit, owner_name')
        .in('property_id', propIds);
      (props || []).forEach((p) => propMap.set(p.property_id, p));
    }
    const enriched = violations.map((v) => {
      const days = Math.floor((Date.now() - new Date(v.cure_period_ends_at).getTime()) / (24 * 60 * 60 * 1000));
      return {
        ...v,
        days_overdue: days,
        property: propMap.get(v.property_id) || null,
      };
    });
    res.json({ pending_count: enriched.length, violations: enriched });
  } catch (err) {
    console.error('[cure-lapse.pending]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// processCureLapses — the cure-lapse engine, callable from both the HTTP
// endpoint and the scheduler. Returns a summary object. Throws on hard error.
// ---------------------------------------------------------------------------
async function processCureLapses({ communityId = null, dryRun = false, limit = 100 } = {}) {
  const effLimit = Math.min(200, Number(limit) || 100);
  const violationsAll = await _findExpiredViolations(communityId, effLimit);
  // Escalation runs only for communities Bedrock currently manages (lib/community/lifecycle).
  const _LC = require('../lib/community/lifecycle'); const _ok = new Map();
  for (const cid of [...new Set(violationsAll.map((v) => v.community_id))]) _ok.set(cid, _LC.evaluate('enforcement', await _LC.getLifecycle(cid)).allowed);
  const violations = violationsAll.filter((v) => _ok.get(v.community_id) !== false);
  if (violations.length === 0) {
    return { processed: 0, bumped: 0, flagged_board: 0, fines_assessed: 0, errors: [], dry_run: dryRun, message: 'No violations have expired cure periods.' };
  }

  let bumped = 0;
  let flaggedBoard = 0;
  let finesAssessed = 0;
  const results = [];
  const errors = [];

  for (const v of violations) {
    let commFinesEnabled = false;
    let catFinesEnabled = false;
    let fineAmount = null;
    let offenseCount = 1;
    try {
      const { data: comm } = await supabase
        .from('communities').select('fines_enabled').eq('id', v.community_id).maybeSingle();
      commFinesEnabled = comm && comm.fines_enabled;
      const { data: sched } = await supabase
        .from('v_resolved_fine_schedule')
        .select('effective_fines_enabled, first_offense_amount, second_offense_amount, third_offense_amount, recurring_offense_amount')
        .eq('community_id', v.community_id).eq('category_id', v.primary_category_id).maybeSingle();
      if (sched) {
        catFinesEnabled = sched.effective_fines_enabled;
        const cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - 12);
        const { data: priors } = await supabase
          .from('violations')
          .select('id')
          .eq('property_id', v.property_id)
          .eq('primary_category_id', v.primary_category_id)
          .gte('opened_at', cutoff.toISOString())
          .neq('quality_status', 'superseded')
          .neq('id', v.id);
        offenseCount = (priors || []).length + 1;
        fineAmount = (offenseCount <= 1) ? sched.first_offense_amount
                   : (offenseCount === 2) ? sched.second_offense_amount
                   : (offenseCount === 3) ? sched.third_offense_amount
                   : sched.recurring_offense_amount;
      }
    } catch (_) {}

    const decision = decideEscalation({
      prior_violations: [],
      priority_weight: v.board_priority_at_open || 'standard',
      is_cure_lapse: true,
      current_stage: v.current_stage,
      community_fines_enabled: commFinesEnabled,
      category_fines_enabled: catFinesEnabled,
      fine_amount: typeof fineAmount === 'number' ? fineAmount : null,
    });

    const summary = {
      violation_id: v.id,
      property: v.property_id,
      from_stage: v.current_stage,
      to_stage: decision.stage,
      cure_was_ends_at: v.cure_period_ends_at,
      decision_rationale: decision.rationale,
      needs_board_review: !!decision.needs_board_review,
    };

    if (dryRun) {
      results.push(summary);
      continue;
    }

    if (decision.needs_board_review) {
      await supabase.from('interactions').insert({
        community_id: v.community_id,
        property_id: v.property_id,
        violation_id: v.id,
        type: 'internal_note',
        direction: 'internal',
        subject: `Cure expired — board review needed`,
        content: decision.rationale,
        sent_at: new Date().toISOString(),
        status: 'sent',
      });
      flaggedBoard += 1;
      results.push(summary);
      continue;
    }

    if (!decision.should_open) {
      results.push({ ...summary, skipped: true });
      continue;
    }

    // ONE shared workflow (Ed 2026-10-23). Courtesy 1 -> Courtesy 2 prepares its
    // letter first and needs the first notice mailed. A Courtesy 2 or Certified
    // case is NEVER escalated by automation (certified notices and fines are staff
    // decisions): it only gets a review note.
    if (v.current_stage === 'courtesy_1' && decision.stage === 'courtesy_2') {
      const r = await _advanceWithStageLetter({ violationId: v.id, toStage: 'courtesy_2', source: 'cure_lapse', reason: 'Courtesy 1 cure period passed without correction' });
      if (r.ok && r.advanced) bumped += 1;
      else if (!r.ok) errors.push({ violation_id: v.id, error: r.message });
      results.push({ ...summary, letter_drafted: !!(r.ok && r.letter_interaction_id), message: r.message });
      continue;
    }
    {
      const { error: rnErr } = await supabase.from('interactions').insert({
        community_id: v.community_id, property_id: v.property_id, violation_id: v.id,
        type: 'observation_note', direction: 'internal',
        subject: 'Cure period passed — staff review',
        content: `The ${String(v.current_stage).replace(/_/g, ' ')} cure period passed. Nothing was changed automatically: a certified notice or fine is a staff decision, and needs the earlier notices' mailing evidence.`,
        sent_at: new Date().toISOString(),
      });
      if (rnErr) errors.push({ violation_id: v.id, error: 'review note failed: ' + rnErr.message });
      flaggedBoard += 1;
      results.push({ ...summary, flagged_for_staff: true });
      continue;
    }

  }

  return {
    processed: results.length,
    bumped,
    flagged_board: flaggedBoard,
    fines_assessed: finesAssessed,
    errors,
    dry_run: dryRun,
    results: dryRun ? results : results.slice(0, 20),
  };
}

// POST /api/enforcement/cure-lapse/process
// Body: { community_id?, dry_run?, limit? }
router.post('/cure-lapse/process', express.json(), async (req, res) => {
  try {
    const body = req.body || {};
    const result = await processCureLapses({
      communityId: body.community_id || null,
      dryRun: !!body.dry_run,
      limit: Number(body.limit) || 100,
    });
    res.json(result);
  } catch (err) {
    console.error('[cure-lapse.process]', err);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// BUNDLE 4 — Vantaca historical violation import
// ---------------------------------------------------------------------------
// POST /api/enforcement/vantaca-violations/preview
//   multipart: file=<csv|xlsx>, community_id=<uuid>
//   Parses + resolves property + category for each row WITHOUT writing.
//   Returns diff: { resolved, unresolved_property, unresolved_category,
//                   category_label_mapping (slug → label), sample_rows }
//
// POST /api/enforcement/vantaca-violations/apply
//   JSON body: { community_id, rows: [...] }
//   Imports the resolved rows as violations with source='vantaca_import',
//   confidence_weight=1.0, quality_status='unreviewed'. Cured rows get
//   resolved_at + resolved_via set. Skips rows already imported (dedup on
//   (property_id, primary_category_id, opened_at)).
//   (Weight=1.0 since Ed 2026-06-13 — Bedrock did its own Vantaca-era
//   inspections, so the data is full-trust same as trustEd-native.)
// ===========================================================================
// Persisted job store backed by Postgres (table vantaca_preview_jobs,
// migration 125). Previously this was an in-memory Map which got wiped on
// every Render deploy / process restart / OOM, killing in-flight imports
// mid-extraction. With persistence, deploys are no longer destructive —
// the job runner picks up where the request left off (well, the chunk
// processing is already async/awaited so the next poll just sees the
// finished result row).
//
// Note: the actual extraction work happens INSIDE the Node process, so a
// hard restart still kills the model calls in flight. But after restart,
// the polling client sees the persisted job state (most recent progress
// + any partial result) and can decide whether to retry. Most deploys
// finish within seconds, so the window for catastrophic loss is small.
//
// Old jobs (>24h) are pruned at job creation time below.
async function _vvJobCreate(jobId, communityId) {
  await supabase.from('vantaca_preview_jobs').insert({
    id: jobId,
    community_id: communityId,
    status: 'running',
    progress: 'queued',
  });
  // Opportunistic cleanup of stale jobs
  try {
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    await supabase.from('vantaca_preview_jobs').delete().lt('created_at', dayAgo);
  } catch (_) { /* non-fatal */ }
}

async function _vvJobGet(jobId) {
  const { data } = await supabase
    .from('vantaca_preview_jobs')
    .select('*')
    .eq('id', jobId)
    .maybeSingle();
  return data;
}

async function _vvJobUpdate(jobId, patch) {
  try {
    await supabase
      .from('vantaca_preview_jobs')
      .update(patch)
      .eq('id', jobId);
  } catch (e) {
    console.warn(`[vvJobUpdate ${jobId}]`, e.message);
  }
}

async function _vvJobSetError(jobId, errMsg) {
  await _vvJobUpdate(jobId, { status: 'error', error: errMsg, progress: null });
}

// Heavy processing — runs in the background after /preview returns the job_id.
// Updates the persisted vantaca_preview_jobs row as it progresses so the
// polling endpoint can report status. Catches its own errors → never crashes
// the process if a chunk throws.
async function _runPreviewJob(jobId, fileBuffer, filename, mimetype, communityId) {
  try {
    const isPdf = (mimetype === 'application/pdf') || (filename || '').toLowerCase().endsWith('.pdf');

    let rows, mapping, headers, errors, rawExtracted = null;
    let reportSummaryTotals = null;   // authoritative per-stage counts off the PDF's SUMMARY page
    if (isPdf) {
      await _vvJobUpdate(jobId, { progress: 'extracting from PDF — this can take 30-120 seconds depending on size' });
      // Read the printed SUMMARY totals first (cheap, synchronous-ish) so the
      // coverage cross-check can flag a detail-row under-extraction.
      reportSummaryTotals = await extractVantacaSummaryTotals(fileBuffer);
      const result = await parseVantacaViolationsPdf(fileBuffer, filename);
      rows = result.rows; mapping = result.mapping; headers = result.headers;
      errors = result.errors; rawExtracted = result.raw_extracted;
    } else {
      await _vvJobUpdate(jobId, { progress: 'parsing CSV/Excel' });
      const result = parseVantacaViolations(fileBuffer, filename);
      rows = result.rows; mapping = result.mapping; headers = result.headers; errors = result.errors;
    }

    if ((!rows || rows.length === 0) && errors && errors.length > 0) {
      await _vvJobSetError(jobId, errors.join(' '));
      return;
    }

    // Cache the raw extracted rows on the job so the re-resolve endpoint
    // can re-run resolution against updated enforcement_categories without
    // re-extracting the PDF.
    await _vvJobUpdate(jobId, {
      cached_rows: rows,
      progress: `matching ${rows.length} rows to properties + categories`,
    });

    // ---- existing resolution logic (property + category match + dedup) ----
    // Use paginated fetch — PostgREST 1000-row cap would silently drop
    // properties past row 1000 (Waterview = 1171; CLAUDE.md scar).
    const props = await _fetchAllPropertiesForCommunity(communityId);
    const byAcct = new Map();
    const byStreet = new Map();
    props.forEach((p) => {
      if (p.vantaca_account_id) byAcct.set(String(p.vantaca_account_id), p);
      if (p.street_address) byStreet.set(p.street_address.toLowerCase().trim(), p);
    });

    const { data: cats } = await supabase
      .from('enforcement_categories')
      .select('id, slug, label');
    const catBySlug = new Map();
    const catByLabel = new Map();
    (cats || []).forEach((c) => {
      catBySlug.set(c.slug.toLowerCase(), c);
      catByLabel.set(c.label.toLowerCase(), c);
    });
    const resolveCategory = (rawLabel) => {
      if (!rawLabel) return null;
      const s = String(rawLabel).toLowerCase().trim();
      if (catByLabel.has(s)) return catByLabel.get(s);
      for (const [label, c] of catByLabel) {
        if (label.includes(s) || s.includes(label)) return c;
      }
      for (const [slug, c] of catBySlug) {
        if (slug.replace(/_/g, ' ').includes(s) || s.includes(slug.replace(/_/g, ' '))) return c;
      }
      return null;
    };

    // Existing imported violations — the dedup baseline. Paginated: a community
    // with >1000 prior imports would silently lose dedup keys past row 1000 and
    // let duplicates through on re-import (CLAUDE.md 1000-row scar).
    const existingV = [];
    {
      let off = 0;
      while (true) {
        const { data, error } = await supabase
          .from('violations')
          .select('property_id, primary_category_id, opened_at')
          .eq('community_id', communityId)
          .eq('source', 'vantaca_import')
          .range(off, off + 999);
        if (error) { console.warn('[vantaca-violations.preview] existingV page failed:', error.message); break; }
        existingV.push(...(data || []));
        if (!data || data.length < 1000) break;
        off += 1000;
      }
    }
    const existingKeys = new Set(existingV.map((v) =>
      `${v.property_id}::${v.primary_category_id}::${(v.opened_at || '').slice(0, 10)}`
    ));

    const resolved = [];
    const unresolved_property = [];
    let unresolved_category = [];
    const duplicates = [];

    for (const row of rows) {
      let prop = null;
      if (row.vantaca_account_id) prop = byAcct.get(String(row.vantaca_account_id));
      if (!prop && row.street_address) prop = byStreet.get(row.street_address.toLowerCase().trim());
      if (!prop) { unresolved_property.push(row); continue; }
      const cat = resolveCategory(row.category_label);
      if (!cat) { unresolved_category.push({ ...row, property_id: prop.id }); continue; }
      const dedupKey = `${prop.id}::${cat.id}::${row.opened_at}`;
      if (existingKeys.has(dedupKey)) { duplicates.push({ ...row, property_id: prop.id, category_id: cat.id }); continue; }
      resolved.push({
        ...row,
        property_id: prop.id,
        property_street: prop.street_address,
        category_id: cat.id,
        category_resolved_label: cat.label,
      });
    }

    // ---- AI auto-mapping for unmatched categories ----
    // Vantaca's category labels are usually MORE specific than trustEd's
    // canonical enforcement_categories (e.g., 'Mildew - Landscape brick' vs
    // 'landscape_maintenance'). Substring fuzzy-match can't bridge that gap
    // reliably, so we send the unique unmatched labels + the canonical list
    // to Haiku and ask for a best-fit JSON mapping. Cheap (~$0.001) and
    // typically resolves 90%+ of the remaining unmatched rows.
    let aiMappingApplied = null;
    if (unresolved_category.length > 0 && process.env.ANTHROPIC_API_KEY) {
      try {
        await _vvJobUpdate(jobId, { progress: `AI-mapping ${unresolved_category.length} unmatched category labels` });
        const uniqueLabels = [...new Set(unresolved_category.map((r) => r.category_label).filter(Boolean))];
        const canonicalList = (cats || []).map((c) => `${c.slug} — "${c.label}"`).join('\n');

        const Anthropic = require('../lib/ai/anthropic');
        const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

        const prompt = `You are mapping Vantaca HOA violation category labels to trustEd's canonical enforcement category slugs.

Canonical trustEd categories (slug — "label"):
${canonicalList}

Unmatched Vantaca labels to map:
${uniqueLabels.map((l, i) => `${i + 1}. "${l}"`).join('\n')}

Return ONLY a JSON object — no preamble, no markdown:
{
  "mapping": {
    "<exact Vantaca label>": "<canonical slug from the list above>",
    ...
  }
}

RULES:
- Use ONLY the slugs from the canonical list above. Never invent a new slug.
- If a Vantaca label truly has no good canonical fit, OMIT it from the mapping (don't force a bad match).
- Be permissive but accurate — 'Mow and Edge' fits 'lawn_maintenance' even though it doesn't say 'lawn'.
- Vantaca labels often have suffixes/prefixes like 'Brick' or 'Landscape' that hint at the broader category.

Return ONLY the JSON object.`;

        const stream = anthropic.messages.stream({
          model: aiRoute('drv.category_map'),
          max_tokens: 4000,
          messages: [{ role: 'user', content: prompt }],
        });
        const completion = await stream.finalMessage();
        const text = (completion.content?.[0]?.text || '').trim();
        const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        let aiParsed;
        try {
          const m = cleaned.match(/\{[\s\S]*\}/);
          aiParsed = JSON.parse(m ? m[0] : cleaned);
        } catch (parseErr) {
          console.warn(`[vantaca-violations.preview job ${jobId}] AI category mapping JSON parse failed:`, parseErr.message);
          aiParsed = { mapping: {} };
        }
        const aiMapping = aiParsed.mapping || {};

        // Re-classify unresolved_category using the AI mapping
        const stillUnresolved = [];
        let aiResolvedCount = 0;
        for (const row of unresolved_category) {
          const slug = aiMapping[row.category_label];
          if (!slug) { stillUnresolved.push(row); continue; }
          const cat = catBySlug.get(slug.toLowerCase());
          if (!cat) { stillUnresolved.push(row); continue; }
          const dedupKey = `${row.property_id}::${cat.id}::${row.opened_at}`;
          if (existingKeys.has(dedupKey)) {
            duplicates.push({ ...row, category_id: cat.id, ai_mapped_from: row.category_label });
            continue;
          }
          resolved.push({
            ...row,
            category_id: cat.id,
            category_resolved_label: cat.label,
            category_ai_mapped: true,
            ai_mapped_from: row.category_label,
          });
          aiResolvedCount++;
        }
        unresolved_category = stillUnresolved;
        aiMappingApplied = {
          unique_label_count: uniqueLabels.length,
          mapping: aiMapping,
          resolved_count: aiResolvedCount,
        };
        console.log(`[vantaca-violations.preview job ${jobId}] AI mapped ${aiResolvedCount} rows from ${uniqueLabels.length} unique labels`);
      } catch (aiErr) {
        console.warn(`[vantaca-violations.preview job ${jobId}] AI category mapping failed (non-fatal):`, aiErr.message);
      }
    }

    // ----- RECONCILE (dry-run preview) -----
    // Show Ed, BEFORE he applies, exactly which Vantaca rows would land a
    // courtesy notice on a property+violation that already has a live §209
    // cert (the 180-day window). These must NOT be first-noticed. Same engine
    // the /apply writer uses, so the preview can't disagree with the result.
    let reconcileSummary = null;
    let reconcileBlocklist = [];
    let reconcileNeedsReview = [];
    try {
      await _vvJobUpdate(jobId, { progress: `reconciling ${resolved.length} rows against current violations` });
      const existingV = await _fetchAllViolationsForCommunity(communityId);
      const { rows: reconciledRows, summary } = reconcileResolvedRows(resolved, existingV);
      reconcileSummary = summary;
      reconcileBlocklist = reconciledRows
        .filter((r) => r.reconciliation.action === 'block_regression')
        .map((r) => ({
          street_address: r.property_street || r.street_address || null,
          category_label: r.category_resolved_label || r.category_label || null,
          incoming_stage: r.reconciliation.incoming_stage,
          cert_issued_at: r.reconciliation.cert_issued_at,
          cert_expires_at: r.reconciliation.cert_expires_at,
          reason: r.reconciliation.reason,
        }));
      reconcileNeedsReview = reconciledRows
        .filter((r) => r.reconciliation.action === 'needs_review')
        .map((r) => ({
          street_address: r.property_street || r.street_address || null,
          category_label: r.category_resolved_label || r.category_label || null,
          raw_stage: r.notes || null,
        }));
    } catch (recErr) {
      console.warn(`[vantaca-violations.preview job ${jobId}] reconcile failed (non-fatal):`, recErr.message);
    }

    // ----- COVERAGE CROSS-CHECK (Ed 2026-06-18) -----
    // The report's own per-stage totals (counted from the parsed detail rows)
    // vs how many trustEd actually matched. Surfaces "the report shows 34
    // certified, we matched 11 — 23 unaccounted" so the gap is caught by the
    // system, not by Ed eyeballing it (encode-Ed: the Preview must know what he
    // knows). Buckets a row can land in: resolved (will import), duplicate
    // (already in trustEd), unmatched property, unmatched category.
    const STAGE_HUMAN = {
      courtesy_1: 'First Notice', courtesy_2: 'Second Notice',
      certified_209: 'Certified / Hearing', fine_assessed: 'Fine Assessed',
      cured: 'Closed / Resolved', voided: 'Void', unmapped: 'Unrecognized stage',
      owner_response: 'Owner Response (review)',
    };
    const _tallyStage = (arr) => {
      const m = {};
      for (const r of (arr || [])) { const s = r.stage || 'unmapped'; m[s] = (m[s] || 0) + 1; }
      return m;
    };
    const _parsedByStage = _tallyStage(rows);
    const _resolvedByStage = _tallyStage(resolved);
    const _dupByStage = _tallyStage(duplicates);
    const _unpByStage = _tallyStage(unresolved_property);
    const _uncByStage = _tallyStage(unresolved_category);
    const STAGE_DISPLAY_ORDER = ['courtesy_1', 'courtesy_2', 'certified_209', 'fine_assessed', 'cured', 'voided', 'unmapped'];
    const _allStageKeys = [...new Set([...STAGE_DISPLAY_ORDER, ...Object.keys(_parsedByStage)])]
      .filter((s) => (_parsedByStage[s] || 0) > 0);
    const _reportByStage = (reportSummaryTotals && reportSummaryTotals.by_stage) || null;
    // Include any stage the printed summary mentions even if the parser produced
    // zero rows for it — that's exactly the under-extraction we want to expose.
    if (_reportByStage) {
      for (const s of Object.keys(_reportByStage)) {
        if (!_allStageKeys.includes(s) && (_reportByStage[s] || 0) > 0) _allStageKeys.push(s);
      }
    }
    const stageCoverage = _allStageKeys.map((s) => {
      const parsed = _parsedByStage[s] || 0;
      const resolvedC = _resolvedByStage[s] || 0;
      const dup = _dupByStage[s] || 0;
      const accounted = resolvedC + dup + (_unpByStage[s] || 0) + (_uncByStage[s] || 0);
      const reportTotal = _reportByStage ? (_reportByStage[s] ?? null) : null;
      return {
        stage: s,
        label: STAGE_HUMAN[s] || s.replace(/_/g, ' '),
        // Authoritative count from the report's printed SUMMARY (PDF only).
        report_total: reportTotal,
        parsed,
        resolved: resolvedC,
        duplicate: dup,
        unmatched_property: _unpByStage[s] || 0,
        unmatched_category: _uncByStage[s] || 0,
        // Rows the parser produced but that won't land anywhere (no date, etc.)
        unaccounted: Math.max(0, parsed - accounted),
        // Detail rows the parser FAILED to extract vs the printed summary — the
        // 11-vs-34 case. Only meaningful when we have a report total.
        under_extracted: reportTotal != null ? Math.max(0, reportTotal - parsed) : null,
      };
    });

    // ----- STALENESS CLOSURE (Ed 2026-06-18) -----
    // A first/second notice with no activity in the recent window is almost
    // certainly resolved — Vantaca just never closed it. Record it as closed so
    // it doesn't ride into the new period as active enforcement. Certified §209
    // (and beyond) is exempt. Applied AFTER the coverage cross-check so coverage
    // still matches the report's printed totals; the reclassified rows are what
    // actually get imported. Surfaced as its own stat, not a coverage "gap".
    const staleResult = markStaleCourtesyClosed(resolved);
    const resolvedForImport = staleResult.rows;

    const finalResult = {
      total_rows: rows.length,
      mapping,
      headers,
      sample_rows: rows.slice(0, 5),
      stage_coverage: stageCoverage,
      report_summary_totals: reportSummaryTotals,   // printed SUMMARY (PDF only); null otherwise
      stale_closed_count: staleResult.stale_closed,
      stale_cutoff: staleResult.cutoff,
      resolved_count: resolved.length,
      unresolved_property_count: unresolved_property.length,
      unresolved_category_count: unresolved_category.length,
      duplicate_count: duplicates.length,
      resolved: resolvedForImport,
      unresolved_property: unresolved_property.slice(0, 50),
      unresolved_category: unresolved_category.slice(0, 50),
      duplicates: duplicates.slice(0, 20),
      ai_category_mapping: aiMappingApplied,
      raw_extracted: rawExtracted,
      // Reconciliation preview — the "don't first-notice anyone with a live
      // cert" surface Ed asked for. Full blocklist (not capped — it's the
      // safety list and a board may need to see every entry).
      reconcile_summary: reconcileSummary,
      reconcile_blocklist: reconcileBlocklist,
      reconcile_needs_review: reconcileNeedsReview.slice(0, 100),
    };
    await _vvJobUpdate(jobId, {
      status: 'complete',
      result: finalResult,
      progress: `done — ${resolved.length} matched${aiMappingApplied ? ` (${aiMappingApplied.resolved_count} via AI mapping)` : ''} · ${unresolved_property.length} unmatched property · ${unresolved_category.length} unmatched category · ${duplicates.length} duplicates`,
    });
  } catch (err) {
    console.error(`[vantaca-violations.preview job ${jobId}]`, err);
    await _vvJobSetError(jobId, err.message || 'unknown error');
  }
}

// ---------------------------------------------------------------------------
// POST /api/enforcement/categories/bulk-add
// ---------------------------------------------------------------------------
// Bulk-create enforcement_categories from a list of free-text labels (the
// typical case: unresolved Vantaca category labels during import). Auto-
// generates a snake_case slug per label, skips inserts where the slug
// already exists.
//
// Body: { labels: [string], default_priority_weight?: 'standard' }
// ---------------------------------------------------------------------------
function _slugifyLabel(label) {
  return String(label).toLowerCase()
    .replace(/[^a-z0-9\s_\-]/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 60) || 'unnamed_category';
}

router.post('/categories/bulk-add', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const labels = Array.isArray(req.body && req.body.labels) ? req.body.labels : [];
    if (labels.length === 0) return res.status(400).json({ error: 'labels array required' });
    const defaultPriority = (req.body && req.body.default_priority_weight) || 'standard';

    // Dedup the input labels + their slugs
    const uniqueLabels = [...new Set(labels.map((l) => String(l).trim()).filter(Boolean))];
    const proposed = uniqueLabels.map((label) => ({ slug: _slugifyLabel(label), label }));

    // Check existing slugs to avoid conflicts
    const slugs = proposed.map((p) => p.slug);
    const { data: existing } = await supabase
      .from('enforcement_categories')
      .select('slug')
      .in('slug', slugs);
    const existingSet = new Set((existing || []).map((r) => r.slug));

    // Dedup the proposed list by slug — two different input labels can
    // slugify to the same string after lowercasing/normalizing (e.g.
    // "Mulch Bags" vs "Mulch bags"). Keep first occurrence of each slug.
    const seenSlugs = new Set();
    const toInsert = [];
    for (const p of proposed) {
      if (existingSet.has(p.slug)) continue;
      if (seenSlugs.has(p.slug)) continue;
      seenSlugs.add(p.slug);
      toInsert.push({
        slug: p.slug,
        label: p.label,
        description: `Auto-added from Vantaca violation import on ${new Date().toISOString().slice(0, 10)}`,
        default_priority_weight: defaultPriority,
        display_order: 999,
      });
    }

    let inserted = [];
    if (toInsert.length > 0) {
      // Use upsert with onConflict ignore as belt-and-suspenders in case
      // of any race or edge case the dedup didn't catch. Returns just the
      // newly-inserted rows.
      const { data, error } = await supabase
        .from('enforcement_categories')
        .upsert(toInsert, { onConflict: 'slug', ignoreDuplicates: true })
        .select('id, slug, label');
      if (error) throw error;
      inserted = data || [];
    }

    res.json({
      proposed_count: uniqueLabels.length,
      inserted_count: inserted.length,
      skipped_existing_count: uniqueLabels.length - inserted.length,
      inserted,
      skipped_existing: proposed.filter((p) => existingSet.has(p.slug)),
    });
  } catch (err) {
    console.error('[categories.bulk-add]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/vantaca-violations/preview/:jobId/re-resolve
// ---------------------------------------------------------------------------
// Re-runs property + category resolution against the cached rows in an
// existing preview job. Used after bulk-adding categories so we don't have
// to re-upload + re-extract the PDF.
// ---------------------------------------------------------------------------
router.post('/vantaca-violations/preview/:jobId/re-resolve', async (req, res) => {
  try {
    const jobId = req.params.jobId;
    const job = await _vvJobGet(jobId);
    if (!job) return res.status(404).json({ error: 'job_not_found_or_expired' });
    const cachedRows = job.cached_rows;
    if (!cachedRows || !Array.isArray(cachedRows)) {
      return res.status(409).json({ error: 'job has no cached rows; re-upload the PDF instead' });
    }
    const communityId = job.community_id;
    if (!communityId) {
      return res.status(409).json({ error: 'job is missing community_id; re-upload the PDF instead' });
    }

    await _vvJobUpdate(jobId, { status: 'running', progress: 're-resolving against updated categories' });

    // Re-pull properties + categories (categories may have been bulk-added
    // since the original run — that's the whole point of re-resolve).
    // Properties via paginated helper — 1000-row cap would drop 1171-property
    // communities like Waterview.
    const [props, { data: cats }, { data: existingV }] = await Promise.all([
      _fetchAllPropertiesForCommunity(communityId),
      supabase.from('enforcement_categories').select('id, slug, label'),
      supabase.from('violations').select('property_id, primary_category_id, opened_at').eq('community_id', communityId).eq('source', 'vantaca_import'),
    ]);

    const byAcct = new Map();
    const byStreet = new Map();
    props.forEach((p) => {
      if (p.vantaca_account_id) byAcct.set(String(p.vantaca_account_id), p);
      if (p.street_address) byStreet.set(p.street_address.toLowerCase().trim(), p);
    });
    const catBySlug = new Map();
    const catByLabel = new Map();
    (cats || []).forEach((c) => {
      catBySlug.set(c.slug.toLowerCase(), c);
      catByLabel.set(c.label.toLowerCase(), c);
    });
    const resolveCategory = (rawLabel) => {
      if (!rawLabel) return null;
      const s = String(rawLabel).toLowerCase().trim();
      if (catByLabel.has(s)) return catByLabel.get(s);
      for (const [label, c] of catByLabel) {
        if (label.includes(s) || s.includes(label)) return c;
      }
      for (const [slug, c] of catBySlug) {
        if (slug.replace(/_/g, ' ').includes(s) || s.includes(slug.replace(/_/g, ' '))) return c;
      }
      return null;
    };
    const existingKeys = new Set((existingV || []).map((v) =>
      `${v.property_id}::${v.primary_category_id}::${(v.opened_at || '').slice(0, 10)}`));

    const resolved = [];
    const unresolved_property = [];
    const unresolved_category = [];
    const duplicates = [];

    for (const row of cachedRows) {
      let prop = null;
      if (row.vantaca_account_id) prop = byAcct.get(String(row.vantaca_account_id));
      if (!prop && row.street_address) prop = byStreet.get(row.street_address.toLowerCase().trim());
      if (!prop) { unresolved_property.push(row); continue; }
      const cat = resolveCategory(row.category_label);
      if (!cat) { unresolved_category.push({ ...row, property_id: prop.id }); continue; }
      const dedupKey = `${prop.id}::${cat.id}::${row.opened_at}`;
      if (existingKeys.has(dedupKey)) {
        duplicates.push({ ...row, property_id: prop.id, category_id: cat.id });
        continue;
      }
      resolved.push({
        ...row, property_id: prop.id, property_street: prop.street_address,
        category_id: cat.id, category_resolved_label: cat.label,
      });
    }

    const priorResult = job.result || {};
    const finalResult = {
      total_rows: cachedRows.length,
      mapping: priorResult.mapping || null,
      headers: priorResult.headers || [],
      sample_rows: cachedRows.slice(0, 5),
      resolved_count: resolved.length,
      unresolved_property_count: unresolved_property.length,
      unresolved_category_count: unresolved_category.length,
      duplicate_count: duplicates.length,
      resolved,
      unresolved_property: unresolved_property.slice(0, 50),
      unresolved_category: unresolved_category.slice(0, 50),
      duplicates: duplicates.slice(0, 20),
      re_resolved: true,
    };
    await _vvJobUpdate(jobId, {
      status: 'complete',
      result: finalResult,
      progress: `re-resolved — ${resolved.length} matched · ${unresolved_property.length} unmatched property · ${unresolved_category.length} unmatched category · ${duplicates.length} duplicates`,
    });
    res.json(finalResult);
  } catch (err) {
    console.error('[vantaca-violations.re-resolve]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/vantaca-violations/preview-status/:jobId
// Polled by the frontend after a PDF upload kicks off async processing.
// ---------------------------------------------------------------------------
router.get('/vantaca-violations/preview-status/:jobId', async (req, res) => {
  try {
    const job = await _vvJobGet(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'job_not_found_or_expired' });
    // Don't return the cached_rows JSONB (can be large; not needed by polling
    // UI). The /re-resolve endpoint reads them directly from DB.
    const { cached_rows, ...safe } = job;
    res.json(safe);
  } catch (err) {
    console.error('[vantaca-violations.preview-status]', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/vantaca-violations/preview', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'file required' });
    const communityId = req.body.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id required' });

    const isPdf = (req.file.mimetype === 'application/pdf') ||
                  (req.file.originalname || '').toLowerCase().endsWith('.pdf');

    // PDFs go async — Claude PDF extraction on a multi-page report can exceed
    // Render's 100s HTTP timeout. Return a job_id and process in the
    // background; frontend polls preview-status to get the result. Job state
    // is persisted in vantaca_preview_jobs (migration 125) so it survives
    // deploys + Node process restarts.
    if (isPdf) {
      const jobId = require('crypto').randomBytes(8).toString('hex');
      await _vvJobCreate(jobId, communityId);
      // Fire and forget — _runPreviewJob updates the job row as it goes
      _runPreviewJob(jobId, req.file.buffer, req.file.originalname, req.file.mimetype, communityId)
        .catch(async (err) => {
          await _vvJobSetError(jobId, err.message);
        });
      return res.json({
        job_id: jobId,
        status: 'running',
        message: 'PDF processing started. Poll preview-status for progress + result.',
      });
    }

    // CSV / Excel — fast enough to do synchronously.
    // Optional manual_mapping form field: JSON-encoded { field: column_index }
    // override from the self-diagnose UI when auto-detect failed on the
    // last attempt. Lets staff resolve "couldn't detect columns" without
    // escalation. See memory project_ed_not_in_loop_test.
    let manualMapping = null;
    if (req.body.manual_mapping) {
      try {
        const parsed = JSON.parse(req.body.manual_mapping);
        if (parsed && typeof parsed === 'object') manualMapping = parsed;
      } catch (_) { /* bad JSON — ignore, fall back to auto-detect */ }
    }
    const result = parseVantacaViolations(req.file.buffer, req.file.originalname, { manualMapping });
    const rows = result.rows;
    const mapping = result.mapping;
    const headers = result.headers;
    const errors = result.errors;

    if ((!rows || rows.length === 0) && errors && errors.length > 0) {
      // Ed 2026-06-10: self-diagnosing import.
      // On failure, return rich diagnostic data so the staff member can SEE
      // what the system saw (headers + first few data rows) and tell us
      // which column is which without escalating to Ed. The frontend
      // renders this as an actionable panel, not just an error string.
      // See memory project_ed_not_in_loop_test.
      let sampleRows = [];
      try {
        const xlsx = require('xlsx');
        const wb = xlsx.read(req.file.buffer, { type: 'buffer', cellDates: true });
        if (wb.SheetNames.length) {
          const sheet = wb.Sheets[wb.SheetNames[0]];
          const aoa = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: null, blankrows: false });
          sampleRows = aoa.slice(1, 4).map((r) => r.map((c) => c == null ? '' : String(c)));
        }
      } catch (_) { /* sample rows are a nice-to-have; failure here non-fatal */ }
      return res.status(400).json({
        error: errors.join(' '),
        diagnostic: {
          headers,
          sample_rows: sampleRows,
          auto_detected_mapping: mapping || {},
          required_fields: ['street_address', 'vantaca_account_id', 'category_label', 'opened_at'],
          help: 'Pick which column matches each required field. The system will retry with your overrides.',
        },
      });
    }

    // Fetch properties + categories. Properties via paginated helper to
    // dodge the PostgREST 1000-row silent cap (Waterview = 1171; CLAUDE.md scar).
    const props = await _fetchAllPropertiesForCommunity(communityId);
    const byAcct = new Map();
    const byStreet = new Map();
    props.forEach((p) => {
      if (p.vantaca_account_id) byAcct.set(String(p.vantaca_account_id), p);
      if (p.street_address) byStreet.set(p.street_address.toLowerCase().trim(), p);
    });

    const { data: cats } = await supabase
      .from('enforcement_categories')
      .select('id, slug, label');
    // Build flexible category matcher
    const catBySlug = new Map();
    const catByLabel = new Map();
    (cats || []).forEach((c) => {
      catBySlug.set(c.slug.toLowerCase(), c);
      catByLabel.set(c.label.toLowerCase(), c);
    });
    const resolveCategory = (rawLabel) => {
      if (!rawLabel) return null;
      const s = String(rawLabel).toLowerCase().trim();
      // 1. Exact label
      if (catByLabel.has(s)) return catByLabel.get(s);
      // 2. Substring match (label contains s OR s contains label)
      for (const [label, c] of catByLabel) {
        if (label.includes(s) || s.includes(label)) return c;
      }
      // 3. Slug substring match
      for (const [slug, c] of catBySlug) {
        if (slug.replace(/_/g, ' ').includes(s) || s.includes(slug.replace(/_/g, ' '))) return c;
      }
      return null;
    };

    // Check for existing violations (dedup at apply time)
    // Existing imported violations — the dedup baseline. Paginated: a community
    // with >1000 prior imports would silently lose dedup keys past row 1000 and
    // let duplicates through on re-import (CLAUDE.md 1000-row scar).
    const existingV = [];
    {
      let off = 0;
      while (true) {
        const { data, error } = await supabase
          .from('violations')
          .select('property_id, primary_category_id, opened_at')
          .eq('community_id', communityId)
          .eq('source', 'vantaca_import')
          .range(off, off + 999);
        if (error) { console.warn('[vantaca-violations.preview] existingV page failed:', error.message); break; }
        existingV.push(...(data || []));
        if (!data || data.length < 1000) break;
        off += 1000;
      }
    }
    const existingKeys = new Set(existingV.map((v) =>
      `${v.property_id}::${v.primary_category_id}::${(v.opened_at || '').slice(0, 10)}`
    ));

    const resolved = [];
    const unresolved_property = [];
    const unresolved_category = [];
    const duplicates = [];

    for (const row of rows) {
      let prop = null;
      if (row.vantaca_account_id) prop = byAcct.get(String(row.vantaca_account_id));
      if (!prop && row.street_address) prop = byStreet.get(row.street_address.toLowerCase().trim());
      if (!prop) { unresolved_property.push(row); continue; }
      const cat = resolveCategory(row.category_label);
      if (!cat) { unresolved_category.push({ ...row, property_id: prop.id }); continue; }
      const dedupKey = `${prop.id}::${cat.id}::${row.opened_at}`;
      if (existingKeys.has(dedupKey)) { duplicates.push({ ...row, property_id: prop.id, category_id: cat.id }); continue; }
      resolved.push({
        ...row,
        property_id: prop.id,
        property_street: prop.street_address,
        category_id: cat.id,
        category_resolved_label: cat.label,
      });
    }

    res.json({
      total_rows: rows.length,
      mapping,
      headers,
      sample_rows: rows.slice(0, 5),
      resolved_count: resolved.length,
      unresolved_property_count: unresolved_property.length,
      unresolved_category_count: unresolved_category.length,
      duplicate_count: duplicates.length,
      resolved,
      unresolved_property: unresolved_property.slice(0, 50),  // cap for response size
      unresolved_category: unresolved_category.slice(0, 50),
      duplicates: duplicates.slice(0, 20),
    });
  } catch (err) {
    console.error('[vantaca-violations.preview]', err);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// POST /api/enforcement/violations/:violationId/letters
// ---------------------------------------------------------------------------
// Attach a letter PDF to a violation. Files the PDF to Supabase storage,
// creates a library_documents row (category='violation_letter') scoped to
// the property, and creates a violation_letters junction row that links
// violation → library_document → stage.
//
// Used by:
//   - The Vantaca historical import workflow (per-row PDF attach during
//     preview, source='vantaca_import')
//   - The trustEd letter pipeline going forward (after a courtesy/§209/fine
//     letter is generated, source='trusted')
//   - Manual entry by staff (typing a record post-hoc, source='manual_entry')
//
// Body (multipart):
//   pdf            — the letter file (PDF, up to 25MB)
//   stage_at_send  — courtesy_1 | courtesy_2 | certified_209 | fine_assessed |
//                    hearing_notice | legal_referral | lien_filed | other
//   sent_at        — YYYY-MM-DD
//   sent_via       — vantaca | trusted | manual | other (default: 'trusted')
//   source         — vantaca_import | trusted | manual_entry (default: 'trusted')
//   delivery_method?       — mail | certified_mail | email | hand_delivery | postcard
//   tracking_number?
//   notes?
// ===========================================================================
router.post('/violations/:violationId/letters', upload.single('pdf'), async (req, res) => {
  try {
    const violationId = req.params.violationId;
    if (!violationId) return res.status(400).json({ error: 'violation_id required' });

    const body = req.body || {};
    if (!body.stage_at_send) return res.status(400).json({ error: 'stage_at_send required' });
    if (!body.sent_at || !/^\d{4}-\d{2}-\d{2}$/.test(body.sent_at)) {
      return res.status(400).json({ error: 'sent_at required (YYYY-MM-DD)' });
    }

    // Pull the violation to get property_id + community_id (don't trust client)
    const { data: violation, error: vErr } = await supabase
      .from('violations')
      .select('id, property_id, community_id, primary_category_id')
      .eq('id', violationId)
      .maybeSingle();
    if (vErr) throw vErr;
    if (!violation) return res.status(404).json({ error: 'violation_not_found' });

    let libraryDocumentId = null;
    let storagePath = null;

    if (req.file) {
      // Lazy bucket creation
      try { await _ensureLettersBucket(); } catch (_) {}
      const crypto = require('crypto');
      const hash = crypto.createHash('sha256').update(req.file.buffer).digest('hex').slice(0, 16);
      const safeName = (req.file.originalname || `letter-${body.stage_at_send}.pdf`).replace(/[^a-zA-Z0-9._\-]/g, '_');
      storagePath = `${LETTERS_BUCKET}/${violation.community_id}/${violation.property_id}/${hash}-${safeName}`;

      const { error: upErr } = await supabase.storage
        .from(LETTERS_BUCKET)
        .upload(storagePath, req.file.buffer, { contentType: 'application/pdf', upsert: true });
      if (upErr && upErr.message && !upErr.message.includes('already exists')) {
        console.warn('[violation_letters] storage upload warn:', upErr.message);
      }

      // Create library_documents row (the homeowner-folder canonical record)
      const { data: libDoc, error: ldErr } = await supabase
        .from('library_documents')
        .insert({
          management_company_id: BEDROCK_MGMT_CO_ID,
          community_id: violation.community_id,
          property_id: violation.property_id,
          category: 'violation_letter',
          title: `Violation letter — ${body.stage_at_send} (${body.sent_at})`,
          file_path: storagePath,
          file_size_bytes: req.file.size || null,
          metadata: {
            violation_id: violationId,
            stage_at_send: body.stage_at_send,
            sent_at: body.sent_at,
            sent_via: body.sent_via || 'trusted',
            source: body.source || 'trusted',
          },
        })
        .select('id')
        .single();
      if (ldErr) {
        console.warn('[violation_letters] library_documents insert failed:', ldErr.message);
      } else {
        libraryDocumentId = libDoc.id;
      }
    }

    // Create violation_letters row regardless of whether PDF was supplied —
    // some letters are recorded after the fact without an artifact (e.g.,
    // operator knows Vantaca sent something on a date but the PDF is lost).
    const { data: vlRow, error: vlErr } = await supabase
      .from('violation_letters')
      .insert({
        violation_id: violationId,
        library_document_id: libraryDocumentId,
        stage_at_send: body.stage_at_send,
        sent_at: body.sent_at,
        sent_via: body.sent_via || 'trusted',
        delivery_method: body.delivery_method || null,
        tracking_number: body.tracking_number || null,
        notes: body.notes || null,
        source: body.source || 'trusted',
      })
      .select()
      .single();
    if (vlErr) throw vlErr;

    res.json({
      ok: true,
      violation_letter: vlRow,
      library_document_id: libraryDocumentId,
      storage_path: storagePath,
    });
  } catch (err) {
    console.error('[violations/letters POST] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// GET /api/enforcement/violations/:violationId/letters
// ---------------------------------------------------------------------------
// Returns the chronological letter history for a violation, with signed
// download URLs for the PDFs (15-minute expiry). Powers the side-panel
// letter timeline + "next stage" continuation logic.
// ===========================================================================
router.get('/violations/:violationId/letters', async (req, res) => {
  try {
    const violationId = req.params.violationId;
    const { data, error } = await supabase
      .from('violation_letters')
      .select('id, library_document_id, stage_at_send, sent_at, sent_via, delivery_method, tracking_number, notes, source, created_at')
      .eq('violation_id', violationId)
      .order('sent_at', { ascending: false })
      .order('created_at', { ascending: false });
    if (error) throw error;

    const rows = data || [];
    // Hydrate signed URLs for the PDFs
    for (const r of rows) {
      if (r.library_document_id) {
        try {
          const { data: doc } = await supabase
            .from('library_documents')
            .select('file_path, title')
            .eq('id', r.library_document_id)
            .maybeSingle();
          if (doc && doc.file_path) {
            // Bucket is encoded in the file_path prefix; strip it for the signed URL call
            const parts = doc.file_path.split('/');
            const bucket = parts[0];
            const pathInBucket = parts.slice(1).join('/');
            const { data: signed } = await supabase.storage
              .from(bucket)
              .createSignedUrl(pathInBucket, 60 * 15);
            r.pdf_url = signed && signed.signedUrl ? signed.signedUrl : null;
            r.pdf_title = doc.title || null;
          }
        } catch (e) {
          console.warn('[violations/letters signed-url]', e.message);
        }
      }
    }

    res.json({ letters: rows });
  } catch (err) {
    console.error('[violations/letters GET] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// POST /api/enforcement/violations/:violationId/advance-stage
// ---------------------------------------------------------------------------
// One-click stage advance for the continuation workflow. When an operator
// confirms during inspection that a Vantaca-imported (or any) open
// violation is still uncured, this advances current_stage to the next
// conventional stage and (optionally) attaches a follow-up letter PDF.
//
// Body (JSON or multipart):
//   override_stage?   — operator override (default: use the conventional
//                       next stage from v_violation_latest_letter)
//   note?             — context for the advance ("trash bins still out
//                       after inspection 2026-05-28")
//   record_letter?    — if true (multipart only), also creates a
//                       violation_letters row for the new stage with the
//                       attached PDF (uses the /letters endpoint logic)
// ===========================================================================
router.post('/violations/:violationId/advance-stage', upload.single('pdf'), async (req, res) => {
  try {
    const violationId = req.params.violationId;
    if (!violationId) return res.status(400).json({ error: 'violation_id required' });
    // A manual advance is an enforcement decision: who, when, from, to and why
    // are recorded, and the reason is required (Ed 2026-10-23).
    const { requireActingUser } = require('./_acting_user');
    const actor = await requireActingUser(req, res);
    if (!actor) return;
    const { reasonError, stageChangeAudit } = require('../lib/enforcement/stage_audit');
    const _reasonErr = reasonError(req.body && req.body.note);
    if (_reasonErr) return res.status(400).json(_reasonErr);

    const { data: violation, error: vErr } = await supabase
      .from('violations')
      .select('id, property_id, community_id, primary_category_id, current_stage, current_stage_started_at, opened_at, resolved_at, quality_status')
      .eq('id', violationId)
      .maybeSingle();
    if (vErr) throw vErr;
    if (!violation) return res.status(404).json({ error: 'violation_not_found' });
    // resolved_at set = closed even if current_stage still reads courtesy/certified.
    if (violation.resolved_at || ['cured', 'closed', 'voided'].includes(violation.current_stage)) {
      return res.status(409).json({ error: `violation is already resolved/closed; cannot advance` });
    }

    // Determine the next stage. Operator override wins; otherwise use the
    // conventional progression based on current_stage (NOT based on the
    // latest letter, because we want to allow advancing even when no letter
    // was previously recorded — common during Vantaca transition).
    const conventionalNext = {
      'courtesy_1':    'courtesy_2',
      'courtesy_2':    'certified_209',
      'certified_209': 'fine_assessed',
      'fine_assessed': 'hearing_notice',
      'hearing_notice': 'legal_referral',
      'legal_referral': 'lien_filed',
    };
    const nextStage = (req.body && req.body.override_stage)
      || conventionalNext[violation.current_stage]
      || 'other';
    const note = String(req.body.note).trim();

    // Fine guard: only communities with fines enabled can advance to a fine (or
    // beyond). Today only Lakes of Pine Forest fines; the rest do certifieds but
    // don't fine, so advancing certified §209 → fine_assessed there would issue a
    // fine the community doesn't levy. Certified is the ceiling until fines are
    // turned on for the community. (Ed 2026-07-25.)
    if (['fine_assessed', 'hearing_notice', 'legal_referral', 'lien_filed'].includes(nextStage)) {
      const { data: comm } = await supabase.from('communities').select('fines_enabled').eq('id', violation.community_id).maybeSingle();
      if (comm && comm.fines_enabled === false) {
        return res.status(400).json({ error: 'This community does not have fines enabled — certified §209 is the ceiling. Enable fines for the community first if you intend to fine.' });
      }
    }
    // Fine safeguards (Ed 2026-10-24): reaching Fine Assessed needs the fine
    // approver AND the board's authority (fines on + a real schedule row for
    // this category), decided in lib/enforcement/fine_authority.js. Nothing in
    // the request body can substitute for either.
    if (nextStage === 'fine_assessed') {
      const FA = require('../lib/enforcement/fine_authority');
      if (!FA.isFineApprover(actor, violation.community_id)) return res.status(403).json(FA.NOT_APPROVER);
      const aliasIds = await expandCategoryToAliases(violation.primary_category_id);
      const offenseCount = await FA.countOffenses({ supabase, violation, aliasIds });
      const authority = await FA.checkFineAuthority({ supabase, violation, offenseCount });
      if (!authority.ok) return res.status(409).json({ error: authority.reason, message: authority.message });
    }

    // Courtesy 2 and Certified §209 go through the ONE shared workflow: the prior
    // notice must have been mailed, and the new stage's letter is prepared (in
    // Drafts) BEFORE the stage changes. (Ed 2026-10-23: on 9/14, 104 Waterview
    // cases were advanced here with no letter ever made.) Recording a letter that
    // was already sent outside trustEd (the PDF upload) keeps its own path.
    const _recordingUpload = !!(req.file && req.body && (req.body.record_letter === 'true' || req.body.record_letter === true));
    if (!_recordingUpload && (nextStage === 'courtesy_2' || nextStage === 'certified_209')) {
      // Canonical audit event (migration 545), written once the stage has moved; if it
      // cannot be saved the workflow undoes the stage change and withdraws the new letter.
      const auditHook = async ({ fromStage, toStage, letterId, at }) => recordAuditEvent(supabase, {
        community_id: violation.community_id, actor_user_id: actor.id, actor_name: actor.full_name || actor.email || null,
        entity_type: 'violation', entity_id: violationId, action: 'violation.stage_advanced', field: 'current_stage',
        previous_value: { current_stage: fromStage, current_stage_started_at: violation.current_stage_started_at || null },
        new_value: { current_stage: toStage, current_stage_started_at: at, letter_interaction_id: letterId },
        reason: note, route: auditRouteOf(req),
      });
      const r = await _advanceWithStageLetter({ violationId, toStage: nextStage, actor, source: 'manual_advance', reason: note, auditHook });
      if (!r.ok) return res.status(r.code === 'audit_failed' ? 500 : 409).json({ error: r.code, message: r.message });
      return res.json({ ok: true, previous_stage: violation.current_stage, new_stage: nextStage, letter_interaction_id: r.letter_interaction_id || null, already: !!r.already, message: r.message });
    }

    // Update the violation row. (This table has no last_action_at / notes
    // columns — the note rides on an audit interaction below.)
    const nowTs = new Date().toISOString();
    const advPatch = {
      current_stage: nextStage,
      current_stage_started_at: nowTs,
    };
    // Advancing affirms this is the LIVE case — clear a stale 'superseded' flag
    // so the new-stage letter is sendable (same fix as reduce-stage).
    if (violation.quality_status === 'superseded') {
      advPatch.quality_status = 'verified';
      advPatch.confidence_weight = 1.0;
    }
    const { data: advUpd, error: upErr } = await supabase
      .from('violations')
      .update(advPatch)
      .eq('id', violationId)
      .eq('current_stage', violation.current_stage) // optimistic guard against a concurrent change
      .select('id');
    if (upErr) throw upErr;
    if (!advUpd || !advUpd.length) return res.status(409).json({ error: 'stage_changed', detail: 'The case changed while you were advancing it. Reload and try again.' });

    // Audit trail on the property timeline. Required: if it cannot be written,
    // the advance is undone, so no stage change exists without its record.
    const audit = stageChangeAudit({ action: 'advanced', actor, previousStage: violation.current_stage, newStage: nextStage, reason: note, at: nowTs });
    const { data: auditNote, error: auditErr } = await supabase.from('interactions').insert({
      community_id: violation.community_id, property_id: violation.property_id, violation_id: violationId,
      type: 'observation_note', direction: 'internal',
      ...audit,
    }).select('id').single();
    // Canonical audit trail (migration 545): also required. If it cannot be saved
    // the advance is undone and the timeline note just written is removed, so no
    // record claims a change that did not happen.
    let canonErr = null;
    if (!auditErr) {
      try {
        await recordAuditEvent(supabase, {
          community_id: violation.community_id, actor_user_id: actor.id, actor_name: actor.full_name || actor.email || null,
          entity_type: 'violation', entity_id: violationId, action: 'violation.stage_advanced', field: 'current_stage',
          previous_value: { current_stage: violation.current_stage, current_stage_started_at: violation.current_stage_started_at || null },
          new_value: { current_stage: nextStage, current_stage_started_at: nowTs },
          reason: note, route: auditRouteOf(req),
        });
      } catch (e) { canonErr = e; }
    }
    if (auditErr || canonErr) {
      console.error('[violations/advance-stage] audit insert failed, undoing advance:', (auditErr || canonErr).message);
      await supabase.from('violations')
        .update({ current_stage: violation.current_stage, current_stage_started_at: violation.current_stage_started_at || null })
        .eq('id', violationId).eq('current_stage', nextStage);
      if (canonErr && auditNote && auditNote.id) {
        const { error: dn } = await supabase.from('interactions').delete().eq('id', auditNote.id).eq('type', 'observation_note');
        if (dn) console.error('[violations/advance-stage] could not remove the timeline note of the undone advance:', dn.message);
      }
      return res.status(500).json({ error: 'audit_failed', detail: 'The audit record could not be written, so the stage was not changed.' });
    }

    // Optionally record the new letter at the same time
    let letterResult = null;
    if (req.file && req.body && (req.body.record_letter === 'true' || req.body.record_letter === true)) {
      try { await _ensureLettersBucket(); } catch (_) {}
      const crypto = require('crypto');
      const hash = crypto.createHash('sha256').update(req.file.buffer).digest('hex').slice(0, 16);
      const safeName = (req.file.originalname || `letter-${nextStage}.pdf`).replace(/[^a-zA-Z0-9._\-]/g, '_');
      const storagePath = `${LETTERS_BUCKET}/${violation.community_id}/${violation.property_id}/${hash}-${safeName}`;
      await supabase.storage.from(LETTERS_BUCKET).upload(storagePath, req.file.buffer, { contentType: 'application/pdf', upsert: true });
      const { data: libDoc } = await supabase
        .from('library_documents')
        .insert({
          management_company_id: BEDROCK_MGMT_CO_ID,
          community_id: violation.community_id,
          property_id: violation.property_id,
          category: 'violation_letter',
          title: `Violation letter — ${nextStage} (${new Date().toISOString().slice(0, 10)})`,
          file_path: storagePath,
          metadata: { violation_id: violationId, stage_at_send: nextStage, source: 'trusted' },
        })
        .select('id')
        .single();
      const { data: vl } = await supabase
        .from('violation_letters')
        .insert({
          violation_id: violationId,
          library_document_id: libDoc ? libDoc.id : null,
          stage_at_send: nextStage,
          sent_at: new Date().toISOString().slice(0, 10),
          sent_via: 'trusted',
          source: 'trusted',
          notes: note,
        })
        .select()
        .single();
      letterResult = { library_document_id: libDoc?.id, violation_letter: vl };
    }

    res.json({
      ok: true,
      previous_stage: violation.current_stage,
      new_stage: nextStage,
      letter_recorded: !!letterResult,
      letter: letterResult,
    });
  } catch (err) {
    console.error('[violations/advance-stage] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:violationId/prepare-stage-letter
// Recovery for a case whose stage is ahead of its letters (e.g. the Waterview
// cases advanced on 2026-09-14 with no Courtesy 2 letter): prepares the missing
// letter for the CURRENT stage into Drafts, through the same shared workflow.
// Never changes the stage, never mails. Refuses, with the reason, when the
// earlier notice was never mailed (then confirm that mailing, or Reduce).
// ---------------------------------------------------------------------------
router.post('/violations/:violationId/prepare-stage-letter', express.json(), async (req, res) => {
  try {
    const { requireActingUser } = require('./_acting_user');
    const actor = await requireActingUser(req, res);
    if (!actor) return;
    const { data: v, error } = await supabase.from('violations').select('id, current_stage').eq('id', req.params.violationId).maybeSingle();
    if (error) throw error;
    if (!v) return res.status(404).json({ error: 'not_found', message: 'Case not found.' });
    if (!['courtesy_2', 'certified_209'].includes(v.current_stage)) return res.status(400).json({ error: 'unsupported_stage', message: 'Only a Courtesy 2 or Certified §209 case can have its letter prepared here.' });
    const r = await _advanceWithStageLetter({ violationId: v.id, toStage: v.current_stage, actor, source: 'prepare_missing_letter', reason: (req.body && req.body.note) || null, recoverOnly: true });
    if (!r.ok) return res.status(409).json({ error: r.code, message: r.message });
    res.json({ ok: true, letter_interaction_id: r.letter_interaction_id || null, already: !!r.already, message: r.message });
  } catch (err) {
    console.error('[violations/prepare-stage-letter] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:violationId/reduce-stage
// ---------------------------------------------------------------------------
// Manual one-step DOWN-stage — the mirror of advance-stage. Used when a case
// was over-escalated: e.g. a deduped duplicate from the same drive bumped a
// first occurrence up to Courtesy 2, or the auto-downgrade couldn't act
// (it refuses superseded / certified rows). Steps current_stage down one
// conventional level and CLEARS the cure clock so the operator regenerates the
// correct lower-stage letter. Deliberate staff action; refuses terminal/
// resolved rows and refuses to go below Courtesy 1.
//
// Body (JSON): { override_stage?, note? }
// ===========================================================================
router.post('/violations/:violationId/reduce-stage', express.json(), async (req, res) => {
  try {
    const violationId = req.params.violationId;
    if (!violationId) return res.status(400).json({ error: 'violation_id required' });
    const { requireActingUser } = require('./_acting_user');
    const actor = await requireActingUser(req, res);
    if (!actor) return;
    const body = req.body || {};

    const { data: violation, error: vErr } = await supabase
      .from('violations')
      .select('id, property_id, community_id, primary_category_id, current_stage, current_stage_started_at, cure_period_ends_at, opened_at, resolved_at, quality_status, confidence_weight')
      .eq('id', violationId)
      .maybeSingle();
    if (vErr) throw vErr;
    const { data: letters, error: lErr } = violation ? await supabase.from('interactions')
      .select('id, type, subject, status, sent_at, printed_at, mailed_at, postmark_date, delivery_method, certified_tracking_number, created_at')
      .eq('violation_id', violationId).like('type', 'letter%').order('created_at', { ascending: true }) : { data: [], error: null };
    if (lErr) throw lErr;

    // The rules (reason required, only downward, match-the-mailed-letter
    // correction, printed letters confirmed held) live in reduce_plan.js.
    const { planReduction } = require('../lib/enforcement/reduce_plan');
    const { letterStageOf, letterMailState } = require('../lib/enforcement/letter_stage');
    const plan = planReduction({ violation, letters, body });
    if (!plan.ok) {
      const { status, ...rest } = plan;
      return res.status(status).json(rest);
    }
    const { note, prevStage, correction, mailedLetter, outranking, printed } = plan;

    const now = new Date().toISOString();
    const patch = { current_stage: prevStage };
    if (!correction) {
      // A true step down: the higher-stage cure deadline no longer applies; the
      // lower-stage letter, when generated, sets the right one.
      patch.current_stage_started_at = now;
      patch.cure_period_ends_at = null;
    }
    // Reducing affirms this is the LIVE case. Clear a stale 'superseded' flag
    // (left over from a consolidation/correction) so the Letter button returns
    // and it counts toward escalation again — otherwise the operator reduces a
    // case but still can't send its letter.
    if (violation.quality_status === 'superseded') {
      patch.quality_status = 'verified';
      patch.confidence_weight = 1.0;
    }
    const { data: upd, error: upErr } = await supabase
      .from('violations')
      .update(patch)
      .eq('id', violationId)
      .eq('current_stage', violation.current_stage) // optimistic guard against a concurrent change
      .select('id');
    if (upErr) throw upErr;
    if (!upd || !upd.length) return res.status(409).json({ error: 'stage_changed', detail: 'The case changed while you were reducing it. Reload and try again.' });

    // Canonical audit trail (migration 545), before anything else moves: if the
    // event cannot be saved the reduction is undone and no letter is held.
    try {
      await recordAuditEvent(supabase, {
        community_id: violation.community_id, actor_user_id: actor.id, actor_name: actor.full_name || actor.email || null,
        entity_type: 'violation', entity_id: violationId,
        action: correction ? 'violation.stage_corrected' : 'violation.stage_reduced', field: 'current_stage',
        previous_value: { current_stage: violation.current_stage, current_stage_started_at: violation.current_stage_started_at || null, cure_period_ends_at: violation.cure_period_ends_at || null, quality_status: violation.quality_status || null },
        new_value: { ...patch, held_letter_ids: outranking.map((l) => l.id) },
        reason: note, route: auditRouteOf(req),
      });
    } catch (auditErr) {
      console.error('[violations/reduce-stage] audit event failed, undoing reduction:', auditErr.message);
      const undo = { current_stage: violation.current_stage, current_stage_started_at: violation.current_stage_started_at, cure_period_ends_at: violation.cure_period_ends_at || null };
      if (patch.quality_status) { undo.quality_status = violation.quality_status; if (violation.confidence_weight != null) undo.confidence_weight = violation.confidence_weight; }
      const { error: rbErr } = await supabase.from('violations').update(undo).eq('id', violationId).eq('current_stage', prevStage);
      if (rbErr) console.error('[violations/reduce-stage] undo FAILED, case reduced without its audit event:', { id: violationId, error: rbErr.message });
      return res.status(500).json({ error: 'audit_failed', detail: 'The audit record could not be written, so the stage was not changed.' });
    }

    // Hold the stale letters: never deleted, marked held, mail pieces cancelled
    // with the reason in their history.
    const who = actor.full_name || actor.email || 'Staff';
    const held = [];
    for (const l of outranking) {
      const { error: hErr } = await supabase.from('interactions').update({ status: 'rejected' }).eq('id', l.id).is('mailed_at', null);
      if (hErr) { console.warn('[violations/reduce-stage] hold failed:', l.id, hErr.message); continue; }
      held.push(l);
      try {
        const { data: pc } = await supabase.from('letter_mail_pieces').select('id, status, events').eq('interaction_id', l.id).maybeSingle();
        if (pc && pc.status !== 'cancelled') {
          await supabase.from('letter_mail_pieces').update({
            status: 'cancelled', mailed_at: null,
            events: [...(Array.isArray(pc.events) ? pc.events : []), { ts: now, type: 'held_not_mailed', by: who, prior_status: pc.status, note: `Stage reduced ${violation.current_stage} → ${prevStage}: ${note}` }],
          }).eq('id', pc.id);
        }
      } catch (e) { console.warn('[violations/reduce-stage] piece cancel failed:', l.id, e.message); }
    }

    // A certified fee already charged for a held letter stays for a person to
    // review: it is a ledger entry, so nothing here reverses it.
    let feeCharges = [];
    if (held.length) {
      const { data: fc } = await supabase.from('ar_charges').select('id, original_amount_cents, status')
        .eq('source_module', 'certified_letter_fee').in('source_reference', held.map((l) => 'interaction:' + l.id));
      feeCharges = fc || [];
    }

    const parts = [`${who}: ${note}`];
    if (correction && mailedLetter) parts.push(`Corrected to match the letter actually mailed: ${letterStageOf(mailedLetter)} by ${mailedLetter.delivery_method || 'mail'} on ${String(mailedLetter.postmark_date || mailedLetter.mailed_at).slice(0, 10)}. The recorded ${violation.current_stage} stage was never sent. Cure clock kept (${violation.cure_period_ends_at ? String(violation.cure_period_ends_at).slice(0, 10) : 'none'}).`);
    if (held.length) parts.push(`Held, not mailed: ${held.map((l) => `${letterStageOf(l)} letter ${l.id.slice(0, 8)} (${letterMailState(l).label})`).join('; ')}.${printed.length ? ' The person confirmed the printed letter is physically held.' : ''}`);
    if (feeCharges.length) parts.push(`Certified fee charge(s) left for review: ${feeCharges.map((c) => `${c.id.slice(0, 8)} $${(c.original_amount_cents / 100).toFixed(2)}`).join(', ')}.`);
    try {
      await supabase.from('interactions').insert({
        community_id: violation.community_id, property_id: violation.property_id, violation_id: violationId,
        type: 'observation_note', direction: 'internal',
        subject: `Stage ${correction ? 'corrected' : 'reduced'}: ${violation.current_stage} → ${prevStage}`,
        content: parts.join(' '),
        sent_by_user_id: actor.id || null,
        sent_at: now,
      });
    } catch (e) { console.warn('[violations/reduce-stage] audit insert failed:', e.message); }

    res.json({ ok: true, previous_stage: violation.current_stage, new_stage: prevStage, correction, held_letters: held.map((l) => l.id), fee_charges_for_review: feeCharges.map((c) => c.id) });
  } catch (err) {
    console.error('[violations/reduce-stage] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ===========================================================================
// GET /api/enforcement/property/:propertyId/violation-summary
// ---------------------------------------------------------------------------
// Returns all violations + their letter history for a property. Powers the
// Community Map side panel violation section and the inspection continuation
// flow. Includes the suggested-next-stage hint for each open violation.
// ===========================================================================
router.get('/property/:propertyId/violation-summary', async (req, res) => {
  try {
    const propertyId = req.params.propertyId;
    const { data: violations, error } = await supabase
      .from('violations')
      .select(`
        id, property_id, community_id, primary_category_id,
        current_stage, current_stage_started_at,
        opened_at, resolved_at, resolved_via,
        source, confidence_weight
      `)
      .eq('property_id', propertyId)
      .order('opened_at', { ascending: false })
      .limit(100);
    if (error) throw error;

    // Resolve category labels in one round trip
    const catIds = Array.from(new Set((violations || []).map((v) => v.primary_category_id).filter(Boolean)));
    let catLabels = new Map();
    let catSlugs = new Map();
    if (catIds.length > 0) {
      const { data: cats } = await supabase
        .from('enforcement_categories')
        .select('id, label, slug')
        .in('id', catIds);
      catLabels = new Map((cats || []).map((c) => [c.id, c.label]));
      catSlugs = new Map((cats || []).map((c) => [c.id, c.slug]));
    }

    // Pull letters for these violations
    const violationIds = (violations || []).map((v) => v.id);
    let lettersByViolation = new Map();
    if (violationIds.length > 0) {
      const { data: letters } = await supabase
        .from('violation_letters')
        .select('id, violation_id, library_document_id, stage_at_send, sent_at, sent_via, source')
        .in('violation_id', violationIds)
        .order('sent_at', { ascending: false });
      for (const l of (letters || [])) {
        if (!lettersByViolation.has(l.violation_id)) lettersByViolation.set(l.violation_id, []);
        lettersByViolation.get(l.violation_id).push(l);
      }
    }

    const conventionalNext = {
      'courtesy_1':    'courtesy_2',
      'courtesy_2':    'certified_209',
      'certified_209': 'fine_assessed',
      'fine_assessed': 'hearing_notice',
      'hearing_notice': 'legal_referral',
      'legal_referral': 'lien_filed',
    };

    const result = (violations || []).map((v) => {
      const letters = lettersByViolation.get(v.id) || [];
      // resolved_at set = closed (cured rows keep their courtesy/certified stage).
      const isOpen = !v.resolved_at && !['cured', 'closed', 'voided'].includes(v.current_stage);
      return {
        ...v,
        category_label: catLabels.get(v.primary_category_id) || null,
        category_slug: catSlugs.get(v.primary_category_id) || null,
        is_open: isOpen,
        letter_count: letters.length,
        letters,
        suggested_next_stage: isOpen ? conventionalNext[v.current_stage] || 'other' : null,
      };
    });

    // Account-level LEGAL flag for staff review (NEVER on letters). Durable
    // source of truth = property_enforcement_states (at legal / bankruptcy /
    // lien / judgment / collections), AR snapshot as fallback. (Ed 2026-07-01)
    const legal_flag = await getLegalFlag(propertyId);

    // Self-help letter availability: only communities with the Declaration
    // self-help config (doc #, county, authorizing section) can issue the
    // 10-day certified self-help letter. Drives whether the UI offers the
    // "Draft self-help cleanup letter" button — so it never shows where it
    // would only error. (Eaglewood is configured today.)
    // Lawn (force-mow) and trash (cleanup) self-help are SEPARATE authorities:
    // each is granted by its own Declaration article and not every community
    // has both (or either). Gate each letter on its own section so the UI never
    // offers a letter that would cite authority the docs don't grant. Both also
    // need the shared Declaration doc # + county. (Ed 2026-07-09.)
    let self_help_lawn_configured = false;
    let self_help_cleanup_configured = false;
    const communityId = (violations && violations[0] && violations[0].community_id)
      || (await supabase.from('properties').select('community_id').eq('id', propertyId).maybeSingle()).data?.community_id;
    if (communityId) {
      const { data: comm } = await supabase
        .from('communities')
        .select('declaration_doc_number, declaration_county, force_mow_section_full, cleanup_section_full')
        .eq('id', communityId).maybeSingle();
      const declBase = !!(comm && comm.declaration_doc_number && comm.declaration_county);
      self_help_lawn_configured = declBase && !!comm.force_mow_section_full;
      self_help_cleanup_configured = declBase && !!comm.cleanup_section_full;
    }

    res.json({
      property_id: propertyId,
      total_violations: result.length,
      open_count: result.filter((v) => v.is_open).length,
      legal_flag,
      // Back-compat: self_help_configured historically meant the force-mow
      // (lawn) letter. Keep it aliased to the lawn flag; new UI reads the
      // split flags below.
      self_help_configured: self_help_lawn_configured,
      self_help_lawn_configured,
      self_help_cleanup_configured,
      violations: result,
    });
  } catch (err) {
    console.error('[violation-summary] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// POST /api/enforcement/violations/bulk-attach-letters
// ---------------------------------------------------------------------------
// Multi-file PDF upload for back-filling Vantaca letters at scale. Operator
// picks all PDFs in one OS file-picker selection (multi-select supported in
// every modern browser); the system tries to auto-match each filename to a
// property + violation, files matched PDFs, reports unmatched ones for
// manual cleanup via the per-violation "+ Attach letter" path.
//
// Filename matching heuristics (tried in order):
//   1. Vantaca account ID embedded in filename → properties.vantaca_account_id
//   2. Lot number embedded in filename → properties.lot_number
//   3. Street-number prefix (e.g., "15711_..." or "15711 Crooked Arrow...") →
//      properties.street_address starts with that number
//
// Once matched to a property, pick the most-recent open violation (or the
// most recent regardless if none open). Operator can specify a target stage
// via form field `default_stage` (default: courtesy_1, which is the most
// common back-fill case). sent_at defaults to today unless the filename
// has a YYYY-MM-DD or MM-DD-YYYY date that we can parse.
//
// Body (multipart):
//   pdfs (multiple files, up to 50 per request, 25MB each)
//   community_id (required) — scopes the property lookup
//   default_stage? (default 'courtesy_1')
//   default_sent_via? (default 'vantaca')
//   default_source? (default 'vantaca_import')
//
// Returns:
//   {
//     processed: N,
//     matched: [{filename, property_id, violation_id, library_document_id, stage_at_send, sent_at}],
//     unmatched: [{filename, reason}],
//     errors: [{filename, error}]
//   }
// ===========================================================================
router.post('/violations/bulk-attach-letters', upload.array('pdfs', 50), async (req, res) => {
  try {
    const communityId = req.body && req.body.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id required' });
    if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'No PDFs uploaded' });

    const defaultStage = (req.body.default_stage || 'courtesy_1');
    const defaultSentVia = (req.body.default_sent_via || 'vantaca');
    const defaultSource = (req.body.default_source || 'vantaca_import');

    // Pull properties + violations for this community in one shot so we can
    // match in JS without N+1 queries.
    const { data: properties, error: pErr } = await supabase
      .from('properties')
      .select('id, street_address, lot_number, vantaca_account_id')
      .eq('community_id', communityId)
      .limit(5000);
    if (pErr) throw pErr;

    const { data: violations, error: vErr } = await supabase
      .from('violations')
      .select('id, property_id, current_stage, opened_at, source, resolved_at')
      .eq('community_id', communityId)
      .order('opened_at', { ascending: false })
      .limit(10000);
    if (vErr) throw vErr;

    // Build lookup tables
    const propByVantacaId = new Map();
    const propByLot = new Map();
    const propByStreetNumStart = new Map(); // first numeric token → array of properties
    for (const p of properties) {
      if (p.vantaca_account_id) propByVantacaId.set(String(p.vantaca_account_id), p);
      if (p.lot_number) propByLot.set(String(p.lot_number).toLowerCase(), p);
      const m = (p.street_address || '').match(/^\s*(\d+)/);
      if (m) {
        if (!propByStreetNumStart.has(m[1])) propByStreetNumStart.set(m[1], []);
        propByStreetNumStart.get(m[1]).push(p);
      }
    }

    // For each property, the most recent violation (preference: most recent
    // OPEN, fallback: most recent regardless). Used as the auto-target for
    // letter attachment.
    const violationsByProperty = new Map();
    for (const v of violations) {
      if (!violationsByProperty.has(v.property_id)) violationsByProperty.set(v.property_id, []);
      violationsByProperty.get(v.property_id).push(v);
    }
    function pickTargetViolation(propertyId) {
      const list = violationsByProperty.get(propertyId) || [];
      if (list.length === 0) return null;
      const open = list.find((v) => !v.resolved_at && !['cured', 'closed', 'voided'].includes(v.current_stage));
      return open || list[0];
    }

    // Date parser — look for YYYY-MM-DD, YYYY_MM_DD, or MM-DD-YYYY in filename
    function parseDateFromFilename(filename) {
      const m1 = filename.match(/(\d{4})[-_](\d{2})[-_](\d{2})/);
      if (m1) return `${m1[1]}-${m1[2]}-${m1[3]}`;
      const m2 = filename.match(/(\d{2})[-_](\d{2})[-_](\d{4})/);
      if (m2) return `${m2[3]}-${m2[1]}-${m2[2]}`;
      return null;
    }

    function matchProperty(filename) {
      const base = filename.replace(/\.[a-z]+$/i, '');
      const lower = base.toLowerCase();

      // 1. Vantaca account ID — look for sequences of digits/letters typical
      //    of Vantaca account formats. We try every plausible token.
      const tokens = base.split(/[\s_\-\.]+/).filter(Boolean);
      for (const t of tokens) {
        if (propByVantacaId.has(t)) {
          return { property: propByVantacaId.get(t), via: 'vantaca_account_id', token: t };
        }
      }
      // 2. Lot number
      for (const t of tokens) {
        const lk = t.toLowerCase();
        if (propByLot.has(lk)) {
          return { property: propByLot.get(lk), via: 'lot_number', token: t };
        }
      }
      // 3. Street-number prefix — first numeric token in the filename
      //    matched against properties whose street_address starts with that
      //    number. Disambiguate by street-name substring if multiple match.
      const numToken = tokens.find((t) => /^\d{3,6}$/.test(t));
      if (numToken && propByStreetNumStart.has(numToken)) {
        const candidates = propByStreetNumStart.get(numToken);
        if (candidates.length === 1) {
          return { property: candidates[0], via: 'street_num', token: numToken };
        }
        // Multiple — try to match by street-name substring in filename
        const lowerRest = lower.replace(numToken, '');
        for (const cand of candidates) {
          const streetWords = (cand.street_address || '').toLowerCase().split(/\s+/).filter((w) => w.length > 3);
          if (streetWords.some((w) => lowerRest.includes(w))) {
            return { property: cand, via: 'street_num+name', token: numToken };
          }
        }
        // Still ambiguous — return null to surface for operator
        return { ambiguous: true, candidates, via: 'street_num_ambiguous', token: numToken };
      }
      return null;
    }

    // Lazy bucket creation
    try { await _ensureLettersBucket(); } catch (_) {}
    const crypto = require('crypto');

    const matched = [];
    const unmatched = [];
    const errors = [];

    for (const file of req.files) {
      try {
        const fname = file.originalname || 'letter.pdf';
        const m = matchProperty(fname);
        if (!m || m.ambiguous) {
          unmatched.push({
            filename: fname,
            reason: m && m.ambiguous
              ? `ambiguous: street# ${m.token} matched ${m.candidates.length} properties`
              : 'no property match in filename',
          });
          continue;
        }
        const targetViolation = pickTargetViolation(m.property.id);
        if (!targetViolation) {
          unmatched.push({
            filename: fname,
            reason: `property matched (${m.property.street_address}) but no violations exist for it yet — import the CSV first`,
          });
          continue;
        }

        const sentAt = parseDateFromFilename(fname) || new Date().toISOString().slice(0, 10);

        // File to storage
        const hash = crypto.createHash('sha256').update(file.buffer).digest('hex').slice(0, 16);
        const safeName = fname.replace(/[^a-zA-Z0-9._\-]/g, '_');
        const storagePath = `${LETTERS_BUCKET}/${communityId}/${m.property.id}/${hash}-${safeName}`;
        const { error: upErr } = await supabase.storage
          .from(LETTERS_BUCKET)
          .upload(storagePath, file.buffer, { contentType: 'application/pdf', upsert: true });
        if (upErr && !String(upErr.message || '').includes('already exists')) {
          console.warn('[bulk-attach] storage warn for', fname, ':', upErr.message);
        }

        // library_documents row
        const { data: libDoc, error: ldErr } = await supabase
          .from('library_documents')
          .insert({
            management_company_id: BEDROCK_MGMT_CO_ID,
            community_id: communityId,
            property_id: m.property.id,
            category: 'violation_letter',
            title: `Violation letter — ${defaultStage} (${sentAt}) — ${fname}`,
            file_path: storagePath,
            file_size_bytes: file.size || null,
            metadata: {
              violation_id: targetViolation.id,
              stage_at_send: defaultStage,
              sent_at: sentAt,
              sent_via: defaultSentVia,
              source: defaultSource,
              matched_via: m.via,
              original_filename: fname,
            },
          })
          .select('id')
          .single();
        if (ldErr) {
          errors.push({ filename: fname, error: `library_documents: ${ldErr.message}` });
          continue;
        }

        // violation_letters row
        const { error: vlErr } = await supabase
          .from('violation_letters')
          .insert({
            violation_id: targetViolation.id,
            library_document_id: libDoc.id,
            stage_at_send: defaultStage,
            sent_at: sentAt,
            sent_via: defaultSentVia,
            source: defaultSource,
            notes: `Bulk-imported from ${fname}; matched_via=${m.via}`,
          });
        if (vlErr) {
          errors.push({ filename: fname, error: `violation_letters: ${vlErr.message}` });
          continue;
        }

        matched.push({
          filename: fname,
          property_id: m.property.id,
          property_address: m.property.street_address,
          violation_id: targetViolation.id,
          violation_current_stage: targetViolation.current_stage,
          library_document_id: libDoc.id,
          stage_at_send: defaultStage,
          sent_at: sentAt,
          matched_via: m.via,
        });
      } catch (e) {
        errors.push({ filename: file.originalname, error: e.message });
      }
    }

    res.json({
      processed: req.files.length,
      matched_count: matched.length,
      unmatched_count: unmatched.length,
      error_count: errors.length,
      matched,
      unmatched,
      errors,
    });
  } catch (err) {
    console.error('[bulk-attach-letters] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// POST /api/enforcement/violations/:violationId/draft-force-mow-letter
// ---------------------------------------------------------------------------
// Generates the 10-day certified force-mow notice PDF for a specific
// violation. Pulls property + owner + community config + violation history;
// validates against the schema; renders via lib/lawn_force_mow_renderer.js.
//
// Hearing-rights paragraph is auto-included only when no prior same-category
// notice has been sent in the past 6 months (per TX §209).
//
// Returns the PDF directly (application/pdf). Operator downloads, prints,
// applies certified mail label, sends.
// ===========================================================================
// (renderForceMowLetterPdf is imported at the top of the file alongside the
// other renderers — was duplicated here in an earlier session, dedup'd
// 2026-05-29 to fix a SyntaxError "Identifier already declared" crash.)

router.post('/violations/:violationId/draft-force-mow-letter', async (req, res) => {
  try {
    const violationId = req.params.violationId;
    if (!violationId) return res.status(400).json({ error: 'violation_id_required' });
    // Self-help remedy mode: 'lawn' (force-mow, default) or 'cleanup' (trash/
    // debris abatement). Same Declaration authority + §209 wording either way.
    const remedyMode = (req.body && req.body.remedy_mode === 'cleanup') ? 'cleanup' : 'lawn';

    // Pull violation + property + community + owner
    const { data: violation, error: vErr } = await supabase
      .from('violations')
      .select(`
        id, property_id, community_id, primary_category_id, opened_at,
        current_stage, opened_from_observation_id
      `)
      .eq('id', violationId)
      .maybeSingle();
    if (vErr) throw vErr;
    if (!violation) return res.status(404).json({ error: 'violation_not_found' });

    // Evidence photo of the condition — the inspection close-up, so the certified
    // notice shows what was documented on site (same as the §209 letter). Try the
    // opening observation first, then the most recent confirmed close-up at this
    // property. Photo-less cases (Vantaca carryovers) simply render without one.
    let photoBuffer = null;
    let photoCapturedAt = null;
    try {
      let photoStoragePath = null;
      if (violation.opened_from_observation_id) {
        const { data: obs } = await supabase
          .from('property_observations')
          .select('inspection_photo_id, inspection_photos(captured_at, storage_path)')
          .eq('id', violation.opened_from_observation_id)
          .maybeSingle();
        // The LATEST re-inspection when continued, not the opening observation. (Ed 2026-09-08.)
        const { latestEvidence: _le8 } = require('../lib/enforcement/latest_evidence');
        const _ev8 = await _le8(supabase, violation.id, obs);
        if (_ev8 && _ev8.storage_path) {
          photoStoragePath = _ev8.storage_path;
          photoCapturedAt = _ev8.captured_at || null;
        }
      }
      if (!photoStoragePath) {
        const { data: latest } = await supabase
          .from('inspection_photos')
          .select('storage_path, captured_at')
          .eq('reviewer_confirmed_property_id', violation.property_id)
          .in('photo_role', ['close_up', 'single'])
          .order('captured_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (latest && latest.storage_path) { photoStoragePath = latest.storage_path; photoCapturedAt = latest.captured_at || null; }
      }
      if (photoStoragePath) {
        const { data: dl } = await supabase.storage.from('documents').download(photoStoragePath);
        if (dl) photoBuffer = Buffer.from(await dl.arrayBuffer());
      }
    } catch (e) {
      console.warn('[draft-force-mow-letter] photo fetch failed (rendering without it):', e.message);
    }

    const [propRes, commRes, ownerRes] = await Promise.all([
      supabase
        .from('properties')
        .select('id, street_address, unit, city, state, zip')
        .eq('id', violation.property_id)
        .maybeSingle(),
      supabase
        .from('communities')
        .select('id, name, legal_name, declaration_doc_number, declaration_county, declaration_short_name, force_mow_section_full, cleanup_section_full, force_mow_admin_fee_cents')
        .eq('id', violation.community_id)
        .maybeSingle(),
      // Current owner via the spine view
      supabase
        .from('v_current_property_owners')
        .select('owner_name, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip')
        .eq('property_id', violation.property_id)
        .maybeSingle(),
    ]);
    const property = propRes.data;
    const community = commRes.data;
    const owner = ownerRes.data;

    if (!property) return res.status(404).json({ error: 'property_not_found' });
    if (!community) return res.status(404).json({ error: 'community_not_found' });

    // Community config — the authorizing section is remedy-specific (migration
    // 126 force_mow_section_full for lawn; migration 269 cleanup_section_full
    // for trash/debris). No fallback between them: citing the wrong article on
    // a certified self-help notice is a §209 / trespass exposure. Blank section
    // => this community's docs don't grant that self-help authority, so the
    // letter is not available here.
    const authorizingSection = remedyMode === 'cleanup'
      ? community.cleanup_section_full
      : community.force_mow_section_full;
    if (!authorizingSection || !community.declaration_doc_number || !community.declaration_county) {
      const sectionField = remedyMode === 'cleanup' ? 'cleanup_section_full' : 'force_mow_section_full';
      const remedyLabel = remedyMode === 'cleanup' ? 'trash/debris cleanup' : 'lawn force-mow';
      return res.status(409).json({
        error: 'community_self_help_config_missing',
        message: `Community "${community.name}" has no recorded ${remedyLabel} self-help authority. Set declaration_doc_number, declaration_county, and the ${sectionField} article in Community Profile → Self-help letters before drafting this letter.`,
      });
    }

    // Hearing-rights conditional — include only when no prior notice
    // for the same category in the past 6 months
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    const { data: priorNotices } = await supabase
      .from('violation_letters')
      .select('id, sent_at')
      .eq('violation_id', violationId)
      .gte('sent_at', sixMonthsAgo.toISOString().slice(0, 10));
    const includeHearingRights = !priorNotices || priorNotices.length === 0;

    // Build the validated input
    const propertyAddressFull = [
      `${property.street_address}${property.unit ? ' #' + property.unit : ''}`,
      [property.city, property.state, property.zip].filter(Boolean).join(', '),
    ].filter(Boolean).join(', ');
    const propertyAddressShort = `${property.street_address}${property.unit ? ' #' + property.unit : ''}`;

    // Homeowner names block — name on line 1, then the address block (standard
    // envelope format, Ed 2026-07-09). Alt-mailing block removed from the letter
    // per Ed. The address is the owner's current MAILING address from the one
    // resolver (mig 549), else the whole property address when none is on file.
    const homeownerNamesBlock = [
      (owner && owner.owner_name) || '[Owner Name]',
      ...mailingAddressOf(owner, property).lines,
    ].filter(Boolean).join('\n');

    const adminFeeCents = community.force_mow_admin_fee_cents || 2500;
    const adminFeeAmount = `$${(adminFeeCents / 100).toFixed(2)}`;

    const renderData = {
      community_legal_name: community.legal_name || community.name,
      community_short_name: community.declaration_short_name || community.name,
      letter_date: new Date().toISOString().slice(0, 10),
      certified_mail_number: (req.body && req.body.certified_mail_number) || null,
      homeowner_names_block: homeownerNamesBlock,
      property_address_full: propertyAddressFull,
      property_address_short: propertyAddressShort,
      declaration_doc_number: community.declaration_doc_number,
      declaration_county: community.declaration_county,
      declaration_section_full: authorizingSection,
      observation_date: (violation.opened_at || '').slice(0, 10),
      observed_condition: (req.body && req.body.observed_condition)
        || (remedyMode === 'cleanup'
          ? 'Accumulation of trash, debris, and unsightly materials on the Lot.'
          : 'Lawn requires mowing, edging, and weed control.'),
      admin_fee_amount: adminFeeAmount,
      include_hearing_rights: includeHearingRights,
      remedy_mode: remedyMode,
      photo_buffer: photoBuffer || null,
      photo_captured_at: photoCapturedAt || null,
    };

    // Render
    let pdfBuffer;
    try {
      pdfBuffer = await renderForceMowLetterPdf(renderData);
    } catch (err) {
      if (err.code === 'SCHEMA_VALIDATION_FAILED') {
        return res.status(400).json({
          error: 'schema_validation_failed',
          details: err.details,
          render_data: renderData,
        });
      }
      throw err;
    }

    // Persist so the letter enters the Drafts → print → mail pipeline, shows in
    // the property's letter history, and is counted for postage billing once
    // mailed. Without this the dedicated button just streamed a one-off PDF that
    // left no record (Ed 2026-07-09: "a letter was created, why isn't it showing
    // up"). Best-effort: a persistence failure still returns the PDF but logs
    // loudly. One draft per violation — sweep any prior draft first.
    try {
      await _ensureLettersBucket();
      const { data: priorDrafts } = await supabase.from('interactions')
        .select('id, content').eq('violation_id', violationId).eq('status', 'draft').like('type', 'letter_%');
      for (const d of (priorDrafts || [])) {
        if (d.content && /\.pdf$/i.test(d.content)) { try { await supabase.storage.from(LETTERS_BUCKET).remove([d.content]); } catch (_) {} }
        try { await supabase.from('interactions').delete().eq('id', d.id); } catch (_) {}
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const storagePath = `${violationId}/self-help-${remedyMode}-${stamp}.pdf`;
      const { error: upErr } = await supabase.storage.from(LETTERS_BUCKET)
        .upload(storagePath, pdfBuffer, { contentType: 'application/pdf', upsert: false });
      if (upErr) throw upErr;
      let pageCount = null;
      try { pageCount = (await require('pdf-parse')(pdfBuffer)).numpages || null; } catch (_) { /* page_count is optional */ }
      const { error: iErr } = await supabase.from('interactions').insert({
        community_id: violation.community_id,
        property_id: violation.property_id,
        violation_id: violationId,
        type: 'letter_209',   // certified self-help notice — valid interactions.type
        direction: 'outbound',
        subject: `10-day certified ${remedyMode === 'cleanup' ? 'cleanup' : 'force-mow'} letter`,
        content: storagePath,
        delivery_method: 'certified_mail',   // self-help notices always go certified
        status: 'draft',
        page_count: pageCount,
      });
      if (iErr) throw iErr;
    } catch (persistErr) {
      console.error('[draft-force-mow-letter] letter persistence FAILED (PDF still returned):', persistErr.message);
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="force-mow-letter-${propertyAddressShort.replace(/[^a-zA-Z0-9]+/g, '-')}-${renderData.letter_date}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[draft-force-mow-letter]', err);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// END violation-letters endpoints
// ===========================================================================

router.post('/vantaca-violations/apply', express.json({ limit: '20mb' }), async (req, res) => {
  try {
    const body = req.body || {};
    const communityId = body.community_id;
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!communityId) return res.status(400).json({ error: 'community_id required' });
    if (rows.length === 0) return res.json({ inserted: 0, skipped: 0 });

    let inserted = 0;
    let replaced = 0;
    const errors = [];

    // ----- REPLACE MODE (Ed 2026-06-18, all-communities rollout) -----
    // Clean re-import: wipe this community's PRIOR Vantaca import before
    // inserting fresh, so a corrected report fully supersedes the old (possibly
    // mis-staged) one. Only source='vantaca_import' rows are touched —
    // inspection/manual/homeowner violations are never deleted. Aborts if any
    // imported row carries real downstream state (a correction or a queued
    // fine); continuation rows (the only RESTRICT blocker otherwise) are
    // cleared first. Self-service so no engineer-run script is needed per
    // community.
    if (body.replace_existing) {
      const oldIds = [];
      let off = 0;
      while (true) {
        const { data, error } = await supabase
          .from('violations').select('id')
          .eq('community_id', communityId).eq('source', 'vantaca_import')
          .range(off, off + 999);
        if (error) return res.status(500).json({ error: `replace: ${error.message}` });
        oldIds.push(...(data || []).map((r) => r.id));
        if (!data || data.length < 1000) break;
        off += 1000;
      }
      if (oldIds.length > 0) {
        const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
        const countIn = async (table) => {
          let c = 0;
          for (const part of chunk(oldIds, 200)) {
            const { count } = await supabase.from(table).select('violation_id', { count: 'exact', head: true }).in('violation_id', part);
            c += count || 0;
          }
          return c;
        };
        const corrections = await countIn('violation_corrections');
        const fines = await countIn('fine_posting_queue');
        if (corrections > 0 || fines > 0) {
          return res.status(409).json({
            error: `Cannot clean-replace: ${corrections} correction(s) and ${fines} queued fine(s) reference the existing import. Resolve those first, or import without replace.`,
          });
        }
        for (const part of chunk(oldIds, 200)) {
          const { error: cErr } = await supabase.from('violation_continuations').delete().in('violation_id', part);
          if (cErr) return res.status(500).json({ error: `replace (continuations): ${cErr.message}` });
        }
        for (const part of chunk(oldIds, 200)) {
          const { error: vErr, count } = await supabase.from('violations').delete({ count: 'exact' }).in('id', part);
          if (vErr) return res.status(500).json({ error: `replace (violations): ${vErr.message}` });
          replaced += count || 0;
        }
        console.log(`[vantaca-violations.apply] replace mode: cleared ${replaced} prior imported violations for community ${communityId}`);
      }
    }

    // Rows that can't be written at all (no property/category/date match).
    // Separated from the reconciliation step so the human reasons stay clear.
    const writable = [];
    for (const r of rows) {
      if (!r.property_id || !r.category_id || !r.opened_at) {
        errors.push({
          source_row: r._source_row,
          street_address: r.street_address || r.address || null,
          category_label: r.category_label || null,
          vantaca_account_id: r.vantaca_account_id || null,
          opened_at: r.opened_at || null,
          error: !r.property_id
            ? 'Property not found in trustEd — address may not be in the roster.'
            : (!r.category_id
              ? 'Category not yet in trustEd — re-resolve to map it first.'
              : 'Missing violation date.'),
          suggested_action: !r.property_id
            ? 'add_property'
            : (!r.category_id ? 'add_category' : 'review_source'),
        });
        continue;
      }
      writable.push(r);
    }

    // ----- RECONCILE against trustEd's current violations -----
    // The 180-day certified-letter guard lives here: a courtesy notice that
    // would land on a property+violation with a live §209 cert is BLOCKED, not
    // written. Stage advances UPDATE the existing case instead of inserting a
    // duplicate. Unmapped stages (e.g. Vantaca "Owner Response") are held for
    // review, never silently opened as a first notice.
    const existing = await _fetchAllViolationsForCommunity(communityId);
    const { rows: reconciled, summary } = reconcileResolvedRows(writable, existing);
    const plan = planApply(reconciled);

    // Helper to shape an insert row from a reconciled Vantaca row + the
    // reconciliation's decided stage. Terminal records carry resolved fields.
    const toInsertRow = (item, isTerminal) => {
      const r = item.row;
      const stage = item.current_stage;
      // Safety net (2026-06-26 scar): a row carries resolved fields ONLY when
      // its own STAGE is terminal. An open notice stage (courtesy_1/2,
      // certified_209, fine_assessed) is an OPEN case by definition — never
      // stamp it closed, even if a caller passes isTerminal=true. A legacy
      // import left 94 contradictory courtesy_1+cured rows (open stage + closed
      // flag) that masqueraded as both open and closed; deriving `terminal`
      // from the stage alone makes that state impossible to write. (isTerminal
      // is retained in the signature for call-site compatibility; plan.terminal
      // rows already carry a terminal result_stage, so behavior is unchanged.)
      const terminal = ['cured', 'closed', 'voided'].includes(stage);
      return {
        property_id: r.property_id,
        community_id: communityId,
        primary_category_id: r.category_id,
        board_priority_at_open: 'standard',
        // Open cases store the live stage; terminal records are historical.
        current_stage: stage,
        current_stage_started_at: r.opened_at,
        opened_at: r.opened_at,
        resolved_at: terminal ? (r.resolved_at || r.opened_at) : (r.resolved_at || null),
        resolved_via: terminal ? (r.resolved_via || (stage === 'voided' ? 'voided' : 'cured')) : (r.resolved_via || null),
        resolved_notes: r.notes || null,
        source: 'vantaca_import',
        confidence_weight: defaultWeightForSource('vantaca_import'),
        quality_status: 'unreviewed',
        review_notes: 'Imported from Vantaca violations export (reconciled).',
        _origR: r,
      };
    };

    const insertPayloads = [
      ...plan.inserts.map((i) => toInsertRow(i, false)),
      ...plan.terminal.map((i) => toInsertRow(i, true)),
    ];

    // Batch inserts (100/round-trip) with per-row fallback to pinpoint a bad row.
    // 500/batch — a full-community import (Waterview ~1,100 rows) is ~2-3
    // round-trips instead of ~12, keeping the one-shot apply well under the
    // request timeout. (Ed 2026-06-18: the 100-row batching risked timing out
    // on a full report; the script fallback exists for anything larger still.)
    const BATCH_SIZE = 500;
    for (let i = 0; i < insertPayloads.length; i += BATCH_SIZE) {
      const batch = insertPayloads.slice(i, i + BATCH_SIZE).map((p) => { const { _origR, ...row } = p; return row; });
      const origs = insertPayloads.slice(i, i + BATCH_SIZE).map((p) => p._origR);
      const { data, error } = await supabase.from('violations').insert(batch).select('id');
      if (error) {
        console.warn('[vantaca-violations.apply] batch insert failed, falling back to per-row:', error.message);
        for (let j = 0; j < batch.length; j++) {
          const { error: singleErr } = await supabase.from('violations').insert(batch[j]);
          if (singleErr) {
            errors.push({
              source_row: origs[j]._source_row,
              street_address: origs[j].street_address || null,
              category_label: origs[j].category_label || null,
              vantaca_account_id: origs[j].vantaca_account_id || null,
              opened_at: batch[j].opened_at,
              error: singleErr.message,
              suggested_action: 'review_db_constraint',
            });
          } else { inserted += 1; }
        }
      } else {
        inserted += (data && data.length) || batch.length;
      }
    }

    // Advances: UPDATE the existing open case up the ladder. One round-trip each
    // (advances are a small fraction of any import; not worth a bulk RPC yet).
    let advanced = 0;
    for (const u of plan.updates) {
      if (!u.violation_id) continue;
      const { error: upErr } = await supabase
        .from('violations')
        .update({
          current_stage: u.current_stage,
          current_stage_started_at: u.current_stage_started_at,
          updated_at: new Date().toISOString(),
        })
        .eq('id', u.violation_id);
      if (upErr) {
        errors.push({
          source_row: u.row._source_row,
          street_address: u.row.street_address || null,
          category_label: u.row.category_label || null,
          error: `advance failed: ${upErr.message}`,
          suggested_action: 'review_db_constraint',
        });
      } else { advanced += 1; }
    }

    // The "do NOT first-notice" list — what Ed asked to see. Each entry is a
    // courtesy notice Vantaca would have us send that a live cert protects.
    const blocked = plan.blocked.map((r) => ({
      source_row: r._source_row,
      street_address: r.street_address || null,
      category_label: r.category_label || null,
      vantaca_account_id: r.vantaca_account_id || null,
      incoming_stage: r.reconciliation.incoming_stage,
      cert_issued_at: r.reconciliation.cert_issued_at,
      cert_expires_at: r.reconciliation.cert_expires_at,
      reason: r.reconciliation.reason,
    }));
    const needsReview = plan.needs_review.map((r) => ({
      source_row: r._source_row,
      street_address: r.street_address || null,
      category_label: r.category_label || null,
      raw_stage: r.notes || null,
      reason: r.reconciliation.reason,
    }));

    res.json({
      inserted,
      replaced,
      advanced,
      continued: plan.continued.length,
      blocked_count: blocked.length,
      needs_review_count: needsReview.length,
      skipped: errors.length,
      errors,
      blocked,            // live-cert protections — surfaced in the preview UI
      needs_review: needsReview,
      reconcile_summary: summary,
    });
  } catch (err) {
    console.error('[vantaca-violations.apply]', err);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// POSTCARD REMINDER PROCESSOR
// ---------------------------------------------------------------------------
// Daily sweep: finds courtesy_1 violations where the mailing happened N days
// ago (default 7, per-community setting on communities.postcard_reminder_days),
// the cure window is still open, and no postcard reminder has been drafted
// for this violation yet. Generates a postcard PDF + drops a draft interaction
// into the Mail Queue. Operator prints the postcard batch on the same Mail
// Queue tab.
// ===========================================================================

async function processPostcardReminders({ communityId = null, dryRun = false, limit = 100 } = {}) {
  const effLimit = Math.min(200, Number(limit) || 100);
  const now = new Date();

  // Pull communities that have postcard reminders enabled + their N-day setting
  let cq = supabase
    .from('communities')
    .select('id, name, legal_name, postcard_reminder_enabled, postcard_reminder_days, logo_storage_path, management_status, management_end_date, enforcement_active');
  if (communityId) cq = cq.eq('id', communityId);
  const { data: communities, error: cErr } = await cq;
  if (cErr) throw cErr;
  const _LCp = require('../lib/community/lifecycle');
  const enabledCommunities = (communities || []).filter((c) => c.postcard_reminder_enabled !== false && _LCp.evaluate('enforcement', c).allowed);
  if (enabledCommunities.length === 0) {
    return { eligible: 0, drafted: 0, skipped: 0, errors: [], dry_run: dryRun };
  }
  const communityById = new Map(enabledCommunities.map((c) => [c.id, c]));

  // Open courtesy_1 violations in those communities with cure still ahead
  const { data: vios, error: vErr } = await supabase
    .from('violations')
    .select('id, community_id, property_id, opened_at, cure_period_ends_at, primary_category_id, quality_status')
    .in('community_id', enabledCommunities.map((c) => c.id))
    .eq('current_stage', 'courtesy_1')
    .gte('cure_period_ends_at', now.toISOString())
    .in('quality_status', ['verified', 'unreviewed'])
    .order('opened_at', { ascending: true })
    .limit(effLimit);
  if (vErr) throw vErr;
  if (!vios || vios.length === 0) {
    return { eligible: 0, drafted: 0, skipped: 0, errors: [], dry_run: dryRun };
  }

  let drafted = 0;
  let skipped = 0;
  const errors = [];

  // Logo buffer cache per community for the batch
  const logoCache = new Map();
  async function getLogo(comm) {
    if (!comm || !comm.logo_storage_path) return null;
    if (logoCache.has(comm.id)) return logoCache.get(comm.id);
    try {
      const { data: blob } = await supabase.storage.from('documents').download(comm.logo_storage_path);
      const buf = blob ? Buffer.from(await blob.arrayBuffer()) : null;
      logoCache.set(comm.id, buf);
      return buf;
    } catch (_) { logoCache.set(comm.id, null); return null; }
  }

  for (const v of vios) {
    const community = communityById.get(v.community_id);
    if (!community) { skipped++; continue; }

    // Eligibility window: original courtesy_1 mailed N days ago
    const daysWindow = Number(community.postcard_reminder_days || 7);

    // Find the Courtesy 1 interaction for this violation (so we know when it
    // was actually mailed — postmark_date is the legal anchor, falling back
    // to sent_at if postmark wasn't stamped).
    const { data: c1Inter } = await supabase
      .from('interactions')
      .select('id, sent_at, postmark_date')
      .eq('violation_id', v.id)
      .eq('type', 'letter_courtesy_1')
      .in('status', ['sent', 'approved'])
      .order('sent_at', { ascending: false })
      .limit(1).maybeSingle();
    if (!c1Inter) { skipped++; continue; }
    const c1MailedAt = c1Inter.postmark_date ? new Date(c1Inter.postmark_date + 'T12:00:00Z') : new Date(c1Inter.sent_at);
    const daysSince = Math.floor((now.getTime() - c1MailedAt.getTime()) / (24 * 60 * 60 * 1000));
    if (daysSince < daysWindow) { skipped++; continue; }

    // Already drafted/sent a postcard for this violation?
    const { data: existingPc } = await supabase
      .from('interactions')
      .select('id')
      .eq('violation_id', v.id)
      .eq('type', 'letter_postcard_reminder')
      .maybeSingle();
    if (existingPc) { skipped++; continue; }

    if (dryRun) { drafted++; continue; }

    try {
      // Resolve property + owner
      const { data: pRow } = await supabase
        .from('v_current_property_owners')
        .select('property_id, street_address, unit, city, state, zip, lot_number, owner_name, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip, owner_contact_id')
        .eq('property_id', v.property_id).maybeSingle();
      if (!pRow) { skipped++; continue; }

      const logoBuffer = await getLogo(community);

      const pdfBuffer = await renderPostcardReminderPdf({
        community: { name: community.name, legal_name: community.legal_name },
        property: {
          street_address: pRow.street_address, unit: pRow.unit,
          city: pRow.city, state: pRow.state, zip: pRow.zip,
        },
        owner: { full_name: pRow.owner_name, mailing_address: mailingAddressOf(pRow, pRow).text },
        original_letter_date: c1MailedAt,
        cure_by_date: v.cure_period_ends_at,
        community_logo_buffer: logoBuffer,
      });

      // Upload + insert interaction row (status='draft' — operator approves
      // in Drafts queue, then mails from Mail Queue like any other letter).
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const storagePath = `${v.id}/postcard-reminder-${stamp}.pdf`;
      const LETTERS_BUCKET = 'violation-letters';
      const { error: upErr } = await supabase.storage
        .from(LETTERS_BUCKET).upload(storagePath, pdfBuffer, { contentType: 'application/pdf', upsert: false });
      if (upErr && !/already exists/i.test(upErr.message)) {
        errors.push({ violation_id: v.id, error: 'upload: ' + upErr.message });
        continue;
      }

      await supabase.from('interactions').insert({
        community_id:    v.community_id,
        property_id:     v.property_id,
        violation_id:    v.id,
        type:            'letter_postcard_reminder',
        direction:       'outbound',
        subject:         'Postcard reminder — pre-courtesy-2',
        content:         storagePath,
        delivery_method: 'first_class_mail',
        status:          'draft',
        ai_drafted:      true,
        ai_model:        'pdfkit_template',
      });
      drafted++;
    } catch (e) {
      errors.push({ violation_id: v.id, error: e.message });
    }
  }

  return { eligible: vios.length, drafted, skipped, errors, dry_run: dryRun };
}

// POST /api/enforcement/postcard-reminders/process
// Body: { community_id?, dry_run?, limit? }
router.post('/postcard-reminders/process', express.json(), async (req, res) => {
  try {
    const body = req.body || {};
    const result = await processPostcardReminders({
      communityId: body.community_id || null,
      dryRun: !!body.dry_run,
      limit: Number(body.limit) || 100,
    });
    res.json(result);
  } catch (err) {
    console.error('[postcard-reminders.process]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/letter-copy?community_id=X&stage=Y
// ---------------------------------------------------------------------------
// Returns the editable copy blocks for a (community, stage) pair, plus the
// canonical defaults so the editor can show "you're overriding [default]
// with [your version]" side-by-side. If no community_id supplied, returns
// just the defaults so the UI can render an empty editor.
//
// Response shape:
//   {
//     community_id, stage,
//     defaults: { title, opening_paragraph, closing_paragraph },
//     overrides: { title?, opening_paragraph?, closing_paragraph? }
//   }
// ---------------------------------------------------------------------------
router.get('/letter-copy', async (req, res) => {
  try {
    const stage = String(req.query.stage || '');
    const community_id = req.query.community_id ? String(req.query.community_id) : null;
    const { VALID_STAGES, DEFAULTS, loadOverrides } = require('../lib/enforcement/letter_copy');
    if (!VALID_STAGES.includes(stage)) {
      return res.status(400).json({ error: `invalid stage; must be one of ${VALID_STAGES.join(', ')}` });
    }
    const defaults = { ...DEFAULTS[stage] };
    const overrides = community_id ? await loadOverrides(supabase, community_id, stage) : {};
    res.json({ community_id, stage, defaults, overrides });
  } catch (err) {
    console.error('[enforcement.letter-copy.get] failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/enforcement/letter-copy — upsert a single block override
// Body: { community_id, stage, block_key, body }
// ---------------------------------------------------------------------------
router.put('/letter-copy', express.json(), async (req, res) => {
  try {
    const { community_id, stage, block_key, body, user_name } = req.body || {};
    const { isValidStage, isValidBlock } = require('../lib/enforcement/letter_copy');
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    if (!isValidStage(stage)) return res.status(400).json({ error: 'invalid stage' });
    if (!isValidBlock(block_key)) return res.status(400).json({ error: 'invalid block_key' });
    if (typeof body !== 'string' || !body.trim()) return res.status(400).json({ error: 'body_required' });
    if (body.length > 4000) return res.status(400).json({ error: 'body_too_long (4000 char max)' });

    const { data, error } = await supabase.from('letter_copy_overrides')
      .upsert({
        community_id, stage, block_key, body: body.trim(),
        updated_at: new Date().toISOString(),
        updated_by_name: user_name || null,
      }, { onConflict: 'community_id,stage,block_key' })
      .select('*').single();
    if (error) throw error;
    res.json({ ok: true, override: data });
  } catch (err) {
    console.error('[enforcement.letter-copy.put] failed:', err);
    res.status(500).json({ error: safeErrorMessage(err), detail: err.message });
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/enforcement/letter-copy — revert a block to default
// Body: { community_id, stage, block_key }
// ---------------------------------------------------------------------------
router.delete('/letter-copy', express.json(), async (req, res) => {
  try {
    const { community_id, stage, block_key } = req.body || {};
    const { isValidStage, isValidBlock } = require('../lib/enforcement/letter_copy');
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    if (!isValidStage(stage)) return res.status(400).json({ error: 'invalid stage' });
    if (!isValidBlock(block_key)) return res.status(400).json({ error: 'invalid block_key' });

    const { error } = await supabase.from('letter_copy_overrides')
      .delete()
      .eq('community_id', community_id)
      .eq('stage', stage)
      .eq('block_key', block_key);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('[enforcement.letter-copy.delete] failed:', err);
    res.status(500).json({ error: safeErrorMessage(err), detail: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/backfill-authority-citations
// One-click exercise: walks every community, semantic-searches its CC&Rs for
// the enforcement-authority article, stamps the result on
// communities.enforcement_authority_citation. Skips communities that already
// have a value unless ?overwrite=1 is passed.
//
// Returns a per-community report so the operator can see what got populated,
// what fell back to generic, and what needs manual entry.
//
// Latency: ~5-15 seconds per community (one embedding + one substrate query +
// one Claude extraction). Serial processing keeps it simple. Express default
// timeout is 2 min — at 7 communities × 15s = ~2 min, we may need to bump.
// ---------------------------------------------------------------------------
router.post('/backfill-authority-citations', express.json(), async (req, res) => {
  // Extend timeout to 10 minutes for batch processing
  if (req.setTimeout) req.setTimeout(600000);
  if (res.setTimeout) res.setTimeout(600000);

  try {
    const overwrite = String(req.query.overwrite || req.body?.overwrite || '') === '1';
    const onlyCommunityId = req.body?.community_id || null;

    let q = supabase.from('communities')
      .select('id, name, enforcement_authority_citation')
      .order('name', { ascending: true });
    if (onlyCommunityId) q = q.eq('id', onlyCommunityId);
    const { data: comms, error } = await q;
    if (error) throw error;

    const { lookupEnforcementAuthority } = require('../lib/enforcement/governing_doc_lookup');
    const results = [];

    for (const c of (comms || [])) {
      // Skip already-set unless explicitly overwriting
      if (c.enforcement_authority_citation && !overwrite) {
        results.push({
          community_id: c.id,
          community_name: c.name,
          status: 'already_set',
          citation: c.enforcement_authority_citation,
        });
        continue;
      }
      try {
        const lookup = await lookupEnforcementAuthority({ communityId: c.id });
        if (lookup && lookup.reference) {
          // Update community with the found citation
          const { error: updErr } = await supabase
            .from('communities')
            .update({ enforcement_authority_citation: lookup.reference })
            .eq('id', c.id);
          if (updErr) throw updErr;
          results.push({
            community_id: c.id,
            community_name: c.name,
            status: 'updated',
            citation: lookup.reference,
            confidence: lookup.confidence,
            document_title: lookup.document_title,
            quote: lookup.quote,
            previous_value: c.enforcement_authority_citation || null,
          });
        } else {
          results.push({
            community_id: c.id,
            community_name: c.name,
            status: 'not_found',
            note: 'No enforcement article found in substrate. Falls back to generic Authority Statement.',
          });
        }
      } catch (e) {
        results.push({
          community_id: c.id,
          community_name: c.name,
          status: 'error',
          error: e.message,
        });
      }
    }

    const counts = results.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});

    res.json({
      processed: results.length,
      counts,
      results,
    });
  } catch (err) {
    console.error('[enforcement.backfill-authority-citations]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/vantaca-history-status
// Returns per-community count of vantaca_import-sourced violations so the
// operator can see at a glance which communities have historical priors
// loaded (needed for accurate Courtesy 2 / certified §209 escalation).
// ---------------------------------------------------------------------------
router.get('/vantaca-history-status', async (req, res) => {
  try {
    const { data: comms, error: cErr } = await supabase
      .from('communities')
      .select('id, name')
      .order('name', { ascending: true });
    if (cErr) throw cErr;
    const ids = (comms || []).map(c => c.id);
    if (ids.length === 0) return res.json({ communities: [] });

    // Count vantaca_import violations per community
    const { data: rows, error: vErr } = await supabase
      .from('violations')
      .select('community_id, opened_at, resolved_at')
      .eq('source', 'vantaca_import')
      .in('community_id', ids);
    if (vErr) throw vErr;

    const stats = new Map();
    for (const v of (rows || [])) {
      if (!stats.has(v.community_id)) {
        stats.set(v.community_id, { total: 0, last_opened_at: null, unresolved: 0 });
      }
      const s = stats.get(v.community_id);
      s.total += 1;
      if (!v.resolved_at) s.unresolved += 1;
      if (v.opened_at && (!s.last_opened_at || v.opened_at > s.last_opened_at)) {
        s.last_opened_at = v.opened_at;
      }
    }

    const out = (comms || []).map(c => {
      const s = stats.get(c.id) || { total: 0, last_opened_at: null, unresolved: 0 };
      return {
        community_id: c.id,
        community_name: c.name,
        imported_count: s.total,
        unresolved_count: s.unresolved,
        last_imported_opened_at: s.last_opened_at,
        has_history: s.total > 0,
      };
    });
    res.json({ communities: out });
  } catch (err) {
    console.error('[enforcement.vantaca-history-status]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/sample-letter
// ---------------------------------------------------------------------------
// Renders a SAMPLE violation letter PDF using realistic mock data so an
// operator (Ed) can see what each of the 4 stage variants actually looks like
// without having to dig through real violations. Pulls live community letter
// config (sender name, cure days, fees, pay-to) so changes to the Community
// Profile letter settings show up immediately in the sample.
//
// Query params:
//   stage         — 'courtesy_1' | 'courtesy_2' | 'certified_209' | 'fine_assessed'
//   community_id  — optional; if omitted, uses the first community in the portfolio
//   multi         — '1' to render a bundle with 2 mock violations; default single
//
// Returns: application/pdf streamed inline (so browsers preview, not download)
// ---------------------------------------------------------------------------
router.get('/sample-letter', async (req, res) => {
  try {
    const stage = String(req.query.stage || 'courtesy_1');
    const validStages = ['courtesy_1', 'courtesy_2', 'certified_209', 'fine_assessed'];
    if (!validStages.includes(stage)) {
      return res.status(400).json({ error: `invalid stage; must be one of ${validStages.join(', ')}` });
    }
    const isMulti = String(req.query.multi || '') === '1';

    // Pull community letter config — use requested community_id, else first one
    let community;
    if (req.query.community_id) {
      const { data } = await supabase.from('communities')
        .select('id, name, legal_name, letter_sender_name, letter_sender_title, letter_fee_courtesy_1_cents, letter_fee_courtesy_2_cents, letter_fee_certified_209_cents, letter_fee_fine_assessed_cents, letter_cure_days_courtesy_1, letter_cure_days_courtesy_2, letter_cure_days_certified_209, letter_payment_url, letter_pay_to_name, letter_pay_to_address, enforcement_authority_citation')
        .eq('id', req.query.community_id).maybeSingle();
      community = data;
    }
    if (!community) {
      const { data } = await supabase.from('communities')
        .select('id, name, legal_name, letter_sender_name, letter_sender_title, letter_fee_courtesy_1_cents, letter_fee_courtesy_2_cents, letter_fee_certified_209_cents, letter_fee_fine_assessed_cents, letter_cure_days_courtesy_1, letter_cure_days_courtesy_2, letter_cure_days_certified_209, letter_payment_url, letter_pay_to_name, letter_pay_to_address, enforcement_authority_citation')
        .order('name', { ascending: true }).limit(1).maybeSingle();
      community = data;
    }
    if (!community) {
      return res.status(400).json({ error: 'no communities found — add one first' });
    }

    // Mock property + owner (clearly fake address so this is never confused
    // with a real notice)
    const sampleProperty = {
      street_address: '1234 Sample Lane',
      unit: null,
      city: 'Katy',
      state: 'TX',
      zip: '77450',
      lot_number: 'L-12, B-3',
    };
    const sampleOwner = {
      full_name: 'Sample Homeowner',
      mailing_address: '1234 Sample Lane, Katy, TX 77450',
    };

    // Mock violation(s) — realistic categories from Bedrock's existing taxonomy
    const baseViolation = {
      violation_id: '00000000-0000-0000-0000-a7f400000b20', // mock id → case ref V-A7F4-20
      category_label: 'Lawn / Landscaping Maintenance',
      ai_description: 'Front lawn shows extensive overgrowth with grass exceeding the community standard. Several brown patches indicate irrigation or weed-control gaps.',
      observation_captured_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
      governing_doc: {
        reference: 'Article 7, Section 7.3',
        section_title: 'Maintenance of Lots',
        quote: 'Each Owner shall keep the Lot, including all landscaping and improvements thereon, in a clean and well-maintained condition...',
        page: 14,
      },
      prior_notices: stage === 'courtesy_2' || stage === 'certified_209' || stage === 'fine_assessed'
        ? [{ date: new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString(), stage: 'courtesy_1', delivery_method: 'first_class' }]
        : [],
      close_up_photo_buffer: null, // no photo in sample — render proceeds without
      fine_amount: stage === 'fine_assessed' ? 75 : null,
    };

    const secondMock = {
      violation_id: '00000000-0000-0000-0000-3c9000000d10', // mock id → case ref V-3C90-10
      category_label: 'Trash / Bulk Items',
      ai_description: 'Bulk trash items (mattress, broken furniture) staged at curb outside the designated pickup window.',
      observation_captured_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
      governing_doc: {
        reference: 'Article 8, Section 8.2',
        section_title: 'Trash and Refuse',
        quote: 'No trash, garbage, or other waste material shall be kept or stored upon any Lot except in sanitary containers...',
        page: 17,
      },
      prior_notices: [],
      close_up_photo_buffer: null,
      fine_amount: null,
    };

    const violationsArr = isMulti ? [baseViolation, secondMock] : [baseViolation];

    const { renderViolationLetterBundlePdf } = require('../lib/enforcement/violation_letter');
    const { loadOverrides } = require('../lib/enforcement/letter_copy');

    // Pull per-community copy overrides so the sample reflects exactly what
    // a real letter would render. Falls back silently to defaults if the
    // table doesn't exist yet (migration 178 not applied).
    const copyOverrides = await loadOverrides(supabase, community.id, stage);

    const pdfBuffer = await renderViolationLetterBundlePdf({
      property: sampleProperty,
      owner: sampleOwner,
      community,
      stage,
      letter_date: new Date(),
      wide_photo_buffer: null,
      violations: violationsArr,
      copy_overrides: copyOverrides,
      options: {
        sender_name:  community.letter_sender_name,
        sender_title: community.letter_sender_title,
        certified_tracking_number: stage === 'certified_209' || stage === 'fine_assessed'
          ? '9405 5118 9956 1234 5678 90'
          : null,
      },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="sample-${stage}.pdf"`);
    res.setHeader('Cache-Control', 'no-store'); // always show latest config
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[enforcement.sample-letter] failed:', err);
    res.status(500).json({ error: safeErrorMessage(err), detail: err.message });
  }
});

// ===========================================================================
// CERTIFIED MAIL — Lob.com integration
// ---------------------------------------------------------------------------
// Bedrock never touches the physical certified letter. The flow:
//   1. Operator approves a certified letter via Drafts queue (existing)
//   2. Mail Queue surfaces it with a "Send via Lob" button
//   3. POST /mail/send-via-lob takes the interaction id(s) → calls Lob API
//      → Lob prints, mails, generates tracking number
//   4. trustEd stamps tracking_number + provider_letter_id on the
//      letter_mail_pieces row + the parent interaction
//   5. Lob webhooks fire as USPS scans (in_transit → delivered)
//   6. POST /mail/lob-webhook updates status + captures signature image
//
// Fallback path (provider='manual'):
//   POST /mail/log-manual-tracking — operator pastes a tracking number from
//   a Pitney/USPS-direct send. Same downstream UI works.
// ===========================================================================

router.post('/mail/send-via-lob', express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const { interaction_ids } = req.body || {};
    if (!Array.isArray(interaction_ids) || interaction_ids.length === 0) {
      return res.status(400).json({ error: 'interaction_ids array required' });
    }
    if (!process.env.LOB_API_KEY) {
      return res.status(400).json({
        error: 'LOB_API_KEY not configured on this environment',
        hint: 'Add LOB_API_KEY to Render env vars. Use a test_xxx key for sandbox or live_xxx for production.',
      });
    }

    const { createCertifiedLetter } = require('../lib/mail/lob_provider');
    const isTestKey = String(process.env.LOB_API_KEY).startsWith('test_');

    // Pull interactions + violation + property + community + letter PDF storage path
    const { data: interactions, error: iErr } = await supabase
      .from('interactions')
      .select('id, violation_id, community_id, property_id, type, subject, attachments, status, bundle_id, delivery_method')
      .in('id', interaction_ids);
    if (iErr) throw iErr;
    if (!interactions || interactions.length === 0) {
      return res.status(404).json({ error: 'no interactions found' });
    }

    const results = [];
    const { letterStageOf, deliveryMismatch } = require('../lib/enforcement/letter_stage');
    for (const inter of interactions) {
      try {
        // A certified-stage letter never goes out first class (Ed 2026-10-23).
        if (deliveryMismatch(inter, inter.delivery_method)) {
          results.push({ interaction_id: inter.id, status: 'error', error: `this is a ${letterStageOf(inter)} letter and must go by certified mail, not ${inter.delivery_method || 'unset'}; not sent` });
          continue;
        }
        // Pull supporting data — property + community + sender
        const [propRes, commRes] = await Promise.all([
          supabase.from('v_current_property_owners')
            .select('property_id, street_address, unit, city, state, zip, owner_name, owner_mailing_address, owner_mailing_street, owner_mailing_city, owner_mailing_state, owner_mailing_zip')
            .eq('property_id', inter.property_id).maybeSingle(),
          supabase.from('communities')
            .select('id, name, legal_name')
            .eq('id', inter.community_id).maybeSingle(),
        ]);
        const prop = propRes.data;
        const community = commRes.data;
        if (!prop || !community) {
          results.push({ interaction_id: inter.id, status: 'error', error: 'property or community missing' });
          continue;
        }

        // Resolve PDF path from interaction.attachments (already populated when the letter was drafted)
        const att = Array.isArray(inter.attachments) ? inter.attachments : [];
        const letterAtt = att.find(a => a && (a.kind === 'letter_pdf' || a.kind === 'violation_letter' || a.type === 'application/pdf'));
        const storagePath = letterAtt && (letterAtt.storage_path || letterAtt.path);
        if (!storagePath) {
          results.push({ interaction_id: inter.id, status: 'error', error: 'letter PDF storage path missing from interaction.attachments' });
          continue;
        }
        // Download PDF from Supabase storage
        const { data: pdfBlob, error: dlErr } = await supabase.storage
          .from('violation-letters')
          .download(storagePath);
        if (dlErr || !pdfBlob) {
          results.push({ interaction_id: inter.id, status: 'error', error: `PDF download failed: ${dlErr && dlErr.message}` });
          continue;
        }
        const pdfBuffer = Buffer.from(await pdfBlob.arrayBuffer());

        // Recipient = the owner's current mailing address (one resolver, mig 549).
        // The property address is used only when NO mailing address is on file;
        // a mailing address that can't be split into street/city/state/ZIP is
        // refused, never silently replaced by the lot address.
        const _mail = mailingAddressOf(prop, prop);
        const recipient = {
          address_line1: _mail.source === 'contact_text' ? _mail.street : _mail.lines[0],
          city: _mail.city, state: _mail.state || 'TX', zip: _mail.zip,
        };
        if (!recipient.address_line1 || !recipient.city || !recipient.zip || _mail.country !== 'US') {
          results.push({ interaction_id: inter.id, status: 'error', error: 'the mailing address on file is not a complete US street / city / state / ZIP; update it in Homeowner 360 (Edit mailing address) and resend' });
          continue;
        }
        recipient.name = prop.owner_name || 'Property Owner';

        // Sender = Bedrock as managing agent. This becomes the printed
        // RETURN ADDRESS on the Lob envelope — undeliverable pieces come
        // back here (matches the pre-printed envelopes Bedrock uses for
        // manual mailings today). The letter content already establishes
        // that Bedrock is acting on behalf of [HOA Name] so homeowners
        // know the underlying principal.
        //
        // BRAND.service stores the address pre-split for letter footers:
        //   address              -> "1601 Industrial Blvd, Ste 2880"
        //   addressCityStateZip  -> "Sugar Land, TX 77478"
        // We parse the city/state/zip portion for Lob's structured fields.
        const { BRAND } = require('../lib/enforcement/brand_proxy');
        const _csz = String(BRAND.service.addressCityStateZip || '');
        const _cszMatch = _csz.match(/^(.+?),\s*([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\s*$/);
        const sender = {
          name: BRAND.service.legal,                              // "Bedrock Association Management, LLC"
          address_line1: BRAND.service.address,                   // "1601 Industrial Blvd, Ste 2880"
          city: _cszMatch ? _cszMatch[1].trim() : 'Sugar Land',
          state: _cszMatch ? _cszMatch[2] : 'TX',
          zip: _cszMatch ? _cszMatch[3] : '77478',
        };

        // Derive mail type from the interaction's delivery_method. Certified
        // gets the §209-grade label + return receipt; first-class is the
        // courtesy-letter path (no tracking, faster turnaround).
        const isCertifiedSend = (inter.delivery_method === 'certified_mail');
        const lobMailType = isCertifiedSend ? 'usps_certified' : 'usps_first_class';

        // Submit to Lob
        const lobResult = await createCertifiedLetter({
          pdfBuffer,
          recipient,
          sender,
          options: {
            description: `Bedrock ${inter.type} for ${community.name} · ${prop.street_address}`,
            mail_type: lobMailType,
          },
        });

        // Upsert letter_mail_pieces row
        const { data: piece, error: upErr } = await supabase.from('letter_mail_pieces')
          .upsert({
            interaction_id:     inter.id,
            community_id:       inter.community_id,
            property_id:        inter.property_id,
            violation_id:       inter.violation_id,
            bundle_id:          inter.bundle_id,
            stage_at_send:      letterStageOf(inter), // the letter's actual stage, not its type
            letter_pdf_storage_path: storagePath,
            recipient_name:     recipient.name,
            recipient_address_line1: recipient.address_line1,
            recipient_address_line2: recipient.address_line2 || null,
            recipient_city:     recipient.city,
            recipient_state:    recipient.state,
            recipient_zip:      recipient.zip,
            delivery_method:    isCertifiedSend ? 'certified_return_receipt' : 'first_class',
            return_receipt_requested: isCertifiedSend,
            provider:           'lob',
            provider_letter_id: lobResult.id,
            provider_test_mode: lobResult.is_test_mode,
            tracking_number:    lobResult.tracking_number,
            status:             'submitted',
            submitted_at:       new Date().toISOString(),
            total_cost_cents:   lobResult.price_cents,
            provider_response_payload: lobResult.raw,
            events: [{
              ts: new Date().toISOString(),
              type: 'submitted_to_lob',
              note: `Lob letter id ${lobResult.id}, mail_type ${lobMailType}, tracking ${lobResult.tracking_number || '(first-class, no tracking)'}`,
            }],
          }, { onConflict: 'interaction_id' })
          .select('*').single();
        if (upErr) throw upErr;

        // Mirror tracking number onto the interaction for legacy queries
        await supabase.from('interactions')
          .update({
            certified_tracking_number: lobResult.tracking_number,
            status: 'sent',
            sent_at: new Date().toISOString(),
          })
          .eq('id', inter.id);

        results.push({
          interaction_id: inter.id,
          status: 'submitted',
          provider: 'lob',
          provider_letter_id: lobResult.id,
          tracking_number: lobResult.tracking_number,
          expected_delivery_date: lobResult.expected_delivery_date,
          is_test_mode: lobResult.is_test_mode,
          piece_id: piece && piece.id,
        });
      } catch (e) {
        console.error('[mail.send-via-lob] interaction', inter.id, 'failed:', e.message);
        results.push({ interaction_id: inter.id, status: 'error', error: e.message });
      }
    }

    const counts = results.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {});
    res.json({
      submitted_count: counts.submitted || 0,
      error_count: counts.error || 0,
      is_test_mode: isTestKey,
      results,
    });
  } catch (err) {
    console.error('[mail.send-via-lob]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/mail/lob-webhook
// Lob fires this on every status change. We verify signature, look up the
// mail piece by provider_letter_id, append to events log, update status.
// ---------------------------------------------------------------------------
router.post('/mail/lob-webhook', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
  try {
    const rawBody = req.body && req.body.toString ? req.body.toString('utf8') : '';
    const signature = req.headers['lob-signature'] || req.headers['Lob-Signature'];
    const timestamp = req.headers['lob-signature-timestamp'] || req.headers['Lob-Signature-Timestamp'];

    const { verifyWebhookSignature, mapLobEventToStatus } = require('../lib/mail/lob_provider');
    if (!verifyWebhookSignature(rawBody, signature, timestamp)) {
      return res.status(401).json({ error: 'invalid_signature' });
    }

    let evt;
    try { evt = JSON.parse(rawBody); } catch (_) { return res.status(400).json({ error: 'invalid_json' }); }

    const eventType = evt.event_type && (evt.event_type.id || evt.event_type);
    const lobLetterId = evt.body && evt.body.id;
    if (!lobLetterId) return res.status(200).json({ ok: true, note: 'no letter id, ignored' });

    // Find the piece
    const { data: piece, error } = await supabase.from('letter_mail_pieces')
      .select('*').eq('provider', 'lob').eq('provider_letter_id', lobLetterId).maybeSingle();
    if (error) throw error;
    if (!piece) {
      console.warn(`[mail.lob-webhook] no piece found for Lob letter ${lobLetterId} — ignored`);
      return res.status(200).json({ ok: true, note: 'no matching piece' });
    }

    // Compute new status
    const newStatus = mapLobEventToStatus(eventType);
    const now = new Date().toISOString();
    const timestamps = {};
    if (newStatus === 'submitted')        timestamps.submitted_at        = piece.submitted_at || now;
    if (newStatus === 'in_transit')       timestamps.in_transit_at       = piece.in_transit_at || now;
    if (newStatus === 'out_for_delivery') timestamps.out_for_delivery_at = piece.out_for_delivery_at || now;
    if (newStatus === 'delivered')        timestamps.delivered_at        = piece.delivered_at || now;
    if (newStatus === 'returned_to_sender') timestamps.returned_at = piece.returned_at || now;
    if (newStatus === 'failed_to_send')   timestamps.refused_at = piece.refused_at || now;

    // Signature capture — Lob passes signature_image_url on delivery events
    const sigUrl = evt.body && (evt.body.signature_image_url || (evt.body.return_receipt_data && evt.body.return_receipt_data.signature_image_url));
    const sigName = evt.body && (evt.body.signed_by || (evt.body.return_receipt_data && evt.body.return_receipt_data.signed_by));

    // Append to events log
    const newEvent = {
      ts: now,
      type: eventType,
      lob_event_id: evt.id || null,
      summary: (evt.body && evt.body.tracking_events && evt.body.tracking_events[0]) || null,
    };
    const existingEvents = Array.isArray(piece.events) ? piece.events : [];
    const events = [...existingEvents, newEvent].slice(-50);  // cap at 50 events to bound JSONB growth

    const patch = {
      ...timestamps,
      events,
      provider_response_payload: evt.body || null,
    };
    if (newStatus) patch.status = newStatus;
    if (sigUrl)    patch.signature_image_url = sigUrl;
    if (sigName)   patch.signed_by_name = sigName;

    const { error: upErr } = await supabase.from('letter_mail_pieces')
      .update(patch).eq('id', piece.id);
    if (upErr) throw upErr;

    res.status(200).json({ ok: true, status: newStatus, piece_id: piece.id });
  } catch (err) {
    console.error('[mail.lob-webhook]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/mail/log-manual-tracking
// Fallback for non-Lob sends (Pitney, USPS direct, hand-stamped). Operator
// pastes tracking number — same downstream UI works.
// ---------------------------------------------------------------------------
router.post('/mail/log-manual-tracking', express.json(), async (req, res) => {
  try {
    const { interaction_id, tracking_number, provider, delivery_method, mailed_at, postage_cents, correction_reason } = req.body || {};
    if (!interaction_id) return res.status(400).json({ error: 'interaction_id_required' });
    if (!tracking_number) return res.status(400).json({ error: 'tracking_number_required' });

    const { data: inter } = await supabase.from('interactions')
      .select('id, community_id, property_id, violation_id, type, subject, bundle_id')
      .eq('id', interaction_id).maybeSingle();
    if (!inter) return res.status(404).json({ error: 'interaction_not_found' });
    const { letterStageOf, deliveryMismatch } = require('../lib/enforcement/letter_stage');
    const _method = delivery_method || 'certified_mail';
    if (deliveryMismatch(inter, _method === 'first_class' ? 'first_class_mail' : _method) && !String(correction_reason || '').trim()) {
      return res.status(400).json({ error: 'correction_reason_required', detail: `This is a ${letterStageOf(inter)} letter, which must go by certified mail.` });
    }

    const { data: piece, error } = await supabase.from('letter_mail_pieces')
      .upsert({
        interaction_id:     inter.id,
        community_id:       inter.community_id,
        property_id:        inter.property_id,
        violation_id:       inter.violation_id,
        bundle_id:          inter.bundle_id,
        stage_at_send:      letterStageOf(inter), // the letter's actual stage, not its type
        provider:           provider || 'manual',
        tracking_number,
        delivery_method:    delivery_method || 'certified_mail',
        return_receipt_requested: (delivery_method || 'certified_mail').includes('certified'),
        status:             'submitted',
        submitted_at:       mailed_at || new Date().toISOString(),
        mailed_at:          mailed_at || new Date().toISOString(),
        postage_cents:      postage_cents || null,
        events: [{ ts: new Date().toISOString(), type: 'manual_tracking_logged', tracking_number }],
      }, { onConflict: 'interaction_id' })
      .select('*').single();
    if (error) throw error;

    await supabase.from('interactions')
      .update({ certified_tracking_number: tracking_number, sent_at: mailed_at || new Date().toISOString() })
      .eq('id', inter.id);

    res.json({ ok: true, piece });
  } catch (err) {
    console.error('[mail.log-manual-tracking]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/mail/pieces?community_id=&status=&limit=
// List mail pieces with status filter — drives the Mail Queue UI.
// ---------------------------------------------------------------------------
router.get('/mail/pieces', async (req, res) => {
  try {
    const limit = Math.min(500, Number(req.query.limit) || 100);
    let q = supabase.from('letter_mail_pieces')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (req.query.community_id) q = q.eq('community_id', req.query.community_id);
    if (req.query.status) q = q.eq('status', req.query.status);
    const { data, error } = await q;
    if (error) throw error;
    res.json({ pieces: data || [] });
  } catch (err) {
    console.error('[mail.pieces]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// CATEGORY ALIASES — Vantaca-vs-trustEd category equivalence
// ============================================================================

// GET /api/enforcement/category-aliases?status=
// Returns alias rows hydrated with category labels (server-side joined to
// avoid PostgREST embed-by-FK-constraint syntax which varies by version).
// Used by the admin UI.
router.get('/category-aliases', async (req, res) => {
  try {
    const statusFilter = req.query.status || null;
    let q = supabase
      .from('enforcement_category_aliases')
      .select('id, status, reasoning, ai_confidence, ai_model, created_at, reviewed_at, alias_category_id, canonical_category_id')
      .order('created_at', { ascending: false });
    if (statusFilter) q = q.eq('status', statusFilter);
    const { data: rows, error } = await q;
    if (error) return res.status(500).json({ error: error.message });

    const catIds = [...new Set((rows || []).flatMap((r) => [r.alias_category_id, r.canonical_category_id]).filter(Boolean))];
    let catById = new Map();
    if (catIds.length > 0) {
      const { data: cats } = await supabase
        .from('enforcement_categories')
        .select('id, slug, label, description')
        .in('id', catIds);
      catById = new Map((cats || []).map((c) => [c.id, c]));
    }
    const hydrated = (rows || []).map((r) => ({
      ...r,
      alias_category:     catById.get(r.alias_category_id) || null,
      canonical_category: catById.get(r.canonical_category_id) || null,
    }));
    res.json({ aliases: hydrated });
  } catch (err) {
    console.error('[category-aliases.get]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/enforcement/category-aliases/ai-suggest
// Body: { force?: bool }  — when force=true, re-suggest even for categories
// that already have a pending or confirmed mapping. Default false (only
// suggest for categories with no mapping at all).
//
// Strategy: pull every enforcement_categories row. For each non-canonical
// category (slug not in the 21 standard seed), ask Claude to map it to one
// of the standard 21 or mark as truly distinct. Insert ai_suggested rows
// for any non-null mapping. Operator confirms each via /:id/confirm.
// Reusable category-alias detector — called by the endpoint below AND the
// daily 'category_alias_detect' scheduler job, so equivalences (Vantaca
// "Fences" ≡ trustEd "fence_damage", etc.) are DETECTED automatically, not
// only when a human clicks a button. Inserts ai_suggested rows; a human still
// confirms each via /:id/confirm (confirmation is what gates the engine math).
// Returns a summary object; throws on hard failure.
async function detectCategoryAliases({ force = false } = {}) {

    // The 21 standard categories from migration 050 — these are the
    // canonical destinations the AI can map TO.
    const STANDARD_SLUGS = new Set([
      'tree_overgrowth','tree_dead_dying','mildew_mold_visible','lawn_height',
      'lawn_dead_patches','weeds','landscaping_overgrown','paint_peeling',
      'siding_damage','roof_damage','fence_damage','fence_unauthorized',
      'vehicle_inoperable','vehicle_commercial','vehicle_rv','trash_visible',
      'holiday_decorations_late','mailbox_damage','unauthorized_modification',
      'parking_violation','pet_violation',
    ]);

    const { data: allCats } = await supabase
      .from('enforcement_categories')
      .select('id, slug, label, description')
      .order('display_order');
    if (!allCats || allCats.length === 0) {
      return { suggested: 0, skipped: 0, message: 'No categories found.' };
    }

    const canonicalCats = allCats.filter((c) => STANDARD_SLUGS.has(c.slug));
    const nonCanonicalCats = allCats.filter((c) => !STANDARD_SLUGS.has(c.slug));
    if (nonCanonicalCats.length === 0) {
      return { suggested: 0, skipped: 0, message: 'No non-standard categories to map.' };
    }

    // Skip categories that already have a mapping unless force=true
    let toMap = nonCanonicalCats;
    if (!force) {
      const { data: existing } = await supabase
        .from('enforcement_category_aliases')
        .select('alias_category_id')
        .in('status', ['ai_suggested', 'confirmed']);
      const existingSet = new Set((existing || []).map((r) => r.alias_category_id));
      toMap = nonCanonicalCats.filter((c) => !existingSet.has(c.id));
    }

    if (toMap.length === 0) {
      return { suggested: 0, skipped: nonCanonicalCats.length, message: 'All non-standard categories already have mappings. Use force=true to re-suggest.' };
    }

    const canonicalDescriptions = canonicalCats
      .map((c) => `- ${c.slug}: ${c.label} — ${c.description || '(no description)'}`)
      .join('\n');

    const Anthropic = require('../lib/ai/anthropic');
    const client = new Anthropic.default({ apiKey: process.env.ANTHROPIC_API_KEY });

    // Batch the categories. A single call truncates past ~30 categories
    // (max_tokens) and returns an unclosed JSON array; chunking keeps every
    // response whole. A bad chunk is skipped, not fatal — important for the
    // unattended scheduled run.
    const BATCH = 20;
    const suggestions = [];
    let aliasModel = null; // executed model, for the provenance label below
    for (let start = 0; start < toMap.length; start += BATCH) {
      const chunk = toMap.slice(start, start + BATCH);
      const toMapJson = chunk.map((c) => ({ id: c.id, slug: c.slug, label: c.label, description: c.description || null }));
      const prompt = `You are mapping non-standard HOA violation categories to their semantic equivalents from a canonical list of 21 standard categories.

CANONICAL STANDARD CATEGORIES:
${canonicalDescriptions}

NON-STANDARD CATEGORIES TO MAP (likely imported from Vantaca or operator-added):
${JSON.stringify(toMapJson, null, 2)}

For each non-standard category, decide if it is semantically equivalent to one of the canonical categories. Consider:
- "Sod yard" → lawn_dead_patches (same real-world thing, just different label)
- "Failure to maintain flowerbeds" → landscaping_overgrown
- "Trim trees front yard" → tree_overgrowth
- "Mildew on right side" → mildew_mold_visible
- "Storage Of Unapproved Items" → likely distinct (storage isn't covered by the 21)
- "Portable Basketball Goal" → likely distinct (or could map to unauthorized_modification)

Return a JSON array, one entry per non-standard category. Each entry:
{
  "id": "<the input id>",
  "canonical_slug": "<the slug from CANONICAL list>" OR null if truly distinct,
  "confidence": <number between 0 and 1>,
  "reasoning": "<one short sentence explaining the mapping or why it is distinct>"
}

Return ONLY the JSON array, no preamble.`;

      const completion = await client.messages.create({
        model: aiRoute('drv.category_aliases'),
        max_tokens: 4000,
        messages: [{ role: 'user', content: prompt }],
      });
      aliasModel = completion.model;
      let text = (completion.content && completion.content[0] && completion.content[0].text) || '';
      text = text.replace(/```json\s*/gi, '').replace(/```/g, ''); // strip code fences
      const match = text.match(/\[[\s\S]*\]/);
      if (!match) {
        console.error('[category-aliases.detect] unparseable chunk response:', text.slice(0, 300));
        continue;
      }
      try {
        const parsed = JSON.parse(match[0]);
        if (Array.isArray(parsed)) suggestions.push(...parsed);
      } catch (e) {
        console.warn('[category-aliases.detect] chunk JSON parse failed:', e.message);
      }
    }

    const slugToId = new Map(canonicalCats.map((c) => [c.slug, c.id]));
    let inserted = 0;
    const written = [];
    for (const s of (suggestions || [])) {
      if (!s.canonical_slug) continue;
      const canonicalId = slugToId.get(s.canonical_slug);
      if (!canonicalId) {
        console.warn('[category-aliases.ai-suggest] AI returned unknown canonical slug:', s.canonical_slug);
        continue;
      }
      const { error: insErr } = await supabase
        .from('enforcement_category_aliases')
        .insert({
          alias_category_id:     s.id,
          canonical_category_id: canonicalId,
          status:                'ai_suggested',
          reasoning:             s.reasoning || null,
          ai_confidence:         (typeof s.confidence === 'number') ? Math.max(0, Math.min(1, s.confidence)) : null,
          ai_model:              aiExecuted({ model: aliasModel }, 'drv.category_aliases'),
        });
      if (insErr) {
        // Probably the uq_active_alias constraint — already has a pending or
        // confirmed alias. Skip silently unless force=true (in which case we
        // could update; for now we skip and surface the count).
        console.warn('[category-aliases.ai-suggest] insert skipped for alias', s.id, ':', insErr.message);
        continue;
      }
      inserted++;
      written.push({
        alias_id: s.id,
        canonical_id: canonicalId,
        canonical_slug: s.canonical_slug,
        confidence: s.confidence,
        reasoning: s.reasoning,
      });
    }

    return {
      suggested: inserted,
      considered: toMap.length,
      distinct_categories_returned_null: suggestions.filter((s) => !s.canonical_slug).length,
      written,
    };
}

router.post('/category-aliases/ai-suggest', express.json(), async (req, res) => {
  try {
    const summary = await detectCategoryAliases({ force: !!(req.body && req.body.force) });
    res.json(summary);
  } catch (err) {
    console.error('[category-aliases.ai-suggest]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// Reconcile violations that are ALREADY open under categories a freshly-confirmed
// alias just unified. Confirming the alias fixes future observations; this fixes
// the cases sitting open right now (e.g. trustEd "Trash bins visible" + Vantaca
// "Trash Cans/Recycling Containers" both open as separate Courtesy 1 on the same
// property). Per-property merge rule:
//   - If any open row in the unified group is certified_209/fine_assessed, KEEP
//     that one and fold the rest in (never lose the higher stage / certified clock).
//   - Otherwise (all courtesy), keep the newest (native preferred) and escalate it
//     to Courtesy 2 when there are 2+ distinct observation DAYS (a re-observation
//     after a prior notice), else leave at Courtesy 1. Caps auto-escalation at
//     Courtesy 2 — crossing into certified §209 stays a deliberate human Advance.
// Folded rows are voided with an audit note; nothing is mailed (letters still
// route through the Drafts review). Returns { merged_groups, voided }.
async function _reconcileAliasedOpenViolations(canonicalCategoryId) {
  const groupIds = await expandCategoryToAliases(canonicalCategoryId);
  if (!groupIds || groupIds.length < 2) return { merged_groups: 0, voided: 0 };

  // Page through every OPEN violation in the unified category group.
  let open = [];
  for (let from = 0; ; from += 1000) {
    const { data } = await supabase.from('violations')
      .select('id, property_id, community_id, current_stage, opened_at, source, primary_category_id')
      .in('primary_category_id', groupIds)
      .is('resolved_at', null)
      .not('current_stage', 'in', '(cured,closed,voided)')
      .range(from, from + 999);
    if (!data || !data.length) break;
    open = open.concat(data);
    if (data.length < 1000) break;
  }

  const byProp = new Map();
  for (const v of open) {
    if (!byProp.has(v.property_id)) byProp.set(v.property_id, []);
    byProp.get(v.property_id).push(v);
  }

  let mergedGroups = 0, voided = 0;
  for (const [propId, vios] of byProp) {
    if (vios.length < 2) continue;
    // Survivor: highest stage, then newest, then native over import.
    vios.sort((a, b) => {
      const sr = (_STAGE_RANK[b.current_stage] || 0) - (_STAGE_RANK[a.current_stage] || 0);
      if (sr) return sr;
      const dt = new Date(b.opened_at || 0) - new Date(a.opened_at || 0);
      if (dt) return dt;
      return (a.source === 'trustEd_native' ? -1 : 0) - (b.source === 'trustEd_native' ? -1 : 0);
    });
    const survivor = vios[0];
    const losers = vios.slice(1);
    const anyCert = vios.some((v) => ['certified_209', 'fine_assessed'].includes(v.current_stage));
    const distinctDays = new Set(vios.map((v) => (v.opened_at || '').slice(0, 10))).size;
    let newStage = survivor.current_stage;
    if (!anyCert) newStage = distinctDays >= 2 ? 'courtesy_2' : 'courtesy_1';

    const now = new Date().toISOString();
    for (const l of losers) {
      const { error } = await supabase.from('violations').update({
        current_stage: 'voided', resolved_via: 'voided', resolved_at: now,
        resolved_notes: `Folded into ${survivor.id} — same real-world issue under a confirmed category alias. Was ${l.current_stage} (${l.source}).`,
      }).eq('id', l.id).is('resolved_at', null);
      if (!error) { voided++; await _rejectDraftLettersForViolation(l.id, 'folded into aliased survivor'); }
    }
    if (newStage !== survivor.current_stage) {
      if (survivor.current_stage === 'courtesy_1' && newStage === 'courtesy_2') {
        // Up to Courtesy 2 only through the ONE shared workflow (letter first,
        // first notice mailed); otherwise the survivor stays at Courtesy 1.
        const r = await _advanceWithStageLetter({ violationId: survivor.id, toStage: 'courtesy_2', source: 'alias_merge', reason: `Merged ${vios.length} cases for the same issue seen on ${distinctDays} different days` });
        if (!(r.ok && r.advanced)) newStage = survivor.current_stage;
      } else {
        await supabase.from('violations').update({
          current_stage: newStage, current_stage_started_at: now,
        }).eq('id', survivor.id);
      }
    }
    try {
      await supabase.from('interactions').insert({
        community_id: survivor.community_id, property_id: propId, violation_id: survivor.id,
        type: 'observation_note', direction: 'internal',
        subject: `Merged ${vios.length} aliased violations → one ${newStage.replace(/_/g, ' ')} case`,
        content: anyCert
          ? `Category alias confirmed: folded ${losers.length} courtesy duplicate(s) into the open certified case (same issue, different labels).`
          : `Category alias confirmed: folded ${losers.length} duplicate(s) into this case and ${newStage === 'courtesy_2' ? `escalated to Courtesy 2 (${distinctDays} distinct observation days — a re-observation after the first notice)` : 'kept at Courtesy 1 (single observation day)'}.`,
        sent_at: now,
      });
    } catch (e) { /* audit note best-effort */ }
    mergedGroups++;
  }
  return { merged_groups: mergedGroups, voided };
}

// POST /api/enforcement/category-aliases/:id/confirm
// Confirms an ai_suggested mapping. Engine queries pick it up immediately, AND
// any violations already open under the now-unified categories are merged.
router.post('/category-aliases/:id/confirm', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    // Guard (Ed 2026-08-25): a 10-day self-help category must never be aliased.
    // Confirming would merge/reconcile a 10-day certified case into a courtesy
    // one (e.g. the AI-suggested "Lawn - 10-Day Certified Force Mow" -> "Lawn
    // height"), collapsing a statutory track. Refuse before touching anything.
    const { data: pend } = await supabase.from('enforcement_category_aliases')
      .select('alias_category_id, canonical_category_id').eq('id', id).maybeSingle();
    if (pend) {
      const { data: cs } = await supabase.from('enforcement_categories')
        .select('id, slug').in('id', [pend.alias_category_id, pend.canonical_category_id]);
      const hitsProtected = (cs || []).some((c) => _SELF_HELP_SLUGS.has(c.slug));
      if (hitsProtected) {
        return res.status(409).json({ error: 'protected_category', detail: 'This mapping touches a 10-day self-help category. Those are never aliased — reject it and keep the track separate.' });
      }
    }
    const { data, error } = await supabase
      .from('enforcement_category_aliases')
      .update({ status: 'confirmed', reviewed_at: new Date().toISOString() })
      .eq('id', id)
      .select('id, alias_category_id, canonical_category_id, status')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    // Reconcile cases already open under the two now-unified categories.
    let reconciled = { merged_groups: 0, voided: 0 };
    try { reconciled = await _reconcileAliasedOpenViolations(data.canonical_category_id); }
    catch (e) { console.warn('[category-aliases.confirm] reconcile failed:', e.message); }
    res.json({ alias: data, reconciled });
  } catch (err) {
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/enforcement/category-aliases/:id/reject
router.post('/category-aliases/:id/reject', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase
      .from('enforcement_category_aliases')
      .update({ status: 'rejected', reviewed_at: new Date().toISOString() })
      .eq('id', id)
      .select('id, status')
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ alias: data });
  } catch (err) {
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// GET /api/enforcement/drafts/:interactionId/trace
// ----------------------------------------------------------------------------
// Ed 2026-06-13: in-app version of scripts/trace_re_evaluate_decisions.js.
// Per-draft "why is this draft at this stage?" trace. Returns everything
// the operator + engineer need to diagnose:
//   - This draft's violation, property, category
//   - All priors at same property + same category in last 365 days
//     (with weight, stage, source — the exact data feed for the engine)
//   - Cross-check: certified+ priors at SAME property but DIFFERENT
//     category (catches Vantaca-vs-trustEd category_id mismatches)
//   - Engine decision + rationale
//   - What re-evaluate would do (KEEP / UPGRADE / BOARD_REVIEW)
// ----------------------------------------------------------------------------
router.get('/drafts/:interactionId/trace', async (req, res) => {
  try {
    const { interactionId } = req.params;
    const { data: draft } = await supabase
      .from('interactions')
      .select('id, violation_id, observation_id, type, status, community_id')
      .eq('id', interactionId)
      .maybeSingle();
    if (!draft) return res.status(404).json({ error: 'draft not found' });
    if (!draft.violation_id) {
      return res.json({
        draft_id: draft.id,
        error: 'draft has no linked violation — cannot trace',
      });
    }

    const { data: violation } = await supabase
      .from('violations')
      .select('id, property_id, community_id, primary_category_id, current_stage, opened_at, board_priority_at_open, enforcement_categories(slug, label)')
      .eq('id', draft.violation_id)
      .maybeSingle();
    if (!violation) return res.status(404).json({ error: 'linked violation not found' });

    const { data: property } = await supabase
      .from('v_current_property_owners')
      .select('property_id, street_address, owner_name')
      .eq('property_id', violation.property_id)
      .maybeSingle();

    const yearAgoIso = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();

    // Expand category to include confirmed aliases so Vantaca-imported
    // categories ("Sod yard") count as priors when the new violation is at
    // the canonical equivalent ("lawn_dead_patches"). Per category_aliases
    // helper — only confirmed aliases apply, ai_suggested ones don't yet.
    const expandedCategoryIds = await expandCategoryToAliases(violation.primary_category_id);

    // Same-category-OR-alias priors (the input the engine sees)
    const { data: priorsSame } = await supabase
      .from('violations')
      .select('id, primary_category_id, opened_at, current_stage, quality_status, confidence_weight, source, resolved_at, enforcement_categories(slug, label)')
      .eq('property_id', violation.property_id)
      .in('primary_category_id', expandedCategoryIds.length > 0 ? expandedCategoryIds : [violation.primary_category_id])
      .gte('opened_at', yearAgoIso)
      .neq('id', violation.id);

    // Cross-check — other-category priors at same property at certified+
    // (excludes the expanded set so we don't double-count what we already
    // pulled into priorsSame).
    const { data: priorsCross } = await supabase
      .from('violations')
      .select('id, primary_category_id, current_stage, opened_at, source, resolved_at, enforcement_categories(slug, label)')
      .eq('property_id', violation.property_id)
      .not('primary_category_id', 'in', `(${expandedCategoryIds.map((id) => `"${id}"`).join(',')})`)
      .gte('opened_at', yearAgoIso)
      .neq('id', violation.id)
      .in('current_stage', ['certified_209', 'fine_assessed']);

    // Duplicate-property detection — same community, similar street_address,
    // different property_id. Vantaca import historically created its own
    // property rows when the address normalization differed from trustEd's,
    // so the same physical house has two property_ids and violations get
    // split across them. This is the scar that explains why side-panel
    // priors exist but the trace can't find them.
    let duplicatePropertyRows = [];
    if (property && property.street_address) {
      const sa = String(property.street_address).trim();
      // Match house number + first 1-2 street name words. e.g.
      // "6234 Clear Canyon Drive" → '6234 Clear Canyon%' (catches "6234
      // Clear Canyon Dr" too, but NOT "6234 Pebble Canyon Court" — that
      // was the false-positive in the prior attempt that just used
      // '6234 %' which matched every street with house number 6234).
      const tokens = sa.split(/\s+/);
      const houseNum = (tokens[0] && /^\d+$/.test(tokens[0])) ? tokens[0] : null;
      const street1  = tokens[1] || '';
      const street2  = tokens[2] || '';
      let pattern;
      if (houseNum && street2) {
        pattern = `${houseNum} ${street1} ${street2}%`.replace(/[%_]/g, (m) => m === '%' ? '%' : '\\' + m);
        // (only the trailing % stays as wildcard; intermediate % in the
        // actual address is escaped — unlikely but defensive)
      } else if (houseNum && street1) {
        pattern = `${houseNum} ${street1}%`;
      } else {
        pattern = sa.slice(0, 12).replace(/[%_]/g, '') + '%';
      }
      const { data: dupProps } = await supabase
        .from('properties')
        .select('id, street_address, unit')
        .eq('community_id', violation.community_id)
        .ilike('street_address', pattern)
        .neq('id', violation.property_id);
      if (dupProps && dupProps.length > 0) {
        for (const dp of dupProps) {
          const { data: dpVios } = await supabase
            .from('violations')
            .select('id, current_stage, opened_at, source, enforcement_categories(slug, label)')
            .eq('property_id', dp.id)
            .not('current_stage', 'in', '(cured,closed,voided)')
            .is('resolved_at', null)   // resolved_at IS NULL = the true open flag (cured rows keep their stage)
            .order('opened_at', { ascending: false })
            .limit(10);
          duplicatePropertyRows.push({
            property_id: dp.id,
            street_address: dp.street_address,
            unit: dp.unit,
            open_violations: (dpVios || []).map((v) => ({
              id: v.id,
              stage: v.current_stage,
              opened_at: v.opened_at,
              source: v.source,
              category_label: v.enforcement_categories?.label,
              category_slug: v.enforcement_categories?.slug,
            })),
          });
        }
      }
    }

    // Run the engine + replicate the re-evaluate decision
    const stageRank = { courtesy_1: 0, courtesy_2: 1, certified_209: 2, fine_assessed: 3 };
    const weightFor = (v) => {
      if (v.quality_status === 'superseded') return 0;
      if (typeof v.confidence_weight === 'number') return Math.max(0, Math.min(1, v.confidence_weight));
      return 1.0;
    };
    const certifiedPriors = (priorsSame || []).filter((p) =>
      ['certified_209', 'fine_assessed'].includes(p.current_stage) && weightFor(p) > 0
    );
    const decision = decideEscalation({
      prior_violations: priorsSame || [],
      priority_weight: violation.board_priority_at_open || 'standard',
    });

    let reEvalAction, reEvalNewStage = null;
    if (certifiedPriors.length > 0) {
      reEvalAction = 'BOARD_REVIEW';
    } else if ((stageRank[decision.stage] || 0) > (stageRank[violation.current_stage] || 0)) {
      reEvalAction = 'UPGRADE';
      reEvalNewStage = decision.stage;
    } else {
      reEvalAction = 'KEEP';
    }

    res.json({
      draft: {
        id: draft.id,
        type: draft.type,
        status: draft.status,
      },
      violation: {
        id: violation.id,
        category_slug: violation.enforcement_categories?.slug,
        category_label: violation.enforcement_categories?.label,
        current_stage: violation.current_stage,
        opened_at: violation.opened_at,
        primary_category_id: violation.primary_category_id,
      },
      property: {
        id: violation.property_id,
        address: property?.street_address,
        owner: property?.owner_name,
      },
      priors_same_category: (priorsSame || []).map((p) => ({
        id: p.id,
        stage: p.current_stage,
        opened_at: p.opened_at,
        resolved_at: p.resolved_at,
        source: p.source,
        weight: weightFor(p),
        quality_status: p.quality_status,
        category_label: p.enforcement_categories?.label,
      })),
      priors_cross_category_certified: (priorsCross || []).map((p) => ({
        id: p.id,
        stage: p.current_stage,
        opened_at: p.opened_at,
        resolved_at: p.resolved_at,
        source: p.source,
        category_slug: p.enforcement_categories?.slug,
        category_label: p.enforcement_categories?.label,
      })),
      duplicate_property_rows: duplicatePropertyRows,
      // Sanity check — every open violation linked to THIS property_id,
      // regardless of category. If the side panel shows certified_209
      // priors that don't appear here, the side panel was actually for
      // a different property_id (duplicate not caught above).
      all_open_violations_at_property_id: await (async () => {
        const { data } = await supabase
          .from('violations')
          .select('id, current_stage, opened_at, source, primary_category_id, enforcement_categories(slug, label)')
          .eq('property_id', violation.property_id)
          .not('current_stage', 'in', '(cured,closed,voided)')
          .is('resolved_at', null)   // resolved_at IS NULL = the true open flag (cured rows keep their stage)
          .order('opened_at', { ascending: false })
          .limit(30);
        return (data || []).map((v) => ({
          id: v.id,
          stage: v.current_stage,
          opened_at: v.opened_at,
          source: v.source,
          category_label: v.enforcement_categories?.label,
          category_slug: v.enforcement_categories?.slug,
        }));
      })(),
      engine_decision: {
        stage: decision.stage,
        cure_days: decision.cure_days,
        rationale: decision.rationale,
      },
      re_evaluate: {
        action: reEvalAction,
        new_stage: reEvalNewStage,
        certified_priors_triggering_board_review: certifiedPriors.map((cp) => ({
          id: cp.id,
          stage: cp.current_stage,
          opened_at: cp.opened_at,
        })),
      },
    });
  } catch (err) {
    console.error('[drafts.trace]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// POST /api/enforcement/drafts/re-evaluate
// ----------------------------------------------------------------------------
// Ed 2026-06-13: after the Vantaca weight fix (0.5 → 1.0), drafts already
// in the queue may be at the wrong stage. This endpoint re-runs the
// escalation engine against EVERY current draft using the post-migration
// weights and applies the right action per draft.
//
// Decisions:
//   KEEP            — current stage matches engine recommendation. No-op.
//   UPGRADE         — engine recommends higher stage. Reject the draft +
//                     void its violation + reset the observation to
//                     'unreviewed'. When operator re-confirms, the engine
//                     creates a new violation at the correct stage.
//   BOARD_REVIEW    — at least one prior at certified_209+ exists. The
//                     June draft is functionally a continuation of the
//                     Vantaca-imported certified case. We log a
//                     continuation row pointing the observation at the
//                     prior, bump the prior's continuation_count, void
//                     the June violation, and reject the draft. The
//                     prior surfaces in v_continued_non_compliance for
//                     board review at the next meeting.
//
// Body: { community_id (optional), apply (default false) }
// apply=false returns dry-run analysis. apply=true applies all changes.
// ----------------------------------------------------------------------------
router.post('/drafts/re-evaluate', express.json(), async (req, res) => {
  try {
    const communityId = req.body && req.body.community_id;
    const apply = req.body && req.body.apply === true;

    const letterTypes = ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209'];
    const stageRank = { courtesy_1: 0, courtesy_2: 1, certified_209: 2, fine_assessed: 3 };

    let q = supabase
      .from('interactions')
      .select('id, violation_id, observation_id, type, community_id, content')
      .eq('status', 'draft')
      .in('type', letterTypes);
    if (communityId) q = q.eq('community_id', communityId);
    const { data: drafts, error: dErr } = await q;
    if (dErr) return res.status(500).json({ error: dErr.message });
    if (!drafts || drafts.length === 0) {
      return res.json({ summary: { evaluated: 0, keep: 0, upgrade: 0, board_review: 0 }, details: [] });
    }

    const violationIds = drafts.map((d) => d.violation_id).filter(Boolean);
    const { data: violations } = await supabase
      .from('violations')
      .select('id, property_id, community_id, primary_category_id, current_stage, opened_at, board_priority_at_open, enforcement_categories(label)')
      .in('id', violationIds);
    const vioById = new Map((violations || []).map((v) => [v.id, v]));

    const yearAgoIso = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const details = [];
    let keep = 0, upgrade = 0, board = 0;

    for (const draft of drafts) {
      const violation = vioById.get(draft.violation_id);
      if (!violation) continue;

      // Priors at same property + same OR aliased category, excluding self.
      // expandCategoryToAliases pulls in confirmed Vantaca-vs-trustEd
      // category equivalents so "Sod yard" certified_209s count for new
      // "lawn_dead_patches" drafts.
      const expandedIds = await expandCategoryToAliases(violation.primary_category_id);
      const { data: priors } = await supabase
        .from('violations')
        .select('id, primary_category_id, opened_at, current_stage, quality_status, confidence_weight, source, resolved_at')
        .eq('property_id', violation.property_id)
        .in('primary_category_id', expandedIds.length > 0 ? expandedIds : [violation.primary_category_id])
        .gte('opened_at', yearAgoIso)
        .neq('id', violation.id);

      // Did ANY prior reach certified_209 / fine_assessed (with non-zero weight)?
      const certifiedPriors = (priors || []).filter((p) => {
        if (!['certified_209', 'fine_assessed'].includes(p.current_stage)) return false;
        const w = p.quality_status === 'superseded' ? 0
                : typeof p.confidence_weight === 'number' ? p.confidence_weight
                : 1.0;
        return w > 0;
      });
      const certifiedPrior = certifiedPriors.sort((a, b) => new Date(b.opened_at) - new Date(a.opened_at))[0] || null;

      let action;
      let newStage = null;
      if (certifiedPrior) {
        action = 'board_review';
        board++;
      } else {
        const decision = decideEscalation({
          prior_violations: priors || [],
          priority_weight: violation.board_priority_at_open || 'standard',
        });
        if ((stageRank[decision.stage] || 0) > (stageRank[violation.current_stage] || 0)) {
          action = 'upgrade';
          newStage = decision.stage;
          upgrade++;
        } else {
          action = 'keep';
          keep++;
        }
      }

      const detail = {
        interaction_id: draft.id,
        violation_id: violation.id,
        observation_id: draft.observation_id,
        property_id: violation.property_id,
        category_label: violation.enforcement_categories && violation.enforcement_categories.label,
        current_stage: violation.current_stage,
        action,
        new_stage: newStage,
        prior_count: (priors || []).length,
        certified_prior_id: certifiedPrior && certifiedPrior.id,
        certified_prior_opened_at: certifiedPrior && certifiedPrior.opened_at,
      };
      details.push(detail);

      if (!apply) continue;

      // Apply path
      try {
        // Best-effort: remove the PDF for any rejected draft.
        if ((action === 'upgrade' || action === 'board_review')
            && draft.content && /\.pdf$/i.test(String(draft.content))) {
          try { await supabase.storage.from('violation-letters').remove([draft.content]); } catch (_) {}
        }

        if (action === 'upgrade') {
          // Void the violation so re-confirm creates fresh at correct stage.
          await supabase.from('violations').update({
            current_stage: 'voided',
            resolved_via: 'voided',
            resolved_at: new Date().toISOString(),
            resolved_notes: `Re-evaluation 2026-06-13: stage was ${violation.current_stage}, engine now recommends ${newStage} post-Vantaca-weight-fix. Voiding so re-confirm creates fresh.`,
          }).eq('id', violation.id);
          // Reset the observation so operator can re-confirm at the right stage.
          if (draft.observation_id) {
            await supabase.from('property_observations').update({
              reviewer_status: 'unreviewed',
              reviewer_notes: `[Re-evaluated 2026-06-13: stage upgrade pending — re-confirm to create at ${newStage}]`,
              reviewed_at: null,
            }).eq('id', draft.observation_id);
          }
          // Reject the draft.
          await supabase.from('interactions').update({
            status: 'rejected',
            notes: `[Auto-rejected 2026-06-13: stage ${violation.current_stage} outdated post-Vantaca-weight-fix; re-confirm observation to redraft at ${newStage}]`,
          }).eq('id', draft.id);

        } else if (action === 'board_review') {
          // Log this observation as a continuation of the existing
          // certified_209 prior so the prior accumulates evidence.
          if (draft.observation_id && certifiedPrior) {
            try {
              await supabase.from('violation_continuations').insert({
                violation_id:     certifiedPrior.id,
                observation_id:   draft.observation_id,
                source:           'inspection',
                notes:            `Auto-logged 2026-06-13 by drafts/re-evaluate. June trustEd draft superseded by prior certified §209 from ${(certifiedPrior.opened_at || '').slice(0,10)}.`,
              });
              // Bump the prior's counters (best-effort; not fatal if it fails).
              const { data: priorFresh } = await supabase.from('violations')
                .select('continuation_count').eq('id', certifiedPrior.id).maybeSingle();
              const newCount = ((priorFresh && priorFresh.continuation_count) || 0) + 1;
              await supabase.from('violations').update({
                continuation_count: newCount,
                last_continued_at:  new Date().toISOString(),
              }).eq('id', certifiedPrior.id);
            } catch (e) {
              // Unique-index conflict on observation_id is fine — already logged.
              if (!(e.code === '23505')) console.warn('[re-evaluate] continuation insert failed:', e.message);
            }
          }
          // Void the June violation (it was a duplicate of the open §209 case).
          await supabase.from('violations').update({
            current_stage: 'voided',
            resolved_via: 'voided',
            resolved_at: new Date().toISOString(),
            resolved_notes: `Re-evaluation 2026-06-13: prior certified §209 exists at this property+category (violation ${certifiedPrior && certifiedPrior.id}). This June violation logged as continuation evidence on the prior; voiding to avoid duplicate enforcement. Board to review at next meeting.`,
          }).eq('id', violation.id);
          // Reject the draft.
          await supabase.from('interactions').update({
            status: 'rejected',
            notes: `[Auto-rejected 2026-06-13: prior certified §209 exists at this property+category. Do not auto-mail. Continuation logged on the prior violation. Board review required at next meeting.]`,
          }).eq('id', draft.id);
        }
        // KEEP: no change
      } catch (e) {
        console.error('[drafts.re-evaluate] apply failed for draft', draft.id, e);
        detail.apply_error = e.message;
      }
    }

    res.json({
      summary: {
        evaluated: drafts.length,
        keep, upgrade, board_review: board,
        apply,
      },
      details,
    });
  } catch (err) {
    console.error('[drafts.re-evaluate]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// POST /api/enforcement/drafts/:interactionId/fold-into
// ----------------------------------------------------------------------------
// Ed 2026-06-23: a re-inspection re-flagged an already-open issue as a brand-new
// courtesy_1 violation (e.g. "Fence damage" courtesy_1 spawned while "Fences" is
// already at certified_209 on the same property). Operator folds the new draft
// INTO the existing open violation: the current photo + a note become
// continuation evidence on the existing case, its §209 cure clock is left
// EXACTLY where it is (no reset), and the duplicate violation + its fresh
// courtesy letter are voided/rejected so the owner doesn't get a new cure clock.
//
// Mirrors the proven board_review path in drafts/re-evaluate, but per-item and
// with an operator note + the inspection photo captured as evidence.
//
// Body: { target_violation_id (required), note (optional) }
// Returns: { ok, target_violation_id, continuation_count, voided_violation_id }
// ----------------------------------------------------------------------------
router.post('/drafts/:interactionId/fold-into', express.json(), async (req, res) => {
  try {
    const { interactionId } = req.params;
    const targetId = req.body && req.body.target_violation_id;
    const note = (req.body && req.body.note) || null;
    if (!targetId) return res.status(400).json({ error: 'target_violation_id_required' });

    // 1) The draft → its (duplicate) violation + observation.
    const { data: interaction } = await supabase.from('interactions')
      .select('id, violation_id, observation_id, status, content, community_id')
      .eq('id', interactionId).maybeSingle();
    if (!interaction) return res.status(404).json({ error: 'draft_not_found' });
    if (interaction.status === 'sent') return res.status(409).json({ error: 'cannot_fold_a_mailed_letter' });
    if (!interaction.violation_id) return res.status(400).json({ error: 'draft_has_no_violation' });

    const { data: dup } = await supabase.from('violations')
      .select('id, property_id, community_id, current_stage, opened_from_observation_id')
      .eq('id', interaction.violation_id).maybeSingle();
    if (!dup) return res.status(404).json({ error: 'duplicate_violation_not_found' });

    // 2) The target must be a DIFFERENT, OPEN violation on the SAME property.
    const { data: target } = await supabase.from('violations')
      .select('id, property_id, current_stage, continuation_count')
      .eq('id', targetId).maybeSingle();
    if (!target) return res.status(404).json({ error: 'target_violation_not_found' });
    if (target.id === dup.id) return res.status(400).json({ error: 'cannot_fold_into_itself' });
    if (target.property_id !== dup.property_id) return res.status(400).json({ error: 'target_is_a_different_property' });
    if (['cured', 'closed', 'voided'].includes(target.current_stage)) {
      return res.status(400).json({ error: 'target_violation_is_not_open' });
    }

    // 3) The new photo (evidence) — resolve from the observation chain.
    const obsId = interaction.observation_id || dup.opened_from_observation_id || null;
    let inspection_photo_id = null, inspection_id = null;
    if (obsId) {
      const { data: obs } = await supabase.from('property_observations')
        .select('inspection_photo_id, inspection_id').eq('id', obsId).maybeSingle();
      if (obs) { inspection_photo_id = obs.inspection_photo_id || null; inspection_id = obs.inspection_id || null; }
    }

    // 4) Log the continuation on the TARGET (append-only evidence).
    try {
      await supabase.from('violation_continuations').insert({
        violation_id: target.id,
        observation_id: obsId,
        inspection_photo_id,
        inspection_id,
        source: 'manual',
        notes: note || `Folded from re-inspection draft ${interactionId} — same continuing issue, still uncured.`,
      });
    } catch (e) {
      if (e.code !== '23505') throw e; // 23505 = this observation already continues a violation; non-fatal
    }
    // 5) Bump the target's continuity counters.
    const newCount = (Number(target.continuation_count) || 0) + 1;
    await supabase.from('violations').update({
      continuation_count: newCount,
      last_continued_at: new Date().toISOString(),
    }).eq('id', target.id);

    // 5b) Optional manual escalation — operator can advance the target up the
    // ladder when linking (e.g. a Vantaca Courtesy 1 + this re-observation =
    // Courtesy 2). Only ever an UPGRADE; resets the cure clock for the new stage.
    const STAGE_RANK = { courtesy_1: 0, courtesy_2: 1, certified_209: 2, fine_assessed: 3 };
    const ADVANCE_OK = ['courtesy_2', 'certified_209', 'fine_assessed'];
    let advancedTo = null;
    const adv = req.body && req.body.advance_to_stage;
    let advanceMessage = null;
    if (adv && ADVANCE_OK.includes(adv) && (STAGE_RANK[adv] > (STAGE_RANK[target.current_stage] ?? 0))) {
      // One step at a time, through the ONE shared workflow (letter first, prior
      // notice mailed, deadline untouched). Skipping stages or reaching a fine is
      // not done from here (Ed 2026-10-23).
      const oneStep = (target.current_stage === 'courtesy_1' && adv === 'courtesy_2') || (target.current_stage === 'courtesy_2' && adv === 'certified_209');
      if (!oneStep) {
        advanceMessage = `Not advanced: from ${target.current_stage.replace(/_/g, ' ')} a case can only move one step, with its letter. Use Advance on the case.`;
      } else {
        let _fActor = null;
        try { const { getActingUser } = require('./_acting_user'); _fActor = await getActingUser(req); } catch (_) {}
        const r = await _advanceWithStageLetter({ violationId: target.id, toStage: adv, actor: _fActor, source: 'fold_into', reason: note || 'Duplicate folded in as continuation evidence' });
        if (r.ok && r.advanced) advancedTo = adv;
        advanceMessage = r.message;
      }
    }

    // 6) Void the duplicate violation so it doesn't run a parallel clock.
    await supabase.from('violations').update({
      current_stage: 'voided',
      resolved_via: 'voided',
      resolved_at: new Date().toISOString(),
      resolved_notes: `Folded into open violation ${target.id} (${target.current_stage}) as continuation evidence — same continuing issue. Voided to avoid a duplicate cure clock.${note ? ' Note: ' + note : ''}`,
    }).eq('id', dup.id);
    await _rejectDraftLettersForViolation(dup.id, 'folded into open violation');

    // 7) Cancel the duplicate's fresh courtesy letter so it never mails.
    await supabase.from('interactions').update({
      status: 'rejected',
      notes: `[Folded into violation ${target.id} — continuing issue, no new cure clock. Letter cancelled.]`,
    }).eq('id', interactionId);
    if (interaction.content && /\.pdf$/i.test(String(interaction.content))) {
      try { await supabase.storage.from('violation-letters').remove([interaction.content]); } catch (_) {}
    }

    res.json({ ok: true, target_violation_id: target.id, continuation_count: newCount, voided_violation_id: dup.id, advanced_to: advancedTo, message: advanceMessage });
  } catch (err) {
    console.error('[enforcement] fold-into failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// POST /api/enforcement/drafts/:interactionId/reclassify
// ----------------------------------------------------------------------------
// Ed 2026-06-13: "AI assessment is incorrect — I saw trash can, AI said
// damaged car. Need to fix, must be easy for the person doing it."
//
// Operator clicks ✏️ Fix on a draft row, picks the correct category, edits
// the description to match the actual photo, clicks Save. Single endpoint
// rewrites the observation + violation + (downstream caller regenerates
// the letter PDF). Audit trail preserved in property_observations.reviewer_notes.
//
// Body: { category_id (required), description (required) }
// Returns: { ok, violation_id, observation_id, prior_category_label }
//
// The client's next step is POST /generate-letter with force_regenerate=true
// to rebuild the PDF with the corrected category + description.
// ----------------------------------------------------------------------------
router.post('/drafts/:interactionId/reclassify', express.json(), async (req, res) => {
  try {
    const { interactionId } = req.params;
    const newCategoryId = req.body && req.body.category_id;
    const newDescription = req.body && req.body.description;
    if (!newCategoryId || !newDescription) {
      return res.status(400).json({ error: 'category_id and description required' });
    }

    // 1. Get the interaction → violation_id
    const { data: interaction, error: iErr } = await supabase
      .from('interactions')
      .select('id, violation_id, observation_id, status')
      .eq('id', interactionId)
      .maybeSingle();
    if (iErr || !interaction) return res.status(404).json({ error: 'interaction not found' });
    if (!interaction.violation_id) return res.status(400).json({ error: 'interaction has no linked violation — cannot reclassify' });
    if (interaction.status === 'sent') return res.status(409).json({ error: 'cannot reclassify — letter already mailed' });

    // 2. Get the violation → primary_category_id, observation_id, property/community
    const { data: violation, error: vErr } = await supabase
      .from('violations')
      .select('id, primary_category_id, property_id, community_id, opened_from_observation_id, enforcement_categories(label)')
      .eq('id', interaction.violation_id)
      .maybeSingle();
    if (vErr || !violation) return res.status(404).json({ error: 'violation not found' });

    // 3. Validate the new category exists and capture its label for audit trail
    const { data: newCategory, error: ncErr } = await supabase
      .from('enforcement_categories')
      .select('id, slug, label')
      .eq('id', newCategoryId)
      .maybeSingle();
    if (ncErr || !newCategory) return res.status(400).json({ error: 'invalid category_id' });

    const priorCategoryLabel = (violation.enforcement_categories && violation.enforcement_categories.label) || '(unknown)';

    // Resolve the observation to write the corrected category + description to.
    // Some violations (older native / imported) were opened WITHOUT a photo-
    // observation, so the reclassify used to hard-block ("no observation
    // linked"). Instead, create an observation from the property's most recent
    // confirmed photo — the same fallback the drafts queue + letter already use
    // — and link it to the violation so it becomes first-class going forward.
    let obsId = violation.opened_from_observation_id || interaction.observation_id;
    if (!obsId) {
      if (!violation.property_id) {
        return res.status(400).json({ error: 'this violation has no property — assign a property before reclassifying' });
      }
      const { data: fb } = await supabase
        .from('inspection_photos')
        .select('id, inspection_id')
        .eq('reviewer_confirmed_property_id', violation.property_id)
        .in('photo_role', ['close_up', 'single'])
        .order('captured_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!fb || !fb.inspection_id) {
        return res.status(400).json({ error: 'no inspection photo on this property to attach — capture/assign a photo here first, then reclassify' });
      }
      const { data: newObs, error: noErr } = await supabase
        .from('property_observations')
        .insert({
          inspection_id:       fb.inspection_id,
          inspection_photo_id: fb.id,
          property_id:         violation.property_id,
          community_id:        violation.community_id,
          category_id:         newCategory.id,
          ai_description:      newDescription,
          reviewer_status:     'confirmed',
          reviewer_notes:      `[Observation created by operator reclassify ${new Date().toISOString().slice(0, 10)} — violation had none]`,
          reviewed_at:         new Date().toISOString(),
        })
        .select('id')
        .single();
      if (noErr) return res.status(500).json({ error: 'could not create observation: ' + noErr.message });
      obsId = newObs.id;
      await supabase.from('violations').update({ opened_from_observation_id: obsId }).eq('id', violation.id);
    }

    // 4. Update the observation — category, description, audit-trail note
    const auditNote = `[Reclassified ${new Date().toISOString().slice(0, 10)}: ${priorCategoryLabel} → ${newCategory.label} by operator]`;
    const { data: existingObs } = await supabase
      .from('property_observations')
      .select('reviewer_notes, ai_description, category_id, inspection_photo_id')
      .eq('id', obsId)
      .maybeSingle();
    const newReviewerNotes = existingObs && existingObs.reviewer_notes
      ? `${auditNote}\n${existingObs.reviewer_notes}`
      : auditNote;

    // Training ledger (best-effort, non-fatal): record this correction as a
    // structured (AI said X → human said Y) row + the photo, BEFORE we overwrite
    // the observation. Powers the accuracy report + few-shot learning. No-ops
    // until migration 306 is applied, so reclassify can never break on it.
    {
      const priorCatId = existingObs ? existingObs.category_id : violation.primary_category_id;
      const priorDesc = existingObs ? existingObs.ai_description : null;
      let photoPath = null;
      if (existingObs && existingObs.inspection_photo_id) {
        const { data: ph } = await supabase.from('inspection_photos')
          .select('storage_path').eq('id', existingObs.inspection_photo_id).maybeSingle();
        photoPath = ph ? ph.storage_path : null;
      }
      const { error: corrErr } = await supabase.from('photo_analysis_corrections').insert({
        community_id: violation.community_id, property_id: violation.property_id,
        observation_id: obsId, violation_id: violation.id,
        inspection_photo_id: existingObs ? existingObs.inspection_photo_id : null,
        photo_storage_path: photoPath,
        ai_category_id: priorCatId || null, corrected_category_id: newCategory.id,
        category_changed: !!(priorCatId && priorCatId !== newCategory.id),
        ai_description: priorDesc, corrected_description: newDescription,
        description_changed: !!(priorDesc && priorDesc !== newDescription),
        source: 'reclassify', corrected_by_user_id: (req.body && req.body.user_id) || null,
      });
      if (corrErr && !/photo_analysis_corrections|relation|does not exist|schema cache|column/i.test(corrErr.message || '')) {
        console.warn('[reclassify] training-ledger capture failed (non-fatal):', corrErr.message);
      }
    }

    const { error: oUpErr } = await supabase
      .from('property_observations')
      .update({
        category_id:    newCategory.id,
        ai_description: newDescription,
        reviewer_notes: newReviewerNotes,
      })
      .eq('id', obsId);
    if (oUpErr) return res.status(500).json({ error: 'observation update failed: ' + oUpErr.message });

    // 5. Update the violation's primary category
    const { error: vUpErr } = await supabase
      .from('violations')
      .update({ primary_category_id: newCategory.id })
      .eq('id', violation.id);
    if (vUpErr) return res.status(500).json({ error: 'violation update failed: ' + vUpErr.message });

    // 6. Duplicate check — WARN, don't merge. This used to auto-fold + VOID the
    // reclassified violation into any existing open case of the new category.
    // Two staff (Laurie, 2026-07-23) reported category changes making their
    // violation "disappear" as voided/superseded, and Ed's call is that a
    // category fix must never destroy the record: warn, and let the operator
    // decide (merging a case — especially a certified one — is a §209 judgment,
    // not an automatic side effect of a typo fix). Same behavior as the
    // property-panel "✎ Category" action. The reclassified violation stays open
    // with its new category; its letter regenerates as before.
    let duplicate_open_case = null;
    try {
      const { data: existing } = await supabase.from('violations')
        .select('id, current_stage, opened_at')
        .eq('property_id', violation.property_id)
        .eq('primary_category_id', newCategory.id)
        .neq('id', violation.id)
        .not('current_stage', 'in', '(cured,closed,voided)')
        .is('resolved_at', null)   // resolved_at IS NULL = the true open flag (cured rows keep their stage)
        .neq('quality_status', 'superseded')
        .order('opened_at', { ascending: true })
        .limit(1).maybeSingle();
      if (existing) duplicate_open_case = { id: existing.id, current_stage: existing.current_stage, opened_at: existing.opened_at };
    } catch (e) { console.warn('[drafts.reclassify] duplicate check failed:', e.message); }

    // Re-render this property's DRAFT letter(s) from the NEW category so the
    // preview the operator reviews matches what will ship. Without this the
    // draft PDF is a frozen snapshot of the OLD category — the reviewer sees
    // "lawn dead patches" on a letter whose violation is now "parking" (Ed
    // 2026-07-30, 9606 Eagle Eye Lane). lock-and-batch re-renders at send time,
    // but review must equal ship. Best-effort — never fail the reclassify on it.
    if (interaction.status !== 'sent') {
      try { await runAutoBundle({ propertyId: violation.property_id, force: true }); }
      catch (e) { console.warn('[drafts.reclassify] draft re-render failed (non-fatal):', e.message); }
    }

    res.json({
      ok: true,
      violation_id: violation.id,
      observation_id: obsId,
      prior_category_label: priorCategoryLabel,
      new_category_label: newCategory.label,
      // Kept for backward-compat with any caller reading it; always null now
      // (we no longer fold). Use duplicate_open_case instead.
      folded_into_existing: null,
      duplicate_open_case,
    });
  } catch (err) {
    console.error('[drafts.reclassify]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// GET /api/enforcement/continued-non-compliance
// ----------------------------------------------------------------------------
// Board-packet surface. Returns every OPEN violation that has been
// re-observed at least once (continuation_count > 0). Each row carries:
//   - property address + owner
//   - category label + current stage
//   - days since opened + days since §209 mailed + cure period info
//   - continuation_count (proof-of-continuity evidence count)
//   - recommended_action (advance to §209 / await cure / authorize escalation)
//
// Query params:
//   community_id      — required (community-scope per CLAUDE.md)
//   stage             — optional filter ('certified_209' to focus on
//                       post-cure cases, the highest-attention bucket)
//   min_days_since_209 — optional, integer, default 0
// Sort: continuation_count DESC, last_continued_at DESC.
//
// Added 2026-06-13 — pairs with migration 219 + violation_continuations
// linker. See lib/enforcement/find_or_continue_violation.js.
// ----------------------------------------------------------------------------
router.get('/continued-non-compliance', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id required' });

    const stageFilter = req.query.stage || null;
    const minDaysSince209 = Number.isFinite(parseInt(req.query.min_days_since_209, 10))
      ? parseInt(req.query.min_days_since_209, 10)
      : 0;

    let q = supabase
      .from('v_continued_non_compliance')
      .select('*')
      .eq('community_id', communityId)
      .order('continuation_count', { ascending: false })
      .order('last_continued_at',  { ascending: false })
      .limit(500);

    if (stageFilter) q = q.eq('current_stage', stageFilter);

    const { data, error } = await q;
    if (error) {
      console.error('[continued-non-compliance] query failed:', error.message);
      return res.status(500).json({ error: safeErrorMessage(error) });
    }

    // In-JS post-filter for min_days_since_209 (NULLs excluded when filter > 0).
    const rows = minDaysSince209 > 0
      ? (data || []).filter((r) => Number.isFinite(r.days_since_209) && r.days_since_209 >= minDaysSince209)
      : (data || []);

    const summary = {
      total_continued:                rows.length,
      at_certified_209:               rows.filter((r) => r.current_stage === 'certified_209').length,
      post_cure_period:               rows.filter((r) => r.cure_period_ends_at && new Date(r.cure_period_ends_at) < new Date()).length,
      ready_for_attorney_escalation:  rows.filter((r) => r.recommended_action === 'authorize_fine_or_attorney').length,
    };

    res.json({ summary, rows });
  } catch (err) {
    console.error('[continued-non-compliance]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// Helpers ---------------------------------------------------------------------
function _mapInteractionTypeToStage(t) {
  return ({
    letter_courtesy_1: 'courtesy_1',
    letter_courtesy_2: 'courtesy_2',
    letter_209:        'certified_209',
    letter_fine:       'fine_assessed',
    letter_hearing:    'hearing_notice',
    letter_force_mow:  'force_mow',
  })[t] || 'certified_209';
}

// ============================================================================
// GET /api/enforcement/violations/report
// ----------------------------------------------------------------------------
// Point-in-time violations report. Standard month-end deliverable.
// Query params:
//   community_id  (required)  UUID of the community
//   as_of         (required)  YYYY-MM-DD -- show violations open AS OF this date
//   format        (optional)  'html' (default) prints the Bedrock-branded
//                             printable page. 'json' returns the dataset for
//                             a modal preview.
// ============================================================================
router.get('/violations/report', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    const asOfRaw = req.query.as_of;
    const format = (req.query.format || 'html').toLowerCase();
    // scope: 'active' (default) = current-month drive + all certified/legal;
    // 'all' = every never-closed violation (the old, over-counting behavior).
    const scope = (req.query.scope || 'active').toLowerCase() === 'all' ? 'all' : 'active';
    if (!communityId) return res.status(400).json({ error: 'community_id required' });
    if (!asOfRaw || !/^\d{4}-\d{2}-\d{2}$/.test(String(asOfRaw))) {
      return res.status(400).json({ error: 'as_of required as YYYY-MM-DD' });
    }

    if (format === 'json') {
      const data = await buildViolationsReportData({ supabase, communityId, asOfDate: asOfRaw, scope });
      return res.json({
        community: data.community,
        as_of: data.asOfDate,
        scope: data.scope,
        generated_at: data.generatedAt,
        totals: data.totals,
        rows: data.rows,
      });
    }

    const report = await buildViolationsReport({ supabase, communityId, asOfDate: asOfRaw, scope });
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(report.html);
  } catch (err) {
    console.error('[enforcement.violations/report]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/property/:property_id/cert-status
// Lightweight: does this property have an OPEN certified §209 (or fine-assessed)
// violation, and how many days since that notice issued? Drives the photo-
// lightbox "§209 Certified open — N days old" warning so an operator doesn't
// re-notice a property that's already in the certified-mail process.
// ---------------------------------------------------------------------------
router.get('/property/:property_id/cert-status', async (req, res) => {
  try {
    const propertyId = req.params.property_id;
    if (!propertyId) return res.status(400).json({ error: 'property_id required' });
    const { data, error } = await supabase
      .from('violations')
      .select('id, current_stage, current_stage_started_at, opened_at, primary_category_id, enforcement_categories(label)')
      .eq('property_id', propertyId)
      .in('current_stage', ['certified_209', 'fine_assessed'])
      .order('current_stage_started_at', { ascending: true });
    if (error) return res.status(500).json({ error: error.message });
    const todayMs = Date.parse(new Date().toISOString().slice(0, 10));
    const certs = (data || []).map((v) => {
      const startedAt = v.current_stage_started_at || v.opened_at;
      const daysOld = startedAt
        ? Math.floor((todayMs - Date.parse(String(startedAt).slice(0, 10))) / 86400000)
        : null;
      return {
        id: v.id,
        stage: v.current_stage,
        category: (v.enforcement_categories && v.enforcement_categories.label) || null,
        days_old: daysOld,
        since: startedAt ? String(startedAt).slice(0, 10) : null,
      };
    });
    res.json({ ok: true, certified_open: certs.length > 0, count: certs.length, certs });
  } catch (err) {
    console.error('[enforcement.cert-status]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/enforcement/certified-list   (optional ?community_id=)
// Every OPEN certified §209 case, grouped by community, with days since the
// certified notice and cure-window status. Drives the "Certified §209 cases"
// panel on the Cures tab — the at-a-glance picture of what's escalated in each
// community. Each case carries property_id so the UI can link to the account.
// ---------------------------------------------------------------------------
router.get('/certified-list', async (req, res) => {
  try {
    const communityId = req.query.community_id || null;
    const todayMs = Date.parse(new Date().toISOString().slice(0, 10));
    const daysBetween = (a, b) => Math.floor((a - b) / 86400000);

    // Paginate — certified cases are portfolio-wide and can exceed the 1000 cap.
    const rows = [];
    let from = 0;
    while (true) {
      let q = supabase
        .from('violations')
        .select('id, community_id, property_id, current_stage_started_at, opened_at, cure_period_ends_at, communities(name), properties(street_address, unit), enforcement_categories(label)')
        .eq('current_stage', 'certified_209')
        .range(from, from + 999);
      if (communityId) q = q.eq('community_id', communityId);
      const { data, error } = await q;
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
      from += 1000;
    }

    const byCommunity = new Map();
    for (const v of rows) {
      const since = v.current_stage_started_at || v.opened_at;
      const daysSince = since ? daysBetween(todayMs, Date.parse(String(since).slice(0, 10))) : null;
      let cureStatus = null, cureDaysLeft = null;
      if (v.cure_period_ends_at) {
        cureDaysLeft = daysBetween(Date.parse(String(v.cure_period_ends_at).slice(0, 10)), todayMs);
        cureStatus = cureDaysLeft < 0 ? 'expired' : (cureDaysLeft === 0 ? 'due_today' : 'open');
      }
      const key = v.community_id;
      if (!byCommunity.has(key)) {
        byCommunity.set(key, { id: v.community_id, name: (v.communities && v.communities.name) || 'Unknown', cases: [] });
      }
      byCommunity.get(key).cases.push({
        violation_id: v.id,
        property_id: v.property_id,
        street_address: (v.properties && v.properties.street_address) || null,
        unit: (v.properties && v.properties.unit) || null,
        category: (v.enforcement_categories && v.enforcement_categories.label) || null,
        days_since_certified: daysSince,
        since_date: since ? String(since).slice(0, 10) : null,
        cure_period_ends_at: v.cure_period_ends_at ? String(v.cure_period_ends_at).slice(0, 10) : null,
        cure_status: cureStatus,
        cure_days_left: cureDaysLeft,
      });
    }

    // Sort cases oldest-first (most overdue attention) within each community;
    // communities by case count descending.
    const communities = [...byCommunity.values()].map((c) => {
      c.cases.sort((a, b) => (b.days_since_certified || 0) - (a.days_since_certified || 0));
      c.count = c.cases.length;
      c.oldest_days = c.cases.length ? c.cases[0].days_since_certified : null;
      return c;
    }).sort((a, b) => b.count - a.count);

    res.json({ generated_at: new Date().toISOString(), total: rows.length, communities });
  } catch (err) {
    console.error('[enforcement.certified-list]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:violationId/demote-to-photo
//   Body: { target_violation_id }
// "This isn't a separate violation — it's just another photo for that one."
// Used (rarely) when the AI made a second violation out of an establishing /
// address shot taken to identify the house for a tight side-shot (e.g. a fence
// close-up that doesn't show which house it is). Attaches THIS violation's
// photo to the target as its wide/identification shot (reusing the existing
// paired_wide_photo_id machinery the letter already renders), then voids THIS
// violation. The target's letter then shows both photos under one item.
// ---------------------------------------------------------------------------
router.post('/violations/:violationId/demote-to-photo', express.json(), async (req, res) => {
  try {
    const spuriousId = req.params.violationId;
    const targetId = req.body && req.body.target_violation_id;
    if (!spuriousId || !targetId) return res.status(400).json({ error: 'violation_id and target_violation_id required' });
    if (spuriousId === targetId) return res.status(400).json({ error: 'cannot attach a violation to itself' });

    // Load both violations + the photo behind each (via opening observation).
    const loadPhoto = async (vid) => {
      const { data: v } = await supabase
        .from('violations')
        .select('id, property_id, community_id, current_stage, resolved_at, opened_from_observation_id')
        .eq('id', vid).maybeSingle();
      if (!v) return { error: 'not_found' };
      let photoId = null;
      if (v.opened_from_observation_id) {
        const { data: o } = await supabase
          .from('property_observations').select('inspection_photo_id')
          .eq('id', v.opened_from_observation_id).maybeSingle();
        photoId = o && o.inspection_photo_id;
      }
      return { v, photoId };
    };
    const sp = await loadPhoto(spuriousId);
    const tg = await loadPhoto(targetId);
    if (sp.error || !sp.v) return res.status(404).json({ error: 'violation_not_found' });
    if (tg.error || !tg.v) return res.status(404).json({ error: 'target_violation_not_found' });
    if (sp.v.property_id !== tg.v.property_id) return res.status(400).json({ error: 'violations are on different properties' });
    if (!sp.photoId) return res.status(400).json({ error: 'this violation has no photo to attach' });
    if (tg.v.resolved_at || ['cured', 'closed', 'voided'].includes(tg.v.current_stage)) {
      return res.status(409).json({ error: 'target violation is resolved/closed' });
    }

    // Make the spurious photo the wide/ID shot (constraint: a 'wide' photo must
    // have paired_wide_photo_id NULL), and pair it onto the target's close-up.
    const { error: e1 } = await supabase
      .from('inspection_photos')
      .update({ photo_role: 'wide', paired_wide_photo_id: null })
      .eq('id', sp.photoId);
    if (e1) throw e1;
    if (tg.photoId) {
      const { error: e2 } = await supabase
        .from('inspection_photos')
        .update({ paired_wide_photo_id: sp.photoId, photo_role: 'close_up' })
        .eq('id', tg.photoId);
      if (e2) throw e2;
    }

    // Void the spurious violation — it was never its own violation.
    const now = new Date().toISOString();
    const { error: e3 } = await supabase
      .from('violations')
      .update({
        current_stage: 'voided', resolved_via: 'voided', resolved_at: now,
        resolved_notes: `Not a separate violation — its photo was attached to violation ${targetId} as the establishing/identification shot.`,
      })
      .eq('id', spuriousId)
      .neq('current_stage', 'voided');
    if (e3) throw e3;
    await _rejectDraftLettersForViolation(spuriousId, 'photo attached to another violation — not separate');

    // Audit note on the timeline.
    try {
      await supabase.from('interactions').insert({
        community_id: sp.v.community_id || tg.v.community_id, property_id: sp.v.property_id, violation_id: targetId,
        type: 'observation_note', direction: 'internal',
        subject: 'Photo attached as establishing/ID shot',
        content: 'A photo the AI had opened as a separate violation was reclassified as the identification shot for this violation (regenerate the letter to include both photos).',
        sent_at: now,
      });
    } catch (_) {}

    res.json({ ok: true, target_violation_id: targetId, attached_photo_id: sp.photoId });
  } catch (err) {
    console.error('[enforcement.demote-to-photo]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/enforcement/violations/:violationId/cure-days   { days }
// Operator override for the cure-window length (migration 247). Set a larger
// number to grant extra grace (e.g. 30 days when mailing late); pass null/blank
// to clear and fall back to the per-community stage default. Regenerates the
// draft letter so the PDF reflects the new window. Cure still runs from the
// postmark date — the override only changes the day count.
// ---------------------------------------------------------------------------
router.post('/violations/:violationId/cure-days', express.json(), async (req, res) => {
  try {
    const violationId = req.params.violationId;
    if (!violationId) return res.status(400).json({ error: 'violation_id required' });
    const raw = req.body ? req.body.days : null;
    const days = (raw === null || raw === '' || raw === undefined) ? null : Math.round(Number(raw));
    if (days !== null && (!Number.isFinite(days) || days < 1 || days > 180)) {
      return res.status(400).json({ error: 'days must be 1-180 (or null to clear)' });
    }
    const { data: v } = await supabase
      .from('violations').select('id, property_id, community_id, current_stage').eq('id', violationId).maybeSingle();
    if (!v) return res.status(404).json({ error: 'violation_not_found' });
    if (['cured', 'closed', 'voided'].includes(v.current_stage)) {
      return res.status(409).json({ error: `violation is ${v.current_stage}; nothing to send` });
    }
    // Update the override + reflect it on the draft "cure by" display. The real
    // cure date is re-stamped to (postmark + days) when the batch is mailed.
    const upd = { cure_days_override: days };
    if (days !== null) upd.cure_period_ends_at = new Date(Date.now() + days * 86400000).toISOString();
    const { error: uErr } = await supabase.from('violations').update(upd).eq('id', violationId);
    if (uErr) return res.status(500).json({ error: uErr.message });
    // Regenerate the draft letter(s) for this property so the PDF shows the new window.
    let regenerated = null;
    try { regenerated = await runAutoBundle({ communityId: v.community_id, force: true, propertyId: v.property_id }); }
    catch (e) { console.warn('[enforcement.cure-days] regenerate failed:', e.message); }
    res.json({ ok: true, violation_id: violationId, cure_days_override: days, regenerated });
  } catch (err) {
    console.error('[enforcement.cure-days]', err);
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// §209 CERTIFIED FIELD RE-VERIFICATION  (Ed 2026-07-20)
// ---------------------------------------------------------------------------
// The certified / pending-hearing list carried over from Vantaca was never
// re-inspected in trustEd, so nobody knows which are still real. These
// endpoints back a map (red dots) where staff drive by each certified case
// and either VALIDATE (still not cured — snap an updated photo, stamp the
// date) or DISMISS (cured — close the case). The not-cured checks feed a
// BOARD-ONLY "not cured as of <date>" letter — never sent to the homeowner.
// See migration 322 (violation_field_checks). Photos → 'documents' bucket.
// ===========================================================================

// A missing violation_field_checks table (migration 322 not applied yet) must
// not blank the map — treat "table not found" as "no checks yet" on read paths.
// True when a table OR column isn't there yet (migration not applied). PostgREST
// phrases these differently: a SELECT on a missing column → "…does not exist";
// an UPDATE → "Could not find the '<col>' column … in the schema cache" (PGRST204).
function _isMissingTable(err) {
  const m = (err && (err.message || err.code || '')) + '';
  return /could not find|does not exist|42P01|42703|PGRST20[45]/i.test(m);
}

// Paginated read of field checks (avoids the 1000-row PostgREST cap as checks
// accumulate across inspection cycles). buildQuery() must return a FRESH query
// with no order/range. Returns [] if the table isn't there yet (migration 322).
async function _fetchAllFieldChecks(buildQuery) {
  const out = [];
  const PAGE = 1000;
  for (let from = 0; from < 200000; from += PAGE) {
    const { data, error } = await buildQuery().order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, from + PAGE - 1);
    if (error) {
      if (_isMissingTable(error)) return [];
      throw error;
    }
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
  return out;
}

// GET /cert-reinspect?community_id=... — the certified set for the map.
// Returns one pin per open certified §209 violation with coords, owner,
// category, days at certified, and its latest field-check status.
router.get('/cert-reinspect', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id_required' });

    // Open certified cases only (courtesy/cured/closed excluded by stage filter).
    const CERT_COLS = 'id, property_id, current_stage, current_stage_started_at, opened_at, primary_category_id, certified_notice_date, enforcement_categories(label), property:property_id(street_address, unit, city, latitude, longitude)';
    let vios, vErr;
    ({ data: vios, error: vErr } = await supabase
      .from('violations').select(CERT_COLS)
      .eq('community_id', communityId).eq('current_stage', 'certified_209').limit(2000));
    if (vErr && _isMissingTable(vErr)) { // certified_notice_date column not there yet (migration 323) — degrade
      ({ data: vios, error: vErr } = await supabase
        .from('violations').select(CERT_COLS.replace(', certified_notice_date', ''))
        .eq('community_id', communityId).eq('current_stage', 'certified_209').limit(2000));
    }
    if (vErr) return res.status(500).json({ error: safeErrorMessage(vErr) });

    const rows = vios || [];
    const vioIds = rows.map((v) => v.id);
    const propIds = [...new Set(rows.map((v) => v.property_id).filter(Boolean))];

    // Latest field check per violation (most recent by created_at).
    const latestCheck = {};
    if (vioIds.length) {
      const checks = await _fetchAllFieldChecks(() => supabase
        .from('violation_field_checks')
        .select('id, violation_id, result, checked_at, photo_storage_path, notes, created_at')
        .in('violation_id', vioIds));
      for (const c of checks) {
        if (!latestCheck[c.violation_id]) latestCheck[c.violation_id] = c;
      }
    }

    // Owner names (property → current owner) via the canonical view.
    const ownerByProp = {};
    if (propIds.length) {
      const { data: owners, error: oErr } = await supabase
        .from('v_current_property_owners')
        .select('property_id, owner_name')
        .in('property_id', propIds);
      if (oErr) return res.status(500).json({ error: safeErrorMessage(oErr) });
      for (const o of (owners || [])) {
        if (o.property_id && !ownerByProp[o.property_id]) ownerByProp[o.property_id] = o.owner_name;
      }
    }

    const today = new Date();
    const CERT_WINDOW_DAYS = 180; // a certified §209 notice is good ~6 months; observe until then, else recertify / refer
    const items = rows.map((v) => {
      const p = v.property || {};
      const started = v.current_stage_started_at ? new Date(v.current_stage_started_at) : null;
      const daysAtCertified = started ? Math.max(0, Math.round((today - started) / 86400000)) : null;
      // 180-day window off the ACTUAL certified-notice date (null for undated carryovers).
      const certDate = v.certified_notice_date || null;
      let daysRemaining = null, expiresOn = null, expired = null;
      if (certDate) {
        const cd = new Date(certDate + 'T12:00:00Z');
        const exp = new Date(cd.getTime() + CERT_WINDOW_DAYS * 86400000);
        expiresOn = exp.toISOString().slice(0, 10);
        daysRemaining = Math.round((exp - today) / 86400000);
        expired = daysRemaining < 0;
      }
      const lc = latestCheck[v.id] || null;
      return {
        violation_id: v.id,
        property_id: v.property_id,
        address: [p.street_address, p.unit].filter(Boolean).join(' '),
        city: p.city || null,
        lat: p.latitude != null ? Number(p.latitude) : null,
        lng: p.longitude != null ? Number(p.longitude) : null,
        owner_name: ownerByProp[v.property_id] || null,
        category: (v.enforcement_categories && v.enforcement_categories.label) || null,
        certified_since: v.current_stage_started_at || null,
        days_at_certified: daysAtCertified,
        certified_notice_date: certDate,       // the real cert date (null = needs dating)
        days_remaining: daysRemaining,          // days left in the 180-day window (negative = expired)
        expires_on: expiresOn,
        expired: expired,
        last_check: lc ? { result: lc.result, checked_at: lc.checked_at, has_photo: !!lc.photo_storage_path, notes: lc.notes || null } : null,
      };
    });

    const withGeo = items.filter((i) => i.lat != null && i.lng != null);
    res.json({
      community_id: communityId,
      total: items.length,
      placed: withGeo.length,
      missing_geo: items.length - withGeo.length, // surfaced, never silently dropped
      not_cured: items.filter((i) => i.last_check && i.last_check.result === 'not_cured').length,
      cured: items.filter((i) => i.last_check && i.last_check.result === 'cured').length,
      unchecked: items.filter((i) => !i.last_check).length,
      needs_date: items.filter((i) => !i.certified_notice_date).length,        // no certified date on file yet
      expired: items.filter((i) => i.expired === true).length,                  // past 180 days → recertify / refer
      expiring_soon: items.filter((i) => i.days_remaining != null && i.days_remaining >= 0 && i.days_remaining <= 30).length,
      window_days: 180,
      items,
    });
  } catch (err) {
    console.error('[enforcement.cert-reinspect list]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /cert-reinspect/:violationId/certified-date — set/clear the certified
// notice date (staff dating the Vantaca carryovers). Body: { date: 'YYYY-MM-DD' | null }.
router.post('/cert-reinspect/:violationId/certified-date', express.json(), async (req, res) => {
  try {
    const violationId = req.params.violationId;
    const raw = req.body && req.body.date;
    let date = null;
    if (raw != null && String(raw).trim() !== '') {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw).trim());
      if (!m) return res.status(400).json({ error: 'date must be YYYY-MM-DD (or null to clear)' });
      date = String(raw).trim();
    }
    const { error } = await supabase.from('violations')
      .update({ certified_notice_date: date }).eq('id', violationId);
    if (error) {
      if (_isMissingTable(error)) return res.status(503).json({ error: 'Certified-date storage not ready — apply migration 323 in the Supabase SQL editor, then try again.' });
      return res.status(500).json({ error: safeErrorMessage(error) });
    }
    // Recompute the 180-day window for the response so the UI can update in place.
    let days_remaining = null, expires_on = null, expired = null;
    if (date) {
      const exp = new Date(new Date(date + 'T12:00:00Z').getTime() + 180 * 86400000);
      expires_on = exp.toISOString().slice(0, 10);
      days_remaining = Math.round((exp - new Date()) / 86400000);
      expired = days_remaining < 0;
    }
    res.json({ ok: true, violation_id: violationId, certified_notice_date: date, days_remaining, expires_on, expired });
  } catch (err) {
    console.error('[enforcement.cert-reinspect certified-date]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /cert-reinspect/:violationId/check — record a drive-by field check.
// multipart: result ('not_cured'|'cured'), notes?, checked_by?, photo? (file).
// not_cured  → stamps date + stores the updated photo as evidence.
// cured      → also closes the violation (stage 'cured').
router.post('/cert-reinspect/:violationId/check', upload.single('photo'), async (req, res) => {
  try {
    const violationId = req.params.violationId;
    const result = (req.body.result || '').trim();
    if (!['not_cured', 'cured'].includes(result)) {
      return res.status(400).json({ error: "result must be 'not_cured' or 'cured'" });
    }

    const { data: v, error: vErr } = await supabase
      .from('violations')
      .select('id, community_id, property_id, current_stage')
      .eq('id', violationId)
      .maybeSingle();
    if (vErr) return res.status(500).json({ error: safeErrorMessage(vErr) });
    if (!v) return res.status(404).json({ error: 'violation_not_found' });

    // Store the updated photo (evidence) if one was captured.
    let photoPath = null;
    if (req.file && req.file.buffer && req.file.buffer.length) {
      const safeName = (req.file.originalname || 'photo.jpg')
        .replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'photo.jpg';
      photoPath = `field-checks/${violationId}/${Date.now()}_${safeName}`;
      const { error: stErr } = await supabase.storage
        .from('documents')
        .upload(photoPath, req.file.buffer, { contentType: req.file.mimetype || 'image/jpeg', upsert: false });
      if (stErr) {
        console.error('[enforcement.cert-reinspect check] photo upload failed:', stErr.message);
        return res.status(500).json({ error: `photo upload: ${safeErrorMessage(stErr)}` });
      }
    }

    const { data: inserted, error: iErr } = await supabase
      .from('violation_field_checks')
      .insert({
        violation_id: violationId,
        community_id: v.community_id,
        property_id: v.property_id,
        result,
        photo_storage_path: photoPath,
        notes: req.body.notes || null,
        checked_by: req.body.checked_by || 'staff',
      })
      .select('id, checked_at')
      .single();
    if (iErr) {
      if (_isMissingTable(iErr)) return res.status(503).json({ error: 'Field-check storage not ready yet — apply migration 322 (violation_field_checks) in the Supabase SQL editor, then try again.' });
      return res.status(500).json({ error: safeErrorMessage(iErr) });
    }

    // NON-DESTRUCTIVE by design (Ed 2026-07-20: "let's not mark them cured yet,
    // we need to figure out what's going on"). A 'cured' field observation is
    // LOGGED for review but does NOT close the violation — a drive-by "looks
    // resolved" can't yet distinguish a fixed issue from a case that was never
    // valid, and closing would destroy the state we're trying to reconstruct.
    // The case stays open; the check drops it off the board "not cured" list only.
    res.json({ ok: true, check_id: inserted.id, result, checked_at: inserted.checked_at, has_photo: !!photoPath, closed: false });
  } catch (err) {
    console.error('[enforcement.cert-reinspect check]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /cert-reinspect/board-letter?community_id=...&format=html — BOARD-ONLY
// "not cured as of <date>" follow-up. Lists every certified case field-verified
// still-not-cured, with the updated drive-by photo. NOT a homeowner letter.
router.get('/cert-reinspect/board-letter', async (req, res) => {
  try {
    const communityId = req.query.community_id;
    if (!communityId) return res.status(400).json({ error: 'community_id_required' });

    const { data: community } = await supabase
      .from('communities').select('name').eq('id', communityId).maybeSingle();

    // Latest not-cured check per violation still open at certified.
    const checks = await _fetchAllFieldChecks(() => supabase
      .from('violation_field_checks')
      .select('id, violation_id, result, checked_at, photo_storage_path, notes, created_at, property_id')
      .eq('community_id', communityId));

    const latest = {};
    for (const c of (checks || [])) { if (!latest[c.violation_id]) latest[c.violation_id] = c; }
    const notCured = Object.values(latest).filter((c) => c.result === 'not_cured');

    // Enrich with violation + property + owner.
    const vioIds = notCured.map((c) => c.violation_id);
    let byVio = {};
    if (vioIds.length) {
      const { data: vios } = await supabase
        .from('violations')
        .select('id, property_id, current_stage, enforcement_categories(label), property:property_id(street_address, unit, city)')
        .in('id', vioIds)
        .eq('current_stage', 'certified_209');
      for (const v of (vios || [])) byVio[v.id] = v;
    }
    const propIds = [...new Set(notCured.map((c) => c.property_id).filter(Boolean))];
    const ownerByProp = {};
    if (propIds.length) {
      const { data: owners } = await supabase
        .from('v_current_property_owners').select('property_id, owner_name').in('property_id', propIds);
      for (const o of (owners || [])) { if (o.property_id && !ownerByProp[o.property_id]) ownerByProp[o.property_id] = o.owner_name; }
    }

    const rows = [];
    for (const c of notCured) {
      const v = byVio[c.violation_id];
      if (!v) continue; // case was closed/re-staged since the check — drop from the board list
      const p = v.property || {};
      let photoUrl = null;
      if (c.photo_storage_path) {
        const { data: signed } = await supabase.storage.from('documents').createSignedUrl(c.photo_storage_path, 3600);
        photoUrl = signed && signed.signedUrl;
      }
      rows.push({
        address: [p.street_address, p.unit].filter(Boolean).join(' '),
        city: p.city || null,
        owner_name: ownerByProp[c.property_id] || null,
        category: (v.enforcement_categories && v.enforcement_categories.label) || 'Deed restriction violation',
        checked_at: c.checked_at,
        notes: c.notes || null,
        photo_url: photoUrl,
      });
    }
    rows.sort((a, b) => (a.address || '').localeCompare(b.address || ''));

    if ((req.query.format || 'html') !== 'html') {
      return res.json({ community: community && community.name, count: rows.length, rows });
    }
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(renderNotCuredBoardLetter({ community: (community && community.name) || 'the Association', rows }));
  } catch (err) {
    console.error('[enforcement.cert-reinspect board-letter]', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

function _fmtLongDate(d) {
  if (!d) return '';
  try {
    return new Date(d + (String(d).length <= 10 ? 'T12:00:00' : '')).toLocaleDateString('en-US',
      { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Chicago' });
  } catch (_) { return String(d); }
}

function renderNotCuredBoardLetter({ community, rows }) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Chicago' });
  const cards = rows.map((r, i) => `
    <div class="case">
      <div class="case-h">
        <div class="idx">${i + 1}</div>
        <div>
          <div class="addr">${esc(r.address) || 'Address on file'}</div>
          <div class="meta">${esc(r.category)}${r.owner_name ? ' · ' + esc(r.owner_name) : ''}${r.city ? ' · ' + esc(r.city) : ''}</div>
        </div>
        <div class="stamp">Not cured as of<br><b>${esc(_fmtLongDate(r.checked_at))}</b></div>
      </div>
      ${r.photo_url ? `<img class="photo" src="${esc(r.photo_url)}" alt="Drive-by photo — ${esc(r.address)}">`
        : `<div class="nophoto">No updated photo captured on this drive-by.</div>`}
      ${r.notes ? `<div class="notes">${esc(r.notes)}</div>` : ''}
    </div>`).join('');

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(community)} — Not Cured Report</title>
<style>
  :root{--navy:#0B1D34;--gold:#C99A2E;--ink:#141b26;--muted:#5c6b7e;--line:#e4e2db;--bg:#f6f4ee;--card:#fffefb;--crit:#9B2C2C;--critbg:#f7e2e0;--serif:Georgia,'Times New Roman',serif;}
  *{box-sizing:border-box;} body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;}
  .page{max-width:900px;margin:0 auto;padding:38px 26px 60px;}
  .eyebrow{font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--gold);font-weight:700;}
  h1{font-family:var(--serif);font-weight:600;color:var(--navy);font-size:30px;line-height:1.1;margin:8px 0 4px;}
  .sub{color:var(--muted);font-size:13.5px;}
  .rule{height:3px;background:linear-gradient(90deg,var(--gold),transparent);border:0;margin:16px 0 20px;border-radius:2px;}
  .lock{background:var(--critbg);border:1px solid color-mix(in srgb,var(--crit) 35%,transparent);border-left:4px solid var(--crit);border-radius:10px;padding:12px 16px;margin-bottom:22px;font-size:13px;color:var(--ink);}
  .lock b{color:var(--crit);}
  .count{font-family:var(--serif);font-size:15px;color:var(--navy);margin:0 0 16px;}
  .case{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:16px;box-shadow:0 1px 2px rgba(11,29,52,.05),0 8px 20px rgba(11,29,52,.05);page-break-inside:avoid;}
  .case-h{display:flex;align-items:flex-start;gap:12px;}
  .idx{flex:0 0 28px;height:28px;border-radius:8px;background:var(--navy);color:#fff;font-weight:700;font-size:13px;display:flex;align-items:center;justify-content:center;font-variant-numeric:tabular-nums;}
  .addr{font-weight:700;color:var(--navy);font-size:16px;}
  .meta{font-size:12.5px;color:var(--muted);margin-top:2px;}
  .stamp{margin-left:auto;text-align:right;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);white-space:nowrap;}
  .stamp b{display:inline-block;margin-top:2px;font-size:13px;color:var(--crit);text-transform:none;letter-spacing:0;}
  .photo{display:block;width:100%;max-height:420px;object-fit:cover;border-radius:9px;margin-top:12px;border:1px solid var(--line);}
  .nophoto{margin-top:12px;padding:14px;border:1px dashed var(--line);border-radius:9px;color:var(--muted);font-size:13px;text-align:center;}
  .notes{margin-top:10px;font-size:13.5px;color:var(--ink);background:#faf8f2;border-radius:8px;padding:10px 12px;}
  .empty{background:var(--card);border:1px dashed var(--line);border-radius:12px;padding:28px;text-align:center;color:var(--muted);}
  .foot{margin-top:28px;padding-top:14px;border-top:1px solid var(--line);font-size:11.5px;color:var(--muted);}
  @media print{ body{background:#fff;} .case{box-shadow:none;} }
</style></head><body>
<div class="page">
  <div class="eyebrow">Bedrock Association Management · Board Meeting Use Only</div>
  <h1>Not Cured — Field Verification Report</h1>
  <div class="sub">${esc(community)} &nbsp;·&nbsp; ${esc(today)}</div>
  <hr class="rule">
  <div class="lock"><b>● Board-confidential.</b> This is an internal field-verification summary for the board meeting. It is <b>not</b> a homeowner notice and must not be mailed to residents. Each case below was driven by staff and confirmed still not cured on the date stamped, with the updated photo as evidence.</div>
  <p class="count">${rows.length} certified §209 ${rows.length === 1 ? 'case' : 'cases'} confirmed still not cured.</p>
  ${rows.length ? cards : `<div class="empty">No cases have been field-verified as not cured yet. Drive the certified list on the re-verification map, mark each still-open case "Not cured," and this report will populate.</div>`}
  <div class="foot">Source: trustEd enforcement · field re-verification · generated ${esc(today)}. Board-confidential workpaper — excluded from any homeowner copy.</div>
</div></body></html>`;
}

// ============================================================================
// ATTORNEY UPDATE — the monthly "Violation Update" packet for at-legal cases.
// Legal-picture upload lands in inspection_photos exactly like the drive, so
// BOTH processes reach the same place and the packet just uses "latest on file".
// (Ed 2026-08-12.)
// ============================================================================
const { burnTimestamp: _burnTimestamp, buildViolationUpdatePdf: _buildViolationUpdatePdf, fmtDate: _fmtPhotoTime } = require('../lib/enforcement/attorney_update');

// A standing ad-hoc inspection to hang legal photos on (same store as drives).
async function _adHocInspectionId(communityId) {
  const { data: existing } = await supabase.from('inspections')
    .select('id').eq('community_id', communityId).eq('route_label', 'Legal / ad-hoc photos').limit(1).maybeSingle();
  if (existing) return existing.id;
  const { data, error } = await supabase.from('inspections')
    .insert({ community_id: communityId, mode: 'drive_by', status: 'captured', route_label: 'Legal / ad-hoc photos', started_at: new Date().toISOString() })
    .select('id').single();
  if (error) throw error;
  return data.id;
}

// Latest on-file photo for a property — drive OR legal-picture, whichever is newer.
async function _latestPhotoForProperty(propertyId) {
  const { data: obs } = await supabase.from('property_observations')
    .select('inspection_photos!inner(storage_path, captured_at)')
    .eq('property_id', propertyId).order('created_at', { ascending: false }).limit(30);
  let best = null;
  for (const o of (obs || [])) {
    const p = o.inspection_photos; if (!p || !p.storage_path) continue;
    if (!best || new Date(p.captured_at || 0) > new Date(best.captured_at || 0)) best = { storage_path: p.storage_path, captured_at: p.captured_at };
  }
  return best;
}

// POST /violations/:id/legal-photo — capture/upload a current photo for an
// at-legal case (the "Legal Picture" button + monthly catch-up).
router.post('/violations/:id/legal-photo', upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'photo_required' });
    const { data: v } = await supabase.from('violations').select('id, property_id, community_id').eq('id', req.params.id).maybeSingle();
    if (!v || !v.property_id) return res.status(404).json({ error: 'violation_or_property_not_found' });
    const inspectionId = await _adHocInspectionId(v.community_id);
    const extM = (req.file.originalname || 'photo.jpg').match(/\.(jpe?g|png|webp)$/i);
    const path = `inspections/${v.community_id}/legal/${Date.now()}-${Math.round(Math.random() * 1e6)}${extM ? extM[0].toLowerCase() : '.jpg'}`;
    const { error: upErr } = await supabase.storage.from('documents').upload(path, req.file.buffer, { contentType: req.file.mimetype || 'image/jpeg', upsert: false });
    if (upErr) throw upErr;
    const capturedAt = req.body.captured_at || new Date().toISOString();
    const { data: ph, error: phErr } = await supabase.from('inspection_photos')
      .insert({ inspection_id: inspectionId, storage_path: path, captured_at: capturedAt, reviewer_confirmed_property_id: v.property_id, reviewed_at: new Date().toISOString(), notes: 'Legal photo' })
      .select('id').single();
    if (phErr) throw phErr;
    await supabase.from('property_observations').insert({ property_id: v.property_id, inspection_photo_id: ph.id });
    res.json({ ok: true, photo_id: ph.id, captured_at: capturedAt });
  } catch (err) { console.error('[enforcement] legal-photo failed:', err.message); res.status(500).json({ error: err.message }); }
});

// GET /attorney-update/candidates?community_id= — at-legal violations + latest photo.
router.get('/attorney-update/candidates', async (req, res) => {
  try {
    const { community_id } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data: vios, error } = await supabase.from('violations')
      .select('id, property_id, sent_to_attorney_at, current_stage, enforcement_categories(label), properties(street_address, unit)')
      .eq('community_id', community_id).not('sent_to_attorney_at', 'is', null)
      .not('current_stage', 'in', '(cured,closed,voided)').order('sent_to_attorney_at', { ascending: true });
    if (error) throw error;
    const candidates = [];
    for (const v of (vios || [])) {
      const photo = v.property_id ? await _latestPhotoForProperty(v.property_id) : null;
      let photoAgeDays = null;
      if (photo && photo.captured_at) photoAgeDays = Math.floor((Date.now() - new Date(photo.captured_at).getTime()) / 86400000);
      candidates.push({
        id: v.id,
        address: v.properties ? `${v.properties.street_address || ''}${v.properties.unit ? ' #' + v.properties.unit : ''}`.trim() : '',
        category: v.enforcement_categories ? v.enforcement_categories.label : 'Violation',
        at_legal_since: v.sent_to_attorney_at ? new Date(v.sent_to_attorney_at).toLocaleDateString() : null,
        has_photo: !!photo, photo_taken_at: photo ? _fmtPhotoTime(photo.captured_at) : null,
        photo_age_days: photoAgeDays,
        photo_stale: photoAgeDays != null && photoAgeDays > 30,
      });
    }
    const { data: att } = await supabase.from('community_contacts').select('name, email').eq('community_id', community_id).eq('category', 'attorney').limit(1).maybeSingle();
    res.json({ candidates, attorney: att || null });
  } catch (err) { console.error('[enforcement] attorney candidates failed:', err.message); res.status(500).json({ error: err.message }); }
});

// POST /attorney-update/generate — burn latest photos, build the PDF, optionally email.
router.post('/attorney-update/generate', express.json({ limit: '512kb' }), async (req, res) => {
  try {
    const { community_id, violation_ids, recipient, statuses, send } = req.body || {};
    if (!community_id || !Array.isArray(violation_ids) || !violation_ids.length) return res.status(400).json({ error: 'community_id_and_violations_required' });
    const { data: comm } = await supabase.from('communities').select('name').eq('id', community_id).maybeSingle();
    const { data: vios } = await supabase.from('violations')
      .select('id, property_id, sent_to_attorney_at, enforcement_categories(label), properties(street_address, unit)').in('id', violation_ids);
    const items = [];
    for (const v of (vios || [])) {
      const address = v.properties ? `${v.properties.street_address || ''}${v.properties.unit ? ' #' + v.properties.unit : ''}`.trim() : 'Property';
      const photo = v.property_id ? await _latestPhotoForProperty(v.property_id) : null;
      let imageBuffer = null; let photoTaken = null;
      if (photo && photo.storage_path) {
        try {
          const { data: blob } = await supabase.storage.from('documents').download(photo.storage_path);
          if (blob) {
            const buf = Buffer.from(await blob.arrayBuffer());
            photoTaken = _fmtPhotoTime(photo.captured_at);
            imageBuffer = await _burnTimestamp(buf, `${photoTaken || ''}  ·  ${address}`.trim());
          }
        } catch (e) { console.warn('[enforcement] burn failed for', address, e.message); }
      }
      items.push({
        address, category: v.enforcement_categories ? v.enforcement_categories.label : 'Violation',
        status: (statuses && statuses[v.id]) || 'Still not cured',
        at_legal_since: v.sent_to_attorney_at ? new Date(v.sent_to_attorney_at).toLocaleDateString() : null,
        photo_taken_at: photoTaken, imageBuffer,
      });
    }
    const generatedAt = new Date().toLocaleString('en-US', { timeZone: 'America/Chicago', dateStyle: 'long', timeStyle: 'short' }) + ' CT';
    const pdf = await _buildViolationUpdatePdf({ communityName: comm ? comm.name : 'Association', generatedAt, items });
    let emailed = false;
    if (send && recipient && /.+@.+\..+/.test(recipient)) {
      const nm = (comm ? comm.name : 'Association');
      await sendEmail({
        to: recipient,
        subject: `Violation Update — ${nm}`,
        html: `<p>Attached is the current violation update for ${nm} — ${items.length} propert${items.length === 1 ? 'y' : 'ies'} still in violation and referred to your office. Each photo is date- and time-stamped as of inspection.</p>`,
        attachments: [{ filename: `Violation-Update-${nm.replace(/[^a-z0-9]+/gi, '-')}.pdf`, content: pdf.toString('base64') }],
      });
      emailed = true;
    }
    res.json({ ok: true, emailed, count: items.length, pdf_base64: pdf.toString('base64') });
  } catch (err) { console.error('[enforcement] attorney generate failed:', err.message); res.status(500).json({ error: err.message }); }
});

// GET /api/enforcement/notices-not-sent
//   ?community_id=X  -> detailed cases for one community (address/owner/category/drive)
//   (no community_id) -> per-community summary counts across the portfolio
// The one authoritative "who never got a notice" report (lib/enforcement/
// notices_not_sent.js). One definition, so the number never drifts.
router.get('/notices-not-sent', async (req, res) => {
  try {
    const { noticesNotSent } = require('../lib/enforcement/notices_not_sent');
    const communityId = req.query.community_id;

    if (!communityId) {
      const { data: comms, error } = await supabase.from('communities')
        .select('id, name, is_demo, management_status')
        .eq('management_company_id', BEDROCK_MGMT_CO_ID).order('name');
      if (error) throw error;
      const rows = [];
      for (const c of (comms || [])) {
        let count = 0;
        try { count = (await noticesNotSent(supabase, c.id)).length; }
        catch (e) { console.warn('[notices-not-sent]', c.name, 'failed:', e.message); }
        rows.push({ community_id: c.id, community: c.name, is_demo: !!c.is_demo, prospect: c.management_status === 'prospect', count });
      }
      rows.sort((a, b) => b.count - a.count || String(a.community).localeCompare(String(b.community)));
      return res.json({ scope: 'all', total: rows.reduce((s, r) => s + r.count, 0), communities: rows });
    }

    const cases = await noticesNotSent(supabase, communityId);
    const { data: comm } = await supabase.from('communities').select('name').eq('id', communityId).maybeSingle();
    const propIds = [...new Set(cases.map((c) => c.property_id))];
    const propMap = new Map();
    for (let i = 0; i < propIds.length; i += 300) {
      const { data } = await supabase.from('v_property_summary')
        .select('property_id, street_address, unit, owner_name').in('property_id', propIds.slice(i, i + 300));
      for (const p of (data || [])) propMap.set(p.property_id, p);
    }
    const catIds = [...new Set(cases.map((c) => c.category_id))];
    const catMap = new Map();
    for (let i = 0; i < catIds.length; i += 300) {
      const { data } = await supabase.from('enforcement_categories').select('id, label').in('id', catIds.slice(i, i + 300));
      for (const cc of (data || [])) catMap.set(cc.id, cc.label);
    }
    const items = cases.map((c) => {
      const p = propMap.get(c.property_id) || {};
      return {
        property_id: c.property_id,
        address: (p.street_address || '(unknown)') + (p.unit ? ' #' + p.unit : ''),
        owner: p.owner_name || '',
        category: catMap.get(c.category_id) || '(uncategorized)',
        opened_at: c.opened_at ? String(c.opened_at).slice(0, 10) : null,
      };
    }).sort((a, b) => String(a.address).localeCompare(String(b.address)));
    const byDrive = {};
    for (const it of items) { const d = it.opened_at || 'unknown'; byDrive[d] = (byDrive[d] || 0) + 1; }
    return res.json({ scope: 'community', community_id: communityId, community: comm ? comm.name : null, count: items.length, by_drive: byDrive, items });
  } catch (err) {
    console.error('[enforcement] notices-not-sent failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

module.exports = { router, processCureLapses, _advanceWithStageLetter, processPostcardReminders, _restageOpenViolation, _restageCategoryOpenSiblings, runAutoBundle, detectCategoryAliases, _reconcileAliasedOpenViolations, _draftLetterForBumpedViolation, renderNotCuredBoardLetter, _assembleBundlePdf, _groupLettersIntoEnvelopes };

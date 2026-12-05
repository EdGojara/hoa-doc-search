// ============================================================================
// lib/comms/broadcast/send.js  (Ed 2026-12-04, migration 660)
// ----------------------------------------------------------------------------
// Releasing an approved broadcast. Event-driven on what already runs: no new
// poller, worker or service.
//
//   release(id)     called on "Send now" (in the background, off the request),
//                   or by the one-shot delivery_window timer at scheduled_for.
//                   1. one runner: scheduler lease campaign_send:<id> (mig 640)
//                   2. lifecycle again (a community that ended or began its
//                      wind-down since approval is not sent to: cancelled or
//                      held, with the reason, audited)
//                   3. the ledger is rebuilt and must hash to the APPROVED
//                      preview; any change holds it for a new approval
//                   4. ledger rows written; portal announcement published
//                   5. email fan-out: Resend batch of up to 100, each to one
//                      person, Idempotency-Key per batch (a resumed batch can
//                      never double-send), Message-ID per recipient for reply
//                      threading, List-Unsubscribe on optional mail only
//                   6. outcome counted, Amanda's item closed, audited
//   rearm()         at boot and in the existing 8/12/16 Amanda sweep: re-arms
//                   scheduled releases and resumes an interrupted send.
//   sweep()         the same, plus a once-only report of a release that is
//                   overdue or held (Amanda's oversight).
// ============================================================================
const crypto = require('crypto');
const P = require('./policy');
const A = require('./audience');
const R = require('./render');
const C = require('./controls');

const BATCH = 100;
const LEASE_TTL = 600;
const HOLDER = `${process.env.RENDER_INSTANCE_ID || require('os').hostname()}:${process.pid}`;
const DOMAIN = (process.env.BROADCAST_MESSAGE_ID_DOMAIN || 'bedrocktx.com').replace(/[^a-z0-9.-]/gi, '');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

function db() { const { createClient } = require('@supabase/supabase-js'); return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY); }

async function lease(supabase, id) {
  const r = await supabase.rpc('scheduler_try_lease', { p_job: `campaign_send:${id}`, p_holder: HOLDER, p_ttl_seconds: LEASE_TTL });
  if (r.error) throw Object.assign(new Error(`one-runner control unavailable: ${r.error.message}`), { code: 'lease_unavailable' });
  return r.data === true;
}
async function unlease(supabase, id) {
  try { await supabase.rpc('scheduler_release_lease', { p_job: `campaign_send:${id}`, p_holder: HOLDER }); } catch (_) { /* expires on its own */ }
}

async function audit(supabase, campaign, { action, actorUserId, actorName, reason, previous = null, next = null }) {
  if (!actorUserId) { console.warn(`[broadcast] audit skipped (no actor) campaign=${campaign.id} action=${action}`); return; }
  await require('../../audit/record_event').recordAuditEvent(supabase, {
    community_id: campaign.target_community_id || null, actor_user_id: actorUserId, actor_name: actorName || null,
    entity_type: 'email_campaign', entity_id: campaign.id, action, previous_value: previous, new_value: next,
    reason, record_ownership: 'association_record',
  });
}

async function amandaNote(supabase, campaign, { close = false, note, nextAction, due } = {}) {
  if (!campaign.objective_id) return;
  const O = require('../../team/objectives');
  if (close) await O.closeObjective(supabase, campaign.objective_id, { reason: note, actor: 'amanda' });
  else await O.advanceObjective(supabase, campaign.objective_id, { nextAction: nextAction || note, nextActionDue: due, actor: 'amanda', note });
}

/** Hold an approved release for a new approval (nothing sent). */
async function holdForReapproval(supabase, campaign, why) {
  const { error } = await supabase.from('email_campaigns').update({
    status: 'pending_approval', approved_at: null, approved_by_user_id: null, approved_by_persona: null, approved_by_name: null, approved_preview_hash: null,
    notes: `${campaign.notes ? campaign.notes + '\n' : ''}[${now()}] Release held: ${why}`,
  }).eq('id', campaign.id).in('status', ['approved', 'scheduled']);
  if (error) console.error(`[broadcast] hold of ${campaign.id} not recorded: ${error.message}`);
  require('../../email/delivery_window').disarm(`campaign:${campaign.id}`);
  await audit(supabase, campaign, { action: 'broadcast_release_held', actorUserId: campaign.approved_by_user_id || campaign.created_by_user_id, actorName: campaign.approved_by_name, reason: why });
  await amandaNote(supabase, campaign, { note: `Release held: ${why}. Needs the owner's approval again.`, nextAction: 'Owner re-approval (preview again)' });
  console.warn(`[broadcast] ${campaign.id} held for re-approval: ${why}`);
}

/** Message headers for one recipient. */
function headersFor(campaign, rec, unsubscribeUrl) {
  const h = { 'Message-ID': `<bc.${rec.id}@${DOMAIN}>`, 'X-Entity-Ref-ID': `bc.${rec.id}` };
  if (campaign.notice_class === 'optional' && unsubscribeUrl) {
    h['List-Unsubscribe'] = `<${unsubscribeUrl}>`;
    h['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }
  return h;
}

/** From: the community's name at the verified sending address. */
function fromFor(communityName) {
  const raw = process.env.RESEND_FROM_EMAIL || '';
  const m = raw.match(/<([^>]+)>/);
  const addr = (m ? m[1] : raw).trim();
  if (!addr) return undefined;
  const name = String(communityName || 'Your Association').replace(/["<>\r\n]/g, '').slice(0, 70);
  return `"${name}" <${addr}>`;
}

async function writeLedger(supabase, campaign, rows) {
  const ins = rows.map((r) => ({
    campaign_id: campaign.id, contact_id: r.contact_id, property_id: r.property_id, email: r.email,
    recipient_full_name: r.recipient_full_name, recipient_first_name: r.recipient_first_name,
    community_id: r.community_id, community_name: r.community_name, community_legal_name: r.community_legal_name,
    recipient_role: r.recipient_role, channel: r.channel,
    status: r.channel === 'portal' ? 'published' : r.status, suppression_reason: r.suppression_reason, needs_paper: !!r.needs_paper,
  }));
  for (let i = 0; i < ins.length; i += 500) {
    // eslint-disable-next-line no-await-in-loop
    const { error } = await supabase.from('email_campaign_recipients').insert(ins.slice(i, i + 500));
    if (error) throw Object.assign(new Error(`recipient ledger not written: ${error.message}`), { code: 'ledger_write_failed' });
  }
}

async function counts(supabase, id) {
  const out = {};
  for (const st of ['queued', 'sending', 'sent', 'delivered', 'failed', 'bounced', 'complained', 'suppressed', 'skipped', 'published']) {
    // eslint-disable-next-line no-await-in-loop
    const r = await supabase.from('email_campaign_recipients').select('id', { count: 'exact', head: true }).eq('campaign_id', id).eq('status', st);
    if (r.error) throw r.error;
    out[st] = r.count || 0;
  }
  const p = await supabase.from('email_campaign_recipients').select('id', { count: 'exact', head: true }).eq('campaign_id', id).eq('needs_paper', true);
  if (p.error) throw p.error;
  out.needs_paper = p.count || 0;
  return out;
}

/** Send every queued (or interrupted) email row of a campaign. */
async function fanOut(supabase, campaign, { sendBatch, pace = 600 } = {}) {
  const sender = sendBatch || require('../../notifications/email').sendEmailBatch;
  const { communities } = await A.scopeCommunities(supabase, { ...campaign, notice_class: 'essential_association' }).catch(() => ({ communities: [] }));
  const commById = new Map(communities.map((c) => [c.id, c]));
  const logo = new Map();
  const base = require('../../portal/public_host').portalLinkBase(null);
  // Replies go to an ingested teammate mailbox (Claire by default), never a no-reply address, so they enter
  // Communications through the shared two-way messaging layer.
  const replyTo = campaign.reply_to_mailbox || process.env.BROADCAST_REPLY_TO || require('../../email/mailboxes').CLAIRE_MAILBOX || 'claire@bedrocktx.com';
  // Interrupted batches first, with their original key: Resend sends a key once.
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { data: stuck, error } = await supabase.from('email_campaign_recipients').select('*')
      .eq('campaign_id', campaign.id).eq('channel', 'email').eq('status', 'sending').order('id').limit(BATCH);
    if (error) throw error;
    let batch = stuck || [];
    let key = batch.length ? batch[0].batch_key : null;
    if (key) batch = batch.filter((r) => r.batch_key === key);
    if (!batch.length) {
      // eslint-disable-next-line no-await-in-loop
      const q = await supabase.from('email_campaign_recipients').select('*')
        .eq('campaign_id', campaign.id).eq('channel', 'email').eq('status', 'queued').order('id').limit(BATCH);
      if (q.error) throw q.error;
      batch = q.data || [];
      if (!batch.length) return;
      key = `bc:${campaign.id}:${crypto.createHash('sha256').update(batch.map((r) => r.id).join(',')).digest('hex').slice(0, 24)}`;
      // eslint-disable-next-line no-await-in-loop
      const m = await supabase.from('email_campaign_recipients').update({ status: 'sending', batch_key: key })
        .in('id', batch.map((r) => r.id)).eq('status', 'queued');
      if (m.error) throw m.error;
    }
    if (!(await lease(supabase, campaign.id))) throw Object.assign(new Error('lost the send lease'), { code: 'lease_lost' });
    const msgs = [];
    for (const r of batch) {
      const comm = commById.get(r.community_id) || null;
      if (comm && comm.logo_storage_path && !logo.has(comm.id)) logo.set(comm.id, await R.resolveLogoUrl(supabase, comm.logo_storage_path));
      const out = R.renderFor(campaign, r, comm, { logoUrl: comm ? logo.get(comm.id) : null, base, reply_hint: 'Reply to this email to reach the management team.' });
      msgs.push({ rec: r, subject: out.subject, msg: {
        to: r.email, subject: out.subject, html: out.html, text: out.text, from: fromFor(r.community_name), replyTo,
        headers: headersFor(campaign, r, out.unsubscribe_url), communityId: r.community_id,
        tags: [{ name: 'module', value: 'broadcast' }, { name: 'campaign', value: String(campaign.id).replace(/[^a-zA-Z0-9_-]/g, '') }],
      } });
    }
    let res = await sender(msgs.map((m) => m.msg), { idempotencyKey: key });
    if (!res.ok && (res.status === 429 || res.status >= 500)) { await wait(5000); res = await sender(msgs.map((m) => m.msg), { idempotencyKey: key }); }
    const upd = msgs.map(({ rec, subject }, i) => {
      const x = (res.results || [])[i] || { ok: false, error: 'no result' };
      // Same keys on every row: PostgREST bulk upsert needs a uniform shape.
      const row = { id: rec.id, campaign_id: campaign.id, rendered_subject: subject, sent_at: null, resend_message_id: null, message_id: null, suppression_reason: null, error: null };
      if (x.ok) return { ...row, status: 'sent', sent_at: now(), resend_message_id: x.vendor_message_id, message_id: `<bc.${rec.id}@${DOMAIN}>` };
      if (x.suppressed) return { ...row, status: 'suppressed', suppression_reason: 'demo_blocked' };
      return { ...row, status: 'failed', error: String(x.error || 'send failed').slice(0, 500) };
    });
    const w = await supabase.from('email_campaign_recipients').upsert(upd, { onConflict: 'id' });
    if (w.error) throw Object.assign(new Error(`delivery results not recorded: ${w.error.message}`), { code: 'results_write_failed' });
    if (pace) await wait(pace);
  }
}

async function finish(supabase, campaign) {
  const c = await counts(supabase, campaign.id);
  const sent = c.sent + c.delivered + c.bounced + c.complained;
  const emailing = (campaign.channels || ['email']).includes('email');
  const status = !emailing ? 'sent' : c.failed === 0 ? 'sent' : (sent === 0 ? 'failed' : 'partial_failure');
  const { error } = await supabase.from('email_campaigns').update({
    status, completed_at: now(), sent_at: campaign.sent_at || now(),
    total_recipients: sent + c.failed, delivered_count: c.delivered, failed_count: c.failed,
    suppressed_count: c.suppressed + c.skipped, bounced_count: c.bounced, complained_count: c.complained, paper_needed_count: c.needs_paper,
  }).eq('id', campaign.id);
  if (error) throw error;
  const summary = `Sent ${sent} email${sent === 1 ? '' : 's'}${c.failed ? `, ${c.failed} failed` : ''}, ${c.suppressed + c.skipped} not emailed (reasons on the recipient list)${c.published ? `, posted to ${c.published} lot${c.published === 1 ? '' : 's'} in the portal` : ''}${c.needs_paper ? `, ${c.needs_paper} lot${c.needs_paper === 1 ? '' : 's'} need the mailed notice` : ''}.`;
  await audit(supabase, campaign, { action: 'broadcast_sent', actorUserId: campaign.approved_by_user_id || campaign.created_by_user_id, actorName: campaign.approved_by_name, reason: summary, next: { status, ...c } });
  await amandaNote(supabase, campaign, c.needs_paper || c.failed
    ? { note: summary, nextAction: c.needs_paper ? `Mail the required notice to ${c.needs_paper} lot(s) (needs-paper list)` : 'Review failed sends' }
    : { close: true, note: summary });
  return { status, counts: c, summary };
}

/**
 * Release one campaign. Safe to call more than once: one runner holds the
 * lease; a finished campaign is a no-op; an interrupted one resumes.
 */
async function release(id, { supabase = db(), sendBatch = null, pace = 600 } = {}) {
  if (!(await lease(supabase, id))) return { ok: false, busy: true };
  try {
    const { data: campaign, error } = await supabase.from('email_campaigns').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!campaign) return { ok: false, error: 'not_found' };
    // Ed 2026-12-04: a campaign from before this engine is never resumed or released automatically.
    if (C.isLegacy(campaign)) return { ok: false, legacy: true, reason: 'legacy campaign: needs explicit authorization (close it, or copy it into a new broadcast)' };
    if (campaign.status === 'sending') {   // resume an interrupted send
      // The release switch also stops a resume: turned off mid-send, the rest waits (status stays 'sending').
      const { communities: scoped } = await A.scopeCommunities(supabase, campaign).catch(() => ({ communities: [] }));
      if (!scoped.length || scoped.some((c) => !C.releaseAllowedFor(c).allowed)) return { ok: false, paused: true, reason: 'release_off' };
      await fanOut(supabase, campaign, { sendBatch, pace });
      return { ok: true, resumed: true, ...(await finish(supabase, campaign)) };
    }
    if (!['approved', 'scheduled'].includes(campaign.status)) return { ok: false, error: 'not_releasable', status: campaign.status };
    if (campaign.scheduled_for && Date.parse(campaign.scheduled_for) > Date.now() + 5000) return { ok: false, error: 'not_due', scheduled_for: campaign.scheduled_for };
    if (!campaign.approved_preview_hash) { await holdForReapproval(supabase, campaign, 'no approved preview on record'); return { ok: false, held: true }; }

    // Former clients and wind-down: checked again at release.
    const ledger = await A.buildLedger(supabase, campaign);
    if (ledger.refused.length && !ledger.communities.length) {
      const why = ledger.refused.map((r) => r.reason).join(' ');
      await supabase.from('email_campaigns').update({ status: 'cancelled', cancelled_reason: why }).eq('id', id);
      await audit(supabase, campaign, { action: 'broadcast_cancelled', actorUserId: campaign.approved_by_user_id || campaign.created_by_user_id, actorName: campaign.approved_by_name, reason: `Not sent: ${why}` });
      await amandaNote(supabase, campaign, { close: true, note: `Not sent: ${why}` });
      return { ok: false, cancelled: true, reason: why };
    }
    // Master release switch (BROADCAST_RELEASE): off = demo associations only. Checked again at release,
    // so a switch turned off after approval holds the broadcast for re-approval instead of sending.
    const blocked = ledger.communities.filter((c) => !C.releaseAllowedFor(c).allowed);
    if (blocked.length) {
      await holdForReapproval(supabase, campaign, `Broadcast Communications is not released for ${blocked.map((c) => c.name).join(', ')}`);
      return { ok: false, held: true, reason: 'release_off' };
    }
    if (!ledger.cross_check.ok) { await holdForReapproval(supabase, campaign, `lot count check failed (${ledger.cross_check.lots_read} read, ${ledger.cross_check.lots_counted} counted)`); return { ok: false, held: true }; }
    const hash = P.previewHash(campaign, ledger.rows);
    if (hash !== campaign.approved_preview_hash) {
      await holdForReapproval(supabase, campaign, 'the recipients or content changed after approval');
      return { ok: false, held: true, reason: 'preview_changed' };
    }
    // Claim the release before writing anything (a second caller sees 'sending').
    const claim = await supabase.from('email_campaigns').update({ status: 'sending', sent_at: now(),
      published_at: (campaign.channels || []).includes('portal') ? now() : null }).eq('id', id).in('status', ['approved', 'scheduled']).select('id');
    if (claim.error) throw claim.error;
    if (!claim.data || !claim.data.length) return { ok: false, error: 'already_claimed' };
    await writeLedger(supabase, campaign, ledger.rows);
    await fanOut(supabase, { ...campaign, status: 'sending' }, { sendBatch, pace });
    return { ok: true, ...(await finish(supabase, campaign)) };
  } catch (e) {
    console.error(`[broadcast] release ${id} failed: ${e.message}`);
    return { ok: false, error: e.message };
  } finally {
    await unlease(supabase, id);
  }
}

/** Arm the one-shot timer for a scheduled campaign (delivery_window, no poller). */
function arm(campaign) {
  const DW = require('../../email/delivery_window');
  DW.arm(`campaign:${campaign.id}`, campaign.scheduled_for || now(), (k) => release(String(k).replace(/^campaign:/, '')).then(() => undefined));
}

/** Boot and sweep: re-arm scheduled releases, resume interrupted sends. */
// Ed 2026-12-04: dormant while the feature is off or migration 660 is missing. No query, no log
// spam: with BROADCAST_RELEASE off the scheduler does nothing at all (demo tests release on approve,
// which does not depend on the scheduler); a missing table is logged once and rechecked after 6h.
function dormantReason(env = process.env) {
  if (C.releaseMode(env) !== 'on') return 'release_off';
  if (C.tablesKnownMissing()) return 'tables_missing';
  return null;
}

async function rearm(supabase = db(), { env = process.env } = {}) {
  const dormant = dormantReason(env);
  if (dormant) return { skipped: dormant, dormant: true };
  const { data, error } = await supabase.from('email_campaigns')
    .select('id, status, scheduled_for, approved_preview_hash, submitted_preview_hash')
    .in('status', ['scheduled', 'sending']).order('id').limit(200);
  if (error) {
    if (C.tablesMissingError(error) || /permission denied|does not exist|schema cache/i.test(error.message)) {
      C.markTablesMissing(error);
      return { skipped: 'tables_missing', dormant: true };
    }
    throw error;
  }
  let armed = 0, resumed = 0, legacy = 0;
  for (const c of data || []) {
    // A campaign from the old Email Blast never resumes on its own (Ed: explicit authorization).
    if (C.isLegacy(c)) { legacy++; continue; }
    if (c.status === 'scheduled') { arm(c); armed++; } else {
      // eslint-disable-next-line no-await-in-loop
      const r = await release(c.id, { supabase });
      if (!r.busy) resumed++;
    }
  }
  if (armed || resumed) console.log(`[broadcast] re-armed ${armed} scheduled, resumed ${resumed} interrupted`);
  if (legacy) console.warn(`[broadcast] ${legacy} legacy campaign(s) left untouched; they need explicit authorization (Broadcasts, Legacy)`);
  return { armed, resumed, legacy };
}

/** Amanda's sweep: re-arm, resume, and report an overdue release once. */
async function sweep(supabase = db(), { send = null, graceMs = 15 * 60000, env = process.env } = {}) {
  const out = await rearm(supabase, { env });
  if (out.skipped) return out;
  const { data, error } = await supabase.from('email_campaigns').select('id, subject_template, scheduled_for, status, notes')
    .eq('status', 'scheduled').lt('scheduled_for', new Date(Date.now() - graceMs).toISOString()).order('id').limit(50);
  if (error) throw error;
  const late = (data || []).filter((c) => !/\[overdue reported\]/.test(c.notes || ''));
  if (send && late.length) {
    const text = ['Broadcasts that missed their scheduled release (Amanda):', '',
      ...late.map((c) => `- "${String(c.subject_template).slice(0, 80)}" was due ${new Date(c.scheduled_for).toLocaleString('en-US', { timeZone: 'America/Chicago' })} Central`),
      '', 'Open trustEd: Communications, Broadcasts'].join('\n');
    const r = await send({ subject: `Broadcasts: ${late.length} release(s) overdue`, text });
    if (r && r.ok) for (const c of late) await supabase.from('email_campaigns').update({ notes: `${c.notes ? c.notes + '\n' : ''}[overdue reported] ${now()}` }).eq('id', c.id);
  }
  return { ...out, overdue: late.length };
}

module.exports = { release, arm, rearm, sweep, dormantReason, fanOut, finish, headersFor, fromFor, counts, holdForReapproval, _BATCH: BATCH };

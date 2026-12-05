// E2E for Broadcasts (corrective PR fix/broadcast-release-controls, migration 660). Drama Creek only.
// Real delivery only to the Resend test address delivered@resend.dev (Deploy Check Buyer (demo),
// lot DC-40-007). A second demo lot proves the demo guard: its owner's address must be recorded as
// demo_blocked, never sent.
//
// NO SIMULATED APPROVAL (Ed 2026-12-04). The harness prepares and submits; Ed approves in
// Communications > Broadcasts. Then `verify` checks what happened.
//
//   node --env-file=.env scripts/e2e_broadcast_drama_creek.js . prepare     -> prints CAMPAIGN_ID; waits for Ed
//   node --env-file=.env scripts/e2e_broadcast_drama_creek.js . verify <id>  -> after Ed's approval click
//
// Needs: 660 applied, the branch deployed, BROADCAST_RELEASE unset (off), so only demo can send.
const [W0, MODE, ID] = process.argv.slice(2);
const W = require('path').resolve(W0 || '.');
const { createClient } = require('@supabase/supabase-js');
const s = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const P = require(W + '/lib/comms/broadcast/policy');
const A = require(W + '/lib/comms/broadcast/audience');
const { prepareBroadcast } = require(W + '/lib/comms/broadcast/prepare');
const DC = 'dc100000-0000-4000-a000-000000000000';
const TEST_LOT = '69a1015e-0772-46a9-b9e9-e826e33f895f';
const must = (r, what) => { if (r.error) throw new Error(`${what}: ${r.error.message}`); return r.data; };

async function prepare() {
  const own = must(await s.from('property_ownerships').select('property_id, contacts:contact_id(primary_email)')
    .is('end_date', null).neq('property_id', TEST_LOT).not('contact_id', 'is', null).limit(400), 'ownerships');
  const lots = must(await s.from('properties').select('id').eq('community_id', DC).limit(1000), 'lots');
  const dcLots = new Set(lots.map((l) => l.id));
  const other = own.find((o) => dcLots.has(o.property_id) && o.contacts && o.contacts.primary_email && !/@resend\.dev$/i.test(o.contacts.primary_email));
  if (!other) throw new Error('no second demo lot with an email');

  const { campaign, warnings } = await prepareBroadcast(s, {
    scope: 'single_community', target_community_id: DC, audience: 'owners_only',
    notice_class: 'optional', notice_category: 'community_news', channels: ['email', 'portal'],
    audience_filter: { property_ids: [TEST_LOT, other.property_id] },
    subject_template: 'TEST (Drama Creek demo): pool opens Saturday',
    body_html_template: '<h2>Pool opens Saturday</h2><p>Hi {{recipient_first_name}},</p><p>This is a <b>test</b> of Broadcasts for the demo community.</p><script>alert(1)</script>',
    prepared_by_persona: 'amanda', source_type: 'manual',
  }, {});
  console.log('1. draft', campaign.id, campaign.status, 'script kept?', /script/i.test(campaign.body_html_template), 'warnings', warnings.length);

  const ledger = await A.buildLedger(s, campaign);
  console.log('2. cross_check', JSON.stringify(ledger.cross_check), 'email', JSON.stringify(ledger.counts.email), 'portal', ledger.counts.portal.lots);
  for (const r of ledger.rows) console.log('   ', r.channel, r.email || '-', r.status, r.suppression_reason || '');
  const hash = P.previewHash(campaign, ledger.rows);

  // Negative: the database refuses an approval with no named approver (no service-role bypass).
  const bypass = await s.from('email_campaigns').update({ status: 'approved', approved_at: new Date().toISOString(), approved_preview_hash: hash, approved_by_name: 'bypass attempt' }).eq('id', campaign.id);
  console.log('3. unnamed approval refused by the database?', !!bypass.error, bypass.error ? bypass.error.message : 'NOT REFUSED (FAIL)');

  // Submit (not an approval): same as POST /:id/submit.
  must(await s.from('email_campaigns').update({ status: 'pending_approval', approval_required: true, approval_reasons: P.approvalReasons({ campaign, emailRecipients: 1 }).concat('approval_required_all'),
    submitted_at: new Date().toISOString(), submitted_preview_hash: hash }).eq('id', campaign.id).eq('status', 'draft'), 'submit');
  console.log('4. submitted for approval, preview', hash.slice(0, 12));
  console.log('CAMPAIGN_ID', campaign.id, ' -> Ed: Communications > Broadcasts, open it, Preview, Approve.');
}

async function verify(id) {
  const c = must(await s.from('email_campaigns').select('status, approved_by_user_id, approved_by_persona, approved_by_name, approved_at, submitted_preview_hash, approved_preview_hash, sent_at, completed_at, delivered_count, failed_count, suppressed_count').eq('id', id).single(), 'campaign');
  console.log('5. campaign', JSON.stringify(c));
  console.log('   approved by a person?', !!c.approved_by_user_id, ' hash bound to the submitted preview?', c.approved_preview_hash === c.submitted_preview_hash);
  const rows = must(await s.from('email_campaign_recipients').select('channel, email, status, suppression_reason, resend_message_id, message_id').eq('campaign_id', id).order('channel'), 'ledger');
  for (const r of rows) console.log('6.', r.channel, r.email || '-', r.status, r.suppression_reason || '', r.resend_message_id || '', r.message_id || '');
  const sent = rows.find((r) => r.resend_message_id);
  if (sent && process.env.RESEND_API_KEY) {
    const r = await fetch(`https://api.resend.com/emails/${sent.resend_message_id}`, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } });
    const j = await r.json();
    console.log('7. resend says', r.status, j.to, j.last_event, j.subject);
  }
}

(MODE === 'verify' ? verify(ID) : prepare()).catch((e) => { console.error('E2E FAILED:', e.message); process.exit(1); });

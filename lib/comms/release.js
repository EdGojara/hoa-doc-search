// ============================================================================
// lib/comms/release.js  (Ed Gojara 2026-12-04: "Do not enable the new functionality
// for actual homeowners until I authorize the release.")
// ----------------------------------------------------------------------------
// The ONE release gate for two-way homeowner messaging. Until Ed releases it
// (HOMEOWNER_MESSAGING_RELEASE=on on Render), a real association gets none of the new
// behaviour that reaches a homeowner:
//   * no automatic AI reply (portal: lib/comms/portal_responder; email: lib/comms/claire_email),
//   * no AI-authored conversation message (lib/comms/threads.postToThread),
//   * no conversation notification email (staff replies are recorded without the email),
//   * no staff-started portal conversation (api/email_triage /compose channel 'portal').
// Demo associations are released for testing: their email stays behind the demo guard
// (lib/demo/outbound_guard), which lets through only the configured Bedrock test mailboxes.
// What existed before (portal messages land in the hub with an Amanda item) is unchanged.
// Fails closed: a failed demo lookup counts as not released.
// ============================================================================

function releasedEverywhere(env = process.env) {
  return String(env.HOMEOWNER_MESSAGING_RELEASE || '').trim().toLowerCase() === 'on';
}

/** -> { released: boolean, why } */
async function released(communityId, { env = process.env, demo = null } = {}) {
  if (releasedEverywhere(env)) return { released: true, why: 'released' };
  if (!communityId) return { released: false, why: 'not_released' };
  try {
    const isDemo = await (demo || require('../demo/demo_guard').isDemoCommunity)(communityId);
    return isDemo ? { released: true, why: 'demo_association' } : { released: false, why: 'not_released' };
  } catch (e) {
    console.warn('[comms/release] demo check failed (not released):', e.message);
    return { released: false, why: 'not_released' };
  }
}

module.exports = { released, releasedEverywhere };

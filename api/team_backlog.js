// ============================================================================
// api/team_backlog.js  (Ed 2026-12-02: Reese works her historical mail on demand)
// ----------------------------------------------------------------------------
// Mounted at /api/team/backlog. Signed-in Bedrock staff or the owner only. No scheduler, no polling: each call works
// ONE message or one held draft (lib/team/reese_backlog).
//
//   POST /work                         { email_id }        Reese works one backlog message; her reply is a HELD draft
//   POST /drafts/:id/verify-release    {}                  Amanda's step: verify the evidence (completion gate), then
//                                                          release a reply to staff; a reply outside Bedrock stays for a person
// ============================================================================
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { requireStaff, isOwnerIdentity } = require('./_require_admin');
const { safeErrorMessage } = require('./_safe_error');

const router = express.Router();
router.use(express.json({ limit: '16kb' }));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The signed-in person as a principal for the engine (owner portfolio-wide, staff as staff). */
function requesterOf(u) {
  const P = require('../lib/lookups/principal');
  const id = u && u.user && u.user.id;
  if (!id) return null;
  if (isOwnerIdentity(u)) return { kind: 'owner', email: u.email, name: u.full_name || null, principal: P.ownerPrincipal({ user: { id }, full_name: u.full_name || null }) };
  if (!['staff', 'admin'].includes(String(u.role || '').toLowerCase())) return null;
  return { kind: 'staff', email: u.email, name: u.full_name || null, principal: P.staffPrincipal({ user_id: id, name: u.full_name || null, verified: true }) };
}

router.post('/work', async (req, res) => {
  const u = await requireStaff(req, res); if (!u) return;
  const requester = requesterOf(u);
  if (!requester) return res.status(403).json({ error: 'staff_only' });
  const emailId = String((req.body && req.body.email_id) || '').trim();
  if (!UUID.test(emailId)) return res.status(400).json({ error: 'email_id_required' });
  try {
    const r = await require('../lib/team/reese_backlog').workBacklogItem(supabase, { emailId, requester, deps: { initiatedBy: req.body && req.body.initiated_by === 'claude_code' ? 'claude_code' : null } });
    res.status(r.ok ? 200 : (['message_not_found'].includes(r.error) ? 404 : 409)).json(r);
  } catch (err) {
    console.error('[team_backlog] work failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/drafts/:id/verify-release', async (req, res) => {
  const u = await requireStaff(req, res); if (!u) return;
  if (!requesterOf(u)) return res.status(403).json({ error: 'staff_only' });
  if (!UUID.test(String(req.params.id || ''))) return res.status(400).json({ error: 'draft_queue_id_required' });
  try {
    const r = await require('../lib/team/reese_backlog').verifyAndRelease(supabase, { draftId: req.params.id, deps: { releasedBy: u.email || null } });   // the person who released it
    res.status(r.ok ? 200 : 409).json(r);
  } catch (err) {
    console.error('[team_backlog] verify-release failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

module.exports = router;

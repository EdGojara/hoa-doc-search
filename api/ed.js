// ============================================================================
// api/ed.js  (Ed 2026-08-29)
// ----------------------------------------------------------------------------
// The owner command center's cross-domain endpoints. GET /pending aggregates
// everything gated on Ed into ONE prioritized to-do, from a set of SOURCES —
// each source a small block that returns items in a common shape. New gates
// plug in as a source; the screen never changes. Owner-only.
// ============================================================================
const express = require('express');
const router = express.Router();
const { createClient } = require('@supabase/supabase-js');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const { requireOwner } = require('./_require_admin');

// GET /api/ed/pending — the unified pending list. Each source returns
// { key, icon, label, count, stakes_cents?, action, note? }. Sorted by stakes.
router.get('/pending', async (req, res) => {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  const sources = [];

  // Source 1 — invoices a manager approved that are waiting on Ed to release.
  try {
    const { data } = await supabase.from('ap_invoices')
      .select('total_cents, ap_invoice_approvals(action)')
      .eq('status', 'awaiting_approval').limit(500);
    let n = 0, sum = 0;
    for (const inv of (data || [])) {
      const a = inv.ap_invoice_approvals || [];
      if (a.find((x) => x.action === 'approved') && !a.find((x) => x.action === 'released_for_payment')) { n += 1; sum += Number(inv.total_cents || 0); }
    }
    if (n > 0) sources.push({ key: 'invoices', icon: '💵', label: 'Invoices awaiting your approval', count: n, stakes_cents: sum, action: '/ed.html' });
  } catch (e) { /* source best-effort */ }

  // Source 2 — team-drafted replies waiting on human review (the exception queue).
  try {
    const { data } = await supabase.from('outbound_email_drafts')
      .select('id').eq('status', 'draft').limit(1000);
    const n = (data || []).length;
    if (n > 0) sources.push({ key: 'drafts', icon: '✉️', label: 'Team drafts awaiting review', count: n, action: '/draft-queue.html' });
  } catch (e) { /* pre-migration or empty — skip */ }

  // Source 3 — builder ARC submissions still needing a decision.
  try {
    const { data } = await supabase.from('builder_applications')
      .select('id').eq('status', 'received').limit(1000);
    const n = (data || []).length;
    if (n > 0) sources.push({ key: 'builder_arc', icon: '📐', label: 'Builder ARC submissions to review', count: n, action: '/builder-arc-review.html' });
  } catch (e) { /* skip */ }

  // Source 4 — Kat's monthly accounting runs (recognition, interest, bank
  // reconciliations) prepared, held or failed: each needs a person.
  try {
    const { data, error } = await supabase.from('accounting_runs').select('id, status').in('status', ['prepared', 'held', 'failed']).limit(500);
    if (error) throw error;
    const n = data.length; const bad = data.filter((r) => r.status !== 'prepared').length;
    if (n > 0) sources.push({ key: 'accounting_runs', icon: '🧮', label: `Kat's accounting runs awaiting you${bad ? ` (${bad} held or failed)` : ''}`, count: n, action: '/ed.html#runsTile' });
  } catch (e) { console.warn('[ed] accounting runs source failed:', e.message); }

  // Legal invoice treatments ready for the owner's Approve Treatment (Ed 2026-12-01: seven Canyon Gate drafts waited
  // since October because no queue showed them). Ready = a draft whose active allocations are all decided (none
  // needs_review): it needs only his approval. Drafts with open decisions are counted separately so nothing stalls unseen.
  try {
    const { data: all, error } = await supabase.from('legal_invoice_reviews').select('id, revision, community_id, updated_at').eq('status', 'draft').limit(500);
    if (error) throw error;
    // Only associations Bedrock currently keeps the books for (a former client's drafts are not his work).
    const life = {};
    for (const cid of [...new Set((all || []).map((d) => d.community_id))]) life[cid] = (await require('../lib/community/lifecycle').canDo('financials', cid)).allowed;
    const drafts = (all || []).filter((d) => life[d.community_id]);
    if ((drafts || []).length) {
      const { data: al, error: ae } = await supabase.from('legal_invoice_allocations').select('review_id, revision, classification, amount_cents').in('review_id', drafts.map((d) => d.id)).eq('is_active', true);
      if (ae) throw ae;
      const rev = new Map(drafts.map((d) => [d.id, d.revision]));
      const by = {};
      for (const a of al || []) { if (a.revision != null && rev.get(a.review_id) != null && a.revision !== rev.get(a.review_id)) continue; const x = (by[a.review_id] = by[a.review_id] || { open: 0, cents: 0, n: 0 }); x.n += 1; x.cents += Number(a.amount_cents || 0); if (a.classification === 'needs_review') x.open += 1; }
      const ready = Object.values(by).filter((x) => x.n && !x.open); const open = Object.values(by).filter((x) => x.open);
      if (ready.length) sources.push({ key: 'legal_treatments', icon: '⚖️', label: 'Legal invoice treatments ready for your approval', count: ready.length, stakes_cents: ready.reduce((t, x) => t + x.cents, 0), action: '/app/financial/legal' });
      if (open.length) sources.push({ key: 'legal_treatments_open', icon: '⚖️', label: 'Legal invoice treatments with an open decision (bankruptcy, ownership, documentation)', count: open.length, stakes_cents: open.reduce((t, x) => t + x.cents, 0), action: '/app/financial/legal' });
    }
  } catch (e) { console.warn('[ed] legal treatments source failed:', e.message); }

  sources.sort((a, b) => (b.stakes_cents || 0) - (a.stakes_cents || 0) || b.count - a.count);
  res.json({ sources });
});

module.exports = router;

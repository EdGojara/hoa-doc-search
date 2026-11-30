// ============================================================================
// lib/accounting/lineless_voids.js  (2026-11-29, close check GL-02)
// ----------------------------------------------------------------------------
// A posted journal-entry header with NO lines (the zero-total header defect) has no GL effect, but close check
// GL-02 blocks every period through it, and rightly: a counted entry must carry its lines. The ordinary void
// posts a reversal, and a lineless header has nothing to reverse. Migration 615 adds the one engine path
// (gl_void_lineless_entry); this module plans Kat's journal-entry run items for it (void_lineless_journal_entry_id,
// correction class), one per header, each with its evidence. Nothing here posts or voids.
//
// When the conversion neutralized such a header (CONV-*-NEUT-*, reversing lines the GL never had), the header
// is voided only once that neutralization has itself been corrected (scripts/prepare_neutralization_corrections.js,
// linked in journal_entry_corrections) or voided: until then the GL is still wrong and the header is the evidence.
// ============================================================================
const day = (d) => String(d || '').slice(0, 10);
const money = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

/** PURE: the run item voiding one lineless header. h = { header, neutralization?, correcting? } */
function voidItem(h) {
  const o = h.header; const n = h.neutralization || null; const c = h.correcting || null;
  const neutText = n ? ` The conversion's ${n.reference} reversed it anyway (lines the GL never had) and was itself ${c ? `reversed by ${c.reference}` : 'voided'}, so the GL effect is already right.` : '';
  return {
    id: `linelessvoid-${o.reference}`.slice(0, 120),
    label: `Void ${o.reference}: a posted header with no lines (no GL effect)`,
    void_lineless_journal_entry_id: o.id,
    void_reason: `${o.reference} is a posted header with no lines (the zero-total header defect): it has no GL effect, so it is voided without a reversal to clear close check GL-02.`,
    evidence: {
      basis: `${o.reference} dated ${day(o.posting_date)} is a posted journal-entry header with no journal lines (header total ${money(o.total_debits_cents)}), so it never moved the GL.${neutText} Voiding the header writes no reversal and changes no balance.`,
      source: `journal_entry:${o.id}`, journal_entry_id: o.id,
      ...(n ? { neutralization_journal_entry_id: n.id } : {}), ...(c ? { correcting_journal_entry_id: c.id } : {}),
    },
  };
}

/**
 * Plan the voids for a community: every posted header with no lines (or only those named in refs). Read-only.
 * -> { items, waiting: [{ reference, why }], skipped: [{ reference, why }] }
 */
async function plan(supabase, communityId, { refs = null } = {}) {
  let headers;
  if (refs && refs.length) {
    headers = await must(supabase.from('journal_entries').select('id, reference, posting_date, status, total_debits_cents, journal_entry_lines(count)').eq('community_id', communityId).in('reference', refs).limit(500), 'headers');
    const found = new Set(headers.map((h) => h.reference));
    for (const r of refs) if (!found.has(r)) throw Object.assign(new Error(`${r} is not an entry of this community`), { code: 'not_found' });
  } else {
    headers = await require('../db/fetch_all').fetchAllQuery(() => supabase.from('journal_entries').select('id, reference, posting_date, status, total_debits_cents, journal_entry_lines(count)').eq('community_id', communityId).eq('status', 'posted'), { orderBy: 'id' });
  }
  const lineCount = (h) => Number(((h.journal_entry_lines || [])[0] || {}).count || 0);
  const items = []; const waiting = []; const skipped = [];
  for (const h of headers.sort((a, b) => String(a.reference).localeCompare(String(b.reference)))) {
    if (h.status === 'voided') { skipped.push({ reference: h.reference, why: 'already voided' }); continue; }
    if (h.status !== 'posted') { skipped.push({ reference: h.reference, why: `${h.status}, not posted` }); continue; }
    if (lineCount(h) > 0) { if (refs && refs.length) skipped.push({ reference: h.reference, why: `has ${lineCount(h)} line(s); not a lineless header` }); continue; }
    const neuts = await must(supabase.from('journal_entries').select('id, reference, status').eq('community_id', communityId).eq('reverses_je_id', h.id).like('reference', 'CONV-%-NEUT-%').limit(5), 'neutralizations');
    const live = neuts.find((n) => n.status === 'posted') || null;
    let correcting = null;
    if (live) {
      const link = await must(supabase.from('journal_entry_corrections').select('correcting_je_id').eq('community_id', communityId).eq('corrected_je_id', live.id).limit(1), 'neutralization correction');
      if (!link.length) { waiting.push({ reference: h.reference, why: `the conversion's ${live.reference} reversed it and is not corrected yet; run scripts/prepare_neutralization_corrections.js first` }); continue; }
      correcting = (await must(supabase.from('journal_entries').select('id, reference, status').eq('id', link[0].correcting_je_id).limit(1), 'correcting entry'))[0] || null;
      if (!correcting || correcting.status !== 'posted') { waiting.push({ reference: h.reference, why: `the correction of ${live.reference} is not posted` }); continue; }
    }
    items.push(voidItem({ header: h, neutralization: live || neuts[0] || null, correcting }));
  }
  return { community_id: communityId, items, waiting, skipped };
}

module.exports = { plan, voidItem };

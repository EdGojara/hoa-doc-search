// ============================================================================
// lib/accounting/neutralization_corrections.js  (2026-11-29, from Kat's subledger rollout)
// ----------------------------------------------------------------------------
// The conversion neutralized every trustEd-native entry dated before the cutover (CONV-*-NEUT-*: Vantaca is
// authoritative through the conversion date). Some of those entries had a header and NO lines (the zero-total
// header defect: LOPF's four 7/28 Barker Cypress MUD entries). Neutralizing them reversed lines the GL never had,
// so the neutralization itself moved the converted balances (LOPF: AP 2000 debited, 5205 and 5890 credited).
//
// The correction is the exact reversal of each such neutralization, dated the neutralization's own date (the
// converted month, so the conversion balances are restored where they were broken), prepared as a Kat
// journal-entry run item: every AP / control line names the neutralization line it corrects (corrects_line_id:
// the engine records it as an unsupported correction, which only reduces a line that has no subsidiary detail),
// and the item names the entry it corrects (corrects_journal_entry_id: journal_entry_corrections link). The run
// validates the mirror (journal_entry_runs.mirrorsNeutralization) and the standing authority decides it (a
// back-dated correction goes to Amanda's review). Nothing here posts.
// ============================================================================
const day = (d) => String(d || '').slice(0, 10);
const money = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

/** PURE: one run item reversing a neutralization of a lineless entry. n = { neut, original, lines: [{ id, account_number, debit_cents, credit_cents, control }] } */
function correctionItem(n) {
  const lines = n.lines.map((l) => ({ account_number: String(l.account_number), debit_cents: Number(l.credit_cents || 0), credit_cents: Number(l.debit_cents || 0),
    memo: `Reverse ${n.neut.reference} line (${n.original.reference} never had lines)`, ...(l.control ? { corrects_line_id: l.id } : {}) })).filter((l) => l.debit_cents || l.credit_cents);
  const ap = n.lines.filter((l) => l.control).reduce((t, l) => t + Number(l.debit_cents || 0) - Number(l.credit_cents || 0), 0);
  return {
    id: `neutfix-${n.neut.reference}`.slice(0, 120),
    label: `Reverse ${n.neut.reference}: it neutralized ${n.original.reference}, which never had lines`,
    posting_date: day(n.neut.posting_date),
    description: `Correct ${n.neut.reference}: the conversion neutralized ${n.original.reference} (${day(n.original.posting_date)}), an entry with a header and no lines, so it reversed lines the GL never had`.slice(0, 300),
    corrects_journal_entry_id: n.neut.id,
    lines,
    evidence: {
      basis: `${n.original.reference} dated ${day(n.original.posting_date)} has no journal lines (header total ${money(n.original.total_debits_cents)}, the zero-total header defect), so it never moved the GL. The conversion's ${n.neut.reference} reversed it anyway, posting ${n.lines.length} lines (control account net ${money(ap)}) that the converted balances never contained. This entry reverses ${n.neut.reference} exactly, account by account, on its own date, restoring the converted balances; each control-account line names the neutralization line it corrects.`,
      source: `journal_entry:${n.neut.id}`, journal_entry_id: n.neut.id, neutralized_journal_entry_id: n.original.id,
    },
  };
}

/** Find every conversion neutralization of an entry with no lines, not yet corrected. Read-only. */
async function plan(supabase, communityId) {
  const neuts = await must(supabase.from('journal_entries').select('id, reference, posting_date, status, reverses_je_id, description').eq('community_id', communityId).like('reference', 'CONV-%-NEUT-%').not('reverses_je_id', 'is', null).eq('status', 'posted').order('reference').limit(5000), 'neutralizations');
  const out = []; const already = [];
  const { data: ctl, error: ce } = await supabase.from('gl_control_accounts').select('account_id').eq('community_id', communityId);
  const control = new Set(ce ? [] : (ctl || []).map((r) => r.account_id));
  for (const n of neuts) {
    const { count, error } = await supabase.from('journal_entry_lines').select('id', { count: 'exact', head: true }).eq('journal_entry_id', n.reverses_je_id);
    if (error) throw new Error(`neutralized entry lines: ${error.message}`);
    if (count !== 0) continue;
    const original = (await must(supabase.from('journal_entries').select('id, reference, posting_date, status, total_debits_cents').eq('id', n.reverses_je_id).limit(1), 'neutralized entry'))[0];
    const lines = (await must(supabase.from('journal_entry_lines').select('id, account_id, debit_cents, credit_cents, chart_of_accounts(account_number)').eq('journal_entry_id', n.id).order('line_number'), 'neutralization lines'))
      .map((l) => ({ id: l.id, account_id: l.account_id, account_number: l.chart_of_accounts && l.chart_of_accounts.account_number, debit_cents: Number(l.debit_cents || 0), credit_cents: Number(l.credit_cents || 0), control: control.has(l.account_id) }));
    if (!lines.length) continue;
    const linked = await must(supabase.from('journal_entry_corrections').select('correcting_je_id').eq('community_id', communityId).eq('corrected_je_id', n.id).limit(1), 'correction links');
    if (linked.length) { already.push({ neutralization: n.reference, corrected_by: linked[0].correcting_je_id }); continue; }
    out.push(correctionItem({ neut: n, original, lines }));
  }
  return { community_id: communityId, items: out, already };
}

module.exports = { plan, correctionItem };

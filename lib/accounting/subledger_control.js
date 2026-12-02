// ============================================================================
// lib/accounting/subledger_control.js  (Ed 2026-11-28: control accounts)
// ----------------------------------------------------------------------------
// Ed: "GL accounts supported by subsidiary ledgers are system-controlled accounts ... Kat should
// continuously verify subsidiary ledger integrity, and Amanda should treat any discrepancy as a
// critical system exception. Reconcile AR and prepaid assessments separately."
//
// The ONE implementation of the subsidiary-ledger invariant, used by the close controls (AR-01 / AR-02 /
// AP-01), Kat's integrity monitor and the correction preparation. Nothing here posts.
//
// THE INVARIANT, per association and date d (owner level, dated by tenure as of d):
//   owner position (the one homeowner subsidiary ledger, homeowner_transactions, committed, dated <= d):
//     due(o)    = every row of owner o except charges not yet due on d
//     notdue(o) = charges posted by d whose due date is after d
//   targets: receivable = max(0, due) + notdue          prepaid = -max(0, -due)   (credit balances negative)
//            an owner whose tenure ended before d sits in the former-owner accounts where the association
//            has them (1310 receivable / 2410 payable); otherwise in 1300 / 2400.
//   AR      GL 1300 (as of d)  ==  sum of current owners' receivable targets
//   PREPAID GL 2400            ==  sum of current owners' prepaid targets          (reconciled separately)
//   FORMER  GL 1310 / 2410     ==  sum of former owners' targets
//   AP      GL 2000 / 20100    ==  sum of open AP invoices (total - paid) recorded by d
//   TRANSACTION level: every control line carries subsidiary detail equal to it (gl_subledger_details;
//            the database proves it at commit after migration 600); every owner's detail per position
//            equals that owner's target.
// A line posted before the engine is supported by its history link (recordHistoryLinks); one that cannot be
// linked to an owner is reported, by entry, as unsupported, never balanced away.
//
// THE OLD METHOD (replaced): AR-01 compared GL as of a month end with former-owner balances as of TODAY
// (an undated view) and split current / former by today's tenure. That produced false differences
// (Waterview 8/31 and 7/31) where the dated tie is exact.
// ============================================================================
const { fetchAllQuery } = require('../db/fetch_all');

const day = (d) => String(d || '').slice(0, 10);
const money = (c) => { const n = Number(c || 0) / 100; const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; };
const counts = (je) => !!je && (je.status === 'posted' || (je.status === 'voided' && !!je.void_reversal_je_id));
const HOMEOWNER = ['receivable', 'prepaid', 'former_receivable', 'former_payable'];
async function must(q, what) { const { data, error } = await q; if (error) throw Object.assign(new Error(`${what}: ${error.message}`), { code: error.code }); return data; }

// ---------------------------------------------------------------- pure rules (mirrored by gl_post_entry)
/** The positions an owner posts to on a date. registry: { position -> account_id }. */
function positionsFor(tenure, onDate, registry) {
  // no tenure record: a prior owner the conversion carried without a lot or dates (owner key 'vantaca:<account>')
  const former = !tenure || !!(tenure.end_date && day(tenure.end_date) < day(onDate));
  const rec = former && registry.former_receivable ? 'former_receivable' : 'receivable';
  let pre = former && registry.former_payable ? 'former_payable' : 'prepaid';
  if (!registry[pre]) pre = rec;
  return { rec, pre, former };
}

/**
 * PURE. Classify one owner amount at the owner level (the same rule the database applies).
 *   amount > 0 (charge, refund, credit transferred out): due now -> the owner's prepaid is applied first,
 *                the rest is receivable; due later -> receivable until its due date.
 *   amount < 0 (receipt, credit): pays the due receivable first, the rest is prepaid.
 * Returns { receivable_cents, prepaid_cents } (signed GL effects).
 */
function classify({ amount_cents, due_cents, due_date = null, posting_date }) {
  const a = Number(amount_cents); const due = Number(due_cents || 0);
  if (a > 0) {
    const pre = due_date && day(due_date) > day(posting_date) ? 0 : Math.min(a, Math.max(0, -due));
    return { receivable_cents: a - pre, prepaid_cents: pre };
  }
  const rec = -Math.min(-a, Math.max(0, due));
  return { receivable_cents: rec, prepaid_cents: a - rec };
}

/** PURE. The owner's due / not-yet-due position on a date from their rows. */
function ownerPosition(rows, asOf) {
  let due = 0; let notdue = 0;
  for (const r of rows) {
    if (day(r.transaction_date) > asOf) continue;
    const a = Number(r.amount_cents);
    if (a > 0 && day(r.due_date || r.transaction_date) > asOf) notdue += a; else due += a;
  }
  return { due, notdue };
}

/** PURE. Owner targets per position (signed GL effects) on a date. */
function ownerTargets(rows, tenure, asOf, registry) {
  const { due, notdue } = ownerPosition(rows, asOf);
  const { rec, pre, former } = positionsFor(tenure, asOf, registry);
  const t = {};
  const add = (p, v) => { if (v) t[p] = (t[p] || 0) + v; };
  add(rec, Math.max(0, due) + notdue);
  add(pre, -Math.max(0, -due));
  return { targets: t, due, notdue, former, rec, pre, balance: due + notdue };
}

/**
 * PURE. The classification moves that bring an owner's detail to its targets without changing the owner's
 * balance. diff = target - detail per position; positive diffs are debits, negative are credits; paired
 * greedily. Whatever cannot be paired is an owner-level difference (the owner's detail does not equal
 * the owner's balance): it is REPORTED, never moved.
 */
function classificationMoves(targets, detail) {
  const ps = [...new Set([...Object.keys(targets), ...Object.keys(detail)])];
  const dr = []; const cr = [];
  for (const p of ps) { const d = (targets[p] || 0) - (detail[p] || 0); if (d > 0) dr.push([p, d]); else if (d < 0) cr.push([p, -d]); }
  const moves = [];
  while (dr.length && cr.length) {
    const a = Math.min(dr[0][1], cr[0][1]);
    moves.push({ debit_position: dr[0][0], credit_position: cr[0][0], amount_cents: a });
    dr[0][1] -= a; cr[0][1] -= a;
    if (!dr[0][1]) dr.shift(); if (!cr[0][1]) cr.shift();
  }
  const unpaired = dr.reduce((t, x) => t + x[1], 0) - cr.reduce((t, x) => t + x[1], 0);
  return { moves, owner_difference_cents: unpaired };
}

// ---------------------------------------------------------------- loaders
/** position -> account_id (and the reverse) from the registry; before migration 599, derived the same way. */
async function loadRegistry(supabase, communityId) {
  const { data, error } = await supabase.from('gl_control_accounts').select('account_id, position, subledger, chart_of_accounts(account_number)').eq('community_id', communityId);
  let rows;
  if (error) {
    if (!/gl_control_accounts|PGRST205|42P01/.test(`${error.code} ${error.message}`)) throw new Error(`control registry: ${error.message}`);
    rows = [];
    const roles = await must(supabase.from('community_account_roles').select('role, account_id, chart_of_accounts(account_number, community_id)').eq('community_id', communityId).in('role', ['homeowner_ar', 'prepaid_assessments']), 'roles');
    for (const r of roles) if (r.chart_of_accounts && r.chart_of_accounts.community_id === communityId) rows.push({ account_id: r.account_id, position: r.role === 'homeowner_ar' ? 'receivable' : 'prepaid', subledger: 'homeowner', chart_of_accounts: r.chart_of_accounts });
    const coa = await must(supabase.from('chart_of_accounts').select('id, account_number, is_summary').eq('community_id', communityId).in('account_number', ['1310', '2410', '20100', '2000']), 'chart');
    for (const a of coa.filter((x) => !x.is_summary)) {
      if (a.account_number === '1310') rows.push({ account_id: a.id, position: 'former_receivable', subledger: 'homeowner', chart_of_accounts: a });
      if (a.account_number === '2410') rows.push({ account_id: a.id, position: 'former_payable', subledger: 'homeowner', chart_of_accounts: a });
    }
    const ap = coa.filter((x) => !x.is_summary && ['20100', '2000'].includes(x.account_number)).sort((x) => (x.account_number === '20100' ? -1 : 1))[0];
    if (ap) rows.push({ account_id: ap.id, position: 'payable', subledger: 'ap', chart_of_accounts: ap });
  } else rows = data || [];
  const byPosition = {}; const byAccount = {}; const numbers = {};
  for (const r of rows) { byPosition[r.position] = r.account_id; byAccount[r.account_id] = r.position; numbers[r.position] = r.chart_of_accounts && r.chart_of_accounts.account_number; }
  return { byPosition, byAccount, numbers, installed: !error };
}

async function loadTenures(supabase, communityId) {
  return fetchAllQuery(() => supabase.from('ownership_tenures').select('id, property_id, start_date, end_date, kind, vantaca_account_id').eq('community_id', communityId));
}

/** Committed owner-ledger rows of the community, each with its owner (tenure stamp, else the tenure owning the property that day). */
async function loadOwnerRows(supabase, communityId, tenures) {
  const batches = await fetchAllQuery(() => supabase.from('transaction_upload_batches').select('id, status, uploaded_by').eq('community_id', communityId));
  const committed = new Map(batches.filter((b) => b.status === 'committed').map((b) => [b.id, b]));
  // due_date arrives with migration 599; before it every charge is due on its date.
  const cols = 'id, source_batch_id, property_id, tenure_id, vantaca_account_id, transaction_date, amount_cents, txn_type, charge_category, raw_row_jsonb, description';
  const { error: dueErr } = await supabase.from('homeowner_transactions').select('due_date').limit(1);
  const raw = await fetchAllQuery(() => supabase.from('homeowner_transactions').select(dueErr ? cols : `${cols}, due_date`).eq('community_id', communityId));
  const byProp = {};
  for (const t of tenures) (byProp[t.property_id] = byProp[t.property_id] || []).push(t);
  // the Vantaca account, when exactly one tenure of the community carries it (a prior owner's history)
  const byVantaca = {};
  for (const t of tenures) if (t.vantaca_account_id) (byVantaca[t.vantaca_account_id] = byVantaca[t.vantaca_account_id] || []).push(t);
  const ownerOf = (r) => {
    if (r.tenure_id) return r.tenure_id;
    const d = day(r.transaction_date);
    // the same rule as the database (gl_row_owner, migration 602): no recorded start covers every date to its end;
    // the latest start wins, ties by id
    const t = (byProp[r.property_id] || []).filter((x) => day(x.start_date) <= d && (!x.end_date || day(x.end_date) >= d))
      .sort((a, b) => (day(a.start_date) === day(b.start_date) ? (a.id < b.id ? -1 : 1) : (day(b.start_date) < day(a.start_date) ? -1 : 1)))[0];
    if (t) return t.id;
    const v = byVantaca[r.vantaca_account_id] || [];
    if (v.length === 1) return v[0].id;
    // A prior owner the conversion carried with no lot or dates established: the owner is the Vantaca account itself.
    return r.vantaca_account_id ? `vantaca:${r.vantaca_account_id}` : null;
  };
  return raw.filter((r) => committed.has(r.source_batch_id)).map((r) => ({ ...r, due_date: r.due_date || null, owner: ownerOf(r), batch: committed.get(r.source_batch_id) }));
}

/** Counted lines on the given accounts (all dates). */
async function loadLines(supabase, communityId, accountIds) {
  const out = [];
  for (const id of accountIds) {
    const rows = await fetchAllQuery(() => supabase.from('journal_entry_lines')
      .select('id, journal_entry_id, line_number, account_id, debit_cents, credit_cents, property_id, vendor_id, memo, journal_entries!inner(id, community_id, reference, posting_date, status, void_reversal_je_id, reverses_je_id, source_module, source_reference, created_at)')
      .eq('account_id', id).eq('journal_entries.community_id', communityId));
    for (const l of rows) if (counts(l.journal_entries)) out.push({ ...l, je: l.journal_entries, net: Number(l.debit_cents || 0) - Number(l.credit_cents || 0), posting_date: day(l.journal_entries.posting_date) });
  }
  return out;
}

async function loadDetails(supabase, communityId) {
  const { error } = await supabase.from('gl_subledger_details').select('id').limit(1);
  if (error) return null;   // before migration 599
  return fetchAllQuery(() => supabase.from('gl_subledger_details').select('id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, property_id, homeowner_transaction_id, ap_invoice_id, corrects_line_id, amount_cents').eq('community_id', communityId));
}

// ---------------------------------------------------------------- history links (lines posted before the engine)
/**
 * The owner detail of every counted homeowner control line posted before the engine, from evidence only:
 *   conversion lump (opening entry, no property): the conversion batch's rows, by owner position as of the
 *     conversion date (current / former tenure) and sign (owed -> receivable, credit -> prepaid); the rule
 *     the conversion used. If the rows do not add up to the lump, the difference is unsupported.
 *   a line whose entry the owner row names (raw journal_entry_id), the check receipt that recorded both,
 *     or the bank-reconciliation batch named by the entry's source reference;
 *   otherwise an exact pairing: same property (when the line has one), same amount, same date, one
 *     candidate each way.
 * Returns { links: [{journal_entry_line_id, homeowner_transaction_id, tenure_id, amount_cents, kind, basis}],
 *           unsupported: [{line, reference, posting_date, account, amount_cents, unsupported_cents, why}],
 *           unlinked_rows: [...] }
 */
async function historyLinkPlan(supabase, communityId, facts = null) {
  const F = facts || await loadFacts(supabase, communityId);
  const { registry, lines, rows, tenures, details } = F;
  const tenureById = Object.fromEntries(tenures.map((t) => [t.id, t]));
  const homeLines = lines.filter((l) => HOMEOWNER.includes(registry.byAccount[l.account_id]));
  const already = new Map(); // line id -> detail sum
  const rowLinked = new Map(); // row id -> linked sum
  const recordedCorrected = {};
  for (const d of details || []) {
    if (d.kind === 'unsupported_correction' && d.corrects_line_id) recordedCorrected[d.corrects_line_id] = (recordedCorrected[d.corrects_line_id] || 0) + Number(d.amount_cents);
    already.set(d.journal_entry_line_id, (already.get(d.journal_entry_line_id) || 0) + Number(d.amount_cents));
    if (d.homeowner_transaction_id && ['history_link', 'conversion_support', 'attached', 'owner_activity'].includes(d.kind)) rowLinked.set(d.homeowner_transaction_id, (rowLinked.get(d.homeowner_transaction_id) || 0) + Number(d.amount_cents));
  }
  const links = [];
  const room = (l) => l.net - (already.get(l.id) || 0) - links.filter((k) => k.journal_entry_line_id === l.id).reduce((t, k) => t + k.amount_cents, 0);
  const rowRoom = (r) => Number(r.amount_cents) - (rowLinked.get(r.id) || 0) - links.filter((k) => k.homeowner_transaction_id && k.homeowner_transaction_id === r.id).reduce((t, k) => t + k.amount_cents, 0);
  const link = (l, r, amount, kind, basis) => { if (!amount) return; links.push({ journal_entry_line_id: l.id, homeowner_transaction_id: r.id, tenure_id: r.owner, amount_cents: amount, kind, basis, _ref: l.je.reference, _pos: registry.byAccount[l.account_id], _date: l.posting_date }); };
  const sameSign = (a, b) => (a > 0 && b > 0) || (a < 0 && b < 0);

  // 1. conversion: the lump lines (and any other unpropertied line dated on or before the conversion date) of each
  //    position are supported by the conversion rows of that position, in line order.
  const convRows = rows.filter((r) => /^conversion:/.test(String(r.batch.uploaded_by || '')));
  const lumps = homeLines.filter((l) => l.je.source_module === 'opening_entry' && !l.property_id);
  const convDate = lumps.length ? lumps.map((l) => l.posting_date).sort()[0] : null;
  const convLines = convDate ? homeLines.filter((l) => !l.property_id && l.posting_date <= convDate) : [];
  const conversion = [];
  if (convLines.length && convRows.length) {
    // Two classification rules a conversion may have used: by row sign, or by each owner's net balance.
    // The one whose position totals match the conversion lines is the conversion's own rule.
    const cr = convRows.filter((x) => day(x.transaction_date) <= convDate);
    const netOf = {};
    for (const r of cr) netOf[r.owner] = (netOf[r.owner] || 0) + Number(r.amount_cents);
    // row_type: the conversion's own labels (balance-forward rows to receivable, credit rows to prepaid,
    // rows it labelled former-owner receivable / refund payable to the former-owner accounts).
    const rowTypePos = (r) => {
      const desc = String(r.description || '');
      if (/^Former-owner receivable/i.test(desc) && registry.byPosition.former_receivable) return 'former_receivable';
      if (/^Former-owner refund payable/i.test(desc) && registry.byPosition.former_payable) return 'former_payable';
      if (r.txn_type === 'credit' && registry.byPosition.prepaid) return 'prepaid';
      return 'receivable';
    };
    const group = (rule) => {
      const g = {};
      for (const r of cr) {
        const { rec, pre } = positionsFor(tenureById[r.owner], convDate, registry.byPosition);
        const p = rule === 'row_type' ? rowTypePos(r) : (rule === 'sign' ? Number(r.amount_cents) > 0 : (netOf[r.owner] || 0) > 0) ? rec : pre;
        (g[p] = g[p] || []).push(r);
      }
      return g;
    };
    const miss = (g) => [...new Set(convLines.map((l) => registry.byAccount[l.account_id]))].reduce((t, p) => t + Math.abs(convLines.filter((l) => registry.byAccount[l.account_id] === p).reduce((a, l) => a + l.net, 0) - (g[p] || []).reduce((a, r) => a + Number(r.amount_cents), 0)), 0);
    const groups = { sign: group('sign'), row_type: group('row_type'), owner_net: group('owner_net') };
    // the rule under which the most conversion lines are matched exactly, then the smallest total difference
    const exact = (g) => [...new Set(convLines.map((l) => registry.byAccount[l.account_id]))].filter((p) => convLines.filter((l) => registry.byAccount[l.account_id] === p).reduce((a, l) => a + l.net, 0) === (g[p] || []).reduce((a, r) => a + Number(r.amount_cents), 0)).length;
    const rule = Object.keys(groups).sort((a, b) => (exact(groups[b]) - exact(groups[a])) || (miss(groups[a]) - miss(groups[b])))[0];
    const byPos = groups[rule];
    for (const p of [...new Set(convLines.map((l) => registry.byAccount[l.account_id]))]) {
      const ls = convLines.filter((l) => registry.byAccount[l.account_id] === p).sort((a, b) => (a.je.source_module === 'opening_entry' ? -1 : 1) - (b.je.source_module === 'opening_entry' ? -1 : 1));
      const rs = (byPos[p] || []).filter((r) => r.owner);
      const lineSum = ls.reduce((t, l) => t + l.net, 0);
      const sum = rs.reduce((t, r) => t + Number(r.amount_cents), 0);
      // under the owner-net rule an owner's rows of both signs sit in one position, so the lines must equal them exactly
      const fits = rule !== 'owner_net' ? Math.abs(sum) <= Math.abs(lineSum) && (sum === 0 || Math.sign(sum) === Math.sign(lineSum)) : sum === lineSum;
      // opposite-sign rows first (a credit inside a receivable lump widens its room), then the rows that fill it
      rs.sort((x, y) => (sameSign(Number(x.amount_cents), lineSum) ? 1 : 0) - (sameSign(Number(y.amount_cents), lineSum) ? 1 : 0));
      if (fits) {
        for (const r of rs) {
          for (const l of ls) {
            const left = rowRoom(r); const lr = room(l);
            if (!left) break;
            if (!lr && sameSign(left, l.net)) continue;
            // a row of the line's sign fills its room; a row of the opposite sign (a credit inside a receivable lump) is taken whole
            const a = sameSign(left, l.net) ? Math.sign(left) * Math.min(Math.abs(left), Math.abs(lr)) : left;
            if (!a) continue;
            link(l, r, a, 'conversion_support', `conversion row (${r.batch.uploaded_by}) supports ${l.je.reference} (classified ${({ sign: 'by row sign', row_type: 'by the conversion row type', owner_net: 'by the net balance of the owner' })[rule]})`);
          }
        }
      }
      conversion.push({ rule, references: [...new Set(ls.map((l) => l.je.reference))], position: p, account: registry.numbers[p], line_cents: lineSum, rows: rs.length, rows_cents: sum, linked: fits,
        difference_cents: lineSum - (fits ? sum : 0), ownerless_rows_cents: (byPos[p] || []).filter((r) => !r.owner).reduce((t, r) => t + Number(r.amount_cents), 0) });
    }
  }

  // 2. post-conversion lines
  // every committed row is a candidate (a conversion batch can also carry rows dated after the conversion, e.g. builder billing)
  const live = rows;
  const byJe = {};
  for (const r of live) { const j = r.raw_row_jsonb && r.raw_row_jsonb.journal_entry_id; if (j) (byJe[j] = byJe[j] || []).push(r); }
  const others = homeLines.filter((l) => !convLines.includes(l));
  // check receipts / bank reconciliation: the batch that recorded the entry's owner rows
  const batchOfJe = {};
  try {
    const cr = await fetchAllQuery(() => supabase.from('homeowner_check_receipts').select('id, journal_entry_id, ledger_batch_id').eq('community_id', communityId).not('journal_entry_id', 'is', null));
    for (const c of cr) if (c.ledger_batch_id) (batchOfJe[c.journal_entry_id] = batchOfJe[c.journal_entry_id] || new Set()).add(c.ledger_batch_id);
  } catch (e) { console.warn('[subledger_control] check receipts unreadable for history links:', e.message); }
  for (const l of others) {
    const sr = String(l.je.source_reference || '');
    const m = /^bankrec:([0-9a-f-]{36})/.exec(sr);
    if (m) for (const r of live.filter((x) => String(x.batch.uploaded_by || '') === `bankrec:${m[1]}`)) (byJe[l.journal_entry_id] = byJe[l.journal_entry_id] || []).includes(r) || byJe[l.journal_entry_id].push(r);
    for (const b of batchOfJe[l.journal_entry_id] || []) for (const r of live.filter((x) => x.source_batch_id === b)) (byJe[l.journal_entry_id] = byJe[l.journal_entry_id] || []).includes(r) || byJe[l.journal_entry_id].push(r);
  }
  const jeLines = {};
  for (const l of others) (jeLines[l.journal_entry_id] = jeLines[l.journal_entry_id] || []).push(l);
  for (const [je, ls] of Object.entries(jeLines)) {
    const cands = byJe[je] || [];
    if (!cands.length) continue;
    // exact line <-> row (same property, same amount) first, then fill same-sign lines from the remaining rows
    for (const l of ls) {
      const r = cands.find((x) => rowRoom(x) === room(l) && room(l) !== 0 && (!l.property_id || x.property_id === l.property_id));
      if (r) link(l, r, room(l), 'history_link', `owner row names ${l.je.reference}`);
    }
    for (const r of cands) {
      for (const l of ls) {
        const left = rowRoom(r); const lr = room(l);
        if (!left || !lr || !sameSign(left, lr) || (l.property_id && r.property_id && l.property_id !== r.property_id)) continue;
        const a = Math.sign(left) * Math.min(Math.abs(left), Math.abs(lr));
        link(l, r, a, 'history_link', `owner row names ${l.je.reference} (split across its lines)`);
      }
    }
  }
  // exact pairing for the rest
  const openRows = () => live.filter((r) => rowRoom(r) !== 0);
  for (const l of others) {
    const lr = room(l);
    if (!lr) continue;
    const c = openRows().filter((r) => rowRoom(r) === lr && day(r.transaction_date) === l.posting_date && (!l.property_id || r.property_id === l.property_id));
    if (c.length !== 1) continue;
    const back = others.filter((x) => room(x) === lr && x.posting_date === l.posting_date && (!x.property_id || x.property_id === c[0].property_id));
    if (back.length !== 1) continue;
    link(l, c[0], lr, 'history_link', `exact pairing: same ${l.property_id ? 'property, ' : ''}amount and date`);
  }
  // the same property and amount on any date, when that is the only candidate each way
  for (const l of others) {
    const lr = room(l);
    if (!lr || !l.property_id) continue;
    const c = openRows().filter((r) => rowRoom(r) === lr && r.property_id === l.property_id);
    if (c.length !== 1) continue;
    const back = others.filter((x) => room(x) === lr && x.property_id === l.property_id);
    if (back.length !== 1) continue;
    link(l, c[0], lr, 'history_link', 'exact pairing: same property and amount, the only candidate each way');
  }
  // one owner row recorded for several lines of the same property (e.g. a closing payoff): the lines add up to it
  for (const r of openRows()) {
    const ls = others.filter((l) => l.property_id && l.property_id === r.property_id && room(l) && sameSign(room(l), rowRoom(r)));
    if (ls.length > 1 && ls.reduce((t, l) => t + room(l), 0) === rowRoom(r)) for (const l of ls) link(l, r, room(l), 'history_link', 'the lines of this property add up to the owner row');
  }
  // one line recorded as several owner rows of its property (within a month of the line): the rows add up to it
  for (const l of others) {
    const lr = room(l);
    if (!lr || !l.property_id) continue;
    const near = (r) => Math.abs(Date.parse(day(r.transaction_date)) - Date.parse(l.posting_date)) <= 31 * 864e5;
    const rs = openRows().filter((r) => r.property_id === l.property_id && sameSign(rowRoom(r), lr) && near(r));
    if (rs.length > 1 && rs.reduce((t, r) => t + rowRoom(r), 0) === lr) for (const r of rs) link(l, r, rowRoom(r), 'history_link', 'the owner rows of this property add up to the line');
  }
  // a reversal of a line that has no owner detail removes exactly that unsupported amount (a voided fee pair)
  const corrections = [];
  const byId = Object.fromEntries(homeLines.map((l) => [l.id, l]));
  for (const l of others.filter((x) => x.je.reverses_je_id)) {
    const lr = room(l);
    if (!lr) continue;
    const orig = others.find((o) => o.journal_entry_id === l.je.reverses_je_id && o.account_id === l.account_id && room(o) === -lr && (o.property_id || null) === (l.property_id || null)
      && !corrections.some((c) => c.corrects_line_id === o.id));
    if (!orig) continue;
    corrections.push({ journal_entry_line_id: l.id, corrects_line_id: orig.id, amount_cents: lr, kind: 'unsupported_correction', basis: `${l.je.reference} reverses ${orig.je.reference}; neither carried an owner row`, _ref: l.je.reference, _pos: registry.byAccount[l.account_id], _date: l.posting_date });
  }
  for (const c of corrections) { links.push(c); }
  const unsupported = homeLines.map((l) => ({ l, left: room(l) + (recordedCorrected[l.id] || 0) + corrections.filter((c) => c.corrects_line_id === l.id).reduce((t, c) => t + c.amount_cents, 0) })).filter((x) => x.left !== 0).map(({ l, left }) => ({
    journal_entry_line_id: l.id, journal_entry_id: l.journal_entry_id, reference: l.je.reference, posting_date: l.posting_date, source_module: l.je.source_module,
    position: registry.byAccount[l.account_id], account: registry.numbers[registry.byAccount[l.account_id]], property_id: l.property_id || null, line_cents: l.net, unsupported_cents: left }));
  const unlinked_rows = live.filter((r) => rowRoom(r) !== 0 && day(r.transaction_date) >= (convLines[0] ? convLines[0].posting_date : '0000')).map((r) => ({ id: r.id, property_id: r.property_id, tenure_id: r.owner, transaction_date: day(r.transaction_date), amount_cents: Number(r.amount_cents), unlinked_cents: rowRoom(r), source: r.batch.uploaded_by }));
  return { links, unsupported, unlinked_rows, conversion };
}

async function loadFacts(supabase, communityId) {
  const registry = await loadRegistry(supabase, communityId);
  const tenures = await loadTenures(supabase, communityId);
  const rows = await loadOwnerRows(supabase, communityId, tenures);
  const lines = await loadLines(supabase, communityId, Object.keys(registry.byAccount));
  const details = await loadDetails(supabase, communityId);
  return { communityId, registry, tenures, rows, lines, details };
}

// ---------------------------------------------------------------- the invariant
/**
 * The dated invariant for one association. plan: a history-link plan to treat as recorded (before the
 * links are written, e.g. a dry run); otherwise the recorded detail is used.
 */
async function invariant(supabase, communityId, asOf, { facts = null, plan = null, apInvoices = true, extraDetail = [] } = {}) {
  const F = facts || await loadFacts(supabase, communityId);
  const d = day(asOf);
  const { registry, tenures, rows, lines } = F;
  const tenureById = Object.fromEntries(tenures.map((t) => [t.id, t]));
  // GL by position
  const gl = {};
  for (const l of lines) if (l.posting_date <= d) { const p = registry.byAccount[l.account_id]; gl[p] = (gl[p] || 0) + l.net; }
  // owner targets
  const byOwner = {};
  let ownerless = 0;
  for (const r of rows) { if (!r.owner) { if (day(r.transaction_date) <= d) ownerless += Number(r.amount_cents); continue; } (byOwner[r.owner] = byOwner[r.owner] || []).push(r); }
  const target = {}; const ownerTarget = {};
  for (const [o, rs] of Object.entries(byOwner)) {
    const t = ownerTargets(rs, tenureById[o], d, registry.byPosition);
    ownerTarget[o] = t;
    for (const [p, v] of Object.entries(t.targets)) target[p] = (target[p] || 0) + v;
  }
  // detail per owner per position (recorded + planned), lines dated <= d
  const lineDate = Object.fromEntries(lines.map((l) => [l.id, l.posting_date]));
  // A recorded link to a conversion owner with no tenure record (owner key 'vantaca:<account>') stores no tenure
  // (tenure_id is a uuid); its owner is its owner row's owner.
  const rowOwner = Object.fromEntries(rows.map((r) => [r.id, r.owner]));
  const det = [...(F.details || []), ...((plan && plan.links) || []).map((k) => ({ journal_entry_line_id: k.journal_entry_line_id, position: k._pos, tenure_id: k.tenure_id || null, homeowner_transaction_id: k.homeowner_transaction_id || null, amount_cents: k.amount_cents, kind: k.kind, corrects_line_id: k.corrects_line_id || null }))]
    .map((x) => (x.tenure_id || !x.homeowner_transaction_id || !rowOwner[x.homeowner_transaction_id] ? x : { ...x, tenure_id: rowOwner[x.homeowner_transaction_id] }));
  const ownerDetail = {}; let detailNoOwner = 0;
  // extraDetail: classifications prepared but not yet posted ({ position, tenure_id, amount_cents, date }), for planning
  for (const x of extraDetail) if (day(x.date) <= d) { const o = (ownerDetail[x.tenure_id] = ownerDetail[x.tenure_id] || {}); o[x.position] = (o[x.position] || 0) + Number(x.amount_cents); }
  const extraGl = {};
  for (const x of extraDetail) if (day(x.date) <= d) extraGl[x.position] = (extraGl[x.position] || 0) + Number(x.amount_cents);
  for (const [p, v] of Object.entries(extraGl)) gl[p] = (gl[p] || 0) + v;
  for (const x of det) {
    if (!lineDate[x.journal_entry_line_id] || lineDate[x.journal_entry_line_id] > d || x.position === 'payable') continue;
    if (!x.tenure_id) { if (x.kind !== 'unsupported_correction') detailNoOwner += Number(x.amount_cents); continue; }
    const o = (ownerDetail[x.tenure_id] = ownerDetail[x.tenure_id] || {}); o[x.position] = (o[x.position] || 0) + Number(x.amount_cents);
  }
  // unsupported GL (line amounts without detail), dated <= d
  const detByLine = {};
  for (const x of det) detByLine[x.journal_entry_line_id] = (detByLine[x.journal_entry_line_id] || 0) + Number(x.amount_cents);
  const corrected = {};
  for (const x of det) if (x.kind === 'unsupported_correction' && x.corrects_line_id) corrected[x.corrects_line_id] = (corrected[x.corrects_line_id] || 0) + Number(x.amount_cents);
  const unsupported = lines.filter((l) => l.posting_date <= d && HOMEOWNER.includes(registry.byAccount[l.account_id]))
    .map((l) => ({ id: l.id, reference: l.je.reference, posting_date: l.posting_date, position: registry.byAccount[l.account_id], left: l.net - (detByLine[l.id] || 0) + (corrected[l.id] || 0) }))
    .filter((x) => x.left !== 0);
  // owners whose detail differs from their targets
  const owners = new Set([...Object.keys(ownerTarget), ...Object.keys(ownerDetail)]);
  const ownerExceptions = []; const moves = [];
  for (const o of owners) {
    const t = (ownerTarget[o] || { targets: {} }).targets; const x = ownerDetail[o] || {};
    const mv = classificationMoves(t, x);
    if (mv.moves.length || mv.owner_difference_cents) {
      const tn = tenureById[o] || {};
      ownerExceptions.push({ tenure_id: o, property_id: tn.property_id || null, targets: t, detail: x, moves: mv.moves, owner_difference_cents: mv.owner_difference_cents });
      for (const m of mv.moves) moves.push({ tenure_id: o, property_id: tn.property_id || null, ...m });
    }
  }
  const check = (positions, label) => {
    const g = positions.reduce((t, p) => t + (gl[p] || 0), 0); const s = positions.reduce((t, p) => t + (target[p] || 0), 0);
    return { control: label, accounts: positions.filter((p) => registry.byPosition[p]).map((p) => registry.numbers[p]), gl_cents: g, subledger_cents: s, difference_cents: g - s, ties: g === s };
  };
  const out = {
    community_id: communityId, as_of: d, installed: registry.installed,
    ar: check(['receivable'].filter((p) => registry.byPosition[p]), 'AR: GL receivable vs owners\' debit positions'),
    prepaid: check(['prepaid'].filter((p) => registry.byPosition[p]), 'Prepaid: GL prepaid vs owners\' credit positions'),
    former: check(['former_receivable', 'former_payable'].filter((p) => registry.byPosition[p]), 'Former owners: GL former-owner accounts vs ended tenures'),
    total: check(HOMEOWNER.filter((p) => registry.byPosition[p]), 'All homeowner control accounts vs the owner ledger'),
    unsupported_lines: unsupported.map((u) => ({ ...u, unsupported_cents: u.left })),
    unsupported_cents: unsupported.reduce((t, u) => t + u.left, 0),
    owner_exceptions: ownerExceptions, classification_moves: moves,
    ownerless_rows_cents: ownerless, detail_without_owner_cents: detailNoOwner,
    owners_in_credit: Object.entries(ownerTarget).filter(([, t]) => t.due < 0).map(([o, t]) => ({ tenure_id: o, property_id: (tenureById[o] || {}).property_id || null, cents: t.due })),
  };
  if (apInvoices && registry.byPosition.payable) out.ap = await apCheck(supabase, communityId, d, lines.filter((l) => registry.byAccount[l.account_id] === 'payable'));
  out.ok = out.total.ties && out.ar.ties && out.prepaid.ties && out.former.ties && !out.unsupported_lines.length && !moves.length && !ownerExceptions.some((e) => e.owner_difference_cents) && (!out.ap || out.ap.ties);
  return out;
}

/** AP: GL payable as of d vs open invoices recorded by d (total less payments applied by d). */
async function apCheck(supabase, communityId, d, apLines) {
  const glCents = apLines.filter((l) => l.posting_date <= d).reduce((t, l) => t + l.net, 0);
  const inv = await fetchAllQuery(() => supabase.from('ap_invoices').select('id, total_cents, status, invoice_date, posting_journal_entry_id, voided_at, journal_entries:posting_journal_entry_id(posting_date, status, void_reversal_je_id)').eq('community_id', communityId));
  const pays = await fetchAllQuery(() => supabase.from('ap_payment_applications').select('id, invoice_id, applied_cents, ap_payments!inner(payment_date, status, community_id)').eq('ap_payments.community_id', communityId));
  const paid = {};
  for (const p of pays) if (p.ap_payments && day(p.ap_payments.payment_date) <= d && p.ap_payments.status !== 'voided') paid[p.invoice_id] = (paid[p.invoice_id] || 0) + Number(p.applied_cents || 0);
  // A voided posting stays in the GL until its reversal's date, so its invoice is open until then (Ed 2026-12-01:
  // the $100 duplicate whose reversal is dated 12/1 is in the 11/30 GL). An invoice voided by its own status while its
  // posting stays posted was corrected by another entry (Amazon $200.34 moved to Canyon Gate by JE-2026-00426): it is
  // not an open payable.
  const revIds = [...new Set(inv.map((i) => i.journal_entries && i.journal_entries.status === 'voided' && i.journal_entries.void_reversal_je_id).filter(Boolean))];
  const revDate = {};
  for (let k = 0; k < revIds.length; k += 200) {
    const { data, error } = await supabase.from('journal_entries').select('id, posting_date').in('id', revIds.slice(k, k + 200));
    if (error) throw error;
    for (const r of data || []) revDate[r.id] = day(r.posting_date);
  }
  let open = 0; let n = 0;
  for (const i of inv) {
    const je = i.journal_entries;
    if (!je || !counts(je) || day(je.posting_date) > d) continue;
    if (je.status === 'voided') { const rd = revDate[je.void_reversal_je_id]; if (!rd || rd <= d) continue; }
    else if (i.status === 'voided' || i.voided_at) continue;
    open += Number(i.total_cents || 0) - (paid[i.id] || 0); n++;
  }
  return { control: 'AP: GL payable vs open invoices', gl_cents: glCents, subledger_cents: -open, difference_cents: glCents + open, ties: glCents === -open, invoices: n };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** PURE: a planned history link as gl_record_history_links takes it: tenure_id only when it is a tenure (a uuid). */
function linkPayload(k) { return { ...k, tenure_id: k.tenure_id && UUID.test(String(k.tenure_id)) ? k.tenure_id : null }; }

/** PURE. A short report line for a person or Amanda. */
function summarize(r) {
  const parts = [];
  for (const k of ['ar', 'prepaid', 'former', 'total']) if (r[k] && r[k].accounts.length && !r[k].ties) parts.push(`${r[k].control}: GL ${money(r[k].gl_cents)} vs subledger ${money(r[k].subledger_cents)} (difference ${money(r[k].difference_cents)})`);
  if (r.ap && !r.ap.ties) parts.push(`${r.ap.control}: GL ${money(r.ap.gl_cents)} vs ${money(r.ap.subledger_cents)} (difference ${money(r.ap.difference_cents)})`);
  if (r.unsupported_lines.length) parts.push(`${r.unsupported_lines.length} control line(s) carry ${money(r.unsupported_cents)} without subsidiary detail (${[...new Set(r.unsupported_lines.map((u) => u.reference))].slice(0, 6).join(', ')})`);
  if (r.classification_moves.length) parts.push(`${r.classification_moves.length} owner balance(s) sit in the wrong position (${money(r.classification_moves.reduce((t, m) => t + m.amount_cents, 0))})`);
  const od = r.owner_exceptions.filter((e) => e.owner_difference_cents);
  if (od.length) parts.push(`${od.length} owner account(s) whose GL detail differs from the owner ledger (${money(od.reduce((t, e) => t + e.owner_difference_cents, 0))})`);
  return parts.length ? parts.join('; ') : `Ties at ${r.as_of}: AR, prepaid${r.former && r.former.accounts.length ? ', former owners' : ''}${r.ap ? ', AP' : ''}; every control line carries its subsidiary detail.`;
}

module.exports = { linkPayload, classify, ownerPosition, ownerTargets, positionsFor, classificationMoves, loadRegistry, loadFacts, historyLinkPlan, invariant, apCheck, summarize, HOMEOWNER, counts };

#!/usr/bin/env node
// Amanda's assessment readiness report (Ed 2026-12-02, lib/statements/readiness) and the one-critical-per-association
// rule of Kat's subledger integrity check (lib/accounting/subledger_monitor.supersedeOlder). Synthetic data only.
const assert = require('assert');
const RD = require('../lib/statements/readiness');
const SM = require('../lib/accounting/subledger_monitor');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);

const C = { WV: 'c-wv', LOPF: 'c-lopf', CG: 'c-cg', SCR: 'c-scr', QR: 'c-qr', AM: 'c-am' };
const LB = { bank: 'Test Bank', association_code: '999', remittance_verified: true, scanline_verified: true };
function baseFacts(over = {}) {
  return {
    year: 2027, today: '2026-12-02',
    communities: RD.ASSOCIATIONS.map((a) => ({ id: C[a.code], name: a.name, portal_active: false, portal_module_config: {} })),
    rates: ['WV', 'LOPF', 'CG'].map((k) => ({ community_id: C[k], annual_amount_cents: 50000 })),
    budgets: [{ community_id: C.WV, status: 'draft' }],
    configs: ['WV', 'LOPF', 'CG'].map((k) => ({ id: `cfg-${k}`, community_id: C[k], params: { rate_cents: 50000, due_date: '2027-01-15', notice_text: 'Synthetic notice text', announcement: { notice_text: 'x' }, announcement_approved: { evidence: 'email e-1' }, rate_approval: { type: 'document', id: `doc-${k}` } }, created_at: '2026-12-02T10:00:00Z' })),
    runs: [], samples: ['WV', 'LOPF', 'CG'].map((k) => ({ id: `smp-${k}`, community_id: C[k], mode: 'preview', status: 'built', built_at: '2026-12-02T18:00:00Z', summary: { statements: 5 }, params: { sample_preview: { count: 5 } } })),
    cutoffs: ['WV', 'LOPF', 'CG'].map((k) => ({ id: `cut-${k}`, community_id: C[k], subject_key: `balance_cutoff:${C[k]}:2027`, subject_refs: { balance_cutoff: { state: 'confirmed', cutoff_date: '2026-12-02', receipts_through: '2026-12-02', interest_run_ids: [], adjustment_run_ids: [], open_items: [] } } })),
    holds: [], corrections: [], enforcement: [], prepared_runs: [], due_rules: [], integrity: [],
    payments_through: { [C.WV]: '2026-11-30', [C.LOPF]: '2026-11-30', [C.CG]: '2026-11-30', [C.SCR]: '2026-11-30', [C.QR]: '2026-06-05', [C.AM]: null },
    font: true,
    jobs: { amanda_statement_hold_review: { last_run: '2026-12-02T14:00:00Z', ok: true }, kat_subledger_integrity: { last_run: '2026-12-02T11:00:00Z', ok: true } },
    lockboxes: { 'Waterview Estates': LB, 'Lakes of Pine Forest': LB, 'Canyon Gate at Cinco Ranch': LB, 'Still Creek Ranch': LB },
    ...over,
  };
}
const assoc = (r, code) => r.associations.find((a) => a.code === code);
const rowOf = (a, key) => a.rows.find((r) => r.key === key);

check('a clean association with every input recorded is ready to build; the budget never blocks', () => {
  const r = RD.assess(baseFacts());
  const wv = assoc(r, 'WV');
  assert.strictEqual(wv.status, 'ready_for_authorization');
  assert.deepStrictEqual(wv.blockers.print, ['Final statement run'], 'only the run itself remains');
  assert.strictEqual(rowOf(wv, 'budget').blocks.length, 0);
  assert.strictEqual(rowOf(wv, 'run').owner, 'Amanda');
});
check('SCR and QR without a confirmed rate wait on the board and never block the others; AM is not in this mailing', () => {
  const r = RD.assess(baseFacts());
  assert.strictEqual(assoc(r, 'SCR').status, 'board_pending');
  assert.strictEqual(assoc(r, 'QR').status, 'board_pending');
  assert.strictEqual(assoc(r, 'AM').status, 'not_in_cycle');
  assert.strictEqual(assoc(r, 'LOPF').status, 'ready_for_authorization');
  assert.ok(r.ed_items.some((i) => i.key === 'rate:SCR') && r.ed_items.some((i) => i.key === 'rate:QR'));
  assert.ok(!r.ed_items.some((i) => i.key === 'rate:AM'), 'August Meadows is not escalated');
  assert.ok(!r.ed_items.some((i) => i.key === 'lockbox:QR'), 'no lockbox escalation before QR has a rate');
});
check('the missing OCR-A font blocks print everywhere and is one Ed item', () => {
  const r = RD.assess(baseFacts({ font: false }));
  assert.strictEqual(assoc(r, 'WV').status, 'not_ready');
  assert.ok(assoc(r, 'CG').blockers.print.includes('Production font installation (licensed OCR-A)'));
  assert.strictEqual(r.ed_items.filter((i) => i.key === 'ocr_font').length, 1);
});
check('scheduler jobs that have not run are an Ed item (SCHEDULER_ENABLED)', () => {
  const r = RD.assess(baseFacts({ jobs: {} }));
  assert.ok(r.ed_items.some((i) => i.key === 'job:amanda_statement_hold_review'));
  assert.ok(r.ed_items.some((i) => i.key === 'job:kat_subledger_integrity'));
});
check('routine holds belong to Reese and block only those lots; restricted holds go to Ed one item per hold', () => {
  const holds = [
    { id: 'h1', community_id: C.WV, account_number: '90000001', reason_category: 'address', reason: 'mail returned undeliverable', assigned_to: 'reese', follow_up_due: '2026-12-05', objective_id: 'o1' },
    { id: 'h2', community_id: C.WV, account_number: '90000002', reason_category: 'legal', reason: 'with collections counsel', assigned_to: 'Ed (with counsel)', follow_up_due: '2026-12-08', objective_id: 'o2' },
    { id: 'h3', community_id: C.WV, account_number: '90000003', reason_category: 'address', reason: 'reserved by the owner', reserved_for_owner: true },
  ];
  const r = RD.assess(baseFacts({ holds }));
  const wv = assoc(r, 'WV');
  assert.strictEqual(rowOf(wv, 'holds_routine').owner, 'Reese');
  assert.deepStrictEqual(rowOf(wv, 'holds_routine').blocks, ['mail']);
  assert.strictEqual(rowOf(wv, 'holds_restricted').lots, 2);
  assert.strictEqual(wv.status, 'ready_for_authorization', 'held lots stay out of the print file; the batch still builds');
  assert.deepStrictEqual(r.ed_items.filter((i) => i.hold_id).map((i) => i.hold_id).sort(), ['h2', 'h3']);
  assert.strictEqual(rowOf(wv, 'holds_followup').lots, 1, 'the reserved hold has no owner, deadline or objective yet');
});
check('a rate in the batch config that differs from the confirmed rate blocks print', () => {
  const f = baseFacts(); f.configs[0].params.rate_cents = 49999;
  const r = RD.assess(f);
  assert.ok(assoc(r, 'WV').blockers.print.includes('Batch inputs (rate, due date, notice, insert)'));
});
check('prepared runs, stale receipts, an open integrity exception and a proposed correction are owned and dated', () => {
  const r = RD.assess(baseFacts({
    prepared_runs: [{ id: 'run-0001-x', community_id: C.CG, process: 'interest', period_month: '2026-11-01' }],
    payments_through: { ...baseFacts().payments_through, [C.CG]: '2026-11-20' },
    integrity: [{ id: 'obj-old', community_id: C.CG, subject_key: `subledger_integrity:${C.CG}:2026-11-28`, next_action: 'x' }, { id: 'obj-new', community_id: C.CG, subject_key: `subledger_integrity:${C.CG}:2026-12-01`, next_action: 'AR differs' }],
    corrections: [{ id: 'corr-0001-x', community_id: C.CG, property_id: 'p1', operation: 'repoint_ownership' }],
  }));
  const cg = assoc(r, 'CG');
  assert.strictEqual(cg.status, 'not_ready');
  assert.strictEqual(rowOf(cg, 'receipts').owner, 'Kat');
  assert.strictEqual(rowOf(cg, 'prepared_runs').owner, 'Ed');
  assert.ok(/obj-new/.test(rowOf(cg, 'ar_tie').detail), 'the newest open exception is the one reported');
  assert.strictEqual(rowOf(cg, 'corrections').owner, 'Ed');
  for (const k of ['run:run-0001-x', 'correction:corr-0001-x']) assert.ok(r.ed_items.some((i) => i.key === k), k);
  assert.ok(cg.rows.filter((x) => x.state === 'outstanding' && x.blocks.includes('print')).every((x) => x.due === RD.SCHEDULE.inputs_by));
});
check('a built run waits on the owner; an approved one raises the portal release decision', () => {
  let r = RD.assess(baseFacts({ runs: [{ id: 'sr-1', community_id: C.LOPF, status: 'built', built_at: '2026-12-03T15:00:00Z', summary: { statements: 537, total_pay_this_amount: '1.00' } }] }));
  assert.strictEqual(assoc(r, 'LOPF').status, 'awaiting_approval');
  assert.ok(r.ed_items.some((i) => i.key === 'approve_run:sr-1' && i.due === RD.SCHEDULE.approve_by));
  assert.ok(!r.ed_items.some((i) => i.key === 'portal:LOPF'));
  r = RD.assess(baseFacts({ runs: [{ id: 'sr-1', community_id: C.LOPF, status: 'approved', approved_at: '2026-12-04T15:00:00Z' }] }));
  assert.strictEqual(rowOf(assoc(r, 'LOPF'), 'run').owner, 'Amanda');
  assert.ok(r.ed_items.some((i) => i.key === 'portal:LOPF'));
});
check('the bank approval comes from the recorded mail, and the teammate objective left open is flagged for Amanda', () => {
  const evidence = {
    mail: [
      { id: 'm-approve', conversation_id: 'conv1', sender_email: 'onboarding@newfirst.com', subject: 'RE: 2027 statements lockbox format validation', body_preview: 'All coupons have been tested and approved.', received_at: '2026-12-01T14:06:00Z' },
      { id: 'm-cg', conversation_id: 'conv1', sender_email: 'onboarding@newfirst.com', subject: 'RE: 2027 statements lockbox format validation', body_preview: 'Canyon Gate coupons did not have the MICR line', received_at: '2026-11-30T15:00:00Z' },
    ],
    objectives: [{ id: 'obj-lockbox', community_id: null, title: 'NewFirst: lockbox read test of the WV, LOPF and SCR 2027 coupons', status: 'waiting_third_party', owner_persona: 'amanda', opened_at: '2026-11-28T00:00:00Z' }],
    events: [{ objective_id: 'obj-lockbox', at: '2026-11-30T00:00:00Z', kind: 'note', summary: 'sent corrected coupons' }],
  };
  const r = RD.assess(baseFacts({ evidence }));
  for (const k of ['WV', 'LOPF', 'CG', 'SCR']) {
    const lb = rowOf(assoc(r, k), 'lockbox');
    assert.strictEqual(lb.state, 'complete', k);
    assert.ok(/message m-approve/.test(lb.detail), `${k}: cites the approval message`);
  }
  const st = rowOf(assoc(r, 'WV'), 'stale_objectives');
  assert.ok(st && st.owner === 'Amanda' && /obj-lockbox/.test(st.detail) && /m-approve/.test(st.detail));
  assert.ok(!rowOf(assoc(r, 'CG'), 'stale_objectives'), 'the WV/LOPF/SCR objective is not attributed to CG');
  assert.ok(/sent corrected coupons/.test(rowOf(assoc(r, 'WV'), 'lockbox').related[0].last_event));
  assert.strictEqual(RD.bankApproval({ mail: evidence.mail.slice(1), objectives: [] }, 'WV'), null, 'no approval message, no approval');
});
check('READY for the owner needs every condition: one missing item (insert approval, sample, cutoff, rate approval, counsel question, unheld correction) keeps it not ready', () => {
  const r0 = RD.assess(baseFacts());
  assert.ok(r0.ed_items.some((i) => i.key === 'ready:WV:2026-12-02'), 'READY is told to Ed once');
  const variants = [
    (f) => { delete f.configs[0].params.announcement_approved; },
    (f) => { f.samples = f.samples.filter((x) => x.community_id !== C.WV); },
    (f) => { f.cutoffs[0].subject_refs.balance_cutoff.state = 'not_ready'; },
    (f) => { delete f.configs[0].params.rate_approval; },
    (f) => { f.holds = [{ id: 'cr', community_id: C.WV, account_number: '9', reason_category: 'counsel_review', reason: 'counsel to confirm' }]; },
    (f) => { f.corrections = [{ id: 'k1', community_id: C.WV, property_id: 'p-unheld', operation: 'repoint_ownership' }]; },
  ];
  for (const v of variants) { const f = baseFacts(); v(f); const r = RD.assess(f); assert.strictEqual(assoc(r, 'WV').status, 'not_ready', String(v)); assert.ok(!r.ed_items.some((i) => i.key.startsWith('ready:WV'))); }
  const f = baseFacts(); f.corrections = [{ id: 'k1', community_id: C.WV, property_id: 'p-held', operation: 'repoint_ownership' }]; f.holds = [{ id: 'h', community_id: C.WV, property_id: 'p-held', account_number: '8', reason_category: 'ownership', reason: 'held pending correction', reserved_for_owner: true, assigned_to: 'x', follow_up_due: '2026-12-05', objective_id: 'o' }];
  assert.strictEqual(assoc(RD.assess(f), 'WV').status, 'ready_for_authorization', 'a correction whose lot is held does not block the rest');
});
check('Eaglewood is never part of the report', () => {
  assert.ok(!RD.ASSOCIATIONS.some((a) => /eaglewood/i.test(a.name)));
});

// ---- refresh: one objective per association + portfolio; each Ed item sent once
function memDb() {
  const T = { objectives: [] };
  const from = (table) => {
    const st = { f: [], op: 'select', patch: null };
    const ok = (r) => st.f.every(([k, op, v]) => (op === 'eq' ? r[k] === v : op === 'in' ? v.includes(r[k]) : op === 'like' ? String(r[k] || '').startsWith(v.replace('%', '')) : true));
    const exec = () => {
      const rows = T[table] || [];
      if (st.op === 'update') { const hit = rows.filter(ok); hit.forEach((r) => Object.assign(r, st.patch)); return { data: hit, error: null }; }
      return { data: rows.filter(ok), error: null };
    };
    const q = { select() { return q; }, order() { return q; }, limit() { return q; }, eq(k, v) { st.f.push([k, 'eq', v]); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; }, like(k, v) { st.f.push([k, 'like', v]); return q; },
      update(p) { st.op = 'update'; st.patch = p; return q; }, maybeSingle() { const r = exec(); return Promise.resolve({ data: r.data[0] || null, error: null }); }, then(res, rej) { return Promise.resolve(exec()).then(res, rej); } };
    return q;
  };
  let n = 0;
  const request = {
    attachOrOpen: async (_s, a) => { const ex = T.objectives.find((o) => o.subject_key === a.subjectKey && o.status === 'open'); if (ex) return { obj: { ...ex, created: false } };
      const o = { id: `obj-${++n}`, subject_key: a.subjectKey, community_id: a.community ? a.community.id : null, status: 'open', subject_refs: a.refs, title: a.title }; T.objectives.push(o); return { obj: { ...o, created: true } }; },
    logEvent: async () => null,
  };
  return { db: { from }, T, request };
}
check('refresh: one report objective per association plus the portfolio; only urgent items reach Ed, one per pass, each once', async () => {
  const { db, T, request } = memDb();
  const sent = [];
  const send = async (m) => { sent.push(m); };
  // Not urgent: the font, a restricted hold, prepared runs. They stay on the page decision list and are never emailed.
  const facts = baseFacts({ font: false, holds: [{ id: 'h9', community_id: C.CG, account_number: '90000009', reason_category: 'counsel_review', reason: 'counsel to confirm' }],
    prepared_runs: [{ id: 'run-x', community_id: C.WV, process: 'interest', period_month: '2026-12-01' }] });
  const a = await RD.refresh(db, { send, deps: { facts, request }, logger: { error() {} } });
  assert.strictEqual(T.objectives.filter((o) => o.subject_key.startsWith('assessment_readiness:2027:')).length, RD.ASSOCIATIONS.length + 1);
  assert.strictEqual(sent.length, 0, 'decision-list items are never emailed');
  assert.deepStrictEqual(a.escalated, []);
  const portfolio = T.objectives.find((o) => o.subject_key === 'assessment_readiness:2027:portfolio');
  assert.ok(portfolio.subject_refs.readiness.ed_items.some((i) => i.key === 'hold:h9'), 'the restricted hold is on the decision list');
  // Two associations READY at once: one message per pass, each sent once.
  const ready = baseFacts();
  const b1 = await RD.refresh(db, { send, deps: { facts: ready, request }, logger: { error() {} } });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(b1.escalated.length, 1);
  assert.ok(/^(WV|LOPF|CG) is READY for your authorization/.test(sent[0].subject));
  assert.ok(!/Status by association/.test(sent[0].text) && !/—/.test(sent[0].text), 'one item, no report, no em-dashes');
  await RD.refresh(db, { send, deps: { facts: ready, request }, logger: { error() {} } });
  await RD.refresh(db, { send, deps: { facts: ready, request }, logger: { error() {} } });
  await RD.refresh(db, { send, deps: { facts: ready, request }, logger: { error() {} } });
  assert.strictEqual(sent.length, 3, 'WV, LOPF, CG: one each, never repeated');
  assert.strictEqual(new Set(sent.map((m) => m.subject)).size, 3);
  assert.ok(RD.isUrgent({ key: 'approve_run:r1' }) && !RD.isUrgent({ key: 'ocr_font' }) && !RD.isUrgent({ key: 'hold:h' }));
  const stored = await RD.stored(db);
  assert.strictEqual(stored.associations.length, RD.ASSOCIATIONS.length);
  assert.strictEqual(stored.associations[0].code, 'WV');
});
check('Vantaca transition: objectives opened once per association item, owned by the right teammate; payments-live from the go-live gate', async () => {
  const { db, T, request } = memDb();
  const facts = baseFacts({ golive: { [C.WV]: { verified: false, next_action: 'Run the live $1.00 verification on a lot' } }, transition: [] });
  await RD.refresh(db, { deps: { facts, request }, logger: { error() {} } });
  const tr = T.objectives.filter((o) => o.subject_key.startsWith('vantaca_transition:'));
  assert.strictEqual(tr.length, 6 * RD.TRANSITION.length, 'every association, AM included (Vantaca is discontinued entirely)');
  assert.ok(/Prerequisites before Vantaca access ends/.test(RD.assess(facts).associations[0].transition.find((x) => x.key === 'vantaca:shutdown_date').detail));
  await RD.refresh(db, { deps: { facts, request }, logger: { error() {} } });
  assert.strictEqual(T.objectives.filter((o) => o.subject_key.startsWith('vantaca_transition:')).length, tr.length, 'never opened twice');
  facts.transition.find((o) => o.subject_key === `vantaca_transition:${C.WV}:records_export`).status = 'resolved';
  const r = RD.assess(facts);
  const wv = assoc(r, 'WV');
  assert.strictEqual(wv.transition.find((x) => x.key === 'vantaca:records_export').state, 'complete');
  assert.strictEqual(wv.transition.find((x) => x.key === 'vantaca:final_receipts').owner, 'Kat');
  assert.ok(/Vantaca keeps processing payments/.test(wv.transition.find((x) => x.key === 'payments_live').detail));
  // Every go-live gate is shown (Ed 2026-12-03), not only the $1 verification.
  const factsG = baseFacts({ transition: [], golive: { [C.WV]: { mode: 'live', verified: false, launched: false, next_action: 'Stripe onboarding (KYC, bank) not complete',
    gates: [{ key: 'live_account', label: 'Live Stripe account', done: true }, { key: 'kyc', label: 'Stripe KYC and bank (charges enabled)', done: false, detail: 'Stripe onboarding (KYC, bank) not complete' },
      { key: 'books', label: 'Payments post to the books', done: true }, { key: 'launch_hold', label: 'Launch hold released', done: false }] } } });
  const og = assoc(RD.assess(factsG), 'WV').transition.find((x) => x.key === 'online_payments_onboarding');
  assert.ok(og && og.state === 'outstanding');
  assert.ok(/Stripe live mode/.test(og.detail) && /Live Stripe account: done/.test(og.detail) && /Stripe KYC and bank \(charges enabled\): open \(Stripe onboarding/.test(og.detail) && /Launch hold released: open/.test(og.detail), og.detail);
  assert.strictEqual(wv.status, 'ready_for_authorization', 'the transition never blocks the statements');
});
check('a failed send is not recorded, so the item is sent on the next pass', async () => {
  const { db, request } = memDb();
  const r = await RD.refresh(db, { send: async () => { throw new Error('mail down'); }, deps: { facts: baseFacts(), request }, logger: { error() {} } });
  assert.deepStrictEqual(r.escalated, []);
  const sent = [];
  const r2 = await RD.refresh(db, { send: async (m) => { sent.push(m); }, deps: { facts: baseFacts(), request }, logger: { error() {} } });
  assert.ok(r2.escalated.length === 1 && /^ready:/.test(r2.escalated[0]) && sent.length === 1);
});

// ---- Kat's integrity check: one open critical per association
function objDb(rows) {
  return { from: () => { const q = { select() { return q; }, like(_k, v) { q._p = v.replace('%', ''); return q; }, in() { return q; }, limit() { return Promise.resolve({ data: rows.filter((r) => r.subject_key.startsWith(q._p)), error: null }); } }; return q; } };
}
check('subledger integrity: a newer check that ties resolves the older open exceptions as superseded', async () => {
  const rows = [{ id: 'a', subject_key: 'subledger_integrity:c1:2026-11-28', status: 'open' }, { id: 'b', subject_key: 'subledger_integrity:c1:2026-11-29', status: 'open' }, { id: 'z', subject_key: 'subledger_integrity:c2:2026-11-28', status: 'open' }];
  const closed = [];
  const out = await SM.supersedeOlder(objDb(rows), 'c1', { asOf: '2026-12-02', ties: true, text: 'Ties at 2026-12-02', deps: { objectives: { closeObjective: async (_s, id, o) => { closed.push([id, o.reason]); return { id }; } } } });
  assert.deepStrictEqual(closed.map((c) => c[0]).sort(), ['a', 'b']);
  assert.ok(closed.every((c) => /^Superseded/.test(c[1])));
  assert.ok(out.every((x) => x.outcome === 'superseded'));
});
check('subledger integrity: a newer check that does not tie merges the older exceptions into the latest one', async () => {
  const rows = [{ id: 'old', subject_key: 'subledger_integrity:c1:2026-11-28', status: 'open' }, { id: 'latest', subject_key: 'subledger_integrity:c1:2026-12-02', status: 'open' }];
  const closed = [];
  const out = await SM.supersedeOlder(objDb(rows), 'c1', { asOf: '2026-12-02', ties: false, text: 'AR differs', latestId: 'latest', deps: { objectives: { closeObjective: async (_s, id, o) => { closed.push([id, o.reason]); return { id }; } } } });
  assert.deepStrictEqual(closed.map((c) => c[0]), ['old']);
  assert.ok(/Merged into the current exception latest/.test(closed[0][1]));
  assert.strictEqual(out[0].outcome, 'merged');
  assert.strictEqual(SM.keyDate('subledger_integrity:c1:2026-11-28', 'c1'), '2026-11-28');
  assert.strictEqual(SM.keyDate('subledger_integrity:c2:2026-11-28', 'c1'), null);
});

(async () => {
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 3).join('\n       ')}`); }
  }
  console.log(`\n${tests.length - fail}/${tests.length} passed`);
  process.exit(fail ? 1 : 0);
})();

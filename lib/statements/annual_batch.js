// ============================================================================
// lib/statements/annual_batch.js  (Ed 2026-11-20; moved out of the script 2026-12-01)
// ----------------------------------------------------------------------------
// The ANNUAL ASSESSMENT STATEMENT BATCH, shared by scripts/build_annual_statements.js
// (command line) and lib/statements/statement_runs.js (the production run production
// Amanda triggers). One build: the same gates, holds, validation, counsel handling,
// files and summary either way. See the script header for every gate. Builds files
// only; never mails, emails, posts a charge or writes to the database.
//
// Ed 2026-12-01 additions: a final run needs a BALANCE CUTOFF (--cutoff / balance_cutoff)
// that prints on every statement; the summary carries the verification the approval
// package shows (cutoff on every statement, activity after the cutoff left out, interest
// runs not yet posted and therefore not included, holds by reason).
// ============================================================================

const PREVIEW_LABEL = 'PREVIEW - NOT FOR MAILING';

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

// "account,rest" per line (# comments and blanks ignored) -> Map.
function parseAccountList(text) {
  const out = new Map();
  for (const l of String(text || '').split(/\r?\n/)) {
    if (!l.trim() || l.trim().startsWith('#')) continue;
    const i = l.indexOf(','); const acct = (i < 0 ? l : l.slice(0, i)).trim().replace(/"/g, '');
    if (acct) out.set(acct, i < 0 ? 'deferred' : l.slice(i + 1).trim().replace(/^"|"$/g, '') || 'deferred');
  }
  return out;
}
// Split printable statements into this batch and the deferred ones. An account on
// the list that matches nothing is reported (a typo must not mail someone).
function applyDefer(good, defer) {
  const mail = []; const deferred = []; const hit = new Set();
  for (const d of good) {
    const a = String(d.account_number || '');
    if (defer.has(a)) { hit.add(a); deferred.push({ d, reason: defer.get(a) }); } else mail.push(d);
  }
  return { mail, deferred, unmatched: [...defer.keys()].filter((a) => !hit.has(a)) };
}
// Who of the held accounts gets a counsel notice: only accounts actually with
// counsel (at_legal, lien_filed, judgment). Never a bankruptcy, a payment plan
// or a collections-agency account (the notice says "being handled by legal
// counsel", which is not true for them), never a firm on file that carries a
// note (for example a firm transition: the notice must name the CURRENT firm),
// never without the firm's verified contact information, never an incomplete
// address. Firms are matched exactly against the verified firms file.
const NOTICE_STATES = new Set(['at_legal', 'lien_filed', 'judgment']);
function counselNotices(held, firms, defer = new Map()) {
  const send = []; const none = [];
  for (const h of held) {
    const raw = String(h.firm || '').trim();
    const note = /\(([^)]*)\)/.exec(raw);
    const firm = raw && !note && (firms || {})[raw];
    const why = defer.has(String(h.d.account_number)) ? defer.get(String(h.d.account_number))
      : h.state === 'in_bankruptcy' ? 'bankruptcy: through bankruptcy counsel only'
      : !NOTICE_STATES.has(h.state) ? `${String(h.state).replace(/_/g, ' ')}: not with counsel, so the counsel notice wording does not apply; statement held for review`
      : note ? `firm on file carries a note ("${note[1]}"): confirm the current firm before any notice`
      : !firm ? 'no verified contact information for the firm'
        : (h.d._why || []).some((w) => /mailing address|owner name|account number/.test(w)) ? h.d._why.join('; ') : null;
    if (why) none.push({ ...h, why }); else send.push({ ...h, firm });
  }
  return { send, none };
}

// The billing gates, pure (tested in tests/test_annual_statement_run.js).
// -> { blockers: [], warnings: [], billing, announcement, noticeText }
function billingGates({ opts, community, budget, lockbox, announcementRaw = null, confirmedRate = null }) {
  const { resolveAnnouncement } = require('./assessment_statement');
  const preview = !!opts.preview;
  const blockers = []; const warnings = [];
  const year = Number(opts.year);
  if (!year) blockers.push('--year is required for a billing batch');
  const rate = Math.round(Number(opts['rate-cents']));
  if (!(rate > 0)) blockers.push('--rate-cents (the confirmed per-lot annual assessment) was not given');
  // The rate's authority: the confirmed rate for the year (with its citation), else an approved budget.
  const confirmed = confirmedRate && Number(confirmedRate.annual_amount_cents) > 0 && String(confirmedRate.source_citation || '').trim() ? confirmedRate : null;
  if (confirmed && rate > 0 && Number(confirmed.annual_amount_cents) !== rate) {
    blockers.push(`--rate-cents ${rate} is not the confirmed ${year} assessment ${Number(confirmed.annual_amount_cents)} (community_assessment_rate_history)`);
  } else if (!confirmed) {
    if (!budget || budget.status !== 'approved') {
      const why = `no confirmed ${year} assessment in community_assessment_rate_history and the ${year} budget is ${budget ? budget.status : 'not in TrustEd'}; the annual assessment is not authorized`;
      if (preview) warnings.push(`PREVIEW: ${why}`); else blockers.push(why);
    }
  } else if (!budget || budget.status !== 'approved') {
    warnings.push(`${year} budget is ${budget ? budget.status : 'not in TrustEd'} (under review); the assessment comes from the confirmed rate: ${String(confirmed.source_citation).slice(0, 160)}`);
  }
  if (opts['activity-from'] && !/^\d{4}-\d{2}-\d{2}$/.test(String(opts['activity-from']))) blockers.push('--activity-from must be YYYY-MM-DD');
  // The balance cutoff (Ed 2026-12-01): every statement is as of one verified date, printed on it. A final run needs it.
  const cutoff = opts.cutoff ? String(opts.cutoff) : null;
  if (cutoff && !/^\d{4}-\d{2}-\d{2}$/.test(cutoff)) blockers.push('--cutoff must be YYYY-MM-DD');
  else if (!cutoff && !preview) blockers.push('--cutoff YYYY-MM-DD (the verified balance cutoff printed on every statement) was not given');
  else if (cutoff && opts['activity-from'] && cutoff < String(opts['activity-from'])) blockers.push('--cutoff is before --activity-from');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(opts.due || ''))) blockers.push('--due YYYY-MM-DD (the assessment due date) was not given');
  if (!lockbox && !opts['office-remit']) blockers.push('no verified lockbox for this association; pass --office-remit to have checks mailed c/o Bedrock office');

  let announcement = null;
  if (announcementRaw) {
    const r = resolveAnnouncement(announcementRaw, { community, year, preview });
    if (!r.ok) blockers.push(...r.errors.map((e) => `announcement: ${e}`));
    warnings.push(...r.warnings.map((w) => `announcement: ${w}`));
    announcement = r.ann;
  }
  if (opts.disclosure && !String(opts['disclosure-approved'] || '').trim()) {
    const why = '--disclosure prints on every statement: record who approved the exact wording and when with --disclosure-approved "<name, date, where>"';
    if (preview) warnings.push(`PREVIEW: ${why}`); else blockers.push(why);
  }
  const noticeText = (opts['notice-text'] && String(opts['notice-text']).trim()) || (announcement && announcement.notice_text) || null;
  if (!noticeText) blockers.push('the statement notice (delinquency wording per the collection policy) was not given: --notice-text or notice_text in --announce');
  return { blockers, warnings, billing: { year, assessment_cents: rate, due_date: opts.due, balance_cutoff: cutoff || null, activity_from: opts['activity-from'] || null, disclosure: opts.disclosure || null, disclosure_approved: opts['disclosure-approved'] || null }, announcement, noticeText };
}

function validate(d, { lockbox, sample }) {
  const why = [];
  if (!d.account_number) why.push('no account number');
  if (!d.addressee || !String(d.addressee.street || '').trim() || !String(d.addressee.cityline || '').trim()) why.push('no complete mailing address');
  if (!d.addressee || !String(d.addressee.name || '').trim() || /^Property Owner$/i.test(d.addressee.name)) why.push('no owner name');
  if (d.balance_cents > 999999) why.push('amount over $9,999.99 does not fit the coupon field');
  if (lockbox && !d.scanline) why.push('scanline could not be encoded (account/amount)');
  if (!sample && d.prior_balance_cents < 0) { /* credit carried: allowed, pay amount floors at 0 */ }
  return why;
}

// Active enforcement state -> why the statement is held (null = mail normally).
const COUNSEL_HOLD = {
  in_bankruptcy: 'Bankruptcy on file: automatic stay; any statement goes through bankruptcy counsel',
  at_legal: 'With collections counsel: contact goes through the attorney',
  in_collections: 'In collections: contact goes through the collector or counsel',
  lien_filed: 'Assessment lien filed: confirm with counsel before billing',
  judgment: 'Judgment entered: confirm with counsel before billing',
  on_payment_plan: 'On a payment plan: confirm the statement matches the plan terms',
};
function counselHoldReason(st) {
  if (!st || !st.state) return null;
  const r = COUNSEL_HOLD[st.state];
  if (!r) return null;
  const who = st.attorney_firm || st.attorney_name;
  return who ? `${r} (${who})` : r;
}
// Split built statements into mailable and held. states: active
// property_enforcement_states rows; legalFees: Map property_id -> cents of
// legal/attorney charges billed. Pure; tested in test_annual_statement_run.js.
// Legal fees that will print as their own line: committed current-owner rows dated on or after
// the statement's activity window. With no window, nothing is itemized, so nothing is held.
// Pure; tested in test_annual_statement_run.js.
function printedLegalFees(rows, activityFrom) {
  const out = new Map();
  if (!activityFrom) return out;
  for (const r of rows || []) {
    if (!r.property_id || !(r.amount_cents > 0)) continue;
    if (String(r.transaction_date || '').slice(0, 10) < activityFrom) continue;
    out.set(r.property_id, (out.get(r.property_id) || 0) + r.amount_cents);
  }
  return out;
}

// Legal fees on an account with no recorded enforcement state are HELD, not
// mailed: an itemized collection fee printed without the §209.0064 notice on
// record is a statutory problem. An account is released only when it is on the
// signed-off list (signoff: Set of account numbers confirmed by counsel or Ed).
function applyCounselHolds(good, states, legalFees = new Map(), signoff = new Set()) {
  const byProp = new Map((states || []).map((x) => [x.property_id, x]));
  const mail = []; const held = []; const unflagged = [];
  for (const d of good) {
    const st = byProp.get(d.property_id);
    const reason = counselHoldReason(st);
    if (reason) { held.push({ d, state: st.state, reason, firm: st.attorney_firm || null }); continue; }
    const fee = legalFees.get(d.property_id) || 0;
    if (fee > 0 && !st) {
      unflagged.push({ d, legal_fees_cents: fee });
      if (!signoff.has(String(d.account_number))) {
        held.push({ d, state: 'legal_fees_unflagged', reason: `Legal fees billed (${(fee / 100).toFixed(2)}) but no enforcement state on file: confirm the §209.0064 notice with counsel, then list the account in --legal-fee-signoff`, firm: null });
        continue;
      }
    }
    mail.push(d);
  }
  return { mail, held, unflagged };
}

const csv = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
const dollars = (c) => (Math.round(c || 0) / 100).toFixed(2);

// ---------------------------------------------------------------- the build (shared)
// buildBatch: the whole batch in memory, shared by the command-line script and the production statement run
// (lib/statements/statement_runs). Returns { blocked: summary } when a gate refuses, else { files, summary }:
// files = { '<name>': Buffer|string } (print PDF, HTML, manifest, holds, exceptions, deferred, counsel lists).
// ctx: { announcementRaw, counselAdd: Map acct -> "state,firm", firms: {} | null, signoff: Set, defer: Map acct -> reason,
//        ocrFontDataUri: () => dataUri, browser: puppeteer browser (optional) }
// Never mails, emails, posts a charge or writes to the database.
async function buildBatch(s, o, ctx = {}) {
  const { fetchAllQuery } = require('../db/fetch_all');
  const { buildStatementData, renderStatementsHTML, renderCounselNoticesHTML } = require('./assessment_statement');
  const { lockboxFor } = require('../payments/lockbox');
  if (!o.community && !o.community_id) throw new Error('community is required');
  const sample = o.sample ? Math.max(1, Number(o.sample)) : 0;
  // A SAMPLE PREVIEW (Ed 2026-12-02: "individual test samples ... do not generate full association statement packages"):
  // the full preview build (billing, holds, counsel, insert, coupon) for a few lots only, to validate the path. Never
  // approvable (a preview), and it reconciles against the lots it picked.
  const samplePreview = !sample && o['sample-preview'] ? o['sample-preview'] : null;
  const preview = (!!o.preview || !!samplePreview) && !sample;
  let q = s.from('communities').select('id, name, hoa_legal_name, portal_module_config, is_demo, stripe_connected_account_id, stripe_onboarding_status');
  q = o.community_id ? q.eq('id', o.community_id) : q.eq('name', o.community);
  const { data: comm, error: ce } = await q.maybeSingle();
  if (ce) throw ce;
  if (!comm) throw new Error(`community not found: ${o.community || o.community_id}`);
  const lockbox = lockboxFor(comm.name);
  const slug = comm.name.replace(/\W+/g, '_');

  let billing = null; let gates = { blockers: [], warnings: [], announcement: null, noticeText: null };
  let runRate = null; let runBudget = null;   // copied into the run's rules record
  if (!sample) {
    const year = Number(o.year);
    let budget = null;
    if (year) {
      const { data, error: be } = await s.from('community_budgets').select('id, status, approved_at').eq('community_id', comm.id).eq('fiscal_year', year).maybeSingle();
      if (be) throw be;
      budget = data;
      runBudget = data || null;
    }
    let confirmedRate = null;
    if (year) {
      const { data: cr, error: re } = await s.from('community_assessment_rate_history').select('fiscal_year, owner_class, annual_amount_cents, source_citation, effective_date').eq('community_id', comm.id).eq('fiscal_year', year).eq('owner_class', 'homeowner');
      if (re) throw re;
      if ((cr || []).length > 1) throw new Error(`${(cr || []).length} confirmed ${year} homeowner rates for ${comm.name}; resolve before building`);
      confirmedRate = (cr || [])[0] || null;
      runRate = confirmedRate;
    }
    gates = billingGates({ opts: o, community: comm, budget, lockbox, announcementRaw: ctx.announcementRaw || null, confirmedRate });
    billing = gates.billing;
  }
  if (gates.blockers.length) {
    return { blocked: { community: comm.name, community_id: comm.id, mode: preview ? 'preview' : 'billing', status: 'BLOCKED', blockers: gates.blockers, warnings: gates.warnings }, slug, preview };
  }

  const owners = await fetchAllQuery(() => s.from('v_current_property_owners')
    .select('property_id, street_address').eq('community_id', comm.id), { orderBy: 'property_id' });
  owners.sort((a, b) => String(a.street_address || '').localeCompare(String(b.street_address || ''), 'en', { numeric: true }));
  let pick = sample ? owners.slice(0, sample) : owners;
  if (samplePreview) {
    const want = new Set((samplePreview.property_ids || []).map(String));
    pick = want.size ? owners.filter((x) => want.has(String(x.property_id))) : owners.slice(0, Math.min(10, Math.max(1, Number(samplePreview.count) || 5)));
    if (!pick.length || pick.length > 25) throw new Error(`a sample preview takes 1 to 25 lots (${pick.length} selected)`);
  }
  // A BATCH (Ed 2026-12-04, lib/statements/batch_selection): only the lots selected when the run was requested.
  const batchLots = !sample && !samplePreview && ctx.lots instanceof Set ? ctx.lots : null;
  if (batchLots) {
    pick = owners.filter((x) => batchLots.has(String(x.property_id)));
    if (!pick.length) throw new Error('no lot of this batch is a current lot of the association');
  }

  const built = await pool(pick, 8, async (row) => {
    try {
      const d = await buildStatementData(s, row.property_id, { billing: sample ? null : billing, noticeText: gates.noticeText });
      return { d, row, why: validate(d, { lockbox, sample }) };
    } catch (e) { return { d: null, row, why: [e.message] }; }
  });
  const withD = built.filter((b) => b.d).map((b) => { b.d.property_id = b.d.property_id || b.row.property_id; b.d._why = b.why; return b.d; });
  // A zero-balance batch issues only statements whose prior balance is still zero at the build; any other lot becomes
  // an exception of this batch and waits for a later one.
  if (batchLots && ctx.batchRule === 'zero_balance_clear') {
    for (const b of built) if (b.d && Math.round(Number(b.d.prior_balance_cents) || 0) !== 0) { const why = `prior balance is ${(b.d.prior_balance_cents / 100).toFixed(2)} at the build, not zero: left for a later batch`; b.why.push(why); }
  }

  const states = await fetchAllQuery(() => s.from('property_enforcement_states')
    .select('id, property_id, state, attorney_firm, attorney_name, bankruptcy_case_number').eq('community_id', comm.id).is('ended_at', null), { orderBy: 'id' });
  if (!sample && ctx.counselAdd && ctx.counselAdd.size) {
    for (const [acct, rest] of ctx.counselAdd) {
      const d = withD.find((x) => String(x.account_number) === acct);
      const cut = rest.indexOf(',');   // a firm name may itself contain a comma ("..., P.C.")
      const state = (cut < 0 ? rest : rest.slice(0, cut)).trim(); const firm = cut < 0 ? null : rest.slice(cut + 1).trim();
      if (!d) throw new Error(`counsel list: account ${acct} is not in this association`);
      if (!COUNSEL_HOLD[state]) throw new Error(`counsel list: ${acct}: "${state}" is not a counsel state`);
      if (!states.some((x) => x.property_id === d.property_id)) states.push({ property_id: d.property_id, state, attorney_firm: firm || null });
    }
  }
  const legalRows = await fetchAllQuery(() => s.from('v_current_owner_ledger')
    .select('id, property_id, amount_cents, description, transaction_date').eq('community_id', comm.id)
    .or('description.ilike.%attorney%,description.ilike.%legal fee%'), { orderBy: 'id' });
  const legalFees = printedLegalFees(billing && billing.balance_cutoff ? legalRows.filter((r) => String(r.transaction_date).slice(0, 10) <= billing.balance_cutoff) : legalRows, billing && billing.activity_from);
  const signoff = !sample && ctx.signoff ? ctx.signoff : new Set();
  const ch = sample ? { mail: withD, held: [], unflagged: [] } : applyCounselHolds(withD, states, legalFees, signoff);
  for (const h of ch.held) if (h.d._why && h.d._why.length) h.reason += `; also: ${h.d._why.join('; ')}`;
  const heldIds = new Set(ch.held.map((h) => h.d.property_id));
  const defer = !sample && ctx.defer ? ctx.defer : new Map();
  const df = applyDefer(ch.mail.filter((d) => !d._why.length), defer);
  const good = df.mail;
  const known = new Set(withD.map((d) => String(d.account_number)));
  // A sample preview builds a few lots, so held accounts outside them are expected; a full build checks every one.
  const unknown = samplePreview || batchLots ? [] : df.unmatched.filter((a) => !known.has(a));
  if (unknown.length) throw new Error(`the holds list names accounts not in this association: ${unknown.join(', ')}`);
  const cn = !sample && ctx.firms ? counselNotices(ch.held, ctx.firms, defer) : null;
  ch.unflagged = ch.unflagged.filter((u) => !u.d._why.length);
  const bad = built.filter((b) => !b.d || (b.why.length && !heldIds.has(b.d.property_id)));
  if (preview && gates.announcement && gates.announcement.preview_note) for (const d of good) d.sample_note = gates.announcement.preview_note;

  const label = sample ? 'SAMPLE - BANK SCANLINE TEST - NOT FOR MAILING' : preview ? PREVIEW_LABEL : null;
  const stem = `${slug}_${sample ? 'SAMPLE' : billing.year + '_annual' + (preview ? '_PREVIEW' : '')}`;
  const fontUri = lockbox && good.length ? (ctx.ocrFontDataUri || (() => null))() : null;
  if (lockbox && good.length && !fontUri) {
    return { blocked: { community: comm.name, community_id: comm.id, mode: preview ? 'preview' : 'billing', status: 'BLOCKED', blockers: ['no OCR-A font is available to this build: the coupon scanline would not read at the bank. Install the licensed OCR-A face (OCR_A_FONT_PATH, or the statement-runs/_config/ocr-a.ttf storage object for production runs).'], warnings: gates.warnings }, slug, preview };
  }
  const html = renderStatementsHTML(good, { sampleLabel: label, title: stem, ocrFontDataUri: fontUri, announcement: gates.announcement });
  const files = { [`${stem}.html`]: html };

  const ownBrowser = !ctx.browser;
  const browser = ctx.browser || await require('puppeteer').launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
  let ocrLoaded = false;
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 0 });
    await page.evaluate(() => document.fonts.ready);
    ocrLoaded = await page.evaluate(() => document.fonts.check('12pt "StatementOCR"') && [...document.fonts].some((f) => f.family.replace(/["']/g, '') === 'StatementOCR' && f.status === 'loaded'));
    if (lockbox && good.length && !ocrLoaded) throw new Error('the OCR-A font did not load; the scanline would not read at the bank. Install OCR-A and rerun.');
    files[`${stem}.pdf`] = await page.pdf({ format: 'Letter', printBackground: true, preferCSSPageSize: true, margin: { top: 0, right: 0, bottom: 0, left: 0 }, timeout: 0 });
    await page.close();
    if (cn && cn.send.length) {
      const ch2 = renderCounselNoticesHTML(cn.send, { sampleLabel: label || 'DRAFT - COUNSEL APPROVAL REQUIRED', title: `${stem} counsel notices`, year: billing.year, assessment_cents: billing.assessment_cents, due_date: billing.due_date });
      const p2 = await browser.newPage();
      await p2.setContent(ch2, { waitUntil: 'load', timeout: 0 });
      files[`${stem}_counsel_notices.pdf`] = await p2.pdf({ format: 'Letter', printBackground: true, preferCSSPageSize: true, margin: { top: 0, right: 0, bottom: 0, left: 0 }, timeout: 0 });
      await p2.close();
    }
  } finally { if (ownBrowser) await browser.close(); }

  const head = ['account_number', 'owner', 'property', 'mail_street', 'mail_cityline', 'mailing_address_source', 'prior_balance', 'assessment', 'total_due', 'pay_this_amount', 'due_date', 'balance_cutoff', 'scanline'];
  files[`${stem}_manifest.csv`] = [head.join(',')].concat(good.map((d) => [d.account_number, d.addressee.name, d.property_address, d.addressee.street, d.addressee.cityline, d.addressee_source || '',
    dollars(d.prior_balance_cents), billing ? dollars(billing.assessment_cents) : '', billing ? dollars(d.prior_balance_cents + billing.assessment_cents) : '', dollars(d.balance_cents), d.due_date, d.balance_cutoff || '', d.scanline || ''].map(csv).join(','))).join('\n');
  const exc = bad.map((b) => ({ account: b.d && b.d.account_number, owner: b.d && b.d.addressee && b.d.addressee.name, property: (b.d && b.d.property_address) || (b.row && b.row.street_address),
    prior_balance: b.d ? dollars(b.d.prior_balance_cents) : '', pay_this_amount: b.d ? dollars(b.d.balance_cents) : '', reasons: b.why }));
  files[`${stem}_counsel_hold.csv`] = [['account_number', 'owner', 'property', 'prior_balance', 'held_because'].join(',')]
    .concat(ch.held.map((h) => [h.d.account_number, h.d.addressee && h.d.addressee.name, h.d.property_address, dollars(h.d.prior_balance_cents), h.reason].map(csv).join(',')))
    .concat(ch.unflagged.length ? ['', '"Legal fees billed but no enforcement state on file (held above unless signed off); confirm the §209.0064 notice with counsel:"'] : [])
    .concat(ch.unflagged.map((u) => [u.d.account_number, u.d.addressee && u.d.addressee.name, u.d.property_address, dollars(u.d.prior_balance_cents), `legal fees billed ${dollars(u.legal_fees_cents)}; no state recorded; ${signoff.has(String(u.d.account_number)) ? 'signed off: mailed' : 'held'}`].map(csv).join(','))).join('\n');
  files[`${stem}_exceptions.csv`] = [['account_number', 'owner', 'property', 'prior_balance', 'pay_this_amount', 'reasons'].join(',')]
    .concat(exc.map((e) => [e.account, e.owner, e.property, e.prior_balance, e.pay_this_amount, e.reasons.join('; ')].map(csv).join(','))).join('\n');
  if (defer.size) files[`${stem}_deferred.csv`] = [['account_number', 'owner', 'property', 'prior_balance', 'pay_this_amount', 'reason'].join(',')]
    .concat(df.deferred.map((x) => [x.d.account_number, x.d.addressee && x.d.addressee.name, x.d.property_address, dollars(x.d.prior_balance_cents), dollars(x.d.balance_cents), x.reason].map(csv).join(','))).join('\n');
  if (cn) files[`${stem}_counsel_notices.csv`] = [['account_number', 'owner', 'property', 'mail_to', 'state', 'notice'].join(',')]
    .concat([...cn.send.map((x) => [x, 'prepared, counsel approval required']), ...cn.none.map((x) => [x, `none: ${x.why}`])]
      .map(([x, n]) => [x.d.account_number, x.d.addressee && x.d.addressee.name, x.d.property_address, x.d.addressee && `${x.d.addressee.street}, ${x.d.addressee.cityline}`, x.state, n].map(csv).join(','))).join('\n');

  // Verification for the approval package: what the statements include and what they do not.
  const after = good.filter((d) => d.after_cutoff && d.after_cutoff.lines);
  const unposted = !sample ? await unpostedInterest(s, comm.id, billing && billing.balance_cutoff) : [];
  const verification = {
    balance_cutoff: billing ? billing.balance_cutoff || null : null,
    every_statement_states_the_cutoff: !billing || !billing.balance_cutoff || good.every((d) => d.balance_cutoff === billing.balance_cutoff),
    scanlines_present: !lockbox || good.every((d) => !!d.scanline),
    reconciles: good.length + df.deferred.length + ch.held.length + exc.length === pick.length,
    ...(samplePreview ? { sample_preview: { lots: pick.length, of_owners_on_file: owners.length } } : {}),
    ...(batchLots ? { batch: { rule: ctx.batchRule || null, lots: pick.length, selected: batchLots.size, of_owners_on_file: owners.length } } : {}),
    em_dashes: (html.match(/—/g) || []).length,
    activity_after_cutoff_not_shown: { statements: after.length, lines: after.reduce((t, d) => t + d.after_cutoff.lines, 0), net_cents: after.reduce((t, d) => t + d.after_cutoff.cents, 0) },
    interest_included: 'posted only: the statements read the committed homeowner ledger, which a prepared or unapproved run never writes',
    unposted_interest_runs_not_included: unposted,
  };
  const reasonCounts = {};
  for (const x of df.deferred) { const k = String(x.reason || 'held').split(':')[0].slice(0, 80); reasonCounts[k] = (reasonCounts[k] || 0) + 1; }
  const summary = {
    community: comm.name, community_id: comm.id, mode: sample ? 'sample' : preview ? 'preview' : 'billing', year: billing ? billing.year : null,
    assessment_per_lot: billing ? dollars(billing.assessment_cents) : null, due_date: billing ? billing.due_date : null,
    // Per-lot due dates actually printed (Ed 2026-12-01, migration 633: e.g. Canyon Gate Sections 1-7 January 15,
    // Section 8 January 1). Where the governing documents set them, they replace the batch due date above.
    due_dates_printed: billing ? good.reduce((m, d) => { const k = d.billing_due_date || billing.due_date; m[k] = (m[k] || 0) + 1; return m; }, {}) : null, balance_cutoff: billing ? billing.balance_cutoff || null : null,
    statements: good.length, exceptions: exc.length, owners_on_file: owners.length,
    counsel_hold: ch.held.length, counsel_unflagged_warnings: ch.unflagged.length,
    deferred: df.deferred.length, deferred_by_reason: reasonCounts, counsel_notices_prepared: cn ? cn.send.length : 0,
    reconciles: verification.reconciles,
    pages: good.length * (gates.announcement ? 2 : 1), announcement_page: !!gates.announcement,
    total_prior_balance: dollars(good.reduce((t, d) => t + d.prior_balance_cents, 0)),
    total_pay_this_amount: dollars(good.reduce((t, d) => t + d.balance_cents, 0)),
    total_pay_this_amount_cents: good.reduce((t, d) => t + d.balance_cents, 0),
    held_pay_this_amount: dollars(df.deferred.reduce((t, x) => t + x.d.balance_cents, 0) + ch.held.reduce((t, h) => t + h.d.balance_cents, 0)),
    remit: good[0] ? good[0].remit.block : null,
    lockbox: lockbox ? { bank: lockbox.bank, association_code: lockbox.association_code, scanline_verified: !!lockbox.scanline_verified } : null,
    ocr_a_font_embedded: ocrLoaded,
    warnings: gates.warnings,
    cleared_for_mailing: false,
    hold_reason: (preview ? 'PREVIEW for review only; a final run still requires the confirmed rate. ' : '') + 'built only; Ed authorizes distribution' + (lockbox && !lockbox.scanline_verified ? '; bank has not yet read-tested this association scanline' : ''),
    exceptions_detail: exc,
    counsel_hold_detail: ch.held.map((h) => ({ account: h.d.account_number, state: h.state, reason: h.reason, pay_this_amount: dollars(h.d.balance_cents) })),
    deferred_detail: df.deferred.map((x) => ({ account: x.d.account_number, reason: x.reason, pay_this_amount: dollars(x.d.balance_cents) })),
    verification,
  };
  // The permanent run record (Ed 2026-12-04): one structured record per lot (ownership, mailing, ledger lines, prior
  // balance, credits, assessment, total, PDF pages) and the rules the run used, stored with the PDF and fingerprinted
  // with it. A sample (scanline test) has no billing and keeps no record.
  if (billing) {
    const RR = require('./run_records');
    const pdfName = `${stem}.pdf`;
    const hasInsert = !!gates.announcement;
    const pdfPages = await RR.pdfPageCount(files[pdfName]);
    const pp = RR.pageProblem({ pdfPages, mailed: good.length, hasInsert });
    if (pp) throw new Error(pp);
    files[`${stem}_statements.json`] = JSON.stringify(RR.buildRecords({ community: comm, year: billing.year, mode: preview ? 'preview' : 'final', balanceCutoff: billing.balance_cutoff,
      billing, hasInsert, good, deferred: df.deferred, held: ch.held, exceptions: bad, pdfPages, pdfName }), null, 2);
    let dueDateRules = [];
    const { data: dr, error: de } = await s.from('assessment_due_date_rules').select('id, section, due_month, due_day, effective_from_year, provision, source_library_document_id').eq('community_id', comm.id).limit(500);
    if (de && !/does not exist|schema cache/i.test(de.message || '')) throw new Error(`due-date rules: ${de.message}`);
    dueDateRules = dr || [];
    files[`${stem}_rules.json`] = JSON.stringify(RR.buildRules({ community: comm, year: billing.year, mode: preview ? 'preview' : 'final', balanceCutoff: billing.balance_cutoff,
      config: ctx.config || null, billing, confirmedRate: runRate, budget: runBudget, dueDateRules, announcement: gates.announcement }), null, 2);
    summary.records = { statements_file: `${stem}_statements.json`, rules_file: `${stem}_rules.json`, pdf_pages: pdfPages };
  }
  files[`${stem}_summary.json`] = JSON.stringify(summary, null, 2);
  return { files, summary, stem, slug, preview };
}

// Interest work that is NOT on the ledger (prepared, approved but not posted, held): listed in the package so the owner
// sees exactly what the statements leave out. Monthly interest runs dated on or before the cutoff, and every open
// journal-entry run carrying interest items (catch-ups, corrections, receipt applications are listed separately).
async function unpostedInterest(s, community_id, cutoff) {
  const out = [];
  try {
    let q = s.from('accounting_runs').select('id, process, run_date, status, totals, preview').eq('community_id', community_id).in('status', ['prepared', 'approved', 'held']).in('process', ['interest', 'journal_entry']);
    if (cutoff) q = q.lte('run_date', cutoff);
    const { data, error } = await q.limit(200);
    if (error) throw error;
    for (const r of data || []) {
      const items = r.process === 'interest' ? ((r.preview || {}).items || []).filter((i) => !i.skip && Number(i.interest_cents) > 0) : (((r.preview || {}).submitted) || []).filter((i) => i.homeowner && i.homeowner.charge_category === 'interest');
      if (!items.length) continue;
      const cents = r.process === 'interest' ? items.reduce((t, i) => t + Number(i.interest_cents || 0), 0) : items.reduce((t, i) => t + (i.lines || []).reduce((x, l) => x + Number(l.debit_cents || 0), 0), 0);
      out.push({ run_id: r.id, process: r.process, run_date: r.run_date, status: r.status, owners: items.length, interest_cents: Math.round(cents) });
    }
  } catch (e) { out.push({ error: `could not list unposted interest runs: ${e.message}` }); }
  return out;
}

module.exports = { buildBatch, unpostedInterest, billingGates, validate, PREVIEW_LABEL, applyCounselHolds, printedLegalFees, counselHoldReason, COUNSEL_HOLD, parseAccountList, applyDefer, counselNotices, pool, csv, dollars };

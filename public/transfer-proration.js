// public/transfer-proration.js  (Ed 2026-10-08, GitHub issue #94)
// The assessment proration a builder-to-homeowner transfer posts, shown to
// staff BEFORE anything is written (Home Sales "Record closing" and Ownership
// Review "Approve" share this). The numbers come from the server's plan
// (transfer_proration_plan, migration 500); nothing is calculated here.
(function () {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (c) => (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c || 0)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const day = (d) => { if (!d) return ''; const t = new Date(String(d).slice(0, 10) + 'T00:00:00'); return isNaN(t) ? d : t.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); };
  const pct = (p) => String(Number(p));
  const row = (k, v, strong) => '<tr><td style="padding:3px 12px 3px 0; color:#5b6472; vertical-align:top;">' + k + '</td><td style="padding:3px 0; text-align:right; vertical-align:top; overflow-wrap:anywhere;' + (strong ? ' font-weight:700;' : '') + '">' + v + '</td></tr>';
  const box = (inner, tone) => '<div style="margin:10px 0; padding:12px 14px; border-radius:8px; border:1px solid ' + (tone === 'warn' ? '#e8b86d; background:#fff8ec' : '#d8d2c2; background:#fff') + ';">' + inner + '</div>';

  // The calculation table. plan = transfer_proration_plan output.
  function breakdown(p) {
    const prior = Number(p.builder_prior_billed_cents || 0);
    const adj = Number(p.builder_adjustment_cents || 0);
    return '<table style="border-collapse:collapse; font-size:13.5px; width:100%;">'
      + row('Annual assessment', money(p.annual_assessment_cents))
      + row('Builder rate (' + esc(p.builder) + ')', pct(p.builder_rate_pct) + '%')
      + row('Homeowner rate', '100%')
      + row('Transfer date', day(p.settlement_date))
      + row('Builder days', esc(p.builder_days) + ' of ' + esc(p.days_in_year) + ' (' + day(p.builder_period_start) + ' to ' + day(p.builder_period_end) + ')')
      + row('Homeowner days', esc(p.homeowner_days) + ' of ' + esc(p.days_in_year) + ' (' + day(p.homeowner_period_start) + ' to ' + day(p.homeowner_period_end) + ')')
      + row('Builder prorated amount', money(p.builder_due_cents), true)
      + row('Homeowner prorated amount', money(p.homeowner_due_cents), true)
      + (prior ? row('Already billed to the builder this year', money(prior)) : '')
      + row(adj >= 0 ? 'Builder charge to post' : 'Builder credit to post', money(adj))
      + row('Charge to the new owner', money(p.homeowner_due_cents))
      + '</table>'
      + '<div style="font-size:12px; color:#5b6472; margin-top:6px;">' + books(p) + '</div>';
  }

  // The closing statement (lib/accounting/closing_statement.js), in the sections
  // the closing must show separately. Numbers come from the server only.
  const PAYEE = { association: 'Association', management_company: 'Management company' };
  function statementHtml(st) {
    if (!st || !st.due_from_seller) return st && st.gaps ? '<div style="margin-top:6px; color:#a12828; font-size:12.5px;"><b>Closing statement unavailable:</b> ' + esc((st.gap_text || st.gaps).join('; ')) + '</div>' : '';
    const amt = (c) => (c == null ? '<span style="color:#a12828;">not known</span>' : money(c));
    const sec = (t) => '<tr><td colspan="2" style="padding:8px 0 2px; font-weight:700; border-top:1px solid #e6e1d4;">' + t + '</td></tr>';
    let h = '<table style="border-collapse:collapse; font-size:13.5px; width:100%;">';
    h += sec('Due from seller' + (st.seller_name ? ' (' + esc(st.seller_name) + ')' : ''));
    (st.due_from_seller.lines || []).forEach((l) => { h += row(esc(l.label) + (l.period_start ? ' ' + day(l.period_start) + ' to ' + day(l.period_end) + ', ' + esc(l.days) + ' days' : ''), amt(l.amount_cents)); });
    h += row('Total due from seller', amt(st.due_from_seller.cents), true);
    h += sec('Due from buyer');
    (st.due_from_buyer.lines || []).forEach((l) => { h += row(esc(l.label) + ', ' + esc(l.days) + ' days', amt(l.amount_cents)); });
    h += row('Total due from buyer (assessment)', amt(st.due_from_buyer.cents), true);
    const cap = st.capitalization_fee || {};
    h += sec('Capitalization fee (capital contribution)');
    h += row(cap.configured ? (pct(cap.pct) + '% of the ' + money(cap.annual_assessment_cents) + ' annual assessment, not prorated, paid by the buyer') : 'Not configured for this community', amt(cap.cents), true);
    h += sec('Other fees');
    if (!(st.other_fees || []).length) h += row('None entered', money(0));
    (st.other_fees || []).forEach((f) => { h += row(esc(f.label) + ' (' + esc(f.payable_by) + ', payable to ' + esc(PAYEE[f.payable_to] || f.payable_to) + ')', money(f.amount_cents)); });
    h += sec('Total due at closing');
    h += row('Payable to the Association', amt(st.payable_to_association_cents), true);
    if (Number(st.payable_to_management_company_cents)) h += row('Payable to the management company', money(st.payable_to_management_company_cents), true);
    h += row('Total due at closing', amt(st.total_due_at_closing_cents), true);
    h += '</table>';
    const own = st.builder_ownership;
    if (own) {
      h += '<div style="margin-top:8px; font-size:12.5px;"><b>Builder ownership</b> from ' + (own.acquisition_date ? day(own.acquisition_date) + ' (' + esc(own.acquisition_basis || '') + ')' : '<span style="color:#a12828;">acquisition date not on file</span>') + '<table style="border-collapse:collapse; width:100%; margin-top:4px;">'
        + (own.periods || []).map((p) => row(esc(p.fiscal_year) + ': ' + day(p.from) + ' to ' + day(p.through) + ', ' + esc(p.days) + ' days' + (p.formula ? ' (' + esc(p.formula) + ')' : ''), amt(p.cents))).join('')
        + '</table>'
        + (own.prior_year_cents ? '<div>Earlier-year builder days: ' + money(own.prior_year_cents) + ' (recorded for reference; previously billed assessments stand, nothing is billed for them here).</div>' : '')
        + (own.flags || []).map((f) => '<div style="color:#8a5a00;">' + esc(f.kind === 'developer_period' ? 'Developer period' : 'Developer days billed to the builder') + ': ' + day(f.from) + ' to ' + day(f.through) + (f.cents != null ? ' ' + money(f.cents) : '') + '. ' + esc(f.note) + '</div>').join('')
        + (own.packet_remittances || []).map((r) => '<div style="color:#8a5a00;">Title already paid the Association: check ' + esc(r.check_number || '?') + ' ' + money(r.amount_cents) + (r.memo ? ' (' + esc(r.memo) + ')' : '') + '.</div>').join('')
        + (own.warnings || []).map((w) => '<div class="muted">' + esc(w) + '</div>').join('')
        + '</div>';
    }
    if (!st.complete) h += '<div style="margin-top:6px; padding:8px 10px; border-radius:6px; background:#fde7e7; color:#a12828; font-size:12.5px;"><b>Incomplete, do not release a settlement figure:</b> ' + esc((st.gap_text || st.gaps || []).join('; ')) + '.</div>';
    return '<div style="margin-top:10px;"><b>Closing statement</b>' + h + '</div>';
  }

  // The GL the posting makes, on the community's own revenue treatment.
  function books(p) {
    const inc = esc(p.income_account || 'income'), ar = esc(p.ar_account || 'AR'), dfr = p.deferral_account, adj = Number(p.builder_adjustment_cents || 0), rec = p.homeowner_recognition;
    const months = (rec && rec.months) || [];
    if (p.normalization_required) {
      const n = p.normalization_required;
      return 'Waiting for the accounting conversion to normalize the ' + money(n.annual_cents) + ' annual assessment (' + day(n.annual_date) + ') to the '
        + pct(n.builder_rate_pct) + '% builder rate and carry ' + esc(n.deferral_account) + ' without this lot\'s share. Nothing posts from here until it does.';
    }
    return 'Books, dated ' + day(p.settlement_date) + ': '
      + (adj > 0 ? 'Dr ' + ar + ' / Cr ' + inc + ' ' + money(adj) + ' (builder, its days have elapsed); ' : adj < 0 ? 'Dr ' + inc + ' / Cr ' + ar + ' ' + money(-adj) + ' (builder); ' : '')
      + (p.builder_normalized ? 'builder already normalized by conversion ' + esc(p.builder_normalized.conversion_batch || '') + ' to ' + money(p.builder_normalized.normalized_cents) + ' through ' + day(p.builder_normalized.covered_through) + ' (no second adjustment); ' : '')
      + (dfr ? 'Dr ' + ar + ' / Cr ' + esc(dfr) + ' Unearned ' + money(p.homeowner_due_cents) + ' (new owner), released to ' + inc + ' by the days it covers each month: '
               + months.map((m) => esc(String(m.month).slice(0, 7)) + ' ' + m.days + ' days ' + money(m.cents)).join(', ') + '.'
             : 'Dr ' + ar + ' / Cr ' + inc + ' ' + money(p.homeowner_due_cents) + ' (new owner).');
  }

  // The staged-proration queue. items = GET /api/assessment-proration/transfer/queue.
  const BADGE = { 'Staged': 'background:#fff3dc; color:#8a5a00;', 'Ready to Post': 'background:#e3f4e6; color:#1d6b2f;', 'Blocked': 'background:#fde7e7; color:#a12828;' };
  function queueHtml(items) {
    if (!items || !items.length) return '';
    const rows = items.map((it) => {
      const why = (it.reasons || []).map(esc).join('; ');
      const detail = it.status === 'Blocked'
        ? '<div style="font-size:12px; color:#5b6472; margin-top:3px;">' + why
          + ((it.builder_prior_rows || []).length ? '<br>Builder activity this year: ' + it.builder_prior_rows.map((x) => day(x.date) + ' ' + esc(x.description) + ' ' + money(x.amount_cents)).join('; ') : '')
          + (it.normalization_required ? '<br>' + esc(books({ normalization_required: it.normalization_required })) : '') + '</div>'
        : (why ? '<div style="font-size:12px; color:#5b6472; margin-top:3px;">' + why + '</div>' : '');
      const action = it.status === 'Ready to Post' ? '<button class="btn" style="padding:4px 10px; font-size:12.5px;" data-tpq="' + esc(it.proposal_id) + '">Review &amp; post</button>' : '';
      return '<tr><td>' + esc(it.property || '') + '</td><td>' + esc(it.outgoing_owner || it.builder || '') + ' <span class="muted">→</span> ' + esc(it.incoming_owner || '') + '</td>'
        + '<td>' + day(it.settlement_date) + '</td><td class="num">' + money(it.builder_due_cents) + (it.builder_normalized ? '<div style="font-size:11.5px; color:#5b6472;">' + money(it.builder_normalized.normalized_cents) + ' already normalized by conversion</div>' : (Number(it.builder_prior_billed_cents) ? '<div style="font-size:11.5px; color:#5b6472;">' + money(it.builder_prior_billed_cents) + ' billed; awaiting normalization</div>' : '')) + '</td>'
        + '<td class="num">' + money(it.homeowner_due_cents) + '</td>'
        + '<td><span class="badge" style="' + (BADGE[it.status] || '') + '">' + esc(it.status) + '</span>' + detail + '</td><td>' + action + '</td></tr>'
        + '<tr data-tpq-row="' + esc(it.proposal_id) + '" style="display:none;"><td colspan="7"></td></tr>';
    }).join('');
    return '<div class="card"><h2 class="sec">Builder transfer prorations</h2>'
      + '<div class="muted" style="margin-bottom:10px; font-size:12.5px;">Assessment prorations recorded at a builder-to-homeowner closing and not yet posted. Recalculated each time this list loads. Nothing posts until you review and confirm it.</div>'
      + '<div style="overflow-x:auto;"><table style="min-width:640px;"><thead><tr><th>Property</th><th>Outgoing → Incoming owner</th><th>Settlement</th><th class="num">Builder prorated</th><th class="num">Homeowner prorated</th><th>Status</th><th></th></tr></thead><tbody>'
      + rows + '</tbody></table></div></div>';
  }

  // Wire the queue's "Review & post" buttons inside container el. onDone reloads.
  function wireQueue(el, onDone) {
    el.querySelectorAll('[data-tpq]').forEach((b) => b.addEventListener('click', async (e) => {
      e.preventDefault();
      const id = b.getAttribute('data-tpq');
      const row = el.querySelector('[data-tpq-row="' + id + '"]'); const cell = row.firstChild;
      row.style.display = ''; cell.innerHTML = '<span class="muted">Recalculating…</span>';
      const post = async (confirmed) => {
        const r = await (window.staffFetch || fetch)('/api/assessment-proration/transfer/' + encodeURIComponent(id) + '/post', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: confirmed === true }) });
        const j = await r.json();
        if (r.status === 409 && j.proration) {
          cell.innerHTML = '';
          cell.appendChild(confirmPanel(j, { confirmLabel: 'Confirm and post', onConfirm: () => { cell.innerHTML = '<span class="muted">Posting…</span>'; post(true); }, onAck: () => {} }));
          return;
        }
        if (!r.ok || j.error) { cell.innerHTML = '<span class="badge err">' + esc(j.error || ('HTTP ' + r.status)) + '</span>'; return; }
        cell.innerHTML = resultHtml(j.proration, null);
        if (onDone) setTimeout(onDone, 1500);
      };
      post(false);
    }));
  }

  // The panel shown when the server asks for confirmation (409).
  // onConfirm / onAck are called when staff choose to proceed.
  function confirmPanel(body, { onConfirm, onAck, confirmLabel }) {
    const p = body.proration || {};
    const wrap = document.createElement('div');
    if (body.code === 'proration_blocked') {
      const rows = (p.builder_prior_rows || []).map((x) => '<li>' + day(x.date) + ' ' + esc(x.description) + ' ' + money(x.amount_cents) + '</li>').join('');
      wrap.innerHTML = box('<b>Assessment proration needs a person</b> (' + esc(p.builder || 'builder') + ' to new owner)'
        + '<div style="margin:6px 0;">' + esc((p.blocked_text || []).join('; ')) + '.</div>'
        + (rows ? '<div>The builder\'s assessment activity this year:</div><ul style="margin:4px 0 8px 18px;">' + rows + '</ul>' : '')
        + statementHtml(body.closing_statement)
        + '<div style="font-size:12.5px;">Nothing is guessed. You can record the ownership change now; the proration stays open until the ledger is clear, then post it from the sale.</div>'
        + '<button class="btn" data-tp="ack" style="margin-top:8px;">Record the transfer, leave the proration open</button>', 'warn');
      wrap.querySelector('[data-tp="ack"]').addEventListener('click', (e) => { e.preventDefault(); onAck(); });
    } else {
      const notReady = p.posting_ready === false;
      wrap.innerHTML = box('<b>Assessment proration</b> (' + esc(p.builder || 'builder') + ' to ' + esc(p.buyer_name || 'new owner') + ')'
        + '<div style="margin:8px 0;">' + breakdown(p) + statementHtml(body.closing_statement) + '</div>'
        + (notReady ? '<div style="margin:6px 0; padding:8px 10px; border-radius:6px; background:#fff8ec; border:1px solid #e8b86d; font-size:12.5px;"><b>Will be staged, not posted.</b> This community\'s accounting conversion is not posted yet, so the year\'s billing is not in trustEd\'s books. Recording the closing saves this calculation with the transfer; no charge, credit or GL entry is made. After the conversion posts, it is recomputed against the converted ledger and shown again before it posts.</div>' : '')
        + '<button class="btn" data-tp="ok" style="margin-top:4px;">' + (confirmLabel || (notReady ? 'Confirm, record, and stage the proration' : 'Confirm and record')) + '</button>');
      wrap.querySelector('[data-tp="ok"]').addEventListener('click', (e) => { e.preventDefault(); onConfirm(); });
    }
    return wrap;
  }

  // After the transfer: what happened to the proration.
  function resultHtml(r, retryJs) {
    if (!r) return '';
    if (r.status === 'posted' || r.status === 'already_posted' || r.status === 'completed_retry') {
      return '<span class="badge ok">Assessment proration posted</span> builder ' + money(r.builder_adjustment_cents) + ', new owner ' + money(r.homeowner_due_cents) + (r.journal_reference ? ' · GL ' + esc(r.journal_reference) : '') + (r.recognition_schedule_id ? ' · released monthly by its recognition schedule' : '') + '.';
    }
    if (r.status === 'staged') return '<span class="badge" style="background:#fff3dc; color:#8a5a00;">Assessment proration staged</span> builder ' + money(r.builder_adjustment_cents) + ', new owner ' + money(r.homeowner_due_cents) + '. Nothing posted: it posts after the accounting conversion, with a fresh confirmation.';
    if (r.status === 'blocked') return '<span class="badge err">Assessment proration not posted</span> ' + esc((r.blocked_text || r.blocked_reasons || []).join('; ')) + '. Resolve the ledger, then post it.' + (retryJs ? ' <a class="link" onclick="' + retryJs + '">Post proration</a>' : '');
    if (r.status === 'pending') return '<span class="badge err">Assessment proration NOT posted yet</span> ' + esc(r.error || '') + (retryJs ? ' <a class="link" onclick="' + retryJs + '">Retry</a>' : '');
    return '';
  }

  // Builder assessment coverage (issue #96): one status line. s = GET /api/assessment-proration/builder-coverage.
  // Shows nothing for a community with no builder rule; before the conversion it says so.
  const SEV = { ok: 'background:#e3f4e6; color:#1d6b2f;', amber: 'background:#fff3dc; color:#8a5a00;', red: 'background:#fde7e7; color:#a12828;' };
  function coverageHtml(s) {
    if (!s || !s.applies) return '';
    if (!s.converted) return '<div class="card" style="font-size:13px;"><b>Builder assessments</b> <span class="muted">· billed from the conversion forward; this community is not converted yet.</span></div>';
    const lots = s.lots || []; const c = s.counts || {};
    const minThru = lots.map((l) => l.covered_through).filter(Boolean).sort()[0] || null;
    const bad = lots.filter((l) => l.severity !== 'ok');
    const items = s.open_reconciling_items || [];
    const lines = bad.slice(0, 6).map((l) => esc(l.street_address) + ': ' + (l.covered_through ? 'through ' + day(l.covered_through) : 'no coverage') + (l.reason && l.reason !== 'behind' ? ' (' + esc(String(l.reason).replace(/_/g, ' ')) + ')' : ''));
    return '<div class="card" style="font-size:13px;"><b>Builder assessments</b> <span class="badge" style="' + (SEV[s.status] || '') + '">' + esc(s.status === 'ok' ? 'Current' : s.status === 'red' ? 'Exception' : 'Behind') + '</span>'
      + (s.accrual_active === false ? '<div style="margin-top:4px; color:#8a5a00;">The periodic builder billing has not been activated since the conversion; lots fall behind until it is.</div>' : '')
      + '<div class="muted" style="margin-top:4px;">' + (c.lots || 0) + ' builder lot' + (c.lots === 1 ? '' : 's') + ' · covered through ' + (minThru ? day(minThru) : '—') + ' (expected ' + day(s.expected_through) + ')'
      + (c.red ? ' · <span style="color:#a12828;">' + c.red + ' exception' + (c.red === 1 ? '' : 's') + '</span>' : '') + (c.amber ? ' · ' + c.amber + ' behind' : '')
      + (s.staged_run ? ' · <span style="color:#a12828;">an accrual run stopped part-way; run it again to finish</span>' : '') + '</div>'
      + (lines.length ? '<div style="margin-top:4px; color:#5b6472;">' + lines.join('<br>') + (bad.length > 6 ? '<br>…' : '') + '</div>' : '')
      + (items.length ? '<div style="margin-top:6px; color:#5b6472;">Open conversion reconciling items: ' + items.map((i) => esc(i.kind === 'deferral_residue' ? money(i.amount_cents) + ' in ' + i.account_number : ((i.detail && i.detail.lot) || 'builder lot') + ' (no resolved builder position)')).join('; ') + '</div>' : '')
      + '</div>';
  }

  window.TransferProration = { breakdown, statementHtml, books, confirmPanel, resultHtml, money, queueHtml, wireQueue, coverageHtml };
})();

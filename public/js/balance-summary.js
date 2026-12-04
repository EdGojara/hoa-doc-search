// ============================================================================
// public/js/balance-summary.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// The account summary at the top of the homeowner portal (home, Balance, My Account):
// current balance, the coming year's assessment (NOT YET DUE, never past due), payments
// in process, and the total to pay, "as of" the verified ledger-through date.
// Renders the server's balance_summary (lib/portal/balance_summary.js) exactly: the
// browser computes nothing. DOM is built with textContent only.
//
//   BalanceSummary.render(el, summary, { canPay, onPay, payLabel })
// ============================================================================
(function () {
  'use strict';
  var CSS = [
    '.bsum{background:#fff;border:1px solid #E5E3DA;border-radius:12px;box-shadow:0 1px 3px rgba(26,48,80,.06),0 4px 12px rgba(26,48,80,.04);margin:0 0 22px;overflow:hidden;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1a1a1a}',
    '.bsum-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;padding:16px 22px 10px;border-bottom:1px solid #eef2f7}',
    '.bsum-title{font-family:"Cormorant Garamond",Georgia,serif;font-size:22px;font-weight:600;color:#0B1D34;margin:0}',
    '.bsum-asof{font-size:12.5px;color:#64748b}',
    '.bsum-body{display:grid;grid-template-columns:1fr 300px;gap:0}',
    '.bsum-lines{padding:8px 22px 14px}',
    '.bsum-line{display:flex;justify-content:space-between;align-items:flex-start;gap:14px;padding:11px 0;border-bottom:1px dashed #e2e8f0}',
    '.bsum-line:last-child{border-bottom:none}',
    '.bsum-l{font-size:14.5px;font-weight:600;color:#0B1D34}',
    '.bsum-n{font-size:12.5px;color:#64748b;margin-top:2px}',
    '.bsum-amt{font-size:16px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap;color:#0B1D34}',
    '.bsum-amt.credit{color:#15803d}.bsum-amt.pending{color:#475569}',
    '.bsum-pill{display:inline-block;margin-left:6px;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:600;background:#eef2ff;color:#3730a3;vertical-align:1px}',
    '.bsum-pill.due{background:#fef3c7;color:#92400e}',
    '.bsum-total{background:#0B1D34;color:#FAFAF6;padding:18px 22px;display:flex;flex-direction:column;justify-content:center;gap:6px}',
    '.bsum-tl{font-size:11.5px;letter-spacing:.08em;text-transform:uppercase;color:rgba(255,255,255,.65)}',
    '.bsum-tv{font-family:"Cormorant Garamond",Georgia,serif;font-size:38px;font-weight:600;line-height:1.05;color:#fff;font-variant-numeric:tabular-nums}',
    '.bsum-tn{font-size:12.5px;line-height:1.45;color:rgba(255,255,255,.78)}',
    '.bsum-pay{margin-top:8px;align-self:flex-start;background:#D4AF37;color:#0B1D34;border:none;border-radius:8px;padding:10px 20px;font-weight:700;font-size:14.5px;cursor:pointer}',
    '.bsum-pay:hover{background:#e8c96e}',
    '@media (max-width:760px){.bsum-body{grid-template-columns:1fr}.bsum-head{padding:14px 16px 8px}.bsum-lines{padding:4px 16px 10px}.bsum-total{padding:16px}.bsum-tv{font-size:34px}.bsum-pay{align-self:stretch;text-align:center}}',
  ].join('\n');

  function ensureCss() {
    if (document.getElementById('bsum-css')) return;
    var s = document.createElement('style'); s.id = 'bsum-css'; s.textContent = CSS;
    document.head.appendChild(s);
  }
  function usd(cents) {
    return (Math.abs(Number(cents) || 0) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function line(label, note, amount, amtCls, pill, pillCls) {
    var row = el('div', 'bsum-line');
    var left = el('div');
    var l = el('div', 'bsum-l', label);
    if (pill) l.appendChild(el('span', 'bsum-pill' + (pillCls ? ' ' + pillCls : ''), pill));
    left.appendChild(l);
    if (note) left.appendChild(el('div', 'bsum-n', note));
    row.appendChild(left);
    row.appendChild(el('div', 'bsum-amt' + (amtCls ? ' ' + amtCls : ''), amount));
    return row;
  }

  function render(container, s, opts) {
    opts = opts || {};
    if (!container) return null;
    container.textContent = '';
    if (!s || !s.current) { container.style.display = 'none'; return null; }
    ensureCss();
    var card = el('section', 'bsum');
    card.setAttribute('aria-label', 'Account summary');

    var head = el('div', 'bsum-head');
    head.appendChild(el('h2', 'bsum-title', 'Your account'));
    if (s.as_of_label) head.appendChild(el('div', 'bsum-asof', s.as_of_label));
    card.appendChild(head);

    var body = el('div', 'bsum-body');
    var lines = el('div', 'bsum-lines');
    var c = s.current;
    // A credit is a credit, never an amount due; zero reads $0.00.
    lines.appendChild(line(c.label, c.note,
      c.kind === 'credit' ? '−' + usd(c.cents) : usd(c.cents),
      c.kind === 'credit' ? 'credit' : ''));
    // The coming year's assessment: NOT YET DUE. Never styled or worded as past due.
    if (s.upcoming) lines.appendChild(line(s.upcoming.label, s.upcoming.note, usd(s.upcoming.cents), '', s.upcoming.status || 'Not yet due'));
    if (s.pending) lines.appendChild(line(s.pending.label, s.pending.note, '−' + usd(s.pending.cents), 'pending'));
    body.appendChild(lines);

    var tot = el('div', 'bsum-total');
    tot.appendChild(el('div', 'bsum-tl', s.total_label || 'Total to pay'));
    tot.appendChild(el('div', 'bsum-tv', usd(s.total_payable_cents)));
    if (s.total_note) tot.appendChild(el('div', 'bsum-tn', s.total_note));
    if (opts.canPay && Number(s.total_payable_cents) > 0 && typeof opts.onPay === 'function') {
      var b = el('button', 'bsum-pay', opts.payLabel || ('Pay ' + usd(s.total_payable_cents)));
      b.type = 'button'; b.id = 'bsumPayBtn';
      b.addEventListener('click', opts.onPay);
      tot.appendChild(b);
    }
    body.appendChild(tot);
    card.appendChild(body);
    container.appendChild(card);
    container.style.display = '';
    return card;
  }

  /** Hide the card's Pay button (e.g. the account is with counsel). */
  function hidePay(container) {
    var b = container && container.querySelector('.bsum-pay');
    if (b) b.style.display = 'none';
  }

  window.BalanceSummary = { render: render, hidePay: hidePay };
})();

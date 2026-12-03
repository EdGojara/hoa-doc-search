// ============================================================================
// lib/payments/autopay_emails.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Every homeowner email about an AutoPay enrollment, in one place:
//
//   authorization_copy         terms 5.2: the copy of the recurring authorization
//   advance_notice             terms 5.3: amount, fee, total and date, 10+ days ahead
//   cancellation_confirmation  terms 9.3
//   payment_failed             a charge did not go through (and what happens next)
//   payment_returned           the bank returned a debit (terms 8.1, 8.3)
//   refund                     a payment was refunded (terms 8.4)
//   suspended                  AutoPay stopped (three failures, or a return that
//                              needs a new authorization)
//   paused_over_cap            the total was above the homeowner's maximum
//   skipped                    a payment was owed but not taken this cycle
//   ownership_terminated       terms 9.5: ended because ownership changed
//   reauthorization_required   terms 11.1/11.2: terms or fees changed
//
// ONCE PER (ENROLLMENT, DEDUPE KEY). Before sending, a row is claimed in
// assessment_autopay_notices (unique autopay_id + dedupe_key, migration 648). A
// re-run, a retry or two jobs at once find the row and send nothing. A failed
// send is recorded and may be claimed again by the next run.
//
// Content rules (Ed): plain and branded, from the Bedrock sender only
// (lib/email/sender_policy), Bedrock's contact from lib/brand.js, no AI or
// vendor branding, no em-dashes or en-dashes, method by last 4 only, the
// payment service fee on its own line. Demo communities are blocked by sendEmail's
// outbound guard (communityId is always passed).
// ============================================================================
'use strict';

const SCH = require('./autopay_schedule');

const usd = (c) => '$' + (Math.abs(Number(c) || 0) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plain = (s) => String(s == null ? '' : s).replace(/[–—]/g, '-').replace(/[ \t]+/g, ' ').trim();
const longDate = (d) => {
  if (!d) return '';
  const s = String(d).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  return new Date(`${s}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
};
const centralStamp = (t) => (t ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', dateStyle: 'long', timeStyle: 'short' }).format(new Date(t)) + ' Central' : '');

function contact() { return require('./assessment_intent').autopayContact(); }
function contactLine() { const c = contact(); return `Questions? Reply to this email or contact Bedrock at ${c.email} or ${c.phone}.`; }

function methodText(a) {
  if (!a) return 'your payment method';
  const last4 = a.method_last4 && /^\d{4}$/.test(String(a.method_last4)) ? String(a.method_last4) : null;
  if (a.method_kind === 'us_bank_account') return last4 ? `Bank account ending ${last4}` : 'Your bank account';
  if (a.method_kind === 'card') {
    const brand = String(a.method_label || 'Card').replace(/[^A-Za-z ]/g, '').trim().slice(0, 20) || 'Card';
    const b = brand.split(' ').map((w) => (w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join(' ');
    return last4 ? `${b} ending ${last4}` : b;
  }
  return 'your payment method';
}

function scheduleText(a) {
  if (!a || !SCH.STEP_MONTHS[a.frequency] || !a.day_of_month) return null;
  return SCH.describeSchedule({ frequency: a.frequency, day: a.day_of_month, anchorMonth: a.anchor_month, dayMode: a.charge_day_mode });
}

// Plain return reason for the homeowner; processor messages stay in our records.
function returnReason(code) {
  const c = String(code || '').toLowerCase();
  if (c === 'insufficient_funds' || c === 'r01') return 'Insufficient funds';
  if (c === 'uncollected_funds' || c === 'r09') return 'Uncollected funds';
  return 'Returned by your bank';
}

const howToCancel = (when) => {
  const c = contact();
  return `To change or cancel AutoPay, open your portal (${c.portal}) and go to Payments, email ${c.email} or call ${c.phone}${when ? `, at least three business days before ${when}` : ''}.`;
};

/**
 * PURE. One email. d = { kind, autopay, associationName, propertyAddress, ...kind fields }
 * -> { subject, text, html }
 */
function renderAutopayEmail(d) {
  const a = d.autopay || {};
  const assoc = plain(d.associationName || 'your association');
  const prop = plain(d.propertyAddress || '');
  const method = methodText(a);
  const next = longDate(d.nextChargeAt || a.next_charge_at);
  let title; let subject; let intro; let rows = []; let after = [];

  switch (d.kind) {
    case 'authorization_copy': {
      const r = a.authorization_record || d.record || {};
      title = 'Your AutoPay authorization';
      subject = `Your AutoPay authorization for ${prop || assoc}`;
      intro = `Thank you. This is your copy of the recurring payment authorization you gave on ${plain(centralStamp(r.authorized_at || a.authorized_at))}. Please keep it for your records.`;
      rows = [
        ['Authorized by', plain(r.payer_name || a.payer_name || '')],
        ['Email', plain(r.payer_email || a.payer_email || '')],
        ['Association', assoc], ['Property', prop],
        ['Payment method', method],
        ['Frequency', plain(r.frequency || '')],
        ['Payment date', plain(r.payment_date || '')],
        ['Amount', plain(r.amount_method || 'Your full account balance on each payment date')],
        ['Maximum per payment', r.maximum_cents ? `${usd(r.maximum_cents)} including the payment service fee` : 'No maximum'],
        ['First payment', longDate(r.first_payment_date || a.next_charge_at)],
        ['Terms version', plain(r.terms_version || a.authorized_terms_version || '')],
      ];
      after = [
        'Payment service fee schedule:',
        ...((r.fee_schedule || []).map((l) => `  ${plain(l)}`)),
        '',
        'Your authorization:',
        plain(r.recurring_authorization || a.recurring_authorization_text || ''),
        '',
        'Terms you accepted:',
        ...((r.disclosure || []).map((l) => `  - ${plain(l)}`)),
        '',
        howToCancel(),
      ];
      break;
    }
    case 'advance_notice': {
      title = 'Upcoming automatic payment';
      subject = `Scheduled payment of ${usd(d.totalCents)} to ${assoc} on ${next}`;
      intro = d.retry
        ? `Your bank returned an earlier automatic payment for insufficient or uncollected funds. As allowed by your authorization, we will present the same amount again on ${next}.`
        : 'This is your advance notice of a scheduled automatic payment.';
      rows = [
        ['Property', prop],
        ['Amount applied to your account', usd(d.amountCents)],
        ['Payment service fee (not applied to your account)', `${usd(d.feeCents)}${d.feeCents > 0 && d.feeLabel ? ` (${plain(String(d.feeLabel).replace(/^(?:Processing|Payment service) fee \(|\)$/g, ''))})` : ''}`],
        ['Total to be debited', usd(d.totalCents)],
        ['Date', next],
        ['From', method],
        ['To', assoc],
      ];
      after = [
        a.max_amount_cents ? `Your maximum per payment: ${usd(a.max_amount_cents)}.` : '',
        howToCancel(next),
      ];
      break;
    }
    case 'cancellation_confirmation': {
      title = 'AutoPay cancelled';
      subject = `AutoPay cancelled for ${prop || assoc}`;
      intro = `Your automatic payments to ${assoc} are cancelled. No further automatic payments will be taken.`;
      rows = [['Property', prop], ['Payment method', method], ['Request received', plain(centralStamp(d.receivedAt))], ['Cancelled', plain(centralStamp(d.cancelledAt))]];
      after = [
        d.inFlight ? `A payment submitted for processing on ${longDate(d.inFlight.date)} (${usd(d.inFlight.total_cents)}) may still complete. If you need it stopped, contact us and your bank right away.` : '',
        'Cancelling AutoPay does not cancel assessments or other amounts owed to your association. Please pay any balance by its due date.',
        'If you did not ask for this, contact us right away.',
      ];
      break;
    }
    case 'payment_failed': {
      title = 'Automatic payment did not go through';
      subject = `Automatic payment to ${assoc} did not go through`;
      intro = `We tried to take your automatic payment of ${usd(d.totalCents)} on ${longDate(d.attemptedOn)}, and it did not go through.`;
      rows = [['Property', prop], ['Payment method', method]];
      after = [
        d.retryOn ? `We will try again on ${longDate(d.retryOn)} for the same amount.` : '',
        'Your balance has not been paid. To avoid late charges, you can pay now in the portal.',
        howToCancel(),
      ];
      break;
    }
    case 'payment_returned': {
      title = 'Bank payment returned';
      subject = `Your bank returned an automatic payment to ${assoc}`;
      intro = `Your bank returned the automatic payment of ${usd(d.totalCents)} from ${longDate(d.chargeDate)}. The payment credit on your account is reversed, so the amount is owed again.`;
      rows = [['Property', prop], ['Payment method', method], ['Return reason', returnReason(d.code)]];
      after = [
        d.retryOn ? `Because it was returned for insufficient or uncollected funds, we will present the same amount again on ${longDate(d.retryOn)}. You will get a separate advance notice before then.`
          : 'This payment will not be presented again. Automatic payments are stopped until you set them up again.',
        'Your association may charge returned-payment fees or late charges as its governing documents allow. Your bank may charge its own fees.',
        howToCancel(),
      ];
      break;
    }
    case 'refund': {
      title = 'Automatic payment refunded';
      subject = `Refund of your automatic payment to ${assoc}`;
      intro = `A refund of ${usd(d.refundCents)} was issued for your automatic payment of ${longDate(d.chargeDate)}.`;
      rows = [['Property', prop], ['Refunded to', method], ['Confirmation number', plain(d.confirmationNumber || '')]];
      after = [];
      break;
    }
    case 'suspended': {
      title = 'AutoPay stopped';
      subject = `AutoPay for ${prop || assoc} has stopped`;
      intro = `Your automatic payments to ${assoc} have stopped. ${plain(d.reason || '')}`;
      rows = [['Property', prop], ['Payment method', method]];
      after = ['No further automatic payments will be taken. Any balance is still owed and can be paid in the portal.', howToCancel()];
      break;
    }
    case 'paused_over_cap': {
      title = 'Automatic payment not taken';
      subject = `Automatic payment to ${assoc} paused: above your maximum`;
      intro = `The payment due on ${next} would be ${usd(d.totalCents)} including the payment service fee, which is above the ${usd(a.max_amount_cents)} maximum you set. We did not take it, and AutoPay is paused.`;
      rows = [['Property', prop], ['Payment method', method]];
      after = ['To resume, open AutoPay in the portal and confirm your schedule and maximum. You can also pay now in the portal.', howToCancel()];
      break;
    }
    case 'skipped': {
      title = 'Automatic payment skipped';
      subject = `Automatic payment to ${assoc} was not taken`;
      intro = `We did not take your automatic payment scheduled for ${longDate(d.chargeDate)}. ${plain(d.reason || '')}`;
      rows = [['Property', prop]];
      after = ['Any balance is still owed and can be paid in the portal.', howToCancel()];
      break;
    }
    case 'ownership_terminated': {
      title = 'AutoPay ended: ownership changed';
      subject = `AutoPay ended for ${prop || assoc}`;
      intro = `Our records show that ownership of ${prop || 'this property'} has changed, so your automatic payments to ${assoc} have ended. No further payments will be taken from ${method}.`;
      rows = [['Property', prop], ['Ended', plain(centralStamp(d.cancelledAt))]];
      after = ['Any balance from your period of ownership is still owed. If this is not right, contact us right away.', contactLine()];
      break;
    }
    case 'reauthorization_required': {
      title = 'Please review your AutoPay terms';
      subject = `Action needed: updated AutoPay terms for ${prop || assoc}`;
      intro = `The AutoPay terms or payment service fee schedule for ${assoc} have changed. Your automatic payments continue under the terms you accepted until ${longDate(d.deadline)}. From that date they pause until you review and accept the updated terms in the portal.`;
      rows = [['Property', prop], ['Payment method', method]];
      after = [
        'Updated payment service fee schedule:',
        ...((d.feeSchedule || []).map((l) => `  ${plain(l)}`)),
        '',
        howToCancel(),
      ];
      break;
    }
    default:
      throw new Error(`unknown AutoPay email kind ${d.kind}`);
  }

  rows = rows.filter(([, v]) => v !== '' && v != null);
  const footer = `Automatic payments to ${assoc} with Bedrock Pay. Bedrock Association Management is the association's managing agent.`;
  const text = [intro, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', ...after.filter((l) => l !== null), '', contactLine(), '', footer]
    .join('\n').replace(/\n{3,}/g, '\n\n');
  const tr = rows.map(([k, v]) => `<tr><td style="padding:6px 12px;color:#6B7280;font-size:13px;">${esc(k)}</td><td style="padding:6px 12px;font-size:13px;text-align:right;">${esc(v)}</td></tr>`).join('');
  const afterHtml = after.filter((l) => l).map((l) => `<p style="font-size:14px;line-height:1.5;margin:6px 0;">${esc(l)}</p>`).join('');
  const html = `<div style="font-family:-apple-system,'Segoe UI',Arial,sans-serif;color:#0B1D34;max-width:560px;">
<h2 style="font-family:Georgia,serif;color:#0B1D34;font-weight:normal;margin:0 0 12px;">${esc(title)}</h2>
<p style="font-size:14px;line-height:1.5;">${esc(intro)}</p>
${tr ? `<table style="border-collapse:collapse;margin:14px 0;width:100%;">${tr}</table>` : ''}
${afterHtml}
<p style="font-size:13px;line-height:1.5;">${esc(contactLine())}</p>
<p style="color:#6B7280;font-size:11px;margin-top:24px;line-height:1.5;">${esc(footer)}</p>
</div>`;
  for (const s of [subject, text, html]) if (/[–—]/.test(s)) throw new Error('em-dash in homeowner email');
  return { subject: plain(subject), text, html };
}

/**
 * Claim, send, record. Never throws; returns { action }.
 * deps: { supabase, sendEmail?, fromAddress?, log? }
 */
async function sendAutopayEmail(deps, { autopay, kind, dedupeKey, data = {} }) {
  const log = deps.log || console;
  const supabase = deps.supabase;
  if (!autopay || !autopay.id) return { action: 'skipped', reason: 'no_enrollment' };
  const to = String(autopay.payer_email || '').trim();
  const key = String(dedupeKey || kind).slice(0, 200);
  let msg;
  try {
    const ctx = await contextFor(supabase, autopay);
    msg = renderAutopayEmail({ kind, autopay, ...ctx, ...data });
  } catch (e) { log.warn(`[autopay] ${kind} email for ${autopay.id} not rendered: ${e.message}`); return { action: 'error', error: e.message }; }

  // The claim. Only the caller that inserts (or re-claims a failed row) sends.
  const ins = await supabase.from('assessment_autopay_notices').insert({ autopay_id: autopay.id, kind, dedupe_key: key, to_email: to || null, subject: msg.subject, status: 'claimed' }).select('id').single();
  let rowId = ins.data && ins.data.id;
  if (ins.error) {
    if (!/duplicate|unique|23505/i.test(`${ins.error.code || ''} ${ins.error.message || ''}`)) {
      log.warn(`[autopay] ${kind} email for ${autopay.id} not claimed: ${ins.error.message}`);
      return { action: 'error', error: ins.error.message };
    }
    const again = await supabase.from('assessment_autopay_notices').update({ status: 'claimed', error: null })
      .eq('autopay_id', autopay.id).eq('dedupe_key', key).eq('status', 'failed').select('id');
    if (again.error || !again.data || !again.data.length) return { action: 'already_sent' };
    rowId = again.data[0].id;
  }
  const finish = async (patch) => {
    const { error } = await supabase.from('assessment_autopay_notices').update(patch).eq('id', rowId);
    if (error) log.warn(`[autopay] notice record ${rowId} not updated: ${error.message}`);
  };
  if (!to) { await finish({ status: 'skipped', error: 'no email on file for this enrollment' }); return { action: 'no_recipient' }; }
  const fromAddress = deps.fromAddress !== undefined ? deps.fromAddress : process.env.RESEND_FROM_EMAIL;
  const { isBedrockSender } = require('../email/sender_policy');
  if (!isBedrockSender(fromAddress)) {
    await finish({ status: 'failed', error: 'sender_not_bedrock' });
    log.error(`[autopay] ${kind} email for ${autopay.id} NOT SENT: the sender is not a Bedrock verified sender`);
    return { action: 'not_sent', reason: 'sender_not_bedrock' };
  }
  const send = deps.sendEmail || require('../notifications/email').sendEmail;
  let r;
  try {
    r = await send({ to, from: fromAddress, subject: msg.subject, text: msg.text, html: msg.html, module: 'payments', event: `autopay_${kind}`,
      communityId: autopay.community_id, idempotencyKey: `autopay-${autopay.id}-${key}` });
  } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || r.ok === false) {
    await finish({ status: 'failed', error: String((r && (r.error || r.reason)) || 'send failed').slice(0, 500) });
    log.warn(`[autopay] ${kind} email for ${autopay.id} failed: ${(r && (r.error || r.reason)) || 'send failed'}`);
    return { action: 'failed', error: r && (r.error || r.reason) };
  }
  await finish({ status: 'sent', sent_at: new Date().toISOString(), message_id: (r && (r.vendor_message_id || r.id || r.message_id)) || null });
  return { action: 'sent', subject: msg.subject, text: msg.text };
}

async function contextFor(supabase, autopay) {
  const out = { associationName: null, propertyAddress: null };
  const [c, p] = await Promise.all([
    autopay.community_id ? supabase.from('communities').select('name, hoa_legal_name').eq('id', autopay.community_id).maybeSingle() : { data: null },
    autopay.property_id ? supabase.from('properties').select('street_address').eq('id', autopay.property_id).maybeSingle() : { data: null },
  ]);
  if (c && c.error) throw new Error(`community: ${c.error.message}`);
  if (p && p.error) throw new Error(`property: ${p.error.message}`);
  out.associationName = c && c.data ? (c.data.hoa_legal_name || c.data.name) : null;
  out.propertyAddress = p && p.data ? p.data.street_address : null;
  return out;
}

module.exports = {
  returnReason, renderAutopayEmail, sendAutopayEmail, methodText, scheduleText, usd, longDate, centralStamp };

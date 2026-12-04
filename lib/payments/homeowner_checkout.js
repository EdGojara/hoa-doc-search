// ============================================================================
// lib/payments/homeowner_checkout.js  (Ed 2026-09-27)
// ----------------------------------------------------------------------------
// Who may start a homeowner payment, and for which lot. The lot comes ONLY from
// the signed-in portal session's own scope; nothing the browser sends can point
// the payment at another property.
// ============================================================================

const PAYING_ROLES = new Set(['homeowner', 'board_member']);

// scoped = resolveScopedProperty() result for this session.
// -> { ok:true, propertyId } | { ok:false, status, error }
function authorizeHomeownerPayment({ user, mimic, scoped, requestedPropertyId }) {
  if (!user) return { ok: false, status: 401, error: 'not_signed_in' };
  if (mimic) return { ok: false, status: 403, error: 'staff_view_cannot_pay', detail: 'A staff "view as homeowner" session cannot make a payment.' };
  if (!PAYING_ROLES.has(user.role)) return { ok: false, status: 403, error: 'role_cannot_pay' };
  if (!scoped || scoped.isManager) return { ok: false, status: 403, error: 'role_cannot_pay' };
  const own = (scoped.allProperties || []).map((p) => String(p.id));
  if (!own.length) return { ok: false, status: 404, error: 'no_property' };
  if (requestedPropertyId) {
    // Explicitly asking for a lot that is not yours is refused, never silently redirected.
    if (!own.includes(String(requestedPropertyId))) return { ok: false, status: 403, error: 'property_not_yours' };
    return { ok: true, propertyId: String(requestedPropertyId) };
  }
  if (own.length > 1) return { ok: false, status: 400, error: 'property_required', detail: 'You have more than one property; choose which to pay.' };
  return { ok: true, propertyId: own[0] };
}


// ----------------------------------------------------------------------------
// paymentAccess (Ed 2026-12-04): the ONE answer to "what may this session do on
// the Pay page for this lot?", used by the /pay routes AND by the payloads that
// decide the Make a Payment button (/me, /account), so the button and the page
// never disagree.
//   'pay'     a homeowner or board member paying a lot they own (the checks in
//             authorizeHomeownerPayment above, unchanged).
//   'preview' a staff "view as homeowner" session on a lot that homeowner could
//             pay, or a manager with a lot in scope selected (?property_id): the
//             real Pay page, labeled preview. The server refuses quote and
//             confirm for these sessions; no payment can be made.
//   'none'    nothing to offer; `message` says why in homeowner words.
// -> { mode, reason, message, propertyId|null }
// ----------------------------------------------------------------------------
const PREVIEW_NOTICE = 'Preview: this is what the homeowner sees. No payment can be made in preview.';
const OFFICE = 'our office';
const GENERIC_MESSAGE = `Online payment is temporarily unavailable. Please try again later or contact ${OFFICE}.`;
const NOT_ENABLED_MESSAGE = "Online payment isn't available for your association yet. You can pay by check using the coupon on your statement.";
const OWNER_ONLY_MESSAGE = `Online payment is available to the property owner. If you own this property, please contact ${OFFICE}.`;
const MESSAGES = {
  role_cannot_pay: OWNER_ONLY_MESSAGE,
  role_not_authorized: OWNER_ONLY_MESSAGE,
  renter: OWNER_ONLY_MESSAGE,
  staff_view_cannot_pay: PREVIEW_NOTICE,
  preview_only: PREVIEW_NOTICE,
  not_signed_in: 'Please sign in again.',
  session_invalid: 'Please sign in again.',
  no_property: `We couldn't find a property on your account. Please contact ${OFFICE}.`,
  property_required: 'Choose which property to pay.',
  property_not_yours: "This property isn't on your account.",
  property_not_available: "This property isn't on your account.",
  property_outside_manager_scope: "This property isn't on your account.",
  community_not_taking_payments: NOT_ENABLED_MESSAGE,
  online_payments_not_enabled: NOT_ENABLED_MESSAGE,
  community_stripe_not_onboarded: NOT_ENABLED_MESSAGE,
  stripe_not_ready: NOT_ENABLED_MESSAGE,
  payment_fees_not_configured: NOT_ENABLED_MESSAGE,
  no_payment_methods_enabled: NOT_ENABLED_MESSAGE,
  payment_terms_not_published: NOT_ENABLED_MESSAGE,
};

// The words a homeowner sees for an error code; the code itself is never shown.
// nothing_due uses the server's hint. allowHint: an in-flow error (quote/confirm:
// amount checks, a card decline) whose server hint is already written for the
// homeowner; elsewhere an unmapped code gets the generic sentence.
function friendlyPaymentMessage(code, hint, { allowHint = false } = {}) {
  if (code && Object.prototype.hasOwnProperty.call(MESSAGES, code)) return MESSAGES[code];
  if (code === 'nothing_due') return hint || 'Nothing is due right now.';
  if (allowHint && hint) return String(hint);
  return GENERIC_MESSAGE;
}

const STATUS = { not_signed_in: 401, no_property: 404, property_required: 400 };
const none = (reason) => ({ mode: 'none', reason, message: friendlyPaymentMessage(reason), propertyId: null, status: STATUS[reason] || 403 });

function paymentAccess({ user, mimic, scoped, propertyId }) {
  if (!user) return none('not_signed_in');
  const asked = propertyId ? String(propertyId) : null;
  // Staff viewing as a homeowner: what that homeowner could do, as a preview.
  if (mimic) {
    const h = authorizeHomeownerPayment({ user, mimic: null, scoped, requestedPropertyId: asked });
    if (!h.ok) return none(h.error);
    return { mode: 'preview', reason: 'staff_view_cannot_pay', message: PREVIEW_NOTICE, propertyId: h.propertyId, status: 403 };
  }
  // A manager: preview of the selected lot, only inside the manager's scope.
  if (user.role === 'manager' || (scoped && scoped.isManager)) {
    if (!scoped || scoped.error === 'property_outside_manager_scope') return none('property_not_yours');
    if (!scoped.property) return none('property_required');
    const pid = String(scoped.property.id);
    if (asked && asked !== pid) return none('property_not_yours');
    return { mode: 'preview', reason: 'manager_preview', message: PREVIEW_NOTICE, propertyId: pid, status: 403 };
  }
  const h = authorizeHomeownerPayment({ user, mimic: null, scoped, requestedPropertyId: asked });
  if (!h.ok) return none(h.error);
  return { mode: 'pay', reason: null, message: null, propertyId: h.propertyId, status: 200 };
}

// What the Make a Payment button says for an access result (null = no button).
function paymentButtonLabel(access) {
  if (!access) return null;
  return access.mode === 'pay' ? 'Make a Payment' : access.mode === 'preview' ? 'Preview payment page' : null;
}

// The browser's copy of the access result: no internal ids beyond the lot.
function accessForClient(access) {
  return { mode: access.mode, reason: access.reason, message: access.message, button_label: paymentButtonLabel(access) };
}

module.exports = { authorizeHomeownerPayment, PAYING_ROLES, paymentAccess, noPaymentAccess: none, friendlyPaymentMessage, paymentButtonLabel, accessForClient, PREVIEW_NOTICE, GENERIC_MESSAGE, MESSAGES };

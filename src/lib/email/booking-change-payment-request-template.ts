/**
 * The payment-request email's template name: its `EmailLog` rows, the durable
 * row id its "still wanted?" check reads back, and the key that check is
 * registered under (`email/retry-still-wanted.ts`). A leaf, so none of those
 * loads a template.
 */
export const BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME = "booking-change-payment-request";

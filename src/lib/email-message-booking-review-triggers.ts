/**
 * When each booking-review email goes and how often, as the template editor
 * shows it. Moved out of `TEMPLATE_TRIGGER_METADATA` in
 * `email-message-registry.ts`, which is past its size ceiling; that object
 * spreads these in.
 */
export const BOOKING_REVIEW_TRIGGERS = {
  "booking-review-approved-payment-link": {
    triggerSummary: "An officer approves a booking whose owner needs a secure payment link instead of signing in",
    frequency: "Once per approval that replaces the payment link",
  },
  "booking-review-approved": {
    triggerSummary:
      "Admin approved a booking held for minors review, releasing it for payment",
    frequency:
      "Once per approval decision, to the owner, unless the admin opts out of notifying (#1790) or the payment-link email goes instead (ALP-1281)",
  },
  "booking-review-rejected": {
    triggerSummary:
      "Admin declined a booking held for minors review; the booking is cancelled",
    frequency:
      "Once per rejection decision, to the owner (suppressible #1790; the always-notify cancellation email still sends)",
  },
};

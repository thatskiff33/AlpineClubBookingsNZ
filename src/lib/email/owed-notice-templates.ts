/**
 * #5433 PR 4: the template names of the member notices the confirm-pending job
 * owes, and (ALP-1376) of the member's notice that a booking was cancelled because
 * the lodge was full when its payment arrived, and (ALP-1447) of the waiting
 * member's notice that a lodge cannot offer them a place, and (#5433, IB) of a
 * cancelled booking's email to its owner, used by each sender for its `EmailLog` rows and by the owed notice that
 * reads the email's durable row id (`hold-ended-cancellation-notices.ts`,
 * `saved-card-unusable-notices.ts`, `split-guest-payment-link-notice.ts`,
 * `lodge-full-cancellation-notices.ts`, `waitlist-refusal-notices.ts`, `cancelled-credit-notice.ts`). The
 * payment link's name also keys the "No emails" withhold record (#1967, #2956).
 * A rename of a sender alone would make every such email read as never sent. One spelling each (`INV-SSOT-001`),
 * checked against the email registry by `satisfies`. A leaf, so neither side
 * loads a template to read it.
 */
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";

export const BOOKING_REQUEST_PAYMENT_EXPIRED_TEMPLATE = "booking-request-payment-expired" satisfies EmailAuditTemplateName;
export const SPLIT_GUEST_PORTION_CANCELLED_TEMPLATE = "split-guest-portion-cancelled" satisfies EmailAuditTemplateName;
export const SAVED_CARD_CHARGE_FAILED_TEMPLATE = "saved-card-charge-failed" satisfies EmailAuditTemplateName;
export const SPLIT_GUEST_PAYMENT_LINK_TEMPLATE = "split-guest-payment-link" satisfies EmailAuditTemplateName;
export const WAITLIST_OFFER_BLOCKED_TEMPLATE = "waitlist-offer-blocked" satisfies EmailAuditTemplateName;
export const BOOKING_CANCELLED_TEMPLATE = "booking-cancelled" satisfies EmailAuditTemplateName;
export const BOOKING_LODGE_FULL_CANCELLED_TEMPLATE = "booking-lodge-full-cancelled" satisfies EmailAuditTemplateName;

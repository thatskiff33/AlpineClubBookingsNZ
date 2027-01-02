/**
 * #5433: every kind of owed notice this release may write. A marker can be
 * written only with one of these (`OwedNoticeInput.kind`), and the registry
 * must deliver exactly these (`owed-notice-registry.test.ts`), so a typo or a
 * missed registration fails to compile or fails that test instead of leaving
 * a member's notice in a table no sweep reads.
 *
 * A leaf module, importing nothing, so any deliverer module can name its kind
 * without importing the registry or the drain.
 */
export const OWED_NOTICE_KINDS = [
  "booking-bump-member",
  "booking-bump-officers",
  "waitlist-offer-member",
  "waitlist-offer-officers",
  "waitlist-offer-expired",
  "waitlist-offer-lapsed-untold",
  "booking-confirmed",
  // #5433 PR 4, the rest of the confirm-pending job.
  "request-hold-cancelled-member",
  "request-hold-cancelled-officers",
  "split-guest-cancelled-member",
  "split-guest-cancelled-officers",
  "split-guest-payment-link",
  "saved-card-unusable-member",
  "saved-card-unusable-officers",
  // ALP-1376: a booking cancelled because the lodge was full when its payment arrived.
  "lodge-full-cancelled-member",
  "lodge-full-cancelled-officers",
  // ALP-1385: an unconfirmed booking stopped or sent in for an officer to decide.
  "booking-review-waiting-officers",
  // ALP-1431: a free booking left on hold, cancelled because the lodge is full.
  "free-hold-full-member",
  "free-hold-full-officers",
  // ALP-1447: a lodge cannot offer a waiting member a place, and why.
  "waitlist-offer-blocked",
  // #5433 (IB): a booking cancelled because its Internet Banking hold ran out.
  "cancelled-credit-member",
] as const;

export type OwedNoticeKind = (typeof OWED_NOTICE_KINDS)[number];

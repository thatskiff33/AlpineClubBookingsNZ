import { readLoadedObject } from "@/hooks/loaded-reply";
import { writeForAudience, type RefusalAudience, type WriteWording } from "@/hooks/refused-write";
import { ApiRefusalError, jsonObjectOrNull, refusalMessageOr } from "@/lib/api-error-message";
import type { ChangeRequestEstimate } from "@/lib/booking-change-request-guests";
import {
  MEMBER_BOOKING_CHANGE_FORBIDDEN,
  MEMBER_CANCEL_PREVIEW_FORBIDDEN,
  MEMBER_CHANGE_ESTIMATE_FORBIDDEN,
  MEMBER_REQUEST_FORBIDDEN,
} from "@/lib/member-refusal-copy";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * Asking a Booking Officer to allow a booking that breaks a rule. Whoever sends
 * it, member or officer, finds it in their own list on My Bookings.
 */
const FIND_REQUEST = "My Bookings and look for the request under My booking-rule requests before sending it again.";
const EXCEPTION_REQUEST = {
  failed: "Failed to send the request",
  outcome: "the request was sent",
  check: `Copy your explanation, then open ${FIND_REQUEST}`,
} satisfies WriteWording;

/** For a throw that is not the request's own refusal, such as a bug. */
export const EXCEPTION_REQUEST_UNVERIFIED = unverifiedWriteMessage(EXCEPTION_REQUEST.outcome, EXCEPTION_REQUEST.check);

/** The same refusal once the card holding the explanation has gone, so there is nothing left to copy. */
export function lateExceptionRefusal(error: unknown): string {
  return refusalMessageOr(error, EXCEPTION_REQUEST_UNVERIFIED).replace(EXCEPTION_REQUEST.check, `Open ${FIND_REQUEST}`);
}

/**
 * How the booking page's own controls word a refused or unanswered request
 * (#5347): the ones an officer acting for the member uses as well as the member.
 * The page decides which of the two is reading (`refusalAudience` in
 * `_lib/booking-detail-viewer.ts`). The switch to Internet Banking is offered to
 * the owner only, so it is always worded for a member; the promo correction on a
 * finished stay is offered to an officer only, so it is always worded for one.
 * The booking wizard's exception request is always the signed-in member's own,
 * so it too is always worded for a member.
 *
 * A 4xx keeps the route's sentence, and every one is sent before the booking is
 * changed. (A cancel's or a switch's 409 can follow an unpaid card payment being
 * called off at Stripe, which leaves the booking as it was.) Any other 5xx is
 * unconfirmed. Cancelling commits in steps (card refunds and linked bookings
 * follow the cancel itself), so its last catch can follow a cancelled booking,
 * and its busy 503 asks for the status to be checked rather than saying nothing
 * changed; that sentence is kept, as is the switch's, and the draft confirm's,
 * the deletes' and the change exception's, which say nothing was saved. An
 * appeal, a change request or an exception request is recorded before the alerts
 * that follow it, and a second one is refused only while the first is waiting, so
 * none says that sending again is safe.
 */
const BOOKING_WRITES = {
  notes: {
    failed: "Failed to save notes",
    outcome: "the notes were saved",
    check: "Copy what you typed, then reload the page to see the notes the booking has before saving again.",
  },
  arrivalTime: {
    failed: "Failed to save arrival time",
    outcome: "your change to the arrival time was saved",
    check: "Reload the page to see the time the booking has before saving again.",
  },
  cancel: {
    failed: "Failed to cancel booking",
    outcome: "the booking was cancelled",
    check:
      "Reload the page and check the booking's status before trying again, because the cancellation and any refund may already have gone through.",
    contended: true,
  },
  confirmDraft: {
    failed: "Failed to confirm booking",
    outcome: "this draft was confirmed",
    check: "Reload the booking and check its status before trying again.",
    contended: true,
    // Confirming somebody else's draft needs the Full Admin role, not Bookings edit.
    fullAdmin: true,
  },
  // Deleting and appealing for somebody else need Full Admin too.
  deleteDraft: {
    failed: "Failed to delete booking",
    outcome: "this draft was deleted",
    check: "Reload the page before trying again. If the booking can no longer be found, it was deleted.",
    contended: true,
    fullAdmin: true,
  },
  deleteCancelled: {
    failed: "Failed to delete booking",
    outcome: "this booking was deleted",
    check: "Copy your reason, then reload the page before trying again. A deleted booking says so at the top.",
    contended: true,
    fullAdmin: true,
  },
  refundAppeal: {
    failed: "Failed to submit the refund appeal",
    outcome: "the refund appeal was sent",
    check: "Copy what you typed, then reload the page and look for the appeal in this section before sending it again.",
    fullAdmin: true,
  },
  switchToInternetBanking: {
    failed: "Unable to switch to internet banking right now.",
    outcome: "this booking was switched to internet banking",
    check:
      "Reload the page and check how this booking is to be paid before trying again or paying, because the switch may already have gone through and an invoice may be on its way.",
    contended: true,
  },
  changeRequest: {
    failed: "Failed to submit request",
    outcome: "the request was sent",
    check: "Copy your note, then reload the page and look for the request under Change Requests before sending it again.",
  },
  /** The edit panel's, on an existing booking. */
  changeException: { ...EXCEPTION_REQUEST, contended: true },
  /** The wizard's, whose route has no worded busy 503. */
  newBookingException: EXCEPTION_REQUEST,
  promoCorrection: {
    failed: "Failed to send the promo correction request",
    outcome: "the promo correction request was sent",
    check: "Look for it on the Changes tab of Booking Requests before sending it again.",
  },
} satisfies Record<string, WriteWording>;

type BookingWrite = keyof typeof BOOKING_WRITES;

/** What a member is told instead where the write asks for something and changes no booking. */
const MEMBER_FORBIDDEN: Partial<Record<BookingWrite, string>> = {
  refundAppeal: MEMBER_REQUEST_FORBIDDEN,
  changeRequest: MEMBER_REQUEST_FORBIDDEN,
  changeException: MEMBER_REQUEST_FORBIDDEN,
  newBookingException: MEMBER_REQUEST_FORBIDDEN,
};

export const bookingWrite = (audience: RefusalAudience, write: BookingWrite): WriteWording =>
  writeForAudience(audience, BOOKING_WRITES[write], MEMBER_FORBIDDEN[write] ?? MEMBER_BOOKING_CHANGE_FORBIDDEN);

export const CANCEL_PREVIEW_FAILED = "Failed to load cancellation details";

/** The preview is a read, but only Bookings edit opens it for somebody else's booking. */
export const ADMIN_CANCEL_PREVIEW_FORBIDDEN =
  "Your admin role cannot load the cancellation details for this booking. Bookings edit access is required. Refresh the page to see the latest permissions.";

/** What `GET /api/bookings/[id]/cancel-preview` answered, or a throw of the refusal to show. */
export const readCancelPreview = (response: Response, audience: RefusalAudience) =>
  readLoadedObject(
    response,
    CANCEL_PREVIEW_FAILED,
    audience === "admin" ? ADMIN_CANCEL_PREVIEW_FORBIDDEN : MEMBER_CANCEL_PREVIEW_FORBIDDEN,
  );

export const CHANGE_ESTIMATE_FAILED = "Could not work out the price";

/** The estimate is a read, but only Bookings edit opens it for somebody else's booking. */
export const ADMIN_CHANGE_ESTIMATE_FORBIDDEN =
  "Your admin role cannot work out the price for this booking. Bookings edit access is required. Refresh the page to see the latest permissions.";

/** What `POST /api/bookings/[id]/change-requests/quote` answered, or a throw of the refusal to show. */
export async function readChangeRequestEstimate(
  response: Response,
  audience: RefusalAudience,
): Promise<ChangeRequestEstimate> {
  const { estimate } = await readLoadedObject(
    response,
    CHANGE_ESTIMATE_FAILED,
    audience === "admin" ? ADMIN_CHANGE_ESTIMATE_FORBIDDEN : MEMBER_CHANGE_ESTIMATE_FORBIDDEN,
  );
  if (jsonObjectOrNull(estimate) === null) throw new ApiRefusalError(CHANGE_ESTIMATE_FAILED);
  return estimate as ChangeRequestEstimate;
}

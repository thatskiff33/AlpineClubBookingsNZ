import { readLoadedObject } from "@/hooks/loaded-reply";
import { writeForAudience, type RefusalAudience, type WriteWording } from "@/hooks/refused-write";
import { MEMBER_BOOKING_CHANGE_FORBIDDEN, MEMBER_CANCEL_PREVIEW_FORBIDDEN } from "@/lib/member-refusal-copy";

/**
 * How the booking page's own controls word a refused or unanswered request
 * (#5347): the ones an officer acting for the member uses as well as the member.
 * The page decides which of the two is reading (`refusalAudience` in
 * `_lib/booking-detail-viewer.ts`).
 *
 * A 4xx keeps the route's sentence, and every one is sent before the booking is
 * changed. (A cancel's 409 can follow an unpaid card payment being called off at
 * Stripe, which leaves the booking as it was.) Any other 5xx is unconfirmed.
 * Cancelling commits in steps (card refunds and linked bookings follow the
 * cancel itself), so its last catch can follow a cancelled booking, and its busy
 * 503 asks for the status to be checked rather than saying nothing changed; that
 * sentence is kept, as is the draft confirm's, which says nothing was saved.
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
} satisfies Record<string, WriteWording>;

export const bookingWrite = (audience: RefusalAudience, write: keyof typeof BOOKING_WRITES): WriteWording =>
  writeForAudience(audience, BOOKING_WRITES[write], MEMBER_BOOKING_CHANGE_FORBIDDEN);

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

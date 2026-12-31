// The request body and refusal shapes of
// `POST /api/admin/bookings/[id]/confirm-pending-guests`, moved out of that route
// to keep it under its size ceiling (#5145). The schema and the overbooked-night
// reader moved verbatim; `lockedClaimRefusalBody` is the 409 body both locked
// branches (the $0 confirm and the charge claim) used to spell out in full.
//
// #5681: after "Confirm without emailing", every answer that can say whether
// the member is, or will be, emailed carries `notifyChoiceHeld`, built here.
import { BookingStatus, type Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { z } from "zod";

import { supervisionAnswerShape } from "@/lib/adult-supervision-confirm";
import { savedCardChargeCents } from "@/lib/booking-payment-state";
import { isUnpaidApprovedRequestBooking } from "@/lib/booking-status";
import { checkCapacityForGuestRanges, type CapacityProposedGuest, type NightAvailability } from "@/lib/capacity";
import logger from "@/lib/logger";
import { overCapacityNights, wholeLodgeBlockedNights } from "@/lib/over-capacity-confirmation";
import { describeUnreleasedClaim, type SavedCardReleaseOutcome } from "@/lib/saved-card-charge-claim";
import { describeUnsettledPaymentIntent } from "@/lib/saved-card-charge-settle";

export const confirmPendingGuestsSchema = z.object({
  allowOverbook: z.boolean().optional(),
  // #1769b (#1705 semantics): per-action member-email choice. This route is
  // requireAdmin()-only, so no actor gate is needed. Absent = notify (default);
  // false suppresses the confirmation email (only sent on the zero-amount and
  // charged-card outcomes). A non-boolean value is rejected with 400.
  notifyMember: z.boolean().optional(),
  // `INV-HOST-058`: why a child may stay a night with no adult. Sent only after a
  // 409 `ADULT_SUPERVISION_CONFIRM_REQUIRED` named the nights, with the nights it
  // named; the member can read the reason.
  ...supervisionAnswerShape,
});

/** This 409 carries dates alone; the ONE definition supplies them (#2930). */
const getOverbookedNightDates = (nightDetails: NightAvailability[]): string[] =>
  overCapacityNights({ nightDetails }).map((night) => night.date);

/**
 * The refusal both locked branches (the $0 confirm and the charge claim) make
 * when the stay does not fit, or null when it may go ahead. An exclusive
 * whole-lodge hold (ADR-001 decision 5, issue #118) refuses even under
 * `allowOverbook`: held nights are pinned to 0, so they never appear in
 * `overbookDates` and this is the only guard that catches them.
 */
function capacityRefusal(
  { available, nightDetails }: { available: boolean; nightDetails: NightAvailability[] },
  allowOverbook: boolean,
) {
  const blockedNights = wholeLodgeBlockedNights({ nightDetails });
  if (blockedNights.length > 0) {
    return {
      error: "WHOLE_LODGE_HOLD_BLOCKED" as const,
      code: "WHOLE_LODGE_HOLD_BLOCKED" as const,
      blockedNights,
      status: 409,
    };
  }
  if (!available && !allowOverbook) {
    return {
      error: "CAPACITY_EXCEEDED" as const,
      overbookDates: getOverbookedNightDates(nightDetails),
      status: 409,
    };
  }
  return null;
}

/**
 * What the lodge's beds say to both locked branches: whether the stay fits (one
 * that does not is stamped as let in over capacity), and the refusal, if any.
 * ALP-1288: an approved request already holds its beds, so confirming it lets
 * nobody in. There is nothing to ask the officer, refuse or stamp. The caller
 * holds the lodge's capacity lock and passes the booking as re-read under it.
 */
export async function capacityAtConfirm(
  tx: Prisma.TransactionClient,
  booking: {
    id: string;
    lodgeId: string;
    status: BookingStatus;
    checkIn: Date;
    checkOut: Date;
    guests: CapacityProposedGuest[];
    originBookingRequest: { id: string } | null;
  },
  allowOverbook: boolean,
) {
  const capacity = await checkCapacityForGuestRanges(
    booking.lodgeId, booking.checkIn, booking.checkOut, booking.guests, booking.id, tx,
  );
  const fits =
    capacity.available ||
    isUnpaidApprovedRequestBooking({ status: booking.status, isRequestConverted: Boolean(booking.originBookingRequest) });
  return { fits, refusal: fits ? null : capacityRefusal(capacity, allowOverbook) };
}

/** ALP-1255: the 409 when `requestBedsAlreadyHeld`, for a page opened before the button went. */
export const REQUEST_BEDS_ALREADY_HELD_MESSAGE =
  "This booking's beds are already held until it is paid, expires or is cancelled.";

/**
 * ALP-1255: whether "Confirm pending guests now" could only take the beds away.
 * An unpaid approved request booking already holds them, so with money owing and
 * no saved card to charge, moving it to payment-owed would release them and end
 * its deadline. The page hides the button on this answer and the route refuses
 * on it. With nothing owing, or a card to charge, the button still confirms.
 */
export function requestBedsAlreadyHeld(
  booking: Parameters<typeof savedCardChargeCents>[0] & {
    status: BookingStatus;
    originBookingRequest: { id: string } | null;
  },
  savedCard: object | null,
): boolean {
  return (
    isUnpaidApprovedRequestBooking({
      status: booking.status,
      isRequestConverted: Boolean(booking.originBookingRequest),
    }) &&
    savedCard === null &&
    savedCardChargeCents(booking) !== 0
  );
}

/**
 * The 409 body for a refusal a locked branch returned: its error, plus the
 * `code`, `overbookDates`, `blockedNights` and children's nights it carries when it
 * carries them.
 * `error` is optional in the type only: the callers' `"error" in` guard leaves
 * the success member in TypeScript's normalised union with `error?: undefined`,
 * exactly as the inline body this replaced read it.
 */
export function lockedClaimRefusalBody(refusal: {
  error?: string;
  code?: string;
  overbookDates?: string[];
  blockedNights?: string[];
  details?: string;
  adultSupervision?: object;
}) {
  return {
    error: refusal.error,
    ...("code" in refusal ? { code: refusal.code } : {}),
    ...("overbookDates" in refusal
      ? { overbookDates: refusal.overbookDates }
      : {}),
    ...("blockedNights" in refusal
      ? { blockedNights: refusal.blockedNights }
      : {}),
    ...("adultSupervision" in refusal
      ? { details: refusal.details, adultSupervision: refusal.adultSupervision }
      : {}),
  };
}

/**
 * The 502 when the charge threw. A booking the release found PAID was settled
 * by the webhook, so a charge that threw without an answer (a dropped
 * connection) may have captured: "failed" would be untrue there (#5346).
 */
export function chargeFailedMessage(release: SavedCardReleaseOutcome): string {
  if (release.kind === "released") {
    return "The card charge failed; the booking was returned to pending and admins have been alerted.";
  }
  if (release.kind === "not-ours" && release.statusFound === BookingStatus.PAID) {
    return "The card charge returned an error, but the booking is already paid; admins have been alerted.";
  }
  return `The card charge failed and admins have been alerted. ${describeUnreleasedClaim(release)}`;
}

/** #5681: `notifyChoiceHeld` when the route read it; nothing when it did not, or could not. */
const choiceHeldField = (held: boolean | undefined) => (held === undefined ? {} : { notifyChoiceHeld: held });

/**
 * #5681: one reading of the officer's "do not notify" (`officerChoiceHeld`) for
 * an answer that only reports it. A read that throws is logged and leaves the
 * field out, so it never changes the answer's status, error or audit.
 */
export async function choiceHeldOrOmitted(
  read: () => Promise<boolean>,
  context: { bookingId: string; paymentIntentId: string },
): Promise<boolean | undefined> {
  try {
    return await read();
  } catch (err) {
    logger.error({ err, ...context }, "Admin confirm-pending-guests: could not read whether the officer's \"do not notify\" holds; the answer leaves it out");
    return undefined;
  }
}

/**
 * #1992 / #4211: the 200 when another payment had already settled the booking,
 * so this charge is duplicate money (`outcome` is one of
 * `SETTLED_BY_ANOTHER_CAPTURE_OUTCOMES`). `held` (#5681) is the settling payment's
 * own choice, never this click's: that payment's settle decided the email.
 */
export function settledByAnotherCaptureBody(outcome: string, held?: boolean) {
  return {
    success: true,
    status: "PAID",
    charged: outcome === "duplicate_capture_kept", // #4211: kept, so it stands charged
    duplicateChargeRefunded: outcome === "duplicate_capture_refunded",
    message:
      outcome === "duplicate_capture_refunded"
        ? "The booking was already paid by another payment; this duplicate charge was automatically refunded in full."
        : outcome === "duplicate_capture_kept"
          ? "The booking was already paid by another payment, and the app cannot tell which of the payments to keep, so this charge was kept and nothing was refunded. Admins have been asked to check by hand."
          : "The booking was already paid by another payment; the refund of this duplicate charge failed inline and has been queued for automatic retry. Admins have been alerted.",
    ...choiceHeldField(held),
  };
}

/**
 * #5681: whether an uncaptured answer can say what the charge's own row will
 * decide when it completes, and so is read at all:
 * - processing, only once handed back (`released`): that transaction alone
 *   stamps the charge's answer and intent on the attempt row, and the webhook's
 *   settle reads that row's flag. A `deferred` release rolled the stamp back, so
 *   a lookup by intent would miss the row the settle adopts by metadata;
 * - 3-D Secure, only once handed back (`released`), whose record cleared the
 *   flag (`handPaidConfirmationToMember`). Only `false` is returned: a row that
 *   still reads withheld is cleared by the member's pay door anyway.
 * Any other answer confirms nothing from this charge.
 */
export async function unsettledChargeChoiceHeld(
  status: Stripe.PaymentIntent.Status,
  release: SavedCardReleaseOutcome,
  read: () => Promise<boolean | undefined>,
): Promise<boolean | undefined> {
  if (status === "processing" && release.kind === "released") return read();
  if (status === "requires_action" && release.kind === "released") return (await read()) === false ? false : undefined;
  return undefined;
}

/** The 409 when Stripe's answer did not capture, with #5681's reading when it was made. */
export function unsettledChargeBody(status: Stripe.PaymentIntent.Status, release: SavedCardReleaseOutcome, held?: boolean) {
  return { error: describeUnsettledPaymentIntent(status, release), paymentStatus: status, ...choiceHeldField(held) };
}

/**
 * The captured-but-not-finalised record both the 500 and the hosting-retry 409
 * carry, with #5681's reading of the row the webhook's settle will read.
 */
export function finalisationPendingRecovery(held?: boolean) {
  return { paymentReceived: true, finalisationPending: true, ...choiceHeldField(held) } as const;
}

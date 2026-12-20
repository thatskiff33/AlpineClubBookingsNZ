/**
 * #4069 stage 2 (`INV-PAY-159`): the narrative's wording for the three
 * cash-cover answers a booking status could never give. Which one applies is
 * `resolveBookingNarrative`'s decision, from `readBookingCashCover`'s answer;
 * this module only words it. Its own module because `booking-narrative.ts` is
 * at its size budget, as `booking-narrative-nothing-to-pay.ts` is.
 *
 * - `balance_owing`: the cash held covers part of what the booking is worth,
 *   and this is what is left. It names the reader's figure, never the full
 *   price a pay step would ask for an unpaid booking.
 * - `organiser_pays`: a group child whose organiser pays. The member is never
 *   asked for the organiser's money.
 * - `payment_unconfirmed`: the records cannot prove the figure (owner decision
 *   3, 16 Oct 2026): no amount and never "paid".
 *
 * `stayConfirmed` (`narrativeStayConfirmed`) is the lifecycle fact the
 * narrative has always said of a `CONFIRMED`, `PAID` or `COMPLETED` booking:
 * the stay is confirmed. It says nothing about money. `onPayLink` picks the
 * next step: the pay link points the reader to the booking and the club, the
 * booking page (already open) to the club.
 */
import type { BookingNarrative } from "@/lib/booking-narrative";
import { isPaidLikeBookingStatus } from "@/lib/booking-status";

/** Whether the narrative says "your stay is confirmed" of this status. One rule for the narrative and the booking page's banner. */
export function narrativeStayConfirmed(status: string): boolean {
  return status === "CONFIRMED" || isPaidLikeBookingStatus(status);
}

export function balanceOwingNarrative(args: {
  range: string;
  amount: string;
  stayConfirmed: boolean;
  additionalCollectionPending: boolean;
  onPayLink: boolean;
}): BookingNarrative {
  const { range, amount } = args;
  return {
    state: "balance_owing",
    headline: "Balance to pay",
    message: args.stayConfirmed
      ? `Your stay from ${range} is confirmed. There is ${amount} still to pay on this booking.`
      : `Your booking for ${range} has ${amount} still to pay.`,
    nextStep: args.additionalCollectionPending
      ? "See the additional-payment information below."
      : args.onPayLink
        ? "Open the booking from your account to see how to pay it, or contact the club if something looks wrong."
        : "Contact the club to arrange paying it, or if something looks wrong.",
  };
}

/**
 * Never "confirmed": before the organiser pays, the group's beds can still be
 * released if the settlement lapses (`INV-PAY-032`), and the answer cannot
 * tell that apart from a rise after the settle.
 */
export function organiserPaysNarrative(args: { range: string }): BookingNarrative {
  return {
    state: "organiser_pays",
    headline: "Your group organiser pays",
    message: `Your group organiser pays for your stay from ${args.range}, so there is nothing for you to pay.`,
    nextStep: "If you have a question about the cost, ask your group organiser.",
  };
}

export function paymentUnconfirmedNarrative(args: { range: string; stayConfirmed: boolean; onPayLink: boolean }): BookingNarrative {
  return {
    state: "payment_unconfirmed",
    headline: args.stayConfirmed ? "Booking confirmed" : "Your booking",
    message: args.stayConfirmed
      ? `Your stay from ${args.range} is confirmed. We can't show what is still to pay on it here.`
      : `We can't show what is still to pay on your booking for ${args.range} here.`,
    nextStep: args.onPayLink
      ? "To see whether anything is still to pay on this booking, open it from your account or contact the club."
      : "Contact the club to find out whether anything is still to pay on it.",
  };
}

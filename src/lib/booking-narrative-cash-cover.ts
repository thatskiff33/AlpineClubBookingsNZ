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
 * `stayConfirmed` is the lifecycle fact (the beds are held: `CONFIRMED`, or
 * `PAID` or `COMPLETED`), said only where it is true. It says nothing about
 * money.
 */
import type { BookingNarrative } from "@/lib/booking-narrative";

/** Where to look next. The pay link is opened without an account, so it points at the club too. */
const UNCONFIRMED_NEXT_STEP =
  "To see whether anything is still to pay on this booking, open it from your account or contact the club.";

export function balanceOwingNarrative(args: {
  range: string;
  amount: string;
  stayConfirmed: boolean;
  additionalCollectionPending: boolean;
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
      : "Open the booking from your account to see how to pay it, or contact the club if something looks wrong.",
  };
}

export function organiserPaysNarrative(args: { range: string; stayConfirmed: boolean }): BookingNarrative {
  return {
    state: "organiser_pays",
    headline: "Your group organiser pays",
    message: args.stayConfirmed
      ? `Your stay from ${args.range} is confirmed. Your group organiser pays for it, so there is nothing for you to pay.`
      : `Your group organiser pays for your stay from ${args.range}, so there is nothing for you to pay.`,
    nextStep: "If you have a question about the cost, ask your group organiser.",
  };
}

export function paymentUnconfirmedNarrative(args: { range: string; stayConfirmed: boolean }): BookingNarrative {
  return {
    state: "payment_unconfirmed",
    headline: args.stayConfirmed ? "Booking confirmed" : "Your booking",
    message: args.stayConfirmed
      ? `Your stay from ${args.range} is confirmed. We can't show what is still to pay on it here.`
      : `We can't show what is still to pay on your booking for ${args.range} here.`,
    nextStep: UNCONFIRMED_NEXT_STEP,
  };
}

/**
 * #5290 (`INV-PAY-169`, review of PR #5650): WHETHER A HAND-BACK WAS RAISED
 * BECAUSE NO CARD REFUND COULD CARRY ITS MONEY, written on the task when it is
 * raised so its close does not re-read a card that may have appeared since (a
 * late capture with its own intent). An edit's hand-back records the edit's
 * own answer: raised for a dispute hold (#5151) it had a card, otherwise the
 * edit found no card to refund (`bookingHasCardToRefund`, #5212). A paid
 * cancel's own hand-back and an approved appeal's record `bookingHasCardToRefund`,
 * the one rule, read under their locks; a disputed one (#4911) has a card. A hand-back that
 * had a card posts no bank refund line at its close, as before: Stripe knows
 * that payment.
 *
 * Kept in `ManualRefundTask.reviewContext` under its own key, beside no other
 * kind's, so no schema change and the previous app version ignores it. A task
 * raised before this release has none (`null` below); its reader decides from
 * the live rule, which can only fail toward posting nothing, the old behaviour.
 */
import type { Prisma } from "@prisma/client";

import { bookingHasCardToRefund } from "@/lib/refundable-card-intent";

const NO_CARD_REFUND_AT_RAISE_KEY = "noCardRefundAtRaise";

/** The context a hand-back is raised with: whether no card refund could carry its money then. */
export function noCardRefundAtRaiseContext(noCardRefund: boolean): Prisma.InputJsonObject {
  return { [NO_CARD_REFUND_AT_RAISE_KEY]: noCardRefund };
}

/** The same, answered by `bookingHasCardToRefund` for the booking as it stands under the raise's locks. */
export async function bookingNoCardRefundAtRaiseContext(
  tx: Pick<Prisma.TransactionClient, "booking" | "payment">,
  bookingId: string,
): Promise<Prisma.InputJsonObject> {
  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: { organiserSettled: true, parentBookingId: true, payment: { select: { id: true, source: true, stripePaymentIntentId: true } } },
  });
  return noCardRefundAtRaiseContext(!(await bookingHasCardToRefund(tx, booking)));
}

/** What the task recorded at its raise, or null when it recorded nothing (raised before #5290's review). */
export function readNoCardRefundAtRaise(reviewContext: unknown): boolean | null {
  if (!reviewContext || typeof reviewContext !== "object" || Array.isArray(reviewContext)) return null;
  const recorded = (reviewContext as Record<string, unknown>)[NO_CARD_REFUND_AT_RAISE_KEY];
  return typeof recorded === "boolean" ? recorded : null;
}

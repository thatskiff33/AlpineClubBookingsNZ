/**
 * The cancel of a booking not yet confirmed that the lodge has no room for. The hold job
 * (`cron-confirm-pending.ts`): a hold bumped when it falls due, or a free one left on hold
 * (ALP-1431). And an unpaid booking left with nothing to pay when someone leaves it or
 * accepts a place on it (ALP-1442, `free-hold-settle.ts`). Each records its own owed
 * notices after it.
 *
 * Locks (`INV-LOCK-001`): the caller holds `lock(1)` and then the booking's lodge key;
 * the cancel takes the member's credit key after both, before any row.
 */
import { type Booking, BookingEventType, BookingStatus, type Prisma } from "@prisma/client";
import { reconcileBedAllocationsForBookingWithGlobalLockHeld } from "@/lib/bed-allocation-lifecycle";
import type { BumpEventSnapshot } from "@/lib/booking-events";
import { postCancellationLedgerLines } from "@/lib/booking-ledger-cancellation-sync";
import { bookingOwner } from "@/lib/booking-owner";
import logger from "@/lib/logger";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import { lockMemberCreditLedger, restoreCreditFromBooking } from "@/lib/member-credit";
import { queueSupersededPrimaryIntentCancellations, type SupersededPrimaryPaymentIntent } from "@/lib/booking-payment-cleanup";
import { failNeverCapturedPayment } from "@/lib/paid-cancel-capture-evidence";
import { revokePaymentLinksForBooking } from "@/lib/payment-link";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { releaseBookingPromoRedemptions } from "@/lib/promo";

/**
 * #5433 PR 4: the bump's BUMPED event (issue #740), a decision record written
 * inside the bump's own transaction with a direct, un-swallowed insert (the
 * `booking-events.ts` exception), so it commits or rolls back with the bump and
 * a stop after the commit can no longer lose it. Its time is the bump's, set
 * explicitly (the column's default is the transaction's start), and returned so
 * the bump's owed notices are keyed and stamped with the same instant.
 */
async function writeBumpedEvent(
  tx: Prisma.TransactionClient,
  bookingId: string,
  { reason, snapshot }: { reason: string; snapshot: BumpEventSnapshot },
): Promise<Date> {
  const bumpedAt = new Date();
  await tx.bookingEvent.create({
    data: { bookingId, type: BookingEventType.BUMPED, occurredAt: bumpedAt, reason, snapshot: { ...snapshot } },
  });
  return bumpedAt;
}

/**
 * A card payment started and never finished, as any cancel leaves one (ALP-1442): each open
 * attempt's cancel at Stripe is queued with this commit, and the payment reads FAILED unless
 * money was captured on it. The Payment row is taken after the member's credit key, as the
 * cancel door takes it (`INV-LOCK-002`).
 */
async function endStartedCardPayment(
  tx: Prisma.TransactionClient,
  booking: Pick<Booking, "id" | "organiserSettled" | "parentBookingId">,
): Promise<SupersededPrimaryPaymentIntent[]> {
  const started = await tx.payment.findUnique({ where: { bookingId: booking.id }, select: { id: true } });
  if (!started) return [];
  await lockPaymentForRefundedTotal(tx, started.id);
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: started.id },
    select: { id: true, source: true, status: true, refundedAmountCents: true },
  });
  const superseded = await queueSupersededPrimaryIntentCancellations(tx, { bookingId: booking.id, paymentId: payment.id, newFinalPriceCents: 0 });
  await failNeverCapturedPayment(tx, { ...booking, payment });
  return superseded;
}

/**
 * Cancel a booking the lodge has no room for, under the caller's locks: the guarded claim,
 * beds, promo codes, payment links, account credit, ledger lines and the BUMPED event,
 * whose time is returned with the account credit given back. Null, and nothing written, when the claim was lost.
 */
export async function cancelHoldForFullLodge(
  tx: Prisma.TransactionClient,
  booking: Pick<Booking, "id" | "lodgeId" | "checkIn" | "checkOut" | "organiserSettled" | "parentBookingId"> & Parameters<typeof bookingOwner>[0],
  journal: BookingJournalContext,
  event: Parameters<typeof writeBumpedEvent>[2],
  /** The status the booking has under those locks: the claim is guarded on it. */
  from: BookingStatus = BookingStatus.PENDING,
): Promise<{ cancelledAt: Date; creditRestoredCents: number; supersededPrimaryPaymentIntents: SupersededPrimaryPaymentIntent[] } | null> {
  // The member's credit key comes before the promo rows released below (`INV-LOCK-002`).
  // An organisation has no credit ledger, so no key.
  const creditOwnerId = bookingOwner(booking).memberId;
  if (creditOwnerId) await lockMemberCreditLedger(creditOwnerId, tx);

  const claimed = await tx.booking.updateMany({
    where: { id: booking.id, status: from },
    data: {
      status: BookingStatus.CANCELLED,
      nonMemberHoldUntil: null,
    },
  });
  if (claimed.count === 0) {
    logger.info(
      { bookingId: booking.id, from },
      "Booking already processed by another handler"
    );
    return null;
  }
  // A hold saves a card and starts no payment; any other unpaid booking may have started one.
  const supersededPrimaryPaymentIntents = from === BookingStatus.PENDING ? [] : await endStartedCardPayment(tx, booking);

  await reconcileBedAllocationsForBookingWithGlobalLockHeld({
    bookingId: booking.id,
    db: tx,
    previousRange: {
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
    },
  });

  await releaseBookingPromoRedemptions(tx, booking.id);

  await revokePaymentLinksForBooking(booking.id, tx);
  // `INV-PAY-019`: account credit put towards it goes back in full.
  const creditRestoredCents = creditOwnerId ? await restoreCreditFromBooking(creditOwnerId, booking.id, tx, undefined, undefined, journal) : 0;
  // #3611: nothing was paid, so nothing is kept; the stay's ledger lines are
  // reversed if a reversed mark-paid left it confirmed there (lock(1) above).
  await postCancellationLedgerLines({ store: tx, journal, bookingId: booking.id, lodgeId: booking.lodgeId, keptCents: 0, site: "confirm-pending:capacity-bump" });
  return { cancelledAt: await writeBumpedEvent(tx, booking.id, event), creditRestoredCents, supersededPrimaryPaymentIntents };
}

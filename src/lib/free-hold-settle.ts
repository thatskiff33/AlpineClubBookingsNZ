/**
 * ALP-1431 (`INV-MOD-065`): a booking on hold whose last non-member has gone
 * (`isHoldPaidNow`) and which owes nothing. No pay door takes $0, and its hold date is
 * cleared, so it would wait for good and keep no beds. It is booked here instead: by
 * the edit that left it so, and by the hold job for one left so before
 * (`cron-confirm-pending.ts`). Either way a confirm's rules apply first: an open
 * review, the lodge's beds, and a child's night with no adult (`INV-HOST-058`).
 *
 * Locks (`INV-LOCK-001`): none of its own. The caller holds `lock(1)` and then the
 * booking's lodge key, and everything is read again under them.
 */
import { BookingEventType, BookingStatus, type Prisma } from "@prisma/client";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { judgeAtConfirm, openConfirmReview } from "@/lib/adult-supervision-confirm";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { recordBookingEvent } from "@/lib/booking-events";
import { drainSupersededPrimaryIntents } from "@/lib/booking-modification-settlement";
import type { SupersededPrimaryPaymentIntent } from "@/lib/booking-payment-cleanup";
import { isHoldPaidNow } from "@/lib/booking-payment-flow";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { deliverReviewWaitingNotice, recordReviewWaitingOwed } from "@/lib/booking-review-waiting-notice";
import type { ClubFormat } from "@/lib/club-format";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import { InsufficientCapacityError, NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } from "@/lib/over-capacity-confirmation";
import type { OwedNoticeMarker } from "@/lib/owed-notice/store";
import { queueInvoiceAndDeliverPaidConfirmation } from "@/lib/paid-booking-confirmation-after-commit";
import { recordPaidConfirmationOwedUnlessUnkeyable } from "@/lib/paid-booking-confirmation-owed";
import { checkBedsForPayment } from "@/lib/payment-bed-check";
import { PAID_CONFIRMATION_WITHHELD, type PaidConfirmationOwed } from "@/lib/payment-reconciliation-sources";
import { isInvoicedOrPaid, queueBookedStayInvoice, settleReleasedStay } from "@/lib/released-stay-settle";
import { WAITLIST_APPROVAL_INCLUDE } from "@/lib/waitlist-accepted-price";
import { waitlistStayLeft } from "@/lib/waitlist-nights-left";

/** What became of the hold. `not-free` and `no-beds` have written nothing. */
export type FreeHoldOutcome =
  /** Not a free hold, or one an officer, a request or an invoice still has a say in. */
  | { outcome: "not-free" }
  /** The lodge has no room for the whole party. */
  | { outcome: "no-beds" }
  /** A child has a night with no adult, so its review is open and an officer decides. */
  | { outcome: "waits"; owed: OwedNoticeMarker | null }
  | {
      outcome: "booked";
      paidConfirmation: PaidConfirmationOwed;
      supersededPrimaryPaymentIntents: SupersededPrimaryPaymentIntent[];
    };

export interface FreeHoldContext {
  format: ClubFormat;
  journal: BookingJournalContext;
  /** The club's today, as a date-only instant. This and the rest are read before the transaction opens (`INV-LOCK-004`). */
  today: Date;
  /** Who made the edit, or null for the hold job. */
  actorMemberId: string | null;
  /** False when an officer chose not to email the member. */
  notifyMember: boolean;
}

export async function settleFreeHold(
  tx: Prisma.TransactionClient,
  bookingId: string,
  { format, journal, today, actorMemberId, notifyMember }: FreeHoldContext,
): Promise<FreeHoldOutcome> {
  const current = await tx.booking.findUnique({ where: { id: bookingId }, include: WAITLIST_APPROVAL_INCLUDE });
  if (
    !current ||
    current.deletedAt ||
    !isHoldPaidNow(current) ||
    openReviewBlocksNewPayment(current) ||
    current.originBookingRequest ||
    current.heldForBookingRequest ||
    isInvoicedOrPaid(current.payment) ||
    (await readBookingAmountOwed(current, tx)).dueCents > 0
  ) {
    return { outcome: "not-free" };
  }

  // Beds are asked for on the nights still to come, as an approval asks (`INV-MOD-065`).
  // A finished stay is left as it is: a correction to one is not a confirmation.
  const stay = waitlistStayLeft(current, today);
  if (!stay) return { outcome: "not-free" };
  const asked = { ...current, checkIn: stay.checkIn, checkOut: stay.checkOut, guests: stay.guests };
  if (!(await checkBedsForPayment(tx, current.lodgeId, asked)).mayPay) return { outcome: "no-beds" };

  const gap = await judgeAtConfirm(tx, current);
  if (gap) {
    await openConfirmReview(tx, current, { gap, format, reason: null });
    return { outcome: "waits", owed: await recordReviewWaitingOwed(tx, { bookingId, cause: "free-hold" }) };
  }

  const settled = await settleReleasedStay(tx, {
    current,
    releasedTo: BookingStatus.PENDING,
    stay: current,
    beds: null,
    priceCents: current.finalPriceCents,
    context: { format, journal },
    actorMemberId,
  });
  if (!settled.zeroDollarAutoPaid) {
    throw new Error(`INV-MOD-065: a hold that owes nothing did not settle at $0 (booking ${bookingId}).`);
  }
  await reconcileBedAllocationsForBookingWithLodgeLockHeld({ bookingId, db: tx });
  return {
    outcome: "booked",
    supersededPrimaryPaymentIntents: settled.supersededPrimaryPaymentIntents,
    // Owed until sent; the last write.
    paidConfirmation: notifyMember
      ? await recordPaidConfirmationOwedUnlessUnkeyable(tx, bookingId)
      : PAID_CONFIRMATION_WITHHELD,
  };
}

const EDITED_INCLUDE = { guests: true, payment: true } as const satisfies Prisma.BookingInclude;
type EditedBooking = Prisma.BookingGetPayload<{ include: typeof EDITED_INCLUDE }>;

/**
 * `settleFreeHold` for an edit door, after the edit's own writes. `edited` is the row as
 * the edit wrote it; the one to answer with comes back. An owner's or an officer's edit
 * is refused when the lodge has no room, as any edit is, and nothing of it is kept.
 * Someone leaving or accepting is never refused (`refuseWithoutBeds` false): the booking
 * stays on hold for the hold job.
 */
export async function settleFreeHoldAfterEdit(
  tx: Prisma.TransactionClient,
  edited: EditedBooking,
  { refuseWithoutBeds, ...context }: FreeHoldContext & { refuseWithoutBeds: boolean },
): Promise<{ booking: EditedBooking; freeHold: FreeHoldOutcome }> {
  // Most edits leave no such hold, and need no second read of the booking.
  if (!isHoldPaidNow(edited)) return { booking: edited, freeHold: { outcome: "not-free" } };
  const freeHold = await settleFreeHold(tx, edited.id, context);
  if (freeHold.outcome === "no-beds" && refuseWithoutBeds) {
    throw new InsufficientCapacityError(NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE);
  }
  if (freeHold.outcome === "not-free" || freeHold.outcome === "no-beds") return { booking: edited, freeHold };
  return { booking: await tx.booking.findUniqueOrThrow({ where: { id: edited.id }, include: EDITED_INCLUDE }), freeHold };
}

/**
 * After the commit, once: what a booked hold owes the outside (its old card attempts
 * cancelled, hosting settled, its $0 Xero record, its confirmation), or the officers'
 * email about one that waits. Nothing for the other outcomes.
 */
export async function finishFreeHold(
  bookingId: string,
  settled: FreeHoldOutcome,
  { format, job, actorMemberId }: { format: ClubFormat; job: string; actorMemberId: string | null },
): Promise<void> {
  if (settled.outcome === "waits") await deliverReviewWaitingNotice(settled.owed);
  if (settled.outcome !== "booked") return;
  await drainSupersededPrimaryIntents({ bookingId, supersededPrimaryPaymentIntents: settled.supersededPrimaryPaymentIntents });
  await recordBookingEvent({ bookingId, type: BookingEventType.MEMBER_PAID, actorMemberId, amountCents: 0 });
  await settleHostingCoverageAfterCommit({ bookingId });
  await queueInvoiceAndDeliverPaidConfirmation(
    { outcome: "paid", paidConfirmation: settled.paidConfirmation },
    { bookingId, format, job, queueInvoice: () => queueBookedStayInvoice(bookingId) },
  );
}

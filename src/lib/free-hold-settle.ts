/**
 * `INV-MOD-065`: a booking not yet confirmed that owes nothing. No pay door takes $0, so it
 * would wait for good and keep no beds. It is booked here instead, and a confirm's rules
 * apply first: an open review, the lodge's beds, and a child's night with no adult
 * (`INV-HOST-058`). Two kinds reach it:
 *
 * - a booking on hold whose last non-member has gone (`isHoldPaidNow`, ALP-1431), by the
 *   edit that left it so, or by the hold job for one left so before
 *   (`cron-confirm-pending.ts`);
 * - one waiting for its payment (`PAYMENT_PENDING`) that an edit left with nothing to pay
 *   (`leftFree`, ALP-1442), by that edit alone: the hold job does not read that status.
 *
 * Locks (`INV-LOCK-001`): none of its own. The caller holds `lock(1)` and then the
 * booking's lodge key, and everything is read again under them.
 */
import { AdminReviewStatus, BookingEventType, BookingStatus, type Prisma } from "@prisma/client";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { judgeAtConfirm, openConfirmReview } from "@/lib/adult-supervision-confirm";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { BUMP_NOTICE_BOOKING_SELECT } from "@/lib/booking-bump-notice-common";
import { FREE_HOLD_LODGE_FULL_REASON } from "@/lib/booking-bump-reason";
import type { EditBedCheck } from "@/lib/booking-capacity-override";
import { cancelDependentBookings } from "@/lib/booking-cancel";
import { recordBookingEvent } from "@/lib/booking-events";
import { drainSupersededPrimaryIntents } from "@/lib/booking-modification-settlement";
import type { SupersededPrimaryPaymentIntent } from "@/lib/booking-payment-cleanup";
import { bookingOwner } from "@/lib/booking-owner";
import { isHoldPaidNow } from "@/lib/booking-payment-flow";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { deliverReviewWaitingNotice, recordReviewWaitingOwed } from "@/lib/booking-review-waiting-notice";
import type { ClubFormat } from "@/lib/club-format";
import { deliverFreeHoldFullNotices, recordFreeHoldFullNoticesOwed } from "@/lib/free-hold-full-notices";
import { hostsGroupWithLiveJoiner } from "@/lib/group-live-joiners";
import { cancelHoldForFullLodge } from "@/lib/hold-lodge-full-cancel";
import logger from "@/lib/logger";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import { InsufficientCapacityError, NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } from "@/lib/over-capacity-confirmation";
import type { OwedNoticeMarker } from "@/lib/owed-notice/store";
import { queueInvoiceAndDeliverPaidConfirmation } from "@/lib/paid-booking-confirmation-after-commit";
import { recordPaidConfirmationOwedUnlessUnkeyable } from "@/lib/paid-booking-confirmation-owed";
import { checkBedsForPayment } from "@/lib/payment-bed-check";
import { prisma } from "@/lib/prisma";
import { NO_ROOM_GROUP_REVIEW_DETAIL, NO_ROOM_REVIEW_DETAIL, NO_ROOM_REVIEW_REASON } from "@/lib/review-reason-label";
import { PAID_CONFIRMATION_WITHHELD, type PaidConfirmationOwed } from "@/lib/payment-reconciliation-sources";
import { isInvoicedOrPaid, queueBookedStayInvoice, settledElsewhere, settleReleasedStay } from "@/lib/released-stay-settle";
import { WAITLIST_APPROVAL_INCLUDE, type WaitlistApprovalBooking } from "@/lib/waitlist-accepted-price";
import { waitlistStayLeft } from "@/lib/waitlist-nights-left";

/** What became of the booking. `not-free` and `no-beds` have written nothing. */
export type FreeHoldOutcome =
  /** Not such a booking, or one an officer, a request or an invoice still has a say in. */
  | { outcome: "not-free" }
  /** The lodge has no room for the whole party. */
  | { outcome: "no-beds" }
  /** A child has a night with no adult, or there is no room and it cannot just be cancelled: its review is open and an officer decides. */
  | { outcome: "waits"; owed: OwedNoticeMarker | null }
  /** The lodge is full and the edit could not be refused, so the booking is cancelled (ALP-1442). */
  | { outcome: "cancelled"; owed: OwedNoticeMarker[]; supersededPrimaryPaymentIntents: SupersededPrimaryPaymentIntent[] }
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
  /**
   * Set by an edit that left a `PAYMENT_PENDING` booking with nothing to pay
   * (`LifecycleTransitionResult.owesNothing`), which is then settled here too. `bedsAsked`
   * when the edit itself asked the lodge for the beds this leaves it with, so they are not
   * asked for twice: a bed shared with a partner is counted only by the edit's own check.
   */
  leftFree?: { bedsAsked: boolean };
}

export async function settleFreeHold(
  tx: Prisma.TransactionClient,
  bookingId: string,
  { format, journal, today, actorMemberId, notifyMember, leftFree }: FreeHoldContext,
): Promise<FreeHoldOutcome> {
  const current = await tx.booking.findUnique({ where: { id: bookingId }, include: WAITLIST_APPROVAL_INCLUDE });
  if (!current || current.deletedAt || openReviewBlocksNewPayment(current)) return { outcome: "not-free" };
  // An edit settles whatever it leaves free: an organiser's place, an invoiced one and a finished stay included.
  const leftUnpaid = leftFree !== undefined && current.status === BookingStatus.PAYMENT_PENDING;
  if (!leftUnpaid && !isFreeHoldToBook(current)) return { outcome: "not-free" };
  if ((await readBookingAmountOwed(current, tx)).dueCents > 0) return { outcome: "not-free" };

  // Beds are asked for on the nights still to come, as an approval asks (`INV-MOD-065`).
  // A finished stay needs none, and its hold is left as it is: a correction to one is not a
  // confirmation. So one left unpaid is only settled: no beds, children's rule or "confirmed" email.
  const stay = waitlistStayLeft(current, today);
  if (!stay && !leftUnpaid) return { outcome: "not-free" };
  if (stay && !(leftUnpaid && leftFree.bedsAsked)) {
    const asked = { ...current, checkIn: stay.checkIn, checkOut: stay.checkOut, guests: stay.guests };
    if (!(await checkBedsForPayment(tx, current.lodgeId, asked)).mayPay) return { outcome: "no-beds" };
  }

  const gap = stay ? await judgeAtConfirm(tx, current) : null;
  if (gap) {
    await openConfirmReview(tx, current, { gap, format, reason: null });
    // The approval books it, except where it leaves the booking's money to somebody else.
    const cause = current.organiserSettled || settledElsewhere(current) ? "free-then-edit" : "free-hold";
    return { outcome: "waits", owed: await recordReviewWaitingOwed(tx, { bookingId, cause }) };
  }

  const settled = await settleReleasedStay(tx, {
    current,
    releasedTo: current.status,
    stay: current,
    beds: null,
    priceCents: current.finalPriceCents,
    context: { format, journal },
    actorMemberId,
  });
  if (!settled.zeroDollarAutoPaid) {
    throw new Error(`INV-MOD-065: a booking that owes nothing did not settle at $0 (booking ${bookingId}).`);
  }
  if (stay) await reconcileBedAllocationsForBookingWithLodgeLockHeld({ bookingId, db: tx });
  return {
    outcome: "booked",
    supersededPrimaryPaymentIntents: settled.supersededPrimaryPaymentIntents,
    // Owed until sent; the last write.
    paidConfirmation: notifyMember && stay
      ? await recordPaidConfirmationOwedUnlessUnkeyable(tx, bookingId)
      : PAID_CONFIRMATION_WITHHELD,
  };
}

/** A hold this may book: nobody on it to wait for, and no request or invoice with a say in it. */
function isFreeHoldToBook(current: WaitlistApprovalBooking): boolean {
  return isHoldPaidNow(current) && !settledElsewhere(current);
}

/**
 * ALP-1442: an unpaid booking that someone leaving, or agreeing to come, left with nothing
 * to pay in a full lodge. They are never refused (`INV-MOD-013`), it cannot be booked, and
 * nothing looks at it again, so it is cancelled now, as the hold job cancels a free hold.
 * One already invoiced, on a bank transfer or paid before is an officer's to cancel, with
 * its invoice and its money, and so is one hosting a group somebody has joined, whose
 * bookings a cancel can take with it. A review is opened on those instead.
 */
async function endUnpaidStayWithoutRoom(
  tx: Prisma.TransactionClient,
  bookingId: string,
  journal: BookingJournalContext,
): Promise<FreeHoldOutcome> {
  const current = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, include: WAITLIST_APPROVAL_INCLUDE });
  const officerDecides = isInvoicedOrPaid(current.payment)
    ? ({ detail: NO_ROOM_REVIEW_DETAIL, cause: "free-no-room" } as const)
    : (await hostsGroupWithLiveJoiner(tx, bookingId))
      ? ({ detail: NO_ROOM_GROUP_REVIEW_DETAIL, cause: "free-hosts-group" } as const)
      : null;
  if (officerDecides) {
    await tx.booking.update({
      where: { id: bookingId },
      data: {
        requiresAdminReview: true,
        adminReviewStatus: AdminReviewStatus.PENDING,
        adminReviewReason: NO_ROOM_REVIEW_REASON,
        memberReviewJustification: officerDecides.detail,
        adminReviewNotes: null,
        adminReviewedById: null,
        adminReviewedAt: null,
      },
    });
    return { outcome: "waits", owed: await recordReviewWaitingOwed(tx, { bookingId, cause: officerDecides.cause }) };
  }
  const event = { reason: FREE_HOLD_LODGE_FULL_REASON, snapshot: { flagged: false, freeHold: true } };
  const cancelled = await cancelHoldForFullLodge(tx, current, journal, event, current.status);
  if (!cancelled) throw new Error(`INV-MOD-065: a booking left with nothing to pay changed before its cancel (booking ${bookingId}).`);
  return {
    outcome: "cancelled",
    owed: await recordFreeHoldFullNoticesOwed(tx, { bookingId, ...cancelled }),
    supersededPrimaryPaymentIntents: cancelled.supersededPrimaryPaymentIntents,
  };
}

/**
 * For a door that changes no price and no party but can end a wait: an invited adult's yes,
 * which clears a child's review (ALP-1442). A booking that then owes nothing is settled as an
 * edit would leave it, and the person answering is never refused. Only a stay yet to start:
 * one under way is an officer's, as it is for the hold job.
 */
export async function settleFreeStayAfterAnswer(tx: Prisma.TransactionClient, bookingId: string, context: FreeHoldContext): Promise<FreeHoldOutcome> {
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, include: EDITED_INCLUDE });
  if (!booking || booking.checkIn <= context.today) return { outcome: "not-free" };
  return (await settleFreeHoldAfterEdit(tx, booking, { ...context, refuseWithoutBeds: false, leftFree: { bedsAsked: false } })).freeHold;
}

/** `leftFree` for a door whose lifecycle step answered, and what its own bed check said; null when it has none, as a removal. */
export const leftFreeBy = ({ owesNothing }: { owesNothing: boolean }, bedCheck: EditBedCheck | null): FreeHoldContext["leftFree"] =>
  owesNothing ? { bedsAsked: bedCheck === "fits" || bedCheck === "overbooked" } : undefined;

/** Whether the edit booked the stay at $0, here or as an unpaid whole-lodge approval: what each door's audit row says. */
export const bookedAtZero = ({ zeroDollarAutoPaid, freeHold }: { zeroDollarAutoPaid: boolean; freeHold: FreeHoldOutcome }): boolean =>
  zeroDollarAutoPaid || freeHold.outcome === "booked";

const EDITED_INCLUDE = { guests: true, payment: true } as const satisfies Prisma.BookingInclude;
type EditedBooking = Prisma.BookingGetPayload<{ include: typeof EDITED_INCLUDE }>;

/**
 * `settleFreeHold` for an edit door, after the edit's own writes. `edited` is the row as
 * the edit wrote it; the one to answer with comes back. An owner's or an officer's edit
 * is refused when the lodge has no room, as any edit is, and nothing of it is kept.
 * Someone leaving or accepting is never refused (`refuseWithoutBeds` false): a booking on
 * hold stays so for the hold job, and an unpaid one ends here (`endUnpaidStayWithoutRoom`).
 */
export async function settleFreeHoldAfterEdit(
  tx: Prisma.TransactionClient,
  edited: EditedBooking,
  { refuseWithoutBeds, ...context }: FreeHoldContext & { refuseWithoutBeds: boolean },
): Promise<{ booking: EditedBooking; freeHold: FreeHoldOutcome }> {
  // Most edits leave no such booking, and need no second read of it.
  if (!context.leftFree && !isHoldPaidNow(edited)) return { booking: edited, freeHold: { outcome: "not-free" } };
  let freeHold = await settleFreeHold(tx, edited.id, context);
  if (freeHold.outcome === "no-beds" && refuseWithoutBeds) {
    throw new InsufficientCapacityError(NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE);
  }
  if (freeHold.outcome === "no-beds" && edited.status === BookingStatus.PAYMENT_PENDING) {
    freeHold = await endUnpaidStayWithoutRoom(tx, edited.id, context.journal);
  }
  if (freeHold.outcome === "not-free" || freeHold.outcome === "no-beds") return { booking: edited, freeHold };
  return { booking: await tx.booking.findUniqueOrThrow({ where: { id: edited.id }, include: EDITED_INCLUDE }), freeHold };
}

/** After the commit: the emails a cancelled one owes, always sent, its card attempts ended at Stripe, and what any cancel takes with it. Nobody's act, such as a lapse, is put down to its owner. */
async function finishCancelled(
  bookingId: string,
  { owed, supersededPrimaryPaymentIntents }: Extract<FreeHoldOutcome, { outcome: "cancelled" }>,
  actorMemberId: string | null,
  format: ClubFormat,
): Promise<void> {
  await drainSupersededPrimaryIntents({ bookingId, supersededPrimaryPaymentIntents });
  try {
    const booking = await prisma.booking.findUnique({ where: { id: bookingId }, select: BUMP_NOTICE_BOOKING_SELECT });
    if (!booking) return;
    await deliverFreeHoldFullNotices(booking, owed);
    const actor = actorMemberId ?? bookingOwner(booking).memberId;
    if (actor) await cancelDependentBookings(bookingId, actor, { ipAddress: "", format, notifyMember: true });
  } catch (err) {
    logger.error({ err, bookingId }, "Failed to finish cancelling a booking with nothing to pay in a full lodge; its emails stay owed");
  }
}

/**
 * After the commit, once: what a booked stay owes the outside (its old card attempts
 * cancelled, hosting settled, its $0 Xero record, its confirmation), the officers' email
 * about one that waits, or what a cancelled one owes. Nothing for the other outcomes.
 */
export async function finishFreeHold(
  bookingId: string,
  settled: FreeHoldOutcome,
  { format, job, actorMemberId }: { format: ClubFormat; job: string; actorMemberId: string | null },
): Promise<void> {
  if (settled.outcome === "waits") await deliverReviewWaitingNotice(settled.owed);
  if (settled.outcome === "cancelled") await finishCancelled(bookingId, settled, actorMemberId, format);
  if (settled.outcome !== "booked") return;
  await drainSupersededPrimaryIntents({ bookingId, supersededPrimaryPaymentIntents: settled.supersededPrimaryPaymentIntents });
  await recordBookingEvent({ bookingId, type: BookingEventType.MEMBER_PAID, actorMemberId, amountCents: 0 });
  await settleHostingCoverageAfterCommit({ bookingId });
  await queueInvoiceAndDeliverPaidConfirmation(
    { outcome: "paid", paidConfirmation: settled.paidConfirmation },
    { bookingId, format, job, queueInvoice: () => queueBookedStayInvoice(bookingId) },
  );
}

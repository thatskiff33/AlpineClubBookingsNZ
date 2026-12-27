import { type Prisma } from "@prisma/client";

import { isBankRefundVoidFollowUpTask } from "@/lib/bank-refund-void-follow-up-key";
import { formatBookingReference } from "@/lib/booking-reference";
import type { ClubFormat } from "@/lib/club-format";
import { isLaterTransfersTask } from "@/lib/late-cash-task-marks";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { MANUAL_REFUND_TASK_REOPEN_ACTION } from "@/lib/manual-refund-task-reopen-audit";
import { isEditRefundHandBackTask, isRefundRequestHandBackTask, OPEN_HAND_BACKS_FOR_REFUND_APPEAL_SELECT } from "@/lib/manual-refund-task-settlement-rules";
import { compareOrdinal } from "@/lib/ordinal-order";
import { formatCents } from "@/lib/utils";

/**
 * #5678 (`INV-PAY-189`): WHICH OPEN HAND-BACKS STOP A RETIRED REFUND NOTE FROM COUNTING AGAIN. While a bank payment's
 * note is retired, a refund known only from it is missing from the payment's total, so a hand-back worked out then can
 * promise the same money a second time. A card payment's total is what Stripe refunded, with the note or without it
 * (`INV-PAY-126`), so its callers never ask. Asked inside the undo's transaction, under its caller's locks.
 *
 * The first question covers every kind, whatever its date: with the note counted, would the refunds and every open
 * hand-back come to more than was paid? The second: was one that fits put on the refund list, raised or put back, since the
 * note was retired? Where a cancellation gives back only part, one worked out without the note's refund can fit and still
 * be too much. A LATER bank transfer's item (`isLaterTransfersTask`) counts too, since its cash is part of what the
 * payment holds, but it never stops an undo by itself: it was worked out from the new cash alone.
 */

const OPEN_ITEM_SELECT = {
  id: true, kind: true, occurrenceKey: true, amountCents: true, createdAt: true, booking: { select: { status: true } },
} satisfies Prisma.ManualRefundTaskSelect;
type OpenItem = Prisma.ManualRefundTaskGetPayload<{ select: typeof OPEN_ITEM_SELECT }>;
/** `queuedAt`: when it was last put on the refund list, raised or put back. */
type QueuedItem = OpenItem & { queuedAt: Date };

export type UndoHandBackQuestion = {
  /** The note, as the refusal opens with it. */
  name: string;
  payment: { id: string; bookingId: string; amountCents: number; manuallyMarkedPaidAt: Date | null };
  /** The payment's refunds with the note counted, those already on record. */
  refundedCents: number;
  /**
   * When the note was retired, and whether that is on record. Null where the records hold the note's refund: whatever
   * is left to refund was then worked out with it, retired or not.
   */
  retired: { at: Date; certain: boolean } | null;
  format: ClubFormat;
};

/**
 * Why the payment's open hand-backs stop the undo, for the officer, or null when none does. The one it names is the last
 * put on the refund list, for that was worked out with the least left to refund: an older one was right without it, so
 * dismissing that instead would withhold money that is owed. Counted but never named: a bank refund to re-confirm, which
 * is a refund already made, and a later transfer's.
 */
export async function openHandBackRefusal(db: Prisma.TransactionClient, asked: UndoHandBackQuestion): Promise<string | null> {
  const open = await db.manualRefundTask.findMany({
    // The filter a refund appeal's cap adds up: every open hand-back, whoever raised it. A part payment to check names its
    // payment in a column of its own.
    where: { ...OPEN_HAND_BACKS_FOR_REFUND_APPEAL_SELECT.where, OR: [{ paymentId: asked.payment.id }, { partPaymentReviewPaymentId: asked.payment.id }] },
    select: OPEN_ITEM_SELECT,
  });
  const promises = open.filter((item) => !isBankRefundVoidFollowUpTask(item) && !isLaterTransfersTask(item));
  if (promises.length === 0) return null;
  const items = await withQueuedAt(db, promises);

  const totalCents = asked.refundedCents + centsOf(open);
  if (totalCents > asked.payment.amountCents) {
    // Once its booking is cancelled the refund list refuses to dismiss an edit's (`INV-PAY-117`). Where dismissing all the
    // others would still leave too much, naming one of them would send the officer round in a circle.
    const fixed = items.filter(cannotBeDismissed);
    const leftCents = totalCents - centsOf(items) + centsOf(fixed);
    const stuck = fixed.length > 0 && leftCents > asked.payment.amountCents;
    const newest = lastQueued((stuck ? fixed : items.filter((item) => !cannotBeDismissed(item))).filter((item) => centsOf([item]) > 0));
    if (newest) return pastPaidMessage(asked, newest, totalCents);
  }

  const { retired } = asked;
  if (!retired) return null;
  // One that fits may still have been worked out without the note's refund. An edit's is priced by the edit, so one that
  // fits is right. One put back counts from then: it came back at the old amount, unless the payment held less.
  const since = lastQueued(items.filter((item) => !isEditRefundHandBackTask(item) && item.queuedAt >= retired.at));
  return since ? raisedSinceMessage(asked, since, retired.certain) : null;
}

const centsOf = (items: readonly OpenItem[]) => items.reduce((sum, item) => sum + Math.max(0, item.amountCents ?? 0), 0);
const cannotBeDismissed = (item: OpenItem) => isEditRefundHandBackTask(item) && item.booking.status === "CANCELLED";
const lastQueued = (items: readonly QueuedItem[]): QueuedItem | null =>
  [...items].sort((a, b) => b.queuedAt.getTime() - a.queuedAt.getTime() || compareOrdinal(b.id, a.id))[0] ?? null;

/** A put-back leaves `createdAt` alone; its audit entry, written in its own transaction, says when it was. */
async function withQueuedAt(db: Prisma.TransactionClient, items: readonly OpenItem[]): Promise<QueuedItem[]> {
  const putBack = await db.auditLog.findMany({
    where: { entityType: "ManualRefundTask", entityId: { in: items.map((item) => item.id) }, action: MANUAL_REFUND_TASK_REOPEN_ACTION },
    orderBy: { createdAt: "asc" }, select: { entityId: true, createdAt: true },
  });
  const at = new Map(putBack.map((entry) => [entry.entityId, entry.createdAt]));
  return items.map((item) => ({ ...item, queuedAt: at.get(item.id) ?? item.createdAt }));
}

function describe({ payment, format }: UndoHandBackQuestion, item: OpenItem): string {
  const booking = `booking ${formatBookingReference(payment.bookingId)}`;
  if (item.amountCents === null) return `a hand-back with no amount yet, for ${booking},`;
  const cents = formatCents(item.amountCents, format);
  if (isEditRefundHandBackTask(item)) return `a refund of ${cents} from a change to ${booking}`;
  if (isRefundRequestHandBackTask(item)) return `a refund of ${cents} from a refund request on ${booking}`;
  return `a hand-back of ${cents} for cancelled ${booking}`;
}

/**
 * What to do about the item. Only a cancellation's own goes back on the queue for less than it was dismissed at, and only
 * down to what the payment still holds. Where the cancellation gives back part of what was paid that can still be more than
 * is owed, so the treasurer works the amount out first. A smaller one goes back by a refund appeal, which only the member
 * or a Full Admin can raise, and which the approval refuses on a payment marked paid by hand
 * (`refund-requests/[id]/route.ts`): the app has no way to pay that one.
 */
function wayOn(item: OpenItem, { payment }: UndoHandBackQuestion): string {
  if (cannotBeDismissed(item)) {
    return "The booking has been cancelled since, so that item cannot be dismissed. Do not send it: take it to the treasurer to correct the cancelled booking first. The note stays retired until then.";
  }
  const dismiss = `Dismiss that item on the refund list (if it asks why, as "${HAND_BACK_DISMISS_REASON_COPY["raised-in-error"].label}"), then undo the retirement.`;
  if (isEditRefundHandBackTask(item) || isRefundRequestHandBackTask(item)) {
    return `${dismiss} The item cannot go back on the queue unless the payment still holds that much, so have the treasurer check whether any of it is still owed.`;
  }
  if (item.amountCents === null) return `${dismiss} Then put the item back on the queue if it still needs checking.`;
  const smaller = payment.manuallyMarkedPaidAt
    ? "have the treasurer settle it, because a refund appeal cannot be approved on a payment marked paid by hand."
    : "have the member, or a Full Admin for them, use Request Refund Appeal on the booking for the amount owed, then approve it.";
  return `${dismiss} Then have the treasurer work out what is owed now that the note's refund counts. Put back on the queue, the item returns at its old amount, or at what the payment still holds if that is less, so put it back only if that is the amount owed. If less is owed, leave it dismissed and ${smaller}`;
}

function pastPaidMessage(asked: UndoHandBackQuestion, item: OpenItem, totalCents: number): string {
  const [itemCents, paidCents] = [centsOf([item]), asked.payment.amountCents];
  const othersCents = totalCents - itemCents;
  const [cents, others, paid] = [itemCents, othersCents, paidCents].map((amount) => formatCents(amount, asked.format));
  const tooMuch = othersCents > paidCents
    ? `already come to ${others}, which is more than the ${paid} paid, before that ${cents} is sent.`
    : `come to ${others} of the ${paid} paid, so sending that ${cents} too would give back more than was paid.`;
  return `${asked.name} cannot be counted again while ${describe(asked, item)} is open on the refund list. With the note, the payment's other refunds, sent or still to send, ${tooMuch} ${wayOn(item, asked)} Nothing was changed.`;
}

function raisedSinceMessage(asked: UndoHandBackQuestion, item: OpenItem, certain: boolean): string {
  return `${asked.name} cannot be counted again yet: ${describe(asked, item)} ${certain ? "was" : "may have been"} put on the refund list after the note was retired and is still open, so it may leave out the note's refund. Counting the note again and paying both could give the same money back twice. ${wayOn(item, asked)} Nothing was changed.`;
}

import { type Prisma } from "@prisma/client";

import { formatBookingReference } from "@/lib/booking-reference";
import type { ClubFormat } from "@/lib/club-format";
import { EDIT_REFUND_HAND_BACK_WHERE, openHandBackCents } from "@/lib/edit-refund-hand-back";
import { isLaterTransfersTask, LATER_CASH_HAND_BACK_KEY_PREFIX } from "@/lib/late-cash-task-marks";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { CANCELLATION_HAND_BACK_WHERE, REFUND_REQUEST_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { formatCents } from "@/lib/utils";

/**
 * #5678 (`INV-PAY-189`): WHICH OPEN HAND-BACKS STOP A RETIRED REFUND NOTE FROM COUNTING AGAIN. While a bank payment's
 * note is retired, a refund known only from it is missing from the payment's total, so a hand-back worked out then can
 * promise the same money a second time. A card payment's total is what Stripe refunded, with the note or without it
 * (`INV-PAY-126`), so its callers never ask. Asked inside the undo's transaction, under its caller's locks.
 */

type Db = Prisma.TransactionClient;
const RAISED_IN_ERROR = `(if it asks why, as "${HAND_BACK_DISMISS_REASON_COPY["raised-in-error"].label}")`;

/**
 * A hand-back worked out after the retirement, so without the refund the note records, and still open: paying it beside
 * the note would refund that money twice. A cancellation's own (a part-payment to check included), an organisation's
 * first late transfer and a refund request's are all worked out from what is left to refund. Three are not asked about
 * here: a LATER bank transfer's own (`isLaterTransfersTask`), which is worked out from the new cash; an edit's, which
 * is held to what was paid instead (`editHandBackPastPaid`); and a bank refund to re-confirm, which is the refund itself.
 */
export async function handBackRaisedSince(db: Db, paymentId: string, since: Date): Promise<boolean> {
  const raised = await db.manualRefundTask.findMany({
    where: {
      status: "OPEN", createdAt: { gte: since },
      OR: [{ paymentId, ...REFUND_REQUEST_HAND_BACK_WHERE }, { AND: [CANCELLATION_HAND_BACK_WHERE, { OR: [{ paymentId }, { partPaymentReviewPaymentId: paymentId }] }] }],
    },
    select: { occurrenceKey: true },
  });
  return raised.some((task) => !isLaterTransfersTask(task));
}

/** The refusal beside such a hand-back. `certain`: when the note was retired is on record. */
export function handBackRaisedSinceMessage(name: string, bookingId: string, certain: boolean): string {
  return `${name} cannot be counted again yet: a hand-back for booking ${formatBookingReference(bookingId)} ${certain ? "was" : "may have been"} raised after it was retired and is still open, so that hand-back may leave out the note's refund. Counting the note again and paying both could give the same money back twice. Dismiss that item on the refund list ${RAISED_IN_ERROR}, undo the retirement, then put the item back on the queue if any of it is still owed. Nothing was changed.`;
}

/**
 * An open booking edit's hand-back that would take the payment past what was paid, if any: the newest, for it was sized
 * with the least left to refund. An edit's is priced by the edit AND held to what is left to refund, so one that still
 * fits is right whenever it was raised, and needs no date. `refundedCents` is the payment's refunds with the note,
 * those already on record; every open hand-back on the payment is added to them, for each is money promised back, but
 * a later transfer's own: that cash came on top of what was paid.
 */
export async function editHandBackPastPaid(
  db: Db, input: { paymentId: string; paidCents: number; refundedCents: number },
): Promise<{ amountCents: number; othersCents: number; bookingCancelled: boolean } | null> {
  const edit = await db.manualRefundTask.findFirst({
    where: { paymentId: input.paymentId, status: "OPEN", ...EDIT_REFUND_HAND_BACK_WHERE },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { amountCents: true, booking: { select: { status: true } } },
  });
  if (!edit) return null;
  const laterTransfers = await db.manualRefundTask.aggregate({
    where: { paymentId: input.paymentId, status: "OPEN", occurrenceKey: { startsWith: LATER_CASH_HAND_BACK_KEY_PREFIX } }, _sum: { amountCents: true },
  });
  const promisedCents = input.refundedCents + (await openHandBackCents(db, input.paymentId)) - (laterTransfers._sum.amountCents ?? 0);
  const amountCents = edit.amountCents ?? 0;
  return promisedCents > input.paidCents ? { amountCents, othersCents: promisedCents - amountCents, bookingCancelled: edit.booking.status === "CANCELLED" } : null;
}

/** The refusal beside such an edit's hand-back. Once its booking is cancelled the refund list refuses to dismiss it (`INV-PAY-117`). */
export function editHandBackPastPaidMessage(
  name: string, bookingId: string, edit: { amountCents: number; othersCents: number; bookingCancelled: boolean }, paidCents: number, format: ClubFormat,
): string {
  const item = formatCents(edit.amountCents, format);
  const why = `${name} cannot be counted again while a refund of ${item} from a change to booking ${formatBookingReference(bookingId)} is open on the refund list. With the note, the payment's other refunds, sent or still to send, come to ${formatCents(edit.othersCents, format)} of the ${formatCents(paidCents, format)} paid, so sending that ${item} too would give back more than was paid.`;
  const route = edit.bookingCancelled
    ? "The booking has been cancelled since, so that item cannot be dismissed. Do not send it: take it to the treasurer to correct the cancelled booking first. The note stays retired until then."
    : `Dismiss that item on the refund list ${RAISED_IN_ERROR}, then undo the retirement. The item cannot go back on the queue unless the payment still holds that much, so have the treasurer check whether any of it is still owed.`;
  return `${why} ${route} Nothing was changed.`;
}

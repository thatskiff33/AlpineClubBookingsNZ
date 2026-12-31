/**
 * THE OFFICERS' NOTICE THAT A CANCELLED BOOKING'S INVOICE HOLDS MONEY THE APP
 * CANNOT PLACE (ALP-1131, ALP-1136, `INV-PAY-184`, `INV-PAY-188`).
 *
 * `later-cash-hand-back.ts` owes a later bank transfer back only where it can
 * prove what the invoice held before. Where it cannot, and the cash is more than
 * the app's bank receipts hold, it raises no task and credits nothing: it writes
 * this notice's marker (`IB_LATE_CASH_UNPROVED_EVENT_KIND`) in the settle's
 * transaction, and the officers are told after the commit
 * (`owed-marker-alerts.ts`), by a later delivery or the inbound cron if that
 * send is lost.
 *
 * THE SAME NOTICE, A SECOND REASON (ALP-1136). The cash rests on a task closed as
 * "Raised in error", and the payments on the invoice have changed since, or were
 * never recorded (`late-cash-closed-tasks.ts`). The snapshot's `closedTask` says
 * so. No reason reads another's notices as its own.
 *
 * A THIRD REASON (ALP-1245, `INV-PAY-192`). A refund only its Xero credit note
 * records took some of a later transfer, or may have and nobody can prove it. A
 * task may have been raised for the rest. The snapshot's `noteRefund` says which.
 *
 * ONCE for each payment, invoice and higher cash total, or, for the second
 * reason, each payment on the invoice no notice has listed, or, for the third,
 * each cause and amount left out. The marker is looked up and
 * written under the settle's locks (`lock(1)` and the Payment row), so two
 * deliveries of one report take turns and the second finds the first's.
 *
 * THE AMOUNT is what no earlier notice asked about: the cash above the highest
 * total already told of for the invoice, or above the receipts on a first notice
 * (`lateCashNewMoneyCents`); for the second reason, all the cash that rests on
 * the closed task; for the third, what was left out of the task. The notice names both totals and never says the
 * earlier one was read or acted on.
 */
import { BookingEventType, Prisma } from "@prisma/client";
import { BOOKING_OWNER_NAME_SELECT, bookingOwnerName } from "@/lib/booking-owner-name";
import type { ClubFormat } from "@/lib/club-format";
import { sendAdminLateCashAfterCancelAlert } from "@/lib/email";
import type { LateCashNoteRefundDoubt } from "@/lib/late-cash-after-cancel-note";
import logger from "@/lib/logger";
import {
  asIbLateCashUnprovedSnapshot,
  CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED,
  IB_LATE_CASH_CLOSED_TASK_EVENT_REASON,
  IB_LATE_CASH_NOTE_REFUND_EVENT_REASON,
  IB_LATE_CASH_UNPROVED_EVENT_KIND,
  IB_LATE_CASH_UNPROVED_EVENT_REASON,
  type IbLateCashUnprovedEventSnapshot,
  type LateCashNoteRefundNotice,
} from "@/lib/manual-settlement-reversal-event";
import { prisma } from "@/lib/prisma";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { type OwedAlertScope, type OwedMarkerAlert, sendOwedMarkerAlerts } from "./owed-marker-alerts";

/** The notices this payment already has, whether or not the email has gone: each names its invoice and the cash total told of. */
export async function lateCashNoticesOf(tx: Prisma.TransactionClient, payment: { id: string; bookingId: string }): Promise<IbLateCashUnprovedEventSnapshot[]> {
  const markers = await tx.bookingEvent.findMany({
    where: {
      bookingId: payment.bookingId,
      type: BookingEventType.CANCELLED,
      snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND },
      AND: [{ snapshot: { path: ["paymentId"], equals: payment.id } }],
    },
    select: { snapshot: true },
  });
  return markers.flatMap((marker) => asIbLateCashUnprovedSnapshot(marker.snapshot) ?? []);
}

type LateCashFigures = Pick<IbLateCashUnprovedEventSnapshot, "invoiceCashCents" | "receiptCents" | "toldOfCents" | "closedTask" | "noteRefund">;

/** What the officers are asked to check, on the marker and in the email. */
export function lateCashNewMoneyCents({ invoiceCashCents, receiptCents, toldOfCents, closedTask, noteRefund }: LateCashFigures): number {
  if (noteRefund) return noteRefund.cents - noteRefund.askedCents;
  return closedTask?.restingCents ?? invoiceCashCents - (toldOfCents ?? receiptCents);
}

/** In the settle's transaction: the notice, its alert owed. The caller has asked `lateCashNoticesOf` first. */
export async function recordLateCashNoticeInTransaction(
  tx: Prisma.TransactionClient,
  input: { payment: { id: string; bookingId: string }; invoice: { id: string; number: string | null }; invoiceCashCents: number; receiptCents: number; toldOfCents: number | null; justRecordedCents: number; otherInvoice: boolean; sharedInvoice: boolean; closedTask: NonNullable<IbLateCashUnprovedEventSnapshot["closedTask"]> | null; noteRefund?: LateCashNoteRefundNotice; refundedByNoteCents?: number; noteRefundDoubt?: LateCashNoteRefundDoubt | null },
): Promise<void> {
  const { payment, invoice, invoiceCashCents, receiptCents, toldOfCents, justRecordedCents, otherInvoice, sharedInvoice, closedTask, noteRefund, refundedByNoteCents, noteRefundDoubt } = input;
  const snapshot: IbLateCashUnprovedEventSnapshot = {
    kind: IB_LATE_CASH_UNPROVED_EVENT_KIND,
    paymentId: payment.id,
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    invoiceCashCents,
    receiptCents,
    toldOfCents,
    justRecordedCents,
    otherInvoice,
    sharedInvoice,
    closedTask,
    ...(noteRefund ? { noteRefund } : {}),
    ...(refundedByNoteCents ? { refundedByNoteCents } : {}),
    ...(noteRefundDoubt ? { noteRefundDoubt } : {}),
    alertClaimedAt: null,
    alertSentAt: null,
  };
  await tx.bookingEvent.create({
    data: {
      bookingId: payment.bookingId,
      type: BookingEventType.CANCELLED,
      actorMemberId: null,
      amountCents: lateCashNewMoneyCents(snapshot),
      reason: noteRefund ? IB_LATE_CASH_NOTE_REFUND_EVENT_REASON : closedTask ? IB_LATE_CASH_CLOSED_TASK_EVENT_REASON : IB_LATE_CASH_UNPROVED_EVENT_REASON,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    },
  });
  logger.warn(
    { invoiceId: invoice.id, paymentId: payment.id, bookingId: payment.bookingId, invoiceCashCents, receiptCents, toldOfCents, justRecordedCents, closedTask, noteRefund },
    noteRefund
      ? "A later Internet Banking transfer on a cancelled booking's invoice was not all put on the refund list: a refund only its Xero credit note records may have given it back, and the officers are told once (ALP-1245)."
      : closedTask
      ? "A cancelled booking's invoice holds Internet Banking cash that rests on a hand-back task closed as raised in error, and its payments may have changed since; no task is raised for that part and the officers are told once (ALP-1136)."
      : "A cancelled booking's invoice holds more Internet Banking cash than its receipts, and what it held before the cancel is not proved; no task is raised and the officers are told once (ALP-1131).",
  );
}

const lateCashNotice = (format: ClubFormat): OwedMarkerAlert<IbLateCashUnprovedEventSnapshot> => ({
  kind: IB_LATE_CASH_UNPROVED_EVENT_KIND,
  name: "the notice of unplaced bank-transfer money on a cancelled booking's invoice (ALP-1131)",
  asSnapshot: asIbLateCashUnprovedSnapshot,
  maxUndelivered: CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED,
  send: async ({ bookingId, snapshot }) => {
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { checkIn: true, checkOut: true, ...BOOKING_OWNER_NAME_SELECT } });
    return sendAdminLateCashAfterCancelAlert(
      {
        memberName: bookingOwnerName(booking),
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        bookingId,
        invoiceCashCents: snapshot.invoiceCashCents,
        receiptCents: snapshot.receiptCents,
        justRecordedCents: snapshot.justRecordedCents ?? 0,
        toldOfCents: snapshot.toldOfCents ?? null,
        newMoneyCents: lateCashNewMoneyCents(snapshot),
        otherInvoice: snapshot.otherInvoice ?? false,
        sharedInvoice: snapshot.sharedInvoice ?? false,
        closedTask: snapshot.closedTask ? { count: snapshot.closedTask.taskIds.length, cents: snapshot.closedTask.taskCents, raisedCents: snapshot.closedTask.raisedCents, toldPaymentGone: snapshot.closedTask.toldPaymentGone } : null,
        ...(snapshot.refundedByNoteCents ? { refundedByNoteCents: snapshot.refundedByNoteCents } : {}),
        ...(snapshot.noteRefundDoubt ? { noteRefundDoubt: snapshot.noteRefundDoubt } : {}),
        ...(snapshot.noteRefund ? { noteRefund: snapshot.noteRefund } : {}),
        xeroInvoiceNumber: snapshot.invoiceNumber,
        xeroInvoiceUrl: buildXeroInvoiceUrl(snapshot.invoiceId),
      },
      format,
    );
  },
});

/** Send every owed notice in `scope`; answers how many it recorded sent. */
export const sendOwedLateCashNotices = (scope: OwedAlertScope, format: ClubFormat): Promise<number> => sendOwedMarkerAlerts(lateCashNotice(format), scope);

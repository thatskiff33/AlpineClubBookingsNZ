/**
 * THE OFFICERS' NOTICE THAT A CANCELLED BOOKING'S INVOICE HOLDS MONEY THE APP
 * CANNOT PLACE (ALP-1131, `INV-PAY-184`).
 *
 * `later-cash-hand-back.ts` owes a later bank transfer back only where it can
 * prove what the invoice held before. Where it cannot, and the cash is more than
 * the app's bank receipts hold, it raises no task and credits nothing: it writes
 * this notice's marker (`IB_LATE_CASH_UNPROVED_EVENT_KIND`) in the settle's
 * transaction, and the officers are told after the commit
 * (`owed-marker-alerts.ts`), by a later delivery or the inbound cron if that
 * send is lost.
 *
 * ONCE for each payment, invoice and higher cash total. The marker is looked up and
 * written under the settle's locks (`lock(1)` and the Payment row), so two
 * deliveries of one report take turns and the second finds the first's.
 */
import { BookingEventType, Prisma } from "@prisma/client";
import { BOOKING_OWNER_NAME_SELECT, bookingOwnerName } from "@/lib/booking-owner-name";
import type { ClubFormat } from "@/lib/club-format";
import { sendAdminPaymentFailureAlert } from "@/lib/email";
import logger from "@/lib/logger";
import {
  asIbLateCashUnprovedSnapshot,
  IB_LATE_CASH_UNPROVED_EVENT_KIND,
  IB_LATE_CASH_UNPROVED_EVENT_REASON,
  type IbLateCashUnprovedEventSnapshot,
} from "@/lib/manual-settlement-reversal-event";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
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

/** In the settle's transaction: the notice, its alert owed. The caller has asked `lateCashNoticesOf` first. */
export async function recordLateCashNoticeInTransaction(
  tx: Prisma.TransactionClient,
  input: { payment: { id: string; bookingId: string }; invoice: { id: string; number: string | null }; invoiceCashCents: number; receiptCents: number },
): Promise<void> {
  const { payment, invoice, invoiceCashCents, receiptCents } = input;
  const snapshot: IbLateCashUnprovedEventSnapshot = {
    kind: IB_LATE_CASH_UNPROVED_EVENT_KIND,
    paymentId: payment.id,
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    invoiceCashCents,
    receiptCents,
    alertClaimedAt: null,
    alertSentAt: null,
  };
  await tx.bookingEvent.create({
    data: {
      bookingId: payment.bookingId,
      type: BookingEventType.CANCELLED,
      actorMemberId: null,
      amountCents: invoiceCashCents - receiptCents,
      reason: IB_LATE_CASH_UNPROVED_EVENT_REASON,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    },
  });
  logger.warn(
    { invoiceId: invoice.id, paymentId: payment.id, bookingId: payment.bookingId, invoiceCashCents, receiptCents },
    "A cancelled booking's invoice holds more Internet Banking cash than its receipts, and what it held before the cancel is not proved; no task is raised and the officers are told once (ALP-1131).",
  );
}

/** What the officers are told. */
export function lateCashNoticeMessage(notice: { invoiceCashCents: number; receiptCents: number }, format: ClubFormat): string {
  return `The invoice of a cancelled booking now shows ${formatCents(notice.invoiceCashCents, format)} of bank transfer money, and the app's receipts hold ${formatCents(notice.receiptCents, format)}. The app can't tell how much was paid before the cancellation, so it has raised no refund task and credited nothing. Check the invoice in Xero and the bank statement. If money arrived after the cancellation, return it by hand. This is sent once for this amount.`;
}

const lateCashNotice = (format: ClubFormat): OwedMarkerAlert<IbLateCashUnprovedEventSnapshot> => ({
  kind: IB_LATE_CASH_UNPROVED_EVENT_KIND,
  name: "the notice of unplaced bank-transfer money on a cancelled booking's invoice (ALP-1131)",
  asSnapshot: asIbLateCashUnprovedSnapshot,
  send: async ({ bookingId, snapshot }) => {
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { checkIn: true, checkOut: true, ...BOOKING_OWNER_NAME_SELECT } });
    return sendAdminPaymentFailureAlert(
      {
        memberName: bookingOwnerName(booking),
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        amountCents: snapshot.invoiceCashCents - snapshot.receiptCents,
        errorMessage: lateCashNoticeMessage(snapshot, format),
        paymentIntentId: snapshot.invoiceId,
      },
      format,
    );
  },
});

/** Send every owed notice in `scope`; answers how many it recorded sent. */
export const sendOwedLateCashNotices = (scope: OwedAlertScope, format: ClubFormat): Promise<number> => sendOwedMarkerAlerts(lateCashNotice(format), scope);

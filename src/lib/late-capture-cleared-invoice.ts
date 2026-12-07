import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { asRecord } from "@/lib/xero-json";

/**
 * #4380 (`INV-PAY-110`, `INV-ADDPAY-046`): WAS THIS LATE CAPTURE'S BOOKING
 * INVOICE CLEARED WHEN THE BOOKING WAS CANCELLED?
 *
 * A cancel of a booking nobody had paid by card raises a clearing credit note
 * that takes its Xero invoice to nothing owed (`booking-cancel.ts`,
 * `clearsUnpaidInvoice`). Money a member then pays late, and a treasurer
 * keeps, touches neither that invoice nor its clearing note (`INV-PAY-110`):
 * it gets an invoice of its own (`KEPT_LATE_CAPTURE_INVOICE`: the keep routes a
 * released-credit capture here to one, `keptChangeCaptureRoute`). So the
 * credit-release sweep, which records a request's card payment on the
 * booking's own invoice, has no share of such a capture
 * (`readCreditReleaseLateCaptureReading`): the recorder leaves the sweep's
 * share out of it, and the sweep stands down for it.
 *
 * True where an approval task owns the capture and the booking has a clearing
 * note row in any state but CANCELLED. A note scoped to one review task
 * (`reviewTaskId`: a cash credit handed back, `xero-cash-credit-allocation.ts`)
 * clears part of a paid invoice, never the whole of an unpaid one, and is not
 * counted: reading it as cleared would move a kept payment onto a second
 * invoice. A leaf, reads only.
 */
export async function lateCaptureInvoiceClearedAtCancel(
  paymentIntentId: string,
  store: Pick<Prisma.TransactionClient, "manualRefundTask" | "xeroSyncOperation"> = prisma,
): Promise<boolean> {
  const task = await store.manualRefundTask.findUnique({
    where: { lateCaptureApprovalIntentId: paymentIntentId },
    select: { bookingId: true },
  });
  if (!task) return false;
  const notes = await store.xeroSyncOperation.findMany({
    where: {
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Booking",
      localId: task.bookingId,
      status: { not: "CANCELLED" },
    },
    select: { requestPayload: true },
  });
  return (notes ?? []).some((note) => {
    const payload = asRecord(note.requestPayload);
    return payload?.clearsUnpaidInvoice === true && payload.reviewTaskId == null;
  });
}

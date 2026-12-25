import "server-only";

import { isPrimaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { unpaidGapPayloadIfOverlapping } from "@/lib/credit-release-xero-payment";
import { prisma } from "@/lib/prisma";
import { asRecord } from "@/lib/xero-json";
import { ownRunningClaim } from "@/lib/xero-operation-outcome-guard";
import { sanitizeForJson } from "@/lib/xero-sync";

/**
 * #4494 fix round: an officer's repair of a PARTIAL gap invoice - the invoice
 * in Xero, its payment not recorded - records no payment where it would
 * overlap the sweep's share. The unpaid payload, still naming its captures (a
 * payment call that errored may have landed), is written under the repair's
 * claim, and the repair closes with the reason. A gap payload already unpaid
 * is skipped without asking again (d-2: the write and the close are separate,
 * so a failed close leaves that decision behind). Null: repair as before.
 *
 * ALP-1119: `queued` is the row the invoice was queued on, where an officer's
 * Retry raised it on a new one, and whether any row sharing its key was set
 * unpaid (`findSupplementaryRetrySource`). The question is asked of that row and
 * the decision written there: a gap payload on the retried row too would read
 * as a second gap invoice (`supplementaryBilledCents`).
 */
export async function skipPartialGapRepairPayment(
  operation: { id: string; localModel: string | null; requestPayload: unknown },
  claim: { id: string; startedAt: Date | null },
  queued?: { row: { id: string; requestPayload: unknown }; recordPayment: boolean },
): Promise<{ paymentOutcome: Record<string, unknown>; message: string } | null> {
  const queuedRow = queued?.row ?? operation;
  const payload = asRecord(queuedRow.requestPayload);
  const own = queuedRow.id === operation.id;
  const bookingId = payload?.bookingId;
  if (operation.localModel !== "BookingModification" || !payload || typeof bookingId !== "string") return null;
  // Delta review d-2: a gap payload already set unpaid is a decision made (by an
  // earlier repair whose close failed, or at its queue): never paid, never re-asked.
  // Another row's request that records no payment is a decision too, a gap's or not (ALP-1119).
  const gap = isPrimaryInvoiceGapPayload(payload);
  const decided = (gap || !own) && (payload.recordPayment === false || queued?.recordPayment === false);
  if (!decided) {
    const unpaid = await unpaidGapPayloadIfOverlapping({ operationId: queuedRow.id, bookingId, payload });
    if (!unpaid) return null;
    await prisma.xeroSyncOperation.updateMany({
      where: own ? { id: claim.id, ...ownRunningClaim(claim) } : { id: queuedRow.id, status: "FAILED" },
      data: { requestPayload: sanitizeForJson(unpaid) },
    });
  }
  if (!gap) {
    const unpaidReason = "Not recorded: the request this invoice was first queued with records no card payment.";
    return {
      paymentOutcome: { payment: null, paymentSkipped: true, paymentSkipReason: unpaidReason },
      message: `Closed without recording a payment. ${unpaidReason} Please check the invoice in Xero.`,
    };
  }
  const reason =
    "Not recorded: the card payment this extra invoice would record is the member's payment for credit used in Xero, which belongs on the booking's own invoice.";
  return {
    paymentOutcome: { payment: null, paymentSkipped: true, paymentSkipReason: reason },
    message: `Closed without recording a payment. ${reason} Please check both invoices in Xero.`,
  };
}

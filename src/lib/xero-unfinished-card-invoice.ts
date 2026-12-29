/**
 * ALP-1300: a booking invoice saved in Xero without the card payment Xero
 * refused. Its row stays PARTIAL, where Xero Operations offers the payment's
 * repair (`xero-partial-invoice-retry.ts`), whatever failed after the link, and
 * names the booking whose later steps (the applied credit's allocation, the
 * worth check) the repair runs again before it pays.
 *
 * The refusal is known from two places. The run that met it writes the PARTIAL
 * row here. Where that write is itself lost (the database is down, the process
 * dies), the row ends FAILED with nothing about the payment, so the link's own
 * record (`cardPaymentRefusedAtLink`) sends the replay back here rather than
 * letting it close the row as done.
 */
import { prisma } from "@/lib/prisma";
import { asRecord, readString } from "@/lib/xero-json";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { parsePrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-fee-at-link";
import { completeXeroSyncOperation, type XeroSyncOperationCompletion } from "@/lib/xero-sync";

/** Leaves the claimed row PARTIAL for the payment's repair; `paymentOutcome` carries the `paymentError` that offers it. */
export async function leaveCardPaymentForRepair(
  claim: XeroOperationClaim,
  bookingId: string,
  invoice: Pick<XeroSyncOperationCompletion, "xeroObjectType" | "xeroObjectId" | "xeroObjectNumber" | "xeroObjectUrl" | "extraLinks">,
  paymentOutcome: Record<string, unknown>,
): Promise<void> {
  await completeXeroSyncOperation(claim, {
    ...invoice,
    status: "PARTIAL",
    lastErrorMessage: "The card payment was not recorded and the invoice checks did not finish. Retry to finish both.",
    responsePayload: { ...paymentOutcome, unfinishedBookingId: bookingId },
  });
}

/** The booking whose invoice steps a PARTIAL row left unfinished, or null where it left none. */
export function readUnfinishedInvoiceBookingId(responsePayload: unknown): string | null {
  return readString(asRecord(responsePayload)?.unfinishedBookingId);
}

/** Whether the run that linked `xeroInvoiceId` was refused its card payment. A read that fails throws: the row must not close on it. */
export async function cardPaymentRefusedAtLink(syncOperationId: string, xeroInvoiceId: string): Promise<boolean> {
  const operation = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperationId }, select: { requestPayload: true } });
  return parsePrimaryInvoiceFeeAtLink(operation?.requestPayload, xeroInvoiceId)?.cardPaymentRefusedAtLink === true;
}

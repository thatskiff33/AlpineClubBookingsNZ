/**
 * ALP-1300: a booking invoice saved in Xero without its card payment on record.
 * Its row stays PARTIAL, where Xero Operations offers the payment's repair
 * (`xero-partial-invoice-retry.ts`), whatever failed after the link, and names
 * the booking whose later steps (the applied credit's allocation, the worth
 * check) the repair runs again before it pays.
 *
 * That the payment is missing is known from two places. The run that met it
 * writes the PARTIAL row here. Where that write is itself lost (the database is
 * down, the process dies), the row ends FAILED with nothing about the payment,
 * so the link's own record (`cardPaymentAtLink`) sends the replay back here
 * rather than letting it close the row as done.
 *
 * A payment Xero never answered may be there (`INV-INT-058`), so every write
 * here keeps saying so: its row is one nothing but an officer sends again.
 */
import type { XeroSyncOperation } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { readXeroInvoice } from "@/lib/xero-invoice-balance";
import { existingPrimaryInvoiceStripePayment, primaryInvoiceStripePaymentReference } from "@/lib/xero-primary-invoice-fee-gap";
import { primaryInvoicePaymentLinks } from "@/lib/xero-primary-invoice-payment-link";
import { recordedRepairPayment } from "@/lib/xero-partial-invoice-repair-amount";
import { asRecord, readString } from "@/lib/xero-json";
import { endedWithoutAnAnswer, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { parsePrimaryInvoiceFeeAtLink, type PrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-fee-at-link";
import { XERO_REQUEST_TIME_LIMIT_MS, XeroRequestTimedOutError } from "@/lib/xero-request-time-limit";
import { completeXeroSyncOperation, type XeroSyncOperationCompletion } from "@/lib/xero-sync";
import { namedXeroErrorCode, unfinishedStepsMessage, xeroSyncErrorFields } from "@/lib/xero-sync-error-text";

const UNFINISHED = "The card payment was not recorded and the invoice checks did not finish.";

type LinkedInvoice = Pick<XeroSyncOperationCompletion, "xeroObjectType" | "xeroObjectId" | "xeroObjectNumber" | "xeroObjectUrl" | "extraLinks">;

/** The error a write ended at the time limit throws, for a row that kept only its code. */
const unansweredWrite = () => new XeroRequestTimedOutError(XERO_REQUEST_TIME_LIMIT_MS, true);
const wentUnanswered = (error: unknown) => namedXeroErrorCode(error) === XERO_WRITE_UNANSWERED_ERROR_CODE;

/** What the link records of the card payment: nothing where no error was met. */
export function cardPaymentAtLink(paymentError: unknown): PrimaryInvoiceFeeAtLink["cardPaymentAtLink"] {
  if (!paymentError) return undefined;
  return wentUnanswered(paymentError) ? "unanswered" : "failed";
}

const cardPaymentEndedAtLink = (requestPayload: unknown, xeroInvoiceId: string) =>
  parsePrimaryInvoiceFeeAtLink(requestPayload, xeroInvoiceId)?.cardPaymentAtLink;

export function cardPaymentMayBeInXero(operation: Pick<XeroSyncOperation, "lastErrorCode" | "requestPayload">, invoiceId: string) {
  return endedWithoutAnAnswer(operation.lastErrorCode) || cardPaymentEndedAtLink(operation.requestPayload, invoiceId) === "unanswered";
}

export function repairFailureFields(error: unknown, unanswered = false) {
  const failure = xeroSyncErrorFields(error);
  if (!unanswered || wentUnanswered(error)) return failure;
  const timeout = xeroSyncErrorFields(unansweredWrite());
  return { ...timeout, lastErrorMessage: `${timeout.lastErrorMessage} The last Retry stopped here: ${failure.lastErrorMessage}` };
}

export async function findRepairPayment(
  operation: Pick<XeroSyncOperation, "localModel" | "localId" | "requestPayload">,
  repair: { invoiceId: string; linkRole: string; amountCents: number; reference: string },
  unanswered: boolean,
): Promise<{ paymentId: string; amountCents: number; extraLinks?: LinkedInvoice["extraLinks"] } | null> {
  const { invoiceId, amountCents } = repair;
  const localId = operation.localId!;
  if (unanswered) {
    const invoice = await readXeroInvoice(invoiceId);
    if (invoice.invoiceID !== invoiceId) throw new Error("Xero returned a different invoice. Check the payment before retrying.");
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: localId }, select: { stripePaymentIntentId: true } });
    const found = existingPrimaryInvoiceStripePayment(invoice, primaryInvoiceStripePaymentReference(payment.stripePaymentIntentId))
      ?? existingPrimaryInvoiceStripePayment(invoice, repair.reference);
    if (!found) return null;
    if (providerAmountToCents(found.amount) !== amountCents) throw new Error("The card payment in Xero does not match the amount sent. Check the invoice before retrying.");
    return { paymentId: found.paymentID!, amountCents, extraLinks: primaryInvoicePaymentLinks({ id: localId, amountCents }, invoiceId, found) };
  }
  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel: operation.localModel!, localId, xeroObjectType: "PAYMENT", role: repair.linkRole, active: true, metadata: { path: ["invoiceId"], equals: invoiceId } },
    select: { xeroObjectId: true, xeroObjectType: true, role: true, metadata: true },
  });
  return recordedRepairPayment(links, repair, operation.requestPayload);
}

/**
 * The payment's error as the claimed row's link records it, or null where the
 * payment was recorded or none was sent. A read that fails throws: the row must
 * not close on it.
 */
export async function readCardPaymentErrorAtLink(syncOperationId: string, xeroInvoiceId: string): Promise<Error | null> {
  const operation = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperationId }, select: { requestPayload: true } });
  const ended = cardPaymentEndedAtLink(operation?.requestPayload, xeroInvoiceId);
  if (!ended) return null;
  return ended === "unanswered" ? unansweredWrite() : new Error("The card payment failed when this invoice was made.");
}

/**
 * Leaves the claimed row PARTIAL for the payment's repair; `paymentOutcome`
 * carries the `paymentError` that offers it. `duringRepair` is the error that
 * stopped a Retry's repair, whose claim the row then goes back on.
 */
export async function leaveCardPaymentForRepair(
  claim: XeroOperationClaim,
  bookingId: string,
  invoice: LinkedInvoice,
  paymentOutcome: Record<string, unknown>,
  duringRepair?: unknown,
): Promise<void> {
  const responsePayload = { ...paymentOutcome, unfinishedBookingId: bookingId };
  const stoppedRetry = duringRepair && !wentUnanswered(duringRepair) ? ` The last Retry stopped here: ${xeroSyncErrorFields(duringRepair).lastErrorMessage}` : "";
  await completeXeroSyncOperation(claim, {
    ...invoice,
    status: "PARTIAL",
    lastErrorMessage: unfinishedStepsMessage(UNFINISHED, responsePayload) + stoppedRetry,
    responsePayload,
  }, duringRepair ? { retryClaim: true, alert: false } : undefined);
}

/**
 * Before a PARTIAL row's payment repair: the invoice steps the row left
 * unfinished, if any. One that fails again is thrown, and the row says so beside
 * the payment still missing, which the claim's own give-back would write over.
 * No payment was sent again before it, so one that went unanswered still is:
 * the row's code says so, or a dead run's code that it may have been, or the
 * link, where a later error took the code's place.
 */
export async function resumeUnfinishedCardInvoice(
  operation: Pick<XeroSyncOperation, "lastErrorCode" | "requestPayload" | "responsePayload" | "xeroObjectType" | "xeroObjectId" | "xeroObjectNumber" | "xeroObjectUrl">,
  claim: XeroOperationClaim,
  xeroInvoiceId: string,
  resume: (bookingId: string) => Promise<unknown>,
): Promise<void> {
  const stored = asRecord(operation.responsePayload);
  const bookingId = readString(stored?.unfinishedBookingId);
  if (!bookingId) return;
  try {
    await resume(bookingId);
  } catch (error) {
    const mayBeInXero = cardPaymentMayBeInXero(operation, xeroInvoiceId);
    const { xeroObjectType, xeroObjectId, xeroObjectNumber, xeroObjectUrl } = operation;
    await leaveCardPaymentForRepair(
      claim, bookingId, { xeroObjectType, xeroObjectId, xeroObjectNumber, xeroObjectUrl },
      { ...stored, unansweredStep: mayBeInXero ? unansweredWrite() : undefined, laterStepError: error },
      error,
    );
    throw error;
  }
}

/** What a replayed booking invoice's Retry reports: a row it left PARTIAL for the payment is not told as finished. */
export async function bookingInvoiceRetryMessage(syncOperationId: string): Promise<string> {
  const row = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperationId }, select: { status: true, responsePayload: true } });
  return row?.status === "PARTIAL" && asRecord(row.responsePayload)?.paymentError
    ? "The booking invoice is in Xero, but its card payment is still not recorded. The operation stays open until it is."
    : "Retried Xero booking invoice creation.";
}

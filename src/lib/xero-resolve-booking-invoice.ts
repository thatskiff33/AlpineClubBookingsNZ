/**
 * ALP-1198 (`INV-INT-058`): "RESOLVE" ON A BOOKING INVOICE XERO NEVER ANSWERED
 * FOR ASKS FOR THE INVOICE'S NUMBER.
 *
 * A bare mark would leave the booking with no invoice: the member's payment would
 * match nothing, and an unpaid hold would be released with the money in the bank.
 * So the officer gives the number, the app checks that invoice in Xero, and its
 * id goes on the unanswered row. The row is then retried in the background, and
 * `createXeroInvoiceForBooking` reads that invoice instead of sending another
 * (`xero-named-invoice.ts`). The link, the card payment, the member's credit and
 * any difference are the worker's own, never a second copy here.
 *
 * The row is not marked resolved: its own run closes it, or fails it again with
 * the invoice still named, and any later Retry finishes.
 */
import "server-only";

import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { readPaymentHandMadeNoteExpectation } from "@/lib/bank-refund-void-answer";
import { offeredHandMadeNoteNumber } from "@/lib/bank-refund-void-follow-up-copy";
import { bookingHasExternalSettlement } from "@/lib/booking-external-settlement";
import type { ClubFormat } from "@/lib/club-format";
import { clubFormatValues } from "@/lib/club-format-server";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { paidByOrganiserInternetBanking } from "@/lib/group-organiser-paid";
import logger from "@/lib/logger";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { scheduleAfterResponse } from "@/lib/schedule-after-response";
import { isXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { handMadeInvoiceUsedElsewhere, verifyHandMadeInvoice, type VerifiedHandMadeInvoice } from "@/lib/xero-hand-made-invoice";
import { asRecord, storedInvoiceRequestLines } from "@/lib/xero-json";
import { buildXeroInvoiceUrl, stripXeroOrgShortCode } from "@/lib/xero-links";
import { invoiceLineItemsTotalCents } from "@/lib/xero-modification-line-items";
import { namesItsInvoice, requestPayloadNamingInvoice } from "@/lib/xero-named-invoice";
import { enqueueXeroSyncOperationRetry, processQueuedXeroOperationRetries } from "@/lib/xero-operation-queue";
import { findRetryRunningOrSince, resolvePrecheckRefusal } from "@/lib/xero-operation-resolve-guards";
import { auditResolveAnswer, refusalOfResolveError, refusedAnswer, type ResolveAnswer, type ResolveAnswerInput, type ResolveAudit } from "@/lib/xero-resolve-answer";
import {
  RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE,
  RESOLVE_BOOKING_INVOICE_NUMBER_REQUIRED_MESSAGE,
  RESOLVE_INVOICE_BUSY_MESSAGE,
  RESOLVE_INVOICE_CHANGED_MESSAGE,
  RESOLVE_INVOICE_NO_REQUEST_MESSAGE,
  bookingInvoiceAlreadyLinkedMessage,
  bookingInvoiceAlreadyNamedMessage,
  bookingInvoiceBeingLinkedMessage,
  bookingInvoiceLinkWaitsMessage,
  invoiceUsedElsewhereMessage,
} from "@/lib/xero-resolve-invoice-copy";
import { isUnansweredXeroCreate } from "@/lib/xero-unanswered-write";

type InvoiceRow = Pick<XeroSyncOperation, "entityType" | "operationType" | "localModel" | "localId" | "correlationKey" | "status" | "queueType" | "lastErrorCode" | "manuallyResolvedAt" | "xeroObjectId" | "requestPayload">;

/** Whether the row raises a booking's own invoice, by the one key that invoice has. */
const isBookingInvoiceCreate = (row: InvoiceRow): row is InvoiceRow & { localId: string } =>
  row.entityType === "INVOICE" && row.operationType === "CREATE" && row.localModel === "Payment" && row.localId !== null && isXeroBookingInvoiceCorrelationKey(row.correlationKey);

/**
 * What a row that raises a booking's own invoice asks of an officer: its
 * invoice's number, or, once given, only a Retry. Null for any other row, and
 * for one that failed with an answer, whose invoice was never made.
 */
export function bookingInvoiceAsk(row: InvoiceRow): "number" | "retry" | null {
  if (row.status !== "FAILED" || row.manuallyResolvedAt !== null || !isBookingInvoiceCreate(row)) return null;
  if (namesItsInvoice(row)) return "retry";
  return row.xeroObjectId === null && isUnansweredXeroCreate(row) ? "number" : null;
}

/** What the stored request asked Xero for: its total and contact, or null where none was stored. */
export function askedInvoice(requestPayload: unknown): { cents: number; contactId: string | null } | null {
  const { storedLines } = storedInvoiceRequestLines(requestPayload);
  if (!storedLines) return null;
  const invoices = asRecord(requestPayload)?.invoices;
  const contactId = asRecord(asRecord(Array.isArray(invoices) ? invoices[0] : null)?.contact)?.contactID;
  return { cents: invoiceLineItemsTotalCents(storedLines), contactId: typeof contactId === "string" ? contactId : null };
}

const SETTLED_ANOTHER_WAY_SELECT = {
  xeroInvoiceId: true, source: true, manuallyMarkedPaidAt: true,
  booking: { select: { organiserSettled: true, parentBookingId: true, importRow: { select: { amountCents: true } } } },
} satisfies Prisma.PaymentSelect;

/** Whether the booking was paid outside Xero, so it owes no invoice. Asked before Xero is read, and again under the lock. */
const settledAnotherWay = (payment: Prisma.PaymentGetPayload<{ select: typeof SETTLED_ANOTHER_WAY_SELECT }>): boolean =>
  bookingHasExternalSettlement({ payment, importRow: payment.booking.importRow }) || paidByOrganiserInternetBanking({ ...payment.booking, payment });

type Input = ResolveAnswerInput<{ invoiceNumber?: string }>;

/** The resolve route's booking invoice half: null when the row is resolved as any other. Audited either way. */
export async function answerBookingInvoiceResolve(input: Input, audit: ResolveAudit): Promise<ResolveAnswer | null> {
  const result = await resolveBookingInvoice(input);
  return result && auditResolveAnswer(result, input, {
    refused: "Xero operation not marked resolved: its booking invoice was refused",
    recorded: "Booking invoice Xero never answered for named by hand",
    offered: { invoiceNumber: input.offered.invoiceNumber ?? null },
  }, audit);
}

async function resolveBookingInvoice({ operation, offered, readAt, resolvedById }: Input): Promise<ResolveAnswer | null> {
  const ask = bookingInvoiceAsk(operation);
  if (ask === null || operation.localId === null) return null;
  const number = offeredHandMadeNoteNumber(offered.invoiceNumber);
  const payment = await prisma.payment.findUnique({
    where: { id: operation.localId },
    select: { id: true, bookingId: true, xeroInvoiceNumber: true, ...SETTLED_ANOTHER_WAY_SELECT },
  });
  if (!payment) return refusedAnswer(409, RESOLVE_INVOICE_CHANGED_MESSAGE);
  // Linked already, by another run or by hand: the booking has its invoice, and the row is marked as any other.
  if (payment.xeroInvoiceId) return number === undefined || number === payment.xeroInvoiceNumber ? null : refusedAnswer(409, bookingInvoiceAlreadyLinkedMessage(payment.xeroInvoiceNumber));
  if (ask === "retry") return refusedAnswer(409, bookingInvoiceAlreadyNamedMessage(operation.xeroObjectNumber));
  if (settledAnotherWay(payment)) return refusedAnswer(409, RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE);
  const asked = askedInvoice(operation.requestPayload);
  if (!asked) return refusedAnswer(409, RESOLVE_INVOICE_NO_REQUEST_MESSAGE);
  if (number === undefined) return refusedAnswer(400, RESOLVE_BOOKING_INVOICE_NUMBER_REQUIRED_MESSAGE);
  const precheck = await resolvePrecheckRefusal(operation);
  if (precheck) return refusedAnswer(409, precheck);
  try {
    const format = await clubFormatValues();
    const owner = await readPaymentHandMadeNoteExpectation(payment.id);
    const invoice = await verifyHandMadeInvoice({
      number,
      purpose: "match this request",
      bookingId: payment.bookingId,
      bookingInvoiceId: null,
      contactIds: [asked.contactId, owner?.ownerXeroContactId],
      noContact: "neither what the app sent nor the booking's owner has a Xero contact to check it against.",
      expectedAmountCents: asked.cents,
      workflow: "resolveBookingInvoice",
      format,
    });
    await nameInvoiceOnRow({ operation, paymentId: payment.id, invoice, readAt });
    const linking = await startLinking(operation.id, resolvedById, format);
    return {
      message: linking ? bookingInvoiceBeingLinkedMessage(invoice.invoiceNumber) : bookingInvoiceLinkWaitsMessage(invoice.invoiceNumber),
      metadata: { paymentId: payment.id, invoiceId: invoice.invoiceId, invoiceNumber: invoice.invoiceNumber, amountCents: invoice.amountCents, linkingQueued: linking },
    };
  } catch (error) {
    return refusalOfResolveError(error, RESOLVE_INVOICE_BUSY_MESSAGE);
  }
}

/**
 * THE CLAIM: `lock(1)`, then the Payment row (`INV-LOCK-002`), then the reads
 * and the row's guarded write. A Retry runs on this same row, so any change since
 * the route read it (`updatedAt`) loses: it may have made another invoice.
 */
async function nameInvoiceOnRow({ operation, paymentId, invoice, readAt }: { operation: XeroSyncOperation; paymentId: string; invoice: VerifiedHandMadeInvoice; readAt: Date }): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, paymentId);
    const changed = () => new ManualBookingPaymentError(RESOLVE_INVOICE_CHANGED_MESSAGE, 409);
    const row = await tx.xeroSyncOperation.findUnique({ where: { id: operation.id } });
    if (!row || row.updatedAt.getTime() !== operation.updatedAt.getTime() || bookingInvoiceAsk(row) !== "number") throw changed();
    if (await findRetryRunningOrSince(operation.id, readAt, tx)) throw changed();
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: SETTLED_ANOTHER_WAY_SELECT });
    if (payment.xeroInvoiceId) throw changed();
    // Marked paid while Xero was read: the counterpart, `assertNoXeroInvoiceEvidence`, refuses a mark once this row names its invoice.
    if (settledAnotherWay(payment)) throw new ManualBookingPaymentError(RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE, 409);
    if (await handMadeInvoiceUsedElsewhere(tx, operation.id, invoice.invoiceId)) throw new ManualBookingPaymentError(invoiceUsedElsewhereMessage(invoice.invoiceNumber), 409);
    const named = await tx.xeroSyncOperation.updateMany({
      where: { id: row.id, status: row.status, updatedAt: row.updatedAt, manuallyResolvedAt: null },
      data: {
        xeroObjectType: "INVOICE",
        xeroObjectId: invoice.invoiceId,
        xeroObjectNumber: invoice.invoiceNumber,
        xeroObjectUrl: stripXeroOrgShortCode(buildXeroInvoiceUrl(invoice.invoiceId)),
        requestPayload: requestPayloadNamingInvoice(row.requestPayload),
      },
    });
    if (named.count !== 1) throw changed();
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/** Queues the row's own Retry, as the Retry button does, and starts it once the officer has been answered. False where it could not be queued: the number is on the row, so Retry finishes it. */
async function startLinking(operationId: string, createdByMemberId: string, format: ClubFormat): Promise<boolean> {
  try {
    await enqueueXeroSyncOperationRetry(operationId, { createdByMemberId });
  } catch (error) {
    logger.error({ err: error, operationId }, "Could not queue the linking of a booking invoice an officer named (ALP-1198)");
    return false;
  }
  scheduleAfterResponse(async () => {
    try {
      await processQueuedXeroOperationRetries({ limit: 1 }, format);
    } catch (error) {
      logger.error({ err: error, operationId }, "Failed to start linking a booking invoice an officer named (ALP-1198)");
    }
  });
  return true;
}

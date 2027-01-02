/**
 * ALP-1198, ALP-1295 (`INV-INT-058`): "RESOLVE" ON A FAILED BOOKING INVOICE ASKS
 * FOR THE INVOICE'S NUMBER, whether Xero never answered or an officer made the
 * invoice by hand after it was refused.
 *
 * A bare mark would leave the booking with no invoice: the member's payment would
 * match nothing, and an unpaid hold would be released with the money in the bank.
 * So the officer gives the number, the app checks that invoice in Xero, and its
 * id goes on the failed row. The row is then retried in the background, and
 * `createXeroInvoiceForBooking` reads that invoice instead of sending another
 * (`xero-named-invoice.ts`). The link, the card payment, the member's credit and
 * any difference are the worker's own, never a second copy here.
 *
 * The row is not marked resolved: its own run closes it, or fails it again with
 * the invoice still named, and any later Retry finishes.
 *
 * Where nothing says Xero may have an invoice, the officer may say instead that
 * the booking needs none (`booking-or-none`), and that alone is a plain mark.
 */
import "server-only";

import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { readPaymentHandMadeNoteExpectation } from "@/lib/bank-refund-void-answer";
import { offeredHandMadeNoteNumber } from "@/lib/bank-refund-void-follow-up-copy";
import { bookingHasExternalSettlement } from "@/lib/booking-external-settlement";
import { bookingWorthCents, recordedChangeFeeCents } from "@/lib/booking-payment-state";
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
import { cancelledInvoiceStatus } from "@/lib/xero-cancelled-invoice-status";
import { xeroReadFailureMessage } from "@/lib/xero-hand-made-document";
import { readXeroInvoice } from "@/lib/xero-invoice-balance";
import { asRecord, storedInvoiceRequestLines } from "@/lib/xero-json";
import { invoiceLineItemsTotalCents } from "@/lib/xero-modification-line-items";
import { namedInvoiceCheckedCents, nameInvoiceOnRowWhere, namesItsInvoice, requestWithOfficerCheck } from "@/lib/xero-booking-invoice-mark";
import { enqueueXeroSyncOperationRetry, processQueuedXeroOperationRetries } from "@/lib/xero-operation-queue";
import { findQueuedLiveCopy, findRetryRunningOrSince, QUEUED_LIVE_COPY_REFUSAL, resolvePrecheckRefusal } from "@/lib/xero-operation-resolve-guards";
import { auditResolveAnswer, refusalOfResolveError, refusedAnswer, type ResolveAnswer, type ResolveAnswerInput, type ResolveAudit } from "@/lib/xero-resolve-answer";
import {
  RESOLVE_BOOKING_INVOICE_NONE_MESSAGE,
  RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE,
  RESOLVE_BOOKING_INVOICE_NOT_OWED_SAY_SO_MESSAGE,
  RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES,
  RESOLVE_INVOICE_BUSY_MESSAGE,
  RESOLVE_INVOICE_CHANGED_MESSAGE,
  RESOLVE_INVOICE_ONE_ANSWER_MESSAGE,
  bookingInvoiceAlreadyLinkedMessage,
  bookingInvoiceAlreadyNamedMessage,
  bookingInvoiceBeingLinkedMessage,
  bookingInvoiceIsAnotherMessage,
  bookingInvoiceLinkWaitsMessage,
  invoiceUsedElsewhereMessage,
  type ResolveInvoiceAsk,
} from "@/lib/xero-resolve-invoice-copy";
import { MARKED_EDITS_AT_BUILD_KEY } from "@/lib/xero-primary-invoice-fee-at-link";
import { readBookingForPrimaryInvoice } from "@/lib/xero-primary-invoice-read";
import { markResolvedInXero } from "@/lib/xero-resolve-mark";
import type { readAttemptsBeside } from "@/lib/xero-supplementary-invoice-mark";
import { bookingInvoiceRetryClaim, createMayBeInXero, unansweredBookingSends } from "@/lib/xero-unanswered-write";
import { earlierBookingSend } from "@/lib/xero-supplementary-invoice-attempts";
import { readNamedBookingInvoice } from "@/lib/xero-named-invoice";

type InvoiceRow = Pick<XeroSyncOperation, "entityType" | "operationType" | "localModel" | "localId" | "correlationKey" | "status" | "queueType" | "lastErrorCode" | "manuallyResolvedAt" | "xeroObjectId" | "requestPayload"> & { replayable?: boolean; responsePayload?: unknown };

/** Whether the row raises a booking's own invoice, by the one key that invoice has. */
const isBookingInvoiceCreate = (row: InvoiceRow): row is InvoiceRow & { localId: string } =>
  row.entityType === "INVOICE" && row.operationType === "CREATE" && row.localModel === "Payment" && row.localId !== null && isXeroBookingInvoiceCorrelationKey(row.correlationKey);

/**
 * What a failed row that raises a booking's own invoice asks of an officer: its
 * invoice's number, or, once given, only a Retry. Where Xero may have one
 * (`createMayBeInXero`) "none is needed" is not taken: a Retry settles that. One
 * marked non-replayable has no Retry, so it takes either answer, and a number
 * lifts the mark, since its run then sends nothing; where the row names an
 * invoice already, only that one's while it stands. Null for any other row.
 */
export function bookingInvoiceAsk(row: InvoiceRow): Exclude<ResolveInvoiceAsk, "extra"> | "retry" | null {
  if (row.status !== "FAILED" || row.manuallyResolvedAt !== null || !isBookingInvoiceCreate(row)) return null;
  const named = namesItsInvoice(row);
  if (row.xeroObjectId !== null && !named) return null;
  if (row.replayable === false) return "booking-or-none";
  if (named) return "retry";
  return createMayBeInXero(row) ? "booking" : "booking-or-none";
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

/** What a row keeps of the booking its invoice was checked against, as a create's stored request would. The fee only where that was the worth now: a send's own lines say theirs. */
type InvoiceBuild = { checkedCents: number; checkedFeeCents: number | null; [MARKED_EDITS_AT_BUILD_KEY]: string[] };

/**
 * The cents an invoice Xero has or may have must come to: what an officer's was
 * checked against, or what was sent for it, the first send where a later one
 * went too. Null where nothing was made, so the booking may have changed since:
 * the invoice is then checked against what the booking is worth now.
 */
export function sentInvoiceCents(row: InvoiceRow): number | null {
  if (namesItsInvoice(row)) return namedInvoiceCheckedCents(row.requestPayload) ?? askedInvoice(row.requestPayload)?.cents ?? null;
  return unansweredBookingSends(row)[0]?.cents ?? null;
}

/**
 * What the invoice must come to ({@link sentInvoiceCents}), and the contact the
 * app sent, if it got so far. `builds`: each amount it may be for where the
 * latest request does not say, with what its row then keeps. After a Retry of an
 * unanswered send that is any such send, or the worth now, since the officer may
 * have made a new one (ALP-1295).
 */
async function expectedInvoice(operation: XeroSyncOperation, bookingId: string, knownIsVoided: boolean): Promise<{ cents: number; contactId: string | null; builds: InvoiceBuild[] }> {
  const contactId = askedInvoice(operation.requestPayload)?.contactId ?? null;
  const sentCents = knownIsVoided ? null : sentInvoiceCents(operation);
  const retried = !namesItsInvoice(operation) && earlierBookingSend(operation.requestPayload) !== null;
  if (sentCents !== null && !retried) return { cents: sentCents, contactId, builds: [] };
  const { booking, markedModificationIdsAtBuild } = await readBookingForPrimaryInvoice(bookingId);
  if (!booking?.payment) throw new ManualBookingPaymentError(RESOLVE_INVOICE_CHANGED_MESSAGE, 409);
  const cents = bookingWorthCents({ finalPriceCents: booking.finalPriceCents, changeFeeCents: booking.payment.changeFeeCents });
  const now = { checkedCents: cents, checkedFeeCents: recordedChangeFeeCents(booking.payment), markedModificationIdsAtBuild };
  const sends = unansweredBookingSends(operation).flatMap((send) => (send.cents === null ? [] : [{ checkedCents: send.cents, checkedFeeCents: null, markedModificationIdsAtBuild: send.billedChangeIds }]));
  return { cents: sentCents ?? cents, contactId, builds: [now, ...sends] };
}

/** Whether the invoice a row names was voided or deleted in Xero, so that another may stand in its place. */
async function isVoidedInXero(invoiceId: string): Promise<boolean> {
  const { status } = await readXeroInvoice(invoiceId).catch((error: unknown) => {
    logger.error({ err: error, invoiceId }, "Could not read the invoice a booking's failed operation names (ALP-1295)");
    throw new ManualBookingPaymentError(xeroReadFailureMessage(error, "invoice"), 409);
  });
  return cancelledInvoiceStatus(status) !== null;
}

type Input = ResolveAnswerInput<{ invoiceNumber?: string; billedAnotherWay?: true }> & { beside: Awaited<ReturnType<typeof readAttemptsBeside>> };

/** The resolve route's booking invoice half: null when the row is resolved as any other. Audited either way. */
export async function answerBookingInvoiceResolve(input: Input, audit: ResolveAudit): Promise<ResolveAnswer | null> {
  const result = await resolveBookingInvoice(input);
  return result && auditResolveAnswer(result, input, {
    refused: "Xero operation not marked resolved: its booking invoice was refused",
    recorded: input.offered.billedAnotherWay ? "Booking invoice resolved by hand: none is needed" : "Booking invoice named by hand",
    offered: { invoiceNumber: input.offered.invoiceNumber ?? null, billedAnotherWay: input.offered.billedAnotherWay ?? false },
  }, audit);
}

async function resolveBookingInvoice(input: Input): Promise<ResolveAnswer | null> {
  const { operation, offered, readAt, resolvedById } = input;
  const ask = bookingInvoiceAsk(operation);
  if (ask === null || operation.localId === null) return null;
  const number = offeredHandMadeNoteNumber(offered.invoiceNumber);
  if (number !== undefined && offered.billedAnotherWay) return refusedAnswer(400, RESOLVE_INVOICE_ONE_ANSWER_MESSAGE);
  const payment = await prisma.payment.findUnique({
    where: { id: operation.localId },
    select: { id: true, bookingId: true, xeroInvoiceNumber: true, ...SETTLED_ANOTHER_WAY_SELECT },
  });
  // Linked already, by another run or by hand: the booking has its invoice, and the row is marked as any other.
  if (payment?.xeroInvoiceId) return number === undefined || number === payment.xeroInvoiceNumber ? null : refusedAnswer(409, bookingInvoiceAlreadyLinkedMessage(payment.xeroInvoiceNumber));
  if (ask === "retry") return refusedAnswer(409, bookingInvoiceAlreadyNamedMessage(operation.xeroObjectNumber));
  if (offered.billedAnotherWay && ask === "booking-or-none") return markNoneNeeded(input);
  if (!payment) return refusedAnswer(409, RESOLVE_INVOICE_CHANGED_MESSAGE);
  const notOwed = ask === "booking-or-none" ? RESOLVE_BOOKING_INVOICE_NOT_OWED_SAY_SO_MESSAGE : RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE;
  if (settledAnotherWay(payment)) return refusedAnswer(409, notOwed);
  if (number === undefined) return refusedAnswer(400, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES[ask]);
  const precheck = await resolvePrecheckRefusal(operation);
  if (precheck) return refusedAnswer(409, precheck);
  try {
    const format = await clubFormatValues();
    // Non-replayable, and it names its invoice: while that one stands, another would leave it live in Xero with nothing here to say so.
    const known = namesItsInvoice(operation) ? operation.xeroObjectId : null;
    const knownIsVoided = known !== null && (await isVoidedInXero(known));
    const expected = await expectedInvoice(operation, payment.bookingId, knownIsVoided);
    const owner = await readPaymentHandMadeNoteExpectation(payment.id);
    const invoice = await verifyHandMadeInvoice({
      number,
      purpose: ask === "booking" ? "match this request" : "bill this booking",
      bookingId: payment.bookingId,
      bookingInvoiceId: null,
      contactIds: [expected.contactId, owner?.ownerXeroContactId],
      noContact: "neither what the app sent nor the booking's owner has a Xero contact to check it against.",
      expectedAmountCents: expected.cents,
      otherAmountsCents: expected.builds.map((build) => build.checkedCents),
      workflow: "resolveBookingInvoice",
      format,
    });
    if (known !== null && !knownIsVoided && invoice.invoiceId !== known) return refusedAnswer(409, bookingInvoiceIsAnotherMessage(operation.xeroObjectNumber));
    const built = expected.builds.find((build) => build.checkedCents === invoice.amountCents) ?? null;
    await nameInvoiceOnRow({ operation, paymentId: payment.id, invoice, readAt, built, notOwed });
    const linking = await startLinking(operation.id, resolvedById, format);
    return {
      message: linking ? bookingInvoiceBeingLinkedMessage(invoice.invoiceNumber) : bookingInvoiceLinkWaitsMessage(invoice.invoiceNumber),
      metadata: { paymentId: payment.id, invoiceId: invoice.invoiceId, invoiceNumber: invoice.invoiceNumber, amountCents: invoice.amountCents, linkingQueued: linking },
    };
  } catch (error) {
    return refusalOfResolveError(error, RESOLVE_INVOICE_BUSY_MESSAGE);
  }
}

/** No invoice of its own is needed: the plain mark, which stops the app raising one by itself (`INV-INT-025`). It loses to any change since the row was read, such as another officer's number. */
async function markNoneNeeded({ operation, reason, resolvedById, beside }: Input): Promise<ResolveAnswer> {
  const precheck = await resolvePrecheckRefusal(operation);
  if (precheck) return refusedAnswer(409, precheck);
  const marked = await markResolvedInXero(operation, { id: operation.id, resolvedAt: new Date(), reason, resolvedById, asRead: operation.updatedAt }, beside);
  if ("refused" in marked) return refusedAnswer(409, marked.refused);
  return marked.claimed ? { message: RESOLVE_BOOKING_INVOICE_NONE_MESSAGE, metadata: { billedAnotherWay: true } } : refusedAnswer(409, RESOLVE_INVOICE_CHANGED_MESSAGE);
}

/**
 * THE CLAIM: `lock(1)`, then the Payment row (`INV-LOCK-002`), then the reads
 * and the row's guarded write. A Retry runs on this same row, so any change since
 * the route read it (`updatedAt`) loses: it may have made another invoice. So
 * does a copy queued or running on a row of its own, which a refused invoice,
 * unlike an unanswered one, does not hold back (ALP-1295).
 */
async function nameInvoiceOnRow({ operation, paymentId, invoice, readAt, built, notOwed }: { operation: XeroSyncOperation; paymentId: string; invoice: VerifiedHandMadeInvoice; readAt: Date; built: InvoiceBuild | null; notOwed: string }): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, paymentId);
    const changed = () => new ManualBookingPaymentError(RESOLVE_INVOICE_CHANGED_MESSAGE, 409);
    const row = await tx.xeroSyncOperation.findUnique({ where: { id: operation.id } });
    if (!row || row.updatedAt.getTime() !== operation.updatedAt.getTime()) throw changed();
    if (await findRetryRunningOrSince(operation.id, readAt, tx)) throw changed();
    if (await findQueuedLiveCopy(row, tx)) throw new ManualBookingPaymentError(QUEUED_LIVE_COPY_REFUSAL, 409);
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { ...SETTLED_ANOTHER_WAY_SELECT, bookingId: true } });
    if (payment.xeroInvoiceId) throw changed();
    // Marked paid while Xero was read: the counterpart, `assertNoXeroInvoiceEvidence`, refuses a mark once this row names its invoice.
    if (settledAnotherWay(payment)) throw new ManualBookingPaymentError(notOwed, 409);
    const named = await readNamedBookingInvoice(payment.bookingId, tx);
    if (named && named.operationId !== row.id) throw new ManualBookingPaymentError(bookingInvoiceAlreadyNamedMessage(named.invoiceNumber), 409);
    if (await handMadeInvoiceUsedElsewhere(tx, operation.id, invoice.invoiceId)) throw new ManualBookingPaymentError(invoiceUsedElsewhereMessage(invoice.invoiceNumber), 409);
    // The link's run replaces the row's error code, which is all that says its latest send went unanswered (ALP-1295).
    const keptRequest = bookingInvoiceRetryClaim(row).requestPayload ?? row.requestPayload;
    const requestPayload = requestWithOfficerCheck(built ? { ...asRecord(keptRequest), [MARKED_EDITS_AT_BUILD_KEY]: built[MARKED_EDITS_AT_BUILD_KEY] } : keptRequest, { checkedCents: built?.checkedCents ?? null, checkedFeeCents: built?.checkedFeeCents, nonReplayable: !row.replayable });
    const claim = { id: row.id, status: row.status, updatedAt: row.updatedAt, manuallyResolvedAt: null };
    if (!(await nameInvoiceOnRowWhere(tx, claim, { requestPayload, invoice, by: "officer" }))) throw changed();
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

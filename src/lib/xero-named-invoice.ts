/**
 * ALP-1198 (`INV-INT-058`): A BOOKING INVOICE XERO MADE AND NEVER ANSWERED FOR,
 * ONCE AN OFFICER HAS GIVEN ITS NUMBER.
 *
 * `xero-resolve-booking-invoice.ts` checks the invoice in Xero and writes its id
 * on the unanswered row, with a mark that an officer named it. The row then runs
 * as any retry does, and `createXeroInvoiceForBooking` reads that invoice instead
 * of sending a new one. So everything after the create is the worker's own: the
 * link, the manifest, the card payment, the member's credit, the difference from
 * what the booking is worth now. This module holds only what a found invoice
 * needs besides.
 */
import { BookingStatus, type Prisma } from "@prisma/client";
import type { Invoice, LineItem, Payment as XeroPayment, XeroClient } from "xero-node";

import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { prisma } from "@/lib/prisma";
import { callXeroApi } from "@/lib/xero-api-client";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { cancelledInvoiceStatus } from "@/lib/xero-cancelled-invoice-status";
import { asRecord, storedInvoiceRequestLines } from "@/lib/xero-json";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { invoiceLineItemsTotalCents } from "@/lib/xero-modification-line-items";
import { markedEditsAtBuild } from "@/lib/xero-primary-invoice-fee-at-link";
import { readPrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-gap-anchors";
import { raisePrimaryInvoiceReviewTask } from "@/lib/xero-primary-invoice-review-task";
import { sanitizeForJson, upsertXeroObjectLink } from "@/lib/xero-sync";
import { VOIDED_INVOICE_RETRY_STEP } from "@/lib/xero-unanswered-exit";

/** On the row's stored request once an officer has named its invoice. The row's own object fields say which. */
const NAMED_BY_OFFICER_KEY = "invoiceNamedByOfficer";

/** The stored request of a row whose invoice an officer has just named. */
export function requestPayloadNamingInvoice(requestPayload: unknown) {
  return sanitizeForJson({ ...(asRecord(requestPayload) ?? {}), [NAMED_BY_OFFICER_KEY]: true });
}

/** Whether an officer has named this row's invoice and no run has linked it yet. */
export function namesItsInvoice(row: { status: string; xeroObjectId: string | null; requestPayload: unknown }): row is typeof row & { xeroObjectId: string } {
  return row.xeroObjectId !== null && row.status !== "SUCCEEDED" && row.status !== "CANCELLED" && asRecord(row.requestPayload)?.[NAMED_BY_OFFICER_KEY] === true;
}

export interface NamedBookingInvoice {
  operationId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  /** What the request Xero never answered asked for: the invoice was checked against it. */
  askedCents: number;
  /** The edits already marked as settled against the primary invoice when that request was built; it stores them only where there were some. */
  markedModificationIdsAtBuild: readonly string[];
}

/** The invoice an officer named for this booking, which the app has still to finish; null when none was. Whatever run raises the booking's invoice takes this one instead. */
export async function readNamedBookingInvoice(bookingId: string, db: Pick<Prisma.TransactionClient, "xeroSyncOperation"> = prisma): Promise<NamedBookingInvoice | null> {
  const rows = await db.xeroSyncOperation.findMany({
    where: { correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId), entityType: "INVOICE", operationType: "CREATE", manuallyResolvedAt: null, xeroObjectId: { not: null } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, status: true, xeroObjectId: true, xeroObjectNumber: true, requestPayload: true },
  });
  for (const row of rows) {
    if (!namesItsInvoice(row)) continue;
    return { operationId: row.id, invoiceId: row.xeroObjectId, invoiceNumber: row.xeroObjectNumber, askedCents: invoiceLineItemsTotalCents(storedInvoiceRequestLines(row.requestPayload).storedLines ?? []), markedModificationIdsAtBuild: markedEditsAtBuild(row.requestPayload) ?? [] };
  }
  return null;
}

/**
 * The named invoice as Xero has it now, in the shape a create answers with. One
 * voided or deleted since is no longer this booking's invoice: the row forgets
 * it, so the next Retry makes a new one.
 */
export async function readNamedInvoiceFromXero(named: NamedBookingInvoice, bookingId: string, { xero, tenantId }: { xero: XeroClient; tenantId: string }): Promise<{ body: { invoices?: Invoice[] } }> {
  const response = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, named.invoiceId), {
    operation: "getInvoice", resourceType: "INVOICE", workflow: "createXeroInvoiceForBooking", context: `getInvoice(named invoice of booking ${bookingId})`,
  });
  const voided = cancelledInvoiceStatus(response.body.invoices?.[0]?.status);
  if (!voided) return response;
  const row = await prisma.xeroSyncOperation.findUnique({ where: { id: named.operationId }, select: { requestPayload: true } });
  const { [NAMED_BY_OFFICER_KEY]: _named, ...request } = asRecord(row?.requestPayload) ?? {};
  await prisma.xeroSyncOperation.updateMany({
    where: { id: named.operationId, xeroObjectId: named.invoiceId },
    data: { xeroObjectType: null, xeroObjectId: null, xeroObjectNumber: null, xeroObjectUrl: null, requestPayload: sanitizeForJson(request) },
  });
  logger.warn({ bookingId, invoiceId: named.invoiceId, operationId: named.operationId, voided }, "The invoice an officer named for a booking was voided or deleted in Xero before the app linked it (ALP-1198)");
  throw new Error(`Invoice ${named.invoiceNumber ?? named.invoiceId} was ${voided.toLowerCase()} in Xero after its number was given, so the app did not link it. ${VOIDED_INVOICE_RETRY_STEP}`);
}

/** The invoice a create answered with. Xero hands back an earlier answer for a repeated request, even one voided since: never link that. */
export function liveInvoiceFrom(response: { body: { invoices?: Invoice[] } }): Invoice & { invoiceID: string } {
  const invoice = response.body.invoices?.[0];
  if (!invoice?.invoiceID) throw new Error("Failed to create Xero invoice");
  if (cancelledInvoiceStatus(invoice.status)) throw new Error(`Xero handed back invoice ${invoice.invoiceNumber ?? invoice.invoiceID}, which it has already voided or deleted, so the app did not link it. ${VOIDED_INVOICE_RETRY_STEP}`);
  return invoice as Invoice & { invoiceID: string };
}

/** Whether a found invoice needs no email to the member: Xero already sent it, nothing is due on it, or the booking is cancelled. Without an answer, the app never sent it itself. */
export function foundInvoiceNeedsNoEmail(invoice: Invoice, booking: { status: string }): boolean {
  return invoice.sentToContact === true || providerAmountToCents(invoice.amountDue) === 0 || booking.status === BookingStatus.CANCELLED;
}

/**
 * Whether the invoice was found after its booking was cancelled. What the booking
 * is worth no longer says what the member owes, so no difference is billed: the
 * whole invoice is the treasurer's ({@link finishNamedInvoice}). Decided once,
 * when the link was saved: a cancel after that saw the invoice and cleared it.
 * Asked after the link. One another writer linked has no record, so the booking
 * itself answers.
 */
export async function foundAfterCancel(named: NamedBookingInvoice | null, booking: { id: string; status: string }): Promise<boolean> {
  if (!named) return false;
  const stored = await readPrimaryInvoiceFeeAtLink(booking.id, named.invoiceId);
  return stored ? stored.atLink.bookingCancelledAtLink === true : booking.status === BookingStatus.CANCELLED;
}

/**
 * After the link, before the row is closed: a booking cancelled while nobody knew
 * of the invoice gets the treasurer's task, because its cancel had no invoice to
 * clear, and money the member has already paid on the invoice in Xero is taken up
 * as an inbound payment is. A failure fails the row, and its Retry comes back
 * here, through the worker's own exit for an invoice already linked. Where the
 * row already carries a fault (`faultOnRow`: its card payment or its email), that
 * fault is what an officer must see, so a failed read here is only logged; the
 * next notice from Xero for this invoice, or an officer's sync of the booking,
 * takes the money up. Safe to run again.
 */
export async function finishNamedInvoice(
  named: NamedBookingInvoice,
  run: { bookingId: string; paymentId: string; foundCancelled: boolean; faultOnRow?: boolean; createdByMemberId?: string },
): Promise<void> {
  const { bookingId, paymentId, foundCancelled, createdByMemberId } = run;
  // The task first, and its failure always fails the row: nothing else would ask for it again.
  if (foundCancelled) {
    await raisePrimaryInvoiceReviewTask({
      kind: "OVERBILLED",
      bookingId,
      xeroInvoiceId: named.invoiceId,
      gapCents: -named.askedCents,
      figures: { foundInvoiceOperationId: named.operationId, askedCents: named.askedCents, bookingCancelled: true },
      cancelledBeforeFound: true,
      createdByMemberId,
    });
  }
  try {
    await upsertXeroObjectLink({
      localModel: "Payment", localId: paymentId, xeroObjectType: "INVOICE", xeroObjectId: named.invoiceId, xeroObjectNumber: named.invoiceNumber,
      xeroObjectUrl: buildXeroInvoiceUrl(named.invoiceId), role: "PRIMARY_INVOICE",
    });
    const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
    await reconcileXeroInvoice(named.invoiceId, await clubFormatValues());
  } catch (error) {
    if (!run.faultOnRow) throw error;
    logger.error({ err: error, bookingId, invoiceId: named.invoiceId }, "Linked the invoice an officer named, but could not take up its payments; its row already shows another fault (ALP-1198)");
  }
}

/**
 * Money already on a named card invoice that is not this booking's own card
 * payment, by its reference: a bank transfer the member made, or a payment
 * someone typed in. The app counts it as the card money it stands in for, so
 * the invoice is not paid twice. Its amount is stored on the row in the link's
 * own save, where no later failure or Retry replaces it.
 */
export function unmatchedCashOnNamedInvoice(named: NamedBookingInvoice, cashOnInvoiceCents: number, matched: XeroPayment | null, bookingId: string): { unmatchedCashOnNamedInvoiceCents?: number } {
  const unmatchedCashOnNamedInvoiceCents = cashOnInvoiceCents - (providerAmountToCents(matched?.amount) ?? 0);
  if (unmatchedCashOnNamedInvoiceCents <= 0) return {};
  logger.warn({ bookingId, invoiceId: named.invoiceId, unmatchedCashOnNamedInvoiceCents }, "The invoice an officer named already held money the app could not match to the booking's card payment; it is counted as that payment (ALP-1198)");
  return { unmatchedCashOnNamedInvoiceCents };
}

/**
 * The lines the claimed operation sent, from its stored request (#4525), or
 * null where it stored none. A read failure is null too: the manifest waits.
 */
export async function readStoredPrimaryInvoiceLines(syncOperationId: string): Promise<{ storedLines: LineItem[] | null; storedLineAmountTypes: string | null }> {
  try {
    const operation = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperationId }, select: { requestPayload: true } });
    return storedInvoiceRequestLines(operation?.requestPayload);
  } catch (error) {
    logger.error({ err: error, syncOperationId }, "Could not read the stored primary invoice lines");
    return { storedLines: null, storedLineAmountTypes: null };
  }
}

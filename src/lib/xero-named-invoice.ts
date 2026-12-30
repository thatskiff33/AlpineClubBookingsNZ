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
 *
 * ALP-1294: THE APP NAMES THE INVOICES IT MAKES THE SAME WAY, as soon as Xero
 * answers ({@link nameMadeInvoiceOnRow}). The link's save waits for `lock(1)`,
 * so it can fail after the invoice is there; by the time of a Retry Xero may
 * have forgotten the request, and a second send would make a second invoice.
 * A row that names its invoice reads it instead. The link's save clears the
 * app's own mark: from then on the payment says which invoice is the booking's.
 */
import { BookingStatus, type Prisma } from "@prisma/client";
import type { Invoice, LineItem, XeroClient } from "xero-node";

import { clubFormatValues } from "@/lib/club-format-server";
import { getClubFormat } from "@/lib/club-format-settings";
import logger from "@/lib/logger";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { prisma } from "@/lib/prisma";
import { callXeroApi } from "@/lib/xero-api-client";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { cancelledInvoiceStatus } from "@/lib/xero-cancelled-invoice-status";
import { readXeroInvoice } from "@/lib/xero-invoice-balance";
import { asRecord, storedInvoiceRequestLines } from "@/lib/xero-json";
import { buildXeroInvoiceUrl, stripXeroOrgShortCode } from "@/lib/xero-links";
import { invoiceLineItemsTotalCents } from "@/lib/xero-modification-line-items";
import { existingPrimaryInvoiceStripePayment } from "@/lib/xero-primary-invoice-fee-gap";
import { markedEditsAtBuild, PAYMENTS_BEFORE_LINK_KEY, type PrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-fee-at-link";
import { readPrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-gap-anchors";
import { raisePrimaryInvoiceReviewTask, type CardPaymentWrite, type ReviewTaskTransaction } from "@/lib/xero-primary-invoice-review-task";
import { sanitizeForJson, upsertXeroObjectLink } from "@/lib/xero-sync";
import { VOIDED_INVOICE_RETRY_STEP } from "@/lib/xero-unanswered-exit";
import { BookingInvoiceNotRecordedError } from "@/lib/xero-unrecorded-booking-invoice";

/** Who wrote an invoice's id on its row: an officer who found it, or the app as Xero answered. */
export type InvoiceNamedBy = "officer" | "app";

/** On the row's stored request once its invoice is named. The row's own object fields say which. */
const NAMED_BY_KEYS = { officer: "invoiceNamedByOfficer", app: "invoiceNamedByApp" } as const satisfies Record<InvoiceNamedBy, string>;

/** What a row that names its invoice holds: written by an officer's Resolve, and by the app itself. */
export function rowNamingInvoice(requestPayload: unknown, invoice: { invoiceId: string; invoiceNumber: string | null }, by: InvoiceNamedBy) {
  return {
    xeroObjectType: "INVOICE",
    xeroObjectId: invoice.invoiceId,
    xeroObjectNumber: invoice.invoiceNumber,
    xeroObjectUrl: stripXeroOrgShortCode(buildXeroInvoiceUrl(invoice.invoiceId)),
    requestPayload: sanitizeForJson({ ...(asRecord(requestPayload) ?? {}), [NAMED_BY_KEYS[by]]: true }),
  };
}

/** A stored request without the marks, of these writers, that its row names an invoice. */
export function requestWithoutInvoiceMark(requestPayload: unknown, by: readonly InvoiceNamedBy[]): Record<string, unknown> {
  const request = { ...asRecord(requestPayload) };
  for (const who of by) delete request[NAMED_BY_KEYS[who]];
  return request;
}

/** Who named this row's invoice, where no run has finished it yet; else null. */
function invoiceNamedBy(row: { status: string; xeroObjectId: string | null; requestPayload: unknown }): InvoiceNamedBy | null {
  if (row.xeroObjectId === null || row.status === "SUCCEEDED" || row.status === "CANCELLED") return null;
  const request = asRecord(row.requestPayload);
  if (request?.[NAMED_BY_KEYS.officer] === true) return "officer";
  return request?.[NAMED_BY_KEYS.app] === true ? "app" : null;
}

/** Whether this row names its invoice, which a run has still to finish. */
export function namesItsInvoice(row: { status: string; xeroObjectId: string | null; requestPayload: unknown }): row is typeof row & { xeroObjectId: string } {
  return invoiceNamedBy(row) !== null;
}

/** How often the write of a made invoice's id is tried before its run stops. */
const NAME_INVOICE_ATTEMPTS = 3;

/**
 * ALP-1294: writes the invoice Xero has just made on its row, before anything
 * else happens to it. One guarded update and no advisory key, so it waits for no
 * cancel (`INV-LOCK-001`). It lands whoever holds the row now, a later run too:
 * the invoice is there, and that is what the row must say. It never replaces
 * another invoice or a finished outcome. Where it cannot be written the run stops,
 * and its row waits for an officer ({@link BookingInvoiceNotRecordedError}).
 */
export async function nameMadeInvoiceOnRow(operationId: string, invoice: Pick<Invoice, "invoiceNumber"> & { invoiceID: string }): Promise<void> {
  const made = { invoiceId: invoice.invoiceID, invoiceNumber: invoice.invoiceNumber ?? null };
  let cause: unknown;
  for (let attempt = 1; attempt <= NAME_INVOICE_ATTEMPTS; attempt += 1) {
    try {
      const row = await prisma.xeroSyncOperation.findUnique({ where: { id: operationId }, select: { requestPayload: true, updatedAt: true } });
      if (!row) break;
      const named = await prisma.xeroSyncOperation.updateMany({
        where: { id: operationId, updatedAt: row.updatedAt, status: { notIn: ["SUCCEEDED", "CANCELLED"] }, manuallyResolvedAt: null, OR: [{ xeroObjectId: null }, { xeroObjectId: made.invoiceId }] },
        data: rowNamingInvoice(row.requestPayload, made, "app"),
      });
      if (named.count === 1) return;
    } catch (error) {
      cause = error;
    }
  }
  logger.error({ err: cause, operationId, ...made }, "Xero made a booking's invoice, but its id could not be written on the operation, so the run stops before its payment and email (ALP-1294)");
  throw new BookingInvoiceNotRecordedError(made.invoiceId, made.invoiceNumber, cause === undefined ? undefined : { cause });
}

export interface NamedBookingInvoice {
  namedBy: InvoiceNamedBy;
  operationId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  /** What the request Xero never answered asked for: the invoice was checked against it. */
  askedCents: number;
  /** The edits already marked as settled against the primary invoice when that request was built; it stores them only where there were some. */
  markedModificationIdsAtBuild: readonly string[];
}

/** The invoice an officer, or the app itself, named for this booking, which the app has still to finish; null when none was. Whatever run raises the booking's invoice takes this one instead. */
export async function readNamedBookingInvoice(bookingId: string, db: Pick<Prisma.TransactionClient, "xeroSyncOperation"> = prisma): Promise<NamedBookingInvoice | null> {
  const rows = await db.xeroSyncOperation.findMany({
    where: { correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId), entityType: "INVOICE", operationType: "CREATE", manuallyResolvedAt: null, xeroObjectId: { not: null } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, status: true, xeroObjectId: true, xeroObjectNumber: true, requestPayload: true },
  });
  for (const row of rows) {
    const namedBy = invoiceNamedBy(row);
    if (!namedBy || row.xeroObjectId === null) continue;
    return { namedBy, operationId: row.id, invoiceId: row.xeroObjectId, invoiceNumber: row.xeroObjectNumber, askedCents: invoiceLineItemsTotalCents(storedInvoiceRequestLines(row.requestPayload).storedLines ?? []), markedModificationIdsAtBuild: markedEditsAtBuild(row.requestPayload) ?? [] };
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
  await prisma.xeroSyncOperation.updateMany({
    where: { id: named.operationId, xeroObjectId: named.invoiceId },
    data: { xeroObjectType: null, xeroObjectId: null, xeroObjectNumber: null, xeroObjectUrl: null, requestPayload: sanitizeForJson(requestWithoutInvoiceMark(row?.requestPayload, ["officer", "app"])) },
  });
  logger.warn({ bookingId, invoiceId: named.invoiceId, operationId: named.operationId, voided }, "The invoice named for a booking was voided or deleted in Xero before the app linked it (ALP-1198)");
  throw new Error(`Invoice ${named.invoiceNumber ?? named.invoiceId} was ${voided.toLowerCase()} in Xero after ${named.namedBy === "officer" ? "its number was given" : "the app made it"}, so the app did not link it. ${VOIDED_INVOICE_RETRY_STEP}`);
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

/** An invoice about to be linked: one that was named, or one this run made. */
export type InvoiceBeingLinked = Pick<NamedBookingInvoice, "invoiceId" | "operationId" | "askedCents"> & { namedBy: InvoiceNamedBy | null };

/**
 * Whether the invoice was linked after its booking was cancelled: found then, or
 * made by a run the cancel overtook. What the booking is worth no longer says
 * what the member owes, so no difference is billed: what is due on it is the
 * treasurer's ({@link raiseAfterCancelTask}). Decided once, when the link was
 * saved: a cancel after that saw the invoice and cleared it. Asked after the
 * link. A named one another writer linked has no record, so the booking itself
 * answers.
 */
export async function foundAfterCancel(invoice: Pick<InvoiceBeingLinked, "invoiceId" | "namedBy"> | null, booking: { id: string; status: string }, db: Pick<Prisma.TransactionClient, "xeroSyncOperation"> = prisma): Promise<boolean> {
  if (!invoice) return false;
  const stored = await readPrimaryInvoiceFeeAtLink(booking.id, invoice.invoiceId, db);
  return stored ? stored.atLink.bookingCancelledAtLink === true : invoice.namedBy !== null && booking.status === BookingStatus.CANCELLED;
}

/**
 * A booking cancelled while nobody knew of its invoice, or while the app was
 * raising it: its cancel had no invoice to clear. All of one an officer found is
 * the treasurer's; of one the app raised, only what is still due (`dueCents`),
 * and nothing where its card payment and credit pay it.
 */
async function raiseAfterCancelTask(invoice: InvoiceBeingLinked, dueCents: number, bookingId: string, createdByMemberId: string | undefined, within?: ReviewTaskTransaction, cardPaymentWrite?: CardPaymentWrite) {
  const raise = { kind: "OVERBILLED" as const, bookingId, xeroInvoiceId: invoice.invoiceId, cardPaymentWrite, createdByMemberId };
  if (invoice.namedBy === "officer") {
    const { operationId, askedCents } = invoice;
    await raisePrimaryInvoiceReviewTask({ ...raise, gapCents: -askedCents, figures: { foundInvoiceOperationId: operationId, askedCents, bookingCancelled: true }, cancelledBeforeFound: true }, within);
  } else if (dueCents > 0) {
    await raisePrimaryInvoiceReviewTask({ ...raise, gapCents: -dueCents, figures: { invoiceOperationId: invoice.operationId, stillDueCents: dueCents, bookingCancelled: true }, cancelledWhileRaised: true }, within);
  }
}

/** What the link of a booking's invoice saves beside it, in the link's own transaction. */
export interface SavedWithInvoiceLink {
  /** Kept on the row's stored request. */
  stored: { unmatchedCashOnNamedInvoiceCents?: number; [PAYMENTS_BEFORE_LINK_KEY]?: string[] };
  /** The row the app wrote this invoice on, whose mark the link clears: not always the run's own. */
  namingOperationId?: string;
  /** Raises the tasks finance needs; `atLink` is null where another run had linked this invoice already. */
  raiseTasks(tx: Prisma.TransactionClient, atLink: PrimaryInvoiceFeeAtLink | null): Promise<void>;
  /** Whether the booking was cancelled before the link; known once the link is saved. */
  foundCancelled: boolean;
}

/** The invoice as Xero has it, and what the app does with a booking's card payment on it. */
export interface CashOnLinkedInvoice {
  /** What is left due once this run's card payment and the credit it applies are on it. Asked in the link's transaction, after any cancel gave credit back. */
  stillDueCents(tx: Prisma.TransactionClient): Promise<number>;
  invoice: Pick<Invoice, "amountPaid" | "payments">;
  /** The booking is paid by card. Xero's own notices take up the money on any other booking's invoice. */
  paidByCard: boolean;
  /** The booking still holds card money, so the app counts what is on the invoice as part of it. */
  countedAsCardMoney: boolean;
  cardPaymentWrite?: CardPaymentWrite;
  /** The reference the app gives the booking's card payment. */
  cardPaymentReference: string;
}

/**
 * THE TASKS COMMIT WITH THE LINK OR NOT AT ALL. Raised after it, a task that
 * could not be written failed a row whose invoice was already linked, and that
 * row's Retry then closed it without the card payment it still owed. Now the
 * link goes with the task: the row still names its invoice, and its Retry runs
 * the whole path again, the card payment under its own key. Two tasks: the
 * invoice of a booking cancelled before the link ({@link raiseAfterCancelTask}),
 * and cash already on a named one that is not the booking's card payment
 * ({@link unmatchedCashOnNamedInvoice}).
 */
export async function savedWithInvoiceLink(
  invoice: InvoiceBeingLinked,
  booking: { id: string; status: string },
  cash: CashOnLinkedInvoice,
  createdByMemberId?: string,
): Promise<SavedWithInvoiceLink> {
  const format = await getClubFormat(); // read outside the link's transaction
  const stored = invoice.namedBy ? unmatchedCashOnNamedInvoice(invoice.invoiceId, cash, booking.id) : {};
  const saved: SavedWithInvoiceLink = {
    stored,
    ...(invoice.namedBy === "officer" ? {} : { namingOperationId: invoice.operationId }),
    foundCancelled: false,
    async raiseTasks(tx, atLink) {
      saved.foundCancelled = atLink ? atLink.bookingCancelledAtLink === true : await foundAfterCancel(invoice, booking, tx);
      if (saved.foundCancelled) await raiseAfterCancelTask(invoice, await cash.stillDueCents(tx), booking.id, createdByMemberId, { tx, format }, cash.cardPaymentWrite);
      const unmatchedCents = stored.unmatchedCashOnNamedInvoiceCents;
      if (unmatchedCents) {
        await raisePrimaryInvoiceReviewTask({
          kind: "UNMATCHED_CASH",
          bookingId: booking.id,
          xeroInvoiceId: invoice.invoiceId,
          gapCents: unmatchedCents,
          figures: { foundInvoiceOperationId: invoice.operationId, cashOnInvoiceCents: providerAmountToCents(cash.invoice.amountPaid) },
          notCountedAsCardMoney: !cash.countedAsCardMoney,
          cardPaymentWrite: cash.cardPaymentWrite,
          createdByMemberId,
        }, { tx, format });
      }
    },
  };
  return saved;
}

/**
 * After the link, before the row is closed: money the member has already paid on
 * the invoice in Xero is taken up as an inbound payment is. A failure fails the
 * row, and its Retry comes back here, through the worker's own exit for an
 * invoice already linked. Only that exit gives `foundCancelled`: the link raised
 * its own task ({@link savedWithInvoiceLink}), but one another writer saved raised
 * none. Where the row already carries a fault (`faultOnRow`: its card payment or
 * its email), that fault is what an officer must see, so a failed read here is
 * only logged; the next notice from Xero for this invoice, or an officer's sync
 * of the booking, takes the money up. Safe to run again.
 */
export async function finishNamedInvoice(
  named: NamedBookingInvoice,
  run: { bookingId: string; paymentId: string; foundCancelled?: boolean; faultOnRow?: boolean; createdByMemberId?: string },
): Promise<void> {
  const { bookingId, paymentId } = run;
  // The task first, and its failure always fails the row: nothing else would ask for it again.
  if (run.foundCancelled) {
    const dueCents = named.namedBy === "app" ? (providerAmountToCents((await readXeroInvoice(named.invoiceId)).amountDue) ?? 0) : 0;
    await raiseAfterCancelTask(named, dueCents, bookingId, run.createdByMemberId);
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
    logger.error({ err: error, bookingId, invoiceId: named.invoiceId }, "Linked the invoice named for this booking, but could not take up its payments; its row already shows another fault (ALP-1198)");
  }
}

/**
 * Money already on a named card invoice that is not this booking's own card
 * payment, by its reference: a bank transfer the member made, or a payment
 * someone typed in. The app counts it as the card money it stands in for, so
 * the invoice is not paid twice, and finance is asked once to check it, since
 * the member may have paid that much more. Where the booking holds no card money
 * any more there is nothing to count it as, and finance is asked all the same.
 * What is stored goes on the row in the link's own save, where no later failure
 * or Retry replaces it: the amount, and which payments were there, so that a
 * Retry of a failed card payment never takes one of the same amount for it.
 */
function unmatchedCashOnNamedInvoice(invoiceId: string, cash: CashOnLinkedInvoice, bookingId: string): SavedWithInvoiceLink["stored"] {
  if (!cash.paidByCard) return {};
  const cardPayment = existingPrimaryInvoiceStripePayment(cash.invoice, cash.cardPaymentReference);
  const unmatchedCashOnNamedInvoiceCents = (providerAmountToCents(cash.invoice.amountPaid) ?? 0) - (providerAmountToCents(cardPayment?.amount) ?? 0);
  if (unmatchedCashOnNamedInvoiceCents <= 0) return {};
  logger.warn({ bookingId, invoiceId, unmatchedCashOnNamedInvoiceCents, countedAsCardMoney: cash.countedAsCardMoney }, "The invoice named for this booking already held money the app could not match to the booking's card payment (ALP-1198)");
  const paymentIds = cardPayment ? [] : (cash.invoice.payments ?? []).flatMap((payment) => payment.paymentID ?? []);
  return { unmatchedCashOnNamedInvoiceCents, ...(paymentIds.length > 0 ? { [PAYMENTS_BEFORE_LINK_KEY]: paymentIds } : {}) };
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

/**
 * THE XERO INVOICE THAT PUTS A FAILED CARD REFUND'S MONEY BACK IN THE STRIPE
 * ACCOUNT (#4369, `INV-PAY-151`, owner 10 Nov 2026).
 *
 * A card refund Stripe accepted, then failed, kept the credit note raised
 * while it counted. That note says the money left the Stripe account. When
 * the treasurer pays the member by bank and closes the debt as Paid another
 * way, and that note covers some of the close, two documents are queued in
 * the close's transaction: this invoice, for the covered cents, and a
 * bank-transfer refund credit note for the whole close.
 *
 * The invoice is an ACCREC charge coded like the credit note it undoes
 * (`hutFeeRefunds`, GST inclusive), paid in full into `stripeBankAccount`,
 * never emailed and never allocated, and never written onto
 * `Payment.xeroInvoiceId`. It is dated the club day of the close. A Xero
 * lock date on or after that day moves the invoice and its payment to the
 * next open day; the reference keeps the close day.
 *
 * The app never raises a voided or deleted one again. The worker does not
 * create another when the link is inactive, and the enqueue will not insert a
 * second row for the same close. An officer who made another in Xero records
 * its number on the row (`xero-resolve-reversal-invoice.ts`).
 *
 * No provider call runs in the close's transaction. This worker runs after
 * the outbox claim, the same claim every other queue type uses.
 */
import { Invoice, type LineItem } from "xero-node";
import { storedShortBookingId } from "@/lib/booking-reference";
import type { Prisma } from "@prisma/client";
import { addCalendarDays, isCalendarDate, requireCalendarDate } from "@/lib/club-time";
import { formatDateOnly } from "@/lib/date-only";
import logger from "@/lib/logger";
import { bookingOwner } from "@/lib/booking-owner";
import { hutFeeRefundLine, hutFeeRefundLineCodedAs } from "@/lib/xero-hut-fee-line-codes";
import { resolveXeroTaxRendering } from "@/lib/xero-tax-anchors";
import type { XeroTaxRendering } from "@/lib/xero-tax-rendering";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import {
  buildXeroIdempotencyKey,
  completeXeroSyncOperation,
  failXeroSyncOperation,
  startXeroSyncOperation,
} from "@/lib/xero-sync";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { getResolvedAccountMapping } from "@/lib/xero-mappings";
import { retryXeroWriteWithContactRepair } from "@/lib/xero-contacts";
import {
  findOrCreateXeroContactForInvoicedParty,
  invoicedPartyContactRepair,
} from "@/lib/organisation-xero-contacts";
import { createXeroPaymentForInvoice } from "@/lib/xero-invoice-payments";
import { getXeroErrorBodyMessage } from "@/lib/xero-error-shape";
import { NO_LIVE_REVERSAL_ADVICE, REPLACE_REVERSAL_LABEL } from "@/lib/xero-resolve-reversal-copy";
import { getEffectiveXeroLockDate, getXeroLockDates } from "@/lib/xero-organisation";
import { firstOpenXeroDocumentDate } from "@/lib/xero-period-lock-guard";
import { asArray, asRecord, readString } from "@/lib/xero-json";
import { parseRefundMethod } from "@/lib/xero-refund-method";
import {
  CARD_REFUND_REVERSAL_INVOICE_ROLE,
  CARD_REFUND_REVERSAL_PAYMENT_ROLE,
  failedReversalResponse,
  reversalLinkOfClose,
  reversalLinksOfCloseWhere,
  reversalRecordedByHand,
  XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE,
} from "@/lib/xero-card-refund-reversal-outbox";
import { readQueuedOutboxPayload } from "@/lib/xero-operation-outbox-payload";
import { recordCreatedReversalInvoice, ReversalInvoiceNotRecordedError } from "@/lib/xero-reversal-invoice-record";
import { nameReversalInvoice, RETRY_MAKES_NO_SECOND_INVOICE, ReversalInvoiceRecordFailedError } from "@/lib/xero-unrecorded-reversal-invoice";
import { recordFailedLaterRefundReversalManifest } from "@/lib/member-money/doors";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";

export {
  CARD_REFUND_REVERSAL_INVOICE_ROLE,
  CARD_REFUND_REVERSAL_PAYMENT_ROLE,
  XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE,
};

export function cardRefundReversalDescription(bookingId: string): string {
  return `Failed card refund's money returned to the Stripe account — booking ${storedShortBookingId(bookingId)}`;
}

/** The close day stays here even when the invoice is dated the next open day. */
export function cardRefundReversalReference(bookingId: string, closedOn: string): string {
  return `Failed card refund back in Stripe, booking ${storedShortBookingId(bookingId)}, closed ${closedOn}`;
}

export function cardRefundReversalInvoiceKey(paymentId: string, closeTaskId: string): string {
  return buildXeroIdempotencyKey("payment", paymentId, "card-refund-reversal", closeTaskId);
}

function cardRefundReversalPaymentKey(paymentId: string, closeTaskId: string): string {
  return buildXeroIdempotencyKey("payment", paymentId, "card-refund-reversal-payment", closeTaskId);
}

/** Xero refused the date because the period is locked. The message is the refusal; the status alone is not. */
export function isXeroLockDateRefusal(error: unknown): boolean {
  const text = `${error instanceof Error ? error.message : ""} ${getXeroErrorBodyMessage(error) ?? ""}`.toLowerCase();
  return /lock date|period lock|locked period|period is locked|end of year lock/.test(text);
}

/**
 * Queue the reversal for one close, once. A row already keyed on the close —
 * sent, failed, or voided — is the row; a voided invoice is not raised again.
 */
export async function enqueueCardRefundReversalInvoiceOperation(params: {
  paymentId: string;
  bookingId: string;
  closeTaskId: string;
  amountCents: number;
  /** The club day of the close (`YYYY-MM-DD`). */
  closedOn: string;
  createdByMemberId?: string | null;
  store: Prisma.TransactionClient;
}): Promise<{ queueOperationId: string | null; message: string }> {
  const db = params.store;
  if (!Number.isInteger(params.amountCents) || params.amountCents <= 0) {
    return { queueOperationId: null, message: "Nothing was covered, so no Stripe reversal invoice is needed." };
  }
  const key = cardRefundReversalInvoiceKey(params.paymentId, params.closeTaskId);
  const existing = await db.xeroSyncOperation.findFirst({
    where: { idempotencyKey: key, localModel: "Payment", localId: params.paymentId },
    select: { id: true },
  });
  if (existing) {
    return { queueOperationId: existing.id, message: "The Stripe reversal invoice for this close is already queued or sent." };
  }
  const voided = await db.xeroObjectLink.findFirst({
    where: { ...reversalLinksOfCloseWhere(params.paymentId, params.closeTaskId, CARD_REFUND_REVERSAL_INVOICE_ROLE), active: false },
    select: { id: true },
  });
  if (voided) {
    return {
      queueOperationId: null,
      message: "This close's Stripe reversal invoice was voided in Xero, so it is not raised again.",
    };
  }
  const operation = await startXeroSyncOperation({
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: params.paymentId,
    status: "PENDING",
    idempotencyKey: key,
    correlationKey: key,
    requestPayload: {
      queueType: XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE,
      bookingId: params.bookingId,
      paymentId: params.paymentId,
      closeTaskId: params.closeTaskId,
      amountCents: params.amountCents,
      closedOn: params.closedOn,
    },
    createdByMemberId: params.createdByMemberId ?? null,
    store: db,
  });
  return { queueOperationId: operation.id, message: "Stripe reversal invoice queued for background processing." };
}

type ReversalProviders = {
  getAuthenticatedXeroClient: typeof getAuthenticatedXeroClient;
  callXeroApi: typeof callXeroApi;
  findOrCreateXeroContactForInvoicedParty: typeof findOrCreateXeroContactForInvoicedParty;
  createXeroPaymentForInvoice: typeof createXeroPaymentForInvoice;
  getResolvedAccountMapping: typeof getResolvedAccountMapping;
  getXeroLockDates: typeof getXeroLockDates;
  retryXeroWriteWithContactRepair: typeof retryXeroWriteWithContactRepair;
};

const PROVIDERS: ReversalProviders = {
  getAuthenticatedXeroClient,
  callXeroApi,
  findOrCreateXeroContactForInvoicedParty,
  createXeroPaymentForInvoice,
  getResolvedAccountMapping,
  getXeroLockDates,
  retryXeroWriteWithContactRepair,
};

/**
 * #5235 review (money, `INV-PAY-151`): the item and account code of the
 * payment's latest card refund note still live in Xero, as its line was sent
 * (the create operation's recorded request), or null when there is none to
 * read. A note with no recorded method is a card note: every note on a card
 * payment was one before a method was recorded. Notes are per payment, so the
 * latest stands for the failed refunds this reversal answers.
 */
async function readCardRefundNoteLineCodes(
  paymentId: string,
): Promise<Pick<LineItem, "itemCode" | "accountCode"> | null> {
  const { prisma } = await import("@/lib/prisma");
  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", role: "REFUND_CREDIT_NOTE", active: true },
    select: { xeroObjectId: true },
  });
  if (links.length === 0) return null;
  const operations = await prisma.xeroSyncOperation.findMany({
    where: {
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: paymentId,
      status: "SUCCEEDED",
      xeroObjectId: { in: links.map((link) => link.xeroObjectId) },
    },
    orderBy: { createdAt: "desc" },
    select: { requestPayload: true },
  });
  for (const operation of operations) {
    const payload = asRecord(operation.requestPayload);
    const method = parseRefundMethod(payload?.refundMethod);
    if (method && method !== "card") continue;
    const line = asRecord(asArray(asRecord(asArray(payload?.creditNotes)[0])?.lineItems)[0]);
    const itemCode = readString(line?.itemCode) ?? undefined;
    const accountCode = readString(line?.accountCode) ?? undefined;
    if (itemCode || accountCode) return { ...(itemCode ? { itemCode } : {}), ...(accountCode ? { accountCode } : {}) };
  }
  return null;
}

async function chooseDocumentDate(
  closedOn: string,
  providers: ReversalProviders,
): Promise<{ date: string; redated: boolean; lockKnown: boolean }> {
  try {
    const lock = getEffectiveXeroLockDate(await providers.getXeroLockDates());
    const chosen = firstOpenXeroDocumentDate(closedOn, lock ? formatDateOnly(lock) : null);
    return { ...chosen, lockKnown: true };
  } catch (error) {
    logger.warn({ err: error, closedOn }, "Could not read the Xero lock date for a failed-card-refund reversal; the close day will be tried");
    return { date: closedOn, redated: false, lockKnown: false };
  }
}

/**
 * What a run that lost to another reversal leaves on its row. Where every one on
 * record was cancelled in Xero, the invoice Xero gave this run may be the live
 * one, and a Retry would finish the job without it (ALP-1160). What to do comes
 * first, as the panel shows only a message's start, and the id is not last: cut
 * short, it can read as a phone number and hide it all. Never "voided": it
 * would say Xero refused the job.
 */
const LOST_TO_ANOTHER_REVERSAL_MESSAGES: Partial<Record<ReversalInvoiceNotRecordedError["outcome"], (invoiceId: string) => string>> = {
  "another-invoice": () => `This refund's reversal invoice is already on record. Press Retry to finish this job: ${RETRY_MAKES_NO_SECOND_INVOICE}`,
  "voided-invoice": (invoiceId) =>
    `Press "${REPLACE_REVERSAL_LABEL}" and give the number of the reversal invoice that is live in Xero. Only if none is live, press Retry to finish this job: ${RETRY_MAKES_NO_SECOND_INVOICE} Xero has made another ${nameReversalInvoice(invoiceId)} that the app has not recorded, and the one on record is no longer live there. If two are live, record the one you are keeping, then take the other out of Xero: only one may stay live for one refund. ${NO_LIVE_REVERSAL_ADVICE}`,
};

/** A run whose row was no longer its own to end, an officer's answer among the reasons: it wrote no outcome, and the outbox counts it as skipped (ALP-1160). */
export const REVERSAL_RUN_STOOD_DOWN = "stood-down";

/**
 * Send one reversal. The outbox has already claimed the row. Xero is called
 * here, outside any transaction. An invoice link, active or not, is not
 * created again; a voided one is left voided. Answers the invoice's Xero id,
 * null when it was voided, or `REVERSAL_RUN_STOOD_DOWN`.
 */
export async function createXeroCardRefundReversalInvoice(
  params: { syncOperation: XeroOperationClaim; createdByMemberId?: string },
  providers: ReversalProviders = PROVIDERS,
): Promise<string | null> {
  const { prisma } = await import("@/lib/prisma");
  const { syncOperation } = params;
  const row = await prisma.xeroSyncOperation.findUnique({
    where: { id: syncOperation.id },
    select: { requestPayload: true },
  });
  const queued = readQueuedOutboxPayload(row?.requestPayload);
  if (!queued || queued.queueType !== XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE) {
    throw new Error(`Card-refund reversal operation ${syncOperation.id} has no readable queued payload`);
  }
  const { bookingId, paymentId, closeTaskId, amountCents, closedOn } = queued;
  const reference = cardRefundReversalReference(bookingId, closedOn);

  /** Its invoice is on record and voided in Xero: nothing is raised again, or paid. */
  const endVoided = async () => {
    const written = await completeXeroSyncOperation(syncOperation, {
      status: "SUCCEEDED",
      responsePayload: {
        skipped: true,
        reason: "The Stripe reversal invoice was voided or deleted in Xero, so it is not raised again.",
        closeTaskId,
      },
    }, { keepResolvedByHand: true });
    return written === null ? REVERSAL_RUN_STOOD_DOWN : null;
  };

  try {
    const { reversalVoidedBeforeReceipt } = await import("@/lib/xero-reversal-invoice-reread");
    const invoiceLink = await reversalLinkOfClose(prisma, queued, CARD_REFUND_REVERSAL_INVOICE_ROLE);
    if (invoiceLink && !invoiceLink.active) {
      // Xero's own notice, or a run that stopped, may have retired it before the officers were told.
      await reversalVoidedBeforeReceipt(syncOperation.id, queued);
      return await endVoided();
    }

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { member: true, organisation: { select: { name: true, email: true } } },
    });
    if (!booking) throw new Error(`Booking not found: ${bookingId}`);

    let invoiceId = invoiceLink?.xeroObjectId ?? null;
    let invoiceNumber = invoiceLink?.xeroObjectNumber ?? null;
    let invoiceBody: unknown = null;
    // What this run built and sent: its line and the tax rendering it was built under (#4632).
    let sent: { lines: LineItem[]; taxRendering: XeroTaxRendering } | null = null;
    const storedDate = asRecord(invoiceLink?.metadata)?.documentDate;
    // A real day, not just the shape: this worker writes `documentDate` from a
    // real day, so a stored non-day is corruption and falls back to choosing the
    // date afresh rather than sending Xero a date it would refuse.
    let dated =
      isCalendarDate(storedDate)
        ? { date: storedDate, redated: storedDate !== closedOn, lockKnown: true }
        : await chooseDocumentDate(closedOn, providers);

    if (!invoiceId) {
      const { xero, tenantId } = await providers.getAuthenticatedXeroClient();
      const { callXeroApi } = providers;
      const contactId = await providers.findOrCreateXeroContactForInvoicedParty(booking, {
        createdByMemberId: params.createdByMemberId,
      });
      // #4632: the reversal undoes a note raised under the booking's treatment, so it carries the same one.
      const taxRendering = await resolveXeroTaxRendering({ kind: "booking", bookingId });
      // #5235 review: and the coding that note was sent with, so a Hut Fee
      // Refunds mapping changed since (revenue to expense) does not leave the
      // note's account credited and another account charged. Only a payment
      // with no readable card note falls back to today's mapping.
      const description = cardRefundReversalDescription(bookingId);
      const noteCodes = await readCardRefundNoteLineCodes(paymentId);
      const line: LineItem = noteCodes
        ? hutFeeRefundLineCodedAs(description, amountCents, noteCodes, taxRendering)
        : hutFeeRefundLine(description, amountCents, await providers.getResolvedAccountMapping("hutFeeRefunds"), taxRendering);
      const buildInvoice = (resolvedContactId: string, documentDate: string): Invoice => ({
        type: Invoice.TypeEnum.ACCREC,
        contact: { contactID: resolvedContactId },
        lineItems: [line],
        date: documentDate,
        dueDate: documentDate,
        reference,
        status: Invoice.StatusEnum.AUTHORISED,
        lineAmountTypes: taxRendering.lineAmountTypes,
      });
      const send = (documentDate: string) =>
        providers.retryXeroWriteWithContactRepair({
          memberId: bookingOwner(booking).memberId,
          currentContactId: contactId,
          repairContactLink: invoicedPartyContactRepair(booking),
          workflow: "createXeroCardRefundReversalInvoice",
          operationId: syncOperation.id,
          buildRequestPayload: (resolvedContactId: string) => ({
            ...(asRecord(row?.requestPayload) ?? {}),
            invoices: [buildInvoice(resolvedContactId, documentDate)],
          }),
          run: ({ contactId: resolvedContactId }) =>
            callXeroApi(
              () =>
                xero.accountingApi.createInvoices(
                  tenantId,
                  { invoices: [buildInvoice(resolvedContactId, documentDate)] },
                  undefined,
                  undefined,
                  cardRefundReversalInvoiceKey(paymentId, closeTaskId),
                ),
              {
                operation: "createInvoices",
                resourceType: "INVOICE",
                workflow: "createXeroCardRefundReversalInvoice",
                context: `createInvoices(card refund reversal ${closeTaskId})`,
              },
            ),
        });
      let response;
      try {
        response = await send(dated.date);
      } catch (error) {
        if (dated.lockKnown || dated.redated || !isXeroLockDateRefusal(error)) throw error;
        dated = { date: addCalendarDays(requireCalendarDate(dated.date), 1), redated: true, lockKnown: false };
        response = await send(dated.date);
      }
      const created = response.body.invoices?.[0];
      if (!created?.invoiceID) throw new Error("Failed to create the failed-card-refund reversal invoice");
      invoiceId = created.invoiceID;
      invoiceNumber = created.invoiceNumber ?? null;
      invoiceBody = response.body;
      sent = { lines: [line], taxRendering };
      // Linked before its receipt, and only while no officer has resolved this row (`INV-INT-054`).
      await recordCreatedReversalInvoice({
        claim: syncOperation,
        reversal: queued,
        invoiceId,
        invoiceNumber,
        documentDate: dated.date,
        requestPayload: { ...(asRecord(row?.requestPayload) ?? {}), invoices: [buildInvoice(contactId, dated.date)] },
      });
    }

    // The officers have the row now, and the receipt of an invoice they made: a run left over pays nothing and writes nothing (`INV-INT-055`).
    if (await reversalRecordedByHand(prisma, queued)) {
      logger.warn({ operationId: syncOperation.id, paymentId, closeTaskId, invoiceId }, "An officer recorded this failed card refund's reversal invoice while a run was out; the run stops (ALP-1160)");
      return REVERSAL_RUN_STOOD_DOWN;
    }

    let paymentRecordId: string | null = null;
    let paymentError: unknown = null;
    if (!(await reversalLinkOfClose(prisma, queued, CARD_REFUND_REVERSAL_PAYMENT_ROLE))) {
      // Read every time, a Retry's too. One that cannot be read goes on: Xero refuses a receipt on a voided invoice, and Retry reads again.
      if (await reversalVoidedBeforeReceipt(syncOperation.id, queued)) return await endVoided();
      try {
        paymentRecordId = await providers.createXeroPaymentForInvoice({
          localModel: "Payment",
          localId: paymentId,
          invoiceId: invoiceId!,
          amountCents,
          idempotencyKey: cardRefundReversalPaymentKey(paymentId, closeTaskId),
          reference,
          role: CARD_REFUND_REVERSAL_PAYMENT_ROLE,
          createdByMemberId: params.createdByMemberId,
          metadata: { closeTaskId, amountCents, bookingId, invoiceId },
          date: dated.date,
        });
      } catch (error) {
        paymentError = error;
        logger.warn(
          { err: error, paymentId, closeTaskId, invoiceId },
          "Raised the failed-card-refund reversal invoice but could not record its Stripe receipt",
        );
      }
    }

    // A receipt that failed says nothing over an officer's answer: they are told of it, unless they recorded another invoice.
    // One that landed is written there, and warns them (`successAfterResolutionAlert`), unless they recorded another: Xero takes no
    // void of an invoice with a payment on it, so they removed this one first, and the row keeps theirs. Decided inside the write.
    const written = await completeXeroSyncOperation(syncOperation, {
      status: paymentError ? "PARTIAL" : "SUCCEEDED",
      responsePayload: {
        invoice: invoiceBody,
        paymentId: paymentRecordId,
        paymentError,
        documentDate: dated.date,
        closedOn,
        redated: dated.redated,
      },
      xeroObjectType: "INVOICE",
      xeroObjectId: invoiceId,
      xeroObjectNumber: invoiceNumber,
      xeroObjectUrl: buildXeroInvoiceUrl(invoiceId!),
    }, paymentError ? { keepResolvedByHand: true, replacedByHand: (tx) => reversalRecordedByHand(tx, queued) } : { replacedByHand: (tx) => reversalRecordedByHand(tx, queued) });
    if (written === null && (await reversalRecordedByHand(prisma, queued))) {
      logger.warn({ operationId: syncOperation.id, paymentId, closeTaskId, invoiceId, paymentRecordId }, "An officer recorded this failed card refund's reversal invoice while a run's receipt was out; the row keeps theirs (ALP-1160)");
      return REVERSAL_RUN_STOOD_DOWN;
    }
    // #4525 (M13): the reversal's export manifest, in its own transaction; never throws.
    await recordFailedLaterRefundReversalManifest({
      paymentId,
      bookingId,
      closeTaskId,
      invoiceId: invoiceId!,
      legacyKey: cardRefundReversalInvoiceKey(paymentId, closeTaskId),
      source: sent ? { kind: "BUILT", ...sent } : { kind: "REPLAY", operationId: syncOperation.id },
    });
    return written === null ? REVERSAL_RUN_STOOD_DOWN : invoiceId;
  } catch (error) {
    // On record without this run, or answered by an officer: only a row nobody
    // resolved, whose close has another reversal, is left for this run to end.
    const notRecorded = error instanceof ReversalInvoiceNotRecordedError ? error : null;
    if (notRecorded && !notRecorded.closeHasAnother) throw error;
    try {
      await failXeroSyncOperation(syncOperation, error, failedReversalResponse(error), {
        keepResolvedByHand: true,
        lastErrorMessage: notRecorded ? LOST_TO_ANOTHER_REVERSAL_MESSAGES[notRecorded.outcome]?.(notRecorded.invoiceId) : undefined,
      });
    } catch (failError) {
      // The outbox writes what it is thrown: this error's code and invoice, not this failure's, which would erase them and open Retry again.
      // Any other keeps the failure: the outbox skips a run that lost to another reversal, and its row would stay RUNNING.
      if (!(error instanceof ReversalInvoiceRecordFailedError)) throw failError;
      logger.error({ err: failError, operationId: syncOperation.id, invoiceId: error.invoiceId }, "Could not fail the operation of a reversal invoice the app did not record; the outbox writes it instead (ALP-1102)");
    }
    throw error;
  }
}

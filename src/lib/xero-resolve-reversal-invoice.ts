/**
 * ALP-1102 (`INV-INT-054`, `INV-PAY-151`): "RESOLVE BY HAND" ON A FAILED CARD
 * REFUND'S REVERSAL INVOICE ASKS WHETHER THE INVOICE WAS MADE.
 *
 * The failed refund's credit note stops covering the payment's other refunds
 * only once its reversal is linked. "Resolved" alone does not say whether an
 * officer made that invoice in Xero, so one of two answers is needed:
 *
 * - ITS NUMBER. Read from Xero outside any transaction (live, a sales invoice
 *   for the member's contact and exactly the reversed cents, in the refund's
 *   currency), then linked as
 *   the worker links its own, so every reader of cover counts it. The refunds
 *   that credit note was covering then have none. Any of that money refunded
 *   under a voided note is asked about in the same transaction
 *   (`askAgainForReturnedMoney`), never raised by itself.
 * - NONE WAS MADE. The credit note still stands in Xero and goes on counting,
 *   so nothing is raised beside it.
 *
 * A row resolved before this was asked says neither. It stays on the active
 * failure list and is answered here too, keeping its first mark and reason.
 * "None" can be followed by a number, if the invoice turns up.
 *
 * A NUMBER CAN BE REPLACED only once every invoice on record for the close was
 * voided or deleted in Xero, by the status the app last read (ALP-1160). The
 * officer who made it again gives the new number, on a finished row too, since
 * the app may have made the voided one. A finished row keeps its status, its
 * invoice and its mark: only the link and the audit entry say it.
 *
 * A row may name an invoice Xero made that the app could not record
 * (`namedReversalInvoiceId`). Its own number is an answer as any other. "None",
 * or any other number, would leave that invoice standing uncounted, so it is
 * taken only once Xero shows it voided or deleted, or while it is on record as
 * another failed refund's reversal, where it is rightly live.
 */
import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { offeredHandMadeNoteNumber, RESOLVE_NOTE_NOT_ASKED_MESSAGE } from "@/lib/bank-refund-void-follow-up-copy";
import { readPaymentHandMadeNoteExpectation, RESOLVED_OPERATION_LINK_KEY } from "@/lib/bank-refund-void-answer";
import { askAgainForReturnedMoney } from "@/lib/card-refund-void-settle";
import type { ClubFormat } from "@/lib/club-format";
import { clubFormatValues } from "@/lib/club-format-server";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import logger from "@/lib/logger";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import {
  cardRefundReversalInvoiceLink,
  isRecordedReversalInvoice,
  namedReversalInvoiceId,
  readCardRefundReversalInvoicePayload,
  readReversalStandingByClose,
  responsePayloadStating,
  REVERSAL_RECORDED_BY_HAND_KEY,
  saysNoReversalInvoiceWasMade,
  XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE,
  type CloseReversalStanding,
  type QueuedCardRefundReversalInvoiceOutboxPayload,
} from "@/lib/xero-card-refund-reversal-outbox";
import { cancelledInvoiceStatus } from "@/lib/xero-cancelled-invoice-status";
import { HAND_MADE_DOCUMENT_READ, xeroReadFailureMessage } from "@/lib/xero-hand-made-document";
import { handMadeInvoiceUsedElsewhere, verifyHandMadeInvoice, type VerifiedHandMadeInvoice } from "@/lib/xero-hand-made-invoice";
import { buildXeroInvoiceUrl, stripXeroOrgShortCode } from "@/lib/xero-links";
import { XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { findRetryRunningOrSince, resolvePrecheckRefusal } from "@/lib/xero-operation-resolve-guards";
import { readRefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";
import { auditResolveAnswer, refusalOfResolveError, refusedAnswer, type ResolveAnswer, type ResolveAnswerInput, type ResolveAudit } from "@/lib/xero-resolve-answer";
import {
  REPLACE_REVERSAL_NONE_REFUSED_MESSAGE,
  RESOLVE_REVERSAL_ALREADY_SAID_NONE_MESSAGE,
  RESOLVE_REVERSAL_ANSWER_REQUIRED_MESSAGE,
  RESOLVE_REVERSAL_BUSY_MESSAGE,
  RESOLVE_REVERSAL_CHANGED_MESSAGE,
  RESOLVE_REVERSAL_NAMED_INVOICE_LIVE_MESSAGE,
  RESOLVE_REVERSAL_NOT_ASKED_MESSAGE,
  RESOLVE_REVERSAL_ONE_ANSWER_MESSAGE,
  RESOLVE_REVERSAL_SAID_NONE_MESSAGE,
  RESOLVE_REVERSAL_STALE_MESSAGE,
  namedReversalInvoiceUnreadMessage,
  reversalInvoiceForAnotherRefundMessage,
  reversalInvoiceOnRecordMessage,
  reversalInvoiceRecordedMessage,
  reversalInvoiceUsedElsewhereMessage,
} from "@/lib/xero-resolve-reversal-copy";
import { rereadTellingOfficers, reversalVoidedBeforeReceipt } from "@/lib/xero-reversal-invoice-reread";
import { upsertXeroObjectLink } from "@/lib/xero-sync";

type ReversalPayload = QueuedCardRefundReversalInvoiceOutboxPayload;

type ReversalRow = { queueType: string | null; status: string; requestPayload: unknown };

const ANSWERABLE_STATUSES = ["FAILED", "PARTIAL", "SUCCEEDED"];

/** What a reversal row's own fields ask for; null for any other row, one queued, running or cancelled, or one whose payload cannot be read. */
export function readReversalToResolve(row: ReversalRow): ReversalPayload | null {
  if (row.queueType !== XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE || !ANSWERABLE_STATUSES.includes(row.status)) return null;
  return readCardRefundReversalInvoicePayload(row.requestPayload);
}

/**
 * THE RULE, read for the prompt, for the request and again under the locks:
 * what may be said of a row's reversal, given what its close has on record.
 * "first": its number, or that none was made; never of a finished row.
 * "replacement": the number of the one made since, every one on record being
 * voided or deleted. Null: nothing, as a live one stands or the row is finished.
 */
function reversalAsk(row: Pick<ReversalRow, "status">, onRecord: CloseReversalStanding | undefined): "first" | "replacement" | null {
  if (onRecord) return onRecord.live ? null : "replacement";
  return row.status === "SUCCEEDED" ? null : "first";
}

/** What the Xero operations list says of a row: whether its reversal invoice, or that one's replacement, is asked for, for how much, and what was said. */
export interface ResolveReversalPrompt {
  resolveReversalInvoiceAmountCents: number | null;
  /** Set once every reversal invoice on record was voided or deleted in Xero. */
  replaceReversalInvoiceAmountCents: number | null;
  reversalSaidNoneMade: boolean;
  /**
   * The live reversal invoice's number, where the row's own invoice is a voided or deleted one it stands in place of,
   * or the row finished naming none, as its invoice was voided before the receipt.
   */
  reversalReplacedByInvoiceNumber: string | null;
}

const NO_REVERSAL_PROMPT: ResolveReversalPrompt = { resolveReversalInvoiceAmountCents: null, replaceReversalInvoiceAmountCents: null, reversalSaidNoneMade: false, reversalReplacedByInvoiceNumber: null };

/** The prompt for each of a page of rows. One read, and none when the page has no reversal. */
export async function readResolveReversalPrompts(
  rows: ReadonlyArray<ReversalRow & { id: string; manuallyResolvedAt: Date | null; responsePayload: unknown; xeroObjectId: string | null }>,
): Promise<(rowId: string) => ResolveReversalPrompt> {
  const asking = rows.flatMap((row) => {
    const reversal = readReversalToResolve(row);
    return reversal ? [{ row, reversal }] : [];
  });
  if (asking.length === 0) return () => NO_REVERSAL_PROMPT;
  const standings = await readReversalStandingByClose(prisma, { in: asking.map(({ reversal }) => reversal.paymentId) });
  const prompts = new Map(
    asking.map(({ row, reversal }): [string, ResolveReversalPrompt] => {
      const onRecord = standings.get(reversal.closeTaskId);
      const ask = reversalAsk(row, onRecord);
      if (ask === "replacement") return [row.id, { ...NO_REVERSAL_PROMPT, replaceReversalInvoiceAmountCents: reversal.amountCents }];
      const replaced = onRecord?.live && (row.xeroObjectId === null ? row.status === "SUCCEEDED" && onRecord.inPlaceOf.length > 0 : onRecord.inPlaceOf.includes(row.xeroObjectId));
      if (ask === null) return [row.id, replaced ? { ...NO_REVERSAL_PROMPT, reversalReplacedByInvoiceNumber: onRecord.invoiceNumber } : NO_REVERSAL_PROMPT];
      return [row.id, { ...NO_REVERSAL_PROMPT, resolveReversalInvoiceAmountCents: reversal.amountCents, reversalSaidNoneMade: saysNoReversalInvoiceWasMade(row) }];
    }),
  );
  return (rowId) => prompts.get(rowId) ?? NO_REVERSAL_PROMPT;
}

/** Why an answer is refused, given what the close has on record; null when it may be taken. */
function reversalAnswerRefusal(row: Pick<ReversalRow, "status">, onRecord: CloseReversalStanding | undefined, saysNone: boolean): string | null {
  const ask = reversalAsk(row, onRecord);
  if (ask === "replacement" && saysNone) return REPLACE_REVERSAL_NONE_REFUSED_MESSAGE;
  if (ask !== null) return null;
  return onRecord?.live ? reversalInvoiceOnRecordMessage(onRecord.invoiceNumber) : RESOLVE_REVERSAL_NOT_ASKED_MESSAGE;
}

/**
 * Read the officer's invoice from Xero and check it. No transaction is open.
 * It must be a sales invoice, approved or paid, for exactly the reversed cents
 * in the refund's currency, and not the booking's own. Its contact is the
 * payment's invoice's or the booking owner's: the worker bills the owner, so an
 * invoice it made before its job failed carries that one. Refuses with a 400/409 the officer reads.
 */
export async function verifyHandMadeReversalInvoice(input: { paymentId: string; invoiceNumber: string; expectedAmountCents: number; format: ClubFormat }): Promise<VerifiedHandMadeInvoice> {
  const target = await readPaymentHandMadeNoteExpectation(input.paymentId);
  if (!target) throw new ManualBookingPaymentError("The payment this reversal belongs to no longer exists, so there is nothing to check the invoice against.", 409);
  return verifyHandMadeInvoice({
    number: input.invoiceNumber,
    purpose: "reverse this refund",
    bookingId: target.bookingId,
    bookingInvoiceId: target.xeroInvoiceId,
    contactIds: [target.ownerXeroContactId],
    noContact: "neither this booking's Xero invoice nor its owner has a Xero contact to check it against.",
    expectedAmountCents: input.expectedAmountCents,
    workflow: "verifyHandMadeReversalInvoice",
    format: input.format,
  });
}

/** Refuse an invoice anything here already records. */
async function refuseInvoiceUsedElsewhere(tx: Prisma.TransactionClient, operationId: string, { invoiceId, invoiceNumber }: VerifiedHandMadeInvoice): Promise<void> {
  if (await isRecordedReversalInvoice(tx, invoiceId)) throw new ManualBookingPaymentError(reversalInvoiceForAnotherRefundMessage(invoiceNumber), 409);
  if (await handMadeInvoiceUsedElsewhere(tx, operationId, invoiceId)) throw new ManualBookingPaymentError(reversalInvoiceUsedElsewhereMessage(invoiceNumber), 409);
}

/** An unrecorded invoice a row names, as Xero reported it: `refusal` says why an answer that leaves it out cannot be taken, null once it is voided or deleted. */
interface NamedReversalInvoice {
  invoiceId: string;
  refusal: string | null;
}

/** Read the named invoice from Xero, for an answer that leaves it out. No transaction is open. */
async function readNamedReversalInvoice(invoiceId: string): Promise<NamedReversalInvoice> {
  try {
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    const response = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, invoiceId), {
      operation: "getInvoice", context: `readNamedReversalInvoice(${invoiceId})`, resourceType: "INVOICE", workflow: "readNamedReversalInvoice", ...HAND_MADE_DOCUMENT_READ,
    });
    const status = response.body.invoices?.[0]?.status;
    if (!status) return { invoiceId, refusal: namedReversalInvoiceUnreadMessage(null) };
    return { invoiceId, refusal: cancelledInvoiceStatus(status) ? null : RESOLVE_REVERSAL_NAMED_INVOICE_LIVE_MESSAGE };
  } catch (error) {
    logger.error({ err: error, invoiceId }, "Could not read the unrecorded reversal invoice a Xero operation names (ALP-1102)");
    return { invoiceId, refusal: namedReversalInvoiceUnreadMessage(xeroReadFailureMessage(error, "invoice")) };
  }
}

/**
 * THE CLAIM: `lock(1)`, the Payment row, the reads, the row's guarded claim,
 * then the link rows, the voided notes' last and `NOWAIT` (`INV-LOCK-002`).
 * A Retry runs on this same row, so any change to it since the route read it
 * (`updatedAt`) loses: it may have made the invoice. What the close has on
 * record is read again too ({@link reversalAsk}), as a link can land without
 * the row changing. `invoice` is null for "none was made", which no close with
 * an invoice on record takes. Returns the cents asked about again.
 *
 * `named` is the invoice the row names, where the answer leaves it out. Its
 * refusal gives way only to a link that already makes it a failed refund's
 * reversal, read here under the locks: another's, or this close's own voided one.
 */
export async function claimResolveSayingReversal(input: {
  operation: Pick<XeroSyncOperation, "id" | "updatedAt">;
  reversal: ReversalPayload;
  invoice: VerifiedHandMadeInvoice | null;
  named: NamedReversalInvoice | null;
  readAt: Date;
  reason: string;
  resolvedById: string;
}): Promise<{ askedAgainCents: number }> {
  const { operation, reversal, invoice, named } = input;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, reversal.paymentId);
    const row = await tx.xeroSyncOperation.findUnique({ where: { id: operation.id }, select: { queueType: true, status: true, requestPayload: true, responsePayload: true, manuallyResolvedAt: true, lastErrorCode: true, updatedAt: true } });
    const changed = () => new ManualBookingPaymentError(RESOLVE_REVERSAL_CHANGED_MESSAGE, 409);
    if (!row || row.updatedAt.getTime() !== operation.updatedAt.getTime() || !readReversalToResolve(row)) throw changed();
    if (await findRetryRunningOrSince(operation.id, input.readAt, tx)) throw changed();
    const refusal = reversalAnswerRefusal(row, (await readReversalStandingByClose(tx, reversal.paymentId)).get(reversal.closeTaskId), invoice === null);
    if (refusal) throw new ManualBookingPaymentError(refusal, 409);
    if (invoice) await refuseInvoiceUsedElsewhere(tx, operation.id, invoice);
    const namedId = namedReversalInvoiceId(row.responsePayload);
    if (namedId !== null && namedId !== invoice?.invoiceId) {
      if (named?.invoiceId !== namedId) throw changed();
      if (named.refusal !== null && !(await isRecordedReversalInvoice(tx, namedId))) throw new ManualBookingPaymentError(named.refusal, 409);
    }
    const now = new Date();
    const claimed = await tx.xeroSyncOperation.updateMany({
      where: { id: operation.id, status: row.status, updatedAt: row.updatedAt, manuallyResolvedAt: row.manuallyResolvedAt },
      data: {
        // One already resolved keeps its first mark: who resolved it, when and why. A finished one takes none.
        ...(row.manuallyResolvedAt || row.status === "SUCCEEDED" ? {} : { manuallyResolvedAt: now, manuallyResolvedReason: input.reason, manuallyResolvedById: input.resolvedById }),
        responsePayload: responsePayloadStating(row.responsePayload, invoice ? null : { noneMadeAt: now }),
        // What the row said of an unrecorded invoice is answered; any other error stays as its history.
        ...(namedId !== null || row.lastErrorCode === XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE ? { lastErrorCode: null, lastErrorMessage: null } : {}),
        // Only on a FAILED row: a PARTIAL or finished one's object is what its own run made. The link below records this invoice either way.
        ...(invoice && row.status === "FAILED"
          ? { xeroObjectType: "INVOICE", xeroObjectId: invoice.invoiceId, xeroObjectNumber: invoice.invoiceNumber, xeroObjectUrl: stripXeroOrgShortCode(buildXeroInvoiceUrl(invoice.invoiceId)) }
          : {}),
      },
    });
    if (claimed.count !== 1) throw changed();
    if (!invoice) return { askedAgainCents: 0 };
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: reversal.paymentId }, select: { id: true, bookingId: true, refundedAmountCents: true } });
    const { cardNoteRaisableCents } = await readRefundCreditNoteGap(payment, tx);
    await upsertXeroObjectLink(cardRefundReversalInvoiceLink(reversal, invoice, { [REVERSAL_RECORDED_BY_HAND_KEY]: true, [RESOLVED_OPERATION_LINK_KEY]: operation.id }), { store: tx });
    return { askedAgainCents: await askAgainForReturnedMoney(tx, reversal.paymentId, cardNoteRaisableCents) };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

type ReversalAnswerInput = ResolveAnswerInput<{ reversalInvoiceNumber?: string; noReversalInvoiceMade?: true; operationUpdatedAt?: string; creditNoteNumber?: string }>;

/** The resolve route's reversal half: refused or recorded with its own claim ({@link resolveReversalInvoice}), and audited either way. */
export async function answerReversalResolve(input: ReversalAnswerInput, audit: ResolveAudit): Promise<ResolveAnswer | null> {
  const { offered } = input;
  const result = await resolveReversalInvoice(input);
  return result && auditResolveAnswer(result, input, {
    refused: "Xero operation not marked resolved: its reversal invoice was refused",
    recorded: "Failed card refund's reversal invoice answered by hand",
    offered: { reversalInvoiceNumber: offered.reversalInvoiceNumber ?? null, noReversalInvoiceMade: offered.noReversalInvoiceMade ?? false },
  }, audit);
}

/**
 * Null when the row is resolved as any other: it is not a reversal that asks,
 * or its answer was given, and neither answer came with the request. Otherwise
 * refused, or recorded.
 */
export async function resolveReversalInvoice(input: ReversalAnswerInput): Promise<ResolveAnswer | null> {
  const { operation, offered } = input;
  const offeredNumber = offeredHandMadeNoteNumber(offered.reversalInvoiceNumber);
  const saysNone = offered.noReversalInvoiceMade === true;
  const answered = offeredNumber !== undefined || saysNone;
  const reversal = readReversalToResolve(operation);
  if (!reversal) return answered ? refusedAnswer(409, RESOLVE_REVERSAL_NOT_ASKED_MESSAGE) : null;
  const rereadHere = (invoiceId: string) => rereadTellingOfficers({ operationId: operation.id, invoiceId, bookingId: reversal.bookingId });
  const onRecord = (await readReversalStandingByClose(prisma, reversal.paymentId)).get(reversal.closeTaskId);
  const finished = operation.status === "SUCCEEDED";
  if (answered) {
    if (offeredNumber !== undefined && saysNone) return refusedAnswer(400, RESOLVE_REVERSAL_ONE_ANSWER_MESSAGE);
    const refusal = reversalAnswerRefusal(operation, onRecord, saysNone);
    if (refusal) return refusedAnswer(409, refusal);
  } else if (onRecord || finished) {
    // A resolved row takes no Retry, so nothing later reads an invoice voided before it was linked (`INV-INT-055`).
    if (!finished && !operation.manuallyResolvedAt) await reversalVoidedBeforeReceipt(operation.id, reversal, rereadHere);
    return null;
  }
  const saidNone = saysNoReversalInvoiceWasMade(operation);
  if (saidNone && !answered && !offered.creditNoteNumber) return null;
  if (offered.creditNoteNumber) return refusedAnswer(409, RESOLVE_NOTE_NOT_ASKED_MESSAGE);
  if (!answered) return refusedAnswer(400, RESOLVE_REVERSAL_ANSWER_REQUIRED_MESSAGE);
  if (saidNone && saysNone) return refusedAnswer(409, RESOLVE_REVERSAL_ALREADY_SAID_NONE_MESSAGE);
  // Either answer rests on what the officer read, and a late invoice may have been named on the row since (`standAfterFailedRecord`).
  if (offered.operationUpdatedAt !== operation.updatedAt.toISOString()) return refusedAnswer(409, RESOLVE_REVERSAL_STALE_MESSAGE);
  // Neither a resolved nor a finished row is marked resolved here, so what guards that mark does not apply.
  const precheck = operation.manuallyResolvedAt || finished ? null : await resolvePrecheckRefusal(operation);
  if (precheck) return refusedAnswer(409, precheck);
  try {
    const format = await clubFormatValues();
    const invoice = offeredNumber === undefined ? null : await verifyHandMadeReversalInvoice({ paymentId: reversal.paymentId, invoiceNumber: offeredNumber, expectedAmountCents: reversal.amountCents, format });
    const namedId = namedReversalInvoiceId(operation.responsePayload);
    const named = namedId === null || namedId === invoice?.invoiceId ? null : await readNamedReversalInvoice(namedId);
    const { askedAgainCents } = await claimResolveSayingReversal({ operation, reversal, invoice, named, readAt: input.readAt, reason: input.reason, resolvedById: input.resolvedById });
    const about = { paymentId: reversal.paymentId, paidAnotherWayTaskId: reversal.closeTaskId, reversalAmountCents: reversal.amountCents, ...(onRecord ? { replacesVoidedInvoice: true } : {}) };
    if (!invoice) return { message: RESOLVE_REVERSAL_SAID_NONE_MESSAGE, metadata: { ...about, noReversalInvoiceMade: true } };
    await rereadHere(invoice.invoiceId);
    return {
      message: reversalInvoiceRecordedMessage({ invoiceNumber: invoice.invoiceNumber, askAgain: askedAgainCents > 0 }),
      metadata: { ...about, reversalInvoiceId: invoice.invoiceId, reversalInvoiceNumber: invoice.invoiceNumber, askedAgainCents },
    };
  } catch (error) {
    return refusalOfResolveError(error, RESOLVE_REVERSAL_BUSY_MESSAGE);
  }
}

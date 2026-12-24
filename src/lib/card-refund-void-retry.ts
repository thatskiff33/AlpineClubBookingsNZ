/**
 * #6010 (`INV-ADDPAY-069`): A CARD NOTE HELD BACK BY A VOID, where operations
 * are retried and listed. Retrying a row whose whole ask an officer must
 * answer for raises nothing, and it is neither finished nor broken, so Retry
 * refuses it with the reason and both lists say what it waits for.
 *
 * Only a payment-wide card note is asked: a refund request's note has its own
 * rule (`isRetryOfVoidedRefundRequestNote`), and a "Paid another way" close's
 * or a card refund's own note is sized by its record, never by the card gap.
 * A row that already records its note finishes that note, and passes.
 */
import type { XeroSyncOperation } from "@prisma/client";

import { cardRefundVoidHeldMessage, SKIPPED_AWAITING_OFFICER_KEY } from "@/lib/card-refund-void-hold";
import { cardRefundIdOfNoteRow } from "@/lib/card-refund-own-note-share";
import { prisma } from "@/lib/prisma";
import { asRecord } from "@/lib/xero-json";
import { parsePaymentCreditNoteRetryInput } from "@/lib/xero-payment-credit-note-payload";
import { readRefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";
import { isPaymentRefundNoteCreateRow } from "@/lib/xero-refund-note-in-flight";
import { isRefundCreditNoteLinkCancelledInXero, REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";

type NoteRow = Pick<
  XeroSyncOperation,
  "id" | "status" | "direction" | "entityType" | "operationType" | "localModel" | "localId" | "queueType" | "requestPayload" | "responsePayload" | "correlationKey" | "xeroObjectId"
>;

/** Why a card note cannot be raised now, and whether an officer's answer is what it waits for. */
export interface CardRefundNoteHeld {
  reason: string;
  awaitingOfficer: boolean;
}

/** The payment whose card gap this row would fill, or null for any other row. */
function cardGapPaymentId(row: NoteRow): string | null {
  if (!isPaymentRefundNoteCreateRow(row) || row.xeroObjectId !== null || cardRefundIdOfNoteRow(row)) return null;
  const input = parsePaymentCreditNoteRetryInput(row);
  return input?.kind === "refund" && !input.refundRequestId && !input.paidAnotherWayTaskId ? row.localId : null;
}

/** Which of these payments has a voided refund note at all: only their gaps are worth measuring. */
async function paymentIdsWithVoidedNote(paymentIds: Iterable<string>): Promise<Set<string>> {
  const links = await prisma.xeroObjectLink.findMany({
    where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: { in: [...new Set(paymentIds)] } },
    select: { localId: true, metadata: true },
  });
  return new Set(links.filter((link) => isRefundCreditNoteLinkCancelledInXero(link.metadata)).map((link) => link.localId));
}

/** What holds back the payment's whole card gap, or null when a card note may still raise something, or nothing is owed. */
async function readCardGapHeld(paymentId: string): Promise<CardRefundNoteHeld | null> {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { id: true, bookingId: true, refundedAmountCents: true } });
  if (!payment) return null;
  const gap = await readRefundCreditNoteGap(payment);
  if (gap.uncoveredCents - gap.paidAnotherWayUncoveredCents <= 0 || gap.cardNoteRaisableCents > 0) return null;
  return { reason: cardRefundVoidHeldMessage(gap.cardHold), awaitingOfficer: gap.cardHold.awaitingOfficerCents > 0 };
}

/** Why Retry (single, Requeue and Retry all) refuses this row, or null when it may go ahead. */
export async function heldCardNoteRetryRefusal(row: NoteRow): Promise<string | null> {
  const paymentId = cardGapPaymentId(row);
  if (paymentId === null || !(await paymentIdsWithVoidedNote([paymentId])).has(paymentId)) return null;
  return (await readCardGapHeld(paymentId))?.reason ?? null;
}

/** What a listed operation says of the hold: never retryable while held, and whether it waits for an officer. */
export function heldCardNoteFields(held: CardRefundNoteHeld | undefined): { supported?: false; reason?: string; awaitsRefundNoteAnswer: boolean } {
  return held ? { supported: false, reason: held.reason, awaitsRefundNoteAnswer: held.awaitingOfficer } : { awaitsRefundNoteAnswer: false };
}

/**
 * The listed rows a voided note holds back, by row id: failed ones Retry would
 * refuse, and ones the hold itself closed. A page asks one query for voided
 * notes, and measures only the payments that have one.
 */
export async function readHeldCardNoteRows(rows: readonly NoteRow[]): Promise<Map<string, CardRefundNoteHeld>> {
  const paymentIdByRow = new Map<string, string>();
  for (const row of rows) {
    const closedByTheHold = row.status === "CANCELLED" && asRecord(row.responsePayload)?.[SKIPPED_AWAITING_OFFICER_KEY] === true;
    if (row.status !== "FAILED" && !closedByTheHold) continue;
    const paymentId = cardGapPaymentId(row);
    if (paymentId !== null) paymentIdByRow.set(row.id, paymentId);
  }
  const held = new Map<string, CardRefundNoteHeld>();
  if (paymentIdByRow.size === 0) return held;
  const heldByPayment = new Map<string, CardRefundNoteHeld | null>();
  for (const paymentId of await paymentIdsWithVoidedNote(paymentIdByRow.values())) {
    heldByPayment.set(paymentId, await readCardGapHeld(paymentId));
  }
  for (const [rowId, paymentId] of paymentIdByRow) {
    const paymentHeld = heldByPayment.get(paymentId);
    if (paymentHeld) held.set(rowId, paymentHeld);
  }
  return held;
}

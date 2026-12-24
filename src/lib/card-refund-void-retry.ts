/**
 * #6010 (`INV-ADDPAY-069`): A CARD NOTE HELD BACK BY A VOID, where operations
 * are retried and listed. Retrying a row whose whole ask an officer must
 * answer for raises nothing, and it is neither finished nor broken, so Retry
 * refuses it with the reason and both lists say what it waits for.
 *
 * A payment-wide card note is asked of the card gap, and a "Paid another way"
 * close's of that close alone. A refund request's note has its own rule
 * (`isRetryOfVoidedRefundRequestNote`), and a card refund's own note is a bank
 * payment's.
 * A row that already records its note finishes that note, and passes.
 */
import type { XeroSyncOperation } from "@prisma/client";

import { cardRefundIdOfNoteRow } from "@/lib/card-refund-own-note-share";
import { readPaidAnotherWayCloseShare } from "@/lib/card-refund-paid-another-way-cash";
import { cardRefundVoidHeldMessage, heldShareCents, readCloseVoidShares, SKIPPED_AWAITING_OFFICER_KEY, type CardRefundVoidShares } from "@/lib/card-refund-void-hold";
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

/** The gap a card note row would fill: the payment's card gap, or one "Paid another way" close's own share. */
interface NoteRowAsk {
  paymentId: string;
  closeId: string | null;
}

function noteRowAsk(row: NoteRow): NoteRowAsk | null {
  if (!isPaymentRefundNoteCreateRow(row) || row.localId === null || row.xeroObjectId !== null) return null;
  const input = parsePaymentCreditNoteRetryInput(row);
  if (input?.kind !== "refund" || input.refundRequestId) return null;
  if (input.paidAnotherWayTaskId) return { paymentId: row.localId, closeId: input.paidAnotherWayTaskId };
  return cardRefundIdOfNoteRow(row) ? null : { paymentId: row.localId, closeId: null };
}

/** Which of these payments has a voided refund note at all: only their gaps are worth measuring. */
async function paymentIdsWithVoidedNote(paymentIds: Iterable<string>): Promise<Set<string>> {
  const links = await prisma.xeroObjectLink.findMany({
    where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: { in: [...new Set(paymentIds)] } },
    select: { localId: true, metadata: true },
  });
  return new Set(links.filter((link) => isRefundCreditNoteLinkCancelledInXero(link.metadata)).map((link) => link.localId));
}

/** What holds back the whole of an ask, or null when its note may still raise something, or nothing is owed. */
async function readAskHeld({ paymentId, closeId }: NoteRowAsk): Promise<CardRefundNoteHeld | null> {
  let shares: CardRefundVoidShares;
  if (closeId !== null) {
    const share = await readPaidAnotherWayCloseShare(prisma, paymentId, closeId);
    shares = await readCloseVoidShares(prisma, paymentId, closeId);
    if (!share || share.uncoveredCents > heldShareCents(shares)) return null;
  } else {
    const payment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { id: true, bookingId: true, refundedAmountCents: true } });
    if (!payment) return null;
    const gap = await readRefundCreditNoteGap(payment);
    if (gap.cardNoteRaisableCents > 0) return null;
    shares = gap.cardHold;
  }
  if (heldShareCents(shares) <= 0) return null;
  return { reason: cardRefundVoidHeldMessage(shares), awaitingOfficer: shares.awaitingOfficerCents > 0 };
}

/** Why Retry (single, Requeue and Retry all) refuses this row, or null when it may go ahead. */
export async function heldCardNoteRetryRefusal(row: NoteRow): Promise<string | null> {
  const ask = noteRowAsk(row);
  if (ask === null || !(await paymentIdsWithVoidedNote([ask.paymentId])).has(ask.paymentId)) return null;
  return (await readAskHeld(ask))?.reason ?? null;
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
  const askByRow = new Map<string, NoteRowAsk>();
  for (const row of rows) {
    const closedByTheHold = row.status === "CANCELLED" && asRecord(row.responsePayload)?.[SKIPPED_AWAITING_OFFICER_KEY] === true;
    if (row.status !== "FAILED" && !closedByTheHold) continue;
    const ask = noteRowAsk(row);
    if (ask !== null) askByRow.set(row.id, ask);
  }
  const held = new Map<string, CardRefundNoteHeld>();
  if (askByRow.size === 0) return held;
  const withVoidedNote = await paymentIdsWithVoidedNote([...askByRow.values()].map((ask) => ask.paymentId));
  const heldByAsk = new Map<string, CardRefundNoteHeld | null>();
  for (const [rowId, ask] of askByRow) {
    if (!withVoidedNote.has(ask.paymentId)) continue;
    const key = `${ask.paymentId}:${ask.closeId ?? ""}`;
    if (!heldByAsk.has(key)) heldByAsk.set(key, await readAskHeld(ask));
    const askHeld = heldByAsk.get(key);
    if (askHeld) held.set(rowId, askHeld);
  }
  return held;
}

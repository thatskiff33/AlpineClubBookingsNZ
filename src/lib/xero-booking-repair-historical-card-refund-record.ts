// #5269: record a credit note the treasurer already raised in Xero for a card
// refund made before the app raised one itself. The app never creates that
// note. The check and the link are the hand-made note's (`INV-INT-028`).
import type { Prisma } from "@prisma/client";

import {
  readPaymentHandMadeNoteExpectation,
  reconcileHandMadeNoteAfterRecording,
  refuseRetiredOwnRefundNote,
  verifyHandMadeRefundNote,
  writeHandMadeRefundNoteLink,
  type VerifiedHandMadeRefundNote,
} from "@/lib/bank-refund-void-answer";
import { handMadeNoteAlreadyRecordedMessage } from "@/lib/bank-refund-void-follow-up-copy";
import { cardRefundNoteKey } from "@/lib/card-refund-own-note-share";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { creditNoteCreateRowsRecordingWhere, refundNoteIdSets } from "@/lib/xero-refund-note-status";
import { REFUND_NOTE_CREATE_ROW, sumRefundCreditNoteCoverageOfRowsCents } from "@/lib/xero-resolved-in-xero-fences";
import { cardRefundNoteRowsWhere } from "@/lib/card-refund-paid-another-way-cash";
import type { BookingXeroRepairAction } from "./xero-booking-repair-types";
import {
  HISTORICAL_CARD_REFUND_MISSING_NOTE,
  HISTORICAL_CARD_REFUND_NOTE_ACTION_PREFIX,
  readHistoricalCardRefundGaps,
  type HistoricalCardRefundGap,
} from "./xero-booking-repair-historical-card-refunds";

/**
 * A plain `--apply` never records one of these. Exactly one such action key,
 * and the number of the note raised in Xero, or the run stops before it writes.
 */
export function assertHistoricalCardRefundRecording(input: {
  apply: boolean;
  actionKeys: readonly string[];
  creditNoteNumber: string | undefined;
}): void {
  if (!input.apply) return;
  const keys = input.actionKeys.filter((key) => key.startsWith(HISTORICAL_CARD_REFUND_NOTE_ACTION_PREFIX));
  const number = input.creditNoteNumber?.trim() ?? "";
  if (keys.length > 1) {
    throw new Error("Record one historical card-refund credit note per run. Pass a single --apply-action key.");
  }
  if (keys.length === 1 && number.length === 0) {
    throw new Error(
      "Recording a historical card-refund credit note needs --credit-note-number, the number of the credit note you raised in Xero.",
    );
  }
  if (keys.length === 0 && number.length > 0) {
    throw new Error(
      "--credit-note-number is only used with one historical card-refund action (--apply --apply-action <key> --credit-note-number <number>).",
    );
  }
}

function payloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Check the treasurer's note in Xero, then record it under the same locks as
 * "Resolve by hand" (`claimResolveRecordingRefundNote#1`). A lock date cannot
 * block this: nothing here is created in Xero.
 */
export async function recordHistoricalCardRefundNote(input: {
  action: BookingXeroRepairAction;
  creditNoteNumber: string;
  format: ClubFormat;
}): Promise<void> {
  const paymentId = payloadString(input.action.payload, "paymentId");
  const stripeRefundId = payloadString(input.action.payload, "stripeRefundId");
  if (!paymentId || !stripeRefundId || !input.action.key.startsWith(HISTORICAL_CARD_REFUND_NOTE_ACTION_PREFIX)) {
    input.action.status = "skipped";
    input.action.resultMessage = "This action is not a historical card-refund credit note. Nothing was recorded.";
    return;
  }
  const scope = { bookingId: input.action.bookingId, paymentId };
  const before = await readMissingGap(scope, stripeRefundId, true);
  if (!before || before.key !== input.action.key) {
    input.action.status = "skipped";
    input.action.resultMessage = staleOrDoneMessage(before);
    return;
  }
  const expectation = await readPaymentHandMadeNoteExpectation(paymentId, before.invoiceId);
  if (!expectation) {
    input.action.status = "skipped";
    input.action.resultMessage = "The payment this refund belongs to no longer exists, so nothing was recorded.";
    return;
  }
  // Outside any transaction: a provider call is never held under the lock.
  const note = await verifyHandMadeRefundNote({
    creditNoteNumber: input.creditNoteNumber,
    expectedAmountCents: before.amountCents,
    amountRule: "at-most",
    ...expectation,
    format: input.format,
  });
  if (note.amountCents > before.amountCents) {
    throw new ManualBookingPaymentError(largerThanGapMessage(note, before.amountCents, input.format), 409);
  }

  const recorded = await prisma.$transaction(async (tx) => {
    // #5269 (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`): the same order as
    // claimResolveRecordingRefundNote#1. No new advisory key. Registered site
    // recordHistoricalCardRefundNote#1.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, paymentId);
    const again = await readMissingGap(scope, stripeRefundId, false, tx);
    // The gap can shrink while Xero was being read. A note larger than what is
    // left is refused; a smaller remainder with a new key is left for a fresh dry run.
    if (again && note.amountCents > again.amountCents) {
      throw new ManualBookingPaymentError(largerThanGapMessage(note, again.amountCents, input.format), 409);
    }
    if (!again || again.key !== input.action.key) {
      return { status: "skipped" as const, message: staleOrDoneMessage(again) };
    }
    await refuseNoteAlreadyRecorded(tx, paymentId, note);
    const operationId = await insertResolvedRefundNoteRow(tx, { paymentId, stripeRefundId, note });
    await writeHandMadeRefundNoteLink(tx, {
      paymentId,
      note,
      records: { resolvedOperationId: operationId },
      refusals: {
        voided: `Credit note ${note.creditNoteNumber} was voided in Xero while it was being recorded, so nothing was recorded. A voided note cannot record a refund: make a new credit note in Xero and record it with its number.`,
        changed: `Credit note ${note.creditNoteNumber} changed in Xero while it was being recorded, so nothing was recorded. Run the dry run again.`,
      },
    });
    return { status: "recorded" as const };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  if (recorded.status !== "recorded") {
    input.action.status = "skipped";
    input.action.resultMessage = recorded.message;
    return;
  }
  input.action.status = "applied";
  input.action.resultMessage = `Recorded credit note ${note.creditNoteNumber} for this card refund. Nothing was created in Xero.`;
  await reconcileHandMadeNoteAfterRecording(note, {
    alertKey: "historical-card-refund-note",
    recordedFor: "a card refund made before the app raised these credit notes",
  });
}

function largerThanGapMessage(note: VerifiedHandMadeRefundNote, gapCents: number, format: ClubFormat): string {
  return `Credit note ${note.creditNoteNumber} is for ${formatCents(note.amountCents, format)}, which is more than the ${formatCents(gapCents, format)} still to record for this refund. Nothing was recorded.`;
}

function staleOrDoneMessage(gap: HistoricalCardRefundGap | null): string {
  if (!gap) return "This refund no longer needs a credit note recorded. Nothing was recorded. Run the dry run again.";
  return "The figures for this refund changed. Nothing was recorded. Run the dry run again and use the new action key.";
}

type GapDb = Pick<
  Prisma.TransactionClient,
  "payment" | "paymentRefund" | "xeroObjectLink" | "xeroSyncOperation" | "manualRefundTask" | "paymentRecoveryOperation" | "$queryRaw"
>;

/** The missing-note gap for this refund, or null when its own notes already cover it or the payment's notes may. */
async function readMissingGap(
  scope: { bookingId: string; paymentId: string },
  stripeRefundId: string,
  globalInvoiceRead: boolean,
  db: GapDb = prisma,
): Promise<HistoricalCardRefundGap | null> {
  const gaps = await readHistoricalCardRefundGaps(scope, db, { decorate: false, globalInvoiceRead });
  return gaps.find((row) => row.stripeRefundId === stripeRefundId && row.code === HISTORICAL_CARD_REFUND_MISSING_NOTE && row.key) ?? null;
}

/**
 * One note, one refund: a create row that already names it, a link on this
 * payment (`refundNoteIdSets`), or a link on any payment. A note retired on
 * this payment is refused with that sentence first.
 */
async function refuseNoteAlreadyRecorded(
  tx: Prisma.TransactionClient,
  paymentId: string,
  note: VerifiedHandMadeRefundNote,
): Promise<void> {
  const links = await tx.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: note.creditNoteId },
    select: { localModel: true, localId: true, role: true, metadata: true },
  });
  refuseRetiredOwnRefundNote(links, { paymentId, creditNoteNumber: note.creditNoteNumber, door: "resolve" });
  const sets = await refundNoteIdSets(paymentId, tx);
  const recordedOnThisPayment = sets.active.has(note.creditNoteId) || sets.cancelled.has(note.creditNoteId) || sets.perDelta.has(note.creditNoteId);
  const recordedByRow = await tx.xeroSyncOperation.findFirst({
    where: creditNoteCreateRowsRecordingWhere(note.creditNoteId),
    select: { id: true },
  });
  if (recordedOnThisPayment || recordedByRow || links.length > 0) {
    throw new ManualBookingPaymentError(handMadeNoteAlreadyRecordedMessage(note.creditNoteNumber), 409);
  }
}

async function insertResolvedRefundNoteRow(
  tx: Prisma.TransactionClient,
  input: { paymentId: string; stripeRefundId: string; note: VerifiedHandMadeRefundNote },
): Promise<string> {
  const ownCoveredCents = await sumRefundCreditNoteCoverageOfRowsCents(
    input.paymentId,
    cardRefundNoteRowsWhere(input.paymentId, input.stripeRefundId),
    tx,
  );
  const correlationKey = await cardRefundNoteKey(input.paymentId, input.stripeRefundId, ownCoveredCents, tx);
  const now = new Date();
  const row = await tx.xeroSyncOperation.create({
    data: {
      ...REFUND_NOTE_CREATE_ROW,
      localId: input.paymentId,
      status: "SUCCEEDED",
      queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE,
      requestPayload: {
        queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE,
        refundAmountCents: input.note.amountCents,
        cardRefundId: input.stripeRefundId,
        refundMethod: "card",
      },
      correlationKey,
      idempotencyKey: correlationKey,
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: input.note.creditNoteId,
      xeroObjectNumber: input.note.creditNoteNumber,
      manuallyResolvedAt: now,
      manuallyResolvedReason: "Recorded from a credit note raised by hand in Xero for a card refund made before the app raised these notes.",
      replayable: false,
      startedAt: now,
      completedAt: now,
    },
    select: { id: true },
  });
  return row.id;
}

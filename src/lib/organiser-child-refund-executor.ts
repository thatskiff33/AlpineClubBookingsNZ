/**
 * #3653 (`INV-PAY-114`): steps 2 and 3 of an organiser child's refund out of
 * the group's combined card payment - the provider call and its record. Step 1,
 * the debt, and the contract as a whole are in `organiser-child-refund.ts`.
 * Split out so the edit doors that only DECIDE a refund do not import Stripe.
 */
import {
  BookingEventType,
  type BookingStatus,
  PaymentRecoveryOperationStatus,
  PaymentStatus,
  type PaymentRecoveryOperation,
  type Prisma,
} from "@prisma/client";
import type Stripe from "stripe";

import { logAudit } from "@/lib/audit";
import { recordBookingEvent } from "@/lib/booking-events";
import { bookingOwner } from "@/lib/booking-owner";
import { SETTLE_NOT_IN_DASHBOARD } from "@/lib/card-refund-failed-later-copy";
import { settleNoneNeededAfterFailure } from "@/lib/card-refund-void-settle";
import { daysUntilDate, loadCancellationPolicy } from "@/lib/cancellation";
import type { CalendarDate } from "@/lib/club-time";
import type { ClubFormat } from "@/lib/club-format";
import { getClubFormat } from "@/lib/club-format-settings";
import logger from "@/lib/logger";
import { ORGANISER_PAID_SETTLEMENT_STATUSES } from "@/lib/group-organiser-paid";
import {
  findCombinedCardSettlementForChild,
  organiserChildRefundedCents,
  organiserChildRefundMade,
  organiserChildRefundWasReopened,
  planOrganiserCancelChildRefunds,
} from "@/lib/organiser-child-refund";
import { organiserChildRefundMarkedPlan, organiserChildRefundWasRearmed } from "@/lib/organiser-child-refund-rearm";
import { isOrganiserChildRefundRow } from "@/lib/organiser-child-refund-row";
import {
  alertExhaustedPaymentRecoveryOperation,
  markPaymentRecoveryOperationFailed,
  runPaymentRecoveryOperationNow,
} from "@/lib/payment-recovery";
import {
  buildOrganiserChildCancellationRefundKey,
  isOrganiserChildAppealRefundKey,
  isOrganiserChildRefundKey,
  organiserChildRefundReasonForKey,
} from "@/lib/payment-recovery-keys";
import { EXCLUDED_LEDGER_REFUND_STATUSES, isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { syncBookingLedgerSettlements } from "@/lib/booking-ledger-settlement-sync";
import { cardRefundObligationOfRecoveryKey, postCardRefundCash, resolveBookingMoneyPostingContext, type BookingJournalContext, type CardRefundRecoveryRow } from "@/lib/member-money/doors";
import { lockPaymentForRefundedTotal, recordStripeRefundLedgerEntry, reserveCardRefundAttempt } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { listRefundsForPaymentIntent, processRefund, STRIPE_IDEMPOTENCY_KEY_LIFETIME_MS } from "@/lib/stripe";
import { stripeReferenceId } from "@/lib/stripe-references";
import { formatCents } from "@/lib/utils";
import { getNextRefundedPaymentStatus } from "@/lib/xero-inbound/amounts";
import {
  enqueueXeroRefundCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "@/lib/xero-operation-outbox";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { cardRefundPaidAnotherWayClosesWhere } from "@/lib/manual-refund-task-settlement-rules";

/**
 * A refund Stripe already made under this key. Read on every attempt, including
 * the first (#4851): a re-arm sets attempts back to 0, the runner's claim makes
 * the next run attempt 1, and skipping the lookup then would send a second
 * refund once Stripe's key window has closed. One that Stripe later reported
 * failed or cancelled is not it: the debt was reopened for exactly that refund
 * (`recordOrganiserChildRefundStatus`), so a replay past Stripe's 24-hour
 * key window asks again rather than re-reading the failure for ever.
 */
async function findProviderRefundForKey(
  stripe: { listRefundsForPaymentIntent: typeof listRefundsForPaymentIntent },
  paymentIntentId: string,
  key: string,
) {
  const refunds = await stripe.listRefundsForPaymentIntent(paymentIntentId);
  return (
    refunds.find(
      (refund) =>
        refund.metadata?.organiserChildRefundKey === key && !isRefusedRefundStatus(refund.status),
    ) ?? null
  );
}

/** Past Stripe's key lifetime, with room for clock skew between Stripe and here. */
const KEY_EXPIRY_MARGIN_MS = 60 * 60 * 1000;

/**
 * When a reopened child refund debt may next be tried (F2): once the refund's
 * idempotency key has left Stripe's replay window, never sooner, and never in
 * the past.
 */
export function reopenedRetryAt(refund: Pick<Stripe.Refund, "created">, now: Date): Date {
  const keyExpiresAt = refund.created * 1000 + STRIPE_IDEMPOTENCY_KEY_LIFETIME_MS + KEY_EXPIRY_MARGIN_MS;
  return new Date(Math.max(now.getTime(), keyExpiresAt));
}

/** The settlement status the counted refunds on its combined intent imply. */
function settlementStatusForRefunds(refundedCents: number, capturedCents: number): PaymentStatus {
  if (refundedCents <= 0) return PaymentStatus.SUCCEEDED;
  return refundedCents >= capturedCents ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED;
}

/**
 * The record half of an organiser child's refund, inside the caller's
 * transaction. The caller already holds `lock(1)` and the child payment row;
 * this writes the `PaymentRefund`, the mirror, the settlement status, the card
 * note, the journal's cash refund (M6b, #4518) and the `SUCCEEDED` claim, and
 * opens no transaction of its own. A lost
 * claim (`claimed === 0`) has still written those rows in this transaction:
 * the caller throws to roll them back, or, as the executor does, leaves a
 * repeated Stripe id as the unique refund row's no-op.
 */
export async function recordOrganiserChildRefundInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    operation: { id: string; paymentIntentId: string; idempotencyKey: string };
    paymentId: string;
    settlement: { id: string; amountCents: number };
    refund: Stripe.Refund;
    /** The journal's context, resolved before the caller's transaction (`INV-LOCK-004`). */
    journal: BookingJournalContext;
    /** Defaults to the executor's claim: not yet SUCCEEDED. A close passes `deadRowClaimWhere`. */
    claimWhere?: Prisma.PaymentRecoveryOperationWhereInput;
  },
): Promise<{ created: boolean; queuedCreditNoteId: string | null; claimed: number }> {
  const { operation, paymentId, settlement, refund, journal } = input;
  const entry = await recordStripeRefundLedgerEntry({
    paymentId,
    paymentTransactionId: null,
    refund,
    fallbackPaymentIntentId: operation.paymentIntentId,
    store: tx,
  });
  if (!entry.created) {
    // Stripe answers a repeated key with its ORIGINAL response for 24 hours,
    // so a replay of a refund Stripe has since failed reads back `pending`.
    // The row knows better; the debt stays owed rather than closing on it.
    const known = await tx.paymentRefund.findUnique({
      where: { stripeRefundId: refund.id },
      select: { status: true },
    });
    if (known && isRefusedRefundStatus(known.status)) {
      throw new Error(`Organiser child refund ${refund.id} is recorded as ${known.status}; the refund is still owed`);
    }
  }
  let queuedCreditNoteId: string | null = null;
  if (entry.created) {
    const current = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { id: true, status: true, amountCents: true, refundedAmountCents: true },
    });
    // What had gone back BEFORE this refund (`organiserChildRefundedCents`,
    // which reads its refund rows - this one now among them - so a mirror a
    // reconcile zeroed cannot shrink the total), plus this refund.
    const before = Math.max(
      current.refundedAmountCents,
      (await organiserChildRefundedCents(tx, current)) - refund.amount,
    );
    const next = Math.min(current.amountCents, before + refund.amount);
    await tx.payment.update({
      where: { id: paymentId },
      data: {
        refundedAmountCents: next,
        status: getNextRefundedPaymentStatus(current.status, current.amountCents, next) ?? current.status,
      },
    });
    // After the refund row, so the note's cash evidence already holds it.
    const queued = await enqueueXeroRefundCreditNoteOperation(paymentId, refund.amount, {
      store: tx,
      refundMethod: "card",
    });
    queuedCreditNoteId = queued.queueOperationId;
  }
  // #3854: the child's ledger converges from its refund rows here, as every
  // other card refund's does at `reconcilePaymentAggregates` - which this
  // recorder never reaches, since the child has no transaction row to derive
  // a mirror from. Keyed by the refund row, so a replay posts nothing more.
  await syncBookingLedgerSettlements({ paymentId, store: tx });
  // M6b (#4518, `INV-MONEY-058`): R12, paying the debt the sender's key reserved. Keyed by Stripe's refund id.
  await postCardRefundCash(tx, journal, { paymentId, attemptKeys: new Map([[refund.id, operation.idempotencyKey]]) });
  const combined = await tx.paymentRefund.aggregate({
    where: { stripePaymentIntentId: operation.paymentIntentId, status: { notIn: EXCLUDED_LEDGER_REFUND_STATUSES } },
    _sum: { amountCents: true },
  });
  const combinedRefundedCents = combined._sum.amountCents ?? 0;
  if (combinedRefundedCents > settlement.amountCents) {
    throw new Error(
      `Refunds recorded on the combined payment of settlement ${settlement.id} exceed what it captured`,
    );
  }
  await tx.groupBookingSettlement.updateMany({
    where: { id: settlement.id, status: { in: [...ORGANISER_PAID_SETTLEMENT_STATUSES] } },
    data: { status: settlementStatusForRefunds(combinedRefundedCents, settlement.amountCents) },
  });
  const claimed = await tx.paymentRecoveryOperation.updateMany({
    where: input.claimWhere ?? { id: operation.id, status: { not: PaymentRecoveryOperationStatus.SUCCEEDED } },
    data: {
      status: PaymentRecoveryOperationStatus.SUCCEEDED,
      nextRetryAt: null,
      lastError: null,
      processingStartedAt: null,
      succeededAt: new Date(),
    },
  });
  return { created: entry.created, queuedCreditNoteId, claimed: claimed.count };
}

/**
 * M6b (#4518, `INV-MONEY-058`): THE ONE STEP before each group sender asks Stripe for money out of the organiser's
 * combined card payment. The refund is reserved in the journal against the child's share of that receipt. A broken
 * cap throws, so nothing is sent and the recovery runner stops the row for the treasurer. Asked only once Stripe
 * has shown no live refund under the key, so a generation whose refund Stripe has since failed frees it
 * (`failedRefundFreesKey`): a reopened debt re-sends the same key. A combined refund frozen before #3653
 * (`group-cancel.ts`) pays no one child's debt, so it reserves nothing and is sent as it always was (M9, #4521).
 */
export async function reserveGroupCardRefundAttempt(journal: BookingJournalContext,
  operation: CardRefundRecoveryRow & { paymentId: string | null }): Promise<void> {
  const mapped = cardRefundObligationOfRecoveryKey(operation);
  if (mapped?.kind !== "door" || operation.paymentId === null) return;
  const key = operation.idempotencyKey;
  await reserveCardRefundAttempt(journal, {
    paymentId: operation.paymentId,
    obligation: mapped.ref,
    attemptKey: key,
    senderKeyPrefix: key,
    paymentTransactionId: null,
    heldByIntent: operation.paymentIntentId,
    amountCents: operation.amountCents,
    planAttemptKeys: [key],
    failedRefundFreesKey: true,
  });
}

/**
 * Steps 2 and 3 for one claimed operation. Throws when the refund could not be
 * made or recorded, so the recovery machinery retries and alerts on
 * exhaustion; a lost race with another worker records nothing twice (the refund
 * row is unique on Stripe's id, the close is status-guarded).
 */
export async function processOrganiserChildRefundOperation(
  operation: PaymentRecoveryOperation,
  format: ClubFormat,
  /** Test seam: the two Stripe calls, so the PostgreSQL proof can run without Stripe. */
  stripe: {
    processRefund: typeof processRefund;
    listRefundsForPaymentIntent: typeof listRefundsForPaymentIntent;
  } = { processRefund, listRefundsForPaymentIntent },
): Promise<string> {
  if (!isOrganiserChildRefundKey(operation.idempotencyKey)) {
    throw new Error(`Operation ${operation.id} is not an organiser child refund`);
  }
  const payment = await prisma.payment.findUnique({
    where: { id: operation.paymentId },
    include: { booking: { select: { id: true, memberId: true, organiserSettled: true, parentBookingId: true } } },
  });
  if (!payment || payment.bookingId !== operation.bookingId || !payment.booking.organiserSettled) {
    throw new Error(`Organiser child refund ${operation.id} has no organiser-settled child payment`);
  }
  const settlement = await findCombinedCardSettlementForChild(prisma, payment.booking);
  if (!settlement || settlement.stripePaymentIntentId !== operation.paymentIntentId) {
    throw new Error(`Organiser child refund ${operation.id} does not match its group's combined card payment`);
  }

  const key = operation.idempotencyKey;
  // Byte-identical on every attempt, built from the row alone: Stripe answers a
  // repeated key with the original refund only when the body matches.
  const metadata = {
    bookingId: operation.bookingId,
    groupBookingSettlementId: settlement.id,
    organiserChildRefundKey: key,
    reason: organiserChildRefundReasonForKey(key),
  };
  const journal = await resolveBookingMoneyPostingContext();
  // Every attempt, including the first. A refused match is ignored, and the
  // send follows; a live match is recorded and not sent again.
  let refund: Stripe.Refund | null = await findProviderRefundForKey(stripe, operation.paymentIntentId, key);
  if (!refund) {
    await reserveGroupCardRefundAttempt(journal, operation);
    refund = await stripe.processRefund({
      paymentIntentId: operation.paymentIntentId,
      amountCents: operation.amountCents,
      metadata,
      idempotencyKey: key,
    });
  }
  if (isRefusedRefundStatus(refund.status)) {
    throw new Error(`Stripe reported organiser child refund ${refund.id} as ${refund.status}`);
  }

  const recorded = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, payment.id);
    return recordOrganiserChildRefundInTransaction(tx, {
      operation,
      paymentId: payment.id,
      settlement,
      refund,
      journal,
    });
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  await finishRecordedOrganiserChildRefund({
    operation,
    payment,
    settlementId: settlement.id,
    refund,
    recorded,
    format,
  });
  return refund.id;
}

/**
 * After the record transaction commits: kick the card note, write the booking
 * event (never for an appeal, `INV-PAY-123`) and, when an earlier attempt
 * failed, the recovery audit. The bank close does not call this. The close
 * that records a refund Stripe already holds does.
 */
export async function finishRecordedOrganiserChildRefund(input: {
  operation: Pick<PaymentRecoveryOperation, "id" | "bookingId" | "idempotencyKey" | "attempts" | "allocationPlan">;
  payment: { id: string; booking: { memberId: string | null } };
  settlementId: string;
  refund: Pick<Stripe.Refund, "id" | "amount">;
  recorded: { created: boolean; queuedCreditNoteId: string | null };
  format: ClubFormat;
}): Promise<void> {
  const { operation, payment, settlementId, refund, recorded, format } = input;
  if (recorded.queuedCreditNoteId) {
    void kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch((err) =>
      logger.error({ err, operationId: operation.id }, "Failed to kick the Xero refund note for an organiser child refund"),
    );
  }
  if (!recorded.created) return;
  const amount = formatCents(refund.amount, format);
  logger.info(
    { operationId: operation.id, settlementId, stripeRefundId: refund.id, refundCents: refund.amount },
    "Organiser child refund recorded against the combined payment (#3653)",
  );
  // #3956: an approved appeal's refund writes no booking event, as no Stripe
  // appeal refund does - the booking is already cancelled, and the narrative
  // reads a REFUNDED event after the cancel as the cancellation's settlement.
  // The appeal's own approval and its audit row carry the record.
  if (!isOrganiserChildAppealRefundKey(operation.idempotencyKey)) {
    await recordBookingEvent({
      bookingId: operation.bookingId,
      type: BookingEventType.REFUNDED,
      actorMemberId: null,
      amountCents: refund.amount,
      reason: `${amount} was refunded to the group organiser's card, who paid for this booking.`,
    }).catch((err) =>
      logger.error({ err, bookingId: operation.bookingId }, "Failed to record the organiser child refund event"),
    );
  }
  // A refund an earlier attempt failed to make (the first claim is attempt
  // 1), or one Stripe failed after it was recorded (the debt was reopened,
  // with its attempts restarted at 0 - so the reopen's durable marker, not
  // the count, says so), or one an officer re-armed on Stuck States (#4851,
  // attempts restarted too, so its `rearmedAt` marker says so): the door that
  // decided it wrote its audit row before the money moved - a group cancel says it released the spot with the
  // refund still owed - so the recovery says, in the same trail, that the
  // money has now gone back.
  const rearmed = organiserChildRefundWasRearmed(operation.allocationPlan);
  if (operation.attempts > 1 || organiserChildRefundWasReopened(operation.allocationPlan) || rearmed) {
    logAudit({
      action: "booking.payment.refund_recovered",
      targetId: operation.bookingId,
      subjectMemberId: bookingOwner(payment.booking).memberId,
      entityType: "Booking",
      entityId: operation.bookingId,
      category: "booking",
      severity: "critical",
      outcome: "success",
      summary: "Organiser child refund recovered",
      details: `Recovered the refund of ${amount} to the group organiser's card for this joiner's booking, after an earlier attempt failed.`,
      metadata: {
        settlementId,
        paymentId: payment.id,
        refundCents: refund.amount,
        stripeRefundId: refund.id,
        attempts: operation.attempts,
        reopened: organiserChildRefundWasReopened(operation.allocationPlan),
        rearmed,
      },
    });
  }
}

/**
 * What `recordOrganiserChildRefundStatus` did with the debt a failed refund
 * had paid. Decided inside its transaction, logged (and, for `dead`, alerted)
 * after the commit.
 */
type FailedRefundDebtOutcome =
  /** Nothing was taken back out: not this writer's row, or another writer took it first. */
  | { kind: "nothing" }
  /** A refusal that arrived before the refund's own row: written refused, nothing reversed. */
  | { kind: "refused-before-its-row" }
  /** The refund names no debt's key, so nothing here can be owed again. */
  | { kind: "no-debt-key" }
  /** `INV-PAY-142`: the bank transfer paid the debt, so it stays closed. */
  | { kind: "paid-another-way" }
  /** Its first late failure: owed again, with a fresh retry budget. */
  | { kind: "reopened" }
  /** A late failure of a debt already reopened once: raised dead, for an officer. */
  | { kind: "dead"; operation: PaymentRecoveryOperation; message: string }
  /** The key's debt was not recorded as made (or is gone), so it is left as it stands. */
  | { kind: "left"; status: PaymentRecoveryOperationStatus | null };

/** `recordOrganiserChildRefundStatus`'s transaction took nothing back out. */
const NOTHING_TAKEN_BACK: { reversedCents: number; debt: FailedRefundDebtOutcome } = {
  reversedCents: 0,
  debt: { kind: "nothing" },
};

/** What a dead row says after a retried refund failed late too; nothing parses it. */
function retriedRefundFailedTooMessage(refund: Pick<Stripe.Refund, "id" | "status">): string {
  return `Stripe accepted retried refund ${refund.id} to the group organiser's card and later reported it ${refund.status} too, so no money went back. It is still owed and is not asked for again automatically: on the Stuck states page use Try the card again, or pay it back another way and ${SETTLE_NOT_IN_DASHBOARD} (INV-PAY-114).`;
}

/**
 * #3653: a new status Stripe reported for one organiser child's refund out of
 * the combined payment (no transaction row of its own), recorded. Reached from
 * the payments cron's read-back of a refund still recorded `pending`
 * (`organiser-child-refund-read-back.ts`) and, since ALP-889, from the
 * refund-failed webhook for one recorded at any status
 * (`recordRefusedCardRefund`), so a refund Stripe failed after it was recorded
 * `succeeded` is seen too. The caller has already read Stripe: this opens no
 * provider call.
 *
 * One that has failed or been cancelled is taken back out - the refund row,
 * the child's mirror and ledger line, the settlement's status - and, when it
 * carries its debt's key, the debt is owed again (and spoken for against the
 * combined capture):
 *
 * - its FIRST late failure reopens the debt for the recovery runner, with a
 *   fresh retry budget, alerting on exhaustion;
 * - a late failure of a debt ALREADY reopened once (its allocation carries the
 *   reopen's marker) is not reopened again. It is raised dead through
 *   `markPaymentRecoveryOperationFailed` (`INV-PAY-056`), with that route's
 *   finance alert, so a card that keeps failing refunds late reaches Stuck
 *   States instead of retrying for ever;
 * - a debt closed "Paid another way" is the exception to both
 *   (`INV-PAY-142`): the bank transfer paid it, so it stays closed.
 *
 * One that moved to a counted status just has its row brought up to date.
 * `lock(1)`, then the child's `Payment` row, then a re-read under them; the
 * refund row's status-guarded refresh is the claim, so of two callers
 * recording one failure (the webhook and the cron) exactly one takes it back
 * out and the other writes nothing. Returns the cents taken back out; throws
 * when the write fails.
 *
 * `refusedBeforeItsRow` (the webhook's `recordFirstSeenOrganiserChildRefusal`
 * alone): when the refund has no row yet under the locks, it is written
 * REFUSED against its debt's payment, so the executor's record of Stripe's
 * replayed first answer finds the row refused and keeps the debt owed
 * (`recordOrganiserChildRefundInTransaction`). Nothing was counted, so nothing
 * is reversed or reopened. Without it a row that is gone is never written
 * afresh from Stripe's copy.
 */
export async function recordOrganiserChildRefundStatus(
  row: { paymentId: string; stripePaymentIntentId: string | null },
  refund: Stripe.Refund,
  options: { refusedBeforeItsRow?: boolean } = {},
): Promise<number> {
  const metadataKey = refund.metadata?.organiserChildRefundKey ?? null;
  const key = metadataKey && isOrganiserChildRefundKey(metadataKey) ? metadataKey : null;
  // Only the dead route's alert reads it. Resolved before the transaction and
  // its locks (#3565), and only for a refusal that names a debt.
  const format = key && isRefusedRefundStatus(refund.status) ? await getClubFormat() : null;
  const journal = await resolveBookingMoneyPostingContext();
  const attemptKeys = new Map(key ? [[refund.id, key]] : []);
  const { reversedCents, debt } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, row.paymentId);
    // Re-read under the locks: still this child's refund out of the combined
    // payment (`isOrganiserChildRefundRow`). A row gone or moved is never
    // written afresh from Stripe's copy.
    const known = await tx.paymentRefund.findUnique({
      where: { stripeRefundId: refund.id },
      select: { paymentId: true, paymentTransactionId: true },
    });
    if (known && known.paymentId !== row.paymentId) return NOTHING_TAKEN_BACK;
    if (!known && !options.refusedBeforeItsRow) return NOTHING_TAKEN_BACK;
    const current = await tx.payment.findUniqueOrThrow({
      where: { id: row.paymentId },
      select: { id: true, status: true, amountCents: true, refundedAmountCents: true, booking: { select: { organiserSettled: true, parentBookingId: true } } },
    });
    if (!isOrganiserChildRefundRow(known ?? { paymentTransactionId: null }, current.booking)) return NOTHING_TAKEN_BACK;
    if (!known) {
      // The refusal came first. Only a refusal, and only against the payment
      // of the debt its key names, re-read here: the insert is what the
      // executor's "row already refused" guard reads.
      if (!key || !isRefusedRefundStatus(refund.status)) return NOTHING_TAKEN_BACK;
      const owed = await tx.paymentRecoveryOperation.count({ where: { idempotencyKey: key, paymentId: row.paymentId } });
      if (owed === 0) return NOTHING_TAKEN_BACK;
      await recordStripeRefundLedgerEntry({
        paymentId: row.paymentId,
        paymentTransactionId: null,
        refund,
        fallbackPaymentIntentId: row.stripePaymentIntentId,
        store: tx,
      });
      // M6b (#4518): nothing left Stripe, so what the key reserved is free again.
      await postCardRefundCash(tx, journal, { paymentId: row.paymentId, attemptKeys, firstRecorded: new Set([refund.id]) });
      return { reversedCents: 0, debt: { kind: "refused-before-its-row" } as const };
    }
    const entry = await recordStripeRefundLedgerEntry({
      paymentId: row.paymentId,
      paymentTransactionId: null,
      refund,
      fallbackPaymentIntentId: row.stripePaymentIntentId,
      store: tx,
    });
    if (entry.reversedCents <= 0) return NOTHING_TAKEN_BACK;
    const next = Math.max(0, current.refundedAmountCents - entry.reversedCents);
    await tx.payment.update({
      where: { id: current.id },
      data: {
        refundedAmountCents: next,
        status: getNextRefundedPaymentStatus(current.status, current.amountCents, next) ?? current.status,
      },
    });
    // #3854: the refund's ledger line is reversed with its row.
    await syncBookingLedgerSettlements({ paymentId: current.id, store: tx });
    // M6b (#4518, `INV-MONEY-058`): R13, the failed refund's cash and its answer reversed once: the debt is owed again.
    await postCardRefundCash(tx, journal, { paymentId: current.id, attemptKeys });
    const settlement = await findCombinedCardSettlementForChild(tx, current.booking);
    if (settlement) {
      const combined = await tx.paymentRefund.aggregate({
        where: { stripePaymentIntentId: settlement.stripePaymentIntentId, status: { notIn: EXCLUDED_LEDGER_REFUND_STATUSES } },
        _sum: { amountCents: true },
      });
      await tx.groupBookingSettlement.updateMany({
        where: { id: settlement.id, status: { in: [...ORGANISER_PAID_SETTLEMENT_STATUSES, PaymentStatus.REFUNDED] } },
        data: { status: settlementStatusForRefunds(combined._sum.amountCents ?? 0, settlement.amountCents) },
      });
    }
    // #6010 (`INV-ADDPAY-069`): a "no credit note is needed" answer may be about the refund that failed, and it must
    // not hold back the one sent again. A busy note rolls all of this back, and the caller tries again.
    await settleNoneNeededAfterFailure(tx, row.paymentId, entry.reversedCents);
    const taken = { reversedCents: entry.reversedCents };
    // Without its debt's key nothing says which debt this refund paid: it is
    // taken back out above, and nothing is owed again here.
    if (!key || !format) return { ...taken, debt: { kind: "no-debt-key" } as const };
    const owed = await tx.paymentRecoveryOperation.findUnique({ where: { idempotencyKey: key } });
    if (!owed) return { ...taken, debt: { kind: "left", status: null } as const };
    // `INV-PAY-142`: a debt closed "Paid another way" was paid by bank
    // transfer, so it is never reopened to be sent again. Only a refund a
    // stale worker recorded beside that close gets here (the close's
    // stated limit); it is still taken back out above. Read under
    // `lock(1)` and the Payment row, which the close takes before it
    // writes its record. Ahead of both routes below.
    if ((await tx.manualRefundTask.count({ where: cardRefundPaidAnotherWayClosesWhere([owed.id]) })) > 0) {
      return { ...taken, debt: { kind: "paid-another-way" } as const };
    }
    // Only a debt recorded as made is owed AGAIN by this failure. One still
    // owed, mid-attempt or dead already says so, and is left as it stands.
    if (owed.status !== PaymentRecoveryOperationStatus.SUCCEEDED) {
      return { ...taken, debt: { kind: "left", status: owed.status } as const };
    }
    if (organiserChildRefundWasReopened(owed.allocationPlan)) {
      // Reopened once already, and the retry Stripe accepted has failed late
      // too. Another reopen would restart the budget again, so a card that
      // keeps failing refunds late would never exhaust it and nobody would be
      // told. Dead instead, by the one route to FAILED (`INV-PAY-056`): its
      // status fence is the claim, and its alert goes out after the commit.
      const message = retriedRefundFailedTooMessage(refund);
      const marked = await markPaymentRecoveryOperationFailed({
        operation: owed,
        message,
        terminal: true,
        nextRetryAt: new Date(),
        fromStatuses: [PaymentRecoveryOperationStatus.SUCCEEDED],
        format,
        client: tx,
        deferAlert: true,
      });
      if (marked !== "failed") return { ...taken, debt: { kind: "left", status: owed.status } as const };
      // No longer made: the route above leaves the close's time in place.
      await tx.paymentRecoveryOperation.updateMany({ where: { id: owed.id }, data: { succeededAt: null } });
      return { ...taken, debt: { kind: "dead", operation: owed, message } as const };
    }
    // Reopened as a fresh retry: owed again, and counted against the
    // combined capture again (`committedCents`), until it is made.
    //
    // Not before Stripe has forgotten the key (fix round 2, F2). The retry
    // sends the SAME key, and inside its lifetime Stripe answers with the
    // original, now-failed refund: every attempt in that window would
    // fail and spend the retry budget, so the debt would exhaust and alert
    // before a refund could ever be made. So the retry waits out the
    // window, counted from the refund's creation (the key's first use) plus
    // a margin, and starts with its whole budget: attempts 0, as a debt
    // that has never been tried.
    //
    // The restart is why the allocation carries the reopen's marker: the
    // recovery's audit must still say an earlier refund failed, and the
    // next late failure must find the debt already reopened (above). The
    // mark is added to the existing slice, so an officer's earlier "Try the
    // card again" mark (`rearmedAt`) survives the reopen.
    const reopened = await tx.paymentRecoveryOperation.updateMany({
      where: { id: owed.id, status: PaymentRecoveryOperationStatus.SUCCEEDED },
      data: {
        allocationPlan: organiserChildRefundMarkedPlan(owed.allocationPlan, { reopenedAfterRefundId: refund.id }),
        // PENDING, not FAILED: owed and claimable again, not a terminal
        // failure (`INV-PAY-056` keeps that one route).
        status: PaymentRecoveryOperationStatus.PENDING,
        attempts: 0,
        nextRetryAt: reopenedRetryAt(refund, new Date()),
        succeededAt: null,
        lastError: `Stripe reported refund ${refund.id} as ${refund.status} after it was recorded`,
      },
    });
    return reopened.count === 1
      ? { ...taken, debt: { kind: "reopened" } as const }
      : { ...taken, debt: { kind: "left", status: owed.status } as const };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  const logged = { stripeRefundId: refund.id, paymentId: row.paymentId, reversedCents, organiserChildRefundKey: metadataKey };
  switch (debt.kind) {
    case "nothing":
      break;
    case "refused-before-its-row":
      logger.warn(logged, "Stripe refused an organiser child refund before its own row was written; it is recorded refused, so its debt stays owed when the refund's record arrives (ALP-889)");
      break;
    case "no-debt-key":
      logger.error(logged, "An organiser child refund Stripe had accepted then failed; it is taken back out. It names no refund debt, so nothing is owed again here (#3653)");
      break;
    case "paid-another-way":
      logger.error(logged, 'An organiser child refund Stripe had accepted then failed; its debt was closed "Paid another way", so it is not sent again (INV-PAY-142)');
      break;
    case "reopened":
      logger.error(logged, "An organiser child refund Stripe had accepted then failed; its debt is reopened, so the refund is owed again (#3653)");
      break;
    case "dead":
      logger.error({ ...logged, operationId: debt.operation.id }, "A retried organiser child refund Stripe had accepted then failed too; its debt is raised dead for an officer, not reopened again (INV-PAY-114)");
      // The route's finance alert, once: only the claim's winner gets here.
      if (format) await alertExhaustedPaymentRecoveryOperation(debt.operation, debt.message, format);
      break;
    case "left":
      logger.error({ ...logged, debtStatus: debt.status }, "An organiser child refund Stripe had accepted then failed; it is taken back out. Its debt was not recorded as made, so it is left as it stands (#3653)");
      break;
  }
  return reversedCents;
}

/**
 * ALP-889: a refusal Stripe reports for an organiser child's refund BEFORE the
 * executor has written the refund's row (the event outran the record, or the
 * worker died between Stripe's answer and its record). The webhook's
 * `recordRefusedCardRefund` hands it here when it knows no row and the refund
 * names an organiser child debt's key. Resolves the debt by that key - its
 * payment and intent are frozen when it is reserved - and records the refund
 * REFUSED against the debt's payment through the one writer above, under its
 * locks. Answers whether the refund matched a debt on its own card payment;
 * one that does not is not written.
 */
export async function recordFirstSeenOrganiserChildRefusal(refund: Stripe.Refund): Promise<boolean> {
  const key = refund.metadata?.organiserChildRefundKey ?? null;
  if (!key || !isOrganiserChildRefundKey(key) || !isRefusedRefundStatus(refund.status)) return false;
  const debt = await prisma.paymentRecoveryOperation.findUnique({
    where: { idempotencyKey: key },
    select: { paymentId: true, paymentIntentId: true },
  });
  if (!debt || debt.paymentIntentId !== stripeReferenceId(refund.payment_intent)) return false;
  await recordOrganiserChildRefundStatus(
    { paymentId: debt.paymentId, stripePaymentIntentId: debt.paymentIntentId },
    refund,
    { refusedBeforeItsRow: true },
  );
  return true;
}

/**
 * #3653: plan (or read back) one refund per paid child and run each now. Returns
 * the cents each child's refund has ACTUALLY returned - a debt still owed after
 * this run (Stripe failed, or another worker holds it) reads as nothing yet,
 * exactly as the legacy path zeroes its view when its refund fails. The debts
 * stay owed; the recovery cron completes them and alerts on exhaustion.
 */
export type OrganiserCancelChildRefunds = {
  /** Cents each child's refund has actually returned. */
  refunded: Map<string, number>;
  /** Cents each child is owed by a debt this run could not complete. */
  owed: Map<string, number>;
};

export async function refundOrganiserCancelChildren({
  settlementId,
  organiserBookingId,
  firstChild,
  activeChildStatuses,
  todayAtClub,
  format,
  actorMemberId,
}: {
  settlementId: string;
  organiserBookingId: string;
  firstChild: { checkIn: Date; lodgeId: string } | null;
  activeChildStatuses: readonly BookingStatus[];
  todayAtClub: CalendarDate;
  format: ClubFormat;
  actorMemberId: string | null;
}): Promise<OrganiserCancelChildRefunds> {
  // All children share the organiser's lodge (one booking = one lodge,
  // ADR-001). Read OUTSIDE the plan's lock(1) transaction (`INV-LOCK-004`).
  const policy = firstChild
    ? await loadCancellationPolicy(firstChild.checkIn, firstChild.lodgeId)
    : [];
  const plan = await planOrganiserCancelChildRefunds({
    settlementId,
    organiserBookingId,
    activeChildStatuses,
    daysUntilCheckIn: firstChild ? daysUntilDate(firstChild.checkIn, todayAtClub) : 0,
    policy,
    actorMemberId,
  });
  const refunded = new Map<string, number>();
  const owed = new Map<string, number>();
  for (const [childId, cents] of plan) {
    const key = buildOrganiserChildCancellationRefundKey(settlementId, childId);
    const debt = await prisma.paymentRecoveryOperation.findUnique({ where: { idempotencyKey: key } });
    if (!debt) continue;
    if (organiserChildRefundMade(debt) || (await runOrganiserChildRefundDebtNow(debt.id, format))) refunded.set(childId, cents);
    else owed.set(childId, cents);
  }
  return { refunded, owed };
}

/**
 * #3973: run an organiser child refund debt now and answer whether Stripe has
 * made it, by the debt's own status re-read afterwards, never the run's answer
 * (`organiserChildRefundMade`). A re-read that fails answers "not made": the
 * debt stays owed for the recovery runner, and no caller reports a refund that
 * may not exist or fails after the refund over a database blip.
 */
export async function runOrganiserChildRefundDebtNow(debtId: string, format: ClubFormat): Promise<boolean> {
  await runPaymentRecoveryOperationNow(debtId, format);
  const after = await prisma.paymentRecoveryOperation
    .findUnique({ where: { id: debtId }, select: { status: true } })
    .catch(() => null);
  return organiserChildRefundMade(after);
}

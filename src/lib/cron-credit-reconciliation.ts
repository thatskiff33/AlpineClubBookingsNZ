import { BOOKING_ISSUED_CREDIT_TYPES } from "@/lib/member-credit-booking-rows";
import { prisma } from "./prisma";
import { readMemberCreditBalances, sumOutstandingCreditCents } from "@/lib/member-credit-balances";
import { isXeroConnected } from "./xero-token-store";
import logger from "@/lib/logger";
import { adminAnchorHref, adminHref } from "@/lib/admin-hubs";
import { reportCronError } from "@/lib/observability-bridge";
import {
  REFUND_CREDIT_NOTE_GRACE_HOURS,
  getRefundsMissingXeroCreditNotes,
} from "@/lib/xero-admin-health";
import { readRefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";
import { readCardRefundVoidsToAnswer, markSpareCardRefundVoids } from "@/lib/card-refund-void-scan";
import { findOrphanedAppliedCredits } from "@/lib/orphaned-applied-credit-backfill";
import { queueWaitingPaidAnotherWayNotesForPayment } from "@/lib/paid-another-way-receipt-note";
import { recoverLostLateCaptureRecordsForPayment } from "@/lib/late-capture-record-recovery";
import { findPaymentsWithUnrecordedLateCaptures } from "@/lib/late-capture-unrecorded-refunds";
import { findUnrecordedRefundNoteOperation } from "@/lib/xero-refund-note-in-flight";
import { findUnansweredRefundNote } from "@/lib/xero-unanswered-write";
import {
  enqueueXeroRefundCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "@/lib/xero-operation-outbox";

/**
 * Daily check that the app's own account credit records are consistent.
 *
 * LOCAL ONLY. It reads the `MemberCredit` ledger and the payment rows beside
 * it; it does NOT compare any balance with Xero's unallocated credit notes.
 * It reports, to the error log and Sentry:
 * - members whose credit balance is negative;
 * - cancelled bookings still holding applied credit (#1547), never healed here;
 * - refunded card payments with no Xero refund credit note recorded locally,
 *   and re-queues the note each one is missing;
 * - card refunds whose Xero credit note was voided, which wait for an officer
 *   and are never re-queued (#6010, `INV-ADDPAY-069`).
 * When Xero is connected it also logs how many credit rows carry a Xero credit
 * note id, for a person to review. That count is not a comparison.
 *
 * The first two also appear on the Stuck States page
 * (`stuck-state-money-signals.ts`, #4910, `INV-PAY-166`).
 */
export async function reconcileCreditBalances(): Promise<{
  membersWithCredit: number;
  totalCreditCents: number;
  discrepancies: number;
  refundsMissingXeroCreditNotes: number;
  orphanedAppliedCredits: number;
}> {
  // Get per-member credit balances from local ledger
  const balances = await readMemberCreditBalances();

  const membersWithCredit = balances.filter((b) => b.balanceCents > 0).length;

  const totalCreditCents = sumOutstandingCreditCents(balances);

  // Check for negative balances (should never happen — indicates a bug)
  const negativeBalances = balances.filter((b) => b.balanceCents < 0);

  const discrepancies = negativeBalances.length;

  // #4149 / #4170: a late capture whose record was lost, checked from its own
  // list first - its refund is outside the note-eligible cash, so its payment
  // may never show the gap the list below reads. Recovered first, so the gap
  // read after it is already right.
  const lateCaptureLostRecordChecks = await recoverLostLateCaptureRecordsNightly();

  // #6010 (`INV-ADDPAY-069`): a voided note the payment's other notes already
  // cover is marked spare before the gaps are read, so it cannot hold back the
  // payment's next refund.
  await alertOnCardRefundVoidsNightly();

  const refundsMissingCreditNotes = await getRefundsMissingXeroCreditNotes({
    limit: 50,
  });

  if (refundsMissingCreditNotes.count > 0) {
    // F4 (#1354) self-heal: re-enqueue the uncovered delta for each flagged
    // payment. #2902 (INV-PAY-050): the amount asked for is the CASH
    // uncovered delta (provider-backed PaymentRefund evidence minus covered
    // notes), never the aggregate refundedAmountCents mirror — the mirror
    // also counts account-credit dispositions, and passing it minted
    // fictitious refund notes plus Stripe-bank payments for cancellations
    // that returned no cash. The enqueue re-caps against the same cash
    // evidence and is correlation-key-deduped, the execution path recomputes
    // coverage and cash evidence again at execution time, and the #1353 floor
    // keeps refundedAmountCents from being rewritten down — so a historically
    // swallowed delta converges to exactly one corrective note, and repeats
    // collapse into the existing PENDING operation. Alerting below is
    // unchanged: operators still see the divergence until the books actually
    // heal.
    //
    // #3924 rounds 7 and 8 (money M1, `INV-PAY-122`): what it asks for here is
    // a CARD note, settled from the Stripe account. Bank cash a "Paid another
    // way" close sent back is answered only by that close's own bank-transfer
    // note; the part of the gap its own notes do not yet cover - by the same
    // coverage the gap counts (`paidAnotherWayUncoveredCents`) - is taken off
    // the ask, never filled with card money. The close's note is retried as
    // its own row. Round 9: and a close whose note waits for a late capture's
    // receipt, whose note step failed after the receipt reached Xero, has that
    // step run again here - idempotent, under the approval task's row lock.
    //
    // #4149 (`INV-PAY-106`): a late capture whose automatic refund went out
    // while its record did not is not yet a known late capture, so its refund
    // reads as part of this gap. Its record is written first, which takes the
    // refund out of the note-eligible cash, and the card ask is re-read from
    // the gap after it; a payment whose late captures cannot be checked
    // tonight gets no card note.
    //
    // #4688 (`INV-INT-035`): nor does a payment on which Xero holds a refund
    // note the app could not record (its record lost its wait). The gap read
    // above leaves that note out, so it may BE the gap: no note is queued for
    // the payment, a close's or a card one, until an officer resolves it by
    // hand. It stays in the alert below.
    //
    // ALP-1198 (`INV-INT-058`): nor one whose note Xero never answered for: that
    // note may be the gap too, until an officer retries or resolves it.
    //
    // #6010 (`INV-ADDPAY-069`): nor is a note a person voided in Xero made
    // again. What it holds back is out of the ask (`cardNoteRaisableCents`), and
    // a payment with nothing else to raise is not in this list at all: an
    // officer answers for it on Stuck States.
    let reEnqueued = 0;
    for (const missing of refundsMissingCreditNotes.payments) {
      const lostRecords =
        lateCaptureLostRecordChecks.get(missing.paymentId) ??
        (await recoverLostLateCaptureRecordsForPayment(missing.paymentId));
      const unrecordedNote = await findUnrecordedRefundNoteOperation(missing.paymentId);
      if (unrecordedNote) {
        logger.warn(
          { paymentId: missing.paymentId, unrecordedOperationId: unrecordedNote.id },
          "Self-heal queued no refund credit note: Xero holds a note on this payment the app could not record; resolve its operation by hand first (#4688)"
        );
        continue;
      }
      const unansweredNote = await findUnansweredRefundNote(missing.paymentId);
      if (unansweredNote) {
        logger.warn(
          { paymentId: missing.paymentId, unansweredOperationId: unansweredNote.id },
          "Self-heal queued no refund credit note: Xero never answered for a note on this payment, which may be there; check Xero, then retry or resolve its operation first (ALP-1198)"
        );
        continue;
      }
      if (missing.paidAnotherWayUncoveredCents > 0) {
        try {
          reEnqueued += await queueWaitingPaidAnotherWayNotesForPayment(missing.paymentId);
        } catch (err) {
          logger.error(
            { err, paymentId: missing.paymentId },
            "Failed to queue the refund note a paid-another-way close waits for"
          );
        }
      }
      if (lostRecords.unresolved) continue;
      try {
        // A recovered record took its refund out of the gap read above, so the
        // card ask is sized from the gap as it stands now (#4149).
        const gap =
          lostRecords.recovered.length > 0
            ? await readRefundCreditNoteGap({
                id: missing.paymentId,
                bookingId: missing.bookingId,
                refundedAmountCents: missing.refundedAmountCents,
              })
            : missing;
        const cardAskCents = gap.cardNoteRaisableCents;
        if (cardAskCents <= 0) continue;
        const queued = await enqueueXeroRefundCreditNoteOperation(
          missing.paymentId,
          cardAskCents
        );
        if (queued.queueOperationId) {
          reEnqueued += 1;
        }
      } catch (err) {
        logger.error(
          { err, paymentId: missing.paymentId },
          "Failed to re-enqueue missing Xero refund credit note delta"
        );
      }
    }
    if (reEnqueued > 0 && (await isXeroConnected())) {
      void kickQueuedXeroOutboxOperationsIfConnected({ limit: reEnqueued }).catch(
        (err) =>
          logger.error(
            { err },
            "Failed to kick Xero outbox worker after credit-note self-heal re-enqueue"
          )
      );
    }
    // Cron context: the scoped bridge logs at error AND pages Sentry (deduped).
    reportCronError({
      tag: "credit-reconciliation:refunds-missing-credit-notes",
      message: `${refundsMissingCreditNotes.count} refunded Stripe payment(s) are missing Xero refund credit notes`,
      context: {
        alert: "REFUNDS_MISSING_XERO_CREDIT_NOTES",
        count: refundsMissingCreditNotes.count,
        graceHours: REFUND_CREDIT_NOTE_GRACE_HOURS,
        samplePayments: refundsMissingCreditNotes.payments.map((payment) => ({
          paymentId: payment.paymentId,
          bookingId: payment.bookingId,
          refundedAmountCents: payment.refundedAmountCents,
          cashRefundedCents: payment.cashRefundedCents,
          uncoveredCents: payment.uncoveredCents,
          refundedAt: payment.refundedAt,
        })),
        href: adminHref("xero"),
      },
    });
  }

  if (negativeBalances.length > 0) {
    logger.error(
      {
        count: negativeBalances.length,
        memberIds: negativeBalances.map((b) => b.memberId),
      },
      "Members with negative credit balance detected"
    );

    // Cron context: the scoped bridge logs at error AND pages Sentry (deduped).
    reportCronError({
      tag: "credit-reconciliation:negative-credit-balances",
      message: `${negativeBalances.length} member(s) have negative credit balances — investigate immediately`,
      context: {
        alert: "CREDIT_BALANCE_DISCREPANCY",
        count: negativeBalances.length,
        memberIds: negativeBalances.map((b) => b.memberId),
      },
    });
  }

  // #1547 detection (alert-only, NO auto-heal): a CANCELLED booking holding a
  // never-restored BOOKING_APPLIED credit is money silently lost. Pre-fix
  // orphans are healed by scripts/backfill-orphaned-applied-credits.ts; AFTER
  // the fix any hit means a NEW credit-restore regression, so paying it out
  // here would mask the bug (owner decision). Alert and stop.
  const orphaned = await findOrphanedAppliedCredits();
  if (orphaned.findings.length > 0) {
    const count = orphaned.findings.length;
    const bookingIds = orphaned.findings.map((f) => f.bookingId);
    logger.error(
      { count, bookingIds },
      "Cancelled bookings with orphaned applied credit detected"
    );
    reportCronError({
      tag: "credit-reconciliation:orphaned-applied-credits",
      message: `${count} cancelled booking(s) hold applied account credit that was never restored — a NEW credit-restore regression (#1547); diagnose before healing with scripts/backfill-orphaned-applied-credits.ts`,
      context: {
        alert: "ORPHANED_APPLIED_CREDITS",
        count,
        sample: orphaned.findings.slice(0, 10).map((f) => ({
          bookingId: f.bookingId,
          memberId: f.memberId,
          appliedCreditCents: f.appliedCreditCents,
        })),
      },
    });
  }

  // If Xero is connected, log basic stats for manual reconciliation
  try {
    if (await isXeroConnected()) {
      // Count credits that reference Xero credit notes
      const creditsWithXero = await prisma.memberCredit.count({
        where: {
          xeroCreditNoteId: { not: null },
          type: { in: [...BOOKING_ISSUED_CREDIT_TYPES] },
        },
      });

      logger.info(
        {
          membersWithCredit,
          totalCreditCents,
          creditsWithXeroCreditNotes: creditsWithXero,
        },
        "Credit reconciliation: Xero credit note count logged for manual review"
      );
    }
  } catch (err) {
    logger.error({ err }, "Failed to check Xero connection during reconciliation");
  }

  logger.info(
    {
      membersWithCredit,
      totalCreditCents,
      discrepancies,
      refundsMissingXeroCreditNotes: refundsMissingCreditNotes.count,
      orphanedAppliedCredits: orphaned.findings.length,
    },
    "Credit reconciliation complete"
  );

  return {
    membersWithCredit,
    totalCreditCents,
    discrepancies,
    refundsMissingXeroCreditNotes: refundsMissingCreditNotes.count,
    orphanedAppliedCredits: orphaned.findings.length,
  };
}

/**
 * #6010 (`INV-ADDPAY-069`): the nightly half of the card refunds whose Xero
 * credit note was voided. Marks the spare ones, then alerts on those an officer
 * has not answered. The alert carries a count and payment ids only: never a
 * member's name or email, nor any note's text. Never throws.
 */
async function alertOnCardRefundVoidsNightly(): Promise<void> {
  try {
    await markSpareCardRefundVoids();
    const { items: waiting, unreadPaymentIds } = await readCardRefundVoidsToAnswer();
    if (waiting.length + unreadPaymentIds.length === 0) return;
    // Cron context: the scoped bridge logs at error AND pages Sentry (deduped).
    reportCronError({
      tag: "credit-reconciliation:card-refund-voids-to-answer",
      message: `${waiting.length} card refund credit note(s) voided or retired are waiting for an officer's answer${unreadPaymentIds.length > 0 ? `, and ${unreadPaymentIds.length} payment(s) could not be checked` : ""}`,
      context: {
        alert: "CARD_REFUND_VOIDS_TO_ANSWER",
        count: waiting.length,
        paymentIds: [...new Set(waiting.map((item) => item.paymentId))],
        unreadPaymentIds,
        href: adminAnchorHref("stuck-states", "card-refund-voids"),
      },
    });
  } catch (err) {
    logger.error({ err }, "Could not check the voided card refund credit notes waiting for an officer (#6010)");
  }
}

/**
 * The nightly lost-record check over its own list
 * (`findPaymentsWithUnrecordedLateCaptures`), each payment's answer kept so the
 * gap loop neither checks it twice nor notes one it could not check. Never throws.
 */
async function recoverLostLateCaptureRecordsNightly(): Promise<
  Map<string, Awaited<ReturnType<typeof recoverLostLateCaptureRecordsForPayment>>>
> {
  const checked = new Map<string, Awaited<ReturnType<typeof recoverLostLateCaptureRecordsForPayment>>>();
  try {
    for (const paymentId of await findPaymentsWithUnrecordedLateCaptures(new Date())) {
      checked.set(paymentId, await recoverLostLateCaptureRecordsForPayment(paymentId));
    }
  } catch (err) {
    logger.error({ err }, "Could not list late captures whose record may be lost; the refund-note gap list still checks its own (#4149)");
  }
  return checked;
}

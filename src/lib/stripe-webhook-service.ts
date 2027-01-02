import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { receiptCaptureTime } from "@/lib/stripe-capture-date";
import { postBookingReceipts, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { bookingAmountOwedCents, bookingWorthCents } from "@/lib/booking-payment-state";
import { bookingOwner, bookingOwnerEmail } from "@/lib/booking-owner";
import { isPaidLikeBookingStatus } from "@/lib/booking-status";
import { prisma } from "@/lib/prisma";
import { listRefundsForCharge, listRefundsForPaymentIntent, processRefund } from "@/lib/stripe";
import { markBookingPaymentSucceeded, markBookingSetupIntentSucceeded } from "@/lib/payment-reconciliation";
import { classifySucceededSetupIntentCard } from "@/lib/setup-intent-card";
import { isXeroConnected } from "@/lib/xero-token-store";
import { kickQueuedXeroOutboxOperationsIfConnected } from "@/lib/xero-operation-outbox";
import { releaseXeroSupplementaryInvoiceForCapturedPaymentIntent } from "@/lib/xero-supplementary-invoice-late-capture";
import { queueRecordedCardRefundNotes, RecordedCardRefundNoteEnqueueError } from "@/lib/recorded-card-refund-notes";
import { settleListedDashboardRefunds } from "@/lib/card-refund-dashboard-answer-store";
import { sendDashboardRefundMatchedAlerts } from "@/lib/dashboard-refund-match-alert";
import { alertLateWholeCardRefunds } from "@/lib/card-refund-late-whole-alert";
import { stripeReferenceId } from "@/lib/stripe-references";
import { isLateCaptureRefundedBookingStatus } from "@/lib/additional-payment-chase";
import { reportWebhookError } from "@/lib/observability-bridge";
import {
  sendAdminPaymentFailureAlert,
  sendSetupIntentFailedEmail,
} from "@/lib/email";
import { queueInvoiceAndDeliverPaidConfirmation } from "@/lib/paid-booking-confirmation-after-commit";
import { recordWebhookLog } from "@/lib/webhook-log";
import { recordRefusedCardRefund } from "@/lib/card-refund-status-sync";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { queueXeroInvoiceForPaidBooking } from "@/lib/xero-booking-invoice-queue";
import { deriveBookingAppliedCreditCents } from "@/lib/member-credit";
import { findCompletedHandBackForLateCapture } from "@/lib/deleted-booking-modification-payment";
import {
  acknowledgeSettledLateNotice,
  reportWithheldLateCaptureRefund,
} from "@/lib/cancelled-booking-late-capture";
import { CANCELLED_BOOKING_LATE_CAPTURE_REASON } from "@/lib/cancellation-settled-money";
import { holdLateCaptureDisputeRefused, holdLateCaptureForTreasurerIfRequired, holdLateCaptureOwedToAnotherRefund, holdLateCaptureRefusedByStripe, holdLateCaptureReservationRefused } from "@/lib/late-capture-refund-hold";
import { queueLateCaptureRefundCreditNote } from "@/lib/late-capture-refund-credit-note";
import {
  describeLateCaptureFromBooking,
  finishAutomaticLateCaptureRefund,
  recoverLostLateCaptureRecord,
  type LateCaptureIdentity,
} from "@/lib/late-capture-record-recovery";
import { refundLateCaptureFromOwnCharge } from "@/lib/late-capture-own-charge-refund";
import Stripe from "stripe";
import logger from "@/lib/logger";
import { ADDITIONAL_ASK_INTENT_TYPE } from "@/lib/ordinary-ask-request";
import { logAudit } from "@/lib/audit";
import {
  findPaymentTransactionByIntentId,
  markPaymentIntentTransactionFailed,
  markPaymentIntentTransactionSucceeded,
  syncRefundsFromStripeCharge,
  upsertPaymentIntentTransaction,
} from "@/lib/payment-transactions";
import {
  completeCanceledSupersededPaymentIntentRecovery,
  getStripePaymentMethodId,
  queueSupersededPaymentIntentRefundRecovery,
} from "@/lib/payment-recovery";
import {
  applyGroupSettlementSucceeded,
  type GroupSettlementAppliedResult,
  markGroupSettlementIntentFailed,
  markGroupSettlementIntentRefunded,
} from "@/lib/group-settlement";
import { adoptSavedCardChargeAttemptForIntent } from "@/lib/saved-card-charge-settle";
import {
  alertGroupSettlementFoundRefunded,
  alertPaidGroupIfAlreadyRefunded,
  alertPaidGroupSettlementRefundedOnce,
  alertSupersededGroupSettlementIntent,
  isLiveSupersededGroupRefund,
  SUPERSEDED_REFUND_REASON,
} from "@/lib/group-settlement-refund-alert";
import {
  catchUpSupersededGroupRefund,
  recordHandMadeSupersededGroupRefunds,
  recordSupersededGroupRefund,
  reserveSupersededGroupRefund,
  supersededGroupRefundKey,
} from "@/lib/superseded-group-refund-journal";
import { organiserBookingPaidByIntent } from "@/lib/group-settlement-children";
import { GROUP_SETTLEMENT_INTENT_TYPE, appPaymentIntentRoute } from "@/lib/stripe-app-intent-metadata";
import { recordUnmatchedAppStripePayment, recordUnrecognisedStripePayment } from "@/lib/unrecognised-stripe-payment";
import { recordStripeDispute } from "@/lib/stripe-dispute";
import { claimWebhookEventLease, completeWebhookEventLease, releaseWebhookEventLease } from "@/lib/webhook-claim-lease";
import { PaymentStatus, PaymentTransactionKind } from "@prisma/client";
import { isCapturedTransactionStatus, isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { keyAfterStripeRefusals, refusedRefundMessage } from "@/lib/refused-card-refund-retry";
import { formatCents } from "@/lib/utils";
import type { ClubFormat } from "@/lib/club-format";
import { clubFormatValues } from "@/lib/club-format-server";

type JsonRouteResult = {
  body: unknown;
  init?: ResponseInit;
};

function jsonResult(body: unknown, init?: ResponseInit): JsonRouteResult {
  return { body, init };
}

export async function processStripeWebhookEvent(
  event: Stripe.Event
): Promise<JsonRouteResult> {
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  const webhookStart = Date.now();
  let claimedEvent = false;
  // F16 fence (#1887): the processingStartedAt we claimed. Both the COMPLETED
  // stamp and the failure release key on it so we only ever complete/release the
  // lease WE own — a slow original that outlived its lease cannot clobber a
  // takeover successor's fresh claim, and vice versa.
  let leaseToken: Date | null = null;

  try {
    // Idempotency: claim this event under the shared processing lease
    // (`INV-INT-039`; F16, #1887).
    const claim = await claimWebhookEventLease({
      source: "stripe",
      eventId: event.id,
      eventType: event.type,
      now: new Date(webhookStart),
    });
    if (claim.outcome === "duplicate_completed") {
      // A prior delivery already finished this event; a bare ACK is safe.
      return jsonResult({ received: true });
    }
    if (claim.outcome === "in_progress") {
      // A sibling attempt holds the lease (or its claim was raced away). Force
      // the provider to redeliver rather than ACK an unfinished event.
      // Telemetry (F16 LOW, #1887): this legitimate concurrent-redelivery 500
      // would otherwise be invisible — it returns before the success/failure
      // recordWebhookLog paths — so log it explicitly. Best-effort; a logging
      // failure must not change the 500.
      try {
        await recordWebhookLog({
          source: "stripe",
          eventType: event.type,
          eventId: event.id,
          status: "failure",
          durationMs: Date.now() - webhookStart,
          error: "Concurrent delivery already in progress (lease held); forcing provider retry",
        });
      } catch (logError) {
        logger.error(
          { err: logError, eventId: event.id, eventType: event.type },
          "Failed to record in-progress Stripe webhook lease contention",
        );
      }
      return jsonResult(
        { error: "Webhook processing already in progress" },
        { status: 500 },
      );
    }
    claimedEvent = true;
    leaseToken = claim.leaseToken;

    // Every handler below MUST be idempotent: the lease permits a concurrent
    // reprocess on lease expiry (a crashed attempt is taken over and replayed),
    // so a handler may legitimately run more than once for the same event.
    switch (event.type) {
      case "payment_intent.succeeded":
        await handlePaymentIntentSucceeded(
          event.data.object as Stripe.PaymentIntent,
          event,
          format
        );
        break;

      case "payment_intent.payment_failed":
        await handlePaymentIntentFailed(
          event.data.object as Stripe.PaymentIntent,
          event,
          format
        );
        break;

      case "payment_intent.canceled":
        await handlePaymentIntentCanceled(
          event.data.object as Stripe.PaymentIntent
        );
        break;

      case "payment_intent.requires_action":
        await handlePaymentIntentRequiresAction(
          event.data.object as Stripe.PaymentIntent
        );
        break;

      case "payment_intent.processing":
        await handlePaymentIntentProcessing(
          event.data.object as Stripe.PaymentIntent
        );
        break;

      case "setup_intent.succeeded":
        await handleSetupIntentSucceeded(
          event.data.object as Stripe.SetupIntent
        );
        break;

      case "setup_intent.setup_failed":
        await handleSetupIntentFailed(
          event.data.object as Stripe.SetupIntent
        );
        break;

      case "setup_intent.canceled":
        await handleSetupIntentCanceled(
          event.data.object as Stripe.SetupIntent
        );
        break;

      case "charge.refunded":
        await handleChargeRefunded(event.data.object as Stripe.Charge, format);
        break;

      case "refund.failed": // #4104 (`INV-PAY-128`): a refund Stripe accepted and failed later is owed again.
      case "refund.updated":
      case "charge.refund.updated":
        await recordRefusedCardRefund(event.data.object as Stripe.Refund);
        break;

      // #4911 (`INV-PAY-154`): one record and two Finance alerts per dispute;
      // the record holds the capture's refunds and credits. Never a refund.
      case "charge.dispute.created":
      case "charge.dispute.funds_withdrawn":
      case "charge.dispute.funds_reinstated":
      case "charge.dispute.closed":
        await recordStripeDispute(event.data.object as Stripe.Dispute, event, format);
        break;

      default:
        // Unhandled event type - log but don't error
        logger.info({ eventType: event.type }, "Unhandled Stripe event type");
    }

    // F16 (#1887): mark the lease COMPLETED so a later redelivery is ACKed as a
    // true duplicate. Done only after every handler above returned, so a crash
    // before here leaves the claim PROCESSING and the event recoverable via
    // lease takeover. Fenced on our leaseToken: after a takeover it is a no-op,
    // and the successor completes its own lease.
    await completeWebhookEventLease({ source: "stripe", eventId: event.id, leaseToken });

    // OBS-08: Record successful webhook processing
    await recordWebhookLog({
      source: "stripe",
      eventType: event.type,
      eventId: event.id,
      status: "success",
      durationMs: Date.now() - webhookStart,
    });

    return jsonResult({ received: true });
  } catch (error) {
    // `leaseToken` is set iff we claimed (claimedEvent), so guarding on it both
    // satisfies the type narrowing and preserves the "only release what we
    // claimed" contract.
    if (claimedEvent && leaseToken) {
      try {
        // Fenced on our leaseToken (F16 fence, #1887): release ONLY the lease
        // we still own, never a successor's live claim or a completed event.
        await releaseWebhookEventLease({ source: "stripe", eventId: event.id, leaseToken });
      } catch (cleanupError) {
        logger.error(
          { err: cleanupError, eventId: event.id, eventType: event.type },
          "Failed to release processed Stripe webhook event claim after handler failure"
        );
      }
    }

    reportWebhookError({
      tag: `stripe:${event.type}`,
      err: error,
      message: "Error processing webhook event",
      context: { eventType: event.type },
    });

    // OBS-08: Record failed webhook processing
    try {
      await recordWebhookLog({
        source: "stripe",
        eventType: event.type,
        eventId: event.id,
        status: "failure",
        durationMs: Date.now() - webhookStart,
        error: error instanceof Error ? error.message : String(error),
      });
    } catch (logError) {
      logger.error(
        { err: logError, eventId: event.id, eventType: event.type },
        "Failed to record failed Stripe webhook delivery"
      );
    }

    return jsonResult({ error: "Webhook handler failed" }, { status: 500 });
  }
}

/**
 * #3267 (`INV-PAY-055`): an intent the ledger does not know may be a saved-card
 * charge attempt whose POST executed but whose response was lost — the row is
 * PENDING with no intent id. Two things link it to this event: the idempotency
 * key Stripe stamps on the event (`event.request.idempotency_key`), which the
 * row stores on `reference`, and — when `event.request` is null, as on an
 * asynchronous capture and every redelivery of it — the attempt row id a
 * `_v2` attempt's metadata carries (#4646). New attempts mint `_v2` (#4682); original-key rows are not adopted from metadata. Adopt it,
 * forward only, so the handler that follows finds the row by intent id like
 * any other. The `event` is threaded in for the key; see
 * `adoptSavedCardChargeAttemptForIntent`.
 */
async function adoptUnknownIntentsAttemptRow(
  paymentIntent: Stripe.PaymentIntent,
  event: Stripe.Event,
  bookingId: string,
) {
  const adopted = await adoptSavedCardChargeAttemptForIntent({
    journal: await resolveBookingMoneyPostingContext(),
    paymentIntent,
    bookingId,
    idempotencyKey: event.request?.idempotency_key,
    metadata: paymentIntent.metadata,
  });
  if (!adopted) return null;
  return findPaymentTransactionByIntentId({ paymentIntentId: paymentIntent.id });
}

/**
 * Handle successful payment - confirm the booking or record additional modification payment.
 */
async function handlePaymentIntentSucceeded(
  paymentIntent: Stripe.PaymentIntent,
  event: Stripe.Event,
  format: ClubFormat,
) {
  // #4532 (`INV-INT-032`): a payment the app did not create - a Payment Link, a
  // Checkout page or a dashboard charge - carries none of the app's metadata, so
  // no path below claims it. It is recorded and alerted once, and the event
  // completes; it never reaches a booking or Xero.
  const route = appPaymentIntentRoute(paymentIntent.metadata);
  if (route === null) {
    await recordUnrecognisedStripePayment(paymentIntent, event, format);
    return;
  }

  // Group ORGANISER_PAYS settlement: one combined intent settles many child
  // bookings, so it carries groupBookingId (not bookingId) and is reconciled by
  // its own handler before the per-booking path below.
  if (route.kind === "group_settlement") {
    const applied = await applyGroupSettlementSucceeded(groupSettlementCapture(paymentIntent), format);
    if (settledNothing(applied.outcome)) {
      await refundSupersededGroupSettlementIntent(paymentIntent, applied.outcome, format);
    } else {
      await finishGroupPaymentNotOwedBack(paymentIntent, applied, format);
    }
    return;
  }

  // #4647: the route carries the non-empty booking id, so there is no
  // "succeeded with no bookingId" case left to handle here.
  const { bookingId } = route;

  if (
    await queueSupersededPaymentIntentRefundRecovery(paymentIntent)
  ) {
    logger.warn(
      { bookingId, paymentIntentId: paymentIntent.id },
      "Superseded PaymentIntent succeeded; queued refund recovery instead of confirming booking"
    );
    return;
  }

  // Check if this is an additional modification payment
  if (paymentIntent.metadata?.type === ADDITIONAL_ASK_INTENT_TYPE) {
    await handleAdditionalModificationPaymentSucceeded(paymentIntent, bookingId, format);
    return;
  }

  // #5240: an adoption that writes the capture flags it as new money for the settle below (`unsettled-capture-marker.ts`).
  // #4624 review: re-read after a failed adoption - a saved-card charge's own settle may just have written the intent on its row.
  const paymentTransaction =
    (await findPaymentTransactionByIntentId({ paymentIntentId: paymentIntent.id })) ??
    (await adoptUnknownIntentsAttemptRow(paymentIntent, event, bookingId)) ??
    (await findPaymentTransactionByIntentId({ paymentIntentId: paymentIntent.id }));

  // #4624 (`INV-INT-033`): the app's own intent, but no PRIMARY row to settle it with - money taken that nothing records.
  if (!paymentTransaction || paymentTransaction.kind !== PaymentTransactionKind.PRIMARY) {
    await recordUnmatchedAppStripePayment(paymentIntent, event, format, { bookingId, matchedKind: paymentTransaction?.kind ?? null });
    return;
  }

  const bookingRecord = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      member: true,
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      organisation: { select: { name: true, email: true } },
      payment: true,
    },
  });

  if (bookingRecord?.status === "CANCELLED") {
    await handleCancelledBookingPaymentSucceeded(
      bookingRecord,
      paymentIntent,
      format
    );
    return;
  }

  // Validate webhook amount matches expected booking amount
  if (paymentTransaction.amountCents !== paymentIntent.amount) {
    logger.error(
      {
        bookingId,
        expectedCents: paymentTransaction.amountCents,
        receivedCents: paymentIntent.amount,
        paymentIntentId: paymentIntent.id,
      },
      "Stripe webhook amount mismatch - refusing to auto-apply payment"
    );
    await alertPaymentAmountMismatch(
      bookingId,
      paymentIntent.id,
      paymentTransaction.amountCents,
      paymentIntent.amount,
      "Primary booking payment",
      format
    );
    throw new Error(`Stripe payment amount mismatch for booking ${bookingId}`);
  }

  // The transaction row mirrors the intent, so the check above cannot catch
  // a *stale* intent: one minted before an unpaid-booking modification moved
  // finalPriceCents (#1161). Without this guard the capture would loop
  // forever in markBookingPaymentSucceeded's mismatch throw with no alert.
  //
  //
  // #1641 — a booking with applied account credit is charged the credit-reduced
  // EFFECTIVE amount, so accept that too (and the full price for legacy in-flight
  // intents). A stale intent from a since-changed price matches neither and is
  // still rejected. The ledger read is skipped for a full-price capture.
  // #3750: worth (price plus a recorded change fee), or that less applied credit.
  //
  // #3955 review F5 / #4211 / #4285: a capture of a PAID or COMPLETED booking is not compared with what it owes NOW (a later
  // fee or edit would refuse money taken, retried by Stripe for days): the settle only keeps or refunds it (#1992,
  // `INV-PAY-043`). Every other booking keeps the #1161 check (the recorded-settler and intent-pointer arms only silenced it
  // where the settle's #1641 check throws anyway). A reversal before the settle's lock costs one retry with no alert.
  const payment = bookingRecord?.payment;
  const capturedOnSettledBooking = !!bookingRecord && isPaidLikeBookingStatus(bookingRecord.status) && !!payment && paymentTransaction.paymentId === payment.id;
  const expectedOwedCents =
    bookingRecord && !capturedOnSettledBooking
      ? bookingAmountOwedCents({
          finalPriceCents: bookingRecord.finalPriceCents,
          changeFeeCents: bookingRecord.payment?.changeFeeCents ?? null,
          appliedCreditCents: await deriveBookingAppliedCreditCents(bookingRecord.id, prisma),
        })
      : null;
  if (
    bookingRecord &&
    expectedOwedCents !== null &&
    paymentIntent.amount !==
      bookingWorthCents({
        finalPriceCents: bookingRecord.finalPriceCents,
        changeFeeCents: bookingRecord.payment?.changeFeeCents ?? null,
      }) &&
    paymentIntent.amount !== expectedOwedCents
  ) {
    // #3955 review F7: the expected figure is what the booking owes.
    logger.error(
      {
        bookingId,
        expectedOwedCents,
        bookingFinalPriceCents: bookingRecord.finalPriceCents,
        receivedCents: paymentIntent.amount,
        paymentIntentId: paymentIntent.id,
      },
      "Stripe capture does not match the booking's current total - refusing to auto-apply payment"
    );
    await alertPaymentAmountMismatch(
      bookingId,
      paymentIntent.id,
      expectedOwedCents,
      paymentIntent.amount,
      "Primary booking payment (stale intent: booking was modified after the intent was created)",
      format
    );
    throw new Error(
      `Stripe capture amount does not match current booking total for ${bookingId}`
    );
  }

  const reconciliation = await markBookingPaymentSucceeded({
    capturedAt: receiptCaptureTime(paymentIntent),
    format,
    bookingId,
    paymentIntentId: paymentIntent.id,
    amountCents: paymentIntent.amount,
    paymentMethodId:
      typeof paymentIntent.payment_method === "string"
        ? paymentIntent.payment_method
        : paymentIntent.payment_method?.id ?? null,
    owesPaidConfirmation: true,
  });

  if (
    reconciliation.outcome === "cancelled_refunded" ||
    reconciliation.outcome === "cancelled_refund_failed"
  ) {
    logger.warn(
      {
        bookingId,
        paymentIntentId: paymentIntent.id,
        outcome: reconciliation.outcome,
      },
      "Payment succeeded but final capacity claim failed; booking cancelled"
    );
    return;
  }
  // #4300 (`INV-PAY-138`): the settle's own check refused a superseded capture
  // (an edit overtook the check above); it is the machinery's, already alerted.
  if (reconciliation.outcome === "superseded_capture") return;

  logger.info({ bookingId, paymentIntentId: paymentIntent.id, outcome: reconciliation.outcome }, `PaymentIntent reconciled: ${reconciliation.outcome}`);

  // #5433: the invoice first, then the owed confirmation a fresh PAID carries (once across every door, #772; a stop
  // leaves it to the sweep), or the unkeyed fallback; an already-paid booking is sent nothing here.
  await queueInvoiceAndDeliverPaidConfirmation(reconciliation, { bookingId, format, job: "stripe-webhook", queueInvoice: () => queueXeroInvoiceForPaidBooking({ bookingId }) });
}

/**
 * Handle failed payment - mark payment as failed.
 */
async function handlePaymentIntentFailed(
  paymentIntent: Stripe.PaymentIntent,
  event: Stripe.Event,
  format: ClubFormat,
) {
  // Group settlement intents have no per-booking payment transaction; the
  // children stay CONFIRMED (beds held) so the organiser can retry.
  if (paymentIntent.metadata?.type === GROUP_SETTLEMENT_INTENT_TYPE) {
    await markGroupSettlementIntentFailed(paymentIntent.id, PaymentStatus.FAILED);
    logger.info(
      { paymentIntentId: paymentIntent.id, groupBookingId: paymentIntent.metadata?.groupBookingId },
      "Group settlement payment failed; children remain confirmed for retry"
    );
    return;
  }

  const bookingId = paymentIntent.metadata?.bookingId;
  // #3267: a lost-response attempt whose intent FAILED is adopted too, so its
  // row ends now rather than sitting PENDING until its key expires.
  const paymentTransaction =
    (await findPaymentTransactionByIntentId({
      paymentIntentId: paymentIntent.id,
    })) ??
    (bookingId
      ? await adoptUnknownIntentsAttemptRow(paymentIntent, event, bookingId)
      : null);
  if (!paymentTransaction) {
    logger.warn(
      { paymentIntentId: paymentIntent.id, bookingId },
      "Could not find payment transaction for failed intent"
    );
    return;
  }

  const isAdditionalPayment =
    paymentTransaction.kind === PaymentTransactionKind.ADDITIONAL;
  const failureMessage =
    paymentIntent.last_payment_error?.message || "Unknown payment error";

  await markPaymentIntentTransactionFailed({
    paymentIntentId: paymentIntent.id,
  });

  logAudit({
    action: isAdditionalPayment
      ? "booking.modification.payment.failed"
      : "booking.payment.failed",
    category: "payment",
    entityType: "Booking",
    entityId: bookingId ?? undefined,
    targetId: bookingId ?? undefined,
    details: JSON.stringify({
      paymentIntentId: paymentIntent.id,
      amountCents: paymentIntent.amount,
      errorMessage: failureMessage,
    }),
  });

  logger.info({ bookingId, paymentIntentId: paymentIntent.id }, "Payment failed for booking");

  // N-04: Send admin alert for payment failure
  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      include: { member: true, organisation: { select: { name: true, email: true } } },
    });
    if (booking) {
      // #5433: awaited, so a stop before it is sent leaves the event's lease
      // open and Stripe's redelivery runs this handler, and this alert, again.
      await sendAdminPaymentFailureAlert({
        memberName: `${bookingOwner(booking).member.firstName} ${bookingOwner(booking).member.lastName}`,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        amountCents: paymentIntent.amount,
        errorMessage: failureMessage,
        paymentIntentId: paymentIntent.id,
      }, format).catch((err) =>
        logger.error({ err, bookingId }, "Failed to send admin payment failure alert")
      );
    }
  } catch (err) {
    logger.error({ err, bookingId }, "Error fetching booking for payment failure alert");
  }
}

async function handlePaymentIntentCanceled(
  paymentIntent: Stripe.PaymentIntent
) {
  // Group settlement intents have no per-booking payment transaction; record the
  // canceled state and leave the children CONFIRMED for a fresh settlement.
  if (paymentIntent.metadata?.type === GROUP_SETTLEMENT_INTENT_TYPE) {
    await markGroupSettlementIntentFailed(paymentIntent.id, PaymentStatus.FAILED);
    return;
  }

  const bookingId = paymentIntent.metadata?.bookingId;
  if (
    await completeCanceledSupersededPaymentIntentRecovery({
      paymentIntentId: paymentIntent.id,
    })
  ) {
    logger.info(
      { bookingId, paymentIntentId: paymentIntent.id },
      "Completed superseded PaymentIntent cancellation recovery from Stripe webhook"
    );
    return;
  }

  const paymentTransaction = await findPaymentTransactionByIntentId({
    paymentIntentId: paymentIntent.id,
  });
  if (!paymentTransaction) {
    logger.warn(
      { paymentIntentId: paymentIntent.id, bookingId },
      "Could not find payment transaction for canceled intent"
    );
    return;
  }

  const isAdditionalPayment =
    paymentTransaction.kind === PaymentTransactionKind.ADDITIONAL;
  const cancellationReason =
    paymentIntent.cancellation_reason || "requested_by_customer";

  await markPaymentIntentTransactionFailed({
    paymentIntentId: paymentIntent.id,
  });

  logAudit({
    action: isAdditionalPayment
      ? "booking.modification.payment.canceled"
      : "booking.payment.canceled",
    category: "payment",
    entityType: "Booking",
    entityId: bookingId ?? undefined,
    targetId: bookingId ?? undefined,
    details: JSON.stringify({
      paymentIntentId: paymentIntent.id,
      amountCents: paymentIntent.amount,
      cancellationReason,
    }),
  });

  logger.info(
    { bookingId, paymentIntentId: paymentIntent.id },
    "Payment intent canceled for booking"
  );
}

/**
 * Observability-only handlers for intermediate PaymentIntent states.
 * The customer-facing payment flow eventually reconciles via
 * payment_intent.succeeded / payment_intent.canceled or via
 * confirm-modification-payment, so we do not mutate state here -- we
 * just emit structured logs so dashboards can track 3DS step-ups and
 * async funding (e.g. bank debits) without manual Stripe lookups.
 */
async function handlePaymentIntentRequiresAction(
  paymentIntent: Stripe.PaymentIntent
) {
  const bookingId = paymentIntent.metadata?.bookingId;
  const paymentTransaction = await findPaymentTransactionByIntentId({
    paymentIntentId: paymentIntent.id,
  });
  logger.info(
    {
      bookingId,
      paymentIntentId: paymentIntent.id,
      amountCents: paymentIntent.amount,
      transactionKind: paymentTransaction?.kind ?? null,
      transactionId: paymentTransaction?.id ?? null,
      nextActionType: paymentIntent.next_action?.type ?? null,
    },
    "Payment intent requires action"
  );
}

async function handlePaymentIntentProcessing(
  paymentIntent: Stripe.PaymentIntent
) {
  const bookingId = paymentIntent.metadata?.bookingId;
  const paymentTransaction = await findPaymentTransactionByIntentId({
    paymentIntentId: paymentIntent.id,
  });
  logger.info(
    {
      bookingId,
      paymentIntentId: paymentIntent.id,
      amountCents: paymentIntent.amount,
      transactionKind: paymentTransaction?.kind ?? null,
      transactionId: paymentTransaction?.id ?? null,
    },
    "Payment intent processing"
  );
}

/**
 * Handle successful additional modification payment.
 * Updates additionalPaymentStatus and adds amount to Payment.amountCents.
 */
async function handleAdditionalModificationPaymentSucceeded(
  paymentIntent: Stripe.PaymentIntent,
  bookingId: string,
  format: ClubFormat,
) {
  const paymentTransaction = await findPaymentTransactionByIntentId({
    paymentIntentId: paymentIntent.id,
  });
  if (!paymentTransaction || paymentTransaction.kind !== PaymentTransactionKind.ADDITIONAL) {
    logger.warn(
      { paymentIntentId: paymentIntent.id, bookingId },
      "No payment transaction found for additional modification PaymentIntent"
    );
    return;
  }

  // F1 (#1350): the CANCELLED-booking guard must run BEFORE the
  // already-captured replay guard and the mark/release below — this dispatch
  // sits ahead of the primary path's cancelled-booking check, so without it a
  // stale-tab confirm of the additional payment racing (or following) a
  // cancel was recorded as paid, released the supplementary Xero invoice,
  // and was never refunded or alerted. Route it through the same REFUND
  // treatment as the primary late-capture path instead.
  //
  // The ALERT treatment stopped being shared at #2761: this path sends the
  // unmuteable `admin-late-capture-auto-refund` mail and writes a DISMISSED
  // `ManualRefundTask` (#2760), while `handleCancelledBookingPaymentSucceeded`
  // still sends the generic muteable "Payment Failed" mail and writes no record.
  // That gap is deliberate scope, not an oversight — see #2773.
  const bookingRecord = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      member: true,
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      organisation: { select: { name: true, email: true } },
      payment: true,
    },
  });

  // #3641: the one "refunded, not kept" predicate, shared with the late-capture Xero release.
  if (bookingRecord && isLateCaptureRefundedBookingStatus(bookingRecord.status)) {
    await handleCancelledBookingAdditionalPaymentSucceeded(
      bookingRecord,
      paymentIntent,
      paymentTransaction,
      format
    );
    return;
  }

  if (isCapturedTransactionStatus(paymentTransaction.status)) {
    const released = await releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(
      paymentIntent.id
    );
    if (released.released > 0) {
      void kickQueuedXeroOutboxOperationsIfConnected({ limit: released.released });
    }
    logger.info({ paymentIntentId: paymentIntent.id, bookingId }, "Additional modification payment already recorded");
    return;
  }

  if (paymentTransaction.amountCents !== paymentIntent.amount) {
    logger.error(
      {
        bookingId,
        paymentIntentId: paymentIntent.id,
        expectedCents: paymentTransaction.amountCents,
        receivedCents: paymentIntent.amount,
      },
      "Stripe webhook additional payment amount mismatch - refusing to auto-apply payment"
    );
    await alertPaymentAmountMismatch(
      bookingId,
      paymentIntent.id,
      paymentTransaction.amountCents,
      paymentIntent.amount,
      "Booking modification payment",
      format
    );
    throw new Error(`Stripe modification payment amount mismatch for booking ${bookingId}`);
  }

  await markPaymentIntentTransactionSucceeded({
    journal: await resolveBookingMoneyPostingContext(),
    capturedAt: receiptCaptureTime(paymentIntent),
    paymentIntentId: paymentIntent.id,
    amountCents: paymentIntent.amount,
    paymentMethodId:
      typeof paymentIntent.payment_method === "string"
        ? paymentIntent.payment_method
      : paymentIntent.payment_method?.id ?? null,
  });

  const released = await releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(
    paymentIntent.id
  );
  if (released.released > 0) {
    void kickQueuedXeroOutboxOperationsIfConnected({ limit: released.released });
  }

  logger.info(
    { bookingId, paymentIntentId: paymentIntent.id, additionalAmountCents: paymentTransaction.amountCents },
    "Additional modification payment confirmed via webhook"
  );
}

/**
 * Handle successful SetupIntent - save the payment method for later charging.
 * This is for pending bookings with non-member guests.
 *
 * #3266 (`INV-PAY-052`): Stripe redelivers a failed delivery for up to three
 * days and the processed-event dedupe covers only events already handled, so
 * this may be the FIRST time an old event arrives, long after the row moved on
 * — the member re-saved and a replacement intent is on the row, or a charge
 * path retired this very card (#3268) while the intent id stayed. So the card
 * is stamped only when the row still names this intent AND the one shared rule
 * (`classifySucceededSetupIntentCard`) says the card may be adopted: already on
 * the row, or confirmed by Stripe as still attached to the row's customer.
 */
async function handleSetupIntentSucceeded(
  setupIntent: Stripe.SetupIntent
) {
  const bookingId = setupIntent.metadata?.bookingId;
  if (!bookingId) {
    logger.warn({ setupIntentId: setupIntent.id }, "SetupIntent succeeded but no bookingId in metadata");
    return;
  }

  const payment = await prisma.payment.findUnique({
    where: { bookingId },
    select: {
      stripeSetupIntentId: true,
      stripePaymentMethodId: true,
      stripeCustomerId: true,
    },
  });
  if (!payment || payment.stripeSetupIntentId !== setupIntent.id) {
    logger.info(
      {
        bookingId,
        setupIntentId: setupIntent.id,
        currentSetupIntentId: payment?.stripeSetupIntentId ?? null,
      },
      "SetupIntent succeeded but the booking's payment row no longer names it; card not stamped",
    );
    return;
  }

  const verdict = await classifySucceededSetupIntentCard({
    bookingId,
    setupIntent,
    row: payment,
  });
  switch (verdict.outcome) {
    case "no_payment_method":
      logger.warn({ setupIntentId: setupIntent.id, bookingId }, "SetupIntent succeeded but no payment_method");
      return;
    case "already_on_row":
      logger.info(
        { bookingId, setupIntentId: setupIntent.id, paymentMethodId: verdict.paymentMethodId },
        "SetupIntent's card is already on the booking's payment row; nothing to stamp",
      );
      return;
    case "detached":
      logger.info(
        { bookingId, setupIntentId: setupIntent.id, paymentMethodId: verdict.paymentMethodId },
        "SetupIntent's card is no longer attached to the booking's customer; not re-adopted from the webhook",
      );
      return;
    case "attached": {
      const { stamped } = await markBookingSetupIntentSucceeded({
        bookingId,
        setupIntentId: setupIntent.id,
        paymentMethodId: verdict.paymentMethodId,
      });
      if (stamped) {
        logger.info({ bookingId, setupIntentId: setupIntent.id }, "Payment method saved for booking via SetupIntent");
      }
      return;
    }
  }
}

/**
 * Handle failed SetupIntent.
 */
async function handleSetupIntentFailed(
  setupIntent: Stripe.SetupIntent
) {
  const bookingId = setupIntent.metadata?.bookingId;
  if (!bookingId) return;

  logger.info({ bookingId, setupIntentId: setupIntent.id }, "SetupIntent failed for booking");

  // Notify member that card setup failed
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      member: { select: { email: true, firstName: true } },
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      organisation: { select: { name: true, email: true } },
    },
  });

  // #3369: ONE home for "is there an address to send to?" — see
  // `bookingOwnerEmail()`.
  const ownerEmail = booking ? bookingOwnerEmail(booking) : null;
  if (booking && ownerEmail) {
    sendSetupIntentFailedEmail({
      bookingId: booking.id,
      recipientMemberId: bookingOwner(booking).memberId,
      email: ownerEmail,
      firstName: bookingOwner(booking).member.firstName,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      lodgeId: booking.lodgeId,
    }).catch((err) =>
      logger.error({ err, bookingId }, "Failed to send setup intent failed email")
    );
  }
}

/**
 * Handle a canceled SetupIntent — deliberately writes nothing (#3266).
 *
 * This used to null `stripeSetupIntentId` on the row that named the intent.
 * That broke the mint's idempotency chain: `create-setup-intent` keys a
 * replacement as `seti_<bookingId>_<previousIntentId>` and, with the id gone,
 * fell back to `seti_<bookingId>_initial` — the ORIGINAL intent's key — which
 * inside Stripe's 24-hour idempotency window replays the original creation
 * response, handing the member the canceled intent as if it were new. The row
 * keeps the canceled id: the route reads the intent's live status and mints
 * afresh when it is canceled, chaining the key from this id, and the booking
 * page keys the "Save Payment Method" card on the card column, not the intent.
 * The card column is untouched too — a cancel says nothing about the card on
 * file. A cancelled BOOKING clears the id itself inside its own locked claim
 * (`booking-cancel.ts`), so nothing relied on this handler to do it.
 */
async function handleSetupIntentCanceled(
  setupIntent: Stripe.SetupIntent
) {
  const bookingId = setupIntent.metadata?.bookingId;
  if (!bookingId) {
    return;
  }

  logger.info(
    { bookingId, setupIntentId: setupIntent.id },
    "SetupIntent canceled for booking; row keeps the id so the next mint chains its idempotency key from it"
  );
}

/**
 * Handle charge refund events (from Stripe dashboard or API refunds).
 */
async function handleChargeRefunded(charge: Stripe.Charge, format: ClubFormat) {
  const paymentIntentId = stripeReferenceId(charge.payment_intent);

  if (!paymentIntentId) return;

  const stripeRefunds = await listRefundsForCharge(charge.id);
  const refunds =
    stripeRefunds.length > 0
      ? stripeRefunds
      : charge.refunds?.data ?? [];

  const refundSync = await syncRefundsFromStripeCharge({
    paymentIntentId,
    stripeChargeId: charge.id,
    refundedAmountCents: charge.amount_refunded,
    refunds,
  });

  if (!refundSync?.payment) {
    logger.warn({ paymentIntentId }, "No payment record found for refunded charge");
    // #4518 (M6b): a group payment that settled nothing has none; staff may have refunded it by hand.
    await recordHandMadeSupersededGroupRefunds(paymentIntentId, refunds);
    return;
  }

  // Before the note is sized, so an exact answer is not credited again. A failure still queues the note and sends the alerts
  // (INV-PAY-176), then fails the delivery, so Stripe sends the event again and the question is asked (ALP-1230).
  const { settled, failure } = await settleListedDashboardRefunds({ paymentId: refundSync.paymentId, paymentTransactionId: refundSync.transactionId, refunds }).then((answer) => ({ settled: answer, failure: null }), (error: unknown) => {
    logger.error({ err: error, paymentId: refundSync.paymentId }, "Dashboard refund answer could not be recorded; the refund note still runs and Stripe is asked to send the event again (INV-PAY-176)");
    return { settled: null, failure: { error } };
  });

  logger.info(
    {
      paymentId: refundSync.paymentId,
      refundedAmount: refundSync.payment.refundedAmountCents,
      refundDeltaCents: refundSync.refundDeltaCents,
      stripeRefundedAmount: charge.amount_refunded,
      isFullRefund:
        refundSync.payment.refundedAmountCents >= refundSync.payment.amountCents,
    },
    "Refund processed for payment"
  );

  // #3635: a refund of a LATE capture is noted per capture, and only once the
  // app has recorded that capture's receipt in Xero; one taken earlier is
  // credited back when the receipt is recorded (`creditBackLateCaptureRefunds`).
  // #4312 review: a refund this sync recorded first counts even when the total did not move.
  const recordedNew = refundSync.refundDeltaCents > 0 || refundSync.newlyCountedRefundIds.length > 0;
  if (recordedNew) {
    let routed = false;
    try {
      const queuedCreditNote = await queueRecordedCardRefundNotes({
        payment: refundSync.payment,
        paymentIntentId,
        deltaCents: refundSync.refundDeltaCents,
        refunds,
        newlyCountedRefundIds: refundSync.newlyCountedRefundIds,
      });

      routed = true;
      if (queuedCreditNote.queueOperationId && (await isXeroConnected())) {
        await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
        logger.info(
          {
            paymentId: refundSync.paymentId,
            queueOperationId: queuedCreditNote.queueOperationId,
          },
          "Xero refund credit note queued for payment"
        );
      }
    } catch (error) {
      // Routing reads used to precede this catch: retry the webhook if they
      // fail, while keeping ordinary enqueue/kick errors visible as before.
      if (!routed && !(error instanceof RecordedCardRefundNoteEnqueueError)) throw error;
      const xeroErr = error instanceof RecordedCardRefundNoteEnqueueError ? error.cause : error;
      logger.error({ err: xeroErr, paymentId: refundSync.paymentId }, "Failed to queue Xero credit note for payment");
      // #5433: awaited, so the event is answered only once the alert has been tried.
      await notifyXeroSyncError({
        errorType: "CREDIT_NOTE_CREATION",
        operation: `Queue refund credit note for payment ${refundSync.paymentId}`,
        errorMessage: xeroErr instanceof Error ? xeroErr.message : String(xeroErr),
      }).catch(() => {});
    }
  } else {
    logger.info(
      {
        paymentId: refundSync.paymentId,
        refundedAmount: refundSync.payment.refundedAmountCents,
        stripeRefundedAmount: charge.amount_refunded,
      },
      "Stripe refund webhook did not increase the local refunded total; skipping Xero refund credit note queue"
    );
  }

  // Alerts follow the note, so a slow mail provider never holds it up; stored warnings can also be sent by the payments sweep.
  if (settled) await sendDashboardRefundMatchedAlerts(settled.matchedAnswerIds);
  await alertLateWholeCardRefunds({ paymentId: refundSync.paymentId, paymentTransactionId: refundSync.transactionId, paymentIntentId, refunds, format });
  if (failure) throw failure.error;
}

async function alertPaymentAmountMismatch(
  bookingId: string,
  paymentIntentId: string,
  expectedCents: number,
  receivedCents: number,
  paymentType: string,
  format: ClubFormat,
) {
  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      include: { member: true, organisation: { select: { name: true, email: true } } },
    });

    if (!booking) {
      return;
    }

    await sendAdminPaymentFailureAlert({
      memberName: `${bookingOwner(booking).member.firstName} ${bookingOwner(booking).member.lastName}`,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      amountCents: receivedCents,
      errorMessage: `${paymentType} amount mismatch. Expected ${formatCents(expectedCents, format)} but Stripe reported ${formatCents(receivedCents, format)}. The booking was not auto-updated and needs manual review.`,
      paymentIntentId,
    }, format);
  } catch (err) {
    logger.error(
      { err, bookingId, paymentIntentId },
      "Failed to send admin alert for payment amount mismatch"
    );
  }
}

const groupSettlementCapture = ({ id, amount, created, latest_charge }: Stripe.PaymentIntent) =>
  ({ id, amount, created, latest_charge });

/** The apply's answers that leave a capture settling nobody, and so owed back, with what the admins are told of each. */
const SETTLED_NOTHING = {
  cancelled: "belonged to a group whose organiser cancellation was already fenced",
  not_found: "matched no group settlement record (the settlement switched payment method or was re-attempted)",
  amount_mismatch: "did not match the group settlement total at apply time (the recorded amount, or a child booking changed while the intent was open)",
} as const;

const settledNothing = (outcome: GroupSettlementAppliedResult["outcome"]): outcome is keyof typeof SETTLED_NOTHING =>
  outcome in SETTLED_NOTHING;

/**
 * A delivery with nothing to refund. An earlier one may have refunded the payment and stopped first: the officers are told
 * while the settlement still names it, and the journal records the refund either way (#4518).
 */
async function finishGroupPaymentNotOwedBack(paymentIntent: Stripe.PaymentIntent, applied: Pick<GroupSettlementAppliedResult, "outcome" | "refundMark">, format: ClubFormat) {
  if (applied.refundMark) await alertGroupSettlementFoundRefunded(paymentIntent, applied.refundMark, format);
  else if (applied.outcome !== "settled") await alertPaidGroupIfAlreadyRefunded(paymentIntent, format);
  await catchUpSupersededGroupRefund(paymentIntent);
}

/**
 * Safety net for a captured group-settlement PaymentIntent that no longer
 * matches a PENDING settlement. The settlement's stripePaymentIntentId is
 * legitimately superseded by ordinary flows (a switch to Internet Banking
 * nulls it; a card re-attempt after the party/total changes overwrites it), so
 * a stale intent confirmed off a retained client_secret captures money that
 * settles nothing. Mirror the single-booking superseded/late-capture paths:
 * refund the intent in full and alert admins.
 *
 * Idempotency: the ProcessedWebhookEvent claim stops repeated delivery of the
 * same event from re-running this at all, and the refund carries a
 * deterministic per-intent idempotency key so a redelivery after a mid-handler
 * failure can never double-refund. A refund failure rethrows so the event
 * claim is released and Stripe redelivers, retrying the refund.
 *
 * ALP-1126: a settle that fails at Stripe gives its beds back, which can make
 * this payment fit its group again, and the organiser's other window can then
 * settle with it. So the apply is asked again right before the refund, and a
 * payment that has settled the group, or now does, is not refunded. That leaves
 * only the length of the refund call itself, which no lock may span: a settle
 * landing inside it stands beside the refund, and the admins are told so: by this
 * delivery, or by the next one if this stops first (`alertPaidGroupIfAlreadyRefunded`).
 */
async function refundSupersededGroupSettlementIntent(
  paymentIntent: Stripe.PaymentIntent,
  askedFirst: keyof typeof SETTLED_NOTHING,
  format: ClubFormat,
) {
  const groupBookingId = paymentIntent.metadata?.groupBookingId ?? null;
  let outcome = askedFirst;
  let refunded: { refund: Stripe.Refund; idempotencyKey: string; madeEarlier: boolean };
  // #4103: a refusal after an earlier one, already alerted, is retried by the redelivery without a second alert.
  let repeatedRefusal = false;
  /** The apply could not be asked again, or the payment is not owed back: no refund was tried, and the redelivery starts afresh. */
  let askFailed = false;
  /** #4518 (M6b): the journal could not reserve the refund, for a reason other than its caps: no refund was tried. */
  let reserveFailed = false;
  try {
    const baseKey = supersededGroupRefundKey(paymentIntent.id);
    const metadata = {
      ...(groupBookingId ? { groupBookingId } : {}),
      reason: SUPERSEDED_REFUND_REASON,
    };
    // #4103 (`INV-PAY-130`): moved on past each refusal Stripe holds, so a redelivery asks afresh.
    const inStripe = await listRefundsForPaymentIntent(paymentIntent.id);
    const idempotencyKey = keyAfterStripeRefusals(baseKey, inStripe, {
      amountCents: paymentIntent.amount,
      metadata,
    });
    askFailed = true;
    const applied = await applyGroupSettlementSucceeded(groupSettlementCapture(paymentIntent), format);
    if (!settledNothing(applied.outcome)) {
      // Nothing below refunds it, so a fault here is no failed refund (`askFailed`): the redelivery does it again.
      logger.info({ paymentIntentId: paymentIntent.id, groupBookingId, askedFirst, outcome: applied.outcome }, "Group settlement payment is not refunded: asked again, it is no longer owed back");
      await finishGroupPaymentNotOwedBack(paymentIntent, applied, format);
      return;
    }
    outcome = applied.outcome;
    // #4518 (M6b): recorded and reserved in the journal before Stripe is asked (`superseded-group-refund-journal.ts`).
    askFailed = false;
    reserveFailed = true;
    const step = await reserveSupersededGroupRefund(paymentIntent, idempotencyKey, inStripe);
    reserveFailed = false;
    if (step === "group-paid") {
      logger.info({ paymentIntentId: paymentIntent.id, groupBookingId, askedFirst, outcome }, "Group settlement payment is not refunded: the group was paid by it");
      askFailed = true;
      await finishGroupPaymentNotOwedBack(paymentIntent, { outcome: "already_settled" }, format);
      return;
    }
    if (step === "refused") {
      await alertSupersededGroupSettlementIntent(
        paymentIntent,
        groupBookingId,
        `Group settlement payment ${SETTLED_NOTHING[outcome]}, and the app did not refund it: the club's money records have no room for this refund, which usually means a refund of it is already recorded. Look up PaymentIntent ${paymentIntent.id} in Stripe. If all of it has been refunded, nothing more is owed. If not, refund the rest there. The app will not try again.`,
        format
      );
      return;
    }
    // One an earlier delivery made and could not record is the answer: past Stripe's 24-hour key life, asking again is refused.
    const madeEarlier = inStripe.find(isLiveSupersededGroupRefund);
    const refund = madeEarlier ?? await processRefund({
      paymentIntentId: paymentIntent.id,
      amountCents: paymentIntent.amount,
      reason: "requested_by_customer",
      metadata,
      idempotencyKey,
    });
    // A refusal (failed/canceled) refunded nothing, so it fails like a thrown
    // refund: alerted, rethrown, never marked REFUNDED.
    if (isRefusedRefundStatus(refund.status)) {
      repeatedRefusal = idempotencyKey !== baseKey;
      await recordSupersededGroupRefund(paymentIntent, refund, idempotencyKey);
      throw new Error(refusedRefundMessage(paymentIntent.amount, format));
    }
    refunded = { refund, idempotencyKey, madeEarlier: !!madeEarlier };
  } catch (refundErr) {
    logger.error(
      { err: refundErr, paymentIntentId: paymentIntent.id, groupBookingId, outcome },
      "Failed to refund superseded group settlement PaymentIntent; rethrowing so Stripe redelivers"
    );
    if (repeatedRefusal || askFailed) throw refundErr;
    // Another window settled the group during the call: staff must not refund it
    // by hand. The redelivery looks for the refund, in case only its answer was lost.
    if (await organiserBookingPaidByIntent(prisma, paymentIntent.id).catch(() => null)) throw refundErr;
    await alertSupersededGroupSettlementIntent(
      paymentIntent,
      groupBookingId,
      // Before M6b this refund was simply sent, so a journal fault that stops it is told to the officers as a failed refund is.
      reserveFailed
        ? `Group settlement payment ${SETTLED_NOTHING[outcome]}, and the app could not record its refund in the club's money records, so it has not refunded it yet. The app tries again each time Stripe sends the payment again. If this message repeats, the organiser stays charged with nothing settled: refund PaymentIntent ${paymentIntent.id} manually in Stripe. First check whether the group now shows as paid. If it was paid with this payment, do not refund it.`
        : `Group settlement payment ${SETTLED_NOTHING[outcome]} and the automatic refund failed. The organiser has been charged with nothing settled; refund PaymentIntent ${paymentIntent.id} manually in Stripe, unless Stripe already shows it as refunded: the refund can go through and only its answer be lost. First check whether the group now shows as paid. If it was paid with this payment, do not refund it. If another card payment or a bank transfer paid for it, this one is still owed back.`,
      format
    );
    throw refundErr;
  }

  const refundId = refunded.refund.id;

  // #1883 — close the re-admit window: the refunded intent keeps status
  // "succeeded" in Stripe forever, so mark the settlement row REFUNDED (a
  // no-op when no settlement references this intent, i.e. "not_found").
  // Marked ONLY after the refund succeeds; a failure here rethrows so the
  // released event claim retries both (the deterministic refund idempotency
  // key makes the redelivered refund a no-op).
  const mark = await markGroupSettlementIntentRefunded(paymentIntent.id);
  // #4518 (M6b): the journal's record. For a refund this delivery made it comes last, so the mark, audit and alert never
  // wait on the journal. One an earlier delivery made is recorded first, so a journal that keeps failing does not audit and
  // alert again each time Stripe redelivers. That delivery told the officers of the refund, unless it stopped before it
  // could, or, when Stripe's answer was lost, that it failed and to look in Stripe before refunding it by hand.
  // A failure rethrows, and the redelivery records it (`catchUpSupersededGroupRefund`, or the refund it finds in Stripe).
  const record = () => recordSupersededGroupRefund(paymentIntent, refunded.refund, refunded.idempotencyKey);
  if (refunded.madeEarlier) await record();

  logAudit({
    action: "group.settlement.superseded_intent_refunded",
    category: "payment",
    entityType: "GroupBooking",
    entityId: groupBookingId ?? undefined,
    targetId: groupBookingId ?? paymentIntent.id,
    details: JSON.stringify({
      paymentIntentId: paymentIntent.id,
      refundId,
      amountCents: paymentIntent.amount,
      outcome,
    }),
  });

  logger.warn(
    { paymentIntentId: paymentIntent.id, groupBookingId, refundId, outcome },
    "Refunded superseded group settlement PaymentIntent that succeeded"
  );

  if (mark.outcome === "group_paid") {
    await alertPaidGroupSettlementRefundedOnce(paymentIntent, mark.organiserBookingId, format);
  } else {
    await alertSupersededGroupSettlementIntent(
      paymentIntent,
      groupBookingId,
      `Group settlement payment ${SETTLED_NOTHING[outcome]}. The app refunded the charge. If the group is still going ahead and has not been paid for, the organiser can pay again.`,
      format
    );
  }
  if (!refunded.madeEarlier) await record();
}

/**
 * Late Stripe capture of an outstanding ADDITIONAL modification payment on a
 * booking that is already CANCELLED (F1, #1350). Mirrors
 * handleCancelledBookingPaymentSucceeded: record the capture truthfully
 * (Stripe holds the money; an unrecorded capture would break money
 * conservation), refund it in full under an idempotent per-intent key, alert
 * the admins, and NEVER release the supplementary Xero invoice — the
 * modification was voided by the cancellation, so releasing it would post a
 * paid invoice for a refunded charge. If a race already released the invoice
 * operation, enqueue the corrective refund credit note (delta-capped against
 * the payment's recorded refunds).
 *
 * A refund failure is deliberately NOT swallowed: the webhook returns 500,
 * the processed-event marker is cleared, and Stripe's retry replays the same
 * refund keys (already-completed slices are answered by Stripe, not
 * repeated).
 *
 * TWO BOOKKEEPING SIDE EFFECTS, NEITHER MOVING MONEY (#2760 / #2761, owner
 * decisions 10 Aug 2026). After the refund has returned this handler records it as
 * an already-DISMISSED `ManualRefundTask` so the finance card is a complete record
 * of automatic refunds, for a deleted AND a merely cancelled booking; and it sends
 * its own accurate, unmuteable alert instead of the generic payment-failure mail.
 * The refund itself — whether, when, and how much — is unchanged. Both live in
 * `cancelled-booking-late-capture.ts` since #2773, SHARED with the sibling handler
 * rather than copied into it.
 *
 * ONE THING THAT CAN NOW STOP THE REFUND, AND IT IS NOT A GATE (#2774 D2 — the
 * orchestrator's call on that issue's Recommended option; the owner has not ruled,
 * and it is reversible. `INV-ADDPAY-039`'s authority line has the full statement).
 * If a `ManualRefundTask` for this capture is already
 * `COMPLETED`, an operator has paid the member back by hand and the ledger holds
 * their allocation — so Stripe's refund on top of it pays the member TWICE. The
 * refund is withheld, a `critical` audit row is written and the club is told the
 * money did NOT go out, so a person reconciles it. This is not the gating
 * `INV-ADDPAY-037` rules out: that would withhold a refund the member is owed,
 * whereas this withholds a second copy of one they have already had.
 */
async function handleCancelledBookingAdditionalPaymentSucceeded(
  booking: {
    id: string;
    checkIn: Date;
    checkOut: Date;
    /**
     * #2760: which population this capture belongs to. A soft-deleted booking is
     * always CANCELLED (`INV-ADDPAY-030`) so both kinds reach this handler, and
     * the record and the alert both name which one it was. Read from the same
     * booking row the dispatch above already loaded — no extra query on the
     * webhook path.
     */
    deletedAt: Date | null;
    member: {
      firstName: string;
      lastName: string;
    } | null;
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    organisation: { name: string; email: string | null } | null;
    payment: {
      id: string;
      xeroInvoiceId: string | null;
    } | null;
  },
  paymentIntent: Stripe.PaymentIntent,
  paymentTransaction: { id: string; status: PaymentStatus },
  format: ClubFormat,
) {
  if (!booking.payment) {
    logger.error(
      { bookingId: booking.id, paymentIntentId: paymentIntent.id },
      "Cancelled booking received a successful additional Stripe payment without a local payment record"
    );
    return;
  }

  // #2773: one description of this capture for the fence, the record, the
  // audit rows and the alert, so the row and the mail cannot disagree about
  // which capture this was (`describeLateCaptureFromBooking`, shared with the
  // primary handler and the #4149 recovery; an unreadable owner names an
  // "unknown member" rather than failing the delivery).
  const lateCaptureIdentity: LateCaptureIdentity = {
    bookingId: booking.id,
    paymentId: booking.payment.id,
    paymentIntentId: paymentIntent.id,
    amountCents: paymentIntent.amount,
    transactionKind: PaymentTransactionKind.ADDITIONAL,
  };

  // #3639: the same question as the primary handler, first. A change payment
  // captured before a cancel that kept it — or a replay of one this handler
  // already refunded — is acknowledged, not refunded again; #4149: unless that
  // refund's record was lost, which is written now.
  if (
    await acknowledgeSettledLateNotice({
      bookingId: booking.id,
      paymentId: booking.payment.id,
      paymentIntent,
      captureKind: "modification",
      recoverLostRecord: () => recoverLostLateCaptureRecord(booking, lateCaptureIdentity, { format }),
    })
  ) {
    return;
  }

  // The cancel claim marked this transaction FAILED; Stripe has now proven it
  // captured. Record the capture before refunding (the refund allocates
  // against a captured transaction). Skipped on replays where the row is
  // already captured/refunded so a completed refund is not flipped back.
  if (!isCapturedTransactionStatus(paymentTransaction.status)) {
    await markPaymentIntentTransactionSucceeded({
      journal: await resolveBookingMoneyPostingContext(),
      capturedAt: receiptCaptureTime(paymentIntent),
      paymentIntentId: paymentIntent.id,
      amountCents: paymentIntent.amount,
      paymentMethodId: getStripePaymentMethodId(paymentIntent),
    });
  }
  const lateCapture = describeLateCaptureFromBooking(booking, lateCaptureIdentity);

  // #2774 — THE FENCE, and its position is deliberate on both sides. AFTER the
  // capture is recorded above, because withholding the refund must not also mean
  // losing the record that Stripe holds the money. BEFORE the refund, because
  // afterwards no check can help.
  //
  // A read failure is NOT caught: refunding twice and never refunding at all are
  // both bad, so a fence that cannot answer gives neither answer — the rejection
  // reaches this handler's caller, the webhook answers 500, the processed-event
  // marker is cleared, and Stripe redelivers against the same idempotent refund
  // keys. Full reasoning, and the interleaving it does NOT close, on
  // `findCompletedHandBackForLateCapture`.
  const blockingHandBack = await findCompletedHandBackForLateCapture({
    bookingId: booking.id,
    paymentId: booking.payment.id,
    paymentIntentId: paymentIntent.id,
  });
  if (blockingHandBack) {
    // No refund, no record row (the operator's COMPLETED row IS the record of this
    // capture, and a second row for one capture is the property every lookup on
    // this path protects), and no `refunded_after_cancellation` audit entry —
    // nothing was refunded, so claiming it was would put a false money movement in
    // the club's permanent record. The withheld report writes its own `critical`
    // entry and sends the event's ONE alert instead, saying the money did not go.
    //
    // The Xero corrective credit note is skipped with it: every step below exists
    // to mirror a refund this handler made, and it made none. The hand-back's own
    // accounting belongs to `resolveManualRefundTask`.
    await reportWithheldLateCaptureRefund({
      format,
      capture: lateCapture,
      handBack: blockingHandBack,
    });
    return;
  }

  // #3639 (owner decision 26 Sep 2026): the club may have a treasurer approve
  // this refund; and a task that already owns this capture decides it.
  if (await holdLateCaptureForTreasurerIfRequired(lateCapture)) return;

  // #4131 (`INV-PAY-106`): the primary handler's refund, from THIS capture's own charge (replays mint identical Stripe
  // keys); ALP-1052 (`INV-PAY-178`): so it reads what other open card refund rows owe there first.
  const { refunds, reservationRefused, disputeRefused, heldBackRefused } = await refundLateCaptureFromOwnCharge({ format, bookingId: booking.id, paymentId: booking.payment.id, paymentIntentId: paymentIntent.id, amountCents: paymentIntent.amount });
  if (heldBackRefused) return holdLateCaptureOwedToAnotherRefund(lateCapture); // INV-PAY-178: another refund owes the charge; held
  if (reservationRefused) return holdLateCaptureReservationRefused(lateCapture); // #4516: journal refused before Stripe; held
  if (disputeRefused) return holdLateCaptureDisputeRefused(lateCapture); // #4911
  if (await holdLateCaptureRefusedByStripe(lateCapture, refunds)) return;
  const refundId = refunds[0]?.refundId ?? null;

  // #2700 / #2760 / #2773 / #2761 / #4149 — the record, the
  // `refunded_after_cancellation` entry, the one alert and the Xero note: one
  // epilogue shared with the primary handler and a redelivery's recovery
  // (`finishAutomaticLateCaptureRefund`). A confirm route's OPEN #2700 task is
  // CLOSED as DISMISSED (its question is answered), otherwise the row is
  // written already DISMISSED; matched on this exact intent, so
  // `booking-cancel.ts`'s cash task on the same booking is never touched. AFTER
  // the refund and outside every provider call: it takes
  // pg_advisory_xact_lock(1) for its own short transaction. A lost record
  // write still gets its entry and alert, then answers 500, and the
  // redelivery writes the row (#4149).
  await finishAutomaticLateCaptureRefund({ capture: lateCapture, format, refundId });

  logger.warn(
    { bookingId: booking.id, paymentIntentId: paymentIntent.id, refundId },
    "Automatically refunded an additional modification payment captured after booking cancellation"
  );
}

/**
 * Late Stripe capture of a booking's OWN (PRIMARY) payment on a booking that is
 * already CANCELLED (#1350). The sibling of
 * `handleCancelledBookingAdditionalPaymentSucceeded` above: record the capture
 * truthfully, refund it in full from its own charge only (#4131), alert the
 * admins, and skip Xero invoice creation.
 *
 * WHAT #2773 CHANGED HERE (the orchestrator's call on that issue's Recommended
 * option; the owner has not ruled — `INV-ADDPAY-039`'s authority line), and why it
 * needed a decision at all. #2760/#2761 fixed the booking-CHANGE handler only, and scoped
 * `INV-ADDPAY-037` / `INV-ADDPAY-038` to it rather than letting them overclaim. So
 * this handler kept refunding with the same `cancelled_booking_late_capture`
 * reason and writing the same `booking.payment.refunded_after_cancellation` audit
 * entry, while leaving **no record an operator could find** and sending the generic
 * **muteable** "Payment Failed" mail — a subject describing nothing that happened
 * (a payment was captured late and handed straight back), on a preference any admin
 * could switch off. It now routes through the same shared machinery as its sibling:
 * the already-DISMISSED `ManualRefundTask` the finance card lists, and the
 * unmuteable alert that names the money movement. The two invariants lose their
 * scoping clause in the same change.
 *
 * NOT A NEW READ. `deletedAt` comes from the booking row the dispatch above already
 * loaded (`findUnique` with `include`), so the population that selects the row's
 * `reason` sentence and the alert's follow-up costs nothing here; it is re-read once
 * AFTER the Stripe round trip, inside the shared recorder, for the reason stated
 * there.
 *
 * #2774's FENCE APPLIES HERE TOO, and one thing about it is worth stating plainly
 * rather than left for a reader to assume: only the confirm-modification-payment
 * route raises an `OPEN` task under the fence's `reason` sentences, and it handles
 * modification intents — so today the fence cannot fire on this path. (#3639's
 * treasurer-approval task carries its own sentence and is found by its marker.) It is here anyway because
 * the fence is keyed on the payment intent rather than on the handler, so a reader
 * of one handler must not conclude the other is unfenced, and a future raiser is
 * covered by construction. `booking-cancel.ts`'s cash-settlement task sits on the
 * same booking and payment but carries a different `reason`, so it is correctly
 * never matched: it settles a different sum.
 *
 * A refund failure is deliberately NOT swallowed, as in the sibling handler: the
 * webhook returns 500, the processed-event marker is cleared, and Stripe's retry
 * replays the same idempotent refund keys.
 *
 * #3639: it first asks what the cancellation already settled. A notice for money
 * captured before the cancel, or already refunded, is acknowledged — 200, no
 * refund, no Xero note, no status write, an audit entry — see
 * `acknowledgeSettledLateNotice`.
 */
async function handleCancelledBookingPaymentSucceeded(
  booking: {
    id: string;
    checkIn: Date;
    checkOut: Date;
    /**
     * #2773: which population this capture belongs to. A soft-deleted booking is
     * always CANCELLED (`INV-ADDPAY-030`) so both kinds reach this handler, and the
     * record and the alert both name which one it was. Read from the same booking
     * row the dispatch above already loaded — no extra query on the webhook path.
     */
    deletedAt: Date | null;
    member: {
      firstName: string;
      lastName: string;
    } | null;
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    organisation: { name: string; email: string | null } | null;
    payment: {
      id: string;
      xeroInvoiceId: string | null;
    } | null;
  },
  paymentIntent: Stripe.PaymentIntent,
  format: ClubFormat,
) {
  if (!booking.payment) {
    logger.error(
      { bookingId: booking.id, paymentIntentId: paymentIntent.id },
      "Cancelled booking received a successful Stripe payment without a local payment record"
    );
    return;
  }

  // #2773: the same description the sibling handler builds, so the record, the
  // audit rows and the alert all read one description of this capture.
  const lateCaptureIdentity: LateCaptureIdentity = {
    bookingId: booking.id,
    paymentId: booking.payment.id,
    paymentIntentId: paymentIntent.id,
    amountCents: paymentIntent.amount,
    transactionKind: PaymentTransactionKind.PRIMARY,
  };

  // #4149: a replay of a refund whose record was lost writes the record.
  if (
    await acknowledgeSettledLateNotice({
      bookingId: booking.id,
      paymentId: booking.payment.id,
      paymentIntent,
      captureKind: "primary",
      recoverLostRecord: () => recoverLostLateCaptureRecord(booking, lateCaptureIdentity, { format }),
    })
  ) {
    return;
  }

  const paymentMethodId =
    typeof paymentIntent.payment_method === "string"
      ? paymentIntent.payment_method
      : paymentIntent.payment_method?.id ?? null;

  const journal = await resolveBookingMoneyPostingContext();
  await prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, booking.payment!.id);
    await upsertPaymentIntentTransaction({
      store: tx,
      paymentId: booking.payment!.id,
      kind: PaymentTransactionKind.PRIMARY,
      paymentIntentId: paymentIntent.id,
      amountCents: paymentIntent.amount,
      status: PaymentStatus.SUCCEEDED,
      paymentMethodId,
      // #3639: marks this handler's own write, so a crash-and-retry still refunds.
      reason: CANCELLED_BOOKING_LATE_CAPTURE_REASON,
    });
    await postBookingReceipts(tx, journal, { paymentId: booking.payment!.id,
      decision: { paymentIntentId: paymentIntent.id, collect: false, effectiveAt: receiptCaptureTime(paymentIntent) } });
  });
  const lateCapture = describeLateCaptureFromBooking(booking, lateCaptureIdentity);

  // #2774 — the same fence as the sibling handler, in the same position: after the
  // capture is recorded, before the refund, and with a read failure left to
  // propagate so the webhook answers 500 and Stripe redelivers rather than this
  // path guessing between paying twice and never paying at all. See the handler
  // docblock for why it cannot currently fire on a primary intent, and
  // `findCompletedHandBackForLateCapture` for the interleaving it does not close.
  const blockingHandBack = await findCompletedHandBackForLateCapture({
    bookingId: booking.id,
    paymentId: booking.payment.id,
    paymentIntentId: paymentIntent.id,
  });
  if (blockingHandBack) {
    await reportWithheldLateCaptureRefund({
      format,
      capture: lateCapture,
      handBack: blockingHandBack,
    });
    return;
  }

  // #3639: the same setting and ownership check as the sibling handler.
  if (await holdLateCaptureForTreasurerIfRequired(lateCapture)) return;

  // #4131 (`INV-PAY-106`): from the capture's OWN charge only, capped at what it holds.
  const { refunds, audit, reservationRefused, disputeRefused, heldBackRefused } = await refundLateCaptureFromOwnCharge({ format, bookingId: booking.id, paymentId: booking.payment.id, paymentIntentId: paymentIntent.id, amountCents: paymentIntent.amount });
  if (heldBackRefused) return holdLateCaptureOwedToAnotherRefund(lateCapture); // INV-PAY-178: another refund owes the charge; held
  if (reservationRefused) return holdLateCaptureReservationRefused(lateCapture); // #4516: journal refused before Stripe; held
  if (disputeRefused) return holdLateCaptureDisputeRefused(lateCapture); // #4911
  if (await holdLateCaptureRefusedByStripe(lateCapture, refunds)) {
    // #4103: the one slice on the capture's own charge was refused, so it made nothing; the note still answers the capture's own earlier refunds.
    await queueLateCaptureRefundCreditNote({ paymentId: booking.payment.id, paymentIntentId: paymentIntent.id });
    return;
  }
  const refundId = refunds[0]?.refundId ?? null;

  // #2773: the record this path never had, then the audit entry, the alert and
  // the Xero note - the sibling's epilogue (`finishAutomaticLateCaptureRefund`).
  // `audit` (#4131): what went back now, and any part of `amountCents` already
  // refunded on the capture.
  await finishAutomaticLateCaptureRefund({ capture: lateCapture, format, refundId, auditDetail: audit });

  logger.warn(
    { bookingId: booking.id, paymentIntentId: paymentIntent.id, refundId },
    "Automatically refunded payment that succeeded after booking cancellation"
  );
}

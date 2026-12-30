import { receiptCaptureTime } from "@/lib/stripe-capture-date";
import { bookingAmountOwedCents, bookingWorthCents } from "@/lib/booking-payment-state";
import { NextRequest, NextResponse } from "@/lib/member-booking-reply";
import { parseJsonRequestBody } from "@/lib/api-json";
import { bookingOwner } from "@/lib/booking-owner";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getPaymentIntent } from "@/lib/stripe";
import { markBookingPaymentSucceeded } from "@/lib/payment-reconciliation";
import { queueInvoiceAndDeliverPaidConfirmation } from "@/lib/paid-booking-confirmation-after-commit";
import { logAudit } from "@/lib/audit";
import { getClientIp } from "@/lib/rate-limit-http";
import logger from "@/lib/logger";
import { refuseWhilePreviewing } from "@/lib/admin-preview-refusal";
import { requireActiveSessionUser } from "@/lib/session-guards";
import { z } from "zod";
import { canCreateImmediatePaymentIntent } from "@/lib/booking-payment-flow";
import { queueXeroInvoiceForPaidBooking } from "@/lib/xero-booking-invoice-queue";
import { hasAdminAccess } from "@/lib/access-roles";
import { deriveBookingAppliedCreditCents } from "@/lib/member-credit";
import { findPaymentTransactionByIntentId } from "@/lib/payment-transactions";
import { getStripePaymentMethodId, queueSupersededPaymentIntentRefundRecovery } from "@/lib/payment-recovery";
import { isSupersededCaptureOfBooking } from "@/lib/superseded-paid-intent";
import { BookingStatus, PaymentStatus } from "@prisma/client";
import { settleableStatusesFor } from "@/lib/payment-settleable-statuses";
import {
  EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY,
  PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY,
  REFUNDED_CARD_TRANSACTION_REPAYMENT_REQUIRED_BODY,
  SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY,
} from "@/lib/payment-recovery-contract";
import { clubFormatValues } from "@/lib/club-format-server";
import {
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
  transactionContendedResponse,
} from "@/lib/transaction-contended-response";

const schema = z.object({
  paymentIntentId: z.string().min(1),
});

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }

  const inactiveResponse = (await requireActiveSessionUser(session.user.id)) ?? (await refuseWhilePreviewing(session.user.id));
  if (inactiveResponse) {
    return inactiveResponse;
  }

  const { id: bookingId } = await params;
  const jsonBody = await parseJsonRequestBody(request);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = schema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  }

  const { paymentIntentId } = parsed.data;
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  const ipAddress = getClientIp(request);
  let succeededPaymentIntentObserved = false;
  let successfulIntentClassificationPending = false;

  try {
    const payment = await prisma.payment.findUnique({
      where: { bookingId },
      include: {
        booking: {
          select: {
            memberId: true,
            finalPriceCents: true,
            status: true,
            hasNonMembers: true,
            adminReviewStatus: true,
          },
        },
      },
    });

    if (!payment) {
      return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    }

    if (
      bookingOwner(payment.booking).memberId !== session.user.id &&
      !hasAdminAccess(session.user)
    ) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    if (payment.stripePaymentIntentId !== paymentIntentId) {
      // #4300 (`INV-PAY-138`): the pointer moved on to a fresh intent, but this
      // one is the booking's own and captured: a superseded capture is going back.
      if (await isSupersededCaptureOfBooking(paymentIntentId, bookingId)) {
        return NextResponse.json(SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY, { status: 409 });
      }
      return NextResponse.json(
        { error: "PaymentIntent does not match booking" },
        { status: 400 }
      );
    }

    // ALP-1276 (`INV-MOD-013`): an edit can park the booking for an officer while
    // the card is being charged. A payment already taken is still recorded, so
    // such a booking goes on to ask Stripe instead of being refused here.
    const parkedButSettleable =
      payment.booking.status === BookingStatus.AWAITING_REVIEW &&
      settleableStatusesFor({ kind: "stripe" }, payment.booking).includes(payment.booking.status);
    if (
      !parkedButSettleable &&
      !canCreateImmediatePaymentIntent({
        status: payment.booking.status,
        hasNonMembers: payment.booking.hasNonMembers,
      })
    ) {
      return NextResponse.json(
        {
          error:
            "This booking cannot be confirmed through the immediate-charge flow while it is still pending non-member review",
        },
        { status: 400 }
      );
    }

    if (payment.status === "SUCCEEDED" && payment.booking.status === "PAID") {
      await queueXeroInvoiceForPaidBooking({
        bookingId,
        createdByMemberId: session.user.id,
      });
      return NextResponse.json({ success: true });
    }

    const pi = await getPaymentIntent(paymentIntentId);
    if (pi.status !== "succeeded") {
      return NextResponse.json(
        { error: `Payment has not succeeded (status: ${pi.status})` },
        { status: 400 }
      );
    }
    successfulIntentClassificationPending = true;
    const pointedTransaction = await findPaymentTransactionByIntentId({
      paymentIntentId: pi.id,
    });
    const refundedHistory = pointedTransaction
      ? pointedTransaction.status === PaymentStatus.REFUNDED ||
        pointedTransaction.status === PaymentStatus.PARTIALLY_REFUNDED
      : payment.status === PaymentStatus.REFUNDED ||
        payment.status === PaymentStatus.PARTIALLY_REFUNDED;

    if (refundedHistory) {
      return NextResponse.json(
        REFUNDED_CARD_TRANSACTION_REPAYMENT_REQUIRED_BODY,
        { status: 409 },
      );
    }
    // #4300 (`INV-PAY-138`): a superseded intent's capture is refunded, never settled with.
    if (await queueSupersededPaymentIntentRefundRecovery(pi)) {
      logger.warn({ bookingId, paymentIntentId: pi.id }, "A superseded PaymentIntent was confirmed; it is being refunded and settled nothing (#4300)");
      return NextResponse.json(SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY, { status: 409 });
    }
    successfulIntentClassificationPending = false;
    // Stripe is authoritative for capture. From this point onward, an
    // unexpected local failure must never send the member back through an
    // ordinary payment-error path where they could try to pay again.
    succeededPaymentIntentObserved = true;

    // #1641 — accept the credit-reduced effective price (new intents) as well as
    // the full price (legacy in-flight intents). markBookingPaymentSucceeded
    // re-derives and enforces the same split under the capacity lock. The ledger
    // read is skipped for a full-price capture.
    // #3750: the booking's worth (price plus a recorded change fee) is the
    // full-price figure; less applied credit it is the effective one.
    const confirmWorthCents = bookingWorthCents({
      finalPriceCents: payment.booking.finalPriceCents,
      changeFeeCents: payment.changeFeeCents,
    });
    const confirmOwedCents =
      pi.amount === confirmWorthCents
        ? confirmWorthCents
        : bookingAmountOwedCents({
            finalPriceCents: payment.booking.finalPriceCents,
            changeFeeCents: payment.changeFeeCents,
            appliedCreditCents: await deriveBookingAppliedCreditCents(bookingId, prisma),
          });
    if (pi.amount !== confirmWorthCents && pi.amount !== confirmOwedCents) {
      // Stripe has already confirmed that money moved. An amount drift means
      // we cannot safely promote the booking from the snapshot above, but it
      // must never look like an ordinary validation failure that invites a
      // second payment. Keep the response provider-safe and use the same
      // status-unconfirmed contract as every unexpected post-capture failure.
      logger.error(
        {
          bookingId,
          capturedAmountCents: pi.amount,
          // #3955 review F7: what the booking owes is the expected figure.
          expectedOwedCents: confirmOwedCents,
          bookingAmountCents: payment.booking.finalPriceCents,
        },
        "Succeeded payment amount no longer matches booking total",
      );
      return NextResponse.json(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY, {
        status: 409,
      });
    }

    const reconciliation = await markBookingPaymentSucceeded({
      capturedAt: receiptCaptureTime(pi),
      format,
      bookingId,
      paymentIntentId: pi.id,
      amountCents: pi.amount,
      paymentMethodId: getStripePaymentMethodId(pi),
      owesPaidConfirmation: true,
    });

    if (
      reconciliation.outcome === "cancelled_refunded" ||
      reconciliation.outcome === "cancelled_refund_failed"
    ) {
      return NextResponse.json(
        {
          error:
            "Payment succeeded, but lodge capacity is no longer available for this booking.",
          status: "CANCELLED",
          refunded: reconciliation.outcome === "cancelled_refunded",
          capacityRefund: reconciliation.capacityRefund,
        },
        { status: 409 }
      );
    }

    // #4300: the settle's own check under lock(1) found the capture superseded.
    if (reconciliation.outcome === "superseded_capture") {
      return NextResponse.json(SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY, { status: 409 });
    }

    // #5433: the invoice first, then the owed confirmation a fresh PAID carries (once whichever path wins, #772; a stop
    // leaves it to the sweep), or the unkeyed fallback.
    await queueInvoiceAndDeliverPaidConfirmation(reconciliation, { bookingId, format, job: "confirm-payment",
      queueInvoice: () => queueXeroInvoiceForPaidBooking({ bookingId, createdByMemberId: session.user.id }) });

    logAudit({
      action: "booking.payment.confirmed",
      memberId: session.user.id,
      targetId: bookingId,
      subjectMemberId: bookingOwner(payment.booking).memberId,
      entityType: "Booking",
      entityId: bookingId,
      category: "payment",
      outcome: "success",
      summary: "Booking payment confirmed",
      details: JSON.stringify({
        paymentIntentId,
        amountCents: pi.amount,
      }),
      metadata: {
        paymentIntentId,
        amountCents: pi.amount,
        reconciliationOutcome: reconciliation.outcome,
      },
      ipAddress,
    });

    logger.info(
      { bookingId, paymentIntentId, amountCents: pi.amount },
      "Primary booking payment confirmed"
    );

    return NextResponse.json({ success: true });
  } catch (err) {
    if (successfulIntentClassificationPending) {
      logger.error(
        { err, bookingId },
        "Could not classify an existing successful card transaction",
      );
      return NextResponse.json(
        EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY,
        { status: 409 },
      );
    }
    const hostingRetry = hostingCoverageParticipantRetryResponse(
      err,
      succeededPaymentIntentObserved
        ? {
            paymentReceived: true,
            finalisationPending: true,
          }
        : undefined,
    );
    if (hostingRetry) return hostingRetry;
    // Before any capture is observed, a contended lock(1) transaction
    // (INV-LOCK-006) is retryable; after it, the payment-received answer below wins.
    if (!succeededPaymentIntentObserved) {
      const contended = transactionContendedResponse(
        err,
        "Primary payment confirmation contended for the lock(1) budget",
        {
          message: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
          context: { bookingId, paymentIntentId },
        },
      );
      if (contended) return contended;
    }
    // #1888 — never echo an unexpected error's message to the client (it can
    // carry Prisma constraint names or infrastructure detail); the raw error
    // stays in the log only.
    logger.error({ err, bookingId }, "Failed to confirm primary booking payment");
    if (succeededPaymentIntentObserved) {
      return NextResponse.json(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY, {
        status: 409,
      });
    }
    return NextResponse.json(
      { error: "Failed to confirm payment" },
      { status: 500 }
    );
  }
}

/**
 * The stored artefacts `isCancellationRefundDecisionRecorded` judges, read for
 * ONE booking (`INV-SSOT`). `cancellation-settled-money.ts` holds the decision
 * and stays a pure leaf, so its evidence is loaded here: for the Stripe
 * webhook's late notices (`cancelled-booking-late-capture.ts`) and for a
 * cancelled booking's own Xero invoice (`xero-cancelled-booking-invoice.ts`).
 * The booking-versus-Xero repair loads the same evidence in bulk.
 */
import type { CancellationRefundDecisionEvidence } from "@/lib/cancellation-settled-money";
import { buildBookingCancellationRefundIdempotencyKey } from "@/lib/payment-recovery-keys";
import { prisma } from "@/lib/prisma";

export async function loadCancellationRefundDecisionEvidence(
  bookingId: string
): Promise<CancellationRefundDecisionEvidence> {
  const [cancelledEvents, creditsFromCancellation, recoveryOperation] =
    await Promise.all([
      prisma.bookingEvent.findMany({
        where: { bookingId, type: "CANCELLED" },
        select: { type: true, snapshot: true },
      }),
      prisma.memberCredit.findMany({
        where: { sourceBookingId: bookingId },
        select: { type: true, description: true, amountCents: true },
      }),
      prisma.paymentRecoveryOperation.findUnique({
        where: {
          idempotencyKey: buildBookingCancellationRefundIdempotencyKey(bookingId),
        },
        select: { status: true },
      }),
    ]);
  return {
    bookingId,
    cancelledEvents,
    creditsFromCancellation,
    cancellationRefundRecoveryOperations: recoveryOperation
      ? [recoveryOperation]
      : [],
  };
}

/**
 * ALP-1203 (`INV-PAY-190`): a whole request that Stripe reports after the cut pieces were paid. Nothing can stop money
 * already sent: tell the officers once per row and whole refund, even when the charge's refunded total has not increased.
 * Read-only after the recorder's commit: no money writer, transaction or advisory key (`INV-LOCK-001`..`INV-LOCK-003`).
 * The existing replayable alert stores the warning for the payments sweep if sending fails (`INV-INT-042`).
 */
import type Stripe from "stripe";
import { sendReplayableAdminAlertOnceEver } from "@/lib/admin-alert-once-replayable";
import { madeUnderFormerRequest } from "@/lib/card-refund-earlier-key-refund";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import type { ClubFormat } from "@/lib/club-format";
import { CARD_REFUND_OPERATION_WHERE } from "@/lib/open-card-refund-owed";
import { refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { parseRefundAllocationPlan } from "@/lib/refund-allocation-plan";
import { refundOfRequest } from "@/lib/refund-slice-evidence";
import { formatCents } from "@/lib/utils";

export async function alertLateWholeCardRefunds(input: {
  paymentId: string;
  paymentTransactionId: string;
  paymentIntentId: string;
  refunds: readonly Stripe.Refund[];
  format: ClubFormat;
}): Promise<void> {
  if (!input.refunds.some((refund) => isRecordedRefundStatus(refund.status ?? "unknown"))) return;
  const rows = await prisma.paymentRecoveryOperation.findMany({
    where: { paymentId: input.paymentId, ...CARD_REFUND_OPERATION_WHERE },
    select: { id: true, type: true, bookingId: true, idempotencyKey: true, stripeKeyPrefix: true, allocationPlan: true },
  });
  if (!rows.some((row) => parseRefundAllocationPlan(row.allocationPlan)?.some((slice) => slice.cutFrom))) return;
  const recorded = new Map((await prisma.paymentRefund.findMany({
    where: { paymentId: input.paymentId },
    select: { stripeRefundId: true, paymentTransactionId: true, amountCents: true, status: true },
  })).filter((refund) => isRecordedRefundStatus(refund.status)).map((refund) => [refund.stripeRefundId, refund]));
  const listed = input.refunds.filter((refund) => isRecordedRefundStatus(refund.status ?? "unknown"));
  for (const row of rows) {
    const plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
    for (const whole of listed) {
      if (!recorded.has(whole.id)) continue;
      const former = plan.flatMap((slice) => slice.cutFrom ?? []).find((request) =>
        request.paymentTransactionId === input.paymentTransactionId && request.amountCents === whole.amount && madeUnderFormerRequest(row, request, whole),
      );
      if (!former) continue;
      const pieces = plan.filter((slice) => slice.cutFrom?.some((request) => request.stripeKey === former.stripeKey));
      // One marked hand-paid piece is not enough: the rest must also have reached the member. A refused refund or an
      // Undo is not money paid, and the whole itself must never be mistaken for one of the cut pieces it overlaps.
      // The rest is sent before it is marked, and a superseded payment's never is: its own key on the refund says it went.
      const paid = pieces.flatMap((piece) => {
        const madeId = piece.madeRefundId ?? refundOfRequest(listed, refundSliceStripeIdempotencyKey(cardRefundOperationStripeKeyPrefix(row), piece))?.id;
        const refund = madeId ? recorded.get(madeId) : undefined;
        return !piece.owedAgain && refund !== undefined && refund.stripeRefundId !== whole.id &&
          refund.paymentTransactionId === piece.paymentTransactionId && refund.amountCents >= piece.amountCents ? [refund.stripeRefundId] : [];
      });
      if (paid.length < pieces.length || pieces.reduce((cents, piece) => cents + piece.amountCents, 0) < former.amountCents) continue;
      const errorMessage = `Stripe reported the whole ${formatCents(whole.amount, input.format)} refund ${whole.id} for card refund ${row.id} after its split refund was already paid (${paid.join(", ")}). The member may have been paid back twice. Check these refunds in Stripe against the booking and agree how to recover any overpayment before paying anything else. The app sent no further refund.`;
      await sendReplayableAdminAlertOnceEver({
        key: `card-refund-late-whole:${row.id}:${whole.id}`,
        label: "late whole card refund alert",
        context: { operationId: row.id, stripeRefundId: whole.id, paymentId: input.paymentId },
        throwIfUnstored: true,
        alert: { kind: "payment-recovery", bookingId: row.bookingId, operationId: row.id, paymentIntentId: input.paymentIntentId, amountCents: whole.amount, errorMessage },
        format: input.format,
      });
    }
  }
}

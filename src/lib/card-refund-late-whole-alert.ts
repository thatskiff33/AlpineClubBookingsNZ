/**
 * ALP-1203 (`INV-PAY-190`): a whole request that Stripe reports after the cut pieces were paid. Nothing can stop money
 * already sent: tell the officers once per row and whole refund, even when the charge's refunded total has not increased.
 * A piece is paid by a Stripe refund, or by the bank payment that closed its row "Paid another way". Where some of it is still owed and
 * the app has given up on it, a person pays it next, so another warning says not to until the whole has been checked. A row with tries
 * left needs none: the check before its next send holds it on that whole.
 * Read-only after the recorder's commit: no money writer, transaction or advisory key (`INV-LOCK-001`..`INV-LOCK-003`).
 * The existing replayable alert stores the warning for the payments sweep if sending fails (`INV-INT-042`).
 */
import type Stripe from "stripe";
import { sendReplayableAdminAlertOnceEver } from "@/lib/admin-alert-once-replayable";
import { madeUnderFormerRequest } from "@/lib/card-refund-earlier-key-refund";
import { cardRefundCarriedTo, readCardRefundBankCloses } from "@/lib/card-refund-still-owed-origin";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import type { ClubFormat } from "@/lib/club-format";
import { CARD_REFUND_OPERATION_WHERE } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { cardRefundFailedLaterRefundId, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { parseRefundAllocationPlan, refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { refundOfRequest } from "@/lib/refund-slice-evidence";
import { formatCents } from "@/lib/utils";

interface RowRead {
  id: string;
  idempotencyKey: string;
  status: string;
  attempts: number;
}

/** Whether anything this row still owes is a person's to pay: on it, on a row its debt was moved to since, or on one raised for a refund of it that failed. */
async function isLeftToAPerson(row: RowRead, pieces: readonly RefundAllocationSlice[], rows: readonly RowRead[]): Promise<boolean> {
  const carriedTo = await cardRefundCarriedTo(prisma, rows);
  const refunds = new Set(pieces.flatMap((piece) => [piece.madeRefundId ?? piece.countedAtClose ?? []].flat()));
  const isFailedPiece = ({ idempotencyKey }: RowRead) => refunds.has(cardRefundFailedLaterRefundId(idempotencyKey) ?? "");
  const holding = new Set([row, ...rows.filter(isFailedPiece)]);
  for (const each of holding) for (const next of carriedTo.get(each.id) ?? []) holding.add(next);
  return [...holding].some(isPaymentRecoveryOperationExhausted);
}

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
    select: { id: true, type: true, bookingId: true, idempotencyKey: true, stripeKeyPrefix: true, allocationPlan: true, status: true, attempts: true },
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
      const paidBy = (piece: RefundAllocationSlice): string | null => {
        const madeId = piece.madeRefundId ?? refundOfRequest(listed, refundSliceStripeIdempotencyKey(cardRefundOperationStripeKeyPrefix(row), piece))?.id;
        const refund = madeId ? recorded.get(madeId) : undefined;
        return !piece.owedAgain && refund !== undefined && refund.stripeRefundId !== whole.id &&
          refund.paymentTransactionId === piece.paymentTransactionId && refund.amountCents >= piece.amountCents ? refund.stripeRefundId : null;
      };
      if (refundSliceCents(pieces) < former.amountCents) continue;
      let paid = pieces.map(paidBy);
      if (paid.includes(null) && (await readCardRefundBankCloses(prisma, [row.id])).bankCloses.has(row.id)) {
        // The bank paid what no refund made, less a slice its close counted on a refund: that one is paid while the refund stands.
        paid = pieces.map((piece, index) => paid[index] ?? (piece.madeRefundId || piece.owedAgain ? null
          : piece.countedAtClose === undefined ? "a payment made another way" : recorded.get(piece.countedAtClose)?.stripeRefundId ?? null));
      }
      const isPaid = !paid.includes(null);
      if (!isPaid && !(await isLeftToAPerson(row, pieces, rows))) continue;
      const by = [...new Set(paid.filter((each) => each !== null))].join(", ");
      const reported = `Stripe reported the whole ${formatCents(whole.amount, input.format)} refund ${whole.id} for card refund ${row.id}`;
      const errorMessage = isPaid
        ? `${reported} after its split refund was already paid (${by}). The member may have been paid back twice. Check these refunds in Stripe against the booking and agree how to recover any overpayment before paying anything else. The app sent no further refund.`
        : `${reported}, which the app had split${by ? ` and which was already paid in part (${by})` : ""}. The rest still shows as owed, but this refund may already have paid it. Do not pay the rest, by bank transfer or any other way, until you have checked these refunds in Stripe against the booking. The app sent no further refund.`;
      await sendReplayableAdminAlertOnceEver({
        // A key each, so the warning of money paid twice still follows if the rest is paid all the same.
        key: `${isPaid ? "card-refund-late-whole" : "card-refund-late-whole-unpaid"}:${row.id}:${whole.id}`,
        label: "late whole card refund alert",
        context: { operationId: row.id, stripeRefundId: whole.id, paymentId: input.paymentId },
        throwIfUnstored: true,
        alert: { kind: "payment-recovery", bookingId: row.bookingId, operationId: row.id, paymentIntentId: input.paymentIntentId, amountCents: whole.amount, errorMessage },
        format: input.format,
      });
    }
  }
}

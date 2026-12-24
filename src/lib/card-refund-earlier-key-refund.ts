/**
 * The app's own refund a card refund debt was sent under an EARLIER key
 * (#5535, INV-PAY-147). A refund Stripe made whose reply was lost is found by
 * its slice key before the slice is sent again. But when another refund answers
 * the debt meanwhile and fails later, the debt moves to a new key: the next
 * generation on an open row, or a row of its own (`madeByOperationId`) after a
 * closed one. The preflight's search by the slice's present key then misses the
 * refund already made, and the member would be paid twice.
 */
import type { PaymentRecoveryOperation } from "@prisma/client";
import type Stripe from "stripe";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { CARD_REFUND_OPERATION_WHERE, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { isRefundSliceKeyOfAnyGeneration } from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";

type CardRefundRow = Pick<PaymentRecoveryOperation, "id" | "type" | "idempotencyKey" | "stripeKeyPrefix" | "bookingId" | "allocationPlan">;

/** The refund each unmade slice (by index) already has, and the refunds too unclear to say so of: those hold the row. */
export type EarlierKeyRefunds = { adopt: Map<number, string>; hold: string[] };

const madeRefundIds = (plan: readonly RefundAllocationSlice[] | null): string[] => (plan ?? []).flatMap((slice) => (slice.madeRefundId ? [slice.madeRefundId] : []));

/**
 * The rows this slice's debt has been sent by: its own, the closed row whose
 * refund's failure raised it, that row's own maker, and so on back.
 */
function rowsThatSentSlice(operationId: string, slice: RefundAllocationSlice, rows: ReadonlyMap<string, CardRefundRow>): CardRefundRow[] {
  const senders = new Set<CardRefundRow>();
  let row = rows.get(operationId);
  let madeBy = slice.madeByOperationId;
  while (row && !senders.has(row)) {
    senders.add(row);
    row = madeBy ? rows.get(madeBy) : undefined;
    madeBy = parseRefundAllocationPlan(row?.allocationPlan ?? null)?.find(
      (each) => each.paymentTransactionId === slice.paymentTransactionId && each.amountCents === slice.amountCents,
    )?.madeByOperationId;
  }
  return [...senders];
}

/**
 * Look among the refunds the preflight already listed on one charge for any
 * made under an earlier key of this plan's unmade slices. The key names the
 * debt, the charge and the cents, so exactly one, still counted by the app's
 * own ledger and marked on no other slice, is that slice's refund. Anything
 * less clear holds: a wrong guess either pays twice or drops a debt.
 *
 * Plain reads after the preflight's provider read: no Stripe call, no lock.
 */
export async function findEarlierKeyRefunds({
  operationId,
  paymentId,
  plan,
  paymentTransactionId,
  counted,
}: {
  operationId: string;
  paymentId: string;
  /** The row's plan, with the refunds found under its present keys marked. */
  plan: readonly RefundAllocationSlice[];
  paymentTransactionId: string;
  /** The refunds Stripe lists on this charge as made. */
  counted: readonly Stripe.Refund[];
}): Promise<EarlierKeyRefunds> {
  const adopt: EarlierKeyRefunds["adopt"] = new Map();
  const hold: string[] = [];
  const onThisPlan = new Set(madeRefundIds(plan));
  const stamped = counted.filter((refund) => refund.metadata?.[REFUND_SLICE_KEY_METADATA] && !onThisPlan.has(refund.id));
  const unmade = [...plan.entries()].filter(([, slice]) => !slice.madeRefundId && slice.paymentTransactionId === paymentTransactionId);
  if (stamped.length === 0 || unmade.length === 0) return { adopt, hold };

  // Stripe's list can be stale: a refund the ledger already knows was refused
  // paid nothing, and is the very failure this slice may be owed for.
  const recorded = await prisma.paymentRefund.findMany({
    where: { paymentId, paymentTransactionId, stripeRefundId: { in: stamped.map((refund) => refund.id) } },
    select: { stripeRefundId: true, status: true },
  });
  const countedOnLedger = new Map(recorded.map((refund) => [refund.stripeRefundId, isRecordedRefundStatus(refund.status)]));
  const candidates = stamped.filter((refund) => countedOnLedger.get(refund.id) !== false);
  if (candidates.length === 0) return { adopt, hold };

  const operations: CardRefundRow[] = await prisma.paymentRecoveryOperation.findMany({
    where: { paymentId, ...CARD_REFUND_OPERATION_WHERE },
    select: { id: true, type: true, idempotencyKey: true, stripeKeyPrefix: true, bookingId: true, allocationPlan: true },
  });
  const rows = new Map(operations.map((row) => [row.id, row]));
  const taken = new Set(operations.filter((row) => row.id !== operationId).flatMap((row) => madeRefundIds(parseRefundAllocationPlan(row.allocationPlan))));
  for (const [index, slice] of unmade) {
    const prefixes = rowsThatSentSlice(operationId, slice, rows).map(cardRefundOperationStripeKeyPrefix);
    const found = candidates.filter((refund) =>
      prefixes.some((prefix) => isRefundSliceKeyOfAnyGeneration(refund.metadata![REFUND_SLICE_KEY_METADATA]!, prefix, slice)),
    );
    const [only] = found;
    if (!only) continue;
    if (found.length === 1 && only.amount === slice.amountCents && countedOnLedger.get(only.id) && !taken.has(only.id)) {
      adopt.set(index, only.id);
      taken.add(only.id);
    } else {
      hold.push(...found.map((refund) => refund.id));
    }
  }
  return { adopt, hold };
}

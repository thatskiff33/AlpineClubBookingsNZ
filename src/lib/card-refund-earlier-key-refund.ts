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
import { cardRefundDoorOf } from "@/lib/card-refund-own-note-share";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { CARD_REFUND_OPERATION_WHERE, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId, isRefundSliceKeyOfAnyGeneration } from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { madeRefundIdsOfPlan, REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";

type CardRefundRow = Pick<PaymentRecoveryOperation, "id" | "type" | "idempotencyKey" | "stripeKeyPrefix" | "bookingId" | "allocationPlan">;

/** The refund each unmade slice (by index) already has, and the refunds too unclear to say so of: those hold the row. */
export type EarlierKeyRefunds = { adopt: Map<number, string>; hold: string[] };

/** The rows a slice's debt has been sent by, and whether every move from one to the next is proved. */
type DebtSenders = { rows: ReadonlySet<CardRefundRow>; proved: boolean };

/**
 * The rows this slice's debt has been sent by: its own, the row whose refund's
 * failure raised it, that row's own maker, and so on back. The recorded maker
 * (`madeByOperationId`) can be a guess where two rows send the same metadata
 * (`madeByRow`), and an open row can have been re-planned for another row's
 * refund, so the failed refund itself is asked first: the row marked with it, or
 * whose slice key it carries. Failing both, a refund the app did not make can
 * only have answered the debt it moved (INV-PAY-176); one it did make, or one
 * Stripe does not list, proves nothing.
 */
function rowsThatSentSlice(
  operationId: string,
  slice: RefundAllocationSlice,
  rows: ReadonlyMap<string, CardRefundRow>,
  listed: ReadonlyMap<string, Stripe.Refund>,
): DebtSenders {
  const makersOf = (refundId: string) =>
    [...rows.values()].filter((row) => {
      const key = listed.get(refundId)?.metadata?.[REFUND_SLICE_KEY_METADATA];
      return madeRefundIdsOfPlan(parseRefundAllocationPlan(row.allocationPlan)).includes(refundId) ||
        (key !== undefined && isRefundSliceKeyOfAnyGeneration(key, cardRefundOperationStripeKeyPrefix(row), slice));
    });
  const madeOutsideApp = (refundId: string) => {
    const refund = listed.get(refundId);
    return refund !== undefined && cardRefundDoorOf(refund.metadata) === "outside-app";
  };
  const senders = new Set<CardRefundRow>();
  const replannedFor: string[] = [];
  let proved = true;
  const next = [rows.get(operationId)];
  while (next.length > 0) {
    const row = next.pop();
    if (!row || senders.has(row)) continue;
    senders.add(row);
    const sent = parseRefundAllocationPlan(row.allocationPlan)?.find(
      (each) => each.paymentTransactionId === slice.paymentTransactionId && each.amountCents === slice.amountCents,
    );
    replannedFor.push(...(sent?.failedRefundIds ?? []));
    const raisedFor = cardRefundFailedLaterRefundId(row.idempotencyKey);
    if (!raisedFor) continue;
    const makers = makersOf(raisedFor);
    if (makers.length === 0) {
      proved &&= madeOutsideApp(raisedFor);
      if (sent?.madeByOperationId) makers.push(...[rows.get(sent.madeByOperationId)].filter((maker) => maker !== undefined));
    }
    next.push(...makers);
  }
  for (const refundId of replannedFor) {
    const makers = makersOf(refundId);
    proved &&= makers.length === 0 ? madeOutsideApp(refundId) : makers.some((maker) => senders.has(maker));
  }
  return { rows: senders, proved };
}

/**
 * Look among the refunds the preflight already listed on one charge for any
 * made under an earlier key of this plan's unmade slices. The key names the
 * debt, the charge and the cents, so exactly one, still counted by the app's
 * own ledger and marked on no other slice, is that slice's refund, once every
 * move of the debt is proved. Anything less clear holds: a wrong guess either
 * pays twice or drops a debt.
 *
 * Plain reads after the preflight's provider read: no Stripe call, no lock.
 */
export async function findEarlierKeyRefunds({
  operationId,
  paymentId,
  plan,
  paymentTransactionId,
  listed,
  counted,
}: {
  operationId: string;
  paymentId: string;
  /** The row's plan, with the refunds found under its present keys marked. */
  plan: readonly RefundAllocationSlice[];
  paymentTransactionId: string;
  /** Every refund Stripe lists on this charge, failed ones too. */
  listed: readonly Stripe.Refund[];
  /** Those of them that count as made. */
  counted: readonly Stripe.Refund[];
}): Promise<EarlierKeyRefunds> {
  const adopt: EarlierKeyRefunds["adopt"] = new Map();
  const hold: string[] = [];
  const onThisPlan = new Set(madeRefundIdsOfPlan(plan));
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
  const taken = new Set(operations.filter((row) => row.id !== operationId).flatMap((row) => madeRefundIdsOfPlan(parseRefundAllocationPlan(row.allocationPlan))));
  const listedById = new Map(listed.map((refund) => [refund.id, refund]));
  for (const [index, slice] of unmade) {
    const senders = rowsThatSentSlice(operationId, slice, rows, listedById);
    const prefixes = [...senders.rows].map(cardRefundOperationStripeKeyPrefix);
    const found = candidates.filter((refund) =>
      prefixes.some((prefix) => isRefundSliceKeyOfAnyGeneration(refund.metadata![REFUND_SLICE_KEY_METADATA]!, prefix, slice)),
    );
    const [only] = found;
    if (!only) continue;
    if (senders.proved && found.length === 1 && only.amount === slice.amountCents && countedOnLedger.get(only.id) && !taken.has(only.id)) {
      adopt.set(index, only.id);
      taken.add(only.id);
    } else {
      hold.push(...found.map((refund) => refund.id));
    }
  }
  return { adopt, hold };
}

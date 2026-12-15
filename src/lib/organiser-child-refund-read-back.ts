/**
 * #3653, #4130 (`INV-PAY-114`): the payments cron's read-back of organiser
 * children's refunds still recorded as neither made nor refused. Split from
 * `organiser-child-refund-executor.ts`, whose writer records what it finds
 * (`recordOrganiserChildRefundStatus`).
 */
import type Stripe from "stripe";

import { READ_BACK_BUDGET_MS, READ_BACK_TIMEOUT_MS } from "@/lib/card-refund-status-sync";
import logger from "@/lib/logger";
import { recordOrganiserChildRefundStatus } from "@/lib/organiser-child-refund-executor";
import { ORGANISER_CHILD_REFUND_ROW_WHERE } from "@/lib/organiser-child-refund-row";
import { EXCLUDED_LEDGER_REFUND_STATUSES } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { retrieveRefund } from "@/lib/stripe";

/**
 * #3653: a child refund Stripe answered `pending` was recorded as made (a
 * pending refund is counted money back, `isRecordedRefundStatus`), and Stripe
 * can still fail it. The combined intent has no `Payment` of its own, so the
 * `charge.refunded` webhook resolves nothing for it. The payments cron reads
 * each such refund back from Stripe by its id and records one whose status
 * moved (`recordOrganiserChildRefundStatus`). Least recently read first, each
 * read stamped, and bounded (#4130). Never inside a transaction with the
 * provider call.
 */
export async function reconcilePendingOrganiserChildRefunds(
  stripe: { retrieveRefund: typeof retrieveRefund } = { retrieveRefund },
  limit = 25,
  // #4130: bounded as the card-refund read-back after it is, so a Stripe
  // brown-out never stalls the payments cron here.
  budgetMs = READ_BACK_BUDGET_MS,
): Promise<{ checked: number; reversed: number }> {
  const pending = await prisma.paymentRefund.findMany({
    where: {
      ...ORGANISER_CHILD_REFUND_ROW_WHERE,
      status: { notIn: [...EXCLUDED_LEDGER_REFUND_STATUSES, "succeeded"] },
    },
    select: { stripeRefundId: true, paymentId: true, status: true, stripePaymentIntentId: true },
    // #4130: least recently read first, each read stamped below, so neither a
    // refund that keeps timing out nor one Stripe keeps pending hogs a slot.
    orderBy: { updatedAt: "asc" },
    take: limit,
  });
  let reversed = 0;
  let checked = 0;
  const startedAt = performance.now();
  // Guarded on the status read: a concurrent write to the row is never overwritten.
  const stamp = (row: (typeof pending)[number]) =>
    prisma.paymentRefund
      .updateMany({ where: { stripeRefundId: row.stripeRefundId, status: row.status }, data: { updatedAt: new Date() } })
      .catch((err) => logger.error({ err, stripeRefundId: row.stripeRefundId }, "Could not stamp an organiser child refund's read-back"));
  for (const row of pending) {
    if (performance.now() - startedAt >= budgetMs) break;
    checked += 1;
    let refund: Stripe.Refund;
    try {
      refund = await stripe.retrieveRefund(row.stripeRefundId, { timeoutMs: READ_BACK_TIMEOUT_MS });
    } catch (err) {
      logger.error({ err, stripeRefundId: row.stripeRefundId }, "Could not read an organiser child refund back from Stripe");
      await stamp(row);
      continue;
    }
    if ((refund.status ?? row.status) === row.status) {
      await stamp(row);
      continue;
    }
    // #4130: one row whose record step keeps failing is logged and stamped, so
    // it neither ends the sweep nor comes first again on every run.
    const reversedCents = await recordOrganiserChildRefundStatus(row, refund).catch(async (err: unknown) => {
      logger.error({ err, stripeRefundId: row.stripeRefundId }, "Could not record an organiser child refund's new status; the next run reads it again");
      await stamp(row);
      return 0;
    });
    if (reversedCents > 0) reversed += 1;
  }
  return { checked, reversed };
}

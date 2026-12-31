/**
 * ALP-1242 (`INV-PAY-186`): FROM WHEN A HAND-MADE STRIPE REFUND THAT FITS NO DEBT HOLDS A CARD REFUND. Only one Stripe made since the
 * release that asks about them was installed does (owner, 28 Dec 2026, #5535: "No, new ones only"), dated by when its marker migration
 * finished here.
 */
import type { Prisma } from "@prisma/client";

import logger from "@/lib/logger";
import { readMigrationFinishedAt } from "@/lib/migration-finished-at";
import { stripeMadeAt, stripeSecondOf } from "@/lib/open-card-refund-owed";

export const CARD_REFUND_UNEXPLAINED_HOLD_CUTOFF_MIGRATION = "20270115150000_card_refund_unexplained_hold_cutoff";

/**
 * That cutoff, in whole seconds (Stripe dates a refund in seconds). A database with no migration history never ran an older release, so
 * every refund on it is new. With a history where the marker has not finished, no refund can be shown to be new: none holds, as before
 * this release, and the log says so.
 */
export async function cardRefundUnexplainedCutoffSeconds(db: Pick<Prisma.TransactionClient, "$queryRaw">): Promise<number> {
  const cutoff = await readMigrationFinishedAt(db, CARD_REFUND_UNEXPLAINED_HOLD_CUTOFF_MIGRATION);
  if (!cutoff.history) return Number.NEGATIVE_INFINITY;
  if (cutoff.finishedAtSeconds !== null) return cutoff.finishedAtSeconds;
  logger.error(
    { migration: CARD_REFUND_UNEXPLAINED_HOLD_CUTOFF_MIGRATION },
    "The unexplained Stripe refund cutoff migration has not finished here: no card refund is held on a hand-made refund that fits no debt (ALP-1242)",
  );
  return Number.POSITIVE_INFINITY;
}

/** Whether Stripe made the refund in the cutoff's own second or later. */
export const madeSinceUnexplainedCutoff = (refund: Parameters<typeof stripeMadeAt>[0], cutoffSeconds: number): boolean => stripeSecondOf(stripeMadeAt(refund)) >= cutoffSeconds;

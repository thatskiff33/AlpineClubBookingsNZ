/**
 * What a payment has promised back by hand and not yet sent (`INV-PAY-117`), in
 * a leaf of its own: `edit-refund-hand-back.ts` sizes its caps past the refunds
 * a credit note may record (ALP-1230, `INV-PAY-195`), and that reading needs
 * this figure, so the two would import each other.
 */
import type { PrismaClient } from "@prisma/client";
import { OPEN_NON_CANCELLATION_HAND_BACKS_SELECT } from "@/lib/manual-refund-task-settlement-rules";

/**
 * The one read a refund sizer needs for the money below: a client that can
 * aggregate `ManualRefundTask`. A transaction under the caller's locks, or the
 * pooled client for an advisory quote that holds none.
 */
export type OpenNonCancellationHandBackDb = Pick<PrismaClient, "manualRefundTask">;

/**
 * #3827 (`INV-PAY-117`): MONEY ALREADY PROMISED BACK, NOT YET SENT.
 *
 * An edit refund hand-back is raised when the edit commits, but the payment's
 * `refundedAmountCents` moves only when the treasurer marks it paid back. Until
 * then the payment still reads as if that money were refundable, so a second
 * reduction, a guest's acceptance or a cancellation would size its own refund
 * off cash the club has already promised - $250 of tasks against $200 taken.
 *
 * This is the sum of the OPEN edit refund hand-backs on one payment - and,
 * since D-3813-7, of the OPEN refund-request hand-backs, which an approved
 * appeal on an internet-banking booking raises on the same terms (without them
 * a second appeal could be approved against the cash the first one promised).
 * A completed one has moved `refundedAmountCents` and drops out here as it
 * does; a dismissed one was never sent, so its money is refundable again.
 */
export async function openNonCancellationHandBackCents(
  db: OpenNonCancellationHandBackDb,
  paymentId: string | null | undefined,
  /** #3949: a hand-back sizing its OWN completion leaves itself out. */
  excludeTaskId?: string,
): Promise<number> {
  if (!paymentId) return 0;
  const open = await db.manualRefundTask.aggregate({
    where: { paymentId, ...OPEN_NON_CANCELLATION_HAND_BACKS_SELECT.where, ...(excludeTaskId ? { NOT: { id: excludeTaskId } } : {}) },
    _sum: { amountCents: true },
  });
  return open._sum.amountCents ?? 0;
}

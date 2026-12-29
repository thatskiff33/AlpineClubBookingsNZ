import type { Prisma } from "@prisma/client";
import { issueActionToken } from "@/lib/action-tokens";

/**
 * Revoke every unused, unrevoked link for the booking and mint a fresh one.
 * MUST be called inside a transaction holding the booking's per-lodge advisory
 * lock — the revoke-then-create pair is what preserves the at-most-one-live-
 * token invariant across the settlement cron, the on-demand button, /pay
 * reissue and the review-approval email.
 */
export async function mintFreshPaymentLink(
  tx: Prisma.TransactionClient,
  bookingId: string,
  expiresAt: Date,
  now: Date,
  bookingRequestId?: string | null,
) {
  await tx.paymentLink.updateMany({
    where: { bookingId, revokedAt: null, usedAt: null },
    data: { revokedAt: now },
  });
  const { token, tokenHash } = issueActionToken();
  const created = await tx.paymentLink.create({
    data: { bookingId, bookingRequestId, tokenHash, expiresAt },
  });
  return { token, paymentLinkId: created.id, expiresAt };
}

/**
 * An offer back to the waitlist, in its original place: `createdAt` is not
 * written, so the entry keeps its join order (`INV-CAP-041`), and no lapse is
 * recorded. Shared by the cross-lodge confirm's refusals
 * (`waitlist-cross-lodge.ts`) and the owed offer notice for a lodge switched off
 * since the offer (`waitlist-offer-window-restart.ts`, ALP-1221).
 *
 * The caller's transaction holds lock(1) and the booking's own lodge key, which
 * the bed reconciliation needs. `entry` may have been read before them, even in
 * an earlier transaction, so the claim is guarded on the status, every offer
 * field and `updatedAt` as read: false means the row changed since and nothing
 * was written.
 */
import { BookingStatus, type Prisma } from "@prisma/client";

import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";

export async function revertOfferToWaitlisted(
  tx: Prisma.TransactionClient,
  entry: {
    id: string;
    checkIn: Date;
    checkOut: Date;
    lodgeId: string;
    updatedAt: Date;
    waitlistOfferedAt: Date | null;
    waitlistOfferExpiresAt: Date | null;
    waitlistOfferedLodgeId: string | null;
    waitlistOfferedPriceCents: number | null;
  },
): Promise<boolean> {
  const reverted = await tx.booking.updateMany({
    where: {
      id: entry.id,
      status: BookingStatus.WAITLIST_OFFERED,
      updatedAt: entry.updatedAt,
      waitlistOfferedAt: entry.waitlistOfferedAt,
      waitlistOfferExpiresAt: entry.waitlistOfferExpiresAt,
      waitlistOfferedLodgeId: entry.waitlistOfferedLodgeId,
      waitlistOfferedPriceCents: entry.waitlistOfferedPriceCents,
    },
    data: {
      status: BookingStatus.WAITLISTED,
      waitlistOfferedAt: null,
      waitlistOfferExpiresAt: null,
      waitlistOfferedLodgeId: null,
      waitlistOfferedPriceCents: null,
    },
  });
  if (reverted.count === 0) return false;
  await reconcileBedAllocationsForBookingWithLodgeLockHeld({
    bookingId: entry.id,
    db: tx,
    previousRange: { checkIn: entry.checkIn, checkOut: entry.checkOut },
  });
  return true;
}

/**
 * ALP-1442 (`INV-MOD-065`): whether other people's bookings hang off this one as the group
 * it hosts. Cancelling the organiser's booking closes its group, and where the organiser
 * pays it cancels every joiner with it, so nothing automatic may cancel one that has a
 * joiner still booked, paid or not.
 *
 * Locks (`INV-LOCK-001`): none of its own. The caller holds `lock(1)` and the booking's
 * lodge key, which every join takes one of before it writes its booking.
 */
import type { Prisma } from "@prisma/client";
import { ACTIVE_BOOKING_STATUSES } from "@/lib/booking-status";

export async function hostsGroupWithLiveJoiner(
  tx: Pick<Prisma.TransactionClient, "groupBookingJoin">,
  organiserBookingId: string,
): Promise<boolean> {
  const joiner = await tx.groupBookingJoin.findFirst({
    where: {
      groupBooking: { organiserBookingId },
      booking: { deletedAt: null, status: { in: [...ACTIVE_BOOKING_STATUSES] } },
    },
    select: { id: true },
  });
  return joiner !== null;
}

/**
 * An officer confirms a held booking with money owing and no saved card
 * (`POST /api/admin/bookings/[id]/confirm-pending-guests`): it moves to
 * payment-owed, and payment is arranged separately. Out of that route for its size.
 *
 * It claims no beds, but the children's rule is judged on the party (`INV-HOST-058`),
 * so it takes the two locks every writer of that party holds, global then lodge
 * (`INV-LOCK-001`, `INV-LOCK-002`), and the status, the officer's approval and the
 * beds commit together.
 */
import { BookingStatus } from "@prisma/client";

import type { SupervisionAnswer } from "@/lib/adult-supervision-answer";
import { approveConfirmGap, reviewAtHeldConfirm } from "@/lib/adult-supervision-confirm";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import type { ClubDateFormat } from "@/lib/club-time";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { prisma } from "@/lib/prisma";

const NO_LONGER_PENDING = { error: "Booking is no longer pending", status: 409 };

export async function moveHoldToPaymentOwed({
  bookingId,
  lodgeId,
  previousRange,
  officerId,
  answer,
  format,
}: {
  bookingId: string;
  /** Immutable, so the caller's pre-lock read may key the lock. */
  lodgeId: string;
  previousRange: { checkIn: Date; checkOut: Date };
  officerId: string;
  answer: SupervisionAnswer;
  format: ClubDateFormat;
}) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await acquireLodgeCapacityLock(tx, lodgeId);
    const locked = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { guests: { include: { nights: true, member: { select: { ageTier: true } } } } },
    });
    if (!locked || locked.status !== BookingStatus.PENDING) return NO_LONGER_PENDING;
    const review = await reviewAtHeldConfirm(tx, locked, { officer: true, answer, format });
    if (review.refusal) return review.refusal;

    const claimed = await tx.booking.updateMany({
      where: { id: bookingId, status: BookingStatus.PENDING },
      data: { status: BookingStatus.PAYMENT_PENDING, nonMemberHoldUntil: null },
    });
    if (claimed.count === 0) return NO_LONGER_PENDING;
    if (review.approval) await approveConfirmGap(tx, locked, { ...review.approval, format, officerId });
    await reconcileBedAllocationsForBookingWithLodgeLockHeld({ bookingId, db: tx, previousRange });
    return { ok: true as const };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

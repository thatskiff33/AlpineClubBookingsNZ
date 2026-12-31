import type { Prisma } from "@prisma/client";

import type { BatchModificationResponse } from "@/lib/booking-batch-modification-service";
import type { LinkedMoveReview } from "@/lib/hosting-coverage-linked-move-client";

/**
 * What the bookings a linked move drags along leave for an officer (`INV-HOST-057`),
 * for the offer and its accept key: on each booking, and on the other half of a split
 * one that stays where it is.
 *
 * Read once every booking has moved. Two halves moving together are judged one after
 * the other, so the first can open a review that the second one's move closes: only a
 * review still open is named, and a half that moved too is named as itself.
 */
export async function linkedMoveReviewsLeft(
  tx: Pick<Prisma.TransactionClient, "booking">,
  moved: ReadonlyArray<{
    bookingId: string;
    result: Pick<BatchModificationResponse, "booking" | "openedNights" | "otherHalvesOpened">;
  }>,
): Promise<Map<string, LinkedMoveReview>> {
  const movedIds = new Set(moved.map(({ bookingId }) => bookingId));
  const named = moved.filter(({ result }) => result.openedNights.length + result.otherHalvesOpened.length > 0);
  if (named.length === 0) return new Map();
  const open = new Set(
    (
      await tx.booking.findMany({
        where: {
          id: { in: named.flatMap(({ bookingId, result }) => [bookingId, ...result.otherHalvesOpened.map((half) => half.bookingId)]) },
          requiresAdminReview: true,
        },
        select: { id: true },
      })
    ).map(({ id }) => id),
  );
  return new Map(
    named.flatMap(({ bookingId, result }): Array<[string, LinkedMoveReview]> => {
      const reviewNights = open.has(bookingId) ? result.openedNights : [];
      const halves = result.otherHalvesOpened.filter((half) => open.has(half.bookingId) && !movedIds.has(half.bookingId));
      if (reviewNights.length + halves.length === 0) return [];
      const otherPart =
        halves.length > 0
          ? {
              nights: [...new Set(halves.flatMap((half) => half.nights))].sort(),
              cannotCheckIn: halves.some((half) => half.cannotCheckIn),
            }
          : null;
      return [[bookingId, { reviewNights, cannotCheckIn: result.booking.status !== "AWAITING_REVIEW", otherPart }]];
    }),
  );
}

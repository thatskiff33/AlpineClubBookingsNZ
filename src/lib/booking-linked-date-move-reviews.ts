import type { Prisma } from "@prisma/client";

import { isSupervisingAdult, nightsOf } from "@/lib/adult-supervision";
import { parseSupervisionEvidence } from "@/lib/adult-supervision-evidence";
import { reviewStopsCheckIn } from "@/lib/adult-supervision-party";
import type { BatchModificationResponse } from "@/lib/booking-batch-modification-service";
import type { LinkedMoveReview } from "@/lib/hosting-coverage-linked-move-client";

/**
 * The bookings a linked move drags along, in the order it moves them: those with an
 * adult who has agreed to come first. A dates-only move puts every guest on every
 * night, so such a half covers its own children, and is there already when the half
 * that relies on it is judged. An unpaid one is then never parked for a gap the
 * finished move does not have.
 */
export async function coverMovesFirst<Row extends { bookingId: string }>(
  tx: Pick<Prisma.TransactionClient, "bookingGuest">,
  rows: readonly Row[],
): Promise<Row[]> {
  if (rows.length < 2) return [...rows];
  const guests = await tx.bookingGuest.findMany({
    where: { bookingId: { in: rows.map(({ bookingId }) => bookingId) } },
    select: { bookingId: true, ageTier: true, member: { select: { ageTier: true } }, consentStatus: true },
  });
  const covers = new Set(guests.filter(isSupervisingAdult).map(({ bookingId }) => bookingId));
  return [...rows.filter((row) => covers.has(row.bookingId)), ...rows.filter((row) => !covers.has(row.bookingId))];
}

/**
 * What the bookings a linked move drags along leave for an officer (`INV-HOST-057`),
 * for the offer and its accept key: on each booking, and on the other half of a split
 * one that stays where it is.
 *
 * Read once every booking has moved. A half's review can be opened by the other half's
 * move and closed or narrowed by its own: only nights a review still records are named,
 * and a half that moved too is named as itself.
 */
export async function linkedMoveReviewsLeft(
  tx: Pick<Prisma.TransactionClient, "booking">,
  moved: ReadonlyArray<{
    bookingId: string;
    result: Pick<BatchModificationResponse, "booking" | "openedNights" | "otherHalvesOpened">;
  }>,
): Promise<Map<string, LinkedMoveReview>> {
  const movedIds = new Set(moved.map(({ bookingId }) => bookingId));
  const openedByOthers = moved.flatMap(({ result }) => result.otherHalvesOpened);
  if (openedByOthers.length === 0 && moved.every(({ result }) => result.openedNights.length === 0)) return new Map();
  const rows = await tx.booking.findMany({
    where: {
      id: { in: [...movedIds, ...openedByOthers.map((half) => half.bookingId)] },
      requiresAdminReview: true,
    },
    select: { id: true, adultSupervisionEvidence: true },
  });
  const recorded = new Map(
    rows.map((row) => [row.id, new Set(nightsOf(parseSupervisionEvidence(row.adultSupervisionEvidence)?.uncovered ?? []))]),
  );
  const stillOpen = (bookingId: string, nights: readonly string[]) =>
    nights.filter((night) => recorded.get(bookingId)?.has(night));
  return new Map(
    moved.flatMap(({ bookingId, result }): Array<[string, LinkedMoveReview]> => {
      // Nights this move opened on it, or that another half's move did before it followed.
      const opened = [...result.openedNights, ...openedByOthers.filter((half) => half.bookingId === bookingId).flatMap((half) => half.nights)];
      const reviewNights = stillOpen(bookingId, [...new Set(opened)].sort());
      const halves = result.otherHalvesOpened
        .filter((half) => !movedIds.has(half.bookingId))
        .map((half) => ({ ...half, nights: stillOpen(half.bookingId, half.nights) }))
        .filter((half) => half.nights.length > 0);
      if (reviewNights.length + halves.length === 0) return [];
      const otherPart =
        halves.length > 0
          ? {
              nights: [...new Set(halves.flatMap((half) => half.nights))].sort(),
              cannotCheckIn: halves.some((half) => half.cannotCheckIn),
            }
          : null;
      return [[bookingId, { reviewNights, cannotCheckIn: reviewStopsCheckIn(result.booking.status), otherPart }]];
    }),
  );
}

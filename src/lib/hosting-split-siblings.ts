import { BookingStatus, type Prisma } from "@prisma/client";

import { bookingOwner } from "@/lib/booking-owner";
import { sameOwnerSplitSiblingWhere } from "@/lib/split-guest-children";

/**
 * The people staying with this booking's party who are carried on a SIBLING
 * booking row: its direct parent, or its direct children, belonging to the SAME
 * member and still live.
 *
 * This is the split-booking shape (#738) and nothing else. The same-member
 * filter is what keeps a group booking out: a joiner's booking hangs off the
 * organiser's, but belongs to a different member, so the organiser's adults are
 * never borrowed to host somebody else's guests. Cancelled, bumped and
 * soft-deleted rows are excluded — a bumped sibling is not staying.
 */
export function hostingSiblingWhere(
  // #3480: the owner column as fetched, nullable since #3369. An organisation's
  // siblings are the organisation's other halves — `memberId: null` inside the
  // parent/child `OR` — which is the same relationship a member's halves have.
  booking: { id: string; parentBookingId: string | null; memberId: string | null },
): Prisma.BookingWhereInput {
  return {
    ...sameOwnerSplitSiblingWhere({
      id: booking.id,
      parentBookingId: booking.parentBookingId,
      memberId: bookingOwner(booking).memberId,
    }),
    ...HOSTING_SIBLING_LIFECYCLE_WHERE,
  };
}

/**
 * Which sibling rows are still real: the lifecycle half of the clause above,
 * spelled once (`INV-SSOT-001`).
 *
 * Extracted because the batched split-pair reader (`adult-member-hosting-review.ts`) needs the identical
 * filter over a different key set — `id IN (...)` rather than the parent/child
 * `OR` — and two hand-written copies of "cancelled, bumped and soft-deleted are
 * out" is exactly the arrangement where one of them later admits a cancelled
 * booking as somebody's Group Trip.
 */
export const HOSTING_SIBLING_LIFECYCLE_WHERE: Prisma.BookingWhereInput = {
  deletedAt: null,
  status: { notIn: [BookingStatus.CANCELLED, BookingStatus.BUMPED] },
};

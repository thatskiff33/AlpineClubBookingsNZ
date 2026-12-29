import { z } from "zod";

import { jsonObjectOrNull } from "@/lib/api-error-message";
import { changeRequestSummaryParts } from "@/lib/booking-change-request-guests";
import { dateOnlyStringSchema } from "@/lib/date-only-schema";

/**
 * What the booking page says a change request asked for, for a member who is
 * only a guest on that booking (ALP-1275): the dates, how many guests to add or
 * remove, how many stays to change, and that a promo code was asked for. Rebuilt
 * from the stored parts and never the stored summary, which can name people and
 * codes the page does not otherwise show that guest.
 *
 * `BookingReviewNotices` is shown it through `bookingReviewNoticesFor`, which
 * also decides who gets it.
 */

/** Said where nothing more can be: an unreadable request, or one that names no change. */
export const CHANGE_REQUEST_UNNAMED_SUMMARY = "Booking change request";

// A part that cannot be read is left out, and the others are still said.
const optionalDay = dateOnlyStringSchema.nullish().catch(null);
const optionalList = z.array(z.unknown()).nullish().catch(null);

/**
 * The parts either kind of request stores, counted and never read into: a
 * locked-period request keeps them in `requested`, a policy exception in
 * `delta`, where the guests to remove are ids.
 */
const askedForSchema = z.object({
  checkIn: optionalDay,
  checkOut: optionalDay,
  addGuests: optionalList,
  removeGuests: optionalList,
  removeGuestIds: optionalList,
  guestStayRanges: optionalList,
  requestedEffectiveDate: optionalDay,
  promoChange: z.unknown().optional(),
  officerEntry: z.unknown().optional(),
});

const countOf = (count: number): string => `${count} guest${count === 1 ? "" : "s"}`;

export function linkedGuestChangeRequestSummary(requestedChanges: unknown): string {
  const stored = jsonObjectOrNull(requestedChanges);
  const asked = askedForSchema.safeParse(stored?.delta ?? stored?.requested);
  if (!asked.success) return CHANGE_REQUEST_UNNAMED_SUMMARY;
  const { addGuests, removeGuests, removeGuestIds, promoChange, officerEntry, ...rest } = asked.data;
  const added = addGuests?.length ?? 0;
  const removed = new Set(removeGuests ?? removeGuestIds).size;
  const parts = changeRequestSummaryParts({
    // An officer enters guests only on a request whose other parts repeat the
    // booking as it stands (`withOfficerEnteredGuests`), so those are not said.
    ...(officerEntry ? {} : rest),
    added: added > 0 ? countOf(added) : null,
    removed: removed > 0 && !officerEntry ? countOf(removed) : null,
  });
  // A promo change on a request only ever adds a code (`promoChangeRefusal`).
  if (promoChange) parts.push("apply a promo code");
  return parts.length > 0 ? parts.join("; ") : CHANGE_REQUEST_UNNAMED_SUMMARY;
}

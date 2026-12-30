import { noBookingAdultReason } from "@/lib/bed-allocation-unplaced-reason";
import type { BucketGuestGroup, DashboardPayload } from "./types";

/** The board's waiting guests, one card each, with why automatic allocation skipped them. */
export function buildBucketGroups({
  unallocatedGuestNights,
  suggestedUnallocatedGuestNights,
}: Pick<
  DashboardPayload,
  "unallocatedGuestNights" | "suggestedUnallocatedGuestNights"
>): BucketGuestGroup[] {
  const groups = new Map<string, BucketGuestGroup>();

  for (const guestNight of unallocatedGuestNights) {
    const existing = groups.get(guestNight.bookingGuestId);
    if (existing) {
      existing.stayDates.push(guestNight.stayDate);
      continue;
    }

    groups.set(guestNight.bookingGuestId, {
      bookingGuestId: guestNight.bookingGuestId,
      bookingId: guestNight.bookingId,
      guestName: guestNight.guestName,
      guestAgeTier: guestNight.guestAgeTier,
      memberName: guestNight.memberName,
      stayDates: [guestNight.stayDate],
    });
  }

  for (const group of groups.values()) {
    group.stayDates.sort();
    group.unplacedReason = noBookingAdultReason(
      group.bookingGuestId,
      group.stayDates,
      suggestedUnallocatedGuestNights,
    );
  }

  return [...groups.values()];
}

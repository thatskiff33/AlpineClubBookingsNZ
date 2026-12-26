import type { HoldConflictBooking } from "@/lib/capacity";
import { formatStayDateOrNull, type ClubDateFormat } from "@/lib/club-time";

/** More names than this would not be read in a message; the booking page lists them all. */
const MAX_NAMED_BOOKINGS = 5;

type OverlappingBooking = Pick<HoldConflictBooking, "memberName" | "checkIn" | "checkOut">;

/**
 * What an officer is told about the existing bookings a new whole-lodge hold
 * overlaps (ALP-1143): the one sentence for a school approval, a member
 * whole-lodge approval and the hold control on a booking (`INV-SSOT-001`). The
 * hold never refuses or moves them (ADR-001 decision 1), so it names them. Null
 * when there is nothing to say. ADMIN ONLY: it names other people's bookings.
 *
 * `bookings` is null when the check itself failed, which is not the same as none.
 */
export function overlappingBookingsSentence(
  bookings: readonly OverlappingBooking[] | null | undefined,
  format: ClubDateFormat,
): string | null {
  if (bookings === null) {
    return "Existing bookings on these nights could not be checked. Open the booking to see any that overlap.";
  }
  if (!bookings || bookings.length === 0) return null;

  const day = (value: string) => formatStayDateOrNull(value, format) ?? value;
  const named = bookings
    .slice(0, MAX_NAMED_BOOKINGS)
    .map((booking) => `${booking.memberName} (${day(booking.checkIn)} to ${day(booking.checkOut)})`);
  const unnamed = bookings.length - named.length;
  if (unnamed > 0) named.push(`${unnamed} more, listed on the booking`);
  const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;

  return bookings.length === 1
    ? `1 existing booking overlaps these nights and was NOT cancelled: ${list}. Sort it out with the people involved.`
    : `${bookings.length} existing bookings overlap these nights and were NOT cancelled: ${list}. Sort them out with the people involved.`;
}

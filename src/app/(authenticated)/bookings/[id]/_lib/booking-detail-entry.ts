import { hasAdminAccess } from "@/lib/access-roles";
import { bookingOwnerOrGuestWhere } from "@/lib/member-self-read";
import { prisma } from "@/lib/prisma";
import { loadBookingDetail, type BookingDetailRecord } from "./load-booking-detail";
import {
  canViewBookingsAsAdmin,
  removedBookingEntitledViewerWhere,
  type BookingDetailSession,
} from "./booking-detail-viewer";

export type BookingDetailEntry =
  /** The booking to render; the page's own viewer guard still runs on it. */
  | { kind: "FOUND"; booking: BookingDetailRecord }
  /** Removed, and this viewer owns it or is a guest on it: explain, don't 404. */
  | { kind: "REMOVED_FOR_VIEWER" }
  /** Never existed, or removed and this viewer is not entitled to know. */
  | { kind: "NOT_FOUND" };

/**
 * WHAT THE BOOKING PAGE OPENS WITH (owner decision 20 Nov 2026, #5266;
 * `INV-ADDPAY-034`; #5459).
 *
 * A Full Admin keeps the record view of a removed booking, as before, and an
 * admin-area viewer (Booking Officer, read-only admin) still reads any live
 * booking. A plain member reads only a live booking they own or are a guest
 * on: the entitlement filter is part of the read itself, so a booking they may
 * not open loads nothing — not even its relations. Anybody who is not a Full
 * Admin then gets ONE narrow existence check, whose `where` already demands
 * that the viewer own the booking or be a guest on it: a hit is the only thing
 * that can turn "not found" into "removed".
 *
 * WHY THE "NOT FOUND" PATHS ARE THE SAME CALLS. For a plain member, a booking
 * that never existed, somebody else's live booking, and a removed booking
 * this viewer is not entitled to all run exactly the same two queries with the
 * same arguments and all come back `NOT_FOUND`, so a guessed or forwarded id
 * tells a stranger nothing — not by the page, not by the number of round
 * trips. Only the RESULTS differ, and only for an entitled viewer.
 */
export async function resolveBookingDetailEntry({
  id,
  session,
}: {
  id: string;
  session: BookingDetailSession;
}): Promise<BookingDetailEntry> {
  const isAdmin = hasAdminAccess(session.user);
  const readsAnyLiveBooking = isAdmin || canViewBookingsAsAdmin(session.user);
  const booking = await loadBookingDetail(id, {
    includeDeleted: isAdmin,
    onlyIf: readsAnyLiveBooking ? undefined : bookingOwnerOrGuestWhere(session.user.id),
  });
  if (booking) return { kind: "FOUND", booking };
  if (isAdmin) return { kind: "NOT_FOUND" };

  const removedForViewer = await prisma.booking.findFirst({
    where: removedBookingEntitledViewerWhere(id, session.user.id),
    select: { id: true },
  });
  return removedForViewer ? { kind: "REMOVED_FOR_VIEWER" } : { kind: "NOT_FOUND" };
}

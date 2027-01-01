import type { Prisma } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { cancelledCardWhose } from "@/lib/cancel-hand-back-words";
import { bookingOwnerOrGuestWhere } from "@/lib/member-self-read";
import type { auth } from "@/lib/auth";
import type { RefusalAudience } from "@/hooks/refused-write";
import { hasAdminAccess } from "@/lib/access-roles";
import {
  bookingManagementAuthorizationRole,
  canSeeBookingAdminTools,
  hasAdminAreaAccess,
} from "@/lib/admin-permissions";
import type { BookingDetailRecord } from "./load-booking-detail";

export type BookingDetailSession = NonNullable<Awaited<ReturnType<typeof auth>>>;

/**
 * WHO IS LOOKING, and what that lets them do on this booking (#2958).
 *
 * Every viewer predicate the booking page gates on, resolved once from the
 * session and the loaded booking. Pure: it reads no database and refuses
 * nobody — the page keeps the `notFound()` (a redirect until #5459) that gates
 * on exactly the three predicates it always used. The authorization helpers
 * this composes are the canonical ones; nothing here re-derives a role.
 *
 * Moved verbatim from `page.tsx`, comments included.
 */
export function resolveBookingDetailViewer({
  session,
  booking,
}: {
  session: BookingDetailSession;
  booking: BookingDetailRecord;
}) {
  const isAdmin = hasAdminAccess(session.user);
  // Issue #1313 (option A2): a Booking Officer (bookings:edit) resolves to ADMIN
  // so the edit policy and the BookingEditor treat them as acting on-behalf of
  // the member — matching the widened /api/bookings/[id]/modify authority. A
  // Full Admin already resolves to ADMIN; member / read-only viewers stay USER.
  const viewerAuthorizationRole = bookingManagementAuthorizationRole(session.user);
  const isBookingOwner = bookingOwner(booking).memberId === session.user.id;
  // The viewer's OWN guest row, kept rather than thrown away: its consent state
  // decides what operational detail (the door code, below) this viewer may see.
  const viewerGuestRow =
    booking.guests.find((guest) => guest.memberId === session.user.id) ?? null;
  const isLinkedGuestViewer = !isBookingOwner && !isAdmin && viewerGuestRow !== null;
  const canManageBooking = isBookingOwner || isAdmin;
  // Issue #1289: Booking Officer / Read-only Admin reach the admin bookings
  // list and calendar (gated on bookings-area view), so the member-facing
  // detail route must admit the same viewers read-only for list/detail parity.
  // This is a genuinely read-only path (same shape as isLinkedGuestViewer):
  // every write/cancel/pay/modify/notes/admin-tools control below stays gated
  // on canManageBooking or isAdmin, so this predicate never widens a mutation.
  const canViewAsAdmin = canViewBookingsAsAdmin(session.user);
  // Issue #1313 (option A2): a Booking Officer (the ADMIN_BOOKINGS bundle carries
  // bookings:edit) may operate the admin-tooling cluster AND the member-facing
  // write controls on ANY booking, not just one they own. The admin-tooling
  // controls front routes under /api/admin/bookings/* (copy,
  // confirm-pending-guests, admin requested-room) that already authorize on
  // bookings:edit. The member-facing /api/bookings/[id]/* routes (cancel, modify,
  // notes, arrival-time) are now widened to also accept bookings:edit (this PR),
  // so their buttons include canAdminEditBookings and flow through the same
  // admin-on-behalf path as a Full Admin (see actingOnBehalf below) — the button
  // and its backing API widen together, never a button ahead of its route.
  const canAdminEditBookings = hasAdminAreaAccess(session.user, {
    area: "bookings",
    level: "edit",
  });
  // Full Admins and Booking Officers both see the admin-operational tooling.
  // #3278: the composition moved to `canSeeBookingAdminTools` so the member
  // bookings list can gate its money verdicts on the SAME predicate rather than
  // on a second spelling of it (`INV-SSOT`). Same answer as before, one home.
  const canSeeAdminTools = canSeeBookingAdminTools(session.user);
  // #3528: withdrawing an additional-payment request retires money
  // instruments, which is the payments board's authority (`finance:edit`),
  // not the booking officer's. The route re-checks the same permission.
  const canEditFinance = hasAdminAreaAccess(session.user, {
    area: "finance",
    level: "edit",
  });
  // Issue #1313 (option A2): a non-owner Full Admin OR Booking Officer cancels /
  // modifies on behalf of the member. Both flow through the SAME admin-on-behalf
  // semantics (suppress owner second-person framing, policy wording, and the
  // suppress-customer-notification path) rather than a separate officer code
  // path — so this one predicate replaces the earlier isAdmin-only actingAsAdmin.
  const actingOnBehalf = (isAdmin || canAdminEditBookings) && !isBookingOwner;
  // #5347: who the controls below word a refusal for. An officer is told what
  // their admin role lacks; the owner never is, whatever roles they also hold.
  const refusalAudience: RefusalAudience = actingOnBehalf ? "admin" : "member";
  // A non-owner admin-type viewer (Full Admin, Booking Officer, or read-only
  // admin) must not be addressed with owner second-person copy ("your place /
  // your stay") — issue #1289. Linked guests keep the member framing.
  const nonOwnerAdminViewer = !isBookingOwner && canViewAsAdmin;
  // #3991: WHO MAY SEE THE BOOKING OWNER'S MONEY BEYOND ITS PRICE — their
  // account credit (elected, applied, held or restored) and a refund still being
  // handed back to them: the owner, anyone who can manage the booking, and
  // admin-type viewers including read-only ones. In practice everyone the page
  // admits except a linked guest — and it is decided HERE, once, so a read-only
  // admin who is also a guest on the booking gets one answer on every surface.
  // ALP-1275, ALP-1318: `bookingReviewNoticesFor` and the page's narrative read
  // it too, for who reads a change request's own words and the officer's review
  // note, so narrowing it for money narrows those as well.
  const canSeeOwnerCredit = canManageBooking || nonOwnerAdminViewer;
  return {
    refundWhose: cancelledCardWhose(bookingOwner(booking).memberId, session.user.id),
    isAdmin,
    viewerAuthorizationRole,
    isBookingOwner,
    viewerGuestRow,
    isLinkedGuestViewer,
    canManageBooking,
    canViewAsAdmin,
    canAdminEditBookings,
    canSeeAdminTools,
    canEditFinance,
    actingOnBehalf,
    refusalAudience,
    nonOwnerAdminViewer,
    canSeeOwnerCredit,
  };
}

/**
 * Whether this viewer reads ANY live booking, read-only: the bookings-area
 * view grant (#1289). One spelling, shared by the viewer rule above and
 * `bookingDetailEntitlementFilter`. Nothing outside this file calls this
 * function.
 */
function canViewBookingsAsAdmin(user: BookingDetailSession["user"]): boolean {
  return hasAdminAreaAccess(user, { area: "bookings", level: "view" });
}

/**
 * The #5459 entitlement filter for `loadBookingDetail`'s `onlyIf`.
 *
 * Undefined for a full admin or anyone with bookings-area view, who may open
 * any live booking. For everyone else, the owner-or-guest filter, so a booking
 * they may not open matches nothing and loads no relations. One spelling for
 * the booking page and the invoice download. The page's full read options,
 * this filter plus who may load a removed booking, are
 * `bookingDetailReadOptions`.
 */
export function bookingDetailEntitlementFilter(
  user: BookingDetailSession["user"],
): Prisma.BookingWhereInput | undefined {
  if (hasAdminAccess(user) || canViewBookingsAsAdmin(user)) return undefined;
  return bookingOwnerOrGuestWhere(user.id);
}

/**
 * The options the booking page passes to `loadBookingDetail` (#5266, #5459).
 *
 * A Full Admin still loads a removed booking; everyone else does not, and a
 * plain member's read also carries `bookingDetailEntitlementFilter`. The
 * supplementary-invoice observation read uses this so those two choices stay
 * one fact. The invoice download does not: it always excludes a removed booking.
 */
export function bookingDetailReadOptions(user: BookingDetailSession["user"]): {
  includeDeleted: boolean;
  onlyIf: Prisma.BookingWhereInput | undefined;
} {
  return {
    includeDeleted: hasAdminAccess(user),
    onlyIf: bookingDetailEntitlementFilter(user),
  };
}

export type BookingDetailViewer = ReturnType<typeof resolveBookingDetailViewer>;

/**
 * A REMOVED booking this member would be let onto as its owner or as a guest on
 * it — `bookingOwnerOrGuestWhere`, the query form of `isBookingOwner ||
 * viewerGuestRow !== null` above, which the page's live read uses too (owner
 * decision 20 Nov 2026, #5266; `INV-ADDPAY-034`; #5459).
 *
 * Role grants nothing here: a Booking Officer or read-only admin is admitted to
 * a live booking by `canViewAsAdmin`, not by this filter, and one who is
 * neither the owner nor a guest is not entitled to be told what became of a
 * removed booking. An organisation-owned booking matches no member, exactly as
 * `bookingOwner(booking).memberId` never equals a member's id there.
 */
export function removedBookingEntitledViewerWhere(
  bookingId: string,
  viewerMemberId: string,
): Prisma.BookingWhereInput {
  return {
    id: bookingId,
    deletedAt: { not: null },
    ...bookingOwnerOrGuestWhere(viewerMemberId),
  };
}

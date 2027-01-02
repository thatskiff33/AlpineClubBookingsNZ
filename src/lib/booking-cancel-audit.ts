import { logAudit } from "@/lib/audit";
import { bookingOwner } from "@/lib/booking-owner";

// ---------------------------------------------------------------------------
// The cancellation audit funnel (#4927 moved it out of `booking-cancel.ts`
// unchanged). Every cancel branch, and the split-child cascade, writes its
// `booking.cancel` row through here, with the exclusive-hold release row when
// the pre-cancel snapshot held one.
// ---------------------------------------------------------------------------

type CancellationAuditBooking = {
  // #3369: NULL for an organisation-owned booking, and that flows straight
  // through to the audit row's `subjectMemberId`. `INV-PRIV-019`: an audit
  // subject stays a PERSON, so a school booking writes no subject member and
  // the booking itself carries the identity through entityType/entityId.
  memberId: string | null;
  status: string;
  checkIn: Date;
  checkOut: Date;
  // Pre-cancel exclusive whole-lodge hold state (#177). The cancellation audit
  // funnel reads these from the pre-update snapshot so it can emit a
  // `booking.exclusiveHold.released` entry when the terminal transition
  // auto-released a hold. Optional: not every snapshot handed to this helper
  // carries them (e.g. provisional child bookings never hold), and a bare
  // `false`/undefined simply means "no hold to release".
  wholeLodgeHold?: boolean | null;
  wholeLodgeHoldAt?: Date | null;
  wholeLodgeHoldByMemberId?: string | null;
  payment?: {
    id?: string | null;
    status?: string | null;
    amountCents?: number | null;
    refundedAmountCents?: number | null;
    changeFeeCents?: number | null;
    creditAppliedCents?: number | null;
  } | null;
};

export function logBookingCancellationAudit({
  booking,
  bookingId,
  sessionUserId,
  details,
  ipAddress,
  metadata,
}: {
  booking: CancellationAuditBooking;
  bookingId: string;
  /** Null when nobody was signed in: an invitation that lapsed (ALP-1442). */
  sessionUserId: string | null;
  details: string;
  ipAddress: string;
  metadata?: Record<string, unknown>;
}) {
  logAudit({
    action: "booking.cancel",
    memberId: sessionUserId,
    targetId: bookingId,
    subjectMemberId: bookingOwner(booking).memberId,
    entityType: "Booking",
    entityId: bookingId,
    category: "booking",
    severity: "critical",
    outcome: "success",
    summary: "Booking cancelled",
    details,
    metadata: {
      statusBefore: booking.status,
      checkIn: booking.checkIn.toISOString(),
      checkOut: booking.checkOut.toISOString(),
      paymentId: booking.payment?.id ?? null,
      paymentStatus: booking.payment?.status ?? null,
      paidAmountCents: booking.payment?.amountCents ?? null,
      refundedAmountCents: booking.payment?.refundedAmountCents ?? null,
      creditAppliedCents: booking.payment?.creditAppliedCents ?? null,
      ...metadata,
    },
    ipAddress,
  });

  // Exclusive whole-lodge hold auto-release (ADR-001, issue #177). Terminal
  // transitions spread RELEASE_WHOLE_LODGE_HOLD_UPDATE, clearing the hold in the
  // same update as the status flip. When the pre-cancel snapshot shows a hold
  // was actually present, record a distinct `booking.exclusiveHold.released`
  // entry (sibling to `booking.exclusiveHold.set`/`.cleared` on the admin route)
  // so the trail says the cancel released it — not that an officer cleared it —
  // and a later reinstatement cannot be mistaken for a still-armed hold. This is
  // the audited half of the release; the cron/group-cancel bulk transitions
  // clear the field best-effort without this context (see the fragment's doc).
  if (booking.wholeLodgeHold) {
    logAudit({
      action: "booking.exclusiveHold.released",
      memberId: sessionUserId,
      targetId: bookingId,
      subjectMemberId: bookingOwner(booking).memberId,
      entityType: "Booking",
      entityId: bookingId,
      category: "booking",
      severity: "important",
      outcome: "success",
      summary: "Exclusive whole-lodge hold auto-released on cancellation",
      details:
        "A booking carrying an exclusive whole-lodge hold reached a terminal state; the hold was auto-released so the cancelled booking cannot re-arm it if reinstated.",
      metadata: {
        statusBefore: booking.status,
        previouslyHeldAt: booking.wholeLodgeHoldAt?.toISOString() ?? null,
        previouslyHeldByMemberId: booking.wholeLodgeHoldByMemberId ?? null,
      },
      ipAddress,
    });
  }
}

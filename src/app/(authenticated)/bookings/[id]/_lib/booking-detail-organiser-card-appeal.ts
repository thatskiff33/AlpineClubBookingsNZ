import { readUncountedNoteRefundCents } from "@/lib/xero-inbound/uncounted-note-refunds";
import { prisma } from "@/lib/prisma";
import { organiserCardAppealCeilingFor, type OrganiserCardAppealCeiling } from "@/lib/organiser-child-refund";
import { readSupersededCaptureHeldBack, type SupersededCaptureHeldBackReading } from "@/lib/superseded-capture-hold-back";
import { NO_SUPERSEDED_HELD_BACK } from "@/lib/open-card-refund-owed-by-charge";

/**
 * #3956 (`INV-PAY-123`): on a cancelled booking the group organiser paid for by
 * card, the most a refund appeal can ask for is what the organiser's combined
 * payment can still return (`organiserCardAppealCeilingFor`) - the figure the
 * appeal route and its approval cap at - not the booking's own payment row alone.
 * Null for any other booking, which keeps `refundAppealCeilingParts`. While the group
 * cancel's own refund is not made, it says so (`combinedRefundPending`) rather
 * than reading as "nothing left".
 */
export async function loadOrganiserCardAppealCeiling(booking: {
  id: string;
  status: string;
  organiserSettled: boolean;
  parentBookingId: string | null;
  payment: { id: string; source: string; status: string; amountCents: number; refundedAmountCents: number } | null;
}): Promise<OrganiserCardAppealCeiling | null> {
  if (booking.status !== "CANCELLED" || !booking.payment) return null;
  return organiserCardAppealCeilingFor(prisma, booking, booking.payment);
}

/**
 * #4872 (`INV-PAY-150`): a live superseded capture's hold-back on this booking's
 * payment, which the appeal approval nets from its cap. Read unlocked, as
 * advice, so the appeal form offers the figure the approval will accept. Per
 * charge too (ALP-1036), so the card debt beside it is netted once.
 */
export async function loadSupersededHeldBack(booking: { payment: { id: string } | null }): Promise<SupersededCaptureHeldBackReading> {
  if (!booking.payment) return NO_SUPERSEDED_HELD_BACK;
  return readSupersededCaptureHeldBack(prisma, booking.payment.id);
}

/** ALP-1230 (`INV-PAY-196`): the same for refunds its credit notes show beyond the stored total. Only a cancelled booking offers an appeal. */
export async function loadUncountedNoteCents(booking: { status: string; payment: { id: string } | null }): Promise<number> {
  return booking.payment && booking.status === "CANCELLED" ? readUncountedNoteRefundCents(prisma, booking.payment.id) : 0;
}

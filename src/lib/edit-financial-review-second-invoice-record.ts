import "server-only";

import { createAuditLog } from "@/lib/audit";
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import { formatCents } from "@/lib/utils";
import { LOOK_IN_XERO_FIRST } from "@/lib/xero-supplementary-invoice-refusals";

/**
 * The durable record that the difference IS being billed (#3193).
 *
 * A member receiving two invoices for one booking change will ask why, and the
 * booking's history is where an officer looks to answer them. It is also the
 * counterpart to `recordUncollectedEditReviewChargeShare`: between them,
 * every settled share that could not join this edit's invoice leaves a trace
 * saying which happened, so "no record" is never read as "probably fine".
 *
 * `info` and `success`, not `important`/`failure`: nothing is owed outside the
 * system and nobody has to act. Best-effort and never rethrown, for the same
 * reason as its counterpart - the invoice is already queued, and an audit insert
 * failing must not undo a completion whose money question is settled.
 */
export async function recordSecondEditReviewChargeInvoice({
  bookingId,
  bookingModificationId,
  memberId, derivedTotalCents, shareCents, officerMarked, format,
}: {
  bookingId: string;
  bookingModificationId: string;
  memberId: string | null;
  derivedTotalCents: number;
  shareCents: number;
  /** ALP-1225: an officer marked the change's invoice as theirs, so this share was never queued with it. */
  officerMarked: boolean;
  format: ClubFormat; // #3565: resolved before any transaction by the caller
}) {
  logger.info(
    { bookingId, bookingModificationId, derivedTotalCents, shareCents, officerMarked },
    officerMarked
      ? "Raised a Xero supplementary invoice for one edit-financial-review share alone, because an officer marked an earlier part of the change as theirs (ALP-1225)"
      : "Raised a second Xero supplementary invoice for an edit-financial-review share the change's invoice had already gone out without",
  );
  try {
    await createAuditLog({
      action: "booking.editFinancialReview.chargeShareReinvoiced",
      subjectMemberId: memberId,
      targetId: bookingId,
      entityType: "Booking",
      entityId: bookingId,
      category: "payment",
      severity: "info",
      outcome: "success",
      summary: officerMarked
        ? `A Xero invoice for ${formatCents(shareCents, format)} alone was raised for this booking change, because an officer marked an earlier part of it`
        : `A second Xero invoice for ${formatCents(shareCents, format)} was raised for this booking change`,
      // Written when the second invoice is QUEUED, not when it is sent, so it
      // must not promise that it went out (#3193 fix round). A Xero rejection
      // now leaves a findable, retryable row against this booking review.
      details: officerMarked
        ? `An admin settled a booking-change review as money the member owes the club, and the reviews for that change now total ${formatCents(derivedTotalCents, format)}. Before that, an officer marked an earlier Xero invoice for the change resolved or non-replayable in Xero Operations, so that part is theirs to bill and the app bills only this ${formatCents(shareCents, format)}, on an invoice of its own. ${LOOK_IN_XERO_FIRST} The part marked, any invoice the app raised for this change and this one should come to the total above. This one is queued rather than sent: a failure shows up in the Xero operations screen against this booking review, where it can be retried.`
        : `An admin settled a booking-change review as money the member owes the club, and the reviews for that change now total ${formatCents(derivedTotalCents, format)}. The Xero invoice for the change had already been sent, so it could not be raised to include this ${formatCents(shareCents, format)}. A second, separate invoice for that amount alone has been raised instead - the first invoice is unchanged and still stands. The member will receive two invoices for this one change, and the second one says why. Nothing needs collecting by hand, unless that second invoice fails to reach Xero: it is queued rather than sent, and a failure shows up in the Xero operations screen against this booking review, where it can be retried.`,
      metadata: {
        leg: "xero-invoice",
        bookingModificationId,
        derivedTotalCents,
        shareCents,
        officerMarked,
      },
    });
  } catch (err) {
    logger.error(
      { err, bookingId, bookingModificationId },
      "Failed to record the audit trace for a second edit-financial-review supplementary invoice",
    );
  }
}

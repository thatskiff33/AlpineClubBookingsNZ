import { NextRequest, NextResponse } from "next/server";
import { parseJsonRequestBody } from "@/lib/api-json";
import { bookingOwner } from "@/lib/booking-owner";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { z } from "zod";
import { AdminReviewStatus, BookingStatus, type Prisma } from "@prisma/client";

import { logAudit } from "@/lib/audit";
import { getClientIp } from "@/lib/rate-limit-http";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session-guards";
import {
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
  transactionContendedResponse,
} from "@/lib/transaction-contended-response";
import { cancelBooking } from "@/lib/booking-cancel";
import { readBookingHasEnded } from "@/lib/booking-ended";
import { reviewAwaitsOfficer } from "@/lib/booking-request-queue-where";
import { bedsNotGivenBackNote, requestBedsAtRelease } from "@/lib/booking-modify-hold";
import { sendBookingReviewRejectedEmail } from "@/lib/email";
import { answerWithReviewApprovedNotice } from "@/lib/booking-review-approved-answer";
import { reviewClaimContended } from "@/lib/booking-review-claim-contended";
import logger from "@/lib/logger";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import { releaseBookingPromoRedemptions } from "@/lib/promo";
import { recordAdultMemberHostingReviewDecision } from "@/lib/adult-member-hosting-review";
import { loadSupervisionDecision } from "@/lib/adult-supervision-card";
import { supervisionEvidenceJson } from "@/lib/adult-supervision-evidence";
import { clubFormatValues } from "@/lib/club-format-server";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { WAITLIST_APPROVAL_INCLUDE } from "@/lib/waitlist-accepted-price";
import { approveParkedStay, finishParkedApproval, parkedApprovalContext } from "@/lib/waitlist-review-approval";

const reviewSchema = z
  .object({
    status: z.enum(["APPROVED", "REJECTED"]),
    // Optional when approving; required when rejecting so the member always
    // gets a reason.
    adminNotes: z.string().trim().max(2000).optional().default(""),
    // #1790: admin per-decision email choice. Absent/undefined = notify
    // (default), false = suppress the member-facing review email. Both member
    // sends here are unconditional, so a non-boolean is a 400 via this parse.
    notifyMember: z.boolean().optional(),
    // The card's key: which nights it showed (`INV-HOST-057`). An approval covers
    // those nights only, so one made from an out-of-date card is refused.
    reviewKey: z.string().max(100).optional(),
  })
  .refine((data) => data.status === "APPROVED" || data.adminNotes.length > 0, {
    message: "Admin notes are required when rejecting",
    path: ["adminNotes"],
  });

async function loadPendingReviewUnderEligibilityLocks(
  tx: Prisma.TransactionClient,
  bookingId: string,
  lodgeId: string,
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
  await acquireLodgeCapacityLock(tx, lodgeId);

  const current = await tx.booking.findUnique({
    where: { id: bookingId },
    include: WAITLIST_APPROVAL_INCLUDE,
  });
  return current && reviewAwaitsOfficer(current) ? current : null;
}

/** Under the locks the review no longer waited: someone else decided it, or the booking ended. */
function alreadyReviewedResponse(): NextResponse {
  return NextResponse.json({ error: "This booking has already been reviewed or cancelled" }, { status: 409 });
}

const CARD_OUT_OF_DATE_MESSAGE =
  "The nights on this review have changed since the page was loaded. Nothing was changed. Reload the page, check the nights and decide again.";
const HOSTING_REASON_REQUIRED_MESSAGE =
  "This booking also has non-member guests with no adult member hosting them. Add admin notes saying why that is alright, then approve again.";
const JOIN_REASON_REQUIRED_MESSAGE =
  "A child on this group join stays with no adult. Add admin notes saying why that is alright, then approve again.";

/**
 * The rejection committed but the cancellation after it threw. A contended
 * cancel claim (`INV-LOCK-006`) is a retryable 503 that still says the review
 * landed; anything else is a 500 asking the officer to check before retrying.
 */
function rejectedCancellationFailedResponse(err: unknown, bookingId: string): NextResponse {
  const hostingRetry = hostingCoverageParticipantRetryResponse(err, {
    reviewRecorded: true,
    cancellationPending: true,
  });
  if (hostingRetry) return hostingRetry;
  const contended = transactionContendedResponse(
    err,
    "Rejected review committed but its cancellation contended for the lock(1) budget",
    {
      message: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
      context: { bookingId },
      body: { reviewRecorded: true, cancellationStatusUnconfirmed: true },
    },
  );
  if (contended) return contended;
  logger.error(
    { err, bookingId },
    "Rejected review committed but cancellation status could not be confirmed",
  );
  return NextResponse.json(
    {
      error:
        "The rejection was recorded, but the booking's cancellation status could not be confirmed. Open the booking and check its status before retrying.",
      reviewRecorded: true,
      cancellationStatusUnconfirmed: true,
    },
    { status: 500 },
  );
}

// Approve/decline a booking request: a bookings write. Explicit bookings:edit
// matches the area the route-area matrix already infers for /api/admin/bookings
// (#1997), pairing the queue's view-only UI gating with a route-level guard.
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdmin({
    permission: { area: "bookings", level: "edit" },
  });
  if (!guard.ok) return guard.response;
  const session = guard.session;

  const { id: bookingId } = await params;
  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;
  const jsonBody = await parseJsonRequestBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = reviewSchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation failed", details: parsed.error.flatten() }, { status: 400 });
  }

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    include: { member: true, organisation: { select: { name: true, email: true } } },
  });

  if (!booking) {
    return NextResponse.json({ error: "Booking not found" }, { status: 404 });
  }

  // A PENDING review can sit on a parked pre-payment booking
  // (AWAITING_REVIEW) or on a live paid/confirmed booking flagged by an edit
  // that left no adult (#1100) — both are decisioned here.
  // One whose booking has ended waits for nobody (ALP-1356, `INV-MOD-057`).
  if (!reviewAwaitsOfficer(booking)) {
    const error = booking.adminReviewStatus === AdminReviewStatus.PENDING
      ? "This booking was cancelled, so there is no review to decide."
      : "This booking is not awaiting admin review";
    return NextResponse.json({ error }, { status: 409 });
  }
  const reviewedAt = new Date();
  const ipAddress = getClientIp(req);
  // The club's format (#3565), resolved once, before any transaction or lock.
  const format = await clubFormatValues();

  // #1790: only record the notify choice when a member email was actually
  // suppressed. Both review sends below are unconditional, so this reflects
  // exactly whether the admin opted out.
  const notifyAuditFields =
    parsed.data.notifyMember === false ? { notifyMember: false } : {};

  if (parsed.data.status === "APPROVED") {
    const parkedContext = await parkedApprovalContext(booking, format);
    // Approval can make a live booking eligible for the roster. Join the
    // roster's global -> immutable-lodge order, then re-read and claim under
    // those locks so it cannot validate the old PENDING state and insert later.
    const reviewedBooking = await prisma.$transaction(async (tx) => {
      const current = await loadPendingReviewUnderEligibilityLocks(
        tx,
        bookingId,
        booking.lodgeId,
      );
      if (!current) return null;

      const decision = await loadSupervisionDecision(tx, bookingId);
      if (!decision) return null;
      const { uncoveredNights, hostingPending, reasonRequired, key } = decision.card;
      const showsSomething = uncoveredNights.length > 0 || hostingPending;
      if (parsed.data.reviewKey === undefined ? showsSomething : parsed.data.reviewKey !== key) {
        return NextResponse.json({ error: CARD_OUT_OF_DATE_MESSAGE, code: "REVIEW_CARD_OUT_OF_DATE" }, { status: 409 });
      }
      if (reasonRequired && !parsed.data.adminNotes) {
        return NextResponse.json({ error: hostingPending ? HOSTING_REASON_REQUIRED_MESSAGE : JOIN_REASON_REQUIRED_MESSAGE }, { status: 400 });
      }

      const parkedForReview = current.status === BookingStatus.AWAITING_REVIEW;
      const requestBeds = parkedForReview ? await requestBedsAtRelease(tx, current) : "none";
      // Only a parked pre-payment booking is released; a flagged paid one keeps
      // its status (#1100). PENDING keeps a request's beds (`INV-MOD-013`).
      const released = {
        ...(parkedForReview ? { status: BookingStatus.PAYMENT_PENDING } : {}),
        ...(requestBeds === "kept" ? { status: BookingStatus.PENDING } : {}),
      };
      const claim = await tx.booking.updateMany({
        where: {
          id: bookingId,
          deletedAt: null,
          adminReviewStatus: AdminReviewStatus.PENDING,
          status: current.status,
        },
        data: {
          adminReviewStatus: AdminReviewStatus.APPROVED,
          adultSupervisionEvidence: supervisionEvidenceJson(decision.evidence),
          adminReviewNotes: parsed.data.adminNotes || null,
          adminReviewedById: session.user.id,
          adminReviewedAt: reviewedAt,
          ...released,
        },
      });
      if (claim.count !== 1) return null;
      const hostingDecided =
        hostingPending &&
        (await recordAdultMemberHostingReviewDecision(bookingId, tx, {
          reason: parsed.data.adminNotes,
          byMemberId: session.user.id,
        }));

      const release = await approveParkedStay(tx, current, released.status ?? current.status, parkedContext, session.user.id);
      await reconcileBedAllocationsForBookingWithLodgeLockHeld({ bookingId, db: tx });
      return { ...current, ...release?.booking, release, decidedNights: { supervision: uncoveredNights.flatMap(({ nights }) => nights), hosting: hostingDecided }, bedsNote: bedsNotGivenBackNote(requestBeds, current) };
    }, LOCK1_HOLDER_TRANSACTION_BUDGET).catch((err: unknown) => reviewClaimContended(err, bookingId));
    if (reviewedBooking instanceof NextResponse) return reviewedBooking;

    if (!reviewedBooking) return alreadyReviewedResponse();

    logAudit({
      action: "booking.review.approve",
      memberId: session.user.id,
      targetId: bookingId,
      subjectMemberId: bookingOwner(reviewedBooking).memberId,
      entityType: "Booking",
      entityId: bookingId,
      category: "booking",
      outcome: "success",
      summary: "Admin approved booking awaiting review",
      details: parsed.data.adminNotes,
      // #2695 (`INV-PRIV-018`) - member-facing, which PRESERVES what the member
      // reads rather than widening it: `adminNotes` is stored as
      // `adminReviewNotes` above and shown to them on their own booking page as the
      // "Admin note". NOT because it was emailed — `notifyMember: false` suppresses
      // that on this very route, so a reader who checked that reason and found it
      // false could reasonably withdraw the declaration. `internalNotes` reaches no
      // member surface and is not in this row at all.
      memberDisclosure: parsed.data.adminNotes
        ? { visibility: "member-facing", text: parsed.data.adminNotes }
        : { visibility: "internal" },
      metadata: { decision: "APPROVED", decidedNights: reviewedBooking.decidedNights, ...reviewedBooking.release?.audit, ...reviewedBooking.bedsNote, ...notifyAuditFields },
      ipAddress,
    });

    const { release } = reviewedBooking;
    await finishParkedApproval(bookingId, release, format, parsed.data.notifyMember !== false);

    // #1790: approve always emails the member unless the admin chose not to
    // notify (default is notify; the suppression is audited above).
    const notice = parsed.data.notifyMember === false ? {} : {
      approvalEmail: await answerWithReviewApprovedNotice(
        [bookingId, parsed.data.adminNotes, format, reviewedBooking.bedsNote.bedsNotGivenBack, release?.memberNote],
        { memberId: session.user.id, subjectMemberId: bookingOwner(reviewedBooking).memberId, ipAddress },
      ),
    };

    return NextResponse.json({ success: true, decision: "APPROVED", ...release?.answer, ...reviewedBooking.bedsNote, ...notice });
  }

  // A rejected review remains operationally ineligible until cancellation has
  // finished. Claim it in the same global -> lodge order as approval and the
  // roster, eliminating the old PENDING -> REJECTED eligibility window. The
  // shared cancellation flow runs after commit because it owns its own global
  // transaction and may call payment providers outside that transaction.
  const reviewedBooking = await prisma.$transaction(async (tx) => {
    const current = await loadPendingReviewUnderEligibilityLocks(
      tx,
      bookingId,
      booking.lodgeId,
    );
    if (!current) return null;

    const legacyDraft = current.status === BookingStatus.DRAFT; // or one a guest left in a full lodge (ALP-1276)
    const claim = await tx.booking.updateMany({
      where: {
        id: bookingId,
        deletedAt: null,
        adminReviewStatus: AdminReviewStatus.PENDING,
        status: current.status,
      },
      data: {
        adminReviewStatus: AdminReviewStatus.REJECTED,
        adminReviewNotes: parsed.data.adminNotes,
        adminReviewedById: session.user.id,
        adminReviewedAt: reviewedAt,
        ...(legacyDraft
          ? { status: BookingStatus.CANCELLED, draftExpiresAt: null }
          : {}),
      },
    });
    if (claim.count !== 1) return null;

    if (legacyDraft) {
      await reconcileBedAllocationsForBookingWithLodgeLockHeld({ bookingId, db: tx });
      await releaseBookingPromoRedemptions(tx, bookingId);
    }
    return current;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET).catch((err: unknown) => reviewClaimContended(err, bookingId));
  if (reviewedBooking instanceof NextResponse) return reviewedBooking;

  if (!reviewedBooking) return alreadyReviewedResponse();

  // PENDING+DRAFT rows are rejected and cancelled in the claim above;
  // every other status uses the shared cancellation/refund flow after commit.
  if (reviewedBooking.status !== BookingStatus.DRAFT) {
    let cancelResult;
    let cancellationConflict: boolean;
    try {
      cancelResult = await cancelBooking(
        bookingId,
        session.user.id,
        "ADMIN",
        ipAddress,
        format,
        "card",
      );
      // A cancel that finished before this one read the booking (ALP-1356).
      cancellationConflict = "error" in cancelResult &&
        (cancelResult.status === 409 || await readBookingHasEnded(bookingId));
    } catch (err) {
      return rejectedCancellationFailedResponse(err, bookingId);
    }

    if ("error" in cancelResult) {
      // A concurrent cancel won the single-flight claim (#1160): surface the 409
      // rather than mislabelling it a 500. The review was already recorded and the
      // booking is being/has been cancelled, so this is a benign race, not a fault.
      if (cancellationConflict) {
        return NextResponse.json(
          {
            error: cancelResult.error,
            reviewRecorded: true,
            cancellationStatusUnconfirmed: true,
          },
          { status: 409 },
        );
      }

      logger.error(
        { bookingId, error: cancelResult.error },
        "Failed to cancel rejected booking",
      );
      return NextResponse.json(
        {
          error: "Review recorded but booking could not be cancelled",
          reviewRecorded: true,
          cancellationPending: true,
        },
        { status: 500 },
      );
    }
  }

  // #1790: reject always emails the member unless the admin chose not to
  // notify (default is notify; the suppression is audited below). This gates
  // only the rejection notice — the shared cancelBooking flow is untouched.
  if (parsed.data.notifyMember !== false) {
    sendBookingReviewRejectedEmail({
      bookingId: reviewedBooking.id,
      recipientMemberId: bookingOwner(reviewedBooking).memberId,
      email: bookingOwner(reviewedBooking).member.email,
      firstName: bookingOwner(reviewedBooking).member.firstName,
      checkIn: reviewedBooking.checkIn,
      checkOut: reviewedBooking.checkOut,
      adminNotes: parsed.data.adminNotes,
      lodgeId: reviewedBooking.lodgeId,
    }).catch((err) =>
      logger.error({ err, bookingId }, "Failed to send booking review rejected email"),
    );
  }

  logAudit({
    action: "booking.review.reject",
    memberId: session.user.id,
    targetId: bookingId,
    subjectMemberId: bookingOwner(reviewedBooking).memberId,
    entityType: "Booking",
    entityId: bookingId,
    category: "booking",
    outcome: "success",
    summary: "Admin rejected booking awaiting review",
    details: parsed.data.adminNotes,
    // #2695 (`INV-PRIV-018`) - member-facing, which PRESERVES what the member
    // reads rather than widening it: `adminNotes` is stored as
    // `adminReviewNotes` above and shown to them on their own booking page as the
    // "Admin note". NOT because it was emailed — `notifyMember: false` suppresses
    // that on this very route, so a reader who checked that reason and found it
    // false could reasonably withdraw the declaration. `internalNotes` reaches no
    // member surface and is not in this row at all.
    memberDisclosure: parsed.data.adminNotes
      ? { visibility: "member-facing", text: parsed.data.adminNotes }
      : { visibility: "internal" },
    metadata: { decision: "REJECTED", ...notifyAuditFields },
    ipAddress,
  });

  return NextResponse.json({ success: true, decision: "REJECTED" });
}

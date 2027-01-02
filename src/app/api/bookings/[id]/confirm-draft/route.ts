import { z } from "zod";
import { NextRequest, NextResponse } from "@/lib/member-booking-reply";
import { ApiError } from "@/lib/api-error";
import { parseOptionalJsonRequestBody } from "@/lib/api-json";
import { bookingPromoEmailFields } from "@/lib/booking-promo-email-options";
import { bookingOwner } from "@/lib/booking-owner";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { auth } from "@/lib/auth";
import { getDefaultLodgeId } from "@/lib/lodges";
import { prisma } from "@/lib/prisma";
import { BookingStatus } from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import {
  acquireLodgeCapacityLock,
  checkCapacityForGuestRanges,
} from "@/lib/capacity";
import { draftConfirmationRefusal, NightsNowCoveredError, pricedDraftRefusal } from "@/lib/draft-confirmation-refusal";
import { deliverReviewWaitingNotice, recordReviewWaitingOwed } from "@/lib/booking-review-waiting-notice";
import type { OwedNoticeMarker } from "@/lib/owed-notice/store";
import { supervisionAnswerShape } from "@/lib/adult-supervision-answer";
import {
  judgeAtConfirm,
  settleDraftGap,
  SupervisionReasonRequiredError,
} from "@/lib/adult-supervision-confirm";
import { seasonYearOfStoredDate } from "@/lib/financial-year";
import { clubFinancialYearEndMonth } from "@/lib/financial-year-server";
import { seasonSlashLabel } from "@/lib/season-label";
import {
  enqueueXeroBookingInvoiceOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "@/lib/xero-operation-outbox";
import { sendBookingConfirmedEmail } from "@/lib/email";
import logger from "@/lib/logger";
import { refuseWhilePreviewing } from "@/lib/admin-preview-refusal";
import { requireActiveSessionUser } from "@/lib/session-guards";
import {
  handleMemberGuestAddRefusal,
  startMemberGuestRefusalClock,
} from "@/lib/member-guest-probe-guard";
import {
  assertMembershipTypeBookingAllowed,
  getMembershipTypeBookingPolicyErrorBody,
  MembershipTypeBookingPolicyError,
  requiresPaidSubscriptionForMemberForBooking,
} from "@/lib/membership-type-policy";
import { paidSeasonRowWhere } from "@/lib/subscription-lockout-facts";
import { resolveSubscriptionLockoutMode } from "@/lib/member-subscription-eligibility";
import {
  buildPaidUpAdultRefusalBody,
  evaluateNonMemberPricingRequirements,
  toSubscriptionLockoutParticipants,
} from "@/lib/subscription-lockout-enforcement";
import { reconcileBedAllocationsForBookingWithGlobalLockHeld } from "@/lib/bed-allocation-lifecycle";
import { authorizationRoleFromAccessRoles, hasAdminAccess } from "@/lib/access-roles";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import {
  hostingCoverageActorOptions,
  reconcileAdultMemberHostingReviewWithSiblings,
} from "@/lib/adult-member-hosting-review";
import { AdultMemberHostingRequiredError, buildAdultMemberHostingRefusalBody } from "@/lib/adult-member-hosting-refusal";
import {
  SameOwnerCoverageOverrideRequiredError,
  SameOwnerCoverageWouldBreakError,
  buildSameOwnerCoverageOverrideRequiredBody,
  buildSameOwnerCoverageRefusalBody,
  readHostingCoverageOverride,
} from "@/lib/adult-member-hosting-same-owner";
import { clubFormatValues } from "@/lib/club-format-server";
import { postStoredBookingConfirmationLedgerLines } from "@/lib/booking-ledger-confirmation-sync";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";

/** The answer for a refusal thrown inside the transaction, or null for anything unexpected. */
function refusedConfirmResponse(err: unknown, bookingId: string): NextResponse | null {
  // The draft's one transaction rolled back (INV-LOCK-006).
  const contended = transactionContendedResponse(
    err,
    "Draft confirmation contended for the lock(1) budget",
    { context: { bookingId } },
  );
  if (contended) return contended;
  const hostingRetry = hostingCoverageParticipantRetryResponse(err);
  if (hostingRetry) return hostingRetry;
  // #2576 §6/§7/§9, and #2569's own refusal. All three are `ApiError`s thrown
  // from inside the transaction, so the draft is untouched by the time they reach
  // here; each gets the body its own audience needs.
  if (err instanceof AdultMemberHostingRequiredError) {
    return NextResponse.json(buildAdultMemberHostingRefusalBody(err.violation), {
      status: 409,
    });
  }
  if (err instanceof SameOwnerCoverageWouldBreakError) {
    return NextResponse.json(buildSameOwnerCoverageRefusalBody(err), {
      status: 409,
    });
  }
  if (err instanceof SameOwnerCoverageOverrideRequiredError) {
    return NextResponse.json(
      buildSameOwnerCoverageOverrideRequiredBody(err),
      { status: 409 },
    );
  }
  // `INV-HOST-058`: the nights, so the page can ask for a reason.
  if (err instanceof SupervisionReasonRequiredError) {
    return NextResponse.json(err.question, { status: err.status });
  }
  if (err instanceof NightsNowCoveredError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  }
  // Below its subclasses above. A worded refusal that rolled the claim back
  // (ALP-1087); anything else stays a 500, which the screen calls unconfirmed.
  if (err instanceof ApiError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  return null;
}

/** The draft as read before the locks. The owner may be an Organisation; `bookingOwner()` reads both (#3369). */
const loadDraft = (id: string) =>
  prisma.booking.findUnique({
    where: { id },
    include: { guests: true, member: true, organisation: { select: { name: true, email: true } }, promoRedemptions: { include: { promoCode: true } } },
  });
type ConfirmedDraft = NonNullable<Awaited<ReturnType<typeof loadDraft>>>;

/** The confirmation email and the invoice, once a free draft's confirm has committed. */
function tellAndInvoiceConfirmedDraft(booking: ConfirmedDraft, actorMemberId: string, format: ClubFormat): void {
  // Fire-and-forget: confirmation email + Xero invoice
  sendBookingConfirmedEmail(
    { bookingId: booking.id, recipientMemberId: bookingOwner(booking).memberId },
    bookingOwner(booking).member.email,
    bookingOwner(booking).member.firstName,
    booking.checkIn,
    booking.checkOut,
    booking.guests.length,
    0,
    format,
    {
      lodgeId: booking.lodgeId,
      ...bookingPromoEmailFields(booking),
    }
  ).catch((err) => logger.error({ err, bookingId: booking.id }, "Failed to send confirmation email for confirmed draft"));

  // The admin alert for review-flagged bookings is sent once at creation
  // time; no second alert when a flagged draft is confirmed.

  void enqueueXeroBookingInvoiceOperation(booking.id, {
    createdByMemberId: actorMemberId,
    invoiceEmailDelivery: null,
  })
    .then(async (queuedInvoice) => {
      if (!queuedInvoice.queueOperationId) {
        return;
      }

      await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
    })
    .catch((err) =>
      logger.error(
        { err, bookingId: booking.id },
        "Failed to queue Xero invoice for confirmed draft"
      )
    );
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }

  const inactiveResponse = (await requireActiveSessionUser(session.user.id)) ?? (await refuseWhilePreviewing(session.user.id));
  if (inactiveResponse) {
    return inactiveResponse;
  }
  const isAdmin = hasAdminAccess(session.user);
  // Finding 2 (privacy re-review of MG3 #2308): confirming a draft re-checks the
  // booking's STORED guests, which can raise the collapsed refusal about a
  // cross-family member guest added weeks ago.
  const memberGuestRefusalStartedAt = startMemberGuestRefusalClock();

  const { id } = await params;

  // Optional fields, absent on an ordinary confirmation; a malformed body is a 400 (#5407).
  // #2576 §7: an officer's reason for overriding a same-owner coverage refusal. `INV-HOST-058`:
  // why a child may stay a night with no adult, and the nights that was said of.
  const jsonBody = await parseOptionalJsonRequestBody(request, { whenAbsent: null, objectOnly: true });
  if (!jsonBody.ok) return jsonBody.response;
  const hostingOverride = readHostingCoverageOverride(jsonBody.body);
  const parsedAnswer = z.object(supervisionAnswerShape).safeParse(jsonBody.body ?? {});
  if (!parsedAnswer.success) {
    return NextResponse.json({ error: "Invalid input", details: parsedAnswer.error.flatten() }, { status: 400 });
  }
  const supervisionAnswer = parsedAnswer.data;
  const supervisionReason = supervisionAnswer.adultSupervisionReason;
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();

  const booking = await loadDraft(id);

  if (!booking) {
    return NextResponse.json({ error: "Booking not found" }, { status: 404 });
  }

  if (bookingOwner(booking).memberId !== session.user.id && !isAdmin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // An officer confirming their own draft is its member, as when they make one.
  const actsForMember = isAdmin && bookingOwner(booking).memberId !== session.user.id;
  // A member's reason only ever sends the booking to an officer; it never confirms.
  const memberSends = Boolean(supervisionReason) && !actsForMember;
  // A priced draft is only ever sent to an officer here, which takes a reason.
  const refusal = draftConfirmationRefusal(booking, memberSends) ?? (supervisionReason ? null : pricedDraftRefusal(booking));
  if (refusal) {
    return NextResponse.json({ error: refusal.message }, { status: refusal.status });
  }

  // Sending a priced draft to an officer confirms nothing, and the pay step takes one
  // from a member whose subscription is unpaid (`INV-LOCKOUT-069`), so only a free
  // confirm asks the two subscription questions below.
  const confirmsFree = booking.finalPriceCents === 0;

  // The draft's membership season, from the club's RESOLVED year-end (#5259),
  // once: the policy, the subscription gate and the paid-up-adult requirement
  // below all judge the same season.
  const yearEndMonth = await clubFinancialYearEndMonth();
  const seasonYear = seasonYearOfStoredDate(new Date(booking.checkIn), yearEndMonth);
  try {
    await assertMembershipTypeBookingAllowed(prisma, {
      ownerMemberId: bookingOwner(booking).memberId,
      guests: booking.guests,
      seasonYear,
      // Finding 2 (privacy re-review of MG3 #2308). These are the booking's
      // STORED guests, which carry no add-time marker at all, so the collapse
      // here rests entirely on the live-boundary backstop inside
      // `getMembershipTypeBookingPolicyBlocks`.
      skipAuthorization: isAdmin,
    });
  } catch (err) {
    if (err instanceof MembershipTypeBookingPolicyError) {
      // Finding 2 (privacy re-review of MG3 #2308). This route is a member-facing
      // surface that can now answer D-8's collapsed refusal, so it owes the same
      // three mitigations as the six add paths: the throttle unit, the audit row
      // naming actor and target, and the timing floor. Collapsed-but-uncounted is
      // the exact gap finding H2 closed on `bookings/modify`. A no-op for every
      // other membership-type block.
      await handleMemberGuestAddRefusal({
        request,
        actorMemberId: session.user.id,
        error: err,
        route: "bookings/confirm-draft",
        startedAt: memberGuestRefusalStartedAt,
        throttle: "CHARGE_NOW",
        skipAuthorization: isAdmin,
      });
      return NextResponse.json(
        getMembershipTypeBookingPolicyErrorBody(err),
        { status: err.status },
      );
    }
    throw err;
  }

  // #2543 — the club's three-way subscription-lockout policy, resolved once so
  // the refusal below and the paid-up-adult requirement after it agree.
  const subscriptionLockoutMode = await resolveSubscriptionLockoutMode();

  // Subscription check (non-admins only; bypassed when the Xero module is
  // effectively off, because subscriptions are invoiced through Xero, and under
  // NON_MEMBER_PRICING, where the unpaid member confirms and is repriced)
  if (
    subscriptionLockoutMode === "HARD_BLOCK" &&
    !isAdmin &&
    confirmsFree &&
    // #3369: the lockout gate asks whether the OWNER has paid their own
    // subscription. An organisation holds none — and the invented school member
    // held none either, so the gate never bit on a school booking. `false`
    // keeps that exactly true.
    bookingOwner(booking).memberId !== null &&
    (await requiresPaidSubscriptionForMemberForBooking(prisma, {
      memberId: bookingOwner(booking).memberId as string,
      seasonYear, yearEndMonth,
    }))
  ) {
    const paidSub = await prisma.memberSubscription.findFirst({
      where: paidSeasonRowWhere(bookingOwner(booking).memberId as string, seasonYear),
    });
    if (!paidSub) {
      const seasonDisplay = seasonSlashLabel(seasonYear, yearEndMonth);
      return NextResponse.json(
        {
          error: `Your membership subscription for the ${seasonDisplay} season is not paid. Please contact the club to arrange payment before booking.`,
        },
        { status: 403 }
      );
    }
  }

  // #2543 — the paid-up-adult requirement, on the same terms as the create path:
  // non-admins only, refused with the exception-eligible violation so the member
  // can ask a Booking Officer, and a no-op unless the club chose
  // NON_MEMBER_PRICING. Confirming a draft is a booking write like any other, so
  // a draft saved before the club switched policy is judged by today's rule.
  if (!isAdmin && confirmsFree) {
    const nonMemberPricing = await evaluateNonMemberPricingRequirements(prisma, {
      mode: subscriptionLockoutMode,
      lodgeId: booking.lodgeId ?? (await getDefaultLodgeId(prisma)),
      seasonYear, yearEndMonth,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      // Owner decision, 3 Aug 2026: the requirement follows an unfinancial member
      // whether or not they hold a bed on their own draft. The HARD_BLOCK gate
      // directly above refuses this same person as a person.
      bookingOwnerMemberId: bookingOwner(booking).memberId,
      participants: toSubscriptionLockoutParticipants(booking.guests),
    });
    if (nonMemberPricing?.violation) {
      return NextResponse.json(
        buildPaidUpAdultRefusalBody(nonMemberPricing.violation),
        { status: 409 },
      );
    }
  }

  // #4738: the confirmation below posts its lines and R01 from this context,
  // resolved before the transaction opens (`INV-LOCK-004`).
  const journal = await resolveBookingMoneyPostingContext();

  // Check capacity + transition to PAID in transaction
  let outcome: "confirmed" | Awaited<ReturnType<typeof settleDraftGap>>;
  let reviewOwed: OwedNoticeMarker | null = null;
  try {
  outcome = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    // Lock the booking's lodge before re-reading it: the draft's lodge cannot
    // change, so the pre-read outside the lock is safe for key selection.
    const lockTarget = await tx.booking.findUnique({
      where: { id },
      select: { lodgeId: true },
    });
    const bookingLodgeId =
      lockTarget?.lodgeId ?? (await getDefaultLodgeId(tx));
    await acquireLodgeCapacityLock(tx, bookingLodgeId);

    const freshBooking = await tx.booking.findUnique({
      where: { id },
      // Per-night sets (issue #713).
      include: { guests: { include: { nights: true, member: { select: { ageTier: true } } } }, originBookingRequest: { select: { id: true } } },
    });

    // Asked again under the lock (#2266, #4738): an edit since the outer check
    // could have confirmed, flagged, priced or deleted the draft.
    if (!freshBooking) {
      throw new ApiError("Booking not found", 404);
    }
    const freshRefusal = draftConfirmationRefusal(freshBooking, memberSends);
    if (freshRefusal) {
      throw freshRefusal;
    }

    const coverageOptions = {
      yearEndMonth,
      ...hostingCoverageActorOptions({
        // #3232: confirming a draft does not move its stay, so there is no
        // vacated window for the dependent fan-out to also look at.
        vacatedRange: null,
        actorRole: authorizationRoleFromAccessRoles(session.user),
        hasBookingsEditAccess: isAdmin,
        actorMemberId: session.user.id,
        ...(hostingOverride ? { override: hostingOverride } : {}),
      }),
    };
    const previousRange = { checkIn: freshBooking.checkIn, checkOut: freshBooking.checkOut };

    // `INV-HOST-058`: before anything is confirmed, on the party under the locks.
    const gap = await judgeAtConfirm(tx, freshBooking);
    if (gap) {
      const settled = await settleDraftGap(tx, freshBooking, {
        gap,
        lodgeId: bookingLodgeId,
        answer: supervisionAnswer,
        officerId: actsForMember ? session.user.id : null,
        format,
      });
      if (settled === "parked") {
        await reconcileBedAllocationsForBookingWithGlobalLockHeld({ bookingId: id, db: tx, previousRange });
        await reconcileAdultMemberHostingReviewWithSiblings(id, tx, coverageOptions);
      }
      if (settled !== "approved") reviewOwed = await recordReviewWaitingOwed(tx, { bookingId: id, cause: "member-sent" });
      if (settled !== "approved" || freshBooking.finalPriceCents !== 0) return settled;
    }
    if (memberSends) throw new NightsNowCoveredError(freshBooking);
    const pricedRefusal = pricedDraftRefusal(freshBooking);
    if (pricedRefusal) throw supervisionReason ? new NightsNowCoveredError(freshBooking) : pricedRefusal;
    if (!confirmsFree) {
      throw new ApiError("The price of this booking changed. Reload the page and try again.", 409);
    }

    const capacity = await checkCapacityForGuestRanges(
      bookingLodgeId,
      freshBooking.checkIn,
      freshBooking.checkOut,
      freshBooking.guests,
      id,
      tx,
    );
    // DRAFT-scoped exemption (#1771): confirming a DRAFT, which can never carry
    // a persisted capacity override (#1767 blocks save-as-draft over capacity),
    // so bookingHasCapacityOverride would always be false — honouring it would
    // be dead code. See docs/CAPACITY_MODEL.md.
    if (!capacity.available) {
      throw new ApiError("Not enough beds available for your dates.", 409);
    }

    await tx.payment.create({
      data: {
        bookingId: id,
        amountCents: 0,
        status: "SUCCEEDED",
      },
    });

    await tx.booking.update({
      where: { id },
      data: {
        status: BookingStatus.PAID,
        draftExpiresAt: null,
        // #2265 — this route only ever confirms a $0 booking, so there is
        // nothing for account credit to pay and the member's balance is
        // deliberately left untouched. Clear any stored election so it cannot
        // linger on a settled booking; no credit was consumed, so nothing is
        // lost by dropping it.
        creditElectionCents: null,
      },
    });
    // #4738: a $0 draft (a promotion can take a priced stay to $0) is a
    // confirmation like any other: its nights post once, under the locks above.
    await postStoredBookingConfirmationLedgerLines(tx, id, journal);
    await reconcileBedAllocationsForBookingWithGlobalLockHeld({
      bookingId: id,
      db: tx,
      previousRange,
    });

    // #2576 §9. CONFIRMING A DRAFT IS A CONFIRMATION, and the owner's decision
    // names it: every route that can confirm must run the shared hosting evaluator
    // immediately before confirmation and re-read current authoritative data,
    // never a quote-time or earlier result. This route already re-runs the
    // minimum-stay check and the #2543 paid-up-adult check on today's facts; the
    // hosting rule was the one it did not.
    //
    // THE GAP WAS DETERMINISTIC RATHER THAN A RACE, and it was the widest one in
    // the design. A DRAFT is outside `ACTIVE_BOOKING_STATUSES`, so it is invisible
    // to `sameOwnerCoverageDependentWhere`: a member could create the draft while
    // another booking supplied cover, cancel that booking (nothing stranded,
    // nothing queued, cancellation allowed), and then confirm here — landing a PAID
    // booking with uncovered non-member guest-nights at an enforcing lodge.
    //
    // REFUSES rather than escalates, and that is right for this route specifically:
    // no money has moved (it only ever confirms a $0 booking), the member is the
    // actor, and the throw rolls the whole claim back — the status flip, the $0
    // payment and the bed allocations — leaving the draft exactly as it was so they
    // can fix the party or ask an officer.
    await reconcileAdultMemberHostingReviewWithSiblings(id, tx, coverageOptions);
    return "confirmed" as const;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  } catch (err) {
    const refused = refusedConfirmResponse(err, id);
    if (refused) return refused;
    throw err;
  }

  // #2576 §7/§9: drain what the confirmation queued, now that it has committed.
  await settleHostingCoverageAfterCommit({ bookingId: id, yearEndMonth });

  if (outcome === "approved") {
    return NextResponse.json({ success: true, status: BookingStatus.DRAFT, nightsApproved: true });
  }
  if (outcome !== "confirmed") {
    void deliverReviewWaitingNotice(reviewOwed);
    return NextResponse.json({
      success: true,
      status: outcome === "parked" ? BookingStatus.AWAITING_REVIEW : booking.status,
      sentForReview: true,
    });
  }

  tellAndInvoiceConfirmedDraft(booking, session.user.id, format);
  return NextResponse.json({ success: true, status: BookingStatus.PAID });
}

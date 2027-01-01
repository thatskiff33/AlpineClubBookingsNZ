import { CreditType } from "@prisma/client";
import { connectionJson, NextRequest, NextResponse } from "@/lib/member-booking-connection-reply";
import { bookingOwner } from "@/lib/booking-owner";
import { auth } from "@/lib/auth";
import { requireActiveSessionUser } from "@/lib/session-guards";
import { prisma } from "@/lib/prisma";
import { effectiveOrganiserPaidChangeFeeCents, readOrganiserExtraState } from "@/lib/organiser-extra-state";
import { loadCancellationPolicy } from "@/lib/cancellation";
import { calculateCancellationPreview } from "@/lib/policies/booking-route-decisions";
import { clubTime } from "@/lib/club-time/server";
import { paymentEligibleForPaidCancelPath, queryPaymentCaptureEvidence } from "@/lib/paid-cancel-capture-evidence";
import { bookingReducedThroughCreditGiveBack } from "@/lib/booking-credit-give-back-marker";
import { cancelTieredAppliedCreditCents } from "@/lib/booking-payment-state";
import { deriveBookingAppliedCreditCents } from "@/lib/member-credit";
import { refundedPaymentCreditRestore } from "@/lib/cancel-refunded-payment-credit";
import { OPEN_NON_CANCELLATION_HAND_BACKS_SELECT, sumOpenNonCancellationHandBackCents } from "@/lib/manual-refund-task-settlement-rules";
import { memberCancelRefusal } from "@/lib/booking-cancel-eligibility";
import logger from "@/lib/logger";
import { hasAdminAccess } from "@/lib/access-roles";
import { hasAdminAreaAccess } from "@/lib/admin-permissions";
import { cancelRefundDisposition } from "@/lib/cancel-refund-method";
import { cancelPreviewCardShortfall, readCancelPreviewCardPlan } from "@/lib/cancel-card-refund-shortfall-preview";
import { cancelCashHeldBackCents } from "@/lib/paid-cancellation-money";
import { paidByOrganiserCard, paidByOrganiserInternetBanking } from "@/lib/group-organiser-paid";
import {
  findGroupCancellationChildDebt,
  groupCancellationRefundNote,
  organiserChildCancelBasis,
} from "@/lib/organiser-child-refund";
import { clubFormatValues } from "@/lib/club-format-server";
import { memberOnlySessionUser } from "@/lib/mcp-connection-request";
import { CANCEL_PREVIEW_CONNECTION_SHAPE } from "@/lib/connection-shapes";
import { paidCancelPreviewAnswer, previewWithHeldRefund, unpaidCancelPreviewAnswer } from "@/lib/cancel-preview-answer";
import {
  PART_PAYMENT_MANUAL_MEMBER_REFUSAL,
  readPartPaymentAtCancel,
} from "@/lib/internet-banking-part-payment-at-cancel";
import { checkRateLimit, rateLimitedResponse, rateLimiters } from "@/lib/rate-limit";
import { cancelledCardWhose } from "@/lib/cancel-hand-back-words";
import { heldRefundRecipientOf, heldRefundSentence } from "@/lib/booking-modified-email-copy";
import { formatCents } from "@/lib/utils";
import { readOvercountedNoteCents } from "@/lib/xero-inbound/uncounted-note-cancel";
import { readHeldBankRefund } from "@/lib/xero-inbound/unproved-note-refund";
import { paymentDisputedCaptureCents } from "@/lib/stripe-dispute-hold";

/**
 * GET /api/bookings/[id]/cancel-preview
 * Returns the refund breakdown for a booking cancellation without actually cancelling.
 * Used by CancelBookingButton to show amounts before the user confirms.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
    }
    const inactiveResponse = await requireActiveSessionUser(session.user.id);
    if (inactiveResponse) {
      return inactiveResponse;
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      // #3827 (`INV-PAY-117`): the open edit refunds ride on the SAME read as
      // the payment rather than a second query after it, so a completion that
      // moves `refundedAmountCents` and closes its task in one commit is seen
      // either wholly or not at all - not as money neither refunded nor
      // promised. Stated limit: Prisma may still issue the relation as a
      // separate statement under its relation-load strategy. The preview is
      // advisory; the cancel recomputes both under `lock(1)`.
      include: { payment: { include: { manualRefundTasks: OPEN_NON_CANCELLATION_HAND_BACKS_SELECT } } },
    });

    if (!booking) {
      return NextResponse.json({ error: "Booking not found" }, { status: 404 });
    }

    // Issue #1313 (option A2): the owner, a Full Admin, or a Booking Officer
    // (bookings:edit) may see the refund breakdown — the read-only companion to
    // the cancel action, gated on the same bookings:edit predicate so a
    // read-only admin (bookings:view) still cannot preview a cancellation.
    // ALP-653 (INV-MCP-006): an AI app connection never carries officer reach.
    const actor = memberOnlySessionUser(request, session.user);
    const officerReach = hasAdminAccess(actor) || hasAdminAreaAccess(actor, { area: "bookings", level: "edit" });
    const ownBooking = bookingOwner(booking).memberId === session.user.id;
    if (!ownBooking && !officerReach) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // #3497: this is a member-facing door, so it answers from the member set
    // (`MEMBER_CANCELLABLE_BOOKING_STATUSES`) and with the same sentence the
    // cancel route refuses with — derived, never restated here.
    const refusal = memberCancelRefusal(booking.status);
    if (refusal) {
      return NextResponse.json({ error: refusal }, { status: 400 });
    }

    // #3643 (`INV-PAY-107`): an internet banking booking Xero shows partly
    // paid is cancelled on the paid path, with the policy applied to what was
    // paid. The preview asks the SAME live question the cancel asks, through
    // the same reader, so the two cannot disagree except by Xero changing in
    // between (the cancel reads again). A GET holds no transaction, so the
    // provider call is safe here. It is bounded twice (D8): a per-user limit on
    // the existing booking-query limiter, and a one-minute cache per booking,
    // so reopening the dialog does not spend the tenant's Xero allowance.
    const isOfficer = officerReach;
    let partPaymentRead = null as Awaited<ReturnType<typeof readPartPaymentAtCancel>>;
    if (booking.status !== "PENDING") {
      const limited = await checkRateLimit(
        rateLimiters.bookingQuery,
        `cancel-preview:${session.user.id}`,
      );
      if (!limited.success) return rateLimitedResponse(limited);
      partPaymentRead = await readPartPaymentAtCancel(booking, { cached: true });
    }
    // DECISION 2: money the app cannot credit — an officer may cancel it as
    // unpaid (the treasurer settles it by hand); a member is sent to the club.
    const manualPartPayment = partPaymentRead?.kind === "manual";
    if (manualPartPayment && !isOfficer) {
      return NextResponse.json({ error: PART_PAYMENT_MANUAL_MEMBER_REFUSAL }, { status: 409 });
    }
    const partPayment = partPaymentRead?.kind === "recognise" ? partPaymentRead : null;

    // PENDING bookings — no payment taken. #1491: paid-path eligibility is
    // shared with cancelBooking (SUCCEEDED, or PARTIALLY_REFUNDED with a
    // captured ledger row) so the preview can never show $0 for a cancel
    // that would refund the policy tier of the remaining captured value —
    // or phantom money for the folded-mirror never-captured population.
    if (
      booking.status === "PENDING" ||
      !booking.payment ||
      (!partPayment && !(await paymentEligibleForPaidCancelPath(booking)))
    ) {
      // #1547: the no-refund / never-captured executed path restores applied
      // credit at 100% (ledger truth, no override) — so the preview must show
      // the same figure or it would understate the outcome as $0. Derive it
      // straight from the ledger: Σ(−amountCents) over the booking's
      // BOOKING_APPLIED rows, floored at 0.
      const appliedAggregate = await prisma.memberCredit.aggregate({
        where: {
          appliedToBookingId: booking.id,
          type: CreditType.BOOKING_APPLIED,
        },
        _sum: { amountCents: true },
      });
      const appliedCents = Math.max(0, -(appliedAggregate._sum.amountCents ?? 0));
      // #3809 (F2): a captured payment the cancel cannot refund has its credit
      // tiered as the cancel tiers it - the same helper, so the two agree.
      const todayAtClub = (await clubTime()).today();
      const tiered =
        booking.payment && bookingOwner(booking).memberId && (await queryPaymentCaptureEvidence({ ...booking, payment: booking.payment }))
          ? await refundedPaymentCreditRestore(prisma, { bookingId: booking.id, booking: { ...booking, payment: booking.payment },
              openNonCancellationHandBackCents: sumOpenNonCancellationHandBackCents(booking.payment.manualRefundTasks), todayAtClub })
          : null;
      const creditRestoredCents = tiered ? Math.min(tiered.creditToRestoreCents, appliedCents) : appliedCents;

      return connectionJson(
        request,
        unpaidCancelPreviewAnswer({ creditRestoredCents, paymentSettledByHand: manualPartPayment }),
        CANCEL_PREVIEW_CONNECTION_SHAPE,
      );
    }

    const policy = await loadCancellationPolicy(booking.checkIn, booking.lodgeId);
    // #3653: a joiner's booking the organiser paid for by card is refunded to
    // the organiser from what remains after refunds made AND owed - the base
    // the cancel itself tiers - and from nothing once the organiser's payment
    // no longer holds money.
    const organiserCard = paidByOrganiserCard(booking) ? await organiserChildCancelBasis(prisma, booking, booking.payment) : null;
    const organiserByBank = paidByOrganiserInternetBanking(booking); // #3949: refunded to the organiser by hand, on the card tiers
    const disputed = (await paymentDisputedCaptureCents(prisma, booking.payment)).cents > 0; // #4911 (`INV-PAY-154`): the cancel's own read
    // The method the cancel will use whatever is chosen, from the cancel path's own home (#3949), so the dialog offers only that.
    const ownerMemberId = bookingOwner(booking).memberId;
    const disposition = cancelRefundDisposition({ ownerMemberId, paymentSource: booking.payment.source, organiserCard: organiserCard !== null, organiserByBank, manuallyMarkedPaid: booking.payment.manuallyMarkedPaidAt !== null, disputed, requested: "card" });
    const refundMethodForced = disposition.forced;
    // ALP-1048 (`INV-PAY-131`): the claim's one reading of what its card plan leaves alone, in one read-only snapshot.
    // The refund below is sized past it as the cancel's money is, on the larger refunded figure, and the card line is planned on it.
    const cardPlan = await readCancelPreviewCardPlan(prisma, booking.payment.id);
    // ALP-1230 (`INV-PAY-196`): the cancel recounts the refunded total first, which can lower it.
    const overcountedCents = partPayment ? 0 : await readOvercountedNoteCents(prisma, booking.payment);
    const previewInput = {
      // #3643: the cash the cancel will record, not the invoice's face value.
      payment: partPayment
        ? { ...booking.payment, amountCents: partPayment.paidCents, refundedAmountCents: 0 }
        : {
            ...booking.payment,
            refundedAmountCents: Math.max(booking.payment.refundedAmountCents, cardPlan.refundedAmountCents) - overcountedCents, // ALP-1048: a refund recorded since is not missed
            ...(organiserByBank ? { changeFeeCents: effectiveOrganiserPaidChangeFeeCents(booking.payment.changeFeeCents, await readOrganiserExtraState(prisma, booking.id)) } : {}), // #4299 N4
            ...(organiserCard
              ? { refundedAmountCents: organiserCard.settlement ? organiserCard.committedRefundCents : booking.payment.amountCents }
              : {}),
            // #3836: as the cancel tiers it - a mirror clamped to the card amount reads the ledger.
            creditAppliedCents: cancelTieredAppliedCreditCents(booking.payment, await deriveBookingAppliedCreditCents(booking.id)),
          },
      // #3827 (`INV-PAY-117`): cash an earlier edit already promised back by hand.
      // #4866, ALP-1048: and a live superseded capture's and the card refunds open rows still owe, as the cancel counts them.
      openNonCancellationHandBackCents:
        sumOpenNonCancellationHandBackCents(booking.payment.manualRefundTasks) + cancelCashHeldBackCents(cardPlan.heldBack, { organiserCard: organiserCard !== null }),
      finalPriceCents: booking.finalPriceCents,
      checkIn: booking.checkIn,
      policyRules: policy,
      // #3123 — the CLUB's day, from its persisted zone, and the same authority
      // the executed cancel uses. The refund figure below is what the member is
      // shown before they confirm; a day resolved from the container's zone
      // instead could quote them a different tier from the one they are charged.
      // No transaction is open here, and this route is not reachable from a CLI
      // or from instrumentation, so the request-scoped `server-only` binding is
      // the right reader (`docs/CLUB_TIME_KERNEL.md`).
      todayAtClub: (await clubTime()).today(),
      // #3809 (`INV-PAY-115`): capped only where the cancel caps it.
      capAppliedCredit: await bookingReducedThroughCreditGiveBack(booking.id, prisma),
    };
    // ALP-1230 (`INV-PAY-196`): the part the cancel would hold while an officer checks a credit note, sized as it sizes it.
    const held = partPayment ? null : await readHeldBankRefund(prisma, booking.payment, { officerPays: disposition.manualDisposition, overcountedCents });
    const { preview, heldForCheckCents } = previewWithHeldRefund(held, disposition.refundMethod, (leftAloneCents) =>
      calculateCancellationPreview({ ...previewInput, openNonCancellationHandBackCents: previewInput.openNonCancellationHandBackCents + leftAloneCents }));
    // #3653: the organiser's cancellation of the group already owes this
    // child's refund, so the joiner's cancel behind it returns nothing of its
    // own and says whose the refund is. Asked through the cancel's own lookup,
    // so the preview cannot quote a refund the cancel will not make (#1491).
    const groupDebt = organiserCard?.settlement
      ? await findGroupCancellationChildDebt(prisma, organiserCard.settlement.id, booking.id)
      : null;
    const groupCancellationRefund = groupDebt
      ? { amountCents: groupDebt.amountCents, note: groupCancellationRefundNote(groupDebt, await clubFormatValues()) }
      : null;

    return connectionJson(request, paidCancelPreviewAnswer({
      preview,
      groupCancellationRefund,
      cardShortfall: await cancelPreviewCardShortfall({ payment: booking.payment, ownerMemberId, organiserCard: organiserCard !== null, organiserByBank, disputed, refundAmountCents: preview.refundAmountCents, cardPlan }), // #4119: the card's part as the cancel plans it
      // B5 (#2262): this booking was settled in cash / by an off-Xero bank
      // transfer, so cancelling raises a hand-back task an admin pays by hand —
      // no card refund and no account credit. The FIGURES are unchanged (the
      // owner-decided tier for a manual settlement is the bank-transfer/credit
      // tier, which is what the executed cancel uses), so preview parity holds;
      // this flag only lets the dialog say honestly what will happen.
      // ALP-1161: an organisation's bank transfer goes back by hand on that same tier.
      manualRefund: booking.payment.manuallyMarkedPaidAt !== null || refundMethodForced === "organisation_by_hand",
      refundDisputed: disputed && organiserCard === null && !organiserByBank, // #4911: to the treasurer on the credit tier, as a manual settlement is
      refundMethodForced,
      heldForCheck: heldForCheckCents > 0 ? { cents: heldForCheckCents, note: heldRefundSentence(formatCents(heldForCheckCents, await clubFormatValues()), heldRefundRecipientOf(cancelledCardWhose(bookingOwner(booking).memberId, session.user.id))) } : null,
    }), CANCEL_PREVIEW_CONNECTION_SHAPE);
  } catch (error) {
    logger.error({ err: error }, "Error generating cancel preview");
    return NextResponse.json({ error: "Failed to generate cancellation preview" }, { status: 500 });
  }
}

import { loadModificationLinesAuditFields } from "@/lib/booking-modification-lines";
import { editRefundBankTransferPayee } from "@/lib/edit-refund-hand-back";
import { tellOfficersOfHeldEditRefund } from "@/lib/held-edit-refund";
import { memberBookingReply, NextRequest, NextResponse } from "@/lib/member-booking-reply";
import { parseOptionalJsonRequestBody } from "@/lib/api-json";
import { bookingOwner } from "@/lib/booking-owner";
import { finishFreeHold } from "@/lib/free-hold-settle";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { AdultMemberHostingRequiredError, buildAdultMemberHostingRefusalBody } from "@/lib/adult-member-hosting-refusal";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import {
  SameOwnerCoverageOverrideRequiredError,
  SameOwnerCoverageWouldBreakError,
  buildSameOwnerCoverageOverrideRequiredBody,
  buildSameOwnerCoverageRefusalBody,
  readHostingCoverageOverride,
} from "@/lib/adult-member-hosting-same-owner";
import { ApiError } from "@/lib/api-error";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { getClientIp } from "@/lib/rate-limit-http";
import { sendBookingModifiedEmail } from "@/lib/email";
import { alertBlockedForReview } from "@/lib/blocked-for-review-alert";
import type { FreedBookingNights } from "@/lib/booking-edit-freed-nights";
import { startWaitlistPassForFreedNights } from "@/lib/booking-edit-waitlist-pass";
import { noticeMemberGuestsWithdrawn } from "@/lib/booking-guest-notices";
import { guestRemovalXeroSettlement, queueGuestRemovalXeroSettlement } from "@/lib/booking-guest-removal-xero";
import logger from "@/lib/logger";
import { refuseWhilePreviewing } from "@/lib/admin-preview-refusal";
import { requireActiveSessionUser } from "@/lib/session-guards";
import { guestRemovalPaymentRequestEdit, sendSilentEditPaymentRequest } from "@/lib/silent-edit-payment-request";
import {
  BookingGuestRemovalError,
  removeBookingGuestInTransaction,
} from "@/lib/booking-guest-removal-service";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import {
  getMembershipTypeBookingPolicyErrorBody,
  MembershipTypeBookingPolicyError,
} from "@/lib/membership-type-policy";
import { resolveSubscriptionLockoutMode } from "@/lib/member-subscription-eligibility";
import { clubTodayDateOnlyInstant } from "@/lib/club-time/server";
import {
  buildPaidUpAdultRefusalBody,
  buildPaidUpAdultRefusalBodyForOtherPartyMember,
  PaidUpAdultMemberRequiredError,
} from "@/lib/subscription-lockout-enforcement";
import { additionalAskEmailTerms } from "@/lib/additional-ask-email-terms";
import {
  createModificationAdditionalPaymentIntent,
  drainSupersededPrimaryIntents,
  executeBookingModificationRefund,
} from "@/lib/booking-modification-settlement";
import {
  handleMemberGuestAddRefusal,
  startMemberGuestRefusalClock,
} from "@/lib/member-guest-probe-guard";
import { authorizationRoleFromAccessRoles } from "@/lib/access-roles";
import { bookingManagementAuthorizationRole } from "@/lib/admin-permissions";
import type { BookingModificationSettlementMethod } from "@/lib/booking-modify";
import { clubFormatValues } from "@/lib/club-format-server";
import { clubFinancialYearEndMonth } from "@/lib/financial-year-server";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import {
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
  transactionContendedResponse,
} from "@/lib/transaction-contended-response";

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; guestId: string }> }
) {
  // Finding 2 (privacy re-review of MG3 #2308): removing a guest re-checks the
  // REMAINING party, which can raise the collapsed refusal about a cross-family
  // member guest still on the booking.
  const memberGuestRefusalStartedAt = startMemberGuestRefusalClock();
  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }

  const inactiveResponse = (await requireActiveSessionUser(session.user.id)) ?? (await refuseWhilePreviewing(session.user.id));
  if (inactiveResponse) return inactiveResponse;

  const { id: bookingId, guestId } = await params;
  const ipAddress = getClientIp(request);

  const jsonBody = await parseOptionalJsonRequestBody(request, { whenAbsent: null, objectOnly: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const rawSettlementMethod = (body as { settlementMethod?: unknown } | null)
    ?.settlementMethod;
  if (
    rawSettlementMethod !== undefined &&
    rawSettlementMethod !== "card" &&
    rawSettlementMethod !== "credit"
  ) {
    return NextResponse.json({ error: "settlementMethod must be 'card' or 'credit'" }, { status: 400 });
  }
  const settlementMethod = rawSettlementMethod as
    | BookingModificationSettlementMethod
    | undefined;

  // #2576 §7: the officer's explicit confirmation and reason for overriding a
  // same-owner coverage refusal. Read off the same body, and simply absent when the
  // client did not send one — the officer is asked only when the removal would
  // actually strand another booking on the owner's account.
  const hostingCoverageOverride = readHostingCoverageOverride(body);

  // Issue #1705 (#1696 semantics): the per-action member-email choice. Only a
  // booking-management ADMIN (Full Admin / Booking Officer) may carry the flag;
  // any other caller — the booking owner or a self-removing linked guest — is
  // refused before the removal runs, so a member can never suppress their own
  // guest-removal notification. Absent means notify.
  const rawNotifyMember = (body as { notifyMember?: unknown } | null)
    ?.notifyMember;
  if (rawNotifyMember !== undefined && typeof rawNotifyMember !== "boolean") {
    return NextResponse.json(
      { error: "notifyMember must be a boolean" },
      { status: 400 },
    );
  }
  const managementRole = bookingManagementAuthorizationRole(session.user);
  if (rawNotifyMember !== undefined && managementRole !== "ADMIN") {
    return NextResponse.json(
      { error: "Admin override is not available for this account" },
      { status: 403 },
    );
  }
  const notifyMember =
    managementRole !== "ADMIN" ? true : rawNotifyMember !== false;

  // #2543 — read BEFORE the transaction opens: the removal re-evaluates the
  // paid-up-adult requirement over what is left, and resolving the mode inside
  // the transaction would both take a second pooled connection under its locks
  // and let the financial-year refresh reach Xero from there.
  const subscriptionLockoutMode = await resolveSubscriptionLockoutMode();

  // #3123 — read BEFORE the transaction opens, for the same reason and in the
  // same place as the line above. Resolving the club's persisted timezone is a
  // `clubTimeSettings.findUnique`, and the removal's self-removal window is
  // judged under the per-lodge capacity key (`INV-LOCK-004`). It decides
  // whether a member may take themselves off a stay that has not started, so
  // for a club behind Greenwich the container's timezone would refuse a
  // self-removal a whole day early.
  const clubTodayDateOnly = await clubTodayDateOnlyInstant();
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  // #4627: the journal's posting context, likewise resolved before the transaction.
  const journal = await resolveBookingMoneyPostingContext();
  // #5259: the club's resolved year-end, likewise; the removal's reprice places
  // the booking in its membership season with it.
  const yearEndMonth = await clubFinancialYearEndMonth();

  let freedNights: FreedBookingNights | null = null;
  try {
    const result = await prisma.$transaction((tx) =>
      removeBookingGuestInTransaction({
        format,
        journal,
        yearEndMonth,
        tx,
        bookingId,
        guestId,
        actorMemberId: session.user.id,
        // Booking Officer is delegated booking-management authority even when
        // their legacy access-role projection is USER. Preserve that authority
        // on an override-only retry.
        actorRole: managementRole,
        settlementMethod,
        subscriptionLockoutMode,
        hostingCoverageOverride,
        notifyMember,
        today: clubTodayDateOnly,
      }), LOCK1_HOLDER_TRANSACTION_BUDGET
    );

    freedNights = result.freedNights;

    // #2576 §7/§8. Removing the qualifying adult member is the change class the
    // owner names first. A member's removal that would strand another of their
    // bookings was already refused inside the transaction above; an officer's was
    // allowed and recorded a bounded re-evaluation row, and this is where that
    // becomes an urgent incident and an email to the owner. Best-effort — the
    // removal is committed, and the cron sweep is the authority on completion.
    await settleHostingCoverageAfterCommit({ bookingId });

    /**
     * MG4 (#2309): tell a member guest their place has gone.
     *
     * WIRED HERE RATHER THAN IN `removeBookingGuestInTransaction`, and that is
     * the load-bearing choice. Three callers share that service, and only ONE of
     * them owes this email:
     *
     *   - this route, where a booker or an officer took somebody off;
     *   - the consent endpoint, where the member (or their delegate) DECLINED —
     *     they already know, and they already get the decline confirmation;
     *   - the nightly expiry sweep, where the request lapsed — which has its own
     *     template saying exactly that, and calling this one too would send the
     *     same person two different explanations of one event.
     *
     * Putting it in the service would have meant a flag the other two remember
     * to pass, i.e. a duplicate email waiting for whoever forgets.
     *
     * The three skips below are each a real case, not defensiveness: a NULL
     * consent status means no message was ever sent about this row (family
     * scope, or any pre-feature guest), a null memberId means there is no member
     * to tell, and a self-removal (#2250) means the reader is the person who
     * just pressed the button.
     */
    const removed = result.removedGuest;
    if (
      removed.memberId != null &&
      removed.consentStatus != null &&
      removed.memberId !== session.user.id
    ) {
      await noticeMemberGuestsWithdrawn({
        bookingId,
        targetMemberIds: [removed.memberId],
        // A request nobody had answered yet was called off; a settled place
        // was taken off. Two different things to the reader.
        context:
          removed.consentStatus === "PENDING"
            ? "REQUEST_CANCELLED"
            : "TAKEN_OFF",
        failureLogMessage: "Failed to dispatch a member-guest withdrawal notification",
        logContext: { guestId },
      });
    }

    // A zero-dollar auto-pay supersedes any outstanding primary
    // PaymentIntents inside the transaction; cancel them on Stripe now so a
    // stale checkout tab cannot capture the pre-removal amount (#1041).
    await drainSupersededPrimaryIntents({
      bookingId,
      supersededPrimaryPaymentIntents: result.supersededPrimaryPaymentIntents,
    });

    await finishFreeHold(bookingId, result.freeHold, { format, job: "guestRemoval", actorMemberId: session.user.id });

    // Process the Stripe refund outside the transaction (avoids holding the
    // advisory lock during the Stripe API call). Only the Stripe-refundable
    // slice (pendingRefundAmountCents) is charged back; account credit and
    // non-Stripe captured payments never issue a Stripe refund. The shared
    // helper scopes the idempotency key to this modification and enqueues
    // durable recovery on failure (issue #818).
    const refund = await executeBookingModificationRefund({
      format,
      bookingId,
      result,
      door: "guestRemoval",
      failureMessage:
        "Stripe refund failed after guest removal; the pre-persisted debt stays owed",
    });

    // Collect a removal-induced price increase on a Stripe booking (#1042):
    // removing a guest can invalidate a group promo and raise the price of the
    // remaining guests. Reuse the batch flow's additional-intent helper; the
    // payer is always the booking owner (result.memberId), whose booking page
    // surfaces the pending additional payment via AdditionalPaymentCard.
    // No-op when nothing is owed or the payment is not a captured Stripe
    // payment (Internet Banking increases bill via the Xero supplementary
    // invoice below, unchanged).
    const additionalMint = await createModificationAdditionalPaymentIntent({
      format,
      bookingId,
      result,
      door: "guestRemoval",
      failureMessage:
        "Failed to create additional PaymentIntent for guest removal",
    });
    const { additionalPaymentClientSecret, additionalPaymentIntentId } = additionalMint;

    // Audit log. #3530: what the figure is made of, line by line and in dollars.
    const linesAudit = await loadModificationLinesAuditFields(prisma, result.priceLines, logger, format);
    logAudit({
      action: "booking.modify.guests.remove",
      memberId: session.user.id,
      targetId: bookingId,
      subjectMemberId: bookingOwner(result.booking).memberId,
      entityType: "BookingModification",
      entityId: result.bookingModificationId,
      category: "booking",
      outcome: "success",
      summary: "Booking guest removed",
      details: JSON.stringify({
        removedGuest: `${result.removedGuest.firstName} ${result.removedGuest.lastName}`,
        priceDiffCents: result.priceDiffCents,
        refundAmountCents: result.refundAmountCents,
        accountCreditAmountCents: result.accountCreditAmountCents,
        settlementMethod: result.settlementMethod,
        policyRetainedAmountCents: result.policyRetainedAmountCents,
        choreWarnings: result.choreWarnings,
        ...linesAudit,
      }),
      metadata: {
        bookingId,
        removedGuest: `${result.removedGuest.firstName} ${result.removedGuest.lastName}`,
        priceDiffCents: result.priceDiffCents,
        refundAmountCents: result.refundAmountCents,
        accountCreditAmountCents: result.accountCreditAmountCents,
        settlementMethod: result.settlementMethod,
        policyRetainedAmountCents: result.policyRetainedAmountCents,
        choreWarnings: result.choreWarnings,
        ...linesAudit,
        newGuestCount: result.booking.guests.length,
        // Issue #1705 (#1698 pattern): a suppressed admin removal records the
        // choice — notifyMember is false only when an admin opted out, so every
        // suppressed guest-removal email stays auditable.
        ...(notifyMember ? {} : { notifyMember: false }),
      },
      ipAddress,
    });

    // #3809: the one guest-removal Xero leg, shared with the consent doors.
    void queueGuestRemovalXeroSettlement(guestRemovalXeroSettlement(result), {
      createdByMemberId: session.user.id,
      additionalPaymentIntentId: additionalPaymentIntentId ?? null,
    }).catch((err) =>
      logger.error({ err, bookingId }, "Failed to queue Xero settlement for guest removal")
    );

    // Send email — unless an admin explicitly chose not to (#1705). The
    // admin-facing minors-only review alert below is NOT member-facing and is
    // never suppressed by the choice.
    // #3369: the OWNER, not a re-read of a member row. A school's booking has no
    // member to re-read, and the projection carries the same person-shaped name
    // and address the invented school member used to supply — so the school still
    // receives the message it received before this stage, at the same address.
    // The relation was loaded in the same transaction, so this is no staler than
    // the read it replaces.
    // #3369: the owner as the transaction already resolved them — a school's
    // booking has no member row to re-read, and these are the person-shaped
    // projection the invented school member used to supply.
    await tellOfficersOfHeldEditRefund(result, format); // ALP-1230
    const paymentRequestEdit = guestRemovalPaymentRequestEdit(result);
    if (result.freeHold.outcome === "cancelled") {
      // ALP-1442: the owner is told of the cancellation, by `finishFreeHold` above; there is no booking left to describe.
    } else if (notifyMember) {
      // #4052: the figure and its method, decided together as every door's are.
      const additionalTerms = additionalAskEmailTerms(paymentRequestEdit, additionalMint);
      sendBookingModifiedEmail({
        bookingId: result.booking.id,
        recipientMemberId: result.memberId,
        email: result.memberEmail,
        firstName: result.memberFirstName,
        modificationType: "GUEST_REMOVE",
        addedGuests: [], // #4030: adds nobody
        oldCheckIn: result.booking.checkIn,
        oldCheckOut: result.booking.checkOut,
        newCheckIn: result.booking.checkIn,
        newCheckOut: result.booking.checkOut,
        oldGuestCount: result.oldGuestCount,
        newGuestCount: result.booking.guests.length,
        oldFinalPriceCents: result.booking.finalPriceCents - result.priceDiffCents,
        newFinalPriceCents: result.booking.finalPriceCents,
        changeFeeCents: 0,
        refundAmountCents: result.refundAmountCents,
        accountCreditAmountCents: result.accountCreditAmountCents,
        appliedCreditGivenBackCents: result.appliedCreditGivenBackCents,
        heldForCheckCents: result.heldForCheckCents,
        unpaidAskCancelled: result.unpaidAskCancelled,
        // #2390: same words as the edit preview and the booking history when a
        // usage cap stopped the promotion reaching somebody on this booking.
        promoCoverageNote: result.promoCoverage?.message ?? null,
        refundDestination: refund.refundDestination,
        // D-3813-6: an internet-banking refund is the club's to send.
        refundByBankTransfer: editRefundBankTransferPayee(result, result.booking), // #3949: the member or the group organiser
        lodgeId: result.booking.lodgeId,
        // Removing a guest can raise the price when it invalidates a group
        // promo the remaining guests relied on (#1042). #4052: a card ask is
        // named as one even while its failed mint waits for its retry - never
        // as Internet Banking because no intent came back.
        ...additionalTerms, paymentReference: paymentRequestEdit.paymentReference, // #5288: the only ask may be this email
        billedToOrganiserCents: result.billedToOrganiserCents, // #4299
      }, format).catch((err) =>
        logger.error({ err, bookingId }, "Failed to send booking modified email")
      );
    } else {
      void sendSilentEditPaymentRequest({ edit: paymentRequestEdit, additionalMint, actorMemberId: session.user.id, ipAddress }, format); // `INV-LOCKOUT-073`: what is owing is still asked for
    }

    // #1372: removing the last adult from a paid booking blocks its lodge
    // check-in (the booking KEEPS its PAID status). Nudge admins to review it,
    // best-effort — an email failure must never block the removal.
    alertBlockedForReview(bookingId, result);

    const booking = memberBookingReply(result.booking);
    // The booking's owner, or a Full Admin acting for them: the payer's figures and client secret are theirs.
    const actsForOwner = session.user.id === result.memberId || authorizationRoleFromAccessRoles(session.user) === "ADMIN";
    // A Booking Officer reads what the removal did to the other half, as on the other doors; a guest leaving does not.
    if (!actsForOwner) return NextResponse.json({ booking, ...(managementRole === "ADMIN" ? { otherHalfNotice: result.otherHalfNotice } : {}) });
    return NextResponse.json({
      booking,
      priceDiffCents: result.priceDiffCents,
      refundAmountCents: result.refundAmountCents,
      accountCreditAmountCents: result.accountCreditAmountCents,
      heldForCheckCents: result.heldForCheckCents,
      settlementMethod: result.settlementMethod,
      policyRetainedAmountCents: result.policyRetainedAmountCents,
      stripeRefundId: refund.stripeRefundId ?? null,
      additionalAmountCents: result.additionalAmountCents,
      billedToOrganiserCents: result.billedToOrganiserCents, // #4299: the organiser was invoiced, not this member
      additionalPaymentClientSecret: additionalPaymentClientSecret ?? null,
      promoRemoved: result.promoRemoved,
      // #2390: who the promotion still covers after this edit, and who it does
      // not. Null unless a usage cap left somebody out.
      promoCoverage: result.promoCoverage,
      choreWarnings: result.choreWarnings,
      otherHalfNotice: result.otherHalfNotice,
    });
  } catch (err) {
    // The removal commits before its refund and additional-ask steps, so a
    // contended lock(1) transaction (INV-LOCK-006) asks for a status check.
    const contended = transactionContendedResponse(
      err,
      "Guest removal contended for the lock(1) budget",
      {
        message: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
        context: { bookingId, guestId },
      },
    );
    if (contended) return contended;
    const hostingRetry = hostingCoverageParticipantRetryResponse(err);
    if (hostingRetry) return hostingRetry;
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
        route: "bookings/guest-remove",
        startedAt: memberGuestRefusalStartedAt,
        throttle: "CHARGE_NOW",
        skipAuthorization:
          authorizationRoleFromAccessRoles(session.user) === "ADMIN",
      });
      return NextResponse.json(
        getMembershipTypeBookingPolicyErrorBody(err),
        { status: err.status },
      );
    }
    if (err instanceof BookingGuestRemovalError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    // #2543 — handled BEFORE the generic `ApiError` branch below, which would
    // otherwise reduce this refusal to a bare message and drop the frozen
    // violation, the HOLD promise and the path to ask a Booking Officer. Same
    // body as the other five paths.
    if (err instanceof PaidUpAdultMemberRequiredError) {
      // The one refusal in the tree that can be delivered to somebody who does NOT
      // own the booking: a member may take their own guest row off another member's
      // booking, and the #2543 owner arm can then fire alone, where
      // `repricedUnpaidMemberCount: 0` would expose the OWNER's unpaid subscription.
      // The service decides the audience, because only it still holds the booking
      // row by the time this catch runs (see `PaidUpAdultRefusalAudience`).
      return NextResponse.json(
        err.audience === "OTHER_PARTY_MEMBER"
          ? buildPaidUpAdultRefusalBodyForOtherPartyMember(err.violation)
          : buildPaidUpAdultRefusalBody(err.violation),
        { status: err.status },
      );
    }
    // #2569 — same reason, same order: `AdultMemberHostingRequiredError` extends
    // ApiError, so it must be tested BEFORE the generic branch or the ENFORCED
    // hosting refusal is flattened to a bare sentence and the member loses the
    // exception door. Host identities are withheld from this body (#2569 §5).
    //
    // This is the path where the refusal is most easily misread as a bug: taking
    // the LAST adult member off a booking that still carries non-member guests is
    // exactly the change the rule forbids, so the removal is refused and the
    // booking is left whole. Unlike its #2543 neighbour above this body has no
    // audience split — the hosting violation names no member (§5), so there is
    // nothing in it that could disclose the owner's affairs to another party
    // member removing their own row.
    if (err instanceof AdultMemberHostingRequiredError) {
      return NextResponse.json(
        buildAdultMemberHostingRefusalBody(err.violation),
        { status: err.status },
      );
    }
    // #2576 §6 — the OTHER direction of the same removal, and the same ordering
    // rule for the same reason: taking the adult member off THIS booking can leave
    // ANOTHER booking on the member's own account without cover, and the body is
    // what names which booking, which lodge and which nights.
    if (err instanceof SameOwnerCoverageWouldBreakError) {
      return NextResponse.json(buildSameOwnerCoverageRefusalBody(err), {
        status: err.status,
      });
    }
    // #2576 §7. The officer is not refused: they are shown which bookings and
    // nights the change would strand and asked to confirm it with a reason.
    if (err instanceof SameOwnerCoverageOverrideRequiredError) {
      return NextResponse.json(
        buildSameOwnerCoverageOverrideRequiredBody(err),
        { status: err.status },
      );
    }
    // Shared-lib domain errors (e.g. the #1032 quote-priced edit block from
    // assertBookingNotQuotePriced) carry intentional user-facing messages.
    if (err instanceof ApiError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    // #1888 — unexpected (non-typed) errors must not leak their message to
    // the client; the raw error stays in the log only.
    logger.error({ err }, "Failed to remove guest from booking");
    return NextResponse.json(
      { error: "Failed to remove guest" },
      { status: 400 }
    );
  } finally {
    // ALP-1219: last, so no payment step waits for the pass's lock, and even when a step throws.
    startWaitlistPassForFreedNights(bookingId, freedNights, format);
  }
}

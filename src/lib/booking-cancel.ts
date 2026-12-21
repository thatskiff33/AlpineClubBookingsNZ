import { readOrganiserExtraState, effectiveOrganiserPaidChangeFeeCents, type OrganiserExtraState } from "@/lib/organiser-extra-state";
import { reserveOrganiserExtraCancellation, bindOrganiserExtraRefundToHandBack } from "@/lib/organiser-extra-netting";
import { prisma } from "./prisma";
import { cancelPaymentIntentIfCancellableWithResult, cancelSetupIntentIfCancellable } from "./stripe";
import { isPaymentIntentCancelConfirmed } from "@/lib/card-intent-retirement";
import {
  cancelSupersededAdditionalIntentsNow,
  failOutstandingAdditionalAskInClaim,
  failOutstandingAdditionalAskUnderRowLock,
  hasOutstandingAdditionalPaymentIntent,
} from "@/lib/booking-payment-cleanup";
import { isXeroConnected } from "./xero-token-store";
import { daysUntilDate, getRefundTier, loadCancellationPolicy } from "./cancellation";
import { sendAdminManualRefundTaskAlert, sendBookingCancelledEmail } from "./email";
import { logAudit } from "./audit";
import { closeRefundRowRecordingEvent, recordBookingEvent } from "./booking-events";
import { cancelCardRefundEventReason } from "@/lib/cancel-card-refund-event-reason";
import { bookingCancelRefundStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import {
  type CancellationLedgerSnapshot,
  type PaidCancellationBranch,
  paidCancellationBranch,
  writePaidCancellationEvent,
} from "./paid-cancellation-event";
import { formatCents } from "./utils";
import {
  BookingEventType,
  BookingStatus,
  ManualRefundTaskKind,
  type Payment,
  type Prisma,
} from "@prisma/client";
import {
  createCancellationCredit,
  deriveBookingAppliedCreditCents,
  lockMemberCreditLedger,
  restoreCreditFromBooking,
} from "./member-credit";
import { processWaitlistForDates } from "./waitlist";
import {
  enqueueXeroAccountCreditNoteOperation,
  enqueueXeroModificationCreditNoteOperation,
  enqueueXeroRefundCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "./xero-operation-outbox";
import { bookingOwner } from "@/lib/booking-owner";
import { BOOKING_OWNER_NAME_SELECT, bookingOwnerName } from "@/lib/booking-owner-name";
import logger from "@/lib/logger";
import { cancellationKeptCents, paidCancellationMoney, type PaidCancellationMoney } from "@/lib/paid-cancellation-money";
import { openNonCancellationHandBackCents } from "@/lib/edit-refund-hand-back";
import { readSupersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { bookingReducedThroughCreditGiveBack } from "@/lib/booking-credit-give-back-marker";
import { cancelTieredAppliedCreditCents } from "@/lib/booking-payment-state";
import { refundedPaymentCreditRestore } from "@/lib/cancel-refunded-payment-credit";
import { postCancellationLedgerLines } from "@/lib/booking-ledger-cancellation-sync";
import { postHandBackObligation, postRefundObligation, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import {
  applyLocalRefundAllocation,
  foldIntoTransactionRefundedAmount,
  lockPaymentForRefundedTotal,
  markPaymentIntentTransactionFailed,
  planStripeRefundAllocation,
  refundPaymentTransactions,
  PartialRefundError,
  type RefundAllocationSlice,
} from "@/lib/payment-transactions";
import {
  buildBookingCancellationRefundMetadata,
  enqueueBookingCancellationRefundRecovery,
  markBookingCancellationRefundRecoverySucceeded,
  recordBookingCancellationRefundRecoveryInlineError,
} from "@/lib/payment-recovery";
import { paidByOrganiserCard, paidByOrganiserInternetBanking } from "@/lib/group-organiser-paid";
import { cancellationHandBackReason, disputedCancellationHandBackReason } from "@/lib/manual-refund-task-copy";
import { paymentDisputedCaptureCents, type CaptureDisputeHold, type HoldingDispute } from "@/lib/stripe-dispute-hold";
import { runOrganiserChildRefundDebtNow } from "@/lib/organiser-child-refund-executor";
import {
  findGroupCancellationChildDebt,
  groupCancellationRefundNote,
  organiserChildCancelBasis,
  organiserChildRefundMade,
  reserveOrganiserChildRefund,
} from "@/lib/organiser-child-refund";
import { buildOrganiserChildCancellationRefundKey } from "@/lib/payment-recovery-keys";
import { releaseBookingPromoRedemptions } from "@/lib/promo";
import {
  RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
  RELEASE_WHOLE_LODGE_HOLD_UPDATE,
} from "@/lib/booking-status";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { revokePaymentLinksForBooking } from "@/lib/payment-link";
import { settleGroupBookingOnOrganiserCancel } from "@/lib/group-cancel";
import { repairLegacyAppliedCreditNoteAllocationsForBooking } from "@/lib/xero-applied-credit-allocation-repair";
import { findUnconvergedAppliedCreditDeallocation } from "@/lib/xero-applied-credit-operation-serialization";
import {
  hostingCoverageActorOptions,
  reconcileAdultMemberHostingReviewWithSiblings,
} from "@/lib/adult-member-hosting-review";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import type { HostingCoverageOverrideInput } from "@/lib/adult-member-hosting-same-owner";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import { releasePendingAdultNights } from "@/lib/booking-request-pending-adult-reservations";
// `INV-SSOT` (#3030): the one home for `ManualRefundTask.reason`'s column width,
// beside the same table's `note` width, which this repository already keeps there.
import { MANUAL_REFUND_TASK_REASON_MAX } from "@/lib/manual-subscription-payment";
import { bookingStayHasStarted } from "@/lib/booking-edit-policy";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { clubFinancialYearEndMonth } from "@/lib/financial-year-server";
import { CAPTURED_TRANSACTION_STATUS_LIST, ownCardRefundMade } from "@/lib/payment-transaction-status";
import type { RefundAttempt } from "@/lib/refused-card-refund-retry";
import { inlineCardRefundFailure, settlePrePersistedCardRefundRow } from "@/lib/pre-persisted-refund-settle";
import { paymentShowsCaptureEvidence } from "@/lib/booking-payment-state";

// #3497: the cancellable sets live in `booking-cancel-eligibility.ts`, a leaf
// module the member-facing doors also read — one home, no copy.
import {
  cancellableStatusRefusal,
  isCancellableBookingStatus,
  memberCancelRefusal,
} from "@/lib/booking-cancel-eligibility";
import type { ClubFormat } from "@/lib/club-format";
import { loadBookingClearingCoverage, unpaidInvoiceClearingAmountCents, type InvoiceClearingCoverage } from "@/lib/invoice-clearing-amount";
import { cancelRefundDisposition, type CancelRefundMethod } from "@/lib/cancel-refund-method";
import { disputedRefundSentence, ownCardRefundWithShortfallSentence } from "@/lib/booking-modified-email-copy";
import { alertCancelCardShortfall, cancelRaisesCardShortfall, raiseCancelCardShortfallHandBack, type CancelCardShortfall } from "@/lib/cancel-card-refund-shortfall";
import { foldMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import {
  alertManualPartPaymentCancel,
  kickClearingNoteForUnpaidRest,
  type ManualPartPaymentAtCancel,
  PART_PAYMENT_MANUAL_MEMBER_REFUSAL,
  type PartPaymentAtCancel,
  PartPaymentChangedError,
  raisePartPaymentReviewTask,
  readPartPaymentAtCancel,
  recordPartPaymentInClaim,
} from "@/lib/internet-banking-part-payment-at-cancel";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { CANCEL_REFUND_REFUSED_MESSAGE, CancelRefundRefusedError } from "@/lib/booking-cancel-refund-refusal";
import { appendReturnedCreditSentence } from "@/lib/booking-cancel-credit-sentence";
import type { CancelBookingResult } from "@/lib/booking-cancel-result";
import { bookingNoCardRefundAtRaiseContext } from "@/lib/hand-back-no-card-refund-at-raise";

// The no-payment / holding statuses the shared cancel path may flip straight to
// CANCELLED with no refund and no external-provider (Stripe/Xero) work. A strict
// subset of CANCELLABLE_BOOKING_STATUSES. This is the exact WHERE set for the
// #1311 status-guarded claim-first: a booking that has left this set under the
// advisory lock (e.g. a concurrent officer approval converting AWAITING_REVIEW
// -> PENDING) must NOT be clobbered to CANCELLED.
const NO_PAYMENT_CANCELLABLE_STATUSES: readonly string[] = [
  "WAITLISTED",
  "WAITLIST_OFFERED",
  "AWAITING_REVIEW",
];

async function reconcileCancelledBookingBedAllocations(
  booking: { id: string; checkIn: Date; checkOut: Date },
  db: Prisma.TransactionClient,
) {
  await reconcileBedAllocationsForBookingWithLodgeLockHeld({
    bookingId: booking.id,
    db,
    previousRange: {
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
    },
  });
}

type CancelBookingResponse =
  | { status: 401; error: string }
  | { status: 403; error: string }
  | { status: 404; error: string }
  | { status: 400; error: string }
  | { status: 409; error: string }
  | { status: 200; data: CancelBookingResult };

/**
 * #4316 review round 4: the 409 a cancel answers when a payment was recorded on
 * the booking while it was being cancelled (a capture racing the never-captured
 * claim). Nobody else is cancelling it: the retry takes the paid path, which
 * refunds that payment under the cancellation policy.
 */
export const CANCEL_PAYMENT_JUST_RECORDED_MESSAGE =
  "A payment has just been recorded on this booking. Reload the booking and try cancelling again.";

/**
 * Shared cancellation service used by both cancel routes.
 *
 * Split bookings (#738): cancelling the member (parent) booking also cancels
 * its linked provisional non-member child (PENDING, holds nothing, no payment),
 * so a family is cancelled as one. Cancelling the non-member child on its own
 * leaves the member booking intact.
 *
 * `options.suppressCustomerNotification` (#1255): when `true`, skip the
 * customer-facing "booking cancelled" email. Currently honored on the
 * no-payment / AWAITING_REVIEW cancellation path only — used by the admin
 * "Release hold" action, which cancels a held (AWAITING_REVIEW) booking to
 * re-open owner mapping without telling the requester their reservation was
 * cancelled. Refund-path notifications are unaffected. Defaults to `false`, so
 * every existing caller is unchanged.
 *
 * `options.hasBookingsEditAccess` (#1313, option A2): when `true`, a non-owner
 * actor holding the `bookings:edit` permission (a Booking Officer) is authorized
 * to cancel exactly as a Full Admin does. This is an authorization widening
 * ONLY — `sessionUserRole` is still passed through honestly and the refund /
 * Stripe / email / audit logic never reads it beyond the gate below, so the
 * money outcome is independent of which authorized actor triggered the cancel.
 * Defaults to `false`, so every existing caller is unchanged.
 *
 * `options.requireRequestHold` (#1406): when `true`, the caller asserts it is
 * releasing a held booking-request slot that MUST still be AWAITING_REVIEW (the
 * admin "Release hold" route and `declineBookingRequest`). If the outer read
 * finds any other status — e.g. officer approval (`approveBookingRequest`, not
 * requester acceptance, #3415) already converted it to PENDING — cancel refuses
 * with a 409 BEFORE branch dispatch and no side effect, so a just-converted booking is never routed
 * into the generic PENDING branch and clobbered (its brand-new payment links
 * revoked). This guard stays ESSENTIAL even though the PENDING branch is now
 * itself status-guarded claim-first under lock(1) (#1547): that branch only
 * refuses a booking that has LEFT PENDING, but a just-accepted booking genuinely
 * IS PENDING, so it would pass the branch's own guard — the pre-dispatch 409
 * here is the only protection for that scenario. Defaults to `false`, so callers
 * cancelling genuine PENDING bookings (member self-cancel, deletion cleanup) are
 * unaffected.
 *
 * `options.notifyMember` (#1705, #1696 semantics): the admin's explicit
 * per-cancel choice of whether the member receives the cancellation email.
 * Honoured only for an admin-type actor (`sessionUserRole === "ADMIN"` or a
 * Booking Officer via `hasBookingsEditAccess` — the same pair the authorization
 * gate below accepts); any other actor always notifies, so a member can never
 * suppress their own cancellation confirmation. Absent means notify. The choice
 * covers the member-facing cancellation email on every branch — including the
 * linked provisional split children cancelled with the parent — and is recorded
 * in the audit metadata (`notifyMember: false`) whenever suppressed. Refund /
 * credit settlement, audit, booking events, and waitlist processing are
 * unaffected, and the Xero invoice/credit-note side stays untouched.
 */
export async function cancelBooking(
  bookingId: string,
  sessionUserId: string,
  sessionUserRole: string,
  ipAddress: string,
  format: ClubFormat,
  refundMethod: CancelRefundMethod = "card",
  options: {
    suppressCustomerNotification?: boolean;
    hasBookingsEditAccess?: boolean;
    requireRequestHold?: boolean;
    notifyMember?: boolean;
    // #2029: when true, block self-service (non-Full-Admin) cancellation of a
    // stay whose NZ check-in is on or before today. Only the member-facing
    // cancel route opts in; every internal/admin caller leaves it false, so
    // their behaviour is unchanged. See the guard in loadAndCheckCancellation.
    enforceStartedStayBlock?: boolean;
    // #3497: when true, refuse the statuses a MEMBER-FACING door may not cancel
    // from (`MEMBER_CANCELLABLE_BOOKING_STATUSES`, today the service set minus
    // AWAITING_REVIEW). Only the member-facing cancel route opts in, exactly as
    // it does for enforceStartedStayBlock; every internal/officer caller keeps
    // the full CANCELLABLE_BOOKING_STATUSES. Not exempted for a Full Admin: the
    // page hides the button from them too, and their door is the review Reject.
    enforceMemberCancelDoor?: boolean;
    /**
     * #2576 §7: the officer's explicit confirmation and mandatory reason for
     * overriding a same-owner coverage refusal. Honoured only for an officer-type
     * actor (the same pair the authorization gate accepts) — the disposition helper
     * ignores it for anybody else, so a member cannot self-authorise past §6's
     * block by inventing a reason.
     */
    hostingCoverageOverride?: HostingCoverageOverrideInput;
    refuseRefund?: boolean; // #5005: 409 instead of refunding or restoring anything (booking-cancel-refund-refusal.ts)
  } = {}
): Promise<CancelBookingResponse> {
  // Issue #1705: resolve the honoured email choice once, so the main cancel and
  // the linked-children sweep below can never disagree. Non-admin actors are
  // forced to notify (the cancel route additionally 403s their flag).
  const notifyMember =
    sessionUserRole !== "ADMIN" && !(options.hasBookingsEditAccess ?? false)
      ? true
      : options.notifyMember !== false;
  const yearEndMonth = await clubFinancialYearEndMonth(); // #5604: once, before any transaction, for every step
  const result = await performBookingCancellation(
    yearEndMonth, bookingId,
    sessionUserId,
    sessionUserRole,
    ipAddress,
    format,
    refundMethod,
    options.suppressCustomerNotification ?? false,
    options.hasBookingsEditAccess ?? false,
    options.requireRequestHold ?? false,
    notifyMember,
    options.enforceStartedStayBlock ?? false,
    options.hostingCoverageOverride ?? null,
    options.enforceMemberCancelDoor ?? false,
    options.refuseRefund ?? false
  );

  if (result.status === 200) {
    await cancelLinkedProvisionalChildBookings(
      bookingId,
      sessionUserId,
      ipAddress,
      format,
      notifyMember
    );
    // If this booking hosts a group, clean up the joiners the PENDING-only sweep
    // above never touches (ORGANISER_PAYS children, group closure). Best-effort:
    // the organiser's own cancel has already committed, so a failure here is
    // logged rather than surfaced, and the work is idempotent. A re-invoked
    // cancel 409s upstream (#1160) and never re-enters this path, so a crash
    // mid-cleanup is re-driven by the group-settlement-reaper resume phase
    // (#1236), not by cancelling again.
    await settleGroupBookingOnOrganiserCancel(
      bookingId,
      sessionUserId,
      ipAddress,
      format, yearEndMonth,
    ).catch((err) =>
      logger.error(
        { err, bookingId },
        "Failed to clean up group booking on organiser cancel"
      )
    );

    // #2576 §7/§8. The cancellation reconciled the account's other bookings inside
    // its transaction and, where it was an officer's cancellation that took cover
    // away, recorded the bounded re-evaluation as a queue row that committed with
    // it. This is the "immediate re-evaluation" half: re-read the now-committed
    // facts, open or resolve the incident, and notify the owner once. Best-effort —
    // the cancellation is done, and the cron sweep is the authority on completion.
    await settleHostingCoverageAfterCommit({ bookingId, yearEndMonth });
  }

  return result;
}

/**
 * Cancel any provisional non-member child bookings linked to a cancelled
 * member booking. A child is only provisional while it remains PENDING: the
 * confirm-pending cron can concurrently claim and charge it. Each candidate is
 * therefore re-read and status-claimed under the same global -> per-lodge lock
 * order as the rest of the booking lifecycle. Only the successful claimant
 * runs the no-payment side effects (bed reconcile, promo cleanup, link
 * revocation, audit, event, email and waitlist processing).
 */
async function cancelLinkedProvisionalChildBookings(
  parentBookingId: string,
  sessionUserId: string,
  ipAddress: string,
  format: ClubFormat,
  notifyMember = true
) {
  const children = await prisma.booking.findMany({
    where: {
      parentBookingId,
      status: "PENDING",
      deletedAt: null,
    },
    // lodgeId is immutable, so it is safe to use this pre-lock snapshot only
    // to choose the per-lodge lock key. All lifecycle fields are re-read below.
    select: { id: true, lodgeId: true },
  });

  // #4627: the journal's posting context, resolved before any child's transaction.
  const journal = children.length > 0 ? await resolveBookingMoneyPostingContext() : null;
  for (const candidate of children) {
    const child = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await acquireLodgeCapacityLock(tx, candidate.lodgeId);

      const fresh = await tx.booking.findUnique({
        where: { id: candidate.id },
        include: {
          member: true,
          // #3369: the owner may be an Organisation; bookingOwner() reads both.
          organisation: { select: { name: true, email: true } },
        },
      });
      if (
        !fresh ||
        fresh.parentBookingId !== parentBookingId ||
        fresh.status !== BookingStatus.PENDING ||
        fresh.deletedAt !== null
      ) {
        return null;
      }

      const released = await tx.booking.updateMany({
        where: {
          id: candidate.id,
          parentBookingId,
          status: BookingStatus.PENDING,
          deletedAt: null,
        },
        data: {
          status: BookingStatus.CANCELLED,
          ...RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
          ...RELEASE_WHOLE_LODGE_HOLD_UPDATE,
        },
      });
      if (released.count === 0) {
        return null;
      }

      await reconcileCancelledBookingBedAllocations(fresh, tx);
      await revokePaymentLinksForBooking(fresh.id, tx);
      // Split children carry no promo/credit by construction (booking-create),
      // so this is the same auditable-invariant no-op (#1547). The guarded
      // PENDING -> CANCELLED claim makes every in-transaction side effect
      // single-flight even if another writer somehow misses the lock protocol.
      const childOwnerMemberId = bookingOwner(fresh).memberId;
      // #3369: the credit ledger is a MEMBER ledger and an organisation-owned
      // booking has none, so there is no key to take. Passing a null key would
      // either throw inside the helper or degenerate to a shared advisory key,
      // which is an `INV-LOCK` hazard that shows up only under concurrency.
      if (childOwnerMemberId) {
        await restoreCreditFromBooking(childOwnerMemberId, fresh.id, tx, undefined, undefined, journal ?? undefined);
      }
      // #3611: nothing kept, so only the stay is reversed (if confirmed on the ledger).
      await postCancellationLedgerLines({ store: tx, journal: journal!, bookingId: fresh.id, lodgeId: fresh.lodgeId, keptCents: 0, site: "booking-cancel:linked-child" });
      await cleanupPromoRedemption(tx, fresh.id);
      return fresh;
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);

    // The cron (or another cancel) won the child claim. Its transition and
    // side effects are authoritative; never emit a stale cancellation event,
    // email or waitlist wake-up for this loser.
    if (!child) {
      continue;
    }

    logBookingCancellationAudit({
      booking: child,
      bookingId: child.id,
      sessionUserId,
      details:
        "Linked provisional non-member booking cancelled with its member booking",
      ipAddress,
      metadata: {
        linkedParentBookingId: parentBookingId,
        paymentTaken: false,
        ...(notifyMember ? {} : { notifyMember: false }),
      },
    });

    await recordBookingEvent({
      bookingId: child.id,
      type: BookingEventType.CANCELLED,
      actorMemberId: sessionUserId,
      reason: "Cancelled with the linked member booking. No payment was taken.",
    });

    // Issue #1705: the admin's per-cancel email choice covers the linked child
    // too — "cancel without emailing" must not email the member about the
    // provisional child cancelled alongside their booking.
    if (notifyMember) {
      sendBookingCancelledEmail(
        { bookingId: child.id, recipientMemberId: bookingOwner(child).memberId },
        bookingOwner(child).member.email,
        bookingOwner(child).member.firstName,
        child.checkIn,
        child.checkOut,
        0,
        format,
        "card",
        0,
        child.lodgeId
      ).catch((err) =>
        logger.error(
          { err, bookingId: child.id },
          "Failed to send cancellation email for linked provisional booking"
        )
      );
    }

    processWaitlistForDates({
      checkIn: child.checkIn,
      checkOut: child.checkOut,
      lodgeId: child.lodgeId,
    }, format).catch(
      (err) =>
        logger.error(
          { err, bookingId: child.id },
          "Failed to process waitlist after linked provisional cancellation"
        )
    );
  }
}

async function performBookingCancellation(
  yearEndMonth: number, bookingId: string, // #5604: the month cancelBooking resolved first
  sessionUserId: string,
  sessionUserRole: string,
  ipAddress: string,
  format: ClubFormat,
  refundMethod: CancelRefundMethod = "card",
  suppressCustomerNotification = false,
  hasBookingsEditAccess = false,
  requireRequestHold = false,
  // Issue #1705: already resolved by cancelBooking (forced true for non-admin
  // actors), so every branch below can honour it directly.
  notifyMember = true,
  // #2029: self-service started-stay block (the guard is in loadAndCheckCancellation). Default false
  // so every internal/admin caller is unaffected.
  enforceStartedStayBlock = false,
  // #2576 §7: the officer's explicit confirmation and reason, or null. Null on
  // every internal caller, which is correct: they are §8 system changes and are
  // never asked to confirm anything.
  hostingCoverageOverride: HostingCoverageOverrideInput | null = null,
  // #3497: the member-door status guard (in loadAndCheckCancellation). Default false so
  // every internal/officer caller is unaffected.
  enforceMemberCancelDoor = false,
  refuseRefund = false // #5005: see booking-cancel-refund-refusal.ts
): Promise<CancelBookingResponse> {
  const ctx = await loadAndCheckCancellation({
    yearEndMonth, bookingId, sessionUserId, sessionUserRole, ipAddress, format, refundMethod,
    suppressCustomerNotification, hasBookingsEditAccess, requireRequestHold, notifyMember,
    enforceStartedStayBlock, hostingCoverageOverride, enforceMemberCancelDoor, refuseRefund,
  });
  if ("error" in ctx) return ctx;
  const { booking } = ctx;
  // Bookings awaiting admin review have no payment yet; same no-payment
  // shape as waitlisted/offered. Reuse that path.
  if (NO_PAYMENT_CANCELLABLE_STATUSES.includes(booking.status)) return cancelUnpaidBooking(ctx);

  // Handle PENDING bookings (no payment taken yet)
  if (booking.status === "PENDING") return cancelPendingBooking(ctx);

  const plan = await planPaidCancellation(ctx);
  if ("error" in plan) return plan;

  // Handle PAYMENT_PENDING/CONFIRMED/PAID bookings without a payment the
  // paid refund path can claim: never-captured payments (including the
  // folded-mirror shape) and fully-REFUNDED ones (#1473).
  if (!plan.paidRefundPathEligible) return cancelUncapturedPaidBooking({ ctx, plan });

  const claim = await claimPaidCancellation({ ctx, plan });

  // Loser contract: a concurrent cancel / retry that failed to claim gets a
  // real 409. This MUST be non-200 so the outer cancelBooking does not re-run
  // the group/child cleanup and does not report a false refundAmountCents:0.
  if (!claim.claimed) {
    const error = "refundRefused" in claim ? CANCEL_REFUND_REFUSED_MESSAGE : "This booking is already being cancelled or has been cancelled";
    return { status: 409, error };
  }

  await runPaidCancellationAfterCommit({ ctx, claim });

  if (claim.branch === "manual") return settleManual({ ctx, claim });

  if (claim.branch === "credit") return settleCredit({ ctx, claim });

  if (claim.branch === "card" && claim.organiserChildDebtId) {
    return settleOrganiserChildCard({ ctx, claim, organiserChildDebtId: claim.organiserChildDebtId });
  }

  if (claim.branch === "card") return settleCard({ ctx, claim });

  return settleNoRefund({ ctx, claim });
}

type CancellationInput = {
  yearEndMonth: number;
  bookingId: string;
  sessionUserId: string;
  sessionUserRole: string;
  ipAddress: string;
  format: ClubFormat;
  refundMethod: CancelRefundMethod;
  suppressCustomerNotification: boolean;
  hasBookingsEditAccess: boolean;
  requireRequestHold: boolean;
  notifyMember: boolean;
  enforceStartedStayBlock: boolean;
  hostingCoverageOverride: HostingCoverageOverrideInput | null;
  enforceMemberCancelDoor: boolean;
  refuseRefund: boolean;
};

type CancellationContext = CancellationInput & {
  notifyAuditFields: { notifyMember?: boolean };
  todayAtClub: ReturnType<typeof clubToday>;
  journal: Awaited<ReturnType<typeof resolveBookingMoneyPostingContext>>;
  booking: NonNullable<Awaited<ReturnType<typeof readBookingForCancellation>>>;
};

type CancellationRefusal = Exclude<CancelBookingResponse, { status: 200 }>;

/** The pre-lock read every branch starts from; `CancellationContext.booking` is its row. */
function readBookingForCancellation({ bookingId }: { bookingId: string }) {
  return prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      payment: true, member: true,
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      organisation: { select: { name: true, email: true } },
    },
  });
}

async function loadAndCheckCancellation(input: CancellationInput): Promise<CancellationContext | CancellationRefusal> {
  const {
    bookingId, sessionUserId, sessionUserRole, hasBookingsEditAccess, requireRequestHold, notifyMember,
    enforceStartedStayBlock, enforceMemberCancelDoor,
  } = input;
  // Issue #1705 (#1698 pattern): a suppressed admin cancel records the choice in
  // the audit metadata — notifyMember is false only when an authorized admin
  // opted out, so every suppressed cancellation email stays auditable.
  const notifyAuditFields = notifyMember ? {} : { notifyMember: false };
  // #3123 — the CLUB's day, from its persisted `ClubTimeSettings.timeZone`
  // (`INV-CONFIG-002`), resolved ONCE here for the whole cancellation and read
  // BEFORE any transaction below opens.
  //
  // Two decisions on this path need it and they must not be able to disagree:
  // the started-stay gate below, which refuses a member's own cancellation, and
  // the REFUND TIER inside the paid-path claim, which is `daysUntilDate`
  // against the cancellation policy's day thresholds. `INV-LOCK-004` names the
  // club timezone as one of only two reads that cannot take a transaction
  // client, and that claim holds `pg_advisory_xact_lock(1)` — so this cannot be
  // read where it is used.
  //
  // The runtime reader, not `club-time/server` (a bare throw outside `react-server`):
  // `instrumentation.node.ts` reaches this module via `general-cron-runner`.
  const clubZone = await readClubTimeZoneOutsideRequest();
  const todayAtClub = clubToday(clubZone);
  // #4627: the journal's posting context, resolved here for the same reason
  // and on the same zone, so the cancellation has one club day.
  const journal = await resolveBookingMoneyPostingContext({ zone: clubZone });
  const booking = await readBookingForCancellation({ bookingId });

  if (!booking) return { status: 404, error: "Booking not found" };

  // Authorization (issue #1313, option A2): the booking owner, a Full Admin
  // (sessionUserRole === "ADMIN"), OR a Booking Officer (bookings:edit, passed
  // as hasBookingsEditAccess by the member-facing cancel route) may cancel.
  // Adding the officer is an authorization widening ONLY — `sessionUserRole` and
  // `hasBookingsEditAccess` are read nowhere below this gate, so the refund
  // amount, refund method/destination, Stripe path, cancellation email, and
  // audit are all identical regardless of which authorized actor triggered it.
  if (
    bookingOwner(booking).memberId !== sessionUserId &&
    sessionUserRole !== "ADMIN" &&
    !hasBookingsEditAccess
  ) {
    return { status: 403, error: "Forbidden" };
  }

  // ── #2029: self-service started-stay cancellation block ──────────────────
  //
  // Before #2029 the completion cron flipped a PAID booking to COMPLETED on its
  // first stay day (checkIn <= today), and COMPLETED is NOT in
  // CANCELLABLE_BOOKING_STATUSES — so a started stay was implicitly
  // non-self-cancellable. #2029 correctly widened the PAID window to run through
  // the whole check-out day, which silently removed that implicit guard: a
  // member (or Booking Officer) could otherwise irreversibly cancel an
  // in-progress, checkout-day, or finished-but-not-yet-swept stay — releasing
  // beds while guests are present, sending a cancellation email, and dropping
  // the stay from roster / stay-night / nomination counts. Restore the invariant
  // for self-service actors only: a Full Admin (sessionUserRole === "ADMIN")
  // keeps full cancellation capability, and a member who needs to leave early
  // shrinks their remaining future nights via the (policy-retained) edit path.
  // Gated behind enforceStartedStayBlock so ONLY the member-facing cancel route
  // opts in; every internal/admin caller (decline, release-hold, review-reject,
  // account-deletion) is byte-for-byte unaffected.
  if (
    enforceStartedStayBlock &&
    sessionUserRole !== "ADMIN" &&
    bookingStayHasStarted(
      booking.checkIn,
      // #3123 — the CLUB's day, resolved once at the top of this function. This
      // gate refuses a member's own cancellation, so a day early is a member
      // told they cannot cancel a stay they are still entitled to cancel.
      dateOnlyInstantOf(todayAtClub),
    )
  ) {
    return {
      status: 400,
      error:
        "This stay has already started, so it can no longer be cancelled online. To leave early, edit the booking to shorten your remaining nights, or contact the club for help.",
    };
  }

  // ── #3497: member-door status guard ──────────────────────────────────────
  //
  // The member-facing cancel route opts in, and only it. It runs AFTER the
  // authorization gate above, so a caller who may not cancel this booking learns
  // nothing about its status from the refusal, and BEFORE the service-wide set
  // below, so a booking under review is refused with the sentence that tells
  // the member what to do instead. Why AWAITING_REVIEW is excluded is recorded
  // on MEMBER_CANCELLABLE_BOOKING_STATUSES, its one home.
  if (enforceMemberCancelDoor) {
    const refusal = memberCancelRefusal(booking.status);
    if (refusal) return { status: 400, error: refusal };
  }

  if (!isCancellableBookingStatus(booking.status)) {
    // The sentence is derived from the set it names (#3497), so it cannot drift.
    return { status: 400, error: cancellableStatusRefusal() };
  }

  // ── #1406: opt-in caller guard for the two "release a held request" paths ──
  //
  // The admin "Release hold" route and `declineBookingRequest` release a held
  // booking-request slot they expect to still be AWAITING_REVIEW. This OUTER
  // read is UN-locked, so officer approval (`approveBookingRequest`; requester
  // acceptance keeps the hold, #3415) can convert it to PENDING before it runs.
  // Without this guard the PENDING snapshot would be dispatched straight into
  // the generic PENDING branch below and clobber the just-converted booking to
  // CANCELLED and revoke its brand-new payment links.
  // The PENDING branch is now itself status-guarded claim-first under lock(1)
  // (#1547), but that only rejects a booking that has LEFT PENDING; a
  // just-converted booking genuinely IS PENDING, so it passes the branch's own
  // under-lock guard. This pre-dispatch check therefore remains the ONLY
  // protection for the approve-then-release race. Refuse with a 409 loser (NO
  // side effect) BEFORE branch dispatch so a now-PENDING booking is never
  // cancelled by a hold-release. An approval that commits AFTER this read but
  // BEFORE the AWAITING_REVIEW branch takes pg_advisory_xact_lock(1) is caught
  // by that branch's under-lock re-read (the NO_PAYMENT_CANCELLABLE_STATUSES
  // guard) — the two together fully close the race. Opt-in only: callers
  // cancelling genuine member-created PENDING bookings (member self-cancel,
  // deletion cleanup) never pass this option and reach the generic PENDING
  // branch exactly as before.
  if (requireRequestHold && booking.status !== "AWAITING_REVIEW") {
    return { status: 409, error: "This hold can no longer be released (it was just approved or cancelled)." };
  }
  return { ...input, booking, notifyAuditFields, todayAtClub, journal };
}

/** The no-payment branch: a waitlisted, offered or awaiting-review booking. One claim, no provider call. */
async function cancelUnpaidBooking(ctx: CancellationContext): Promise<CancelBookingResponse> {
  const {
    yearEndMonth, bookingId, sessionUserId, sessionUserRole, ipAddress, format, suppressCustomerNotification,
    hasBookingsEditAccess, notifyMember, hostingCoverageOverride, notifyAuditFields, journal,
  } = ctx;
  // ── #1311: status-guarded claim-first under the booking advisory lock ──
  //
  // This branch has NO payment and makes NO external-provider (Stripe/Xero)
  // call, so the only hazard is a state CLOBBER, not a double money-move —
  // the "claim-first without durable recovery inverts a crash into money
  // LOSS" caveat does not apply here. The clobber: a held AWAITING_REVIEW
  // booking can be converted to PENDING by officer approval
  // (`approveBookingRequest`; acceptance keeps the hold, #3415). Under the
  // two-tier protocol (#1881) approval takes the GLOBAL `pg_advisory_xact_lock(1)`
  // FIRST (then the per-lodge lock) and status-guards its AWAITING_REVIEW →
  // PENDING flip. This branch takes the SAME global lock(1) and both the
  // under-lock re-read gate below AND a status-guarded `updateMany` on the
  // CANCELLED flip, so cancel and approval mutually exclude on the shared key
  // and neither can clobber the other: the race loser observes a
  // non-cancellable status (re-read gate or count 0) and aborts cleanly with a
  // 409, running none of the side effects below. This mirrors the paid
  // single-flight claim (#1160) further down.
  const claim = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;

    // Re-read the FULL row under the lock (same `include`s as the outer read
    // above and the paid #1160 claim below) so the winner path sources its
    // downstream reconcile, audit, cancellation email, and waitlist re-process
    // from this authoritative under-lock read rather than the pre-lock
    // `booking` snapshot. Dates/member are immutable while the booking is in
    // the no-payment set, so this is defensive — it removes any reliance on
    // that invariant and matches the paid path (#1311 follow-up to #1334).
    const fresh = await tx.booking.findUnique({
      where: { id: bookingId },
      include: {
    payment: true, member: true,
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    organisation: { select: { name: true, email: true } },
    heldForBookingRequest: { select: { status: true } },
  },
    });
    // Race loser / retry: under the lock the booking has left the no-payment
    // set (a concurrent officer approval converted it, or another cancel
    // already claimed it). Do NOT flip status, detach, reconcile, or run any side
    // effects.
    if (!fresh || !NO_PAYMENT_CANCELLABLE_STATUSES.includes(fresh.status)) {
      return { claimed: false as const };
    }
    // An accepted request intentionally keeps its AWAITING_REVIEW hold until
    // an officer approves or declines it. This is inside the global-lock
    // re-read so a generic hold-release cannot race the accept transition.
    if (fresh.heldForBookingRequest?.status === "ACCEPTED") {
      return { claimed: false as const };
    }
    if (fresh.lodgeId) await acquireLodgeCapacityLock(tx, fresh.lodgeId);

    const wasOffered = fresh.status === "WAITLIST_OFFERED";
    const wasAwaitingReview = fresh.status === "AWAITING_REVIEW";

    // Status-guarded release (#1881): flip only while the booking is still in
    // the no-payment cancellable set. Redundant with the under-lock re-read
    // under lock(1), but it makes the "no clobber" guarantee structural rather
    // than lock-dependent.
    const released = await tx.booking.updateMany({
      where: {
        id: bookingId,
        status: { in: [...NO_PAYMENT_CANCELLABLE_STATUSES] as BookingStatus[] },
      },
      data: {
        status: "CANCELLED",
        ...RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
        ...RELEASE_WHOLE_LODGE_HOLD_UPDATE,
        waitlistOfferedAt: null,
        waitlistOfferExpiresAt: null,
        waitlistPosition: null,
        // Clear the cross-lodge offer residue too (ADR-004): a cancelled
        // WAITLIST_OFFERED entry must not keep a stale offered lodge/price.
        // Inert for non-offered statuses (already null), but keeps the row
        // honest.
        waitlistOfferedLodgeId: null,
        waitlistOfferedPriceCents: null,
      },
    });
    if (released.count === 0) {
      return { claimed: false as const };
    }
    if (wasAwaitingReview) {
      await releasePendingAdultNights({ db: tx, bookingId });
      // Detach any booking-request pointer to this hold so a later re-quote
      // creates a fresh hold instead of reusing this now-cancelled row
      // (#1254 stale-pointer fix). holdBookingRequestSlots also re-validates
      // defensively, but detaching at the source keeps the pointer honest.
      await tx.bookingRequest.updateMany({
        where: { heldBookingId: bookingId },
        data: { heldBookingId: null, version: { increment: 1 } },
      });
    }
    // Bed release is now ATOMIC with the status flip under the lock, sourced
    // from the under-lock `fresh` read.
    await reconcileCancelledBookingBedAllocations(fresh, tx);

    // No-op today for these statuses — kept so "every cancel branch restores
    // applied credit" is an auditable invariant (#1547). Runs inside the
    // existing claim tx, so the claim's atomic status flip remains the
    // exactly-once guarantee for the (guardless) restore.
    // #3369: an organisation-owned booking has no member ledger, so there
    // is nothing to restore. Zero is the fact, not a fallback -- credit can
    // only have been applied from a member's own account in the first place.
    const restoreMemberId = bookingOwner(fresh).memberId;
    const creditRestoredCents = restoreMemberId
      ? await restoreCreditFromBooking(restoreMemberId, bookingId, tx, undefined, undefined, journal)
      : 0;
    // #3611: nothing kept, so only the stay is reversed (if confirmed on the ledger).
    await postCancellationLedgerLines({ store: tx, journal, bookingId, lodgeId: fresh.lodgeId, keptCents: 0, site: "booking-cancel:no-payment" });
    await cleanupPromoRedemption(tx, bookingId);

    // #2576 §6. Cancellation is the first change class the owner names, and it
    // is the one that removes attendance outright: cancelling the booking a
    // qualifying adult member is staying on can leave ANOTHER booking on the same
    // account without cover for the exact nights its non-member guests are there.
    // Reconciling inside the claim transaction is what makes the refusal real —
    // the throw rolls the cancellation back, so a member cannot strand their own
    // other booking, while an officer's cancellation is allowed and escalated to
    // an urgent compliance incident instead (§7, §8). Also clears this booking's
    // own hosting review, since a cancelled stay has no hazard.
    await reconcileAdultMemberHostingReviewWithSiblings(bookingId, tx, { yearEndMonth,
      ...hostingCoverageActorOptions({
        // #3232: a cancellation removes a stay rather than moving it, so the
        // dependent fan-out has no second window to look at.
        vacatedRange: null,
        actorRole: sessionUserRole,
        hasBookingsEditAccess,
        actorMemberId: sessionUserId,
        ...(hostingCoverageOverride ? { override: hostingCoverageOverride } : {}),
      }),
    });

    return {
      claimed: true as const,
      fresh,
      wasOffered,
      wasAwaitingReview,
      priorStatus: fresh.status,
      creditRestoredCents,
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  // Loser contract (mirrors the paid single-flight path, #1160): a concurrent
  // officer approval / cancel that transitioned the row out of the no-payment
  // set gets a real 409. This MUST be non-200 so a caller never treats a
  // clobbered conversion as a successful cancel. Every cancelBooking caller forwards this
  // 409 (release-hold, member cancel, admin review-reject) or aborts safely
  // (deletion-requests, which never passes a no-payment-holding status).
  if (!claim.claimed) {
    return {
      status: 409,
      error:
        "This booking was concurrently accepted or cancelled and can no longer be cancelled",
    };
  }

  const { fresh, wasOffered, wasAwaitingReview, priorStatus, creditRestoredCents } =
    claim;

  // Audit/email/waitlist below all source from the under-lock `fresh` row.
  // `statusBefore` therefore reads `fresh.status` (the pre-cancel status the
  // locked read observed — the `tx.booking.update` above returns a new row and
  // never mutates `fresh`), consistent with priorStatus/wasOffered/wasAwaiting.
  logBookingCancellationAudit({
    booking: fresh,
    bookingId,
    sessionUserId,
    details: wasAwaitingReview
      ? "Booking awaiting admin review cancelled"
      : `Waitlisted booking cancelled (was ${wasOffered ? "WAITLIST_OFFERED" : "WAITLISTED"})`,
    ipAddress,
    metadata: {
      wasOffered,
      priorStatus,
      creditRestoredCents,
      ...notifyAuditFields,
    },
  });

  await recordBookingEvent({
    bookingId,
    type: BookingEventType.CANCELLED,
    actorMemberId: sessionUserId,
    reason: wasAwaitingReview
      ? "Cancelled while awaiting admin review. No payment was taken."
      : "Cancelled before payment. No payment was taken.",
  });

  // #1255: the admin "Release hold" action cancels this held booking to
  // re-open owner mapping and passes suppressCustomerNotification, so the
  // requester is not emailed a cancellation for a hold being administratively
  // released. The detach/reconcile/audit above still run. #1705: the admin's
  // per-cancel email choice suppresses the same email.
  if (!suppressCustomerNotification && notifyMember) {
    sendBookingCancelledEmail(
      { bookingId: fresh.id, recipientMemberId: bookingOwner(fresh).memberId },
      bookingOwner(fresh).member.email,
      bookingOwner(fresh).member.firstName,
      fresh.checkIn,
      fresh.checkOut,
      0,
      format,
      "card",
      creditRestoredCents,
      fresh.lodgeId
    ).catch((err) => logger.error({ err, bookingId }, "Failed to send cancellation email for no-payment booking"));
  }

  // If the booking was WAITLIST_OFFERED, re-process waitlist for these dates
  if (wasOffered) {
    processWaitlistForDates({ checkIn: fresh.checkIn, checkOut: fresh.checkOut, lodgeId: fresh.lodgeId }, format)
      .catch((err) => logger.error({ err, bookingId }, "Failed to process waitlist after offer cancellation"));
  }

  return {
    status: 200,
    data: {
      success: true,
      refundAmountCents: 0,
      refundPercentage: 0,
      refundMethod: "card" as const,
      creditRestoredCents: creditRestoredCents || undefined,
      message: wasAwaitingReview
        ? "Booking awaiting review cancelled successfully"
        : "Waitlisted booking cancelled successfully",
    },
  };
}

/** The PENDING branch: no payment taken yet. The SetupIntent is cancelled before the claim. */
async function cancelPendingBooking(ctx: CancellationContext): Promise<CancelBookingResponse> {
  const {
    yearEndMonth, bookingId, sessionUserId, sessionUserRole, ipAddress, format, hasBookingsEditAccess,
    notifyMember, hostingCoverageOverride, notifyAuditFields, journal, booking,
  } = ctx;
  if (booking.payment?.stripeSetupIntentId) {
    try {
      await cancelSetupIntentIfCancellable(booking.payment.stripeSetupIntentId);
    } catch (err) {
      logger.error(
        { err, bookingId, setupIntentId: booking.payment.stripeSetupIntentId },
        "Failed to cancel Stripe SetupIntent for cancelled pending booking"
      );
    }
  }

  // ── #1547: status-guarded claim-first under the booking advisory lock ──
  const claim = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const fresh = await tx.booking.findUnique({
      where: { id: bookingId },
      include: {
    payment: true, member: true,
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    organisation: { select: { name: true, email: true } },
  },
    });
    // A capture (markBookingPaymentSucceeded pays PENDING bookings) or a
    // concurrent cancel can transition the row before the lock is taken; the
    // loser must not clobber it. Closes the "PENDING branch is UNLOCKED, no
    // status re-guard" caveat documented in the #1406 comment.
    if (!fresh || fresh.status !== "PENDING") {
      return { claimed: false as const };
    }
    if (fresh.lodgeId) await acquireLodgeCapacityLock(tx, fresh.lodgeId);
    // #3792 (INV-LOCK-002): the member credit-ledger key before the Payment row
    // write, the order the inbound credit-note sync takes them in. #3369: no member, no key.
    const pendingCreditLedgerMemberId = bookingOwner(fresh).memberId;
    if (pendingCreditLedgerMemberId) await lockMemberCreditLedger(pendingCreditLedgerMemberId, tx);
    if (fresh.payment) {
      await tx.payment.update({
        where: { id: fresh.payment.id },
        data: { stripeSetupIntentId: null },
      });
    }
    // Status-guarded release (#1881): flip only while still PENDING. Also
    // release the exclusive whole-lodge hold (#1911) alongside the admin
    // capacity hold so a cancelled PENDING booking never leaves a stale hold.
    const released = await tx.booking.updateMany({
      where: { id: bookingId, status: BookingStatus.PENDING },
      data: {
        status: "CANCELLED",
        ...RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
        ...RELEASE_WHOLE_LODGE_HOLD_UPDATE,
      },
    });
    if (released.count === 0) {
      return { claimed: false as const };
    }
    await reconcileCancelledBookingBedAllocations(fresh, tx);
    await cleanupPromoRedemption(tx, bookingId);
    await revokePaymentLinksForBooking(bookingId, tx);
    // No-op today (credit is only applied at PAYMENT_PENDING create) — kept
    // so "every cancel branch restores applied credit" is an auditable
    // invariant (#1547). restoreCreditFromBooking has no internal replay
    // guard; this claim's atomic status flip is its exactly-once guarantee.
    // #3369: an organisation-owned booking has no member ledger, so there
    // is nothing to restore. Zero is the fact, not a fallback -- credit can
    // only have been applied from a member's own account in the first place.
    const restoreMemberId = bookingOwner(fresh).memberId;
    const creditRestoredCents = restoreMemberId
      ? await restoreCreditFromBooking(restoreMemberId, bookingId, tx, undefined, undefined, journal)
      : 0;
    // #3611: nothing kept, so only the stay is reversed (if confirmed on the ledger).
    await postCancellationLedgerLines({ store: tx, journal, bookingId, lodgeId: fresh.lodgeId, keptCents: 0, site: "booking-cancel:pending" });
    // #2576 §6. Cancellation is the first change class the owner names, and it
    // is the one that removes attendance outright: cancelling the booking a
    // qualifying adult member is staying on can leave ANOTHER booking on the same
    // account without cover for the exact nights its non-member guests are there.
    // Reconciling inside the claim transaction is what makes the refusal real —
    // the throw rolls the cancellation back, so a member cannot strand their own
    // other booking, while an officer's cancellation is allowed and escalated to
    // an urgent compliance incident instead (§7, §8). Also clears this booking's
    // own hosting review, since a cancelled stay has no hazard.
    await reconcileAdultMemberHostingReviewWithSiblings(bookingId, tx, { yearEndMonth,
      ...hostingCoverageActorOptions({
        // #3232: a cancellation removes a stay rather than moving it, so the
        // dependent fan-out has no second window to look at.
        vacatedRange: null,
        actorRole: sessionUserRole,
        hasBookingsEditAccess,
        actorMemberId: sessionUserId,
        ...(hostingCoverageOverride ? { override: hostingCoverageOverride } : {}),
      }),
    });

    return { claimed: true as const, fresh, creditRestoredCents };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  if (!claim.claimed) {
    return {
      status: 409,
      error:
        "This booking was concurrently paid or cancelled and can no longer be cancelled",
    };
  }

  const { fresh, creditRestoredCents } = claim;

  logBookingCancellationAudit({
    booking: fresh,
    bookingId,
    sessionUserId,
    details: "Pending booking cancelled, no payment taken",
    ipAddress,
    metadata: {
      paymentTaken: false,
      setupIntentCancelled: Boolean(fresh.payment?.stripeSetupIntentId),
      creditRestoredCents,
      ...notifyAuditFields,
    },
  });

  await recordBookingEvent({
    bookingId,
    type: BookingEventType.CANCELLED,
    actorMemberId: sessionUserId,
    reason: appendReturnedCreditSentence(
      "Cancelled before payment. No payment was taken.",
      creditRestoredCents,
      format,
    ),
  });

  if (notifyMember) {
    sendBookingCancelledEmail(
      { bookingId: fresh.id, recipientMemberId: bookingOwner(fresh).memberId },
      bookingOwner(fresh).member.email,
      bookingOwner(fresh).member.firstName,
      fresh.checkIn,
      fresh.checkOut,
      0,
      format,
      "card",
      creditRestoredCents,
      fresh.lodgeId
    ).catch((err) => logger.error({ err, bookingId }, "Failed to send cancellation email"));
  }

  // Trigger waitlist processing for freed dates
  processWaitlistForDates({ checkIn: fresh.checkIn, checkOut: fresh.checkOut, lodgeId: fresh.lodgeId }, format)
    .catch((err) => logger.error({ err, bookingId }, "Failed to process waitlist after pending cancellation"));

  return {
    status: 200,
    data: {
      success: true,
      refundAmountCents: 0,
      refundPercentage: 0,
      refundMethod: "card",
      creditRestoredCents: creditRestoredCents || undefined,
      message: "Pending booking cancelled. No payment was taken.",
    },
  };
}

type PaidCancellationPlan = {
  /** Money the app cannot credit: an officer's cancel on the unpaid path, settled by hand. */
  manualPartPayment: ManualPartPaymentAtCancel | null;
  /** Cash Xero shows on the invoice that the paid claim records as captured money. */
  partPayment: PartPaymentAtCancel | null;
  paidRefundPathEligible: boolean;
};

/** Reads the part payment and decides which route a booking with a payment takes. No lock, no write. */
async function planPaidCancellation(ctx: CancellationContext): Promise<PaidCancellationPlan | CancellationRefusal> {
  const { sessionUserRole, hasBookingsEditAccess, booking } = ctx;
  // #1491 (owner decision, Option 1): a genuinely CAPTURED
  // PARTIALLY_REFUNDED payment takes the paid path below — the member gets
  // the cancellation-policy tier of the REMAINING captured value
  // (paidAmountCents already nets out refundedAmountCents). Eligibility is
  // ledger-only (see the helper), so the folded-mirror never-captured IB
  // population and mirror-only legacy rows stay out of the refund path.
  // #3643 (`INV-PAY-107`): Xero may show part of an internet banking invoice
  // paid while the payment is still PENDING here (the inbound sync settles only
  // a fully paid invoice). Read live, before any transaction; recognised cash
  // routes the cancel into the paid path, where the claim records it. Money
  // the app cannot credit (DECISION 2) is an officer's cancel on the unpaid
  // path, with no clearing note, a hand-back task, a repair finding until that
  // task is closed, and a treasurer alert.
  const partPaymentRead = await readPartPaymentAtCancel(booking);
  const manualPartPayment = partPaymentRead?.kind === "manual" ? partPaymentRead : null;
  if (manualPartPayment && sessionUserRole !== "ADMIN" && !hasBookingsEditAccess) {
    return { status: 409, error: PART_PAYMENT_MANUAL_MEMBER_REFUSAL };
  }
  const partPayment = partPaymentRead?.kind === "recognise" ? partPaymentRead : null;
  const paidRefundPathEligible =
    partPayment !== null ||
    (await paymentEligibleForPaidCancelPath(booking));
  return { manualPartPayment, partPayment, paidRefundPathEligible };
}

/**
 * A booking whose payment the paid refund path cannot claim: never captured, or
 * already refunded in full. Outstanding intents are cancelled before the claim.
 */
async function cancelUncapturedPaidBooking(
  { ctx, plan }: { ctx: CancellationContext; plan: PaidCancellationPlan },
): Promise<CancelBookingResponse> {
  const {
    yearEndMonth, bookingId, sessionUserId, sessionUserRole, format, hasBookingsEditAccess,
    hostingCoverageOverride, todayAtClub, journal, booking,
  } = ctx;
  const { manualPartPayment } = plan;
  // #1473: a payment that CAPTURED money can land in this branch too
  // (fully REFUNDED, or a flattened legacy mirror), and its aggregate
  // status is money truth that must survive the cancel — only
  // never-captured payments flip to FAILED. See queryPaymentCaptureEvidence
  // for why the ledger decides, never the aggregate mirror alone.
  const paymentCaptured = booking.payment
    ? await queryPaymentCaptureEvidence({ ...booking, payment: booking.payment })
    : false;

  if (booking.payment) {
    await cancelOutstandingPaymentIntents({
      primaryPaymentIntentId: booking.payment.stripePaymentIntentId,
      additionalPaymentIntentId: booking.payment.additionalPaymentIntentId,
      // A captured primary intent is not cancellable; skip the Stripe call
      // instead of relying on the downstream captured-status guards.
      cancelPrimary: !paymentCaptured,
      cancelAdditional: hasOutstandingAdditionalPaymentIntent(booking.payment),
    });
  }

  // ── #1547: claim-first restore under the booking advisory lock ─────
  //
  // Mirrors the paid path (tx1) below: take pg_advisory_xact_lock(1),
  // re-read the booking under the lock, gate out the race losers, then do
  // ALL DB writes — including the applied-credit restore — inside the tx.
  // Capture (markBookingPaymentSucceeded) and the inbound Xero reconcile
  // both take lock(1), so this serializes cancel-vs-capture and
  // cancel-vs-reconcile. restoreCreditFromBooking has no internal replay
  // guard, so it MUST only run inside a claim that guarantees exactly-once;
  // the atomic status flip is that claim.
  const claim = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;

    const fresh = await tx.booking.findUnique({
      where: { id: bookingId },
      include: {
    payment: true, member: true,
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    organisation: { select: { name: true, email: true } },
  },
    });
    // Loser gates. Statuses: this branch is only dispatched for
    // PAYMENT_PENDING/CONFIRMED/PAID; anything else under the lock means a
    // concurrent transition already claimed the booking.
    if (
      !fresh ||
      !["PAYMENT_PENDING", "CONFIRMED", "PAID"].includes(fresh.status)
    ) {
      return { claimed: false as const };
    }
    // A capture landed between the outer read and this lock: refuse with a
    // 409 so a retry routes into the paid path and gets the tiered refund
    // (never flatten a now-captured payment here). #4316 review round 4: its
    // own sentence - the booking is not being cancelled by anyone else.
    if (await paymentEligibleForPaidCancelPath(fresh, tx)) {
      return { claimed: false as const, paymentJustRecorded: true as const };
    }
    if (fresh.lodgeId) await acquireLodgeCapacityLock(tx, fresh.lodgeId);

    // #1881 lock topology: this path already holds global lock(1); take the
    // member-ledger lock second before inspecting deallocation state or
    // repairing/reading precise allocation slices. Inbound Xero repair and
    // allocation/deallocation workers use this same member key.
    const creditLedgerMemberId = bookingOwner(fresh).memberId;
    // #3369: the credit ledger is a MEMBER ledger and an organisation-owned
    // booking has none, so there is no key to take. Passing a null key would
    // either throw inside the helper or degenerate to a shared advisory key,
    // which is an `INV-LOCK` hazard that shows up only under concurrency.
    if (creditLedgerMemberId) {
      await lockMemberCreditLedger(creditLedgerMemberId, tx);
    }
    // #4316 (`INV-ADDPAY-044`): the Payment row fourth, as the paid claim
    // takes it. An edit's after-commit mint writes its ask's row under this
    // same lock, so either this claim reads that ask below and retires it,
    // or it committed first and the minter's re-read sees CANCELLED. A fully
    // REFUNDED payment reads captured to the minter yet lands in this branch.
    // Review round 3 (C1): the paid-path test above read the payment BEFORE
    // this lock, and an ask's capture webhook takes only this row, so a
    // REFUNDED payment can have become SUCCEEDED since. Re-asked under the
    // lock: a capture that landed refuses with the 409, and the retry takes
    // the paid path, which refunds it.
    const lockedPayment = fresh.payment
      ? (await lockPaymentForRefundedTotal(tx, fresh.payment.id),
        await tx.payment.findUnique({
          where: { id: fresh.payment.id },
          select: { id: true, status: true, source: true, refundedAmountCents: true },
        }))
      : null;
    if (lockedPayment && (await paymentEligibleForPaidCancelPath({ ...fresh, payment: lockedPayment }, tx))) {
      return { claimed: false as const, paymentJustRecorded: true as const };
    }

    if (
      fresh.payment &&
      (await findUnconvergedAppliedCreditDeallocation(fresh.payment.id, tx))
    ) {
      return {
        claimed: false as const,
        blockedByAppliedCreditDeallocation: true as const,
      };
    }

    const freshPaymentCaptured = lockedPayment
      ? await queryPaymentCaptureEvidence({ ...fresh, payment: lockedPayment }, tx)
      : false;

    // Status-guarded release (#1881): claim only while still in the
    // never-captured cancellable set. The loser gate above plus lock(1)
    // already single-flight this, but the guard makes it structural. Also
    // release the exclusive whole-lodge hold (#1911) alongside the admin
    // capacity hold.
    const released = await tx.booking.updateMany({
      where: {
        id: bookingId,
        status: {
          in: [
            BookingStatus.PAYMENT_PENDING,
            BookingStatus.CONFIRMED,
            BookingStatus.PAID,
          ],
        },
      },
      data: {
        status: "CANCELLED",
        ...RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
        ...RELEASE_WHOLE_LODGE_HOLD_UPDATE,
      },
    });
    if (released.count === 0) {
      return { claimed: false as const };
    }
    // #4316: only a won claim moves money (review round 3, C2). The ask is
    // retired by the paid claim's own routine (mirror and row FAILED, a
    // durable CANCEL_PAYMENT_INTENT), read under the row lock this claim
    // holds, and first, so the never-captured FAILED flip lands after its
    // ledger reconcile.
    const additionalCancellation = fresh.payment
      ? await failOutstandingAdditionalAskUnderRowLock(tx, { bookingId, paymentId: fresh.payment.id })
      : null;
    if (fresh.payment && !freshPaymentCaptured) {
      await tx.payment.update({
        where: { id: fresh.payment.id },
        data: { status: "FAILED" },
      });
    }
    await reconcileCancelledBookingBedAllocations(fresh, tx);
    await cleanupPromoRedemption(tx, bookingId);
    // #3643 (owner decision 28 Sep 2026, `INV-PAY-107`): money the app cannot
    // credit is a hand-back task, committed with the cancel it belongs to.
    const partPaymentReviewTaskRaised =
      manualPartPayment && fresh.payment
        ? await raisePartPaymentReviewTask(tx, bookingId, fresh.payment.id, manualPartPayment)
        : false;

    // 100% restore — ledger truth, NO override argument (owner decision:
    // nothing was captured, so no cancellation-policy tiering).
    // #3369: an organisation-owned booking has no member ledger, so there
    // is nothing to restore. Zero is the fact, not a fallback -- credit can
    // only have been applied from a member's own account in the first place.
    // #3809 (F2): money WAS captured (a reduction refunded the whole card):
    // the credit is tiered as the paid path tiers it, not restored whole.
    const restoreMemberId = bookingOwner(fresh).memberId;
    const tiered = restoreMemberId && freshPaymentCaptured && fresh.payment
      ? await refundedPaymentCreditRestore(tx, {
          bookingId,
          booking: { ...fresh, payment: fresh.payment },
          openNonCancellationHandBackCents: await openNonCancellationHandBackCents(tx, fresh.payment.id),
          todayAtClub,
        })
      : null;
    const appliedAtCancelCents = tiered ? await deriveBookingAppliedCreditCents(bookingId, tx) : 0;
    // The one test for whether this cancel raises the invoice's clearing note below (#5204).
    const raisesClearingNote = Boolean(fresh.payment?.xeroInvoiceId) && !freshPaymentCaptured && !manualPartPayment;
    const creditRestoredCents = !restoreMemberId
      ? 0
      : await restoreCreditFromBooking(restoreMemberId, bookingId, tx, tiered?.creditToRestoreCents, { callerClearsInvoice: raisesClearingNote }, journal);
    // #3611: nothing kept, so only the stay is reversed (if confirmed on the ledger) -
    // unless the tier kept credit (#3809), which the ledger keeps so owed(b) reaches zero.
    const creditKept = tiered ? { keptCents: appliedAtCancelCents - creditRestoredCents, policyKeptCents: tiered.appliedCreditBaseCents - creditRestoredCents } : { keptCents: 0 };
    await postCancellationLedgerLines({ store: tx, journal, bookingId, lodgeId: fresh.lodgeId, ...creditKept, site: "booking-cancel:unpaid" });

    // Applied-credit rows the inbound reconcile linked to a real Xero
    // credit-note allocation against this booking's invoice: the invoice's
    // outstanding balance in Xero is already reduced by these, so the
    // clearing note below must not re-credit them (Xero rejects
    // over-allocation and the outbox op would poison). Read under lock(1) —
    // the inbound reconcile serializes on the same lock.
    // Use the precise allocation-slice ledger. The MemberCredit Xero-note
    // stamp is historical and remains on the original row after a partial
    // deallocation, so it would understate the invoice clearing amount.
    if (fresh.payment?.xeroInvoiceId) {
      await repairLegacyAppliedCreditNoteAllocationsForBooking(
        bookingId,
        fresh.payment.xeroInvoiceId,
        tx,
        format,
      );
    }
    // #5204: and the overpayment cents still held on it (`INV-PAY-017`'s one loader).
    const clearingCoverage = await loadBookingClearingCoverage(tx, bookingId);

    // #2576 §6. Cancellation is the first change class the owner names, and it
    // is the one that removes attendance outright: cancelling the booking a
    // qualifying adult member is staying on can leave ANOTHER booking on the same
    // account without cover for the exact nights its non-member guests are there.
    // Reconciling inside the claim transaction is what makes the refusal real —
    // the throw rolls the cancellation back, so a member cannot strand their own
    // other booking, while an officer's cancellation is allowed and escalated to
    // an urgent compliance incident instead (§7, §8). Also clears this booking's
    // own hosting review, since a cancelled stay has no hazard.
    await reconcileAdultMemberHostingReviewWithSiblings(bookingId, tx, { yearEndMonth,
      ...hostingCoverageActorOptions({
        // #3232: a cancellation removes a stay rather than moving it, so the
        // dependent fan-out has no second window to look at.
        vacatedRange: null,
        actorRole: sessionUserRole,
        hasBookingsEditAccess,
        actorMemberId: sessionUserId,
        ...(hostingCoverageOverride ? { override: hostingCoverageOverride } : {}),
      }),
    });

    return {
      claimed: true as const,
      fresh,
      freshPaymentCaptured,
      additionalCancellation,
      creditRestoredCents,
      clearingCoverage,
      raisesClearingNote,
      partPaymentReviewTaskRaised,
      // #3809: the tiered credit's frozen figures, for a later review's netting (`INV-PAY-113`).
      creditLedger: tiered ? { ...creditKept, policyKeptCents: creditKept.policyKeptCents ?? 0, keptBeyondPolicyCents: creditKept.keptCents - (creditKept.policyKeptCents ?? 0), appliedCreditCents: appliedAtCancelCents, creditRestoredCents, appliedCreditBaseCents: tiered.appliedCreditBaseCents } : null,
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  // Loser contract (mirrors the paid single-flight path, #1160): a
  // concurrent capture / cancel that transitioned the row gets a real 409,
  // never a false 200. A capture win routes the retry into the paid path.
  if (!claim.claimed) {
    if ("blockedByAppliedCreditDeallocation" in claim) {
      return {
        status: 409,
        error:
          "Applied credit is still being reconciled with Xero; retry cancellation after it completes",
      };
    }
    if ("paymentJustRecorded" in claim) {
      return { status: 409, error: CANCEL_PAYMENT_JUST_RECORDED_MESSAGE };
    }
    return {
      status: 409,
      error: "This booking is already being cancelled or has been cancelled",
    };
  }

  return finishUncapturedPaidCancellation({ ctx, plan, claim });
}

/** What the never-captured claim froze under its locks for the work after commit. */
type UncapturedPaidCancellationClaim = {
  claimed: true;
  fresh: CancellationContext["booking"];
  freshPaymentCaptured: boolean;
  additionalCancellation: Awaited<ReturnType<typeof failOutstandingAdditionalAskUnderRowLock>>;
  creditRestoredCents: number;
  clearingCoverage: InvoiceClearingCoverage;
  raisesClearingNote: boolean;
  partPaymentReviewTaskRaised: boolean;
  creditLedger: CancellationLedgerSnapshot | null;
};

/** After the never-captured claim committed: Stripe, Xero clearing note, audit, event, email and waitlist. Winners only. */
async function finishUncapturedPaidCancellation(
  { ctx, plan, claim }: { ctx: CancellationContext; plan: PaidCancellationPlan; claim: UncapturedPaidCancellationClaim },
): Promise<CancelBookingResponse> {
  const { bookingId, sessionUserId, ipAddress, format, notifyMember, notifyAuditFields } = ctx;
  const { manualPartPayment } = plan;
  const {
    fresh,
    freshPaymentCaptured,
    additionalCancellation,
    creditRestoredCents,
    clearingCoverage,
    raisesClearingNote,
    partPaymentReviewTaskRaised,
    creditLedger,
  } = claim;
  // #4316: an ask the outer read missed is cancelled at Stripe now; the
  // queued row is the guarantee.
  if (additionalCancellation && fresh.payment) {
    await cancelSupersededAdditionalIntentsNow({ format, bookingId, paymentId: fresh.payment.id, queued: [additionalCancellation] });
  }

  if (creditRestoredCents > 0) {
    logger.info(
      { bookingId, creditRestoredCents },
      "Restored previously applied credit on never-captured cancellation"
    );
  }

  // Clear the outstanding balance on an unpaid issued invoice. The true
  // amount owed is the current finalPrice plus any billed change fee: a
  // prior reduction issues a modification credit note against the primary
  // invoice but never reissues it, so the invoice's outstanding balance is
  // originalTotal minus those credit notes = finalPrice. Reading
  // `amountCents - refundedAmountCents` instead over-credits during the
  // window before async Xero reconciliation folds the modification credit
  // note into refundedAmountCents (the mirror stays at the original total),
  // issuing a clearing credit note larger than the invoice (#1015). The old
  // `Math.max` only ever picked that stale term in exactly that leak window;
  // for price increases (billed via a separate supplementary invoice) and
  // for unchanged bookings finalPrice already equals the true outstanding.
  // #1473: that reasoning only holds for a NEVER-captured payment. For
  // captured money, finalPrice+changeFee is not the invoice's open balance:
  // normally the invoice is settled Xero-side, and in the one window where
  // it is not (the capture's Xero payment-record op failed and is retrying)
  // a clearing note would close the invoice underneath that retry and
  // permanently poison it — recording the payment then fails against a
  // zeroed invoice. Enqueue nothing; the op retry stack owns the recording,
  // and the operator repair pass owns anything else.
  // #1547 (verified): the booking invoice is issued at the FULL
  // finalPriceCents (guest line items + promo adjustment line — see
  // createXeroInvoiceForBooking / buildInvoiceLineItems in
  // src/lib/xero-booking-invoices.ts), NEVER at the credit-reduced
  // effectivePriceCents, so finalPrice + changeFee matches the invoice's
  // nominal outstanding. The only reduction needed is any credit-note
  // allocations already applied to the invoice in Xero, mirrored locally as
  // BOOKING_APPLIED rows carrying xeroCreditNoteId (see
  // src/lib/xero-inbound/credit-note-repairs.ts). Subtract exactly those
  // (floored at 0) so the clearing note never over-allocates the invoice.
  const xeroClearingAmountCents =
    raisesClearingNote && fresh.payment
      ? unpaidInvoiceClearingAmountCents({
          finalPriceCents: fresh.finalPriceCents,
          changeFeeCents: fresh.payment.changeFeeCents,
          ...clearingCoverage,
        })
      : 0;

  if (fresh.payment?.id && xeroClearingAmountCents > 0) {
    try {
      const queuedCreditNote = await enqueueXeroModificationCreditNoteOperation(
        {
          bookingId,
          refundAmountCents: xeroClearingAmountCents,
          // #3535 (`INV-PAY-017`): nobody paid this invoice, so the note
          // says it was cleared, never that a card refund was made.
          clearsUnpaidInvoice: true,
        },
        {
          createdByMemberId: sessionUserId,
        }
      );

      if (queuedCreditNote.queueOperationId && (await isXeroConnected())) {
        void kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch((xeroErr) => {
          logger.error(
            { err: xeroErr, bookingId, paymentId: fresh.payment?.id },
            "Failed to kick Xero invoice-clearing credit note outbox worker"
          );
        });
      }
    } catch (xeroErr) {
      logger.error(
        {
          err: xeroErr,
          bookingId,
          paymentId: fresh.payment.id,
          xeroClearingAmountCents,
        },
        "Failed to queue Xero invoice-clearing credit note for cancelled unpaid booking"
      );
    }
  }

  logBookingCancellationAudit({
    booking: fresh,
    bookingId,
    sessionUserId,
    details: freshPaymentCaptured
      ? "Confirmed booking cancelled; previously captured payment keeps its refund history (status preserved, no Xero clearing note queued)"
      : xeroClearingAmountCents > 0
        ? `Confirmed booking cancelled before payment capture; queued Xero credit note for ${formatCents(xeroClearingAmountCents, format)} to clear the outstanding invoice`
        : "Confirmed booking cancelled, no payment to refund",
    ipAddress,
    metadata: {
      paymentTaken: freshPaymentCaptured,
      capturedPaymentStatusPreserved: freshPaymentCaptured,
      xeroClearingAmountCents,
      ...clearingCoverage,
      queuedXeroClearingCreditNote: xeroClearingAmountCents > 0,
      partPaymentReviewTaskRaised,
      creditRestoredCents,
      ...notifyAuditFields,
    },
  });

  await recordBookingEvent({
    bookingId,
    type: BookingEventType.CANCELLED,
    actorMemberId: sessionUserId,
    reason: appendReturnedCreditSentence(
      freshPaymentCaptured
        ? "Cancelled. The previously captured payment keeps its refund history; this cancellation issued no additional refund."
        : manualPartPayment
          ? "Cancelled as unpaid. A payment recorded against the invoice is left for the treasurer to settle by hand."
          : "Cancelled before payment was captured. Nothing was charged.",
      creditRestoredCents,
      format,
    ),
    // A ledger figure only, never a refund decision (`isPaidCancellationDecisionSnapshot`).
    ...(creditLedger ? { snapshot: { ledger: creditLedger } } : {}),
  });
  if (manualPartPayment) await alertManualPartPaymentCancel(fresh, manualPartPayment, format);

  if (notifyMember) {
    sendBookingCancelledEmail(
      { bookingId: fresh.id, recipientMemberId: bookingOwner(fresh).memberId },
      bookingOwner(fresh).member.email,
      bookingOwner(fresh).member.firstName,
      fresh.checkIn,
      fresh.checkOut,
      0,
      format,
      "card",
      creditRestoredCents,
      fresh.lodgeId
    ).catch((err) => logger.error({ err, bookingId }, "Failed to send cancellation email"));
  }

  // Trigger waitlist processing for freed dates
  processWaitlistForDates({ checkIn: fresh.checkIn, checkOut: fresh.checkOut, lodgeId: fresh.lodgeId }, format)
    .catch((err) => logger.error({ err, bookingId }, "Failed to process waitlist after confirmed cancellation"));

  return {
    status: 200,
    data: {
      success: true,
      refundAmountCents: 0,
      refundPercentage: 0,
      refundMethod: "card",
      creditRestoredCents: creditRestoredCents || undefined,
      message: freshPaymentCaptured
        ? "Booking cancelled. The payment's existing refund history is unchanged; no additional refund was issued."
        : xeroClearingAmountCents > 0
          ? "Booking cancelled. Any outstanding Xero invoice balance is being cleared."
          : "Booking cancelled. No refund applicable.",
    },
  };
}

/** The under-lock booking row the paid claim works from; its payment is re-read under the row lock. */
type PaidCancellationBooking = Omit<CancellationContext["booking"], "payment">;

/** What a won paid claim froze under its locks. Everything after commit reads only this and the context. */
type PaidCancellationClaim = Pick<
  PaidCancellationFinalRefund,
  "refundAmountCents" | "refundPercentage" | "organiserChildDebtId" | "groupCancellationDebt"
> & PaidCancellationRouteWrites & {
  claimed: true;
  fresh: PaidCancellationBooking & { payment: Payment };
  payment: Payment;
  creditRestoredCents: number;
  refundableBaseCents: number;
  days: number;
  shouldFailAdditionalPayment: boolean;
  cardRefundPlan: RefundAllocationSlice[] | null;
  plannedCardRefundCents: number;
  cardShortfall: CancelCardShortfall | null;
  clearingOperationId: string | null;
  branch: PaidCancellationBranch;
  disputes: HoldingDispute[];
};

/** A paid claim that moved nothing: lost the race, or refused because it would refund (#5005). */
type PaidCancellationLostClaim = { claimed: false; refundRefused?: true };

// ── PAID PATH: single-flight claim-first (#1160) ──────────────────
//
// Phase 1 (tx1) is a DB-only critical section under the global booking
// advisory lock. It re-reads the booking under the lock, freezes the refund
// plan from that locked read, flips status to CANCELLED, and — atomically
// with that flip — writes the refund-allocation + credit ledger entries
// (credit path) or the refund-recovery operation with its frozen allocation
// plan (card path, F2 #1349). NO Stripe/Xero calls happen inside tx1.
//
// The atomic status flip is the single-flight CLAIM and the only
// idempotency guarantee this path needs. The credit writers
// (restoreCreditFromBooking / applyLocalRefundAllocation /
// createCancellationCredit) run exactly once per successful claim; a retry
// or a concurrent cancel re-reads a non-cancellable/non-paid booking here
// (or trips the pre-existing status-400 guard above) and returns 409 without
// moving any money. That is why we deliberately do NOT add
// description-string idempotency guards to the credit writers: restore and
// cancellation-credit both legitimately write
// CANCELLATION_REFUND/sourceBookingId for one booking, so no
// (sourceBookingId,type) unique key is possible, and a description match
// would be fragile in money code.
//
// #1547: restoreCreditFromBooking is NOT paid-path-only anymore. Every cancel
// branch now restores applied credit inside its own lock(1) claim — this paid
// path at the cancellation tier (#1164/D7), and the never-captured / PENDING /
// no-payment branches above at 100% (nothing was captured). Each claim's
// atomic status flip is that branch's exactly-once guarantee for the
// (guardless) restore writer.
async function claimPaidCancellation(
  { ctx, plan }: { ctx: CancellationContext; plan: PaidCancellationPlan },
): Promise<PaidCancellationClaim | PaidCancellationLostClaim> {
  const {
    yearEndMonth, bookingId, sessionUserId, sessionUserRole, format, hasBookingsEditAccess,
    hostingCoverageOverride, refuseRefund, todayAtClub, journal,
  } = ctx;
  const { partPayment } = plan;
  const claim = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;

    const fresh = await tx.booking.findUnique({
      where: { id: bookingId },
      // #3793: only the payment's id before its row lock; nothing that decides money.
      include: { payment: { select: { id: true } }, member: true,
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      organisation: { select: { name: true, email: true } },
    },
    });

    // Single-flight gate: the race loser / a retry lands here.
    if (
      !fresh ||
      !isCancellableBookingStatus(fresh.status) ||
      !fresh.payment
    ) {
      return { claimed: false as const };
    }
    if (fresh.lodgeId) await acquireLodgeCapacityLock(tx, fresh.lodgeId);
    // #3792 (INV-LOCK-002): the member credit-ledger key third, before the Payment
    // row, the order the inbound credit-note sync takes them in. #3369: no member, no key.
    const paidCreditLedgerMemberId = bookingOwner(fresh).memberId;
    if (paidCreditLedgerMemberId) await lockMemberCreditLedger(paidCreditLedgerMemberId, tx);
    // #3793: #3640's Payment row lock, then the re-read the money comes from: a refund
    // writer takes no advisory lock, so only the id is taken from the read above.
    await lockPaymentForRefundedTotal(tx, fresh.payment.id);
    let lockedPayment = await tx.payment.findUnique({ where: { id: fresh.payment.id } });
    if (!lockedPayment) return { claimed: false as const };
    // #3643: record the part payment Xero showed as captured money and queue
    // the unpaid rest's clearing note, exactly once, before eligibility is
    // re-derived. Anything that moved since the read throws, rolling back.
    let clearingOperationId: string | null = null;
    if (partPayment) {
      const recognised = await recordPartPaymentInClaim(
        tx,
        bookingId,
        lockedPayment.id,
        partPayment,
        sessionUserId,
        journal,
      );
      lockedPayment = recognised.payment;
      clearingOperationId = recognised.clearingOperationId;
    }
    // #1491: the same paid-path eligibility as the outer gate, re-derived
    // under the lock (the outer read is stale by definition here). A
    // genuinely captured PARTIALLY_REFUNDED payment claims; the folded-mirror
    // never-captured shape never reaches this transaction (outer gate), and
    // if racing writes degrade the payment between the reads, refusing the
    // claim (409) is the safe outcome.
    const freshPaidPathEligible = await paymentEligibleForPaidCancelPath(
      { ...fresh, payment: lockedPayment },
      tx
    );
    if (!freshPaidPathEligible) {
      // #3643 (D7): never commit a recorded receipt on a refused claim.
      if (partPayment) throw new PartPaymentChangedError();
      return { claimed: false as const };
    }
    const payment = lockedPayment;
    const { organiserCard, disputeHold, disputed, disposition, organiserByHand, refundMethod } =
      await readPaidCancellationDisposition({ tx, fresh, payment, requestedRefundMethod: ctx.refundMethod });

    // #1491 (review): materialize any folded (mirror-only) refund into the
    // capture ledger BEFORE executing new refunds. The inbound reconcile
    // folds invoice-applied modification credit notes into the payment
    // mirror's refundedAmountCents without touching transaction rows; the
    // refund writers below end by recomputing the mirror from the ledger sum
    // (reconcilePaymentAggregates), which would silently erase that folded
    // history — and the allocation planners would treat the folded money as
    // still refundable. Attributing the fold to the captured rows (oldest
    // first, capped at each row's headroom) keeps mirror and ledger telling
    // the same story and tightens the planners' caps.
    // The rows' increments are capped at each row's headroom through the shared
    // compare-and-set (#3640): the charge.refunded webhook takes no lock, so a
    // card refund it commits between this read and the write survives. #4119:
    // the walk is shared with the cancel preview, which folds in memory.
    // #4866 (`INV-PAY-150`): live superseded captures, read before the fold; no fold, tier, card slice or credit takes them.
    const supersededHeldBack = await readSupersededCaptureHeldBack(tx, payment.id);
    await foldMirrorRefundIntoLedger(
      payment,
      () => tx.paymentTransaction.findMany({
        where: { paymentId: payment.id, status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] } },
        orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
        select: { id: true, amountCents: true, refundedAmountCents: true },
      }),
      (row, amountCents) => foldIntoTransactionRefundedAmount({ paymentTransactionId: row.id, amountCents, store: tx }), supersededHeldBack.byTransaction,
    );

    const { days, policy, restoreMemberId, appliedCreditCents, organiserExtraState, tieredPayment, money } =
      await freezePaidCancellationMoney({ tx, bookingId, todayAtClub, fresh, payment, organiserCard, organiserByHand, refundMethod, supersededHeldBack });
    const { paidAmountCents, refundableBaseCents } = money;
    if (refuseRefund && (money.refundAmountCents > 0 || money.creditToRestoreCents > 0)) throw new CancelRefundRefusedError();

    // Idempotent-by-claim credit restore: only reached once per claim. The
    // applied-credit slice is now tiered by the SAME card tier as the card
    // slice (#1164 / D7) rather than restored at 100%. Tier off the mirror
    // payment.creditAppliedCents (NOT the ledger sum) so the actual restore
    // matches the preview input; restoreCreditFromBooking caps the override at
    // the ledger sum in the SAFE (never over-restore) direction.
    let creditRestoredCents = 0;
    if (tieredPayment.creditAppliedCents > 0) {
      // #3369: see above -- no member, no ledger, nothing to restore.
      creditRestoredCents = restoreMemberId
        ? await restoreCreditFromBooking(
            restoreMemberId,
            bookingId,
            tx,
            money.creditToRestoreCents, undefined, journal,
          )
        : 0;
    }
    const keptAfterRestoreCents = keptAfterCreditRestore({ bookingId, money, appliedCreditCents, creditRestoredCents });
    const shouldFailAdditionalPayment =
      hasOutstandingAdditionalPaymentIntent(payment);

    // CLAIM: the atomic single-flight commit.
    await tx.booking.update({
      where: { id: bookingId },
      data: {
        status: "CANCELLED",
        ...RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
        ...RELEASE_WHOLE_LODGE_HOLD_UPDATE,
      },
    });

    // Fail the additional-payment DB state in-tx; the Stripe cancellation of
    // the additional intent is external and runs best-effort in Phase 2.
    // F1 (#1350): a durable CANCEL_PAYMENT_INTENT recovery operation is
    // persisted ATOMICALLY with the claim. The Phase-2 Stripe cancel of this
    // intent is best-effort only, so without this row a member confirming the
    // additional payment in a stale tab as/after the cancel commits was charged
    // for a CANCELLED booking with no refund and no alert. With the row, the
    // recovery cron cancels the intent (or, if Stripe already captured, hands
    // it off to a full refund), and the payment_intent.succeeded webhook's
    // superseded-intent hook routes a racing capture straight to refund
    // recovery. #4316: the one routine, shared with the edit doors' minter,
    // which retires an intent it wrote after this claim read the mirror.
    if (shouldFailAdditionalPayment) {
      await failOutstandingAdditionalAskInClaim(tx, { bookingId, payment });
    }

    await reconcileCancelledBookingBedAllocations(fresh, tx);
    await cleanupPromoRedemption(tx, bookingId);

    const { organiserChildDebtId, groupCancellationDebt, retainedAmountCents, refundAmountCents, refundPercentage, ledgerKeptCents } =
      await finalisePaidCancellationRefund({ tx, bookingId, payment, organiserCard, money, appliedCreditCents, creditRestoredCents, keptAfterRestoreCents });
    const branch = paidCancellationBranch({
      manualDisposition: disposition.manualDisposition,
      refundMethod,
      refundAmountCents,
    });
    const { manualRefundTaskId, cancellationCreditId, organiserName } = await writePaidCancellationRoute({
      tx, journal, bookingId, sessionUserId, fresh, payment, branch, refundMethod, refundAmountCents, refundableBaseCents, refundPercentage,
      days, policy, organiserByHand, organiserExtraState, disputed, disputeHold, supersededHeldBack,
    });

    // Card-path refund debt, ATOMIC with the claim (F2, #1349): persist the
    // recovery operation — with the refund allocation frozen from this locked
    // read — BEFORE any external call, mirroring group-cancel's
    // persist-the-plan-first pattern. A process death anywhere between this
    // commit and the Stripe refund (a window that includes the Phase-2
    // best-effort Stripe cancel of any additional intent, i.e. a network
    // call) now leaves a PENDING operation the recovery cron replays instead
    // of a silently lost refund; a re-invoked cancel 409s by design and could
    // never re-drive it. The frozen plan makes inline-vs-cron replay
    // exactly-once by construction: both execute the identical slices, so
    // they mint identical `booking_cancel_refund_<bookingId>_<txn>_<amount>`
    // Stripe keys, Stripe answers repeats with the original refunds, and the
    // ledger dedupes on refund id.
    let cardRefundPlan: RefundAllocationSlice[] | null = null;
    let plannedCardRefundCents = 0;
    let cardShortfall: CancelCardShortfall | null = null;
    if (refundMethod === "card" && refundAmountCents > 0 && !organiserCard) {
      // ALP-1033 (`INV-PAY-150`): the plan leaves alone a live superseded capture (#4866, the reading the money above
      // was sized on) and the cash open card refund rows still owe, charge by charge, read after the fold moved the charges' refunded totals.
      const heldBackByTransaction = (await readCardPlanHeldBack(tx, payment.id, supersededHeldBack)).byTransaction;
      const { slices, plannedAmountCents } = await planStripeRefundAllocation({ paymentId: payment.id, amountCents: refundAmountCents, store: tx, heldBackByTransaction });
      cardRefundPlan = slices;
      plannedCardRefundCents = plannedAmountCents;
      if (plannedCardRefundCents > 0) {
        await enqueueBookingCancellationRefundRecovery({
          bookingId,
          paymentId: payment.id,
          amountCents: plannedCardRefundCents,
          allocationPlan: slices,
          store: tx,
        });
      }
      // #4097 (`INV-PAY-129`): what the plan cannot carry is recorded with the claim, card branch only.
      if (cancelRaisesCardShortfall({ branch, organiserCard: organiserCard !== null })) {
        cardShortfall = await raiseCancelCardShortfallHandBack(tx, { bookingId, paymentId: payment.id, refundAmountCents, plannedCardRefundCents, format, journal, actorMemberId: sessionUserId });
      }
    }

    // #3611: the stay is taken back and what the policy keeps posts as one
    // CANCELLATION_FEE, from the figures frozen above — under the lock(1) this
    // claim took first, in this transaction (design §5.1).
    await postCancellationLedgerLines({
      store: tx,
      journal,
      bookingId,
      lodgeId: fresh.lodgeId,
      keptCents: ledgerKeptCents,
      policyKeptCents: money.policyKeptCents,
      site: "booking-cancel:paid",
    });
    // #4516 (M4c): R05, the card refund the frozen plan above owes, moved to its own obligation beside R04, under
    // the Payment row this claim holds; its sender reserves each slice against it before Stripe is asked.
    if (cardRefundPlan && plannedCardRefundCents > 0) {
      await postRefundObligation(tx, journal, { bookingId, scope: "cancellation", id: bookingId, amountCents: plannedCardRefundCents,
        origin: "APP", actorMemberId: sessionUserId, debtorRead: "booking-row" });
    }

    // #2576 §6. Cancellation is the first change class the owner names, and it
    // is the one that removes attendance outright: cancelling the booking a
    // qualifying adult member is staying on can leave ANOTHER booking on the same
    // account without cover for the exact nights its non-member guests are there.
    // Reconciling inside the claim transaction is what makes the refusal real —
    // the throw rolls the cancellation back, so a member cannot strand their own
    // other booking, while an officer's cancellation is allowed and escalated to
    // an urgent compliance incident instead (§7, §8). Also clears this booking's
    // own hosting review, since a cancelled stay has no hazard.
    await reconcileAdultMemberHostingReviewWithSiblings(bookingId, tx, { yearEndMonth,
      ...hostingCoverageActorOptions({
        // #3232: a cancellation removes a stay rather than moving it, so the
        // dependent fan-out has no second window to look at.
        vacatedRange: null,
        actorRole: sessionUserRole,
        hasBookingsEditAccess,
        actorMemberId: sessionUserId,
        ...(hostingCoverageOverride ? { override: hostingCoverageOverride } : {}),
      }),
    });

    // #3639: the CANCELLED event and its policy snapshot commit WITH the claim.
    // The snapshot is the decision record the Stripe webhook reads before it
    // refunds a late notice (`INV-PAY-106`); written after commit, a notice
    // landing in the gap — or after a failed write — found no decision and
    // refunded money a 0%-tier cancel had kept. See `writePaidCancellationEvent`.
    await writePaidCancellationEvent(tx, {
      bookingId,
      actorMemberId: sessionUserId,
      branch,
      days,
      refundPercentage,
      refundAmountCents, paidAmountCents,
      tier: { refundMethod, refundableBaseCents }, // #3835: what the tier ran on
      ...(cardShortfall ? { cardShortfall: { cardCents: cardShortfall.cardCents, bankCents: cardShortfall.bank?.cents ?? 0, checkCents: cardShortfall.check?.cents ?? 0 } } : {}),
      changeFeeCents: payment.changeFeeCents,
      retainedAmountCents,
      ledger: {
        keptCents: ledgerKeptCents,
        policyKeptCents: money.policyKeptCents,
        keptBeyondPolicyCents: ledgerKeptCents - money.policyKeptCents,
        appliedCreditCents,
        creditRestoredCents,
        appliedCreditBaseCents: money.appliedCreditBaseCents,
      },
    });

    return {
      claimed: true as const,
      fresh: { ...fresh, payment }, // #3793: the audit records the locked re-read
      payment,
      creditRestoredCents,
      refundAmountCents,
      refundPercentage,
      refundableBaseCents,
      days,
      shouldFailAdditionalPayment,
      cardRefundPlan,
      plannedCardRefundCents,
      cardShortfall,
      manualRefundTaskId, cancellationCreditId,
      organiserName,
      clearingOperationId,
      branch,
      disputes: disputed ? disputeHold.disputes : [],
      organiserChildDebtId,
      groupCancellationDebt,
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET).catch((err: unknown) => {
    if (err instanceof PartPaymentChangedError) return { claimed: false as const };
    if (err instanceof CancelRefundRefusedError) return { claimed: false as const, refundRefused: true as const };
    throw err;
  });
  return claim;
}

type PaidCancellationDisposition = {
  organiserCard: Awaited<ReturnType<typeof organiserChildCancelBasis>> | null;
  disputeHold: CaptureDisputeHold;
  disputed: boolean;
  disposition: ReturnType<typeof cancelRefundDisposition>;
  organiserByHand: boolean;
  refundMethod: CancelRefundMethod;
};

// #1491 (review): a captured Internet Banking payment has no Stripe intent
// to refund — "card" would plan zero Stripe slices yet still record a
// REFUNDED event, email "refund processed", and book a Xero cash-refund
// credit note for money that never moved. Bank-transfer money always
// refunds as account credit, so the method is coerced BEFORE the tier is
// computed (credit and card tiers can differ) and everything downstream —
// policy math, branches, events, emails, audit — sees one consistent
// method. The cancel-preview surface returns both methods' figures, so
// preview parity holds. Decided in `cancel-refund-method.ts`; applied in the
// claim, off the payment re-read under its row lock (#3793).
async function readPaidCancellationDisposition(
  { tx, fresh, payment, requestedRefundMethod }: {
    tx: Prisma.TransactionClient; fresh: PaidCancellationBooking; payment: Payment; requestedRefundMethod: CancelRefundMethod;
  },
): Promise<PaidCancellationDisposition> {
  // #3653 (`INV-PAY-114`): a joiner cancelling a booking the group organiser
  // paid for by card. Its refund goes back to the ORGANISER's card, out of
  // the combined payment, with no account-credit option; the policy tiers
  // what remains after refunds already made AND owed.
  const organiserCard = paidByOrganiserCard({ ...fresh, payment })
    ? await organiserChildCancelBasis(tx, fresh, payment)
    : null;
  // #3949 (owner decision, 22 Oct 2026): one the organiser paid for by Internet Banking is refunded to the organiser
  // by bank transfer - a hand-back task (the manual branch), tiered as every refund to the organiser is. The method
  // and disposition come from their one home, shared with the preview (`cancelRefundDisposition`).
  // #4911 (`INV-PAY-154`): an OPEN or LOST dispute on any of its captures, read under the claim's locks - a capture
  // the bank has taken back is handed to the treasurer, never refunded to the card or held as credit.
  const disputeHold = await paymentDisputedCaptureCents(tx, payment);
  const disputed = disputeHold.cents > 0;
  const disposition = cancelRefundDisposition({ paymentSource: payment.source, organiserCard: organiserCard !== null,
    organiserByBank: paidByOrganiserInternetBanking({ ...fresh, payment }), manuallyMarkedPaid: Boolean(payment.manuallyMarkedPaidAt), disputed, requested: requestedRefundMethod });
  const organiserByHand = disposition.forced === "organiser_by_hand";
  return { organiserCard, disputeHold, disputed, disposition, organiserByHand, refundMethod: disposition.refundMethod };
}

type PaidCancellationFrozenMoney = {
  days: number;
  policy: Awaited<ReturnType<typeof loadCancellationPolicy>>;
  restoreMemberId: string | null;
  appliedCreditCents: number;
  organiserExtraState: OrganiserExtraState | null;
  tieredPayment: Payment;
  money: PaidCancellationMoney;
};

/** The refund plan frozen from the claim's locked reads. Reads only: the claim owns every write. */
async function freezePaidCancellationMoney(
  { tx, bookingId, todayAtClub, fresh, payment, organiserCard, organiserByHand, refundMethod, supersededHeldBack }: {
    tx: Prisma.TransactionClient; bookingId: string; todayAtClub: CancellationContext["todayAtClub"];
    fresh: PaidCancellationBooking; payment: Payment; organiserCard: PaidCancellationDisposition["organiserCard"];
    organiserByHand: boolean; refundMethod: CancelRefundMethod;
    supersededHeldBack: Awaited<ReturnType<typeof readSupersededCaptureHeldBack>>;
  },
): Promise<PaidCancellationFrozenMoney> {
  // Freeze the refund plan from the LOCKED read. Change fees (from prior
  // booking modifications) are non-refundable (INV-PAY-018). The refundable
  // base is capped at the booking's current value (#1031): a stale Payment
  // mirror (credit-settled reductions, IB invoices paid at a reduced amount,
  // penalty-window retentions) would otherwise pay out more than the booking
  // is worth. Paid-path twin of the #1015/#1029 unpaid-invoice clearing rule.
  // Computed BEFORE the credit restore so the applied-credit slice can be
  // tiered off the same base/tier as the card slice (#1164 / D7).
  // #3123 — THE REFUND TIER. The club's day, resolved before this
  // transaction opened (`INV-LOCK-004`); it used to be the container's,
  // projected out of `APP_TIME_ZONE`, which tiered every club behind
  // Greenwich one day short of its own published cancellation policy.
  const days = daysUntilDate(fresh.checkIn, todayAtClub);
  const policy = await loadCancellationPolicy(fresh.checkIn, fresh.lodgeId, tx);
  // #3611: refund, restore and what the club keeps, from one call
  // (`paid-cancellation-money.ts`); the figures are the ones this path always
  // computed. The applied rows are read here, under lock(1), for the kept figure.
  const restoreMemberId = bookingOwner(fresh).memberId;
  const appliedCreditCents = await deriveBookingAppliedCreditCents(bookingId, tx);
  // #3836: a mirror the inbound repair clamped to the card amount reads the ledger.
  const organiserExtraState = organiserByHand ? await readOrganiserExtraState(tx, bookingId) : null;
  const tieredPayment = { ...payment, ...(organiserExtraState ? { changeFeeCents: effectiveOrganiserPaidChangeFeeCents(payment.changeFeeCents, organiserExtraState) } : {}), creditAppliedCents: cancelTieredAppliedCreditCents(payment, appliedCreditCents) };
  const money = paidCancellationMoney({
    payment: organiserCard
      ? { ...tieredPayment, refundedAmountCents: organiserCard.committedRefundCents }
      : tieredPayment,
    // #3827 (`INV-PAY-117`): read under lock(1), which every edit that raises
    // such a task also holds, so none can appear before this cancel commits.
    openNonCancellationHandBackCents: (await openNonCancellationHandBackCents(tx, payment.id)) + supersededHeldBack.totalCents, // #4866
    finalPriceCents: fresh.finalPriceCents,
    appliedCreditCents,
    restoresToMemberLedger: restoreMemberId !== null,
    days,
    policy,
    refundMethod,
    capAppliedCredit: await bookingReducedThroughCreditGiveBack(bookingId, tx),
  });
  // #2397 (F8), DECIDED, not accidental. When a cash settlement recorded LESS
  // than the booking's price because the money did not cover an outstanding
  // addition, `payment.amountCents` is the smaller figure, so
  // `refundableBaseCents` above is smaller too. Inside
  // calculateAppliedCreditRestore that shrinks `cardGross`, which raises
  // `feeRemainder` (the tier's fixed fee is charged ONCE per cancellation,
  // card-first), which can reduce the restored credit by up to that fixed
  // fee. That is the intended behaviour on all three counts:
  //
  //  * the card slice must be tiered off what the member ACTUALLY paid — the
  //    club cannot refund a percentage of money it never received;
  //  * the fixed cancellation fee is a fee for cancelling, not a share of
  //    what was handed over, so it must not shrink or vanish because the
  //    member paid less. Letting it fall through to the credit slice is
  //    exactly the "fee once, card-first" rule already in force; and
  //  * the member is not out of pocket overall — they still hold the
  //    uncollected addition, which is strictly larger than the extra fee
  //    absorption (capped at the tier's fixed fee), and the club stops
  //    chasing it on cancellation.
  //
  // The alternative — tiering the credit slice off the booking's PRICE rather
  // than the amount paid — would charge a member who paid in full more
  // cancellation fee than one who underpaid, which is worse.
  return { days, policy, restoreMemberId, appliedCreditCents, organiserExtraState, tieredPayment, money };
}

/** What the ledger records as kept once the restore has run, with the two warnings that say when it differs from the policy's figure. */
function keptAfterCreditRestore(
  { bookingId, money, appliedCreditCents, creditRestoredCents }: {
    bookingId: string; money: PaidCancellationMoney; appliedCreditCents: number; creditRestoredCents: number;
  },
): number {
  // The restore caps itself at the applied rows, which the helper predicted;
  // were they ever to differ, the ledger records what was actually restored.
  let ledgerKeptCents = money.ledgerKeptCents;
  if (creditRestoredCents !== money.creditRestoredCents) {
    logger.warn(
      { bookingId, predicted: money.creditRestoredCents, restored: creditRestoredCents },
      "Booking ledger: a cancellation restored a different amount of credit than predicted; the kept figure follows the restore (#3611)",
    );
    ledgerKeptCents = cancellationKeptCents({
      retainedAmountCents: money.retainedAmountCents,
      appliedCreditCents,
      creditRestoredCents,
    });
  }
  // Review D1: money the policy never tiered (paid above price, applied rows the
  // mirror does not count) lands in the ledger's figure too. Said out loud, and
  // frozen below, so it is never mistaken for a cancellation fee.
  if (ledgerKeptCents !== money.policyKeptCents) {
    logger.warn(
      {
        bookingId,
        ledgerKeptCents,
        policyKeptCents: money.policyKeptCents,
        paidAboveRefundableCents: money.paidAboveRefundableCents,
        appliedCreditBeyondMirrorCents: money.appliedCreditBeyondMirrorCents,
        appliedCreditAboveRefundableCents: money.appliedCreditAboveRefundableCents,
      },
      "Booking ledger: a cancellation keeps money beyond what its policy keeps; the retained line says so (#3611)",
    );
  }
  return ledgerKeptCents;
}

/** The group's own cancellation debt for this joiner, when the group's cancel already owes its refund. */
type GroupCancellationDebt = { amountCents: number; status: string };

type PaidCancellationFinalRefund = {
  organiserChildDebtId: string | null;
  groupCancellationDebt: GroupCancellationDebt | null;
  retainedAmountCents: number;
  refundAmountCents: number;
  refundPercentage: number;
  ledgerKeptCents: number;
};

/** What this cancel finally returns: the policy's answer, or for a joiner the organiser paid for by card, what the organiser child's debt reserved. */
async function finalisePaidCancellationRefund(
  { tx, bookingId, payment, organiserCard, money, appliedCreditCents, creditRestoredCents, keptAfterRestoreCents }: {
    tx: Prisma.TransactionClient; bookingId: string; payment: Payment; organiserCard: PaidCancellationDisposition["organiserCard"];
    money: PaidCancellationMoney; appliedCreditCents: number; creditRestoredCents: number; keptAfterRestoreCents: number;
  },
): Promise<PaidCancellationFinalRefund> {
  const { paidAmountCents, refundableBaseCents } = money;
  let refundAmountCents = money.refundAmountCents;
  let refundPercentage = money.refundPercentage;
  let ledgerKeptCents = keptAfterRestoreCents;
  // #3653: the organiser child's debt, written with the claim, clamped to
  // what the combined payment and the child still hold. Nothing is returned
  // when that payment no longer holds money, and the cancel says so.
  //
  // The debt shares its key with the organiser's own cancellation of the
  // group. A debt already under that key was written by the group's
  // cancellation, which tiered and owes this child's refund; the joiner's
  // cancel landing behind it refunds nothing more of its own (the base above
  // already nets that debt out) and reports the group's refund as the
  // group's.
  let organiserChildDebtId: string | null = null;
  let groupCancellationDebt: GroupCancellationDebt | null = null;
  let retainedAmountCents = money.retainedAmountCents;
  if (organiserCard) {
    const key = organiserCard.settlement
      ? buildOrganiserChildCancellationRefundKey(organiserCard.settlement.id, bookingId)
      : null;
    const groupDebt = organiserCard.settlement
      ? await findGroupCancellationChildDebt(tx, organiserCard.settlement.id, bookingId)
      : null;
    if (groupDebt) {
      groupCancellationDebt = groupDebt;
      refundAmountCents = 0;
    } else if (key && organiserCard.settlement && refundAmountCents > 0) {
      const debt = await reserveOrganiserChildRefund(tx, {
        key,
        settlement: organiserCard.settlement,
        childBookingId: bookingId,
        childPayment: payment,
        amountCents: refundAmountCents,
        overCap: "clamp",
      });
      refundAmountCents = debt?.amountCents ?? 0;
      organiserChildDebtId = debt?.id ?? null;
    } else {
      refundAmountCents = 0;
    }
    // F4 (review of #3870): a clamp, a payment that holds nothing, or the
    // group's debt changes what this cancel returns, so every figure frozen
    // from it - the event's retained and percentage, the ledger's kept - is
    // re-derived from the FINAL amount, never the policy's first answer.
    if (refundAmountCents !== money.refundAmountCents) {
      retainedAmountCents = Math.max(paidAmountCents - refundAmountCents, 0);
      refundPercentage =
        refundableBaseCents > 0
          ? Math.min(100, Math.round((refundAmountCents * 100) / refundableBaseCents))
          : 0;
      ledgerKeptCents = cancellationKeptCents({
        retainedAmountCents,
        appliedCreditCents,
        creditRestoredCents,
      });
    }
  }
  return { organiserChildDebtId, groupCancellationDebt, retainedAmountCents, refundAmountCents, refundPercentage, ledgerKeptCents };
}

type PaidCancellationRouteWrites = { manualRefundTaskId: string | null; cancellationCreditId: string | undefined; organiserName: string | null };

// Credit-path ledger writes, ATOMIC with the claim (fixes hazard #3):
// consumed refundable value and the credit entry commit together with the
// status flip, so a crash can never leave one without the other.
// B5 (#2262): a CASH / off-Xero settlement is handed back by a person, not
// by Stripe and not as account credit. Disposition is keyed on the
// payment's manual PROVENANCE, never on its source — a genuine
// Xero-reconciled internet-banking payment still credits as before.
//
// Deliberately NOT applyLocalRefundAllocation here: the ledger must not
// claim money was returned before it was. The allocation is written when
// the task is COMPLETED. Deliberately NOT createCancellationCredit either:
// minting credit alongside a cash payout is a double refund. The policy
// MATH is unchanged — refundMethod is already coerced to "credit" for an
// internet-banking payment above, which is the owner-decided tier (28 Jul).
async function writePaidCancellationRoute(
  {
    tx, journal, bookingId, sessionUserId, fresh, payment, branch, refundMethod, refundAmountCents, refundableBaseCents, refundPercentage,
    days, policy, organiserByHand, organiserExtraState, disputed, disputeHold, supersededHeldBack,
  }: {
    tx: Prisma.TransactionClient; journal: CancellationContext["journal"]; bookingId: string; sessionUserId: string;
    fresh: PaidCancellationBooking; payment: Payment; branch: PaidCancellationBranch; refundMethod: CancelRefundMethod;
    refundAmountCents: number; refundableBaseCents: number; refundPercentage: number;
    days: number; policy: PaidCancellationFrozenMoney["policy"]; organiserByHand: boolean; organiserExtraState: OrganiserExtraState | null;
    disputed: boolean; disputeHold: CaptureDisputeHold; supersededHeldBack: Awaited<ReturnType<typeof readSupersededCaptureHeldBack>>;
  },
): Promise<PaidCancellationRouteWrites> {
  let manualRefundTaskId: string | null = null;
  let cancellationCreditId: string | undefined;
  // #3949 review round 4: the organiser it is repaid to, named in the task's reason and the admins' alert.
  const organiserName = branch === "manual" && organiserByHand && fresh.parentBookingId
    ? bookingOwnerName(await tx.booking.findUniqueOrThrow({ where: { id: fresh.parentBookingId }, select: BOOKING_OWNER_NAME_SELECT })) : null;
  if (organiserExtraState && organiserExtraState.invoices.length > 0) {
    // N1: the tier's fee for this refund method, frozen with the plan for cash that races its waivers.
    const tier = getRefundTier(days, policy);
    await reserveOrganiserExtraCancellation(tx, { bookingId, scopeId: `cancel:${bookingId}`, refundAmountCents, refundBasisCents: refundableBaseCents, refundPercentage,
      fixedFeeCents: refundMethod === "credit" ? tier.creditFixedFeeCents : tier.fixedFeeCents, createdByMemberId: sessionUserId });
  }
  if (branch === "manual") {
    const task = await tx.manualRefundTask.create({
      data: {
        bookingId,
        paymentId: payment.id,
        amountCents: refundAmountCents,
        // #2797: the typed reason replaces reason-string sniffing; the cash/off-Xero cancellation hand-back (B5, #2262).
        // `raisedAmountCents` mirrors the amount it was raised with. Only the reopen-for-less claim (ALP-907, `reopenInTransaction`) writes it later, lowering it and `amountCents` by the same cents (schema comment).
        // #5290: and whether the booking had no card to refund, fixed here for the close's bank refund line.
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        raisedAmountCents: refundAmountCents, reviewContext: await bookingNoCardRefundAtRaiseContext(tx, bookingId),
        reason: (disputed && !organiserByHand
          ? disputedCancellationHandBackReason({ bookingId, refundPercentage, disputes: disputeHold.disputes })
          : cancellationHandBackReason({ bookingId, refundPercentage, payee: organiserByHand ? "organiser" : "member", organiserName })).slice(0, MANUAL_REFUND_TASK_REASON_MAX),
      },
      select: { id: true },
    });
    manualRefundTaskId = task.id;
    if (organiserExtraState && organiserExtraState.invoices.length > 0) await bindOrganiserExtraRefundToHandBack(tx, { bookingId, handBackTaskId: task.id, scopeId: `cancel:${bookingId}` });
    // #4516 (M4d): the hand-back's refund debt, beside the task, under this claim's lock(1).
    await postHandBackObligation(tx, journal, { bookingId, taskId: task.id, amountCents: refundAmountCents, origin: "APP", actorMemberId: sessionUserId, debtorRead: "booking-row" });
  } else if (branch === "credit") {
    await applyLocalRefundAllocation({ paymentId: payment.id, amountCents: refundAmountCents, store: tx, heldBackByTransaction: supersededHeldBack.byTransaction }); // #4866
    // #3369: a refund AS CREDIT credits a member's account, and an
    // organisation has none. The officer refunds a school by the money path
    // instead; this branch is unreachable for one, and saying so beats
    // minting a credit note against nobody.
    const creditRecipientMemberId = bookingOwner(fresh).memberId;
    if (!creditRecipientMemberId) {
      throw new Error(
        "A booking owned by an organisation cannot be refunded as member credit (#3369).",
      );
    }
    // #4685: the credit's id rides the account-credit note's row, whose stamp writes it by id.
    cancellationCreditId = await createCancellationCredit(tx, creditRecipientMemberId, refundAmountCents, bookingId, undefined, journal);
  }
  return { manualRefundTaskId, cancellationCreditId, organiserName };
}

/** After the paid claim committed, whatever the route: the shortfall alert, the clearing-note kick and the additional intent's cancel. Winners only. */
async function runPaidCancellationAfterCommit({ ctx, claim }: { ctx: CancellationContext; claim: PaidCancellationClaim }): Promise<void> {
  const { bookingId, format, notifyMember } = ctx;
  const { fresh, payment, creditRestoredCents, refundAmountCents, refundPercentage, days, shouldFailAdditionalPayment, cardShortfall, clearingOperationId } = claim;
  if (creditRestoredCents > 0) {
    logger.info(
      { bookingId, creditRestoredCents },
      "Restored previously applied credit on cancellation"
    );
  }

  // #4097: the officers first, straight after the commit, whatever follows fails.
  if (cardShortfall) {
    const { firstName, lastName } = bookingOwner(fresh).member;
    alertCancelCardShortfall({ memberName: `${firstName} ${lastName}`, booking: fresh, shortfall: cardShortfall, days, refundPercentage, refundAmountCents, memberEmailed: notifyMember }, format);
  }

  // #3643: the unpaid rest's clearing note was queued in the claim; kick it.
  await kickClearingNoteForUnpaidRest(bookingId, clearingOperationId);

  // ── Phase 2 — external work, AFTER tx1 committed ──────────────────
  // The claim already stands; no failure below may abort it.

  // Additional-payment-intent Stripe cancel (best-effort). The DB state was
  // already flipped to FAILED in tx1; a Stripe cancel failure here is logged,
  // not rethrown (behaviour change vs pre-#1160, which re-threw and aborted
  // the whole cancel). Durability no longer rests on this call: tx1 persisted
  // a CANCEL_PAYMENT_INTENT recovery operation (F1, #1350), so a failure here
  // is retried by the recovery cron, and a capture that wins the race is
  // handed off to a full refund by the cron or the webhook's
  // superseded-intent hook.
  if (shouldFailAdditionalPayment) {
    try {
      await cancelOutstandingPaymentIntents({
        primaryPaymentIntentId: null,
        additionalPaymentIntentId: payment.additionalPaymentIntentId,
        cancelPrimary: false,
        cancelAdditional: true,
      });
    } catch (err) {
      logger.error(
        {
          err,
          bookingId,
          additionalPaymentIntentId: payment.additionalPaymentIntentId,
        },
        "Failed to cancel additional payment intent after cancellation claim committed"
      );
    }
  }
}

// ── B5 (#2262) manual branch: a cash / off-Xero settlement handed back ──
// The durable ManualRefundTask committed in tx1. Nothing here touches Xero
// (this feature never does), nothing mints member credit, and no Stripe
// refund is planned — a cash settlement has no card slice to plan against.
function settleManual({ ctx, claim }: { ctx: CancellationContext; claim: PaidCancellationClaim }): CancelBookingResponse {
  const { bookingId, sessionUserId, ipAddress, format, notifyMember, notifyAuditFields } = ctx;
  const { fresh, payment, creditRestoredCents, refundAmountCents, refundPercentage, refundableBaseCents, days, manualRefundTaskId, organiserName, disputes } = claim;
  // #3949 (owner decision, 22 Oct 2026): a joiner's place the organiser paid for by Internet Banking - the hand-back is the organiser's.
  const toOrganiser = paidByOrganiserInternetBanking({ ...fresh, payment });
  // #4911 (`INV-PAY-154`): handed to the treasurer because the cardholder disputes the card payment.
  const disputed = disputes.length > 0 && !toOrganiser;
  const disputeIds = disputes.map((dispute) => dispute.stripeDisputeId);

  logBookingCancellationAudit({
    booking: fresh,
    bookingId,
    sessionUserId,
    details: disputed
      ? `Card payment disputed (${disputeIds.join(", ")}): no card refund or account credit; manual refund task for ${refundPercentage}% = ${formatCents(refundAmountCents, format)} handed to the treasurer`
      : payment.changeFeeCents > 0
        ? `Manual refund task for ${refundPercentage}% of ${formatCents(refundableBaseCents, format)} (excluding ${formatCents(payment.changeFeeCents, format)} change fee) = ${formatCents(refundAmountCents, format)}`
        : `Manual refund task for ${refundPercentage}% = ${formatCents(refundAmountCents, format)}`,
    ipAddress,
    metadata: {
      refundMethod: "manual",
      ...(toOrganiser ? { refundTo: "organiser" } : {}),
      ...(disputed ? { stripeDisputeIds: disputeIds } : {}),
      refundAmountCents,
      refundPercentage,
      refundableBaseCents,
      changeFeeCents: payment.changeFeeCents,
      creditRestoredCents,
      manualRefundTaskId,
      ...notifyAuditFields,
    },
  });

  // Deliberately NO BookingEventType.REFUNDED here: nothing has been refunded
  // yet. That event is written when the hand-back task is COMPLETED, which is
  // also when the ledger allocation is applied.

  if (notifyMember) {
    sendBookingCancelledEmail(
      { bookingId: fresh.id, recipientMemberId: bookingOwner(fresh).memberId },
      bookingOwner(fresh).member.email,
      bookingOwner(fresh).member.firstName,
      fresh.checkIn,
      fresh.checkOut,
      refundAmountCents,
      format,
      toOrganiser ? "organiser_by_hand" : disputed ? "disputed" : "manual",
      creditRestoredCents,
      fresh.lodgeId
    ).catch((err) => logger.error({ err, bookingId }, "Failed to send cancellation email"));
  }

  // Admin audience, so exempt from the per-booking "No emails" switch (#2258
  // rule 2): the switch silences the MEMBER, and somebody still has to be
  // told there is cash to hand back. #3949: a joiner's own cancel of a place
  // the organiser paid for by Internet Banking names the organiser it repays
  // in the Organiser row, as #4042's alert does, and the joiner in the reason.
  const joinerName = `${bookingOwner(fresh).member.firstName} ${bookingOwner(fresh).member.lastName}`;
  sendAdminManualRefundTaskAlert({
    memberName: toOrganiser ? organiserName ?? "the group organiser" : joinerName,
    checkIn: fresh.checkIn,
    checkOut: fresh.checkOut,
    refundAmountCents,
    bookingId,
    reason: toOrganiser
      ? `${joinerName} cancelled their own place in the group ${days} day(s) before check-in; ${refundPercentage}% on the card refund tiers goes back to the group organiser by bank transfer.`
      : disputed
        ? `Booking cancelled ${days} day(s) before check-in while its card payment is disputed by the cardholder (Stripe dispute ${disputeIds.join(", ")}). No card refund or account credit was issued: check the dispute in Stripe before refunding any of the ${refundPercentage}% due.`
        : `Cash/manual settlement cancelled ${days} day(s) before check-in (${refundPercentage}% under the policy in effect at the time).`,
    ...(toOrganiser ? { situation: "joiner-cancel-organiser" as const } : disputed ? { situation: "disputed-card-cancellation" as const } : {}),
  }, format).catch((err) =>
    logger.error(
      { err, bookingId, manualRefundTaskId },
      "Failed to alert admins about a manual refund task"
    )
  );

  processWaitlistForDates({ checkIn: fresh.checkIn, checkOut: fresh.checkOut, lodgeId: fresh.lodgeId }, format)
    .catch((err) => logger.error({ err, bookingId }, "Failed to process waitlist after manual-refund cancellation"));

  return {
    status: 200,
    data: {
      success: true,
      refundAmountCents,
      refundPercentage,
      refundMethod: "manual",
      ...(toOrganiser ? { organiserRefund: { method: "organiser_by_hand" as const, amountCents: refundAmountCents } } : {}),
      creditRestoredCents: creditRestoredCents || undefined,
      manualRefundTaskId: manualRefundTaskId ?? undefined,
      ...(disputed ? { refundDisputed: true as const } : {}),
      message: toOrganiser
        ? `Booking cancelled. The group organiser paid for this booking, so the club will refund ${formatCents(refundAmountCents, format)} to the organiser by bank transfer.`
        : disputed
        ? `Booking cancelled. ${disputedRefundSentence(formatCents(refundAmountCents, format))}`
        : `Booking cancelled. This booking was settled in cash, so a manual refund task for ${formatCents(refundAmountCents, format)} has been raised for an admin to pay back by hand.`,
    },
  };
}

// ── Credit branch: ledger writes already happened in tx1 ──────────
async function settleCredit({ ctx, claim }: { ctx: CancellationContext; claim: PaidCancellationClaim }): Promise<CancelBookingResponse> {
  const { bookingId, sessionUserId, ipAddress, format, notifyMember, notifyAuditFields } = ctx;
  const { fresh, payment, creditRestoredCents, refundAmountCents, refundPercentage, refundableBaseCents, cancellationCreditId } = claim;
  const paymentId = payment.id;
  try {
    const queuedCreditNote = await enqueueXeroAccountCreditNoteOperation(
      paymentId,
      refundAmountCents,
      { createdByMemberId: sessionUserId, memberCreditId: cancellationCreditId },
    );

    if (queuedCreditNote.queueOperationId && (await isXeroConnected())) {
      void kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch((xeroErr) => {
        logger.error(
          { err: xeroErr, bookingId, paymentId },
          "Failed to kick Xero account-credit note outbox worker"
        );
      });
    }
  } catch (xeroErr) {
    logger.error(
      { err: xeroErr, bookingId, paymentId },
      "Failed to queue unapplied Xero credit note"
    );
  }

  logBookingCancellationAudit({
    booking: fresh,
    bookingId,
    sessionUserId,
    details: payment.changeFeeCents > 0
      ? `Credit ${refundPercentage}% of ${formatCents(refundableBaseCents, format)} (excluding ${formatCents(payment.changeFeeCents, format)} change fee) = ${formatCents(refundAmountCents, format)} as account credit`
      : `Credit ${refundPercentage}% = ${formatCents(refundAmountCents, format)} as account credit`,
    ipAddress,
    metadata: {
      refundMethod: "credit",
      refundAmountCents,
      refundPercentage,
      refundableBaseCents,
      changeFeeCents: payment.changeFeeCents,
      creditRestoredCents,
      ...notifyAuditFields,
    },
  });

  if (notifyMember) {
    sendBookingCancelledEmail(
      { bookingId: fresh.id, recipientMemberId: bookingOwner(fresh).memberId },
      bookingOwner(fresh).member.email,
      bookingOwner(fresh).member.firstName,
      fresh.checkIn,
      fresh.checkOut,
      refundAmountCents,
      format,
      "credit",
      creditRestoredCents,
      fresh.lodgeId
    ).catch((err) => logger.error({ err, bookingId }, "Failed to send cancellation email"));
  }

  // Trigger waitlist processing for freed dates
  processWaitlistForDates({ checkIn: fresh.checkIn, checkOut: fresh.checkOut, lodgeId: fresh.lodgeId }, format)
    .catch((err) => logger.error({ err, bookingId }, "Failed to process waitlist after credit cancellation"));

  return {
    status: 200,
    data: {
      success: true,
      refundAmountCents,
      refundPercentage,
      refundMethod: "credit",
      creditAmountCents: refundAmountCents,
      creditRestoredCents: creditRestoredCents || undefined,
      message: `Booking cancelled. ${refundPercentage}% credit of ${formatCents(refundAmountCents, format)} added to your account.`,
    },
  };
}

// ── #3653: a joiner's booking the organiser paid for by card ───────
// The debt committed with the claim; its executor makes the refund out of the
// combined payment and records it - refund row, mirror, Xero note, REFUNDED
// event - only once Stripe has answered. A failure leaves it owed for the
// recovery runner, which alerts on exhaustion.
async function settleOrganiserChildCard(
  { ctx, claim, organiserChildDebtId }: { ctx: CancellationContext; claim: PaidCancellationClaim; organiserChildDebtId: string },
): Promise<CancelBookingResponse> {
  const { bookingId, sessionUserId, ipAddress, format, notifyMember, notifyAuditFields } = ctx;
  const { fresh, payment, creditRestoredCents, refundAmountCents, refundPercentage, refundableBaseCents } = claim;
  // #3973: made only once its debt says so; a failed or unclaimed run leaves it on its way.
  const made = await runOrganiserChildRefundDebtNow(organiserChildDebtId, format);
  const organiserRefund = { method: made ? "organiser_card" : "organiser_card_pending", amountCents: refundAmountCents } as const;
  logBookingCancellationAudit({
    booking: fresh,
    bookingId,
    sessionUserId,
    details: `Refund ${refundPercentage}% = ${formatCents(refundAmountCents, format)} to the group organiser's card, who paid for this booking`,
    ipAddress,
    metadata: {
      refundMethod: "card",
      refundTo: "organiser",
      refundAmountCents,
      refundPercentage,
      refundableBaseCents,
      changeFeeCents: payment.changeFeeCents,
      creditRestoredCents,
      ...notifyAuditFields,
    },
  });
  if (notifyMember) {
    sendBookingCancelledEmail(
      { bookingId: fresh.id, recipientMemberId: bookingOwner(fresh).memberId },
      bookingOwner(fresh).member.email,
      bookingOwner(fresh).member.firstName,
      fresh.checkIn,
      fresh.checkOut,
      refundAmountCents,
      format,
      organiserRefund.method, // #3973: the email's wording only; the audit and result still say "card"
      creditRestoredCents,
      fresh.lodgeId
    ).catch((err) => logger.error({ err, bookingId }, "Failed to send cancellation email"));
  }
  processWaitlistForDates({ checkIn: fresh.checkIn, checkOut: fresh.checkOut, lodgeId: fresh.lodgeId }, format)
    .catch((err) => logger.error({ err, bookingId }, "Failed to process waitlist after organiser-card cancellation"));
  return {
    status: 200,
    data: {
      success: true,
      refundAmountCents,
      refundPercentage,
      refundMethod: "card",
      organiserRefund,
      creditRestoredCents: creditRestoredCents || undefined,
      message: `Booking cancelled. The group organiser paid for this booking, so ${formatCents(refundAmountCents, format)} (${refundPercentage}%) is being refunded to the organiser's card.`,
    },
  };
}

// ── Card branch: Stripe refund ────────────────────────────────────
async function settleCard({ ctx, claim }: { ctx: CancellationContext; claim: PaidCancellationClaim }): Promise<CancelBookingResponse> {
  const { bookingId, sessionUserId, ipAddress, format, notifyMember, notifyAuditFields } = ctx;
  const { fresh, payment, creditRestoredCents, refundAmountCents, refundPercentage, refundableBaseCents, cardRefundPlan, plannedCardRefundCents, cardShortfall } = claim;
  const paymentId = payment.id;
  let stripeRefundId: string | undefined;
  // #4084: made only when Stripe's answer says so (`ownCardRefundMade`); a throw, `failed` or `canceled` is on its way.
  // A zero plan (nothing left to refund, e.g. refunded outside the app) calls neither Stripe nor recovery: made, as before.
  let refundMade = !cardRefundPlan || plannedCardRefundCents <= 0;

  // The refund debt was persisted INSIDE the claim transaction (F2, #1349):
  // a recovery operation carrying the frozen per-transaction plan committed
  // atomically with the CANCELLED flip, so nothing below can silently lose
  // the member's refund. Where the plan covers less than the policy-due
  // amount the card refunds what the ledger shows refundable, and the claim
  // raised hand-back tasks for the rest (#4097, `cardShortfall`).
  const shortfallParts = { bankCents: cardShortfall?.bank?.cents ?? 0, checkCents: cardShortfall?.check?.cents ?? 0 };

  if (cardRefundPlan && plannedCardRefundCents > 0) {
    let attempt: RefundAttempt;
    try {
      const refundResult = await refundPaymentTransactions({
        format,
        paymentId,
        amountCents: plannedCardRefundCents,
        allocation: cardRefundPlan,
        // #1494: shared with the recovery cron's replay so the two send a
        // byte-identical request body under the same
        // `booking_cancel_refund_<bookingId>` idempotency key. The metadata
        // deliberately no longer carries refundPercentage — a per-cancellation
        // value the cron cannot reconstruct from the persisted operation,
        // which is what made a lost-recording replay diverge and hit Stripe's
        // idempotency_error. refundPercentage still drives the audit/event/
        // email narrative below; it just no longer rides in the Stripe body.
        metadata: buildBookingCancellationRefundMetadata(bookingId),
        idempotencyKeyPrefix: bookingCancelRefundStripeKeyPrefix(bookingId),
        obligation: { scope: "cancellation", id: bookingId }, // #4516: the R05 the claim posted
      });
      stripeRefundId = refundResult.refunds[0]?.refundId;
      refundMade = ownCardRefundMade(refundResult.refunds);
      attempt = refundResult;
    } catch (err) {
      // The claim already committed and the recovery operation already
      // exists with the frozen plan, so there is nothing to enqueue here
      // (pre-#1349 this catch was the ONLY place the debt was recorded —
      // and its own failure was swallowed). A partial success has recorded
      // its completed slices; the cron replays the SAME plan and keys, so
      // completed slices are replayed by Stripe, not repeated, and only the
      // remainder moves money. Do NOT rethrow.
      attempt = { error: err };
    }
    // ALP-1006 (`INV-SSOT`): the one settle every pre-persisted door shares.
    // Every slice made closes the row on the plan sent (#4144), each slice
    // marked with its refund, and its REFUNDED event commits with the close
    // that moved the row - this one or the runner's (#4145). Best-effort: if
    // the close is lost the cron replays the frozen plan, Stripe answers the
    // repeated keys with the original refunds, and the operation completes
    // with no second money movement. #4083/#4096 (`INV-PAY-128`): a slice
    // Stripe refused is still owed, re-planned on a fresh key; #4103/#4104:
    // a throw marks the slices made before it.
    const settled = await settlePrePersistedCardRefundRow({
      door: "cancellation", bookingId, rowKeyOf: bookingId,
      plan: cardRefundPlan, attempt, format, amountCents: plannedCardRefundCents, context: { paymentId },
      closeRow: markBookingCancellationRefundRecoverySucceeded,
      close: (write) => closeRefundRowRecordingEvent({
        bookingId, amountCents: plannedCardRefundCents, actorMemberId: sessionUserId,
        reason: cancelCardRefundEventReason({ cardRefundCents: plannedCardRefundCents, policy: { refundPercentage, refundAmountCents }, shortfall: Boolean(cardShortfall), format }),
      }, write),
      recordInlineError: (message) => recordBookingCancellationRefundRecoveryInlineError({ bookingId, message }),
      recordRefusal: true,
    });
    const err = inlineCardRefundFailure(attempt, settled);
    if (err) {
      const completedRefundCents = err instanceof PartialRefundError ? err.completedRefundCents : 0;
      logger.error(
        { err, bookingId, paymentId, refundAmountCents, completedRefundCents },
        "Booking cancellation card refund failed; booking stays CANCELLED and the pre-persisted recovery operation replays the remainder"
      );
    }
  }

  try {
    // #4097: the card refund's note, for what the card refund carries; the rest is the hand-back's.
    const queuedCreditNote = await enqueueXeroRefundCreditNoteOperation(
      paymentId,
      plannedCardRefundCents,
      {
        createdByMemberId: sessionUserId,
        refundMethod: "card",
      }
    );

    if (queuedCreditNote.queueOperationId && (await isXeroConnected())) {
      void kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch((xeroErr) => {
        logger.error(
          { err: xeroErr, bookingId, paymentId },
          "Failed to kick Xero refund credit note outbox worker"
        );
      });
    }
  } catch (xeroErr) {
    logger.error(
      { err: xeroErr, bookingId, paymentId },
      "Failed to queue Xero credit note"
    );
  }

  // #4097: the card's own amount, and the part owed by hand beside it.
  const ownCardRefund = {
    method: refundMade ? "card" : "card_pending", amountCents: plannedCardRefundCents,
    ...(shortfallParts.bankCents > 0 ? { byHandCents: shortfallParts.bankCents } : {}), ...(shortfallParts.checkCents > 0 ? { toCheckCents: shortfallParts.checkCents } : {}),
  } as const;

  logBookingCancellationAudit({
    booking: fresh,
    bookingId,
    sessionUserId,
    details: payment.changeFeeCents > 0
      ? `Refund ${refundPercentage}% of ${formatCents(refundableBaseCents, format)} (excluding ${formatCents(payment.changeFeeCents, format)} change fee) = ${formatCents(refundAmountCents, format)}`
      : `Refund ${refundPercentage}% = ${formatCents(refundAmountCents, format)}`,
    ipAddress,
    metadata: {
      refundMethod: "card",
      refundAmountCents,
      refundPercentage,
      refundableBaseCents,
      changeFeeCents: payment.changeFeeCents,
      creditRestoredCents,
      stripeRefundId: stripeRefundId ?? null,
      ...(cardShortfall ? { cardRefundCents: plannedCardRefundCents, ...shortfallParts, shortfallTaskIds: [cardShortfall.bank?.taskId, cardShortfall.check?.taskId].filter(Boolean) } : {}),
      ...notifyAuditFields,
    },
  });

  if (notifyMember) {
    sendBookingCancelledEmail(
      { bookingId: fresh.id, recipientMemberId: bookingOwner(fresh).memberId },
      bookingOwner(fresh).member.email,
      bookingOwner(fresh).member.firstName,
      fresh.checkIn,
      fresh.checkOut,
      refundAmountCents,
      format,
      ownCardRefund.method, // #4084: the email's wording only; the audit and result still say "card"
      creditRestoredCents,
      fresh.lodgeId,
      "cancellation-policy",
      refundAmountCents,
      shortfallParts, // #4097
    ).catch((err) => logger.error({ err, bookingId }, "Failed to send cancellation email"));
  }
  // Trigger waitlist processing for freed dates
  processWaitlistForDates({ checkIn: fresh.checkIn, checkOut: fresh.checkOut, lodgeId: fresh.lodgeId }, format)
    .catch((err) => logger.error({ err, bookingId }, "Failed to process waitlist after card refund cancellation"));

  return {
    status: 200,
    data: {
      success: true,
      refundAmountCents,
      refundPercentage,
      refundMethod: "card",
      ownCardRefund,
      creditRestoredCents: creditRestoredCents || undefined,
      stripeRefundId,
      // #4097: whose card, as the confirmation screen says it.
      message: cardShortfall
        ? `Booking cancelled. ${refundPercentage}% refund of ${formatCents(refundAmountCents, format)}: ${ownCardRefundWithShortfallSentence(plannedCardRefundCents, { ...shortfallParts, formatAmount: (cents) => formatCents(cents, format) }, !refundMade, sessionUserId === bookingOwner(fresh).memberId ? "your" : "the member's")}`
        : `Booking cancelled. ${refundPercentage}% refund of ${formatCents(refundAmountCents, format)} ${refundMade ? "processed" : "on its way"}.`,
    },
  };
}

// ── Zero-refund branch (0% policy) ────────────────────────────────
// The status flip and additionalPaymentStatus:"FAILED" already committed in
// tx1, so there is no money movement left here — only the narrative work.
function settleNoRefund({ ctx, claim }: { ctx: CancellationContext; claim: PaidCancellationClaim }): CancelBookingResponse {
  const { bookingId, sessionUserId, ipAddress, format, notifyMember, notifyAuditFields } = ctx;
  const { fresh, creditRestoredCents, refundPercentage, shouldFailAdditionalPayment, groupCancellationDebt } = claim;
  // #3653 (F4): the group's cancellation already owes this child's refund to
  // the organiser's card; this cancel adds none of its own, and says whose it is.
  const groupRefundNote = groupCancellationDebt ? groupCancellationRefundNote(groupCancellationDebt, format) : null;
  const organiserRefund = groupCancellationDebt
    ? ({ method: organiserChildRefundMade(groupCancellationDebt) ? "group_cancel_refunded" : "group_cancel_refunding", amountCents: groupCancellationDebt.amountCents } as const)
    : undefined;
  logBookingCancellationAudit({
    booking: fresh,
    bookingId,
    sessionUserId,
    details: groupRefundNote
      ? `No refund of its own: ${groupRefundNote}`
      : "No refund per cancellation policy",
    ipAddress,
    metadata: {
      refundAmountCents: 0,
      refundPercentage,
      refundMethod: "card",
      ...(groupRefundNote
        ? { refundTo: "organiser", groupCancellationRefundCents: groupCancellationDebt?.amountCents }
        : {}),
      creditRestoredCents,
      failedOutstandingAdditionalPayment: shouldFailAdditionalPayment,
      ...notifyAuditFields,
    },
  });

  if (notifyMember) {
    sendBookingCancelledEmail(
      { bookingId: fresh.id, recipientMemberId: bookingOwner(fresh).memberId },
      bookingOwner(fresh).member.email,
      bookingOwner(fresh).member.firstName,
      fresh.checkIn,
      fresh.checkOut,
      0,
      format,
      organiserRefund?.method ?? "card",
      creditRestoredCents,
      fresh.lodgeId,
      "cancellation-policy",
      organiserRefund?.amountCents ?? 0, // #3973: the group's refund names its own amount; `{{refundAmount}}` stays 0
    ).catch((err) => logger.error({ err, bookingId }, "Failed to send cancellation email"));
  }

  // Trigger waitlist processing for freed dates
  processWaitlistForDates({ checkIn: fresh.checkIn, checkOut: fresh.checkOut, lodgeId: fresh.lodgeId }, format)
    .catch((err) => logger.error({ err, bookingId }, "Failed to process waitlist after no-refund cancellation"));

  return {
    status: 200,
    data: {
      success: true,
      refundAmountCents: 0,
      refundPercentage: 0,
      refundMethod: "card",
      organiserRefund,
      creditRestoredCents: creditRestoredCents || undefined,
      message: groupRefundNote
        ? `Booking cancelled. ${groupRefundNote}`
        : "Booking cancelled. No refund applicable per cancellation policy.",
    },
  };
}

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

function logBookingCancellationAudit({
  booking,
  bookingId,
  sessionUserId,
  details,
  ipAddress,
  metadata,
}: {
  booking: CancellationAuditBooking;
  bookingId: string;
  sessionUserId: string;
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

// #1491: paid-cancel-path eligibility, shared with the cancel-preview route
// so the preview can never contradict the executed money outcome. A
// PARTIALLY_REFUNDED payment is eligible only on LEDGER evidence (a captured
// transaction row) — never the mirror fallback below — because the paid
// path's refund executors allocate against ledger rows: a mirror-only legacy
// payment would claim and then throw (credit method) or plan zero slices
// (card method). Mirror-only rows stay in the preserve branch (#1473).
//
// #3653 (`INV-PAY-114`): it takes the BOOKING, not the payment, because one
// population's captured value lives in no transaction row. A joiner's booking
// the organiser paid for by card has a mirror the settle path wrote from the
// group's combined payment, and the organiser child refund executor writes its
// refunds straight onto that mirror. After a reduction it is
// PARTIALLY_REFUNDED with no ledger row at all, and the remaining money is
// real: it sits in the organiser's payment. Such a child is captured for this
// gate; the paid path then refunds through `organiserChildCancelBasis`, which
// sizes from the organiser's payment and plans nothing when it holds nothing.
export async function paymentEligibleForPaidCancelPath(
  booking: {
    organiserSettled: boolean;
    parentBookingId: string | null;
    payment: { id: string; status: string; source: string; refundedAmountCents: number } | null | undefined;
  },
  db: Prisma.TransactionClient | typeof prisma = prisma
) {
  const payment = booking.payment;
  if (!payment) {
    return false;
  }
  if (payment.status === "SUCCEEDED") {
    return true;
  }
  if (payment.status !== "PARTIALLY_REFUNDED") {
    return false;
  }
  if (paidByOrganiserCard({ ...booking, payment })) {
    return true;
  }
  const capturedTransaction = await db.paymentTransaction.findFirst({
    where: {
      paymentId: payment.id,
      status: {
        in: [...CAPTURED_TRANSACTION_STATUS_LIST],
      },
    },
    select: { id: true },
  });
  // The one capture-evidence entry point, less the pre-ledger STRIPE mirror this gate never trusts. #3949 H1: it reads an
  // IB organiser child's mirror (PARTIALLY_REFUNDED by a paid-back hand-back, no ledger row) as captured, never FAILED.
  return paymentShowsCaptureEvidence(payment, Boolean(capturedTransaction), booking, { preLedgerStripeMirror: false });
}

// #1473/#1491: capture evidence for cancel-time decisions, QUERIED from the
// ledger on `db` (`paymentHasCaptureEvidence` in payment-capture-evidence.ts
// answers synchronously from loaded rows). Ledger truth first, because the
// aggregate mirror lies both ways (the invoice-side fold on never-captured IB
// payments; the pre-#1473 cancel flow flattening captured statuses to FAILED),
// then the pre-ledger STRIPE mirror; the combination is `paymentShowsCaptureEvidence`.
export async function queryPaymentCaptureEvidence(
  booking: {
    organiserSettled: boolean;
    parentBookingId: string | null;
    payment: { id: string; source: string; status: string; refundedAmountCents: number };
  },
  db: Prisma.TransactionClient | typeof prisma = prisma
) {
  const { payment } = booking;
  const capturedTransaction = await db.paymentTransaction.findFirst({
    where: {
      paymentId: payment.id,
      status: {
        in: [...CAPTURED_TRANSACTION_STATUS_LIST],
      },
    },
    select: { id: true },
  });
  return paymentShowsCaptureEvidence(payment, Boolean(capturedTransaction), booking); // #3949: an IB organiser child's mirror counts
}

async function cancelOutstandingPaymentIntents({
  primaryPaymentIntentId,
  additionalPaymentIntentId,
  cancelPrimary,
  cancelAdditional,
}: {
  primaryPaymentIntentId?: string | null;
  additionalPaymentIntentId?: string | null;
  cancelPrimary: boolean;
  cancelAdditional: boolean;
}) {
  const paymentIntentIds = new Set<string>();

  if (cancelPrimary && primaryPaymentIntentId) {
    paymentIntentIds.add(primaryPaymentIntentId);
  }

  if (cancelAdditional && additionalPaymentIntentId) {
    paymentIntentIds.add(additionalPaymentIntentId);
  }

  for (const paymentIntentId of paymentIntentIds) {
    try {
      // #3638: the local row is marked FAILED only when Stripe confirms the
      // intent is dead. An intent Stripe will not cancel has usually just
      // succeeded with the webhook still in flight; writing FAILED over it
      // was a lie the webhook then had to overwrite (booking-delete refuses
      // the same write for the same reason). The row is left for the
      // webhook's cancelled-booking late-capture handler, which records the
      // capture and refunds it in full.
      const result =
        await cancelPaymentIntentIfCancellableWithResult(paymentIntentId);
      if (isPaymentIntentCancelConfirmed(result)) {
        await markPaymentIntentTransactionFailed({ paymentIntentId });
      } else {
        logger.warn(
          { paymentIntentId, status: result.paymentIntent.status },
          "Cancelled booking: Stripe would not cancel the PaymentIntent, so its row is left for the late-capture handler (#3638)"
        );
      }
    } catch (err) {
      logger.error(
        { err, paymentIntentId },
        "Failed to cancel Stripe PaymentIntent for cancelled booking"
      );
      throw err;
    }
  }
}

/**
 * Give back every promo use the booking carries (#3826: one per code) inside the
 * winning cancel claim, so the release commits or rolls back with CANCELLED
 * (#4909, `INV-MONEY-005`). Callers place it after the claim's advisory keys.
 * The probe spares a booking with no code (almost every booking) the release.
 */
async function cleanupPromoRedemption(tx: Prisma.TransactionClient, bookingId: string) {
  const anyRedemption = await tx.promoRedemption.findFirst({
    where: { bookingId },
    select: { id: true },
  });
  if (!anyRedemption) return;
  await releaseBookingPromoRedemptions(tx, bookingId);
}

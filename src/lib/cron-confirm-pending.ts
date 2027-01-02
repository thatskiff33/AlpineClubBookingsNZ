import { recoverStaleSavedCardClaims, releaseSavedCardChargeClaim, runSavedCardClaimRelease, savedCardReleaseOutcome } from "@/lib/saved-card-charge-claim";
import { receiptCaptureTime } from "@/lib/stripe-capture-date";
import { savedCardChargeCents } from "@/lib/booking-payment-state";
import { writeZeroWorthConfirmPayment } from "@/lib/zero-worth-confirm-payment";
import { handOffSupersededCaptureAfterRefusal } from "@/lib/superseded-paid-intent";
import { BookingEventType, BookingStatus, PaymentSource, PaymentStatus, PaymentTransactionKind, Prisma } from "@prisma/client";
import { OPEN_INTENT_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";

import { bookingOwner } from "@/lib/booking-owner";
import { deliverBumpNotices, recordBumpNoticesOwed, type OwedBumpNotice } from "@/lib/booking-bump-notice-owed";
import { CONFIRM_PENDING_OWED_NOTICE_CAP, drainOwedNotices, type OwedNoticeSweepResult } from "@/lib/owed-notice/drain";
import { bookingBumpReason, FREE_HOLD_LODGE_FULL_REASON } from "@/lib/booking-bump-reason";
import { HOLD_PAID_NOW_WHERE, isHoldPaidNow } from "@/lib/booking-payment-flow";
import { clubCalendarDateOf, dateOnlyInstantOf } from "@/lib/club-time";
import { finishFreeHold, settleFreeHold, type FreeHoldOutcome } from "@/lib/free-hold-settle";
import { deliverFreeHoldFullNotices, recordFreeHoldFullNoticesOwed } from "@/lib/free-hold-full-notices";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import {
  reconcileBedAllocationsForBookingWithGlobalLockHeld,
} from "@/lib/bed-allocation-lifecycle";
import { recordBookingEvent } from "@/lib/booking-events";
import { cancelHoldForFullLodge } from "@/lib/hold-lodge-full-cancel";
import { recordWithheldBookingEmail } from "@/lib/booking-email-suppression";
import logger from "@/lib/logger";
import { revokePaymentLinksForBooking } from "@/lib/payment-link";
import { postCancellationLedgerLines } from "@/lib/booking-ledger-cancellation-sync";
import { postStoredBookingConfirmationLedgerLines } from "@/lib/booking-ledger-confirmation-sync";
import { resolveBookingMoneyPostingContext, type BookingJournalContext } from "@/lib/member-money/doors";
import {
  mintSplitGuestPaymentLinkIfAbsent,
  type MintedSplitGuestPaymentLink,
} from "@/lib/payment-link-split-guest";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import {
  isBornExpired,
  paymentLinkExpiryForCheckIn,
  type ClubTimeZone,
} from "@/lib/payment-link-expiry";
import type { SplitSettlementLinkOutcome } from "@/lib/email-message-notes";
import { markBookingPaymentSucceeded } from "@/lib/payment-reconciliation";
import { queueInvoiceAndDeliverPaidConfirmation } from "@/lib/paid-booking-confirmation-after-commit";
import { recordPaidConfirmationOwedUnlessUnkeyable } from "@/lib/paid-booking-confirmation-owed";
import { deliverHoldEndedNotices, recordHoldEndedNoticesOwed, type OwedHoldEndedNotices } from "@/lib/hold-ended-cancellation-notices";
import { deliverSplitGuestPaymentLink, recordSplitGuestPaymentLinkOwed } from "@/lib/split-guest-payment-link-notice";
import { SPLIT_GUEST_PAYMENT_LINK_TEMPLATE } from "@/lib/email/owed-notice-templates";
import type { OwedNoticeMarker } from "@/lib/owed-notice/store";
import { settledByAnotherCapture } from "@/lib/duplicate-capture-outcome";
import { releaseBookingPromoRedemptions } from "@/lib/promo";
import {
  savedPaymentMethodForBooking,
  savedPaymentMethodRowStamp,
  type SavedPaymentMethodForBooking,
} from "@/lib/saved-payment-method";
import { stripeReferenceId } from "@/lib/stripe-references";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { judgeAtConfirm, openConfirmReview } from "@/lib/adult-supervision-confirm";
import { deliverReviewWaitingNotice, recordReviewWaitingOwed } from "@/lib/booking-review-waiting-notice";
import { prisma } from "./prisma";
import { acquireLodgeCapacityLock } from "./capacity";
import { bedsLostToCapacityCut, checkBedsForPayment } from "@/lib/payment-bed-check";
import { getDefaultLodgeId } from "@/lib/lodges";
import { cancelPaymentIntentIfCancellable } from "./stripe";
import {
  beginSavedCardChargeAttempt,
  NOT_SAVED_CARD_CHARGE_ATTEMPT_ROW_WHERE,
  SAVED_CARD_CHARGE_REASON,
  SavedCardChargeRefusedError,
  type SavedCardChargeAttempt,
} from "./saved-card-charge-attempt";
import { chargeSavedCardAttempt } from "./saved-card-charge-request";
import { settleSavedCardChargeAttempt } from "./saved-card-charge-settle";
import {
  classifySavedCardChargeFailure,
  retireAndEscalateUnusableSavedCard,
} from "./saved-card-charge-failure";
import {
  enqueueXeroBookingInvoiceOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "./xero-operation-outbox";
import {
  sendAdminBookingRequestHoldExpiredEmail,
  sendAdminPaymentFailureAlert,
  sendAdminSplitSettlementUnpaidAlert,
} from "./email";
import { getNonMemberHoldDays } from "./cancellation";
import { nonMemberHoldEnd } from "@/lib/non-member-hold-end";
import { processWaitlistForDates } from "./waitlist";
import { clubFormatValues } from "@/lib/club-format-server";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { localChargeRefusal } from "@/lib/stripe-charge-currency";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";

/** How long to extend the hold for request-origin bookings (no saved card) at hold expiry. */
const REQUEST_HOLD_EXTENSION_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * #1993 Part B — derived admin-alert cadence for a split child's unpaid
 * guest-portion hold. Pure function of elapsed time (NO schema, NO counter):
 * the returned 1-based number identifies which ~2-day extension window `now`
 * falls in, measured from the hold's ORIGINAL (first) expiry. Idempotency is
 * preserved by the extension CAS upstream — exactly one cron run wins per
 * window, and within a window `now` maps to a stable number, so a rerun in the
 * same window never re-alerts.
 *
 * #2012 reuses this generic ~2-day-window helper unchanged for the request-hold
 * (#707) admin-alert stream — both holds extend by REQUEST_HOLD_EXTENSION_MS, so
 * the window math is identical. Kept split-settlement-named (not renamed) so the
 * existing call sites and tests stay byte-equivalent.
 */
export function splitSettlementExtensionNumber(
  originalHoldExpiry: Date,
  now: Date
): number {
  const elapsed = now.getTime() - originalHoldExpiry.getTime();
  if (elapsed <= 0) return 1;
  return Math.floor(elapsed / REQUEST_HOLD_EXTENSION_MS) + 1;
}

/**
 * #1993 Part B — alert on extension windows 1, 2, 3, then every 7th window
 * thereafter (…, 7, 14, 21). Caps the previously-uncapped ~2-daily admin alert
 * while the guest portion stays unsettled. With Part A's terminal auto-cancel
 * at check-in, this only governs the bounded pre-check-in window.
 */
export function shouldAlertOnSplitSettlementExtension(
  extensionNumber: number
): boolean {
  return extensionNumber <= 3 || extensionNumber % 7 === 0;
}

/**
 * How often this cron runs: the general cron cycle's `0 * /3 * * *` schedule
 * (`instrumentation.node.ts`, mirrored by `admin-cron-health.ts`), as a
 * duration. Spelled here because the cadence below needs a duration and the
 * schedule is a crontab string; a scheduler that runs SLOWER than this can only
 * skip an alert, one that runs FASTER can only repeat one within a window —
 * neither can make the refusal alert fire on every run again.
 */
export const CONFIRM_PENDING_RUN_INTERVAL_MS = 3 * 60 * 60 * 1000;

/**
 * Whether `now` is the FIRST run inside its ~2-day extension window, measured
 * from `since`. The #1993/#2012 alert streams get "once per window" for free
 * from the hold-extension CAS upstream — exactly one run wins the extension —
 * but a refusal (`SavedCardChargeRefusedError`) writes nothing, so there is no
 * CAS to win. This is the equivalent: of the ~16 three-hourly runs in a window,
 * only the one within the first run-interval of the window boundary alerts.
 */
export function isFirstRunInExtensionWindow(since: Date, now: Date): boolean {
  const elapsed = now.getTime() - since.getTime();
  if (elapsed <= 0) return true;
  return elapsed % REQUEST_HOLD_EXTENSION_MS < CONFIRM_PENDING_RUN_INTERVAL_MS;
}

/**
 * #3267 — the admin-alert cadence for a saved-card charge REFUSAL (captured
 * money on a still-pending booking, or an unanswered attempt whose key has
 * expired): the #1993 windows (1, 2, 3, then every 7th), each alerted on at most
 * once.
 *
 * `since` is when the refusal became OBSERVABLE to this cron, which is NOT the
 * same instant as when the refused state began. The caller takes the later of
 * `SavedCardChargeRefusedError.since` (the witnessing ledger row's `updatedAt`)
 * and the booking's charge due-date (`savedCardChargeDueAtForBooking`), because
 * this cron's charge arm does not reach a booking until its hold expires — the
 * captured row can be days older than the first run that could see it, and any
 * later unrelated write to that row (`INV-PAY-054`'s retire nulls the card by pm
 * id across rows) moves its `updatedAt` too. Anchored on the row alone, a first
 * observation landing mid-window skips that window's only alert: the traced
 * case was a capture at T, a hold expiring at T+5 days, and the first alert not
 * until T+12 days. Anchored on the later instant, "the first observation is
 * within one run interval of the anchor" is true, which is exactly what
 * `isFirstRunInExtensionWindow` needs. The refusal itself is logged at error
 * level, and the booking counted failed, on every run regardless.
 */
export function shouldAlertOnSavedCardChargeRefusal(
  since: Date,
  now: Date
): boolean {
  return (
    shouldAlertOnSplitSettlementExtension(
      splitSettlementExtensionNumber(since, now)
    ) && isFirstRunInExtensionWindow(since, now)
  );
}

// The saved-card charge itself — one attempt row per Stripe key, the metadata
// every path sends, and the reasons each path stamps — lives in
// `saved-card-charge-attempt.ts` (#3267, `INV-PAY-055`). This cron used to keep
// its own `pending_hold_auto_charge` literal AND a copy of charge-saved-method's
// `pending_saved_method_charge`, because the #1992 sweep below excluded rows by
// reason to avoid cancelling the intent Stripe would re-return under the shared
// `pending_charge_<bookingId>` key. There is no shared key any more, and the
// sweep excludes attempt rows by the key prefix that module owns.

const pendingBookingInclude = {
  member: true,
  // #3369: the owner may be an Organisation; bookingOwner() reads both.
  organisation: { select: { name: true, email: true } },
  // Per-night sets (issue #713) for accurate capacity re-check at the hold window.
  guests: { include: { nights: true, member: { select: { ageTier: true } } } },
  payment: true,
  parentBooking: {
    include: {
      payment: true,
    },
  },
  // #1967: a #796 group joiner also carries parentBookingId (the organiser's
  // booking) but always has a GroupBookingJoin row written atomically with its
  // creation — this is the discriminator that keeps joiners out of the
  // split-guest settlement branch.
  groupBookingJoin: { select: { id: true } },
  originBookingRequest: { select: { id: true } },
  promoRedemptions: {
    include: {
      guestTargets: { select: { bookingGuestId: true } },
      promoCode: {
        include: { assignments: { select: { memberId: true } } },
      },
    },
  },
} satisfies Prisma.BookingInclude;

type PendingBooking = Prisma.BookingGetPayload<{
  include: typeof pendingBookingInclude;
}>;

type HoldResolution =
  | { type: "already_processed" }
  // `INV-HOST-058`: this run opened its review. The booking stays PENDING with its
  // hold as it was; nothing failed.
  | { type: "opened_review"; booking: PendingBooking; owed: OwedNoticeMarker | null }
  // #5407: `owed` is what the transaction recorded as owed, for the delivery to claim.
  | { type: "bumped"; booking: PendingBooking; flagged: boolean; owed: OwedBumpNotice }
  // ALP-1431: a hold with no hold date, settled by `settleFreeHold` or cancelled because the lodge is full.
  | { type: "free_hold_settled"; booking: PendingBooking; settled: FreeHoldOutcome }
  | { type: "free_hold_lodge_full"; booking: PendingBooking; owed: OwedNoticeMarker[] }
  // #5433 PR 4 (CP-1): the confirmation the claim recorded as owed (null when it could not be keyed).
  | { type: "confirmed_zero"; booking: PendingBooking; paidConfirmation: OwedNoticeMarker | null }
  | {
      type: "extended_request_hold";
      booking: PendingBooking;
      extendedHoldUntil: Date;
    }
  | {
      // #2012 (symmetric twin of #1993 Part A) — terminal state for a booking
      // created from an approved public booking request (#707) still PENDING
      // (unpaid, no saved card) once its check-in day has ended. UNLIKE the
      // split child, this booking HOLDS REAL CAPACITY (AWAITING_REVIEW -> PENDING
      // on approval keeps the beds reserved), so the terminal action must RELEASE
      // that capacity: the guarded PENDING -> CANCELLED CAS, bed reconcile
      // (release), promo cleanup and link revocation commit inside the lock
      // transaction; the CANCELLED narrative event, the requester's payment-
      // expired email, ONE final admin notice and the waitlist wake fire
      // post-commit. The request row stays CONVERTED (it is a historical fact
      // that a booking was created); the booking's own CANCELLED status is the
      // capacity source of truth. A PAID/CONFIRMED booking is never reached (it
      // is not PENDING) — a concurrent /pay settlement wins the CAS cleanly.
      // #5433 PR 4 (CP-4): the email and the officers' notice are recorded as
      // owed in the cancel's transaction (sent unkeyed, as before, when they could not be keyed).
      type: "request_hold_terminal_cancelled";
      booking: PendingBooking;
      owed: OwedHoldEndedNotices;
    }
  | { type: "missing_payment_method"; booking: PendingBooking }
  // #3567 re-review: the charge would be refused here before Stripe is called
  // (the club's stored currency, the minimum), so NOTHING was claimed and no
  // attempt row exists; every other branch of the run still ran.
  | { type: "charge_refused"; booking: PendingBooking; refusal: Error }
  | {
      type: "split_child_payment_link";
      booking: PendingBooking;
      extendedHoldUntil: Date;
      // The freshly minted link (raw token + row id) when THIS run minted one
      // (the caller emails the member, and revokes the link by id if that
      // email fails so the next run re-mints). Null when an active link
      // already existed — the member was emailed on a prior run, so the
      // caller sends no member email; the admin alert fires either way.
      mintedLink: MintedSplitGuestPaymentLink | null;
      // #5433 PR 4 (CP-6): the minted link's email, recorded as owed in the
      // same transaction (null with no mint, or when it could not be keyed).
      owedLink: OwedNoticeMarker | null;
      // #2258: the booking's "No emails" switch withheld the link email, so
      // nothing was minted at all. The hold extension and the admin alert still
      // run — an operator must still learn the guest portion is unpaid — but no
      // PaymentLink row is created and no member email is attempted.
      emailWithheld: boolean;
      // When the current "No emails" episode began, so the withheld record is
      // written once per episode rather than once ever (#2258).
      noEmailsAt: Date | null;
    }
  | {
      // A genuine split child with no saved card whose PARENT is not settled
      // (e.g. an abandoned card PAYMENT_PENDING parent): the member's own
      // place is unpaid, so no guest payment link is minted or emailed — the
      // guest portion must not become settleable ahead of the member's own
      // place. The hold extension is the alert-cadence claim.
      type: "split_child_parent_unpaid";
      booking: PendingBooking;
      extendedHoldUntil: Date;
    }
  | {
      // #1993 Part A (owner-selected Option 1) — terminal state for a split
      // non-member child still PENDING (unsettled, no saved card) once its
      // check-in day has ended. The child holds no capacity, so this is
      // bookkeeping + notification, not a capacity change: the guarded
      // PENDING -> CANCELLED CAS, link revocation and bed reconcile commit
      // inside the lock transaction; the CANCELLED narrative event fires
      // post-commit (the event write must not sit in-tx — see
      // booking-events.ts). #5433 PR 4 (CP-5): the member cancellation email
      // and ONE final admin notice are recorded as owed in that transaction
      // and delivered post-commit (sent unkeyed, as before, when they could not be keyed).
      // A PAID child is never reached (it is not PENDING); the parent is never
      // touched; there is no Xero void (an unsettled child has no invoice).
      // `parentUnpaid` only selects the wording, and travels in the markers.
      type: "split_child_terminal_cancelled";
      booking: PendingBooking;
      parentUnpaid: boolean;
      owed: OwedHoldEndedNotices;
    }
  | {
      type: "claimed_for_charge";
      booking: PendingBooking;
      payment: SavedPaymentMethodForBooking;
      paymentId: string;
      previousHoldUntil: Date | null;
      // #3267: the attempt row minted (or the unresolved one to replay) inside
      // the claim transaction, under both locks. Its key is what the charge
      // sends; its intents-to-cancel are swept post-commit.
      attempt: SavedCardChargeAttempt;
    };

export interface CronConfirmResult {
  confirmedBookingIds: string[];
  bumpedBookingIds: string[];
  // #1993 Part A: split non-member children auto-cancelled at end of check-in
  // day while still unsettled (PENDING, no saved card). #2012: also request-
  // origin bookings (#707) still unpaid past check-in — those additionally
  // RELEASE held capacity (bed reconcile + waitlist wake). Distinct from bumped
  // (capacity loss) and failed (processing error) — a clean terminal cancel.
  cancelledBookingIds: string[];
  // Retained for response-shape stability. The cron no longer partial-bumps at
  // hold expiry (issue #737): members pay up front, so there is no reduced
  // members-only amount to settle here. Always empty.
  partialBumpedBookingIds: string[];
  failedBookingIds: string[];
  // #5407, #5433: what this run's sweep did with the notices earlier runs left owed.
  owedNotices: OwedNoticeSweepResult;
}

/**
 * #1993 Part B — the split child's ORIGINAL (first) hold expiry, the anchor for
 * the derived alert cadence. Derived, not stored: the hold was minted at
 * `checkIn - holdDays` (booking-create), read back here from the same policy
 * source (`getNonMemberHoldDays`). Clamped to `createdAt` so a last-minute
 * child (booked inside the hold window, whose hold was born already expired)
 * anchors at creation rather than a phantom pre-creation expiry — otherwise its
 * very first extension run would compute a high index and skip the first alert.
 * Stable across cron reruns (all inputs are immutable booking/policy values),
 * which is what keeps the cadence idempotent.
 *
 * #2012 reuses this anchor for request-origin holds. Their true first expiry is
 * `max(checkIn - holdDays, approvalTime + minimum hold)` and the approval time
 * is not stored on the Booking, so for a request approved inside the hold
 * window the computed window index can run ~1 high — which under the
 * 1,2,3-then-every-7th rule can only SKIP an early alert, never spam or break
 * the cap. Accepted imprecision; a request-specific anchor would need the
 * approval timestamp persisted.
 */
async function resolveOriginalHoldExpiry(
  booking: PendingBooking
): Promise<Date> {
  const holdDays = await getNonMemberHoldDays(booking.checkIn, booking.lodgeId);
  const scheduledFirstExpiry = nonMemberHoldEnd(booking.checkIn, holdDays).getTime();
  return new Date(Math.max(scheduledFirstExpiry, booking.createdAt.getTime()));
}

/**
 * #3268 — when the saved-card charge first became due, and therefore the
 * EARLIEST run of this cron that could have acted on it. The hold deadline the
 * run acted on is the anchor (a hold a request-origin booking had extended
 * while cardless counts from the extension, not from a pre-card expiry),
 * clamped to `createdAt` for the same last-minute reason as
 * `resolveOriginalHoldExpiry`, which is the fallback when the row carries no
 * hold at all. Every input is immutable across reruns — `releaseChargeClaim`
 * writes `previousHoldUntil` back unchanged, and a refused claim rolls back
 * without touching the hold — so anything derived from it is stable
 * (INV-INT-001).
 *
 * Two callers: `savedCardChargeDueAt` below, for the soft-decline window count
 * in `classifySavedCardChargeFailure`; and the refusal handler, which needs the
 * same "first run that could have seen this" instant to anchor its alert
 * cadence (#3267 fix round 2 — see `shouldAlertOnSavedCardChargeRefusal`).
 */
async function savedCardChargeDueAtForBooking(
  booking: PendingBooking,
  holdUntil: Date | null
): Promise<Date> {
  if (!holdUntil) return resolveOriginalHoldExpiry(booking);
  return new Date(Math.max(holdUntil.getTime(), booking.createdAt.getTime()));
}

/** The claim's own view of the above: `previousHoldUntil` is the deadline it acted on. */
async function savedCardChargeDueAt(
  claim: Extract<HoldResolution, { type: "claimed_for_charge" }>
): Promise<Date> {
  return savedCardChargeDueAtForBooking(claim.booking, claim.previousHoldUntil);
}

async function queueXeroInvoice(bookingId: string, logMessage: string) {
  try {
    const queuedInvoice = await enqueueXeroBookingInvoiceOperation(bookingId, {
      invoiceEmailDelivery: null,
    });
    if (queuedInvoice.queueOperationId) {
      await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
      logger.info(
        { bookingId, job: "confirmPendingBookings" },
        logMessage
      );
    }
  } catch (xeroErr) {
    logger.error(
      { err: xeroErr, bookingId, job: "confirmPendingBookings" },
      "Failed to queue Xero invoice"
    );
  }
}

/**
 * ALP-1431 (`INV-MOD-065`): a hold whose last non-member has gone keeps no hold date, so
 * the ordinary pass never selects it. One whose stay has not passed is looked at by every
 * run; only one that owes nothing is acted on.
 */
const undatedHoldWhere = (today: Date) =>
  ({ ...HOLD_PAID_NOW_WHERE, nonMemberHoldUntil: null, checkIn: { gte: today } }) satisfies Prisma.BookingWhereInput;

/**
 * Such a hold, under the run's locks: booked by the one settle step when there is room,
 * cancelled when there is none and its stay is still to come. Check-in today counts as
 * started, so that one is left as it is. It never reaches the run's own $0 or card
 * branch: the card charge ignores account credit, and would charge a hold credit covers.
 */
async function resolveUndatedHold(
  tx: Prisma.TransactionClient,
  booking: PendingBooking,
  { today, format, journal }: { today: Date; format: ClubFormat; journal: BookingJournalContext },
): Promise<HoldResolution> {
  const settled = await settleFreeHold(tx, booking.id, { format, journal, today, actorMemberId: null, notifyMember: true });
  if (settled.outcome === "not-free") return { type: "already_processed" };
  if (settled.outcome !== "no-beds") return { type: "free_hold_settled", booking, settled };
  if (booking.checkIn <= today) {
    logger.warn(
      { bookingId: booking.id, job: "confirmPendingBookings" },
      "A free booking on hold checks in today and the lodge has no room for it; left as it is for an officer"
    );
    return { type: "already_processed" };
  }
  const cancelled = await cancelHoldForFullLodge(tx, booking, journal, { reason: FREE_HOLD_LODGE_FULL_REASON, snapshot: { flagged: false, freeHold: true } });
  if (!cancelled) return { type: "already_processed" };
  return { type: "free_hold_lodge_full", booking, owed: await recordFreeHoldFullNoticesOwed(tx, { bookingId: booking.id, ...cancelled }) };
}

/**
 * A genuine #738 split child: a #796 group joiner also carries `parentBookingId`
 * (the organiser's booking) but always has a `GroupBookingJoin` row.
 */
function isSplitGuestPortion(booking: Pick<PendingBooking, "parentBookingId" | "groupBookingJoin">): boolean {
  return Boolean(booking.parentBookingId) && !booking.groupBookingJoin;
}

function triggerWaitlistProcessing(booking: PendingBooking, format: ClubFormat) {
  processWaitlistForDates({
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    lodgeId: booking.lodgeId,
  }, format).catch((err) =>
    logger.error(
      { err, bookingId: booking.id },
      "Failed to process waitlist after cron bump"
    )
  );
}

/** After the commit: what such a hold owes the outside, and its place in the run's result. */
async function finishUndatedHold(
  resolution: Extract<HoldResolution, { type: "free_hold_settled" | "free_hold_lodge_full" }>,
  result: CronConfirmResult,
  format: ClubFormat,
): Promise<void> {
  const { booking } = resolution;
  if (resolution.type === "free_hold_lodge_full") {
    // No waitlist wake: the hold held no beds, so none came free.
    result.bumpedBookingIds.push(booking.id);
    await deliverFreeHoldFullNotices(booking, resolution.owed);
    return;
  }
  if (resolution.settled.outcome === "booked") result.confirmedBookingIds.push(booking.id);
  await finishFreeHold(booking.id, resolution.settled, { format, job: "confirmPendingBookings", actorMemberId: null });
}

/**
 * `clubZone` IS SUPPLIED BY THE CALLER, never read here: this body holds
 * `lock(1)` AND the per-lodge lock throughout, and resolving the zone is a
 * settings query. See `payment-link-expiry.ts`.
 */
async function resolveHoldWindowUnderLock(
  bookingId: string,
  now: Date,
  clubZone: ClubTimeZone,
  format: ClubFormat,
  /** #4627: the journal's posting context, supplied by the caller for the same reason. */
  journal: BookingJournalContext
): Promise<HoldResolution> {
  const today = dateOnlyInstantOf(clubCalendarDateOf(now, clubZone));
  /** Due now: its hold date has come, or it is a hold paid now, which has none. */
  const isDue = (hold: Pick<PendingBooking, "status" | "nonMemberHoldUntil" | "hasNonMembers" | "organiserSettled" | "checkIn">): boolean =>
    hold.nonMemberHoldUntil ? hold.status === BookingStatus.PENDING && hold.nonMemberHoldUntil <= now : isHoldPaidNow(hold) && hold.checkIn >= today;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    // Pre-lock read: only the fields the early bail and the lock key need.
    // lodgeId is immutable, so keying the lock from this read is safe; every
    // capacity-relevant field is taken from the post-lock re-read below.
    const preLock = await tx.booking.findUnique({
      where: { id: bookingId },
      select: { lodgeId: true, status: true, nonMemberHoldUntil: true, hasNonMembers: true, organiserSettled: true, checkIn: true },
    });

    if (!preLock || !isDue(preLock)) {
      logger.info(
        { bookingId, job: "confirmPendingBookings" },
        "Booking already processed by another handler"
      );
      return { type: "already_processed" };
    }

    const bookingLodgeId = preLock.lodgeId ?? (await getDefaultLodgeId(tx));
    await acquireLodgeCapacityLock(tx, bookingLodgeId);

    // Re-read the full booking under the lock; the capacity check, claims and
    // reconcile below consume ONLY this post-lock snapshot. Re-validate the
    // hold window: a concurrent handler may have resolved it between the
    // pre-lock read and acquiring the lock.
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: pendingBookingInclude,
    });

    if (!booking || !isDue(booking)) {
      logger.info(
        { bookingId, job: "confirmPendingBookings" },
        "Booking already processed by another handler"
      );
      return { type: "already_processed" };
    }

    if (!booking.nonMemberHoldUntil) return resolveUndatedHold(tx, booking, { today, format, journal });

    // ALP-1276 (`INV-MOD-013`): an officer decides the review first, so it is
    // neither charged nor confirmed here.
    if (openReviewBlocksNewPayment(booking)) {
      logger.info(
        { bookingId, job: "confirmPendingBookings" },
        "Booking is waiting for an officer's review; left as it is"
      );
      return { type: "already_processed" };
    }

    // An approved request keeps its beds when others are overbooked, but not when
    // the lodge's capacity was cut (`INV-ADDPAY-007`).
    const { mayPay, nightDetails } = await checkBedsForPayment(tx, bookingLodgeId, booking);
    if (!mayPay || (await bedsLostToCapacityCut(tx, bookingLodgeId, booking, nightDetails))) {
      const flagged = booking.cancelIfGuestsBumped;
      const bumped = await cancelHoldForFullLodge(tx, booking, journal, { reason: bookingBumpReason(flagged), snapshot: { flagged } });
      if (!bumped) return { type: "already_processed" };
      // #5407: both notices are owed from this commit until sent; the last write.
      const owed = await recordBumpNoticesOwed(tx, { bookingId: booking.id, flagged, bumpedAt: bumped.cancelledAt, creditRestoredCents: bumped.creditRestoredCents });

      return { type: "bumped", booking, flagged: owed.flagged, owed };
    }

    // #3269 (`INV-PAY-053`): own row first, then the split parent's, each
    // gated on SetupIntent provenance — a parent that paid by one-off card
    // checkout offers no card here and the child takes the payment-link path
    // below, exactly as an Internet-Banking parent does.
    const savedPayment = savedPaymentMethodForBooking({
      payment: booking.payment,
      parentBooking: booking.parentBooking,
    });
    const paidByLink = Boolean(booking.originBookingRequest) || isSplitGuestPortion(booking);
    const checkInDayEnded = paymentLinkExpiryForCheckIn(booking.checkIn, clubZone).getTime() <= now.getTime();
    const endsUnpaid = paidByLink && !savedPayment && savedCardChargeCents(booking) !== 0 && checkInDayEnded;

    // `INV-HOST-058`: before it is confirmed, charged, sent a link or held longer.
    // A gap never cancels: the open review holds every later run above. The run that
    // ends an unpaid stay at the close of its check-in day does not ask.
    const gap = endsUnpaid ? null : await judgeAtConfirm(tx, booking);
    if (gap) {
      await openConfirmReview(tx, booking, { gap, format, reason: null });
      return { type: "opened_review", booking, owed: await recordReviewWaitingOwed(tx, { bookingId: booking.id, cause: "hold-stopped" }) };
    }

    // Zero-dollar booking: skip Stripe, just confirm with a SUCCEEDED Payment.
    // #4357 (`INV-PAY-119`): decided on worth, the figure the charge branch
    // charges - a change fee recorded on a $0 booking's payment is still owed.
    if (savedCardChargeCents(booking) === 0) {
      const claimed = await tx.booking.updateMany({
        where: { id: booking.id, status: BookingStatus.PENDING },
        data: {
          status: BookingStatus.PAID,
          nonMemberHoldUntil: null,
        },
      });
      if (claimed.count === 0) {
        logger.info(
          { bookingId: booking.id, job: "confirmPendingBookings" },
          "Booking already processed by another handler"
        );
        return { type: "already_processed" };
      }

      await reconcileBedAllocationsForBookingWithGlobalLockHeld({
        bookingId: booking.id,
        db: tx,
        previousRange: {
          checkIn: booking.checkIn,
          checkOut: booking.checkOut,
        },
      });
      await enqueueOwnHostingCoverageReevaluation(booking.id, tx, {
        cause: "SYSTEM_CHANGE",
      });

      await writeZeroWorthConfirmPayment(tx, booking.id);
      // #4738: the $0 booking's nights post once, under the won claim's locks.
      await postStoredBookingConfirmationLedgerLines(tx, booking.id, journal);
      // #5433 PR 4 (CP-1): owed until sent, on the card confirmation's kind; the last write.
      const paidConfirmation = await recordPaidConfirmationOwedUnlessUnkeyable(tx, booking.id);

      return { type: "confirmed_zero", booking, paidConfirmation };
    }

    if (!savedPayment) {
      if (booking.originBookingRequest) {
        // Request-origin bookings (#707) pay via a tokenised PaymentLink, not
        // a saved card. Keep the link path alive while the booking keeps
        // its beds; a capacity cut revoked it in the branch above.

        // #2012 (symmetric twin of #1993 Part A) — terminal state. Once the
        // check-in day has ended, stop extending the hold forever and cancel
        // the still-unpaid request booking. Use the SAME boundary the approval
        // uses for the payment link's hard expiry
        // (booking-request.ts:approveBookingRequest sets
        // paymentLinkExpiryForCheckIn) — literally the same function, so the
        // two can never disagree: past it the /pay link is dead anyway,
        // yet without this the hold kept extending (and the admin alert kept
        // firing) forever. UNLIKE the split child (#1993), this booking HOLDS
        // REAL capacity, so this is a capacity change: the guarded
        // PENDING -> CANCELLED CAS (count 0 => a /pay settlement won the lock
        // seconds earlier: already_processed, safe), then bed reconcile
        // (RELEASE), promo cleanup and link revocation, all in this tx —
        // mirroring the capacity-releasing `bumped` path above. The CANCELLED
        // narrative event and the waitlist wake fire post-commit (the event
        // must not sit in-tx — see booking-events.ts); the two notices are
        // owed from this tx (#5433 PR 4). A PAID/CONFIRMED booking is never here (not
        // PENDING); the CONVERTED request row is left as the historical record.
        if (checkInDayEnded) {
          const cancelled = await tx.booking.updateMany({
            where: { id: booking.id, status: BookingStatus.PENDING },
            data: {
              status: BookingStatus.CANCELLED,
              nonMemberHoldUntil: null,
            },
          });
          if (cancelled.count === 0) {
            return { type: "already_processed" };
          }

          await reconcileBedAllocationsForBookingWithGlobalLockHeld({
            bookingId: booking.id,
            db: tx,
            previousRange: {
              checkIn: booking.checkIn,
              checkOut: booking.checkOut,
            },
          });

          // Defensive promo cleanup, matching the capacity-releasing bump path
          // (a request-origin booking is officer-priced and normally carries no
          // promo redemption, but never leak a redemption count if one exists).
          await releaseBookingPromoRedemptions(tx, booking.id);

          await revokePaymentLinksForBooking(booking.id, tx);
          // #3611: nothing was paid, so nothing is kept; the stay's ledger lines are
          // reversed if a reversed mark-paid left it confirmed there (lock(1) above).
          await postCancellationLedgerLines({ store: tx, journal, bookingId: booking.id, lodgeId: booking.lodgeId, keptCents: 0, site: "confirm-pending:request-hold-ended" });
          // #5433 PR 4 (CP-4): both notices are owed from this commit until sent; the last write.
          const owed = await recordHoldEndedNoticesOwed(tx, { ended: "request", bookingId: booking.id });

          return { type: "request_hold_terminal_cancelled", booking, owed };
        }

        const extendedHoldUntil = new Date(
          now.getTime() + REQUEST_HOLD_EXTENSION_MS
        );
        const claimed = await tx.booking.updateMany({
          where: {
            id: booking.id,
            status: BookingStatus.PENDING,
            nonMemberHoldUntil: booking.nonMemberHoldUntil,
          },
          data: { nonMemberHoldUntil: extendedHoldUntil },
        });

        return claimed.count > 0
          ? {
              type: "extended_request_hold",
              booking,
              extendedHoldUntil,
            }
          : { type: "already_processed" };
      }

      // #1967: a split non-member child whose parent paid via Internet Banking
      // (switch-at-pay) has no saved card and is not request-origin, so it
      // cannot be auto-charged. Rather than stranding the guests unsettled (the
      // old missing_payment_method → log-only path), reuse the #707 tokenised
      // PaymentLink so the member can settle their guests' portion. Mirror the
      // request-origin path: extend the hold to stop 15-minute churn, mint the
      // link (idempotently), email the member once per mint, and alert admins
      // on every extension run while unsettled. The child stays PENDING and
      // holds no capacity, exactly as before.
      //
      // Genuine #738 split children only: a #796 group joiner also carries
      // parentBookingId (the organiser's booking) but always has a
      // GroupBookingJoin row written atomically at creation. Joiners keep the
      // pre-existing missing_payment_method behaviour below — their guest
      // wording, payment link (minted at join for EACH_PAYS_OWN) and
      // organiser-settlement flows are a different machine.
      if (isSplitGuestPortion(booking)) {
        // #1967 FIX-1: only treat the guest portion as settleable-by-link when
        // the parent (the member's own place) is genuinely settled without a
        // saved card — an Internet Banking payment on a live parent (the
        // switch-at-pay flips the parent to CONFIRMED with an IB-source
        // payment), or a parent already in a settled/settling status. An
        // abandoned-card PAYMENT_PENDING parent also reaches here with no
        // saved card, but then the member's own place is unpaid: emailing
        // "pay for your guests" would assert false facts and let the guest
        // portion settle ahead of the member's own place.
        const parent = booking.parentBooking;
        const parentIsLive =
          parent != null &&
          parent.deletedAt == null &&
          parent.status !== BookingStatus.CANCELLED &&
          parent.status !== BookingStatus.BUMPED;
        const parentSettledWithoutCard =
          parentIsLive &&
          (parent.payment?.source === PaymentSource.INTERNET_BANKING ||
            parent.status === BookingStatus.CONFIRMED ||
            parent.status === BookingStatus.PAID ||
            parent.status === BookingStatus.COMPLETED);

        // #1993 Part A (Option 1) — terminal state. Once the child's check-in
        // day has ended, stop extending/re-minting and auto-cancel the still-
        // unsettled guest portion. Use the SAME boundary the link-mint stop
        // uses (payment-link-split-guest.ts:mintSplitGuestPaymentLinkIfAbsent) so the two
        // can never disagree about "check-in has passed". The child holds no
        // capacity, so this is bookkeeping + notification: a guarded
        // PENDING -> CANCELLED CAS (count 0 => a payment won the lock seconds
        // earlier: already_processed, safe), then link revocation and bed
        // reconcile, all in this tx, with the two notices recorded as owed
        // (#5433 PR 4). The CANCELLED narrative event fires post-commit (the
        // event must not sit in-tx — see booking-events.ts). A PAID child is
        // never here (not PENDING); the parent is never touched; no Xero void
        // (an unsettled child has no invoice).
        if (checkInDayEnded) {
          const cancelled = await tx.booking.updateMany({
            where: { id: booking.id, status: BookingStatus.PENDING },
            data: {
              status: BookingStatus.CANCELLED,
              nonMemberHoldUntil: null,
            },
          });
          if (cancelled.count === 0) {
            return { type: "already_processed" };
          }

          await reconcileBedAllocationsForBookingWithGlobalLockHeld({
            bookingId: booking.id,
            db: tx,
            previousRange: {
              checkIn: booking.checkIn,
              checkOut: booking.checkOut,
            },
          });

          await revokePaymentLinksForBooking(booking.id, tx);
          // #3611: nothing was paid, so nothing is kept; the stay's ledger lines are
          // reversed if a reversed mark-paid left it confirmed there (lock(1) above).
          await postCancellationLedgerLines({ store: tx, journal, bookingId: booking.id, lodgeId: booking.lodgeId, keptCents: 0, site: "confirm-pending:child-hold-ended" });
          // #5433 PR 4 (CP-5): both owed until sent, the wording fact in their payload; the last write.
          const parentUnpaid = !parentSettledWithoutCard;
          const owed = await recordHoldEndedNoticesOwed(tx, { ended: "split-guest", bookingId: booking.id, parentUnpaid });

          // The CANCELLED narrative event is recorded POST-COMMIT (below), not
          // here: booking-events.ts documents recordBookingEvent as a
          // post-commit write on the base client, because a failed INSERT
          // inside a Postgres transaction aborts the whole transaction — an
          // in-tx narrative failure would poison this tx and block the cancel.
          // The sibling terminal paths' narrative events (confirmed_zero, the
          // group settlement reaper) record post-commit; match them.
          return {
            type: "split_child_terminal_cancelled",
            booking,
            parentUnpaid,
            owed,
          };
        }

        const extendedHoldUntil = new Date(
          now.getTime() + REQUEST_HOLD_EXTENSION_MS
        );
        const claimed = await tx.booking.updateMany({
          where: {
            id: booking.id,
            status: BookingStatus.PENDING,
            nonMemberHoldUntil: booking.nonMemberHoldUntil,
          },
          data: { nonMemberHoldUntil: extendedHoldUntil },
        });
        if (claimed.count === 0) {
          return { type: "already_processed" };
        }

        if (!parentSettledWithoutCard) {
          return {
            type: "split_child_parent_unpaid",
            booking,
            extendedHoldUntil,
          };
        }

        // #2258: decide BEFORE minting. Minting first and discovering the
        // withhold at send time would revoke-and-re-mint on every run —
        // unbounded PaymentLink/EmailLog churn whose repeats bury the withholds
        // an operator actually needs to see in the booking's withheld list. A
        // withhold is not a delivery failure to retry: nothing changes until an
        // admin clears the switch.
        const emailGate = await tx.booking.findUnique({
          where: { id: booking.id },
          select: { noEmails: true, noEmailsAt: true },
        });
        if (emailGate?.noEmails) {
          return {
            type: "split_child_payment_link",
            booking,
            extendedHoldUntil,
            mintedLink: null,
            owedLink: null,
            emailWithheld: true,
            noEmailsAt: emailGate.noEmailsAt,
          };
        }

        // Mint only when no active (unexpired) link exists; a pre-existing
        // active link means a prior run already emailed the member.
        const mintedLink = await mintSplitGuestPaymentLinkIfAbsent(
          tx,
          { id: booking.id, checkIn: booking.checkIn },
          clubZone
        );
        // #5433 PR 4 (CP-6): the link's email is owed until sent, keyed by the link (never its token); the last write.
        const owedLink = mintedLink && (await recordSplitGuestPaymentLinkOwed(tx, { bookingId: booking.id, paymentLinkId: mintedLink.paymentLinkId }));

        return {
          type: "split_child_payment_link",
          booking,
          extendedHoldUntil,
          mintedLink,
          owedLink,
          emailWithheld: false,
          noEmailsAt: null,
        };
      }

      return { type: "missing_payment_method", booking };
    }

    // Before the claim, so a refused charge writes no status, no attempt row.
    const refusal = localChargeRefusal(format, savedCardChargeCents(booking));
    if (refusal) return { type: "charge_refused", booking, refusal };

    const claimed = await tx.booking.updateMany({
      where: { id: booking.id, status: BookingStatus.PENDING },
      data: {
        // Claim capacity before the external Stripe call. CONFIRMED is a
        // capacity-holding, payment-owed status; it is released back to PENDING
        // if the saved-card charge cannot complete.
        status: BookingStatus.CONFIRMED,
        savedCardClaimAt: new Date(), // the claim's own time, not the run's start, so its age is true (#4993)
        nonMemberHoldUntil: null,
      },
    });
    if (claimed.count === 0) {
      logger.info(
        { bookingId: booking.id, job: "confirmPendingBookings" },
        "Booking already processed by another handler"
      );
      return { type: "already_processed" };
    }

    // #2576 §9. This is "payment completion" on the owner's list of paths that must
    // re-read the hosting facts at confirmation, and it is the one that CANNOT
    // refuse: the claim is what reserves the bed before the saved-card charge, so
    // throwing here would fail the cron item rather than tell anybody anything, and
    // §8 names automated status transitions and payment lifecycle among the changes
    // that cannot reasonably be blocked. So the obligation to look is recorded with
    // the claim — inside this transaction, under the same per-lodge capacity lock
    // every coverage-removing path takes, which is what closes §9's confirm-while-
    // source-removed race — and the drain re-reads the committed facts afterwards.
    //
    // Safe against the RELEASE below (a charge that does not complete puts the
    // booking back to PENDING): `reconcileSameOwnerCoverageIncident` opens an
    // incident only for a booking whose status is confirmed active attendance, so a
    // released claim drains to nothing rather than to a false emergency.
    await enqueueOwnHostingCoverageReevaluation(booking.id, tx, {
      cause: "SYSTEM_CHANGE",
    });

    // #1967 FIX-6: the auto-charge claim supersedes any outstanding /pay link
    // (e.g. one minted while no card was on file, before a card appeared on
    // the parent). Revoke inside the claim transaction — under the same lodge
    // lock the /pay intent path re-reads the link beneath — so the tokenised
    // link and the saved-card charge can never both be live settlement paths.
    // Mirrors the bump path's revocation above.
    await revokePaymentLinksForBooking(booking.id, tx);

    await reconcileBedAllocationsForBookingWithGlobalLockHeld({
      bookingId: booking.id,
      db: tx,
      previousRange: {
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
      },
    });

    // #3269: the card is charged from the returned object; the claim writes
    // only the customer onto this row (`savedPaymentMethodRowStamp`), so it can
    // neither launder a parent's pm nor resurrect one a concurrent replacement
    // mint just cleared.
    const rowStamp = savedPaymentMethodRowStamp(savedPayment);
    const chargeCents = savedCardChargeCents(booking);
    const payment = await tx.payment.upsert({
      where: { bookingId: booking.id },
      create: {
        bookingId: booking.id,
        amountCents: chargeCents,
        status: PaymentStatus.PENDING,
        ...rowStamp,
      },
      update: {
        amountCents: chargeCents,
        status: PaymentStatus.PENDING,
        ...rowStamp,
      },
    });

    // #3267 (`INV-PAY-055`): the attempt is made durable HERE, under lock(1)
    // and the lodge lock, after the CONFIRMED claim and the Payment upsert. An
    // earlier unresolved attempt on this card is replayed rather than repeated;
    // one on a since-replaced card is ended (its intent cancelled post-commit);
    // a row already holding captured cash THROWS, which rolls this whole claim
    // back — the cron's catch alerts on it by type.
    const attempt = await beginSavedCardChargeAttempt(tx, {
      paymentId: payment.id,
      bookingId: booking.id,
      amountCents: chargeCents,
      card: savedPayment,
      reason: SAVED_CARD_CHARGE_REASON.cron,
    });

    return {
      type: "claimed_for_charge",
      booking,
      payment: savedPayment,
      paymentId: payment.id,
      previousHoldUntil: booking.nonMemberHoldUntil,
      attempt,
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

async function releaseChargeClaim(
  claim: Extract<HoldResolution, { type: "claimed_for_charge" }>
) {
  const outcome = await runSavedCardClaimRelease((tx) => releaseSavedCardChargeClaim(tx, {
    bookingId: claim.booking.id,
    restoreHoldUntil: claim.previousHoldUntil,
    previousRange: { checkIn: claim.booking.checkIn, checkOut: claim.booking.checkOut },
  }), { bookingId: claim.booking.id, lodgeId: claim.booking.lodgeId });
  // #5704: what the release did, as the officer routes read it (#5346). A
  // committed release that found the booking paid or cancelled handed nothing
  // back, and #3268's alert must not call that booking pending.
  return savedCardReleaseOutcome(outcome);
}

/**
 * #1992 (Option 1) — best-effort Stripe-side cancellation of any in-flight
 * /pay link PaymentIntent the auto-charge claim just superseded, closing the
 * residual #1967 double-charge window: a link intent minted (client secret
 * already in the member's browser) BEFORE the claim revoked the booking's
 * links can otherwise still be confirmed after the saved card is charged.
 *
 * Ordering — runs AFTER the claim transaction commits (Stripe calls never run
 * inside a database transaction) and BEFORE the saved-card charge:
 *   - The claim revoked the booking's links under the lodge lock and the /pay
 *     intent path re-reads the link under that same lock (#1967 FIX-6), so no
 *     NEW link-intent mint can START after the claim. That does NOT freeze the
 *     swept set at claim time: a mint that passed the link re-read just before
 *     the claim records its PaymentTransaction row only after its Stripe
 *     round-trip, outside the lodge lock, so the row can land after this
 *     sweep's findMany and be missed entirely. The sweep is best-effort
 *     narrowing of the window, nothing more; Option 2 (the #1992
 *     duplicate-capture auto-refund below) is the authoritative backstop and
 *     must never be removed as "redundant".
 *   - Cancelling before the charge minimises the window in which the member's
 *     browser can still capture. A cancel that LOSES that race (the intent
 *     already succeeded → not cancellable, or the cancel API errors against a
 *     parallel confirm) is expected: the charge proceeds and the succeeded
 *     link intent's webhook lands on the then-PAID booking, where the #1992
 *     duplicate-capture auto-refund in markBookingPaymentSucceeded is the
 *     backstop for whichever capture arrives second.
 *   - The sweep EXCLUDES every saved-card charge ATTEMPT row — matched by its
 *     `reference` carrying `SAVED_CARD_CHARGE_KEY_PREFIX` (#3267), whichever
 *     of the three charge paths minted it. The claim that just committed has
 *     already decided what to do with those rows under both locks
 *     (`beginSavedCardChargeAttempt`): a still-unresolved one on this card IS
 *     this run's attempt and is about to be asked about, so cancelling its
 *     intent here would cancel this run's own charge; one on a replaced card
 *     has already been ended and its intent is cancelled by
 *     `chargeSavedCardAttempt` before it charges, not here. Before #3267 this
 *     exclusion matched two `reason` literals, which never covered the admin
 *     route's rows at all.
 *   - It also excludes, BY ID, the one row the claim chose to REPLAY. A row
 *     that is not an attempt row can still be this run's attempt: an
 *     unresolved row naming an intent on the very card about to be charged —
 *     a LEGACY row minted under the shared key before #3267 (reason set, no
 *     `reference`), or a /pay link intent the member is paying with that same
 *     saved card — is this booking's money in flight on this card, so the
 *     claim replays it by retrieve. Sweeping it would cancel the intent this
 *     run is waiting on, and at the deploy a legacy `processing` intent would
 *     be swept, found uncancellable, and charged beside.
 *   - A legacy shared-key row on ANOTHER card needs no exclusion clause: the
 *     claim has already ENDED it (`isLegacySharedKeyChargeRow`), so it is
 *     FAILED before this query runs and the status filter drops it. Its intent
 *     belongs to `chargeSavedCardAttempt`, which retrieves it and waits on a
 *     live one rather than cancelling blind.
 *
 * Deliberately Stripe-side only and best-effort (no durable
 * CANCEL_PAYMENT_INTENT recovery operation): the durable cancel path's
 * succeeded-intent handoff mints its own superseded-payment refund, which
 * would race the #1992 duplicate-capture refund for the same money under
 * different Stripe keys. Losing a transient cancel here only re-opens the
 * window Option 2 already covers. Local ledger state is left to the
 * payment_intent.canceled webhook, as with every other cancelled intent.
 */
async function cancelSupersededLinkIntentsBestEffort(
  claim: Extract<HoldResolution, { type: "claimed_for_charge" }>
) {
  const bookingId = claim.booking.id;
  try {
    const inFlightIntents = await prisma.paymentTransaction.findMany({
      where: {
        paymentId: claim.paymentId,
        kind: PaymentTransactionKind.PRIMARY,
        source: PaymentSource.STRIPE,
        status: { in: [...OPEN_INTENT_TRANSACTION_STATUS_LIST] },
        stripePaymentIntentId: { not: null },
        amountCents: { gt: 0 },
        // Never the row this run is REPLAYING (#3267): a legacy shared-key row
        // or a same-card link intent carries no attempt key, but when the claim
        // chose it as this run's attempt (`isChargeInFlightOnThisCard`) it is
        // about to be retrieved, and cancelling it here would cancel the very
        // intent this run is waiting on.
        id: { not: claim.attempt.attemptRowId },
        // Never a saved-card charge attempt row (#3267) — this cron's own,
        // the admin route's or charge-saved-method's, recognised by the key
        // prefix on `reference` (see the ordering note above); a link intent's
        // row, with no reference, is kept.
        ...NOT_SAVED_CARD_CHARGE_ATTEMPT_ROW_WHERE,
      },
      select: { id: true, stripePaymentIntentId: true },
    });

    for (const transaction of inFlightIntents) {
      if (!transaction.stripePaymentIntentId) {
        continue;
      }
      try {
        const canceled = await cancelPaymentIntentIfCancellable(
          transaction.stripePaymentIntentId
        );
        if (canceled) {
          logger.info(
            {
              bookingId,
              paymentIntentId: transaction.stripePaymentIntentId,
              job: "confirmPendingBookings",
            },
            "Cancelled an in-flight payment-link intent superseded by the saved-card auto-charge (#1992)"
          );
        } else {
          // Expected race: the member's confirm won (intent succeeded) or the
          // intent already reached a terminal state. The #1992
          // duplicate-capture auto-refund covers a succeeded duplicate.
          logger.info(
            {
              bookingId,
              paymentIntentId: transaction.stripePaymentIntentId,
              job: "confirmPendingBookings",
            },
            "Superseded payment-link intent was not cancellable (likely already succeeded); duplicate-capture reconciliation is the backstop (#1992)"
          );
        }
      } catch (cancelErr) {
        logger.error(
          {
            err: cancelErr,
            bookingId,
            paymentIntentId: transaction.stripePaymentIntentId,
            job: "confirmPendingBookings",
          },
          "Failed to cancel a superseded payment-link intent; proceeding with the saved-card charge (best-effort, #1992)"
        );
      }
    }
  } catch (lookupErr) {
    logger.error(
      { err: lookupErr, bookingId, job: "confirmPendingBookings" },
      "Failed to look up in-flight payment-link intents before the saved-card charge (best-effort, #1992)"
    );
  }
}

/**
 * Process provisional bookings that have reached their hold deadline.
 *
 * For each PENDING booking where nonMemberHoldUntil <= now():
 * 1. Re-check bed availability under the booking advisory lock.
 * 2. If beds are unavailable (for an approved request, which holds its beds, only
 *    when the lodge's capacity was cut, `INV-ADDPAY-007`), cancel the provisional booking, revoke payment
 *    links, and send the no-charge bump/cancellation email and the officers'
 *    alert, both recorded as owed in the cancel's transaction and swept by a
 *    later run if this one stops first (#5407, #5433, `owed-notice/`).
 *    A child's night with no agreed adult that no officer has decided then opens a
 *    review and stops there (`INV-HOST-058`); an approved one carries on next run.
 * 3. If beds are available and a saved payment method exists, claim capacity,
 *    charge off-session, then move to PAID and queue the booking's Xero invoice.
 *    A booking with nothing to pay moves straight to PAID. Either way the
 *    member's confirmation is recorded as owed with the PAID claim (#5433).
 * 4. If the booking is request-origin and has no saved card, keep the #707
 *    payment-link path alive by extending the follow-up hold and alerting admins
 *    on a capped cadence — until the check-in day has ended, at which point the
 *    still-unpaid booking is auto-cancelled, its held capacity released, and the
 *    requester + admins are given a terminal notice (#2012).
 *
 * Every notice a committed change here owes the member, and every one-off
 * officers' notice, is recorded as owed in that change's own transaction and
 * swept by a later run if this one stops first (#5433, `owed-notice/`). The
 * recurring officer reminders (an extended request hold, an unpaid split guest
 * portion) are not: the next due reminder goes out anyway.
 */
export async function confirmPendingBookings(): Promise<CronConfirmResult> {
  // The club's format (#3565), once per run: never per amount, never inside a transaction.
  const format = await clubFormatValues();
  const now = new Date();

  // ONE settings read per run, outside every transaction, so no lock waits on
  // it and two bookings in one tick share a club day (`payment-link-expiry.ts`).
  const clubZone = await readClubTimeZoneOutsideRequest();
  const journal = await resolveBookingMoneyPostingContext({ zone: clubZone }); // #4627: likewise once per run
  let yearEndMonth: number | undefined; // #5604: once per run, outside transactions, lazily at the first settle

  // #4993: first hand stale saved-card claims back to PENDING, with their hold
  // at the claim time, so the pass below selects and replays them this run.
  const recovery = await recoverStaleSavedCardClaims(now);

  // Find all PENDING bookings past their hold deadline, including split
  // non-member child bookings (#738). Process oldest first so older provisional
  // non-member windows resolve before newer competing holds. ALP-1431: with them go the
  // holds whose last non-member has left, which have no hold date, in the same order.
  const pendingBookings = await prisma.booking.findMany({
    where: {
      OR: [{ status: BookingStatus.PENDING, nonMemberHoldUntil: { lte: now } }, undatedHoldWhere(dateOnlyInstantOf(clubCalendarDateOf(now, clubZone)))],
    },
    include: pendingBookingInclude,
    orderBy: { createdAt: "asc" },
  });

  const result: CronConfirmResult = {
    confirmedBookingIds: [],
    bumpedBookingIds: [],
    cancelledBookingIds: [],
    partialBumpedBookingIds: [],
    failedBookingIds: [...recovery.failedBookingIds],
    owedNotices: await drainOwedNotices(now, { ...CONFIRM_PENDING_OWED_NOTICE_CAP, job: "confirmPendingBookings" }),
  };

  for (const candidate of pendingBookings) {
    let chargeAttempted = false;
    let paymentSucceeded = false;
    let claimForCharge: Extract<
      HoldResolution,
      { type: "claimed_for_charge" }
    > | null = null;
    let paymentIntentId = candidate.payment?.stripePaymentIntentId || "N/A";

    try {
      const resolution = await resolveHoldWindowUnderLock(
        candidate.id,
        now,
        clubZone,
        format,
        journal
      );

      if (resolution.type === "already_processed") {
        continue;
      }

      if (resolution.type === "opened_review") {
        logger.info(
          { bookingId: resolution.booking.id, job: "confirmPendingBookings" },
          "A child has a night with no adult; the booking waits for an officer's review"
        );
        await deliverReviewWaitingNotice(resolution.owed);
        continue;
      }

      if (resolution.type === "bumped") {
        result.bumpedBookingIds.push(resolution.booking.id);
        // The BUMPED event (issue #740) committed with the bump (#5433 PR 4).
        triggerWaitlistProcessing(resolution.booking, format);
        await deliverBumpNotices(resolution.booking, resolution.owed);
        continue;
      }

      if (resolution.type === "free_hold_settled" || resolution.type === "free_hold_lodge_full") {
        await finishUndatedHold(resolution, result, format);
        continue;
      }

      if (resolution.type === "confirmed_zero") {
        result.confirmedBookingIds.push(resolution.booking.id);
        await recordBookingEvent({
          bookingId: resolution.booking.id,
          type: BookingEventType.NON_MEMBER_CONFIRMED,
          amountCents: 0,
        });
        // #5433 PR 4 (CP-1): the claim always owed it (a fresh PAID), so the marker it wrote, or null when it could not
        // be keyed (sent unkeyed, as before), goes through the one sequence: the invoice first, then the confirmation.
        await queueInvoiceAndDeliverPaidConfirmation({ outcome: "paid", paidConfirmation: resolution.paidConfirmation }, { bookingId: resolution.booking.id,
          format, job: "confirmPendingBookings", queueInvoice: () => queueXeroInvoice(resolution.booking.id, "Xero invoice queued for $0 booking") });
        continue;
      }

      if (resolution.type === "extended_request_hold") {
        // #2012 — cap the previously-every-run admin alert to the same derived
        // cadence #1993 Part B applies to the split-settlement stream:
        // extension windows 1, 2, 3, then every 7th. The extension CAS upstream
        // already fired exactly once for this window, so this decision is
        // idempotent across cron reruns. The helpers are shared, generic
        // ~2-day-window functions (keyed on REQUEST_HOLD_EXTENSION_MS, the
        // request-hold constant) — no rename, so the split-settlement call
        // sites stay byte-equivalent.
        const extensionNumber = splitSettlementExtensionNumber(
          await resolveOriginalHoldExpiry(resolution.booking),
          now
        );
        if (shouldAlertOnSplitSettlementExtension(extensionNumber)) {
          try {
            await sendAdminBookingRequestHoldExpiredEmail({
              requesterName: `${bookingOwner(resolution.booking).member.firstName} ${bookingOwner(resolution.booking).member.lastName}`,
              checkIn: resolution.booking.checkIn,
              checkOut: resolution.booking.checkOut,
              guestCount: resolution.booking.guests.length,
              totalCents: resolution.booking.finalPriceCents,
              holdUntil: resolution.extendedHoldUntil,
            }, format);
          } catch (emailErr) {
            logger.error(
              {
                err: emailErr,
                bookingId: resolution.booking.id,
                job: "confirmPendingBookings",
              },
              "Failed to send admin hold-expired alert"
            );
          }
        }
        continue;
      }

      if (resolution.type === "request_hold_terminal_cancelled") {
        // #2012 — the guarded cancel, bed reconcile (capacity RELEASED), promo
        // cleanup and link revocation already committed under the lodge lock.
        // Post-commit, outside any transaction: record the CANCELLED narrative
        // event (kept OUT of the tx per booking-events.ts — an in-tx INSERT
        // failure would abort the whole transaction and block the cancel), tell
        // the requester their approved booking was released (nothing charged),
        // send ONE dedicated final admin notice, and wake the waitlist for the
        // freed beds. None of the four is load-bearing for the transition — a
        // failure is logged, never retried into a double-cancel. The two
        // notices are owed notices (#5433 PR 4): a later sweep sends either
        // one this run did not.
        result.cancelledBookingIds.push(resolution.booking.id);

        await recordBookingEvent({
          bookingId: resolution.booking.id,
          type: BookingEventType.CANCELLED,
          reason:
            "The booking created from a public booking request was still unpaid at the end of the check-in day, so it was automatically cancelled and its held beds released. No payment was taken.",
          snapshot: { autoCancelledPastCheckIn: true },
        });

        // #5433 PR 4 (CP-4): the requester's email, then the officers' notice,
        // from the markers the cancel wrote; a later sweep sends what this misses.
        await deliverHoldEndedNotices(resolution.booking, resolution.owed, format, "confirmPendingBookings");

        triggerWaitlistProcessing(resolution.booking, format);
        continue;
      }

      if (resolution.type === "split_child_terminal_cancelled") {
        // #1993 Part A — the guarded cancel, link revocation and bed reconcile
        // already committed under the lodge lock. Post-commit, outside any
        // transaction: record the CANCELLED narrative event (kept OUT of the
        // tx per booking-events.ts — an in-tx INSERT failure would abort the
        // whole transaction and block the cancel), tell the member the
        // provisional guest portion was cancelled (nothing ever charged; their
        // own booking untouched), and send ONE dedicated final admin notice.
        // None of the three is load-bearing for the transition — a failure is
        // logged, never retried into a double-cancel. The two notices are owed
        // notices (#5433 PR 4): a later sweep sends either one this run did not.
        result.cancelledBookingIds.push(resolution.booking.id);

        await recordBookingEvent({
          bookingId: resolution.booking.id,
          type: BookingEventType.CANCELLED,
          reason:
            "The guest portion was still unpaid at the end of the check-in day, so the provisional guest booking was automatically cancelled. No payment was taken.",
          snapshot: { autoCancelledPastCheckIn: true },
        });

        // #5433 PR 4 (CP-5): the member's email, then the officers' notice,
        // from the markers the cancel wrote; a later sweep sends what this misses.
        await deliverHoldEndedNotices(resolution.booking, resolution.owed, format, "confirmPendingBookings");

        triggerWaitlistProcessing(resolution.booking, format);
        continue;
      }

      if (resolution.type === "split_child_payment_link") {
        // Member email: only the run that minted a fresh link sends one (a
        // null mintedLink means an active link exists and the member was
        // emailed on a prior run — idempotent across cron re-runs). If the
        // send throws or is suppressed, the raw token dies with this run, so
        // the just-minted link is revoked (by id, so a concurrent on-demand
        // re-mint's newer link survives) — the next extension run then
        // re-mints and re-sends instead of stalling forever behind a stale
        // active-link sentinel. Since #5433 PR 4 the email is owed from the
        // mint's commit, so a stop before it is sent is recovered by a later
        // sweep (`split-guest-payment-link-notice.ts`).
        // What the admin alert below says became of the link (#5489).
        let linkOutcome: SplitSettlementLinkOutcome;
        if (resolution.emailWithheld) {
          linkOutcome = "withheld";
          // #2258: nothing minted, nothing sent. Record the withhold ONCE per
          // booking (this cron re-drives every run, and a per-run row would
          // flood the booking's withheld list), then fall through to the admin
          // alert below so an operator still learns the portion is unpaid.
          await recordWithheldBookingEmail({
            bookingId: resolution.booking.id,
            templateName: SPLIT_GUEST_PAYMENT_LINK_TEMPLATE,
            subject: "Pay for your guests to confirm their place",
            to: bookingOwner(resolution.booking).member.email,
            detail:
              'Withheld: this booking has the "No emails" switch turned on. No payment link was created.',
            once: true,
            // Scope the once-check to THIS episode, so a re-enable records afresh.
            sinceAt: resolution.noEmailsAt,
          }).catch((err) =>
            logger.error(
              { err, bookingId: resolution.booking.id, job: "confirmPendingBookings" },
              "Failed to record the withheld split guest payment link email"
            )
          );
          logger.warn(
            { bookingId: resolution.booking.id, job: "confirmPendingBookings" },
            'Skipped minting a split guest payment link: the booking has "No emails" turned on'
          );
        } else if (resolution.mintedLink) {
          // #5433 PR 4 (CP-6): sent from the owed marker the mint wrote, keyed
          // by the link; an undelivered email has its link revoked as before,
          // and a later sweep re-mints one whose first attempt never finished.
          // A link that could not key a marker is sent unkeyed, as before.
          linkOutcome = await deliverSplitGuestPaymentLink(
            resolution.owedLink,
            { booking: resolution.booking, link: resolution.mintedLink, format },
            "confirmPendingBookings"
          );
        } else {
          // Nothing minted: an earlier link is active, unless the check-in day
          // ended during this run, when no link works any more.
          linkOutcome = isBornExpired(paymentLinkExpiryForCheckIn(resolution.booking.checkIn, clubZone), new Date()) ? "not-delivered" : "earlier-link-active";
        }

        // Admin alert: #1993 Part B caps the previously-every-run cadence to
        // extension windows 1, 2, 3, then every 7th. The extension CAS upstream
        // already fired exactly once for this window, so this decision is
        // idempotent across cron reruns.
        const extensionNumber = splitSettlementExtensionNumber(
          await resolveOriginalHoldExpiry(resolution.booking),
          now
        );
        if (shouldAlertOnSplitSettlementExtension(extensionNumber)) {
          try {
            await sendAdminSplitSettlementUnpaidAlert({
              memberName: `${bookingOwner(resolution.booking).member.firstName} ${bookingOwner(resolution.booking).member.lastName}`,
              checkIn: resolution.booking.checkIn,
              checkOut: resolution.booking.checkOut,
              guestCount: resolution.booking.guests.length,
              totalCents: resolution.booking.finalPriceCents,
              holdUntil: resolution.extendedHoldUntil,
              linkOutcome,
            }, format);
          } catch (alertErr) {
            logger.error(
              {
                err: alertErr,
                bookingId: resolution.booking.id,
                job: "confirmPendingBookings",
              },
              "Failed to send admin split-settlement unpaid alert"
            );
          }
        }
        continue;
      }

      if (resolution.type === "split_child_parent_unpaid") {
        // The member's own (parent) booking is unpaid, so no guest payment
        // link was minted or emailed. Keep the legacy missing-payment-method
        // observability (error log + failed id) and alert admins once per
        // hold extension — the extension claim is the dedupe across the
        // 15-minute cron cadence.
        logger.error(
          { bookingId: resolution.booking.id, job: "confirmPendingBookings" },
          "Split child booking has no saved payment method and its parent booking is unsettled - cannot auto-confirm or issue a guest payment link"
        );
        result.failedBookingIds.push(resolution.booking.id);
        // #1993 Part B — same derived cadence as the payment-link branch, so a
        // parent-unpaid split child no longer alerts admins every extension run.
        const extensionNumber = splitSettlementExtensionNumber(
          await resolveOriginalHoldExpiry(resolution.booking),
          now
        );
        if (shouldAlertOnSplitSettlementExtension(extensionNumber)) {
          try {
            await sendAdminSplitSettlementUnpaidAlert({
              memberName: `${bookingOwner(resolution.booking).member.firstName} ${bookingOwner(resolution.booking).member.lastName}`,
              checkIn: resolution.booking.checkIn,
              checkOut: resolution.booking.checkOut,
              guestCount: resolution.booking.guests.length,
              totalCents: resolution.booking.finalPriceCents,
              holdUntil: resolution.extendedHoldUntil,
              linkOutcome: "parent-unpaid",
            }, format);
          } catch (alertErr) {
            logger.error(
              {
                err: alertErr,
                bookingId: resolution.booking.id,
                job: "confirmPendingBookings",
              },
              "Failed to send admin split-settlement unpaid alert"
            );
          }
        }
        continue;
      }

      if (resolution.type === "charge_refused") {
        // Alerted on the refusal cadence, anchored on when the charge fell due,
        // never every run; the booking stays PENDING until the cause is fixed.
        const due = await savedCardChargeDueAtForBooking(resolution.booking, resolution.booking.nonMemberHoldUntil);
        const alert = shouldAlertOnSavedCardChargeRefusal(due, now);
        logger.error({ bookingId: resolution.booking.id, alert, job: "confirmPendingBookings" }, `Did not charge a saved card: ${resolution.refusal.message}`);
        result.failedBookingIds.push(resolution.booking.id);
        if (alert) {
          sendAdminPaymentFailureAlert({
            memberName: `${bookingOwner(resolution.booking).member.firstName} ${bookingOwner(resolution.booking).member.lastName}`,
            checkIn: resolution.booking.checkIn,
            checkOut: resolution.booking.checkOut,
            amountCents: savedCardChargeCents(resolution.booking),
            errorMessage: resolution.refusal.message,
            paymentIntentId: resolution.booking.payment?.stripePaymentIntentId ?? "N/A",
          }, format).catch((alertErr) =>
            logger.error({ err: alertErr, bookingId: resolution.booking.id }, "Failed to send admin payment failure alert"),
          );
        }
        continue;
      }

      if (resolution.type === "missing_payment_method") {
        logger.error(
          { bookingId: resolution.booking.id, job: "confirmPendingBookings" },
          "Booking has no saved payment method - cannot auto-confirm"
        );
        result.failedBookingIds.push(resolution.booking.id);
        continue;
      }

      claimForCharge = resolution;

      // #1992 (Option 1) — the claim just revoked this booking's payment
      // links; also cancel any link PaymentIntent already minted from them
      // (best-effort, outside any transaction, before the charge — see the
      // helper's ordering analysis).
      await cancelSupersededLinkIntentsBestEffort(resolution);

      chargeAttempted = true;

      // #3267 (`INV-PAY-055`): the one charge call, keyed by the attempt row.
      // It first cancels (best-effort, outside any transaction) the intents of
      // earlier attempts the claim ended — a replaced or retired card — and
      // treats one found already captured as the answer. Then a fresh attempt
      // charges under its own key and a replay asks Stripe about the earlier
      // attempt instead of starting a second one. A DEFINITE refusal marks the
      // row FAILED before the throw reaches the catch below, which is what
      // lets #3268's retire null the row's card safely.
      const paymentIntent = await chargeSavedCardAttempt({
        format,
        attempt: resolution.attempt,
        bookingId: resolution.booking.id,
        memberId: bookingOwner(resolution.booking).memberId,
        amountCents: savedCardChargeCents(resolution.booking),
        card: resolution.payment,
      });
      paymentIntentId = paymentIntent.id;

      const paymentMethodId = stripeReferenceId(paymentIntent.payment_method);

      if (paymentIntent.status === "succeeded") {
        paymentSucceeded = true;

        await settleSavedCardChargeAttempt({ // #5240: flags new money for the settle below to consume
            journal,
          attemptRowId: resolution.attempt.attemptRowId,
          paymentId: resolution.paymentId,
          paymentIntent,
        });

        const reconciliation = await markBookingPaymentSucceeded({
      capturedAt: receiptCaptureTime(paymentIntent),
          format,
          bookingId: resolution.booking.id,
          paymentIntentId: paymentIntent.id,
          amountCents: paymentIntent.amount, yearEndMonth: (yearEndMonth ??= await refreshFinancialYearConfig()),
          paymentMethodId, owesPaidConfirmation: true, // #5433: delivered below, or by the sweep
        });

        if (
          reconciliation.outcome === "cancelled_refunded" ||
          reconciliation.outcome === "cancelled_refund_failed"
        ) {
          logger.warn(
            {
              bookingId: resolution.booking.id,
              paymentIntentId: paymentIntent.id,
              outcome: reconciliation.outcome,
              job: "confirmPendingBookings",
            },
            "Pending booking payment succeeded but final capacity claim failed"
          );
          result.failedBookingIds.push(resolution.booking.id);
          continue;
        }

        // #4300 (`INV-PAY-138`): superseded, so going back; nothing paid, so the
        // claim is released (beds and hold back to PENDING) for the next run.
        if (reconciliation.outcome === "superseded_capture") {
          // Never throws: a failed release is logged, audited and left for recovery.
          await releaseChargeClaim(resolution);
          result.failedBookingIds.push(resolution.booking.id);
          continue;
        }

        if (settledByAnotherCapture(reconciliation.outcome)) {
          // #1992 — the member's in-flight link intent won the race and had
          // already settled the booking; this saved-card charge was the
          // duplicate and was auto-refunded (or its refund is pending in the
          // recovery cron) or, #4211, kept for an admin to check by hand. The
          // booking IS settled, so it counts as confirmed, but the settling
          // path already sent the confirmation email and queued the Xero
          // invoice — repeating either here would double them up.
          logger.warn(
            {
              bookingId: resolution.booking.id,
              paymentIntentId: paymentIntent.id,
              outcome: reconciliation.outcome,
              job: "confirmPendingBookings",
            },
            reconciliation.outcome === "duplicate_capture_kept"
              ? "Auto-charge captured against a booking another payment already settled; with no usable record of which payment to keep, the charge was kept and admins were asked to check by hand"
              : "Auto-charge captured against a booking already settled by its payment link; the duplicate charge was handed to the #1992 auto-refund"
          );
          result.confirmedBookingIds.push(resolution.booking.id);
          continue;
        }

        result.confirmedBookingIds.push(resolution.booking.id);
        // #5433: the invoice first, then the owed confirmation, or the unkeyed fallback (PR 4, round 2).
        await queueInvoiceAndDeliverPaidConfirmation(reconciliation, { bookingId: resolution.booking.id, format, job: "confirmPendingBookings",
          queueInvoice: () => queueXeroInvoice(resolution.booking.id, "Xero invoice queued") });
      } else {
        const releaseOutcome = await runSavedCardClaimRelease(async (tx) => {
          // #3267: record the intent Stripe answered with on the attempt row
          // FIRST, in this locked release transaction, forward only: a
          // `requires_action` or `processing` answer stays PROCESSING for the
          // webhook — or the next attempt's retrieve — to resolve; a `canceled`
          // or failed-confirm intent goes FAILED so the next attempt is fresh;
          // and an answer a webhook has already overtaken (the intent captured
          // between the retrieve and these locks) is refused by the row's own
          // status guard and reported back as the row's status.
          const recorded = await settleSavedCardChargeAttempt({
            journal,
            attemptRowId: resolution.attempt.attemptRowId,
            paymentId: resolution.paymentId,
            paymentIntent,
            store: tx,
          });

          // Then re-read the claim under the locks. A booking no longer
          // CONFIRMED is not ours to hand back: the `succeeded` webhook has
          // settled it PAID in the meantime (the common case, and the reason the
          // record above is forward only), or another actor moved it. Either
          // way the status-guarded release below would match nothing, so say
          // so instead of releasing into the dark.
          const lockedBooking = await tx.booking.findUnique({
            where: { id: resolution.booking.id },
            select: { status: true },
          });
          if (lockedBooking?.status !== BookingStatus.CONFIRMED) {
            // PAID is the expected loser of that race and is not an anomaly.
            // Anything else — CANCELLED by another actor mid-charge, or a
            // status nobody can account for — is the case the pre-#3267 throw
            // used to surface: say so at error level and count the booking
            // failed, so it reaches the run's alert instead of passing in a
            // warning nobody reads.
            const expected = lockedBooking?.status === BookingStatus.PAID;
            const releaseLog = {
              bookingId: resolution.booking.id,
              paymentIntentId: paymentIntent.id,
              bookingStatus: lockedBooking?.status ?? null,
              ledgerStatus: recorded.ledgerStatus,
              job: "confirmPendingBookings",
            };
            if (expected) {
              logger.warn(
                releaseLog,
                "Pending-hold charge release found the booking already PAID; leaving it as it is — the webhook settled it while the charge was in flight (#3267)"
              );
            } else {
              logger.error(
                releaseLog,
                "Pending-hold charge release lost its CONFIRMED claim to another actor; leaving the booking as it is (#3267)"
              );
            }
            return { ...recorded, released: false, claimLost: !expected };
          }

          const released = await releaseSavedCardChargeClaim(tx, {
            bookingId: resolution.booking.id,
            restoreHoldUntil: resolution.previousHoldUntil,
            previousRange: { checkIn: resolution.booking.checkIn, checkOut: resolution.booking.checkOut },
          });
          return { ...recorded, released: released.released, claimLost: !released.released };
        }, { bookingId: resolution.booking.id, lodgeId: resolution.booking.lodgeId });
        // #4993: the release already logged and audited its failure; the
        // booking keeps its claim marker for the next run's recovery.
        if (!releaseOutcome.ok) {
          result.failedBookingIds.push(candidate.id);
          continue;
        }
        const settled = releaseOutcome.value;

        // A claim lost to an actor other than the settling webhook is an
        // anomaly a person has to look at (the pre-#3267 code threw for it):
        // count the booking failed so it reaches the run's alert.
        if (settled.claimLost) {
          result.failedBookingIds.push(candidate.id);
        }

        // Branch on what the LEDGER now says, not on the intent's status: the
        // settle above may have refused a stale answer in favour of a webhook's
        // later one, and the ledger's status is the one that is true.
        if (settled.ledgerStatus === PaymentStatus.FAILED) {
          logger.warn(
            {
              bookingId: resolution.booking.id,
              paymentIntentId: paymentIntent.id,
              paymentStatus: paymentIntent.status,
              job: "confirmPendingBookings",
            },
            "Saved-card charge attempt ended without a capture; the attempt is closed and the next run starts a fresh one (#3267)"
          );
        } else if (settled.ledgerStatus === PaymentStatus.SUCCEEDED) {
          logger.info(
            {
              bookingId: resolution.booking.id,
              paymentIntentId: paymentIntent.id,
              released: settled.released,
              job: "confirmPendingBookings",
            },
            "Saved-card charge attempt captured after the retrieve; the webhook settled it (#3267)"
          );
        } else {
          logger.info(
            {
              bookingId: resolution.booking.id,
              paymentStatus: paymentIntent.status,
              job: "confirmPendingBookings",
            },
            "Booking payment processing"
          );
        }
      }
    } catch (err) {
      if (err instanceof SavedCardChargeRefusedError) {
        // #3267: charging would be wrong — a captured PRIMARY row already
        // holds this booking's money while the booking is still PENDING, a
        // superseded capture's refund has not started or has stopped (#4300;
        // one not started is handed off just below), or an unanswered attempt's
        // key has outlived Stripe's replay window (`err.why`). The claim transaction rolled back (nothing was claimed,
        // nothing charged); this is an anomaly a person must resolve, so it is
        // logged at error level on EVERY run — and alerted on the #1993 cadence
        // (windows 1, 2, 3, then every 7th, once each), anchored on when this
        // cron could FIRST have observed the refusal, rather than eight times a
        // day until someone acts. That anchor is the later of the ledger row's
        // own timestamp and the charge's due date, because the charge arm does
        // not reach a booking until its hold expires; see
        // `shouldAlertOnSavedCardChargeRefusal` for what anchoring on the row
        // alone cost.
        const observableSince = new Date(
          Math.max(
            err.since.getTime(),
            (
              await savedCardChargeDueAtForBooking(
                candidate,
                candidate.nonMemberHoldUntil
              )
            ).getTime()
          )
        );
        const alert = shouldAlertOnSavedCardChargeRefusal(observableSince, now);
        logger.error(
          {
            bookingId: candidate.id,
            why: err.why,
            since: err.since,
            observableSince,
            paymentIntentId: err.paymentIntentId,
            attemptRowId: err.attemptRowId,
            alert,
            job: "confirmPendingBookings",
          },
          "Refused to charge a saved card (#3267)"
        );
        result.failedBookingIds.push(candidate.id);
        await handOffSupersededCaptureAfterRefusal(err);
        if (alert) {
          sendAdminPaymentFailureAlert({
            memberName: `${bookingOwner(candidate).member.firstName} ${bookingOwner(candidate).member.lastName}`,
            checkIn: candidate.checkIn,
            checkOut: candidate.checkOut,
            amountCents: savedCardChargeCents(candidate),
            errorMessage: err.message,
            paymentIntentId: err.paymentIntentId ?? paymentIntentId,
          }, format).catch((alertErr) =>
            logger.error(
              { err: alertErr, bookingId: candidate.id },
              "Failed to send admin payment failure alert"
            )
          );
        }
        continue;
      }

      logger.error(
        {
          err,
          bookingId: candidate.id,
          job: "confirmPendingBookings",
        },
        "Error processing pending booking"
      );

      // Only roll back the capacity claim when Stripe never confirmed a
      // successful charge. If Stripe succeeded, leave the booking in its
      // claimed state for webhook/admin recovery.
      // #3268, #5704: what the release actually did is threaded into the
      // terminal alert below, so it never says "stays pending" about a
      // booking that is stuck CONFIRMED and unpaid, paid, or cancelled.
      const release = claimForCharge && !paymentSucceeded ? await releaseChargeClaim(claimForCharge) : null;
      if (paymentSucceeded) {
        logger.error(
          { bookingId: candidate.id, job: "confirmPendingBookings" },
          "Stripe charge succeeded but local booking reconciliation failed; leaving booking claimed for webhook recovery"
        );
      }

      result.failedBookingIds.push(candidate.id);

      // Only emit a payment-failure alert when the Stripe charge attempt itself failed.
      if (chargeAttempted && !paymentSucceeded) {
        // #3268 — after the claim is released, ask whether a retry could ever
        // help. A permanently unusable card is TERMINAL: retire it (detached at
        // Stripe, cleared from every row carrying it), tell the member and the
        // admins once, and let the next run take the no-card path instead of
        // failing identically every three hours. Anything not recognised as
        // terminal — and any error inside this decision — keeps today's
        // release-alert-retry behaviour, so the classifier can only narrow the
        // retry loop (INV-PAY-054).
        let escalatedAsTerminal = false;
        if (claimForCharge && release) {
          try {
            const failure = classifySavedCardChargeFailure(err, {
              holdOverdueWindows: splitSettlementExtensionNumber(
                await savedCardChargeDueAt(claimForCharge),
                now
              ),
            });
            if (failure.outcome === "local_refusal") {
              // #3567 re-review: refused before Stripe was called; alert on the
              // refusal cadence only, and never retire the card for it.
              escalatedAsTerminal = !shouldAlertOnSavedCardChargeRefusal(
                await savedCardChargeDueAt(claimForCharge),
                now,
              );
            } else if (failure.outcome === "terminal") {
              await retireAndEscalateUnusableSavedCard({
                format,
                booking: claimForCharge.booking,
                paymentMethodId: claimForCharge.payment.stripePaymentMethodId,
                paymentIntentId,
                failure,
                release,
              });
              escalatedAsTerminal = true;
            }
          } catch (terminalErr) {
            logger.error(
              { err: terminalErr, bookingId: candidate.id, job: "confirmPendingBookings" },
              "Failed to classify or retire an unusable saved card; falling back to the retry alert (#3268)"
            );
          }
        }
        if (!escalatedAsTerminal) {
          sendAdminPaymentFailureAlert({
            memberName: `${bookingOwner(candidate).member.firstName} ${bookingOwner(candidate).member.lastName}`,
            checkIn: candidate.checkIn,
            checkOut: candidate.checkOut,
            amountCents: savedCardChargeCents(candidate),
            errorMessage: err instanceof Error ? err.message : String(err),
            paymentIntentId,
          }, format).catch((alertErr) =>
            logger.error(
              { err: alertErr, bookingId: candidate.id },
              "Failed to send admin payment failure alert"
            )
          );
        }
      }
    }
  }

  // #2576 §8/§9: settle whatever the claims above queued, now that every charge has
  // either completed or been released. Once per cycle rather than once per booking —
  // the drain is bounded and idempotent, and the general cron sweep runs it again
  // anyway, so this is the "immediate" attempt and not the guarantee.
  // Unfiltered and generously limited: this is a cron cycle over many members'
  // bookings, not one member's request, so there is no owner to scope it to.
  await settleHostingCoverageAfterCommit({ limit: 25, yearEndMonth });

  return result;
}

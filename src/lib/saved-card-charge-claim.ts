import "server-only";

import { BookingStatus, PaymentSource, PaymentStatus, type Prisma } from "@prisma/client";
import { createAuditLog } from "@/lib/audit";
import { reconcileBedAllocationsForBookingWithGlobalLockHeld } from "@/lib/bed-allocation-lifecycle";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import { getDefaultLodgeId } from "@/lib/lodges";
import logger from "@/lib/logger";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { isTransactionContention } from "@/lib/prisma-errors";
import { bookingStatusLabel } from "@/lib/status-colors";

/*
 * The durable side of the saved-card charge claim (#4993, `INV-PAY-158`).
 *
 * Every off-session saved-card charge claims its booking PENDING -> CONFIRMED
 * under the locks, then calls Stripe outside any transaction (#1418). The claim
 * stamps `Booking.savedCardClaimAt`; a release back to PENDING or a promotion to
 * PAID clears it. A booking still CONFIRMED with a marker older than
 * `SAVED_CARD_CLAIM_RECOVERY_AGE_MS` lost its in-memory compensation — the
 * process stopped mid-charge, or the release itself failed — and the next
 * `confirmPendingBookings` run hands it back to PENDING so the ordinary pass
 * replays the attempt by its own key.
 */

/**
 * Longer than any live claimer holds a claim: a Stripe request with its retries
 * and the superseded-intent cancels before it. Well inside the attempt ledger's
 * 23-hour key replay window, so a recovered claim replays rather than re-mints.
 */
export const SAVED_CARD_CLAIM_RECOVERY_AGE_MS = 30 * 60 * 1000;

/**
 * `docs/CONCURRENCY_AND_LOCKING.md` rule 1: a compensating transaction gets its
 * own budget. Two of the three releasers have a person waiting, so these match
 * waitlist-confirm's release (5s / 10s, two attempts). It is an `INV-LOCK-006`
 * exception to the shared lock(1) budget, stated at the transaction below.
 */
const RELEASE_BUDGET = { maxWait: 5_000, timeout: 10_000 } as const;
const RELEASE_ATTEMPTS = 2;
const RELEASE_RETRY_DELAY_MS = 250;

/**
 * What a person is told when a release lost both attempts (#5279, #5346). The
 * release transaction rolled back, with any attempt-row write made inside it,
 * so the booking keeps its marker and only the confirm-pending job's recovery
 * moves it: a run every three hours, for a marker older than
 * `SAVED_CARD_CLAIM_RECOVERY_AGE_MS`. That run hands the booking back and the
 * same run's pending pass charges it again by replaying the attempt, so this
 * promises neither "pending" nor "confirmed": the officer may find it paid.
 * Recovery skips a payment whose aggregate an earlier committed release left
 * PROCESSING (`RECOVERABLE_CLAIM_PAYMENT_STATUSES`), so for a "processing"
 * answer `describeUnsettledPaymentIntent` adds that the booking stays unpaid
 * until Stripe reports the outcome.
 */
export const SAVED_CARD_CLAIM_RELEASE_DEFERRED_NOTICE =
  "The booking could not be returned to pending just now. The next scheduled pending-booking run, within a few hours, checks the payment and may charge the saved card again, so the booking may then be paid rather than pending — check it again then.";

type ReleaseTransactionResult<T> = { ok: true; value: T } | { ok: false };

/**
 * What a route's claim release actually did (#5346). A committed release
 * transaction is not a hand-back: `not-ours` is the commit that found the
 * booking no longer this charge's to release — settled PAID by the webhook,
 * cancelled, or the guarded update matching no row — with the status it read
 * under the locks. `deferred` is the release that lost both attempts.
 */
export type SavedCardReleaseOutcome =
  | { kind: "released" }
  | { kind: "deferred" }
  | { kind: "not-ours"; statusFound: BookingStatus | null };

export function savedCardReleaseOutcome(
  result: ReleaseTransactionResult<Awaited<ReturnType<typeof releaseSavedCardChargeClaim>>>,
): SavedCardReleaseOutcome {
  if (!result.ok) return { kind: "deferred" };
  return result.value.released ? { kind: "released" } : { kind: "not-ours", statusFound: result.value.statusFound };
}

/** The sentence both routes append when the booking was not handed back, so neither can call it pending. */
export function describeUnreleasedClaim(outcome: Exclude<SavedCardReleaseOutcome, { kind: "released" }>): string {
  if (outcome.kind === "deferred") return SAVED_CARD_CLAIM_RELEASE_DEFERRED_NOTICE;
  if (outcome.statusFound === BookingStatus.PAID) return "The booking was already paid.";
  if (outcome.statusFound === null) return "The booking could not be found.";
  return `The booking was left as it is: its status is "${bookingStatusLabel(outcome.statusFound)}".`;
}

export const SAVED_CARD_CLAIM_RELEASE_FAILED_AUDIT_ACTION =
  "booking.saved_card_claim_release_failed";
export const SAVED_CARD_CLAIM_RECOVERED_AUDIT_ACTION =
  "booking.saved_card_claim_recovered";

type ClaimLockContext = { bookingId: string; lodgeId: string | null };

/**
 * Hands a claimed booking back: CONFIRMED -> PENDING with its hold restored and
 * the marker cleared, then its beds reconciled. The caller holds global then
 * lodge (`runSavedCardClaimRelease`). A booking no longer CONFIRMED — settled
 * PAID by the webhook, or cancelled — is reported, not touched. `expectedMarker`
 * narrows the guard to one claim, so recovery cannot release a newer one.
 * #5470: a release leaves an officer's "do not notify" on the charge attempt:
 * a charge that captures after it still needed nothing from the member
 * (`handPaidConfirmationToMember` names the hand-over cases that clear it; a
 * later officer's "notify", which clears its own attempt and every earlier
 * attempt its claim ended, is the only other).
 */
export async function releaseSavedCardChargeClaim(
  tx: Prisma.TransactionClient,
  input: {
    bookingId: string;
    restoreHoldUntil: Date | null;
    previousRange: { checkIn: Date; checkOut: Date };
    expectedMarker?: Date;
  },
): Promise<{ released: boolean; statusFound: BookingStatus | null }> {
  const current = await tx.booking.findUnique({
    where: { id: input.bookingId },
    select: { status: true },
  });
  const statusFound = current?.status ?? null;
  if (statusFound !== BookingStatus.CONFIRMED) return { released: false, statusFound };
  const changed = await tx.booking.updateMany({
    where: {
      id: input.bookingId,
      status: BookingStatus.CONFIRMED,
      ...(input.expectedMarker ? { savedCardClaimAt: input.expectedMarker } : {}),
    },
    data: {
      status: BookingStatus.PENDING,
      nonMemberHoldUntil: input.restoreHoldUntil,
      savedCardClaimAt: null,
    },
  });
  if (changed.count === 0) return { released: false, statusFound };
  await reconcileBedAllocationsForBookingWithGlobalLockHeld({
    bookingId: input.bookingId,
    db: tx,
    previousRange: input.previousRange,
  });
  return { released: true, statusFound };
}

/**
 * Runs one release or recovery under global `lock(1)` then the booking's lodge
 * key (`INV-LOCK-001`/`002`), so it excludes the webhook's PAID promotion and
 * cancellation. Explicit budget, one retry on P2028/P2034, and never throws: a
 * final failure is logged, recorded as an awaited critical audit row, and
 * returned as `{ ok: false }`. The booking keeps its marker, so the next
 * `recoverStaleSavedCardClaims` picks it up.
 */
export async function runSavedCardClaimRelease<T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  context: ClaimLockContext,
): Promise<ReleaseTransactionResult<T>> {
  let failure: unknown;
  for (let attempt = 1; attempt <= RELEASE_ATTEMPTS; attempt++) {
    try {
      const value = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await acquireLodgeCapacityLock(tx, context.lodgeId ?? (await getDefaultLodgeId(tx)));
        return work(tx);
      },
      // INV-LOCK-006 exception: a compensating release after a saved-card charge
      // that did not capture, in a bounded two-attempt loop an officer's request
      // may be waiting on; two attempts on the shared budget would hold it for a
      // minute.
      // A release that still loses keeps its claim marker for the confirm-pending
      // job's recovery, so the tighter budget defers the hand-back, never loses it.
      RELEASE_BUDGET);
      return { ok: true, value };
    } catch (err) {
      failure = err;
      if (!isTransactionContention(err) || attempt === RELEASE_ATTEMPTS) break;
      await new Promise((resolve) => setTimeout(resolve, RELEASE_RETRY_DELAY_MS));
    }
  }
  logger.error(
    { err: failure, ...context },
    "Failed to release a saved-card charge claim; its marker stays for automatic recovery (#4993)",
  );
  try {
    await createAuditLog({
      action: SAVED_CARD_CLAIM_RELEASE_FAILED_AUDIT_ACTION,
      targetId: context.bookingId,
      entityType: "Booking",
      entityId: context.bookingId,
      category: "payment",
      severity: "critical",
      outcome: "failure",
      summary: "Saved-card charge claim could not be released",
      details:
        "A saved-card charge did not capture and handing the booking back to Pending failed. The booking stays Confirmed and unpaid, holding its beds, until the confirm-pending job's recovery returns it to Pending and charges it again by replaying the same attempt.",
      metadata: {
        lodgeId: context.lodgeId,
        errorCode: (failure as { code?: unknown } | null)?.code ?? null,
      },
    });
  } catch (err) {
    logger.error({ err, ...context }, "Failed to write the saved-card claim release-failed audit row");
  }
  return { ok: false };
}

/**
 * The payment aggregates a stale claim may be recovered under: no money moved.
 * PENDING is a charge that never finished; FAILED is a decline whose release
 * then failed, which `payment_intent.payment_failed` reconciles onto the
 * aggregate (`markPaymentIntentTransactionFailed`). PROCESSING is left alone:
 * it may still capture, and its webhook ends it SUCCEEDED (the PAID settle
 * clears the marker) or FAILED (recoverable here). One list for the query and
 * the locked re-read, so they cannot drift (`INV-SSOT`).
 */
const RECOVERABLE_CLAIM_PAYMENT_STATUSES: PaymentStatus[] = [PaymentStatus.PENDING, PaymentStatus.FAILED];

const recoverableClaimPaymentWhere = {
  source: PaymentSource.STRIPE,
  status: { in: RECOVERABLE_CLAIM_PAYMENT_STATUSES },
} satisfies Prisma.PaymentWhereInput;

/** The locked re-read's form of `recoverableClaimPaymentWhere`, plus the real money check: no captured row. */
function isRecoverableClaimPayment(
  payment: { source: PaymentSource; status: PaymentStatus; transactions: { status: PaymentStatus }[] } | null | undefined,
): boolean {
  return (
    payment?.source === recoverableClaimPaymentWhere.source &&
    recoverableClaimPaymentWhere.status.in.includes(payment.status) &&
    !payment.transactions.some((row) => isCapturedTransactionStatus(row.status))
  );
}

/**
 * Returns stale saved-card claims to PENDING (#4993). Population: CONFIRMED, a
 * marker older than the recovery age, a Stripe payment that moved no money
 * (`isRecoverableClaimPayment`). A CONFIRMED booking without a marker — Internet Banking holds,
 * group and school bookings, claims by older code — is never touched. No Stripe
 * call and no attempt-row write: the ordinary pass's `beginSavedCardChargeAttempt`
 * replays or refuses (`INV-PAY-089`). The hold becomes the marker time, so the
 * same run's pending pass selects the booking.
 */
export async function recoverStaleSavedCardClaims(now: Date) {
  const cutoff = new Date(now.getTime() - SAVED_CARD_CLAIM_RECOVERY_AGE_MS);
  const candidates = await prisma.booking.findMany({
    where: {
      status: BookingStatus.CONFIRMED,
      savedCardClaimAt: { lte: cutoff },
      payment: recoverableClaimPaymentWhere,
    },
    select: { id: true, lodgeId: true },
    orderBy: { savedCardClaimAt: "asc" },
  });
  const result = { recoveredBookingIds: [] as string[], failedBookingIds: [] as string[] };
  for (const candidate of candidates) {
    const context = { bookingId: candidate.id, lodgeId: candidate.lodgeId };
    const outcome = await runSavedCardClaimRelease(async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { id: candidate.id },
        select: {
          status: true,
          savedCardClaimAt: true,
          checkIn: true,
          checkOut: true,
          payment: {
            select: { source: true, status: true, transactions: { select: { status: true } } },
          },
        },
      });
      const marker = booking?.savedCardClaimAt;
      if (
        !booking ||
        !marker ||
        marker > cutoff ||
        booking.status !== BookingStatus.CONFIRMED ||
        !isRecoverableClaimPayment(booking.payment)
      ) {
        return null;
      }
      const release = await releaseSavedCardChargeClaim(tx, {
        bookingId: candidate.id,
        restoreHoldUntil: marker,
        expectedMarker: marker,
        previousRange: { checkIn: booking.checkIn, checkOut: booking.checkOut },
      });
      return release.released ? marker : null;
    }, context);
    if (!outcome.ok) {
      result.failedBookingIds.push(candidate.id);
      continue;
    }
    if (!outcome.value) continue;
    result.recoveredBookingIds.push(candidate.id);
    const markerAgeMs = now.getTime() - outcome.value.getTime();
    logger.warn({ ...context, markerAgeMs }, "Recovered a stale saved-card charge claim (#4993)");
    try {
      await createAuditLog({
        action: SAVED_CARD_CLAIM_RECOVERED_AUDIT_ACTION,
        targetId: candidate.id,
        entityType: "Booking",
        entityId: candidate.id,
        category: "payment",
        severity: "critical",
        outcome: "success",
        summary: "Interrupted saved-card charge returned to Pending",
        details:
          "The booking was claimed Confirmed for a saved-card charge that never finished. It is back to Pending and the confirm-pending job charges it again in the same run, replaying the original attempt so a card is never charged twice.",
        metadata: { lodgeId: candidate.lodgeId, markerAgeMs },
      });
    } catch (err) {
      logger.error({ err, ...context }, "Failed to write the saved-card claim recovery audit row");
    }
  }
  return result;
}

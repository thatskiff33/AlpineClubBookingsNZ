import {
  BookingEventType,
  BookingStatus,
  PaymentSource,
  PaymentStatus,
} from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { postCancellationLedgerLines } from "@/lib/booking-ledger-cancellation-sync";
import { resolveBookingMoneyPostingContext, type BookingJournalContext } from "@/lib/member-money/doors";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { reconcileHostingReviewForSystemCancellation } from "@/lib/adult-member-hosting-system-cancellation";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import { releaseBookingPromoRedemptions } from "@/lib/promo";
import { recordBookingEvent } from "@/lib/booking-events";
import { paymentHasCaptureEvidence } from "@/lib/payment-capture-evidence";
import { sendAdminAlertOnceEver } from "@/lib/admin-alert-once";
import { bookingStayHasStarted } from "@/lib/booking-edit-policy";
import { clubTodayForStartedStay } from "@/lib/club-today-for-started-stay";
import { deliverCancelledCreditNotice, recordCancelledCreditNoticeOwed } from "@/lib/cancelled-credit-notice";
import { sendAdminInternetBankingHoldStartedStayAlert } from "@/lib/email";
import logger from "@/lib/logger";
import {
  lockMemberCreditLedger,
  restoreCreditFromBooking,
} from "@/lib/member-credit";
import { revokePaymentLinksForBooking } from "@/lib/payment-link";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import {
  RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
  RELEASE_WHOLE_LODGE_HOLD_UPDATE,
} from "@/lib/booking-status";
import { processWaitlistForDates } from "@/lib/waitlist";
import { PAYMENTS_CRON_JOB_NAMES } from "@/lib/payments-cron-jobs";
import {
  enqueueXeroModificationCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "@/lib/xero-operation-outbox";
import { repairLegacyAppliedCreditNoteAllocationsForBooking } from "@/lib/xero-applied-credit-allocation-repair";
import { findUnconvergedAppliedCreditDeallocation } from "@/lib/xero-applied-credit-operation-serialization";
import { clubFormatValues } from "@/lib/club-format-server";
import { loadBookingClearingCoverage, unpaidInvoiceClearingAmountCents } from "@/lib/invoice-clearing-amount";
import {
  hasRecordedInvoicePayment,
  readHoldPaymentEvidence,
} from "@/lib/internet-banking-hold-payment-evidence";
import {
  alertExpiredHold,
  decideExpiredHold,
  drainOwedHoldAlerts,
  recordReleasedUnreadableAlertOwed,
  selectHoldsToRead,
  takeHoldReadBudget,
  writeInternetBankingHoldAudit,
} from "@/lib/internet-banking-hold-kept";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";

export interface InternetBankingHoldReleaseResult {
  scanned: number;
  released: number;
  /**
   * #3643 (`INV-PAY-107`): expired holds NOT released because Xero shows money
   * against the invoice, or could not be read. Their beds stay held.
   */
  kept: number;
  /**
   * #3643: expired holds not read this run because the per-run Xero read cap
   * was spent; a later run reaches them (`selectHoldsToRead`).
   */
  deferred: number;
  skipped: number;
  /** Expired holds left alone because the stay has started (#3663, INV-PAY-016). */
  skippedStarted: number;
  failed: number;
  bookingIds: string[];
  paymentIds: string[];
}

function releaseOneHold(
  paymentId: string,
  now: Date,
  linksSince: Date,
  clubTodayDateOnly: Date,
  format: ClubFormat,
  /** #4627: the journal's posting context, resolved once per run before any transaction. */
  journal: BookingJournalContext,
  /** #5604: the club's year-end month, likewise resolved once per run. */
  yearEndMonth: number,
  /** #5433: released because its invoice could not be read in time, so the treasurer is owed an alert. */
  atUnreadableBound: boolean,
) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;

      const fresh = await tx.payment.findUnique({
        where: { id: paymentId },
        include: {
          booking: {
            include: {
              member: true,
              // #3369: the owner may be an Organisation; bookingOwner() reads both.
              organisation: { select: { name: true, email: true } },
              guests: { include: { nights: true } },
            },
          },
        },
      });

      if (
        !fresh ||
        fresh.source !== PaymentSource.INTERNET_BANKING ||
        fresh.status !== PaymentStatus.PENDING ||
        !fresh.internetBankingHoldSlots ||
        fresh.internetBankingHoldReleasedAt ||
        !fresh.internetBankingHoldUntil ||
        fresh.internetBankingHoldUntil > now ||
        fresh.booking.status !== BookingStatus.CONFIRMED
      ) {
        return { type: "skipped" as const };
      }

      // INV-PAY-016 (#3663): never cancel a stay that has started. Check-in on
      // or before the club's today means the member may already be at the
      // lodge, or paid by a transfer nobody has reconciled yet; cancelling
      // would free occupied beds and credit-note an invoice that may be paid.
      // Read under the global lock, so a concurrent date move cannot race it.
      if (bookingStayHasStarted(fresh.booking.checkIn, clubTodayDateOnly)) {
        return { type: "skipped-started" as const, payment: fresh };
      }

      // Global booking/money first, then the per-member credit ledger (#1881).
      // Holding both through the transition prevents inbound Xero repair and
      // allocation/deallocation reconciliation from changing precise slices
      // between this guard, the local restore, and the clearing aggregate.
      await acquireLodgeCapacityLock(tx, fresh.booking.lodgeId);
      const creditLedgerMemberId = bookingOwner(fresh.booking).memberId;
      // #3369: the credit ledger is a MEMBER ledger and an organisation-owned
      // booking has none, so there is no key to take. Passing a null key would
      // either throw inside the helper or degenerate to a shared advisory key,
      // which is an `INV-LOCK` hazard that shows up only under concurrency.
      if (creditLedgerMemberId) {
        await lockMemberCreditLedger(creditLedgerMemberId, tx);
      }

      if (await findUnconvergedAppliedCreditDeallocation(fresh.id, tx)) {
        return {
          type: "skipped" as const,
          reason: "applied-credit-deallocation" as const,
        };
      }

      // #3643 (`INV-PAY-107`): the re-check, before any write. The live Xero
      // read ran before this transaction and found nothing; a part payment the
      // inbound reconcile recorded SINCE the read started leaves a new PAYMENT
      // link (a full payment flips the payment off PENDING, which the guard
      // set above already refuses). Links older than the read are not
      // counted: the clean read already overruled them. This NARROWS the race
      // rather than closing it: the inbound link write takes no booking lock,
      // so a link committed after this read is missed. The backstop is the
      // clearing-note builder, which refuses a note the invoice cannot absorb,
      // and the repair tool, which then reports it for manual review.
      if (
        await hasRecordedInvoicePayment(
          { paymentId: fresh.id, bookingId: fresh.bookingId, since: linksSince },
          tx,
        )
      ) {
        return {
          type: "skipped" as const,
          reason: "payment-recorded" as const,
        };
      }

      await tx.booking.update({
        where: { id: fresh.bookingId },
        data: {
          status: BookingStatus.CANCELLED,
          draftExpiresAt: null,
          ...RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
          // Best-effort field clearing (#177): this IB-expiry cron transition
          // has no per-booking audit context, so it mirrors the capacity-hold
          // sibling — clear the stale hold, no released audit.
          ...RELEASE_WHOLE_LODGE_HOLD_UPDATE,
        },
      });
      await tx.payment.update({
        where: { id: fresh.id },
        data: {
          status: PaymentStatus.FAILED,
          internetBankingHoldReleasedAt: now,
        },
      });
      await revokePaymentLinksForBooking(fresh.bookingId, tx);
      await reconcileBedAllocationsForBookingWithLodgeLockHeld({
        bookingId: fresh.bookingId,
        db: tx,
      });
      await releaseBookingPromoRedemptions(tx, fresh.bookingId);

      // #1547: a hold-expiry release IS a cancel, and an IB booking can be
      // partly (or fully) credit-covered — booking-create applies credit for
      // every IB shape. Restore it at 100% inside this claim, exactly like the
      // never-captured cancel branch: nothing was captured, so no
      // cancellation-policy tiering. restoreCreditFromBooking has no internal
      // replay guard; this transaction's guard set (payment still PENDING,
      // hold not yet released, booking still CONFIRMED) is its exactly-once
      // guarantee — re-runs skip released holds before reaching this line.
      // #3369: no member, no ledger, so nothing to restore. Zero is the fact.
      // Whether this release raises the invoice's clearing note below (gates
      // explained there); read first so the restore can tell the overpayment
      // return that the note already counts its cents (#5204).
      const freshPaymentCaptured = paymentHasCaptureEvidence({
        ...fresh,
        transactions: await tx.paymentTransaction.findMany({ where: { paymentId: fresh.id }, select: { status: true } }),
      });
      const raisesClearingNote = Boolean(fresh.xeroInvoiceId) && !freshPaymentCaptured;
      const restoreMemberId = bookingOwner(fresh.booking).memberId;
      const creditRestoredCents = restoreMemberId
        ? await restoreCreditFromBooking(restoreMemberId, fresh.bookingId, tx, undefined, { callerClearsInvoice: raisesClearingNote }, journal)
        : 0;
      // #3611: a hold that expired unpaid keeps nothing, so the stay's lines are
      // reversed and no fee posts — if the booking was ever confirmed on the
      // ledger — under the lock(1) this release took first.
      await postCancellationLedgerLines({
        store: tx,
        journal,
        bookingId: fresh.bookingId,
        lodgeId: fresh.booking.lodgeId,
        keptCents: 0,
        site: PAYMENTS_CRON_JOB_NAMES.internetBankingHoldRelease,
      });

      // Size the invoice-clearing credit note like the never-captured cancel
      // path (#1547 / booking-cancel.ts), NOT the credit-reduced payment amount
      // (#1597). The booking invoice is raised at the FULL finalPriceCents
      // (createXeroInvoiceForBooking bills guest lines + promo, never the
      // effectivePriceCents the member still owes after credit), so
      // `fresh.amountCents` (= effectivePriceCents) under-clears the invoice by
      // exactly the applied credit and leaves that slice open forever. The true
      // outstanding is finalPrice + changeFee minus only the credit already
      // allocated to the invoice AS A XERO CREDIT NOTE (the
      // MemberCreditNoteAllocation slices). Locally-applied credit never reduced
      // the Xero invoice balance, so it is NOT subtracted here — the 100% local
      // restore above and this full-invoice clearing note do not double-count.
      // changeFeeCents is NOT always 0 on an unpaid hold: an edit with a change
      // fee increments it whether or not money was captured
      // (booking-modify-settlement.ts), and that fee is billed on the edit's
      // supplementary invoice, which the note also clears. The formula has one
      // home, `unpaidInvoiceClearingAmountCents` (INV-PAY-017).
      //
      // The cancel path gates on `xeroInvoiceId && !freshPaymentCaptured`
      // (`raisesClearingNote` in booking-cancel.ts's
      // `cancelUncapturedPaidBooking`); mirror BOTH clauses.
      //
      // (1) Issued invoice (#1597 trace): the create-time hold-slots shape is
      // CONFIRMED, and booking-create only enqueues the invoice for a
      // PAYMENT_PENDING booking, so that shape reaches release with NO invoice
      // (`xeroInvoiceId` null). Enqueuing a note for it minted a
      // permanently-failing outbox op before #1597 — the worker had no invoice
      // to credit.
      //
      // (2) Never-captured payment: a clearing note is only ever right for money
      // that never settled. If ledger evidence shows the payment captured, its
      // invoice is normally already settled Xero-side, and in the failed-record
      // retry window a clearing note would close the invoice under the op-retry
      // stack and poison it (booking-cancel.ts's #1473 reasoning). The candidate
      // guards already require a PENDING payment, so this is inert for every
      // reachable candidate — but it completes the mirror and protects the
      // unprovable edge (a captured ledger row under a stale PENDING aggregate).
      // Reuse the exported capture discriminator (kept in lockstep with
      // booking-cancel's private copy), read under the advisory lock before
      // the restore above.
      //
      // Either clause failing skips the note entirely (nothing to clear).
      let xeroClearingAmountCents = 0;
      if (raisesClearingNote && fresh.xeroInvoiceId) {
        await repairLegacyAppliedCreditNoteAllocationsForBooking(
          fresh.bookingId,
          fresh.xeroInvoiceId,
          tx,
          format,
        );
        // Read Xero-allocated applied credit while both global lock(1) and
        // the per-member credit-ledger lock remain held, matching cancel.
        // Precise post-deallocation truth; the MemberCredit note stamp is a
        // coarse historical marker and cannot represent a partial target.
        // #5204: the overpayment cents still held count too, through the one loader.
        xeroClearingAmountCents = unpaidInvoiceClearingAmountCents({
          finalPriceCents: fresh.booking.finalPriceCents,
          changeFeeCents: fresh.changeFeeCents,
          ...(await loadBookingClearingCoverage(tx, fresh.bookingId)),
        });
      }

      // Enqueue the clearing credit note INSIDE the release transaction (#1357,
      // the #1233 in-tx pattern): the outbox row commits atomically with
      // `internetBankingHoldReleasedAt`, so no crash point can strand the open
      // Xero invoice with no self-heal (re-runs skip released holds). The
      // enqueue is a pure local insert — the Xero call happens in the outbox
      // worker, outside this transaction. Guard on `> 0` exactly like the
      // cancel path (#1547): a zero amount (no invoice, or an invoice already
      // fully credit-noted) enqueues nothing at all — no note, no
      // permanently-failing outbox op.
      //
      // #3535: the SAME note the never-captured cancel path raises — anchored
      // on the booking, ALLOCATED against its invoice, no credit-note payment —
      // so the unpaid invoice closes and no money is recorded as moving. It
      // was the cash-refund note, which is never allocated and named a bank
      // transfer refund for money nobody paid. The wording now says the
      // invoice was cleared because the booking was not paid.
      // Idempotency: this line runs once per hold (the guard set above). The
      // enqueue dedupes on the booking's active MODIFICATION_CREDIT_NOTE link
      // and on a live operation with the same `booking:<id>:mod-credit-note:
      // <cents>:v1` key. The cancel path and the repair tool's
      // cancelled-open-invoice arm raise this same booking-anchored note, sized
      // by the same helper; the repair arm also stands down while any clearing
      // operation for the booking exists, whatever its cents.
      let queueOperationId: string | null = null;
      if (xeroClearingAmountCents > 0) {
        const queued = await enqueueXeroModificationCreditNoteOperation(
          {
            bookingId: fresh.bookingId,
            refundAmountCents: xeroClearingAmountCents,
            clearsUnpaidInvoice: true,
          },
          { store: tx },
        );
        queueOperationId = queued.queueOperationId;
      }

      // #3209 / #2576 §8. The beds are reconciled above; ADULT SUPERVISION was
      // not. The guard set this branch runs under requires
      // `fresh.booking.status === BookingStatus.CONFIRMED`, and CONFIRMED is one
      // of the two statuses that qualify a booking as a `SAME_BOOKING_OWNER`
      // coverage source — so an expired hold can remove the qualifying adult who
      // was covering ANOTHER booking of the same member at this lodge, on the
      // exact nights its non-member guests are there, and nothing anywhere
      // noticed: no incident, no owner email, nothing in the officer queue.
      //
      // Last in the transaction, after the lodge capacity key and the per-member
      // credit-ledger key, because the coverage-owner key this takes is always
      // acquired last (`INV-HOST-031`, `INV-LOCK-002`). In the transaction so the
      // obligation commits with the release, and through the system-cancellation
      // seam so it can never refuse one: a hold expiry has no actor to answer, and
      // a rolled-back release is re-attempted by the next run against the same
      // rows, so a refusal here would wedge the hold — and the beds — permanently.
      await reconcileHostingReviewForSystemCancellation(fresh.bookingId, tx, yearEndMonth);

      // #5433 (`INV-INT-004`): what this release owes, recorded with it, because
      // no later run selects a released hold again. Two primary-key inserts at
      // most, last, taking no advisory key.
      if (atUnreadableBound) await recordReleasedUnreadableAlertOwed(tx, fresh.id);
      const cancelledNotice = await recordCancelledCreditNoticeOwed(tx, {
        bookingId: fresh.bookingId,
        figures: { refundCents: 0, creditRestoredCents },
      });

      return {
        type: "released" as const,
        payment: fresh,
        creditRestoredCents,
        cancelledNotice,
        queueOperationId,
      };
    },
    // The enqueue adds a handful of reads under the club-wide advisory lock;
    // the shared lock(1) budget (`INV-LOCK-006`) gives the wait headroom over
    // Prisma's defaults so lock contention alone cannot abort a release mid-flight.
    LOCK1_HOLDER_TRANSACTION_BUDGET,
  );
}

function findExpiredHoldCandidates(now: Date) {
  return prisma.payment.findMany({
    where: {
      source: PaymentSource.INTERNET_BANKING,
      status: PaymentStatus.PENDING,
      internetBankingHoldSlots: true,
      internetBankingHoldUntil: { lte: now },
      internetBankingHoldReleasedAt: null,
    },
    include: {
      booking: {
        include: {
          member: true,
          // #3369: the owner may be an Organisation; bookingOwner() reads both.
          organisation: { select: { name: true, email: true } },
          guests: { include: { nights: true } },
        },
      },
    },
    orderBy: { internetBankingHoldUntil: "asc" },
  });
}

export async function releaseExpiredInternetBankingHolds(
  now = new Date(),
): Promise<InternetBankingHoldReleaseResult> {
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  const candidates = await findExpiredHoldCandidates(now);

  const result: InternetBankingHoldReleaseResult = {
    scanned: candidates.length,
    released: 0,
    kept: 0,
    deferred: 0,
    skipped: 0,
    skippedStarted: 0,
    failed: 0,
    bookingIds: [],
    paymentIds: [],
  };
  // The club's calendar day at `now`, as the `@db.Date` encoding `checkIn`
  // uses (INV-DATE-019): one read, outside every transaction, for both the
  // unreadable-invoice bound (#3643) and the started-stay check (#3663).
  const clubToday = await clubTodayForStartedStay(now);
  // #4627: the journal's posting context, likewise one read outside every transaction.
  const journal = await resolveBookingMoneyPostingContext();
  // #5604: the year-end the hosting review dates seasons under, likewise once per
  // run and outside every transaction, but lazily at the first release, so a run
  // with nothing to release waits on no year-end (and no Xero) read.
  let yearEndMonth: number | undefined;

  // #3643: only a booking the release could act on is asked about — one no
  // longer CONFIRMED is skipped by the transaction's guard set, and an alert
  // about it would be false — and at most the per-run read cap of those.
  // #3635 (C1): nor is a stay that has started. The release never cancels one
  // (INV-PAY-016), whatever Xero says, and such a hold stays a candidate until
  // somebody reconciles it, so reading it would spend the read cap and the
  // daily budget every run and starve the holds that can be released.
  const stayStarted = (candidate: (typeof candidates)[number]) =>
    bookingStayHasStarted(candidate.booking.checkIn, clubToday);
  const actionable = candidates.filter(
    (candidate) =>
      candidate.booking.status === BookingStatus.CONFIRMED && !stayStarted(candidate),
  );
  const toRead = new Set(selectHoldsToRead(actionable, now));
  // #3643 (D4): alerts an earlier run could not deliver for holds it released.
  await drainOwedHoldAlerts(format);
  result.deferred = actionable.length - toRead.size;

  for (const candidate of candidates) {
    const confirmed = candidate.booking.status === BookingStatus.CONFIRMED;
    // #3635 (C1): a started stay is answered before any Xero read or budget.
    // The release transaction's own check under lock(1) stays the backstop
    // for a date moved between this read and the lock.
    if (confirmed && stayStarted(candidate)) {
      result.skippedStarted += 1;
      await alertStartedStayHoldOnce(candidate, format);
      continue;
    }
    if (confirmed && !toRead.has(candidate)) continue;
    // #3643 (D9): the club-wide daily budget of live hold reads.
    if (confirmed && !(await takeHoldReadBudget())) {
      result.deferred += 1;
      continue;
    }
    // #3643 (`INV-PAY-107`): has anybody paid? Read live from Xero BEFORE the
    // release transaction — a provider call never runs inside it.
    const evidence = confirmed ? await readHoldPaymentEvidence(candidate) : null;
    const decision = evidence
      ? decideExpiredHold(candidate, evidence, { now, clubToday })
      : { action: "release" as const };
    if (evidence && decision.action === "keep") {
      result.kept += 1;
      await alertExpiredHold(candidate, evidence, decision.reason, format);
      continue;
    }

    let transition: Awaited<ReturnType<typeof releaseOneHold>>;
    try {
      transition = await releaseOneHold(
        candidate.id,
        now,
        evidence?.readStartedAt ?? now,
        clubToday,
        format,
        journal,
        (yearEndMonth ??= await refreshFinancialYearConfig()),
        evidence !== null && decision.action === "release-at-bound",
      );
    } catch (err) {
      // One poisoned candidate must not starve the rest of the queue: its
      // transaction rolled back whole (hold NOT released, so the next run
      // retries it), and the loop moves on (#1357).
      result.failed += 1;
      logger.error(
        { err, bookingId: candidate.bookingId, paymentId: candidate.id },
        "Failed to release expired Internet Banking hold; will retry next run",
      );
      continue;
    }

    if (transition.type === "skipped") {
      if (transition.reason === "payment-recorded") {
        // The race: a part payment was recorded between the read and the
        // lock. Kept, and the treasurer told from a fresh read (the next run
        // decides again if that read disagrees).
        result.kept += 1;
        const reread = await readHoldPaymentEvidence(candidate);
        const again = decideExpiredHold(candidate, reread, { now, clubToday });
        if (again.action === "keep") {
          await alertExpiredHold(candidate, reread, again.reason, format);
        }
        continue;
      }
      result.skipped += 1;
      continue;
    }

    if (transition.type === "skipped-started") {
      result.skippedStarted += 1;
      await alertStartedStayHoldOnce(transition.payment, format);
      continue;
    }

    const { payment, creditRestoredCents, cancelledNotice } = transition;
    result.released += 1;
    result.bookingIds.push(payment.bookingId);
    result.paymentIds.push(payment.id);

    // #3643: released at the unreadable-invoice bound — the second alert, owed
    // since the release committed (#5433).
    if (evidence && decision.action === "release-at-bound") {
      await alertExpiredHold(candidate, evidence, "released-unreadable", format);
    }

    await recordBookingEvent({
      bookingId: payment.bookingId,
      type: BookingEventType.CANCELLED,
      amountCents: payment.amountCents,
      // #1547: surface the restored applied credit in the narrative, matching
      // the cancel branches.
      reason:
        creditRestoredCents > 0
          ? `Internet Banking payment hold expired before reconciliation. ${formatCents(creditRestoredCents, format)} of applied account credit was returned.`
          : "Internet Banking payment hold expired before reconciliation.",
      snapshot: {
        paymentId: payment.id,
        holdUntil: payment.internetBankingHoldUntil?.toISOString() ?? null,
        creditRestoredCents,
      },
    });

    writeInternetBankingHoldAudit({
      action: "booking.internet_banking_hold_expired",
      bookingId: payment.bookingId,
      subjectMemberId: bookingOwner(payment.booking).memberId,
      outcome: "success",
      summary: "Expired Internet Banking hold released",
      details: {
        paymentId: payment.id,
        holdUntil: payment.internetBankingHoldUntil?.toISOString() ?? null,
        amountCents: payment.amountCents,
      },
      metadata: {
        paymentId: payment.id,
        holdUntil: payment.internetBankingHoldUntil?.toISOString() ?? null,
        amountCents: payment.amountCents,
        creditRestoredCents,
      },
    });

    // The credit note is already durably enqueued (inside the transaction
    // above); the kick is best-effort — the outbox cron sweeps the row anyway.
    if (transition.queueOperationId) {
      kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch((err) =>
        logger.error(
          { err, bookingId: payment.bookingId, paymentId: payment.id },
          "Failed to kick Xero outbox after expired Internet Banking hold release",
        ),
      );
    }

    // #5433: owed since the release committed, so a stop before here leaves it
    // to the owed-notice sweep. Awaited, and never throws.
    await deliverCancelledCreditNotice(payment.booking, cancelledNotice, format, PAYMENTS_CRON_JOB_NAMES.internetBankingHoldRelease);

    processWaitlistForDates({
      checkIn: payment.booking.checkIn,
      checkOut: payment.booking.checkOut,
      lodgeId: payment.booking.lodgeId,
    }, format).catch((err) =>
      logger.error(
        { err, bookingId: payment.bookingId },
        "Failed to process waitlist after expired Internet Banking hold release",
      ),
    );

    // #3209 / #2576 §7. The release transaction recorded WHAT has to be re-read;
    // this is the immediate half — re-read the now-committed facts, open or
    // resolve the incident, and notify the owner once. Never throws (it logs and
    // returns EMPTY), so a failing drain cannot fail a release that has already
    // committed, and the cron sweep remains the authority on completion.
    await settleHostingCoverageAfterCommit({ bookingId: payment.bookingId, yearEndMonth });
  }

  return result;
}

/**
 * Tell the treasurer ONCE that an expired hold was left alone because its stay
 * has started (#3663, INV-PAY-016). Outside any transaction; the claim's keep,
 * one-day hold or give-back follows the send's result
 * (`sendAdminAlertOnceEver`, the same rule as #3672's mid-stay group alert), so
 * a hold nobody could be told about is raised again on a later cycle. Never
 * throws, so a failed send never stops the run.
 */
async function alertStartedStayHoldOnce(
  payment: Extract<
    Awaited<ReturnType<typeof releaseOneHold>>,
    { type: "skipped-started" }
  >["payment"],
  format: Awaited<ReturnType<typeof clubFormatValues>>,
): Promise<void> {
  await sendAdminAlertOnceEver({
    key: `internet-banking-hold-started-stay:${payment.id}`,
    label: "overdue Internet Banking hold started-stay alert",
    context: { bookingId: payment.bookingId, paymentId: payment.id },
    send: () => {
      const owner = bookingOwner(payment.booking);
      logger.warn(
        { bookingId: payment.bookingId, paymentId: payment.id },
        "Overdue Internet Banking hold on a stay that has started; left for manual reconciliation",
      );
      return sendAdminInternetBankingHoldStartedStayAlert(
        {
          memberName: owner.member
            ? `${owner.member.firstName} ${owner.member.lastName}`
            : "Unknown member",
          bookingId: payment.bookingId,
          checkIn: payment.booking.checkIn,
          holdUntil: payment.internetBankingHoldUntil,
          amountOwingCents: payment.amountCents,
        },
        format,
      );
    },
  });
}

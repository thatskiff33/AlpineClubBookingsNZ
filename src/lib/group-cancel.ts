/**
 * Group bookings — organiser-cancel cleanup.
 *
 * When the organiser cancels their host booking, the existing cancel path
 * (booking-cancel.ts) cancels and refunds the organiser's *own* booking and any
 * linked provisional (PENDING) non-member child. That leaves a gap for groups:
 *
 *   - EACH_PAYS_OWN joiners own and pay their own independent child bookings, so
 *     they are intentionally left intact; we only close the group to new joins.
 *
 *   - ORGANISER_PAYS joiners rely entirely on the organiser to settle. Their
 *     child bookings are never PENDING (they are PAYMENT_PENDING, then CONFIRMED
 *     once the organiser commits to settle, then PAID), so the PENDING-only
 *     cleanup never touches them. Cancelling the organiser would otherwise strand
 *     them: CONFIRMED beds keep holding lodge capacity with the payer gone, and
 *     nothing can ever be settled. This module cancels those children, releases
 *     their beds, and — for a group that was already settled — refunds the
 *     organiser.
 *
 * The settlement is a single Stripe PaymentIntent for the combined total. Since
 * #3653 (`INV-PAY-114`) each paid child is refunded by its OWN Stripe refund
 * against that intent, sized by the same date-based cancellation policy as every
 * normal booking applied to what remains of the child's payment after any
 * edit's refund, and recorded against the child before its mirror or Xero note
 * moves (`organiser-child-refund.ts`). A plan frozen before #3653 - one refund
 * for the whole group - is still finished the old way; the paragraphs below
 * describe that legacy path.
 *
 * Conventions match group-booking.ts: integer cents, NZ date-only booking dates,
 * Stripe/Xero calls run outside the database transaction. Everything here is
 * best-effort and idempotent: the Stripe refund carries an idempotency key, the
 * settlement guards on its own status, and already-CANCELLED children are skipped
 * by the status filter, so a re-run never double-refunds or double-cancels.
 *
 * Re-drivability (#1236): the first run persists the per-child refund plan
 * ({childId: cents}) on the settlement BEFORE the Stripe refund and BEFORE the
 * settlement flips to REFUNDED/PARTIALLY_REFUNDED. A crash-interrupted re-drive
 * (the group-settlement-reaper resume phase re-invokes this function)
 * reconstructs that plan verbatim rather than recomputing it: the per-child
 * refundedAmountCents mirror is the record of record for these organiser-settled
 * refunds, and daysUntilDate can land in a different cancellation tier on a >24h
 * re-drive, so recomputing the mirror amount would be unsafe.
 *
 * Refund durability (F3, #1351, owner-decided auto-retry): a durable recovery
 * operation is enqueued BEFORE the inline Stripe refund (the #1349
 * enqueue-then-execute pattern, delayed so the cron only claims it when this
 * run failed or died) and marked SUCCEEDED after the flip. A transient Stripe
 * failure no longer abandons the organiser's refund: the persisted plan is
 * KEPT frozen, the children are still cancelled (beds must release now) with
 * their refund mirrors deferred, and executeGroupSettlementRefundPlan replays
 * the refund under the same `group_cancel_refund_<settlementId>` key, flips
 * the settlement, applies the per-child mirrors idempotently (only for
 * already-CANCELLED plan children whose plan share is unwritten — ACTIVE
 * children stay owned by the reaper resume path), and enqueues their Xero
 * credit notes. Admins are alerted only when the recovery retries exhaust.
 *
 * Credit-note durability (F21 #3, #1257/#1377): the inline per-child refund
 * credit-note enqueue is a DB outbox insert, so it now commits INSIDE the same
 * transaction as the child cancel + refund mirror (store: tx). A crash can no
 * longer strand a CANCELLED child with its mirror written but no credit-note
 * operation queued — the drift is closed for every source, including
 * Internet-Banking children the #1354 daily reconcile self-heal cannot recover
 * (they carry no per-child xeroInvoiceId). A resume/replay never re-derives
 * money; it only completes an interrupted cleanup.
 */
import {
  BookingEventType,
  BookingStatus,
  GroupBookingPaymentMode,
  GroupBookingStatus,
  PaymentSource,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import { prisma } from "./prisma";
import { releaseBookingPromoRedemptions } from "@/lib/promo";
import { processRefund, cancelPaymentIntentIfCancellable, listRefundsForPaymentIntent } from "./stripe";
import {
  calculateRefundAmount,
  daysUntilDate,
  getRefundTier,
  loadCancellationPolicy,
} from "./cancellation";
import { reconcileBedAllocationsForBookingWithGlobalLockHeld } from "./bed-allocation-lifecycle";
import { acquireLodgeCapacityLock } from "./lodge-capacity-lock";
import { bookingOwner } from "@/lib/booking-owner";
import { cancelRefundableBaseCents, hasCapturedPayment } from "@/lib/booking-payment-state";
import { readCardPlanHeldBack, readRefundedAfterCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { cancelNotOwnedCents } from "@/lib/paid-cancellation-money";
import { postGroupCancelChildLedgerLines, postGroupSettlementRefundLedgerLine } from "@/lib/booking-ledger-group-settlement-sync";
import { groupHandBackShareId, postHandBackObligation, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { formatCents } from "@/lib/utils";
import { reconcileHostingReviewForSystemCancellation } from "@/lib/adult-member-hosting-system-cancellation";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import {
  // The set an organiser cancel CLAIMS is the set the reaper's resume phase must
  // still be able to FIND, so both read one declaration (#3209, `INV-SSOT`).
  ORGANISER_CANCEL_ACTIVE_CHILD_STATUSES as ACTIVE_CHILD_STATUSES,
  RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
  RELEASE_WHOLE_LODGE_HOLD_UPDATE,
} from "./booking-status";
import { revokePaymentLinksForBooking } from "./payment-link";
import { recordBookingEvent } from "./booking-events";
import { GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON } from "@/lib/cancel-card-refund-event-reason";
import { logAudit } from "./audit";
import { sendBookingCancelledEmail } from "./email";
import { processWaitlistForDates } from "./waitlist";
import {
  enqueueXeroRefundCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "./xero-operation-outbox";
import { isXeroConnected } from "./xero-token-store";
import {
  enqueueGroupSettlementRefundRecovery,
  markGroupSettlementRefundRecoverySucceeded,
} from "@/lib/payment-recovery";
import { deserializeRefundPlan, isMirrorRefundPlan, mirrorPlanRefundedCents, organiserCancelJoinerEmailRefund } from "@/lib/group-settlement-refund-plan";
import { refundOrganiserCancelChildren } from "@/lib/organiser-child-refund-executor";
import { reserveGroupCardRefundAttempt } from "@/lib/organiser-child-refund-send";
import { buildGroupSettlementRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import { readGroupChildMirrorForPlanReplay } from "@/lib/group-settlement-mirror-hand-back";
import { alertUnsentGroupOrganiserHandBacks, recordGroupOrganiserHandBackShare, type GroupOrganiserHandBack } from "@/lib/group-organiser-hand-back";
import { enqueueXeroGroupSettlementInvoiceVoidOperation } from "@/lib/xero-group-settlement-void-outbox";
import logger from "@/lib/logger";
import { clubToday } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { clubFinancialYearEndMonth } from "@/lib/financial-year-server";
import type { ClubFormat } from "@/lib/club-format";
import { isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { keyAfterStripeRefusals, refusedRefundMessage } from "@/lib/refused-card-refund-retry";
import { readOrganiserExtraState, effectiveOrganiserPaidChangeFeeCents, ORGANISER_SHARE_RECEIPT_REASON, type OrganiserExtraState } from "@/lib/organiser-extra-state";
import { reserveOrganiserExtraCancellation, bindOrganiserExtraRefundToHandBack, hasOrganiserExtraReservation } from "@/lib/organiser-extra-netting";
import { applyLocalRefundAllocation, foldIntoTransactionRefundedAmount, lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { foldMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { heldAfterRecount, readHeldBankRefund } from "@/lib/xero-inbound/unproved-note-refund";
import { recountAfterCardReturn } from "@/lib/xero-inbound/shared-note-recount";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";

/** #4299: the scope of one child's invoice debts, frozen with the group cancel's plan. */
function groupCancelExtraScope(settlementId: string, childId: string): string {
  return `group-cancel:${settlementId}:${childId}`;
}

/**
 * ONE planner (#4299 review) for a bank group cancel's `{childId: cents}` plan, under `lock(1)` (`tx`): every child
 * tiers off the first child's day and policy (`tier`). Extra invoices change only the BASIS: the payment is the locked
 * re-read (their cash may have landed since the load), and an uncollected change fee is not kept out of it (N4).
 * ALP-1060 (`INV-PAY-117`, `INV-PAY-150`): the cash the payment's card plan leaves alone is not this cancel's either,
 * as a single cancel nets it (`cancelNotOwnedCents`). One reading; the refunded total is re-read after it
 * (`readRefundedAfterCardPlanHeldBack`): a child without extras was read before the fence, without its Payment row, so
 * a refund recorded since is counted twice, never missed.
 */
async function planGroupCancelChildRefund(
  tx: Prisma.TransactionClient,
  child: Prisma.BookingGetPayload<{ include: { payment: true } }>,
  tier: { days: number; policy: Awaited<ReturnType<typeof loadCancellationPolicy>> },
  extras?: OrganiserExtraState,
) {
  // What remains of the child's payment, less its change fee (`INV-PAY-018`).
  if (child.status !== BookingStatus.PAID || !child.payment) return null;
  const payment = extras ? await tx.payment.findUniqueOrThrow({ where: { id: child.payment.id } }) : child.payment;
  if (!hasCapturedPayment(payment)) return null;
  // ALP-1230 (`INV-PAY-196`): what an unanswered credit note may have given back, or a recount has yet to count. No officer is asked here.
  const noteHeld = await readHeldBankRefund(tx, payment, { officerPays: true });
  const heldBack = await readCardPlanHeldBack(tx, payment.id);
  const refundedAfterCents = await readRefundedAfterCardPlanHeldBack(tx, payment.id);
  const basisCents = cancelRefundableBaseCents({
    ...payment,
    refundedAmountCents: Math.max(payment.refundedAmountCents, refundedAfterCents ?? 0),
    ...(extras ? { changeFeeCents: effectiveOrganiserPaidChangeFeeCents(payment.changeFeeCents, extras) } : {}),
    // #3827 (`INV-PAY-117`): cash an earlier edit or refund request already promised back by hand is not refunded twice.
    openNonCancellationHandBackCents: (await cancelNotOwnedCents(tx, payment.id, heldBack, { organiserCard: false })) + (noteHeld ? (await heldAfterRecount(tx, noteHeld, refundedAfterCents ?? 0)).leftAloneIfSecondCents : 0),
    finalPriceCents: child.finalPriceCents,
  });
  return { basisCents, ...calculateRefundAmount(basisCents, tier.days, tier.policy, "card") };
}

/**
 * #4299 (F2): a group cancel's refund on a child payment that carries
 * `PaymentTransaction` rows, recorded on those rows - the combined share's row
 * first, then the extra invoices' - and the aggregate re-derived from them, so
 * a later reconcile keeps it. Any refund still only on the mirror is folded
 * onto the rows first, as the paid cancel does (#1491).
 */
async function recordGroupCancelRefundOnRows(
  tx: Prisma.TransactionClient,
  payment: { id: string; status: PaymentStatus; refundedAmountCents: number },
  refundCents: number,
) {
  await lockPaymentForRefundedTotal(tx, payment.id);
  await foldMirrorRefundIntoLedger(
    payment,
    () => tx.paymentTransaction.findMany({
      where: { paymentId: payment.id, status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] } },
      orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
      select: { id: true, amountCents: true, refundedAmountCents: true },
    }),
    (row, amountCents) => foldIntoTransactionRefundedAmount({ paymentTransactionId: row.id, amountCents, store: tx }),
  );
  if (refundCents <= 0) return [];
  const shareRows = await tx.paymentTransaction.findMany({ where: { paymentId: payment.id, reason: ORGANISER_SHARE_RECEIPT_REASON }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { id: true } });
  return applyLocalRefundAllocation({ paymentId: payment.id, amountCents: refundCents, preferTransactionIds: shareRows.map((row) => row.id), store: tx });
}

// F3 (#1351): the recovery operation is enqueued BEFORE the inline Stripe
// refund, so the cron must not claim it while this run is still executing.
// Ten minutes comfortably outlives one Stripe call plus the child loop; an
// inline FAILURE re-arms the operation for immediate retry, and the inline
// happy path closes it, so the delay only ever matters after a process death.
const GROUP_SETTLEMENT_REFUND_RETRY_DELAY_MS = 10 * 60 * 1000;

/**
 * Anchor Payment row for the settlement's recovery operation FK (#1351): the
 * organiser's own payment when it exists, else any settled child's. The
 * processor never reads it — the group-settlement branch dispatches on the
 * idempotency-key prefix before any payment lookup.
 */
async function resolveSettlementRecoveryAnchorPaymentId(
  organiserBookingId: string,
  children: ReadonlyArray<{ payment: { id: string } | null }>
): Promise<string | null> {
  const organiserPayment = await prisma.payment.findUnique({
    where: { bookingId: organiserBookingId },
    select: { id: true },
  });
  return (
    organiserPayment?.id ??
    children.find((candidate) => candidate.payment)?.payment?.id ??
    null
  );
}

async function markGroupCancelled(groupBookingId: string): Promise<void> {
  await prisma.groupBooking.update({
    where: { id: groupBookingId },
    data: { status: GroupBookingStatus.CANCELLED },
  });
}

/**
 * Clean up a group when its organiser cancels the host booking. A no-op when the
 * cancelled booking does not host a group. Never throws: the organiser's own
 * cancellation has already committed, so failures here are logged loudly rather
 * than surfaced (the refund is idempotent and the work is safe to re-run).
 */
export async function settleGroupBookingOnOrganiserCancel(
  organiserBookingId: string,
  sessionUserId: string,
  ipAddress: string,
  format: ClubFormat, runYearEndMonth?: number, // #5604: a cron passes the one it resolved per run
): Promise<void> {
  const group = await prisma.groupBooking.findUnique({
    where: { organiserBookingId },
    include: { settlement: true },
  });
  if (!group) {
    return; // The cancelled booking does not host a group.
  }

  // EACH_PAYS_OWN: joiners own and pay their own bookings; leave them untouched.
  // Just close the group so it accepts no further joins.
  if (group.paymentMode !== GroupBookingPaymentMode.ORGANISER_PAYS) {
    await markGroupCancelled(group.id);
    return;
  }

  // #3123 — the CLUB's day, from its persisted `ClubTimeSettings.timeZone`
  // (`INV-CONFIG-002`), read HERE: before the cancellation fence below, before
  // the per-child refund transactions, and once for the whole organiser cancel.
  //
  // It is the REFUND TIER for every paid child (`daysUntilDate` against the
  // cancellation policy's thresholds), and this module's own header already
  // states that the tier must be frozen once because it can drift across a
  // >24h re-drive. Resolving it once, out here, makes that true for the day as
  // well as the plan. `INV-LOCK-004`: the zone cannot take a transaction client and
  // the fence holds `lock(1)`; the year-end each child's hosting review needs
  // (#5604) is read here likewise. The runtime reader, not `club-time/server`:
  // `src/instrumentation.node.ts` reaches this module through `payment-recovery.ts`.
  const todayAtClub = clubToday(await readClubTimeZoneOutsideRequest());
  const yearEndMonth = runYearEndMonth ?? (await clubFinancialYearEndMonth());

  // Durable cancellation fence: settle/reaper/cancel all serialize on lock(1).
  // Once CANCELLED commits, a later settlement apply must refuse to promote
  // children. If settle won first, the post-fence reads below observe its
  // SUCCEEDED/PAID state and run the refund path. No provider call occurs while
  // this transaction is open.
  const cancellationFence = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await tx.groupBooking.update({
      where: { id: group.id },
      data: { status: GroupBookingStatus.CANCELLED },
    });
    // Return the exact settlement identity that existed at the cancellation
    // serialization point.  A pre-lock null must stay null (a later creator is
    // fenced by CANCELLED), while a pre-lock re-point to a newer intent must
    // cancel/fail that newer intent rather than the stale route snapshot.
    const settlement = await tx.groupBookingSettlement.findUnique({
      where: { groupBookingId: group.id },
    });
    const queuedVoid = settlement?.xeroInvoiceId
      ? await enqueueXeroGroupSettlementInvoiceVoidOperation(settlement.id, {
          createdByMemberId: sessionUserId,
          store: tx,
        })
      : null;
    return {
      settlement,
      queuedVoidOperationId: queuedVoid?.queueOperationId ?? null,
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  // The compensating row committed atomically with CANCELLED.  This kick is
  // opportunistic only; the normal outbox cron owns durable retry.
  if (cancellationFence.queuedVoidOperationId) {
    void kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch((err) =>
      logger.error(
        { err, groupBookingId: group.id },
        "Failed to kick queued Xero group-invoice VOID after cancellation"
      )
    );
  }

  const children = await prisma.booking.findMany({
    where: {
      parentBookingId: organiserBookingId,
      organiserSettled: true,
      deletedAt: null,
      status: { in: [...ACTIVE_CHILD_STATUSES] },
    },
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    include: { member: true, organisation: { select: { name: true, email: true } }, payment: true },
  });

  let settlement = cancellationFence.settlement;

  // Mid-settlement: an open (PENDING) intent with children committed to CONFIRMED
  // but not yet captured. Void the intent and fail the settlement BEFORE
  // cancelling the children, so the success webhook — which only settles CONFIRMED
  // children — cannot charge the organiser for beds we are about to release.
  if (
    settlement &&
    settlement.status === PaymentStatus.PENDING &&
    settlement.stripePaymentIntentId
  ) {
    // Capture the non-null row in a const so the async closure below keeps the
    // narrowing (`settlement` is now a `let`, reassigned after the reload).
    const openSettlement = settlement;
    // The Stripe void is an external provider call — keep it OUTSIDE the DB
    // transaction (the whole point of the lock discipline).
    try {
      await cancelPaymentIntentIfCancellable(openSettlement.stripePaymentIntentId!);
    } catch (err) {
      logger.error(
        { err, groupBookingId: group.id },
        "Failed to void open group settlement intent on organiser cancel"
      );
    }
    // #1881 — the FAILED claim was previously a bare `update` gated on a STALE
    // in-memory status read, taking NO lock, so it could not mutually exclude a
    // concurrent settle/reaper (which now serialise on lock(1)). Mirror
    // markGroupSettlementIntentFailed: take lock(1), re-read, and status-guard
    // the FAILED claim so a settle that captured the organiser's money under
    // the same lock is never clobbered back to FAILED.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await tx.groupBookingSettlement.updateMany({
        where: {
          id: openSettlement.id,
          stripePaymentIntentId: openSettlement.stripePaymentIntentId,
          status: PaymentStatus.PENDING,
        },
        data: { status: PaymentStatus.FAILED },
      });
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  }

  // #1881 — RELOAD the FULL settlement row AFTER the guarded FAILED claim so
  // every refund decision below reads ONE consistent status. A concurrent
  // settle can capture the organiser's money under lock(1) between the initial
  // load (~:197) and here, flipping the settlement PENDING -> SUCCEEDED and the
  // children CONFIRMED -> PAID. Reading only a repointed `settled` flag while
  // the refund-firing guard, the REFUNDED/PARTIALLY_REFUNDED flip and its
  // decision still read the STALE in-memory row was strictly worse than no
  // re-read: `settled` would compute + persist a refund plan, but the stale
  // guard (status !== SUCCEEDED) would SKIP the whole refund block — no Stripe
  // refund, no REFUNDED flip, no durable recovery armed — while the child loop
  // still wrote phantom per-child refund mirrors for money that never moved.
  // Reassigning `settlement` to the fresh row makes the plan, the Stripe
  // refund, the status flip, the recovery enqueue, and the per-child mirrors
  // all agree on one status: when settle won the race (now SUCCEEDED) the
  // owed refund FIRES and recovery is armed; a stale read can no longer strand
  // the organiser's money behind phantom mirrors.
  if (settlement) {
    const freshSettlement = await prisma.groupBookingSettlement.findUnique({
      where: { id: settlement.id },
    });
    if (freshSettlement) {
      settlement = freshSettlement;
    }
  }

  // Refund the organiser when the group was already settled (#3653). A CARD
  // settlement refunds each paid child with its OWN refund out of the combined
  // intent, sized from what remains of its payment after any edit's refund - one
  // debt per child, frozen with the settlement's plan under lock(1) before any
  // provider call; a re-drive replays the frozen debts rather than re-tiering
  // them (`organiser-child-refund.ts`). Two cases keep the `{childId: cents}`
  // plan whose mirrors and notes this function writes itself (`mirrorPlan`): a
  // plan frozen before #3653 (one Stripe refund for the whole group, finished
  // the way it started), and an Internet Banking settlement, whose refund the
  // club pays by hand and which no Stripe refund can back.
  const bankChildrenWithExtras = new Set<string>();
  if (settlement && !settlement.stripePaymentIntentId) {
    for (const child of children) {
      if ((await readOrganiserExtraState(prisma, child.id)).invoices.length > 0) bankChildrenWithExtras.add(child.id);
    }
  }
  const settled = settlement?.status === PaymentStatus.SUCCEEDED;
  let refundByChildId = new Map<string, number>();
  // #3653: a per-child refund this run could not complete. Still owed - the
  // recovery runner completes it and audits the recovery - so the child's own
  // row must not say no payment was taken.
  let owedByChildId = new Map<string, number>();
  let totalRefundCents = 0;
  const mirrorPlan = settlement != null && isMirrorRefundPlan(settlement);

  if (settlement && mirrorPlan && settlement.refundPlan != null) {
    // A previous (crash-interrupted) run already computed + persisted the plan.
    // Reuse it verbatim; NEVER recompute.
    refundByChildId = deserializeRefundPlan(settlement.refundPlan);
  } else if (settlement && mirrorPlan && settled && children[0]) {
    const [firstChild] = children;
    const days = daysUntilDate(firstChild.checkIn, todayAtClub);
    const policy = await loadCancellationPolicy(firstChild.checkIn, firstChild.lodgeId);
    // Only an Internet Banking settlement reaches here: a card mirror plan is always stored (above). ALP-1060: every
    // bank plan is frozen under the global money fence, with all invoice debts, so inbound cash cannot land between
    // sizing and reserve and the card plan's hold-back is read under the lock that asserts it.
    refundByChildId = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      const persisted = await tx.groupBookingSettlement.findUniqueOrThrow({ where: { id: settlement.id }, select: { refundPlan: true } });
      if (persisted.refundPlan !== null) return deserializeRefundPlan(persisted.refundPlan);
      const planned = new Map<string, number>();
      for (const child of children) {
        const withExtras = bankChildrenWithExtras.has(child.id) && child.payment !== null;
        if (withExtras) await lockPaymentForRefundedTotal(tx, child.payment!.id);
        const extras = withExtras ? await readOrganiserExtraState(tx, child.id) : undefined;
        const refund = await planGroupCancelChildRefund(tx, child, { days, policy }, extras);
        if (!refund) continue;
        if (refund.refundAmountCents > 0) planned.set(child.id, refund.refundAmountCents);
        if (withExtras) {
          await reserveOrganiserExtraCancellation(tx, { bookingId: child.id, scopeId: groupCancelExtraScope(settlement.id, child.id), refundAmountCents: refund.refundAmountCents,
            refundBasisCents: refund.basisCents, refundPercentage: refund.refundPercentage, fixedFeeCents: getRefundTier(days, policy).fixedFeeCents, createdByMemberId: sessionUserId });
        }
      }
      // An empty plan with no invoice debt stays null: a stored plan is an unexecuted refund to the stuck-state tile.
      if (planned.size > 0 || bankChildrenWithExtras.size > 0) await tx.groupBookingSettlement.update({ where: { id: settlement.id }, data: { refundPlan: Object.fromEntries(planned) } });
      return planned;
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  } else if (settlement?.stripePaymentIntentId) {
    ({ refunded: refundByChildId, owed: owedByChildId } = await refundOrganiserCancelChildren({
      settlementId: settlement.id,
      organiserBookingId,
      firstChild: children[0] ?? null,
      activeChildStatuses: ACTIVE_CHILD_STATUSES,
      todayAtClub,
      format,
      actorMemberId: sessionUserId,
    }));
  }
  for (const cents of refundByChildId.values()) {
    totalRefundCents += cents;
  }
  // #3854: the plan as frozen, which a failed card refund below does not clear.
  const plannedMirrorRefunds = new Map(refundByChildId);

  // #4627: the journal's posting context, resolved before any child's transaction (`INV-LOCK-004`).
  const journal = await resolveBookingMoneyPostingContext();
  // Refund + settlement flip, guarded on SUCCEEDED so it fires exactly once
  // across re-drives: the plan survives this flip, so a re-drive after the flip
  // skips this block and only applies the reconstructed mirror below (crash after
  // flip). The Stripe idempotency key dedups a crash between refund and flip.
  if (
    mirrorPlan &&
    totalRefundCents > 0 &&
    settlement?.stripePaymentIntentId &&
    // #1881 — the SAME fresh-status value the plan was computed from, so the
    // plan, the refund, the flip and the mirrors never disagree on the status.
    settled
  ) {
    // F3 (#1351): persist the retry debt BEFORE the Stripe call. The anchor
    // paymentId satisfies the recovery-op schema FK only; the processor
    // dispatches on the key prefix and never derives money from it. The
    // delay keeps the cron from racing this very run; the inline happy path
    // closes the operation right after the flip.
    let recoveryEnqueued = false;
    try {
      const anchorPaymentId = await resolveSettlementRecoveryAnchorPaymentId(
        organiserBookingId,
        children
      );
      if (anchorPaymentId) {
        await enqueueGroupSettlementRefundRecovery({
          organiserBookingId,
          paymentId: anchorPaymentId,
          settlementId: settlement.id,
          paymentIntentId: settlement.stripePaymentIntentId,
          amountCents: totalRefundCents,
          retryDelayMs: GROUP_SETTLEMENT_REFUND_RETRY_DELAY_MS,
        });
        recoveryEnqueued = true;
      } else {
        logger.error(
          { groupBookingId: group.id, settlementId: settlement.id },
          "No anchor payment row for group settlement refund recovery; retry will not be durable"
        );
      }
    } catch (enqueueErr) {
      logger.error(
        { err: enqueueErr, groupBookingId: group.id, settlementId: settlement.id },
        "Failed to enqueue group settlement refund recovery before the inline refund"
      );
    }

    try {
      await reserveGroupCardRefundAttempt(journal, combinedRefundRow(settlement.id, settlement.stripePaymentIntentId, organiserBookingId, totalRefundCents));
      const refund = await processRefund({
        paymentIntentId: settlement.stripePaymentIntentId,
        amountCents: totalRefundCents,
        metadata: {
          groupBookingId: group.id,
          reason: "organiser_cancellation",
        },
        // Key by the stable settlement id, not the tier-dependent amount.
        // The amount-in-key was a foot-gun: a >24h re-run in a different policy
        // tier would compute a different amount -> a different key -> a second
        // refund, and within 24h the same-key/different-params call errors.
        // Keying by settlement id removes the foot-gun (belt-and-suspenders),
        // but the real guarantee this refund runs once is #1160's upstream
        // single-flight cancel plus this SUCCEEDED guard — the persisted plan
        // makes the re-drive skip this block rather than re-refund. The
        // recovery replay (#1351) reuses this exact key, so an ambiguous
        // failure (Stripe refunded, response lost) is replayed, not repeated.
        idempotencyKey: `group_cancel_refund_${settlement.id}`,
      });
      // #4103 (`INV-PAY-130`): a refusal fails like a throw - no flip, no mirrors, re-armed below.
      if (isRefusedRefundStatus(refund.status)) throw new Error(refusedRefundMessage(totalRefundCents, format));
      await prisma.groupBookingSettlement.update({
        where: { id: settlement.id },
        data: {
          status:
            totalRefundCents >= settlement.amountCents
              ? PaymentStatus.REFUNDED
              : PaymentStatus.PARTIALLY_REFUNDED,
        },
      });
      if (recoveryEnqueued) {
        await markGroupSettlementRefundRecoverySucceeded({
          settlementId: settlement.id,
        }).catch((markErr) =>
          logger.error(
            { err: markErr, settlementId: settlement.id },
            "Failed to close group settlement refund recovery; the replay is a safe no-op"
          )
        );
      }
    } catch (err) {
      // F3 (#1351, owner-decided durable auto-retry — this branch previously
      // ABANDONED the refund: it nulled the persisted plan and left the
      // settlement SUCCEEDED 'for an operator to reconcile' with no alert and
      // no re-attempt path). Now: KEEP the plan frozen (a >24h retry must
      // execute the recorded tier, never recompute), zero this run's
      // per-child refund view so the loop below still cancels the children
      // and releases their beds WITHOUT writing refund mirrors (no money has
      // moved), and pull the pre-persisted recovery operation forward for an
      // immediate first retry. The replay reuses the same Stripe key, flips
      // the settlement, applies the mirrors, and enqueues the Xero credit
      // notes; admins are alerted only if its retries exhaust.
      const plannedRefundCents = totalRefundCents;
      logger.error(
        { err, groupBookingId: group.id, totalRefundCents: plannedRefundCents },
        "Failed to refund group settlement on organiser cancel; durable recovery will retry with the frozen plan"
      );
      refundByChildId.clear();
      totalRefundCents = 0;
      try {
        const anchorPaymentId = await resolveSettlementRecoveryAnchorPaymentId(
          organiserBookingId,
          children
        );
        if (anchorPaymentId) {
          await enqueueGroupSettlementRefundRecovery({
            organiserBookingId,
            paymentId: anchorPaymentId,
            settlementId: settlement.id,
            paymentIntentId: settlement.stripePaymentIntentId,
            amountCents: plannedRefundCents,
            retryDelayMs: 0,
            lastError: err instanceof Error ? err.message : String(err),
          });
        }
      } catch (enqueueErr) {
        logger.error(
          { err: enqueueErr, groupBookingId: group.id, settlementId: settlement.id },
          "Failed to re-arm group settlement refund recovery after inline refund failure"
        );
      }
    }
  }

  // #4042 (`INV-PAY-124`): the organiser's hand-back is alerted once the loop ends (finally), at least once.
  try {
  for (const child of children) {
    const refundForChild = refundByChildId.get(child.id) ?? 0;
    const owedForChild = owedByChildId.get(child.id) ?? 0;
    // Captured from inside the per-child tx so the best-effort outbox worker
    // kick can run POST-commit (the enqueue itself is now durable — below).
    let queuedCreditNoteOperationId: string | null = null;
    let childClaimed = false;
    const raised: { handBack: GroupOrganiserHandBack | null } = { handBack: null };
    try {
      queuedCreditNoteOperationId = await prisma.$transaction(async (tx) => {
        let queuedOperationId: string | null = null;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await acquireLodgeCapacityLock(tx, child.lodgeId);
        const cancelled = await tx.booking.updateMany({
          where: { id: child.id, status: { in: [...ACTIVE_CHILD_STATUSES] } },
          data: {
            status: BookingStatus.CANCELLED,
            ...RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
            // Best-effort field clearing (#177): this bulk group-cancel child
            // transition has no per-booking audit context, so it mirrors the
            // capacity-hold sibling — clear the stale hold, no released audit.
            ...RELEASE_WHOLE_LODGE_HOLD_UPDATE,
          },
        });
        if (cancelled.count === 0) return null;
        childClaimed = true;
        await reconcileBedAllocationsForBookingWithGlobalLockHeld({
          bookingId: child.id,
          db: tx,
          previousRange: { checkIn: child.checkIn, checkOut: child.checkOut },
        });
        await releaseBookingPromoRedemptions(tx, child.id);
        await revokePaymentLinksForBooking(child.id, tx);
        // #3854 F2: the payment re-read under lock(1) (an edit refund's completion takes it too), so the
        // mirror never overwrites a refund paid since the load, nor the kept figure over-state by it.
        const payment = child.payment
          ? await tx.payment.findUniqueOrThrow({ where: { id: child.payment.id }, select: { id: true, status: true, amountCents: true, refundedAmountCents: true } })
          : null;
        // #3653: a per-child refund's mirror and note are its executor's.
        if (mirrorPlan && refundForChild > 0 && payment) {
          const nextRefunded = mirrorPlanRefundedCents(payment, refundForChild);
          let funding: Awaited<ReturnType<typeof recordGroupCancelRefundOnRows>> | undefined;
          if ((await tx.paymentTransaction.count({ where: { paymentId: payment.id, reason: ORGANISER_SHARE_RECEIPT_REASON } })) > 0) {
            // #4299 (F2): an extra invoice's cash gave this child payment
            // `PaymentTransaction` rows (`syncOrganiserExtraInvoiceCash` writes
            // the combined share's row first), which are then the record; a
            // mirror write would be undone by the next aggregate reconcile. The
            // refund goes on the rows, the share's first, as the cancel's does.
            funding = await recordGroupCancelRefundOnRows(tx, payment, nextRefunded - payment.refundedAmountCents);
          } else {
            // Ledger bypass is acceptable here: these organiser-settled child
            // payments have no PaymentTransaction rows (they were paid via the
            // combined settlement PI, not per-child intents), so there is no
            // ledger to post against — the per-child refundedAmountCents is the
            // record of record for these refunds.
            await tx.payment.update({
              where: { id: payment.id },
              data: {
                refundedAmountCents: nextRefunded,
                status:
                  nextRefunded >= payment.amountCents
                    ? PaymentStatus.REFUNDED
                    : PaymentStatus.PARTIALLY_REFUNDED,
              },
            });
          }
          // Xero refund credit note per paid child, allocated against that
          // child's own settlement invoice so the books balance per joiner.
          // Enqueued INSIDE this tx (store: tx) so the outbox row commits
          // atomically with the child cancel + refund mirror (#1257/#1377):
          // the enqueue is a DB outbox insert, not a Xero HTTP call, so it
          // may join the transaction safely. This closes the crash window
          // between the child-cancel commit and a post-commit enqueue — a
          // window that permanently stranded non-Stripe (Internet-Banking)
          // children, which carry no per-child xeroInvoiceId for the #1354
          // daily reconcile self-heal to recover. If the enqueue fails, the
          // whole child-cancel tx rolls back so no CANCELLED child is ever left
          // with a written refund mirror but no queued credit-note op (the
          // invariant this closes). On a genuine crash the reaper re-drives the
          // still-ACTIVE child; a caught-but-survived error follows the same
          // pre-existing best-effort `continue` below, and the reaper re-drives
          // that too — this fix adds no new reachable drift.
          //
          // #3209 corrects what this said. It claimed the reaper "only re-drives
          // not-yet-CANCELLED groups", which is false: `resumeInterruptedOrganiser
          // Cancels` selects on the ORGANISER BOOKING being CANCELLED plus a still
          // -active organiser-settled child, over the same status set this loop
          // claims. `GroupBooking.status` is not in that query at all.
          // #4299 (N-e): the notes follow how the PLAN was made, not what the
          // child holds now. A plan frozen with this child's invoice debts
          // reserved its notes (the refund ones bound to the hand-back here); a
          // plan frozen without them (an earlier run, or a child with no extra
          // invoice) takes the one refund note below, so a re-drive never
          // raises both or neither. The reverse - pre-#4299 code re-driving a
          // plan this code froze, possible only across a blue-green overlap -
          // raises its one note and binds nothing: the refund debts stay
          // WAITING_PAYMENT, never released, so nothing is paid twice.
          const extraScope = settlement ? groupCancelExtraScope(settlement.id, child.id) : null;
          const reserved = settlement && !settlement.stripePaymentIntentId && extraScope && await hasOrganiserExtraReservation(tx, child.id, extraScope);
          if (!reserved) {
            const queued = await enqueueXeroRefundCreditNoteOperation(payment.id, refundForChild, { createdByMemberId: sessionUserId, store: tx });
            queuedOperationId = queued.queueOperationId;
          }
          if (settlement && !settlement.stripePaymentIntentId) {
            raised.handBack = await recordGroupOrganiserHandBackShare(tx, { settlementId: settlement.id, organiserBookingId, plan: plannedMirrorRefunds, claimedChildId: child.id, funding, format });
            if (reserved && extraScope && raised.handBack) await bindOrganiserExtraRefundToHandBack(tx, { bookingId: child.id, handBackTaskId: raised.handBack.id, scopeId: extraScope });
          }
        }

        // #3209 (`INV-HOST-041`). The beds are reconciled above; ADULT SUPERVISION
        // was not. `ACTIVE_CHILD_STATUSES` includes CONFIRMED and PAID, the two
        // statuses that qualify a booking as a `SAME_BOOKING_OWNER` coverage
        // source, so cancelling this child can leave ANOTHER booking of the SAME
        // JOINER without a qualifying adult on the exact nights its non-member
        // guests are there — and nothing here ever looked. In this transaction so
        // the obligation commits with the cancellation, and through the
        // system-cancellation seam, whose docblock carries the argument for why an
        // organiser cancel must never be refusable. Fan-out stays one booking's
        // worth per child: `hostingSiblingWhere` is same-member only, so a joiner
        // never drags in the organiser or the other joiners.
        await reconcileHostingReviewForSystemCancellation(child.id, tx, yearEndMonth);
        // #3611: the child's stay is taken back under the lock(1) this
        // transaction took first. #3854: beside the mirror above, its plan's
        // refund posts; the club keeps the child's share of the settlement less
        // every refund made or owed on it, so owed(b) is zero once they post.
        // Posts only for a child confirmed on the ledger, which the group
        // settle does since #3854.
        await postGroupCancelChildLedgerLines(tx, {
          child: { ...child, payment },
          settlement,
          mirrorPlan,
          refundForChild,
          plannedRefundCents: plannedMirrorRefunds.get(child.id) ?? 0,
          journal,
        });
        // M6b (#4518, `INV-MONEY-058`): R05, after this child's R04 above: the club owes the share back until the organiser is repaid.
        if (raised.handBack) {
          await postHandBackObligation(tx, journal, { bookingId: child.id, taskId: groupHandBackShareId(raised.handBack.id, child.id),
            amountCents: raised.handBack.shareCents, origin: "APP", actorMemberId: sessionUserId, debtorRead: "booking-row" });
        }
        return queuedOperationId;
      }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    } catch (err) {
      logger.error(
        { err, bookingId: child.id, groupBookingId: group.id },
        "Failed to cancel group joiner booking on organiser cancel"
      );
      continue;
    }

    if (!childClaimed) continue;

    // #5466: its card refund above was recorded while it still read as live; what it holds for its notes is known now.
    if (child.payment) await recountAfterCardReturn(child.payment.id, "group-cancel");

    // Best-effort outbox worker kick, kept POST-commit (the outbox cron drains
    // the row regardless). Never inside the tx: that would put a Xero provider
    // HTTP call in the transaction.
    if (queuedCreditNoteOperationId && (await isXeroConnected())) {
      void kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch(
        (xeroErr) =>
          logger.error(
            { err: xeroErr, bookingId: child.id },
            "Failed to kick Xero refund credit note worker after organiser cancel"
          )
      );
    }

    logAudit({
      action: "booking.cancel",
      memberId: sessionUserId,
      targetId: child.id,
      subjectMemberId: bookingOwner(child).memberId,
      entityType: "Booking",
      entityId: child.id,
      category: "booking",
      severity: "critical",
      outcome: "success",
      summary: "Group joiner booking cancelled with organiser cancel",
      details:
        refundForChild > 0
          ? `Group organiser cancelled; refunded ${formatCents(refundForChild, format)} of the settled beds to the organiser`
          : owedForChild > 0
            ? `Group organiser cancelled; a refund of ${formatCents(owedForChild, format)} to the organiser's card is owed and will be retried`
            : "Group organiser cancelled; released the held spot (no payment taken)",
      metadata: {
        groupBookingId: group.id,
        organiserBookingId,
        statusBefore: child.status,
        refundForChild,
        owedRefundForChild: owedForChild,
        paymentId: child.payment?.id ?? null,
        organiserHandBackTaskId: raised.handBack?.id ?? null,
      },
      ipAddress,
    });

    // #3653: a per-child refund recorded its own REFUNDED event.
    const refundEvent = mirrorPlan && refundForChild > 0;
    await recordBookingEvent({
      bookingId: child.id,
      type: refundEvent ? BookingEventType.REFUNDED : BookingEventType.CANCELLED,
      actorMemberId: sessionUserId,
      amountCents: refundEvent ? refundForChild : undefined,
      reason: refundForChild > 0
          ? GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON
          : owedForChild > 0
            ? "Group organiser cancelled the booking; the refund to the organiser is owed and will be retried."
            : "Group organiser cancelled the booking, releasing this held spot.",
    }).catch((err) =>
      logger.error(
        { err, bookingId: child.id },
        "Failed to record booking event for cancelled group joiner"
      )
    );

    const joinerRefund = organiserCancelJoinerEmailRefund({ refundForChild, owedForChild, plannedRefundCents: plannedMirrorRefunds.get(child.id) ?? 0, cardSettlement: Boolean(settlement?.stripePaymentIntentId) });
    sendBookingCancelledEmail(
      { bookingId: child.id, recipientMemberId: bookingOwner(child).memberId },
      bookingOwner(child).member.email,
      bookingOwner(child).member.firstName,
      child.checkIn,
      child.checkOut,
      joinerRefund.refundCents,
      format,
      joinerRefund.refundMethod,
      0,
      child.lodgeId,
      "cancellation-policy",
      joinerRefund.sentenceCents,
    ).catch((err) =>
      logger.error(
        { err, bookingId: child.id },
        "Failed to send cancellation email to group joiner"
      )
    );

    processWaitlistForDates({
      checkIn: child.checkIn,
      checkOut: child.checkOut,
      lodgeId: child.lodgeId,
    }, format).catch((err) =>
      logger.error(
        { err, bookingId: child.id },
        "Failed to process waitlist after group joiner cancellation"
      )
    );

    // #3209 §7's immediate half: re-read the now-committed facts, open or resolve
    // the incident, notify the owner once. Scoped to THIS child because the drain
    // claims by owner and lodge and every joiner is a different owner, so the
    // organiser's own drain in `booking-cancel.ts` cannot reach them. It never
    // throws, and the cron sweep remains the authority on completion.
    await settleHostingCoverageAfterCommit({ bookingId: child.id, yearEndMonth });
  }
  } finally {
    // Outside every transaction; a task only a committed claim wrote; any unsent alert, so a crashed run's is retried.
    if (settlement && !settlement.stripePaymentIntentId) await alertUnsentGroupOrganiserHandBacks({ settlementId: settlement.id, organiserBookingId, format });
  }

  // The group was fenced CANCELLED before provider calls and child cleanup.

  logger.info(
    {
      groupBookingId: group.id,
      organiserBookingId,
      cancelledChildren: children.length,
      totalRefundCents,
    },
    "Cleaned up group booking on organiser cancel"
  );
}

type GroupSettlementRefundReplayOutcome =
  | "refunded"
  | "already_refunded"
  | "nothing_to_do"
  | "not_refundable";

export type GroupSettlementRefundReplayResult = {
  outcome: GroupSettlementRefundReplayOutcome;
  mirroredChildren: number;
};

/**
 * Replay an organiser-cancel settlement refund from the settlement's
 * PERSISTED refund plan (F3, #1351). Only a plan frozen before #3653 reaches
 * here; a per-child plan reads as empty and moves nothing. Invoked by the payment-recovery cron for
 * `group_settlement_refund_recovery_<settlementId>` operations after the
 * inline refund failed or the process died mid-cancel.
 *
 * Frozen-tier contract: the plan is applied VERBATIM — this function never
 * calls calculateRefundAmount, so a >24h retry can never land in a different
 * cancellation tier than the one recorded at cancel time.
 *
 * Idempotency:
 * - The Stripe refund reuses the inline `group_cancel_refund_<settlementId>`
 *   key, so an ambiguous inline failure (Stripe refunded, response lost) is
 *   answered with the original refund, never repeated - moved on past each
 *   refusal Stripe holds on the intent (#4103, `keyAfterStripeRefusals`).
 * - The settlement flip is guarded on SUCCEEDED; a crash-after-flip replay
 *   lands in the already_refunded branch and only completes the mirrors.
 * - Per-child refundedAmountCents mirrors are applied only to plan children
 *   whose booking is already CANCELLED (the inline loop is done with them)
 *   and whose plan share is not yet written (#3949: net of paid-back edit and
 *   appeal hand-backs, under the Payment row, `readGroupChildMirrorForPlanReplay`),
 *   so this can never double-apply against the inline loop or the #1236 reaper
 *   resume path, which own ACTIVE children.
 * - Xero credit-note enqueues are deduplicated by the outbox (watermark /
 *   canonical-note logic), keyed off the mirror written just before.
 *
 * Throws on Stripe failure so the recovery machinery applies backoff and
 * alerts only when retries exhaust (owner decision, 2026-07-06).
 */

/**
 * One child's mirror of a frozen pre-#3653 plan, inside the caller's
 * transaction. The replay and the Stuck States bank close share this body.
 * `paidBackBy` says where the money went. Only `card` enqueues a card credit
 * note: a bank close's joiner notes are its records' (#5267). A `bank` close
 * posts the child's plan refund as the bank refund it was (`INV-PAY-153`).
 */
export async function applyLegacyGroupChildRefundMirror(
  tx: Prisma.TransactionClient,
  input: {
    bookingId: string;
    paymentId: string;
    lodgeId: string;
    refundForChild: number;
    settlement: { id: string; source: PaymentSource };
    paidBackBy: "card" | "bank";
    /**
     * #5631: a share of a divided refund, which `planLegacyGroupRefundSplit`
     * has found unwritten under these same locks. An earlier refund on the
     * joiner then raises `refundedAmountCents` without being this share.
     */
    divided?: boolean;
  },
): Promise<{ applied: boolean; raised: boolean; refundedCents: number; queuedOperationId: string | null }> {
  const { bookingId, paymentId, lodgeId, refundForChild, paidBackBy } = input;
  const settlement = { ...input.settlement, refundPaidByBank: paidBackBy === "bank" };
  const payment = await readGroupChildMirrorForPlanReplay(tx, { bookingId, paymentId });
  if (!payment.claimedByGroupCancel) {
    return { applied: false, raised: false, refundedCents: 0, queuedOperationId: null };
  }
  if (payment.planShareWritten && !input.divided) {
    await postGroupSettlementRefundLedgerLine({
      store: tx,
      settlement,
      bookingId,
      lodgeId,
      refundCents: refundForChild,
    });
    return { applied: false, raised: false, refundedCents: 0, queuedOperationId: null };
  }
  const nextRefunded = mirrorPlanRefundedCents(payment, refundForChild);
  const applied = await tx.payment.updateMany({
    where: { id: paymentId, refundedAmountCents: payment.refundedAmountCents },
    data: {
      refundedAmountCents: nextRefunded,
      status: nextRefunded >= payment.amountCents ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED,
    },
  });
  if (applied.count !== 1) {
    return { applied: false, raised: false, refundedCents: 0, queuedOperationId: null };
  }
  const refundedCents = nextRefunded - payment.refundedAmountCents;
  // Only a card refund gets a card credit note; a bank close's note is its record's (#5267).
  const queued = paidBackBy === "card" ? await enqueueXeroRefundCreditNoteOperation(paymentId, refundedCents, { store: tx }) : null;
  await postGroupSettlementRefundLedgerLine({
    store: tx,
    settlement,
    bookingId,
    lodgeId,
    refundCents: refundForChild,
  });
  return { applied: true, raised: true, refundedCents, queuedOperationId: queued?.queueOperationId ?? null };
}

/** The replay's follow-up once a child's mirror has committed: the note kick, the audit and the booking event. */
export async function recordLegacyGroupChildRefundRecovered(input: {
  child: { id: string; memberId: string | null };
  settlementId: string;
  groupBookingId: string;
  paymentId: string;
  refundedCents: number;
  queuedOperationId: string | null;
  format: ClubFormat;
  outcome: string;
}): Promise<void> {
  const { child, settlementId, groupBookingId, paymentId, refundedCents, queuedOperationId, format, outcome } = input;
  await recountAfterCardReturn(paymentId, "legacy-group-refund"); // #5466
  if (queuedOperationId && (await isXeroConnected())) {
    void kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch((xeroErr) =>
      logger.error(
        { err: xeroErr, bookingId: child.id },
        "Failed to kick Xero refund credit note worker after settlement refund replay",
      ),
    );
  }
  logAudit({
    action: "booking.payment.refund_recovered",
    targetId: child.id,
    subjectMemberId: bookingOwner(child).memberId,
    entityType: "Booking",
    entityId: child.id,
    category: "booking",
    severity: "critical",
    outcome: "success",
    summary: "Group settlement refund recovered",
    details: `Recovered the organiser's settlement refund for this cancelled group joiner: ${formatCents(refundedCents, format)} (frozen plan replay).`,
    metadata: {
      settlementId,
      groupBookingId,
      refundForChild: refundedCents,
      paymentId,
      replayOutcome: outcome,
    },
  });
  await recordBookingEvent({
    bookingId: child.id,
    type: BookingEventType.REFUNDED,
    actorMemberId: null,
    amountCents: refundedCents,
    reason: "The organiser's settlement refund for this cancelled group booking was recovered and refunded to the organiser.",
  }).catch((eventErr) =>
    logger.error({ err: eventErr, bookingId: child.id }, "Failed to record booking event during settlement refund replay"),
  );
}

/** The combined refund as its recovery row names it (`enqueueGroupSettlementRefundRecovery`), for the journal's step before Stripe. It has no payment of its own (the row's anchor only satisfies a foreign key), so the step holds nothing for it until M9 (#4521) gives these old plans a debt and names the payment it sits on. */
function combinedRefundRow(settlementId: string, paymentIntentId: string, organiserBookingId: string, amountCents: number) {
  return { type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildGroupSettlementRefundRecoveryIdempotencyKey(settlementId),
    bookingId: organiserBookingId, paymentId: null, paymentIntentId, amountCents };
}

export async function executeGroupSettlementRefundPlan(
  settlementId: string,
  format: ClubFormat,
): Promise<GroupSettlementRefundReplayResult> {
  const settlement = await prisma.groupBookingSettlement.findUnique({
    where: { id: settlementId },
    include: { groupBooking: true },
  });
  if (!settlement) {
    logger.warn(
      { settlementId },
      "Group settlement refund replay found no settlement; nothing to do"
    );
    return { outcome: "nothing_to_do", mirroredChildren: 0 };
  }

  const plan = deserializeRefundPlan(settlement.refundPlan);
  let totalRefundCents = 0;
  for (const cents of plan.values()) {
    totalRefundCents += cents;
  }
  if (totalRefundCents <= 0) {
    return { outcome: "nothing_to_do", mirroredChildren: 0 };
  }

  let outcome: GroupSettlementRefundReplayOutcome;
  if (settlement.status === PaymentStatus.SUCCEEDED) {
    if (!settlement.stripePaymentIntentId) {
      // Internet-Banking settlements have no Stripe leg to refund; their
      // reconciliation is operator-driven and never enqueues this operation.
      return { outcome: "not_refundable", mirroredChildren: 0 };
    }
    const metadata = {
      groupBookingId: settlement.groupBookingId,
      reason: "organiser_cancellation",
    };
    await reserveGroupCardRefundAttempt(await resolveBookingMoneyPostingContext(),
      combinedRefundRow(settlement.id, settlement.stripePaymentIntentId, settlement.groupBooking.organiserBookingId, totalRefundCents));
    const refund = await processRefund({
      paymentIntentId: settlement.stripePaymentIntentId,
      amountCents: totalRefundCents,
      metadata,
      // #4103 (`INV-PAY-130`): moved on past each refusal Stripe holds, so a retry asks afresh.
      idempotencyKey: keyAfterStripeRefusals(`group_cancel_refund_${settlement.id}`, await listRefundsForPaymentIntent(settlement.stripePaymentIntentId), {
        amountCents: totalRefundCents,
        metadata,
      }),
    });
    // #4103: a refusal fails the attempt, never closing the row; the backoff asks again.
    if (isRefusedRefundStatus(refund.status)) throw new Error(refusedRefundMessage(totalRefundCents, format));
    await prisma.groupBookingSettlement.update({
      where: { id: settlement.id },
      data: {
        status:
          totalRefundCents >= settlement.amountCents
            ? PaymentStatus.REFUNDED
            : PaymentStatus.PARTIALLY_REFUNDED,
      },
    });
    outcome = "refunded";
  } else if (
    settlement.status === PaymentStatus.REFUNDED ||
    settlement.status === PaymentStatus.PARTIALLY_REFUNDED
  ) {
    // Crash between the inline flip and the mirror writes: only the mirrors
    // are outstanding.
    outcome = "already_refunded";
  } else {
    // FAILED/PENDING settlement: the plan is moot (nothing was captured or
    // the settlement was voided); do not move money.
    return { outcome: "not_refundable", mirroredChildren: 0 };
  }

  let mirroredChildren = 0;
  for (const [childId, refundForChild] of plan) {
    if (refundForChild <= 0) continue;

    const child = await prisma.booking.findUnique({
      where: { id: childId },
      include: { payment: true },
    });
    // ACTIVE children still belong to the inline loop / reaper resume path,
    // which cancel + mirror atomically; touching them here could double-apply.
    if (!child || child.status !== BookingStatus.CANCELLED || !child.payment) continue;
    // #3949 (`INV-PAY-137`): written or not is asked under the Payment row, net of paid-back hand-backs.
    // Mirror and durable Xero outbox insertion are one atomic unit (an enqueue
    // failure rolls the mirror back, so the replay never skips a stranded note).
    const mirrorResult = await prisma.$transaction(async (tx) =>
      applyLegacyGroupChildRefundMirror(tx, {
        bookingId: child.id,
        paymentId: child.payment!.id,
        lodgeId: child.lodgeId,
        refundForChild,
        settlement,
        paidBackBy: "card",
      }),
    );
    if (!mirrorResult.applied) continue;
    mirroredChildren += 1;
    await recordLegacyGroupChildRefundRecovered({
      child,
      settlementId,
      groupBookingId: settlement.groupBookingId,
      paymentId: child.payment.id,
      refundedCents: mirrorResult.refundedCents,
      queuedOperationId: mirrorResult.queuedOperationId,
      format,
      outcome,
    });
  }

  logger.info(
    { settlementId, outcome, mirroredChildren, totalRefundCents },
    "Group settlement refund replay completed"
  );

  return { outcome, mirroredChildren };
}

/**
 * Stale organiser-pays group settlement reaper (#1034).
 *
 * Initiating an organiser-pays settlement commits every child booking to
 * CONFIRMED (capacity-holding) before any money is charged. If the organiser
 * abandons the payment (closed tab, declined card never retried), nothing
 * released those beds: the children sat CONFIRMED-but-unpaid until check-in,
 * blocking capacity and the waitlist (PR #801 residual).
 *
 * This cron releases them: a settlement still unpaid (PENDING or FAILED) past
 * its deadline reverts its CONFIRMED unpaid children to PAYMENT_PENDING (their
 * pre-commit, non-capacity-holding state), voids any open Stripe intent so a
 * stale tab cannot capture, retires any combined Internet Banking invoice
 * through the outbox VOID (#3642), notifies the organiser and joiners, records
 * booking events, and triggers waitlist processing for the freed nights.
 *
 * Deadline: `updatedAt + GROUP_SETTLEMENT_REAP_HOURS` (default 48h), clamped
 * to the organiser booking's check-in so beds free before the stay begins,
 * with a two-hour floor so an arrival-day settlement is never reaped while
 * the organiser is mid-payment. A retry resets `updatedAt` (the initiate flow
 * upserts the settlement row), restarting the clock.
 *
 * Idempotent: children are re-read and reverted under the same advisory lock
 * the settle path takes, so a payment that lands just before the reaper wins
 * (SUCCEEDED settlements are skipped inside the lock), and a rerun finds no
 * CONFIRMED children and does nothing.
 *
 * Second phase (#1094): reverted children cannot be paid by the joiner (the
 * organiserSettled flag blocks joiner payment by design), so if the organiser
 * never retries, they would linger in PAYMENT_PENDING forever. Once a FAILED
 * settlement sits unretried through a second full reap window (fresh
 * `updatedAt` from the reap itself, same deadline function), its
 * organiser-settled PAYMENT_PENDING children are cancelled, each exactly
 * once, with a joiner notification. A settlement retry flips the status back
 * to PENDING and resets `updatedAt`, so a retry between reap and expiry
 * always keeps the children alive; both are re-checked on the fresh row
 * inside the advisory lock so a retry racing the cron wins. No capacity or
 * waitlist work is needed — PAYMENT_PENDING holds no beds.
 *
 * Third phase (#1236): resume an organiser-cancel group cleanup that a crash
 * interrupted. A re-invoked cancel 409s upstream (#1160) and never re-enters
 * the cleanup, so this phase re-drives it: an ORGANISER_PAYS group under a
 * CANCELLED organiser booking that still has active organiser-settled children
 * (older than a short grace) is unfinished even though the group fence is
 * already CANCELLED. It re-invokes the same idempotent
 * settleGroupBookingOnOrganiserCancel, whose persisted refund plan reconstructs
 * (never recomputes) the per-child refund mirror. This completes the local
 * booking/capacity/refund-mirror cleanup but does NOT heal the Xero mirror (see
 * resumeInterruptedOrganiserCancels' Xero residual note).
 *
 * Fourth phase (#3672, `INV-PAY-109`): a paid organiser-pays group still
 * holding an organiser-settled joiner its bill did not cover has that joiner
 * moved to paying for themselves (`releaseJoinersLeftBehindPaidSettlements`),
 * and any mid-stay switch's treasurer alert that has not yet reached anyone is
 * sent.
 */
import {
  BookingEventType,
  BookingStatus,
  GroupBookingPaymentMode,
  GroupBookingStatus,
  PaymentSource,
  PaymentStatus,
} from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import { prisma } from "@/lib/prisma";
import {
  // Shared with `group-cancel.ts`, which claims exactly this set (#3209,
  // `INV-SSOT`): a re-drive must be able to find what a cancel could not finish.
  ORGANISER_CANCEL_ACTIVE_CHILD_STATUSES,
  RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
  RELEASE_WHOLE_LODGE_HOLD_UPDATE,
} from "@/lib/booking-status";
import { cancelPaymentIntentIfCancellable } from "@/lib/stripe";
import { settleGroupBookingOnOrganiserCancel } from "@/lib/group-cancel";
import { releaseJoinersLeftBehindPaidSettlements } from "@/lib/group-late-joiner";
import { abandonGroupSettlementInvoiceInTx } from "@/lib/xero-group-settlement-void-outbox";
import {
  describeGroupSettlementInvoiceMoney,
  readGroupSettlementInvoiceState,
  type GroupSettlementInvoiceState,
} from "@/lib/xero-group-settlement-invoice-voids";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { XeroReconnectRequiredError } from "@/lib/xero-api-client";
import {
  alertGroupSettlementInvoice,
  alertGroupSettlementStartedStayOnce,
} from "@/lib/group-settlement-invoice-alerts";
import { bookingStayHasStarted } from "@/lib/booking-edit-policy";
import { clubTodayForStartedStay } from "@/lib/club-today-for-started-stay";
import { UNREADABLE_INVOICE_HOLD_BOUND_MS } from "@/lib/unreadable-invoice-hold-bound";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import { recordBookingEvent } from "@/lib/booking-events";
import { processWaitlistForDates } from "@/lib/waitlist";
import {
  sendGroupSettlementExpiredEmail,
  sendGroupJoinReleasedEmail,
  sendGroupJoinCancelledEmail,
} from "@/lib/email";
import logger from "@/lib/logger";
import { resendUnsentGroupOrganiserHandBackAlerts } from "@/lib/group-organiser-hand-back";
import { clubFormatValues } from "@/lib/club-format-server";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";

const GROUP_SETTLEMENT_REAP_HOURS =
  Number(process.env.GROUP_SETTLEMENT_REAP_HOURS) || 48;

/**
 * Grace before the resume phase re-drives an interrupted organiser-cancel
 * cleanup. The organiser Booking's `updatedAt` is not touched by
 * settleGroupBookingOnOrganiserCancel, so `updatedAt < now - grace` cleanly
 * excludes a cleanup that has only just started (default 15 minutes).
 */
const GROUP_CANCEL_RESUME_GRACE_MINUTES =
  Number(process.env.GROUP_CANCEL_RESUME_GRACE_MINUTES) || 15;

/** Floor so an arrival-day settlement is not reaped while mid-payment. */
const MIN_GRACE_MS = 2 * 60 * 60 * 1000;

export interface GroupSettlementReapResult {
  scanned: number;
  reaped: number;
  releasedChildBookings: number;
  /** FAILED settlements whose reverted children were cancelled this run. */
  expiredSettlements: number;
  cancelledChildBookings: number;
  /** Interrupted organiser-cancel cleanups found by the resume phase (#1236). */
  scannedInterruptedCancels: number;
  /** Interrupted organiser-cancel cleanups this run re-drove to completion. */
  resumedInterruptedCancels: number;
  /** #4042: group organiser hand-back alerts this run sent that an earlier run left unsent. */
  resentHandBackAlerts: number;
  /**
   * #3642: Internet Banking settlements past their deadline NOT released
   * because their invoice has started being paid. Recorded with the cron run
   * (`CronJobRun.resultSummary`), beside the alert each one sends.
   */
  heldForInvoicePayment: number;
  /**
   * #3642: NOT released because Xero could not show their invoice this run
   * (held for up to seven days past the deadline).
   */
  heldForUnreadableInvoice: number;
  /**
   * #3635 (`INV-PAY-016`): Internet Banking groups NOT released because the
   * stay has started (their invoice unpaid, missing or unreadable in Xero).
   * Kept, with one treasurer alert, for reconciliation by hand, the rule a
   * single booking's hold follows.
   */
  heldForStartedStay: number;
  /**
   * #3672 (`INV-PAY-109`): joiners of a paid organiser-pays group its bill did
   * not cover, moved to paying for themselves this run.
   */
  releasedToMemberPays: number;
  /**
   * #3672: groups whose treasurer was alerted this run about such joiners
   * switched mid-stay (sent, or retried after a send that reached nobody).
   */
  startedStayAlerts: number;
}

/** The reap deadline for one settlement (exported for the operator dashboard). */
export function groupSettlementReapDeadline(
  updatedAt: Date,
  checkIn: Date,
  reapHours: number = GROUP_SETTLEMENT_REAP_HOURS
): Date {
  const windowMs = reapHours * 60 * 60 * 1000;
  return new Date(
    Math.max(
      updatedAt.getTime() + MIN_GRACE_MS,
      Math.min(updatedAt.getTime() + windowMs, checkIn.getTime())
    )
  );
}

const REAPABLE_SETTLEMENT_STATUSES = [
  PaymentStatus.PENDING,
  PaymentStatus.FAILED,
] as const;


export async function reapStaleGroupSettlements(
  now: Date = new Date()
): Promise<GroupSettlementReapResult> {
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  // #4042 (`INV-PAY-124`): keyed on the TASK, so an alert left unsent after a
  // group's last claim is retried - and run even when a step below throws.
  const resendAlerts = () =>
    resendUnsentGroupOrganiserHandBackAlerts(new Date(now.getTime() - GROUP_CANCEL_RESUME_GRACE_MINUTES * 60 * 1000), format)
      .catch((err: unknown) => { logger.error({ err }, "Failed to resend unsent group organiser hand-back alerts"); return 0; });
  let result: GroupSettlementReapResult;
  try {
    result = await reapAndResume(now, format);
  } catch (err) {
    await resendAlerts();
    throw err;
  }
  result.resentHandBackAlerts = await resendAlerts();
  return result;
}

async function reapAndResume(now: Date, format: ClubFormat): Promise<GroupSettlementReapResult> {
  const candidates = await prisma.groupBookingSettlement.findMany({
    where: { status: { in: [...REAPABLE_SETTLEMENT_STATUSES] } },
    select: {
      id: true,
      status: true,
      amountCents: true,
      updatedAt: true,
      stripePaymentIntentId: true,
      source: true,
      xeroInvoiceId: true,
      groupBookingId: true,
      groupBooking: {
        select: {
          status: true,
          organiserBookingId: true,
          organiserMember: {
            select: { id: true, email: true, firstName: true, lastName: true },
          },
          organiserBooking: { select: { checkIn: true, checkOut: true } },
        },
      },
    },
  });

  const result: GroupSettlementReapResult = {
    scanned: candidates.length,
    reaped: 0,
    releasedChildBookings: 0,
    expiredSettlements: 0,
    cancelledChildBookings: 0,
    scannedInterruptedCancels: 0,
    resumedInterruptedCancels: 0,
    resentHandBackAlerts: 0,
    heldForInvoicePayment: 0,
    heldForUnreadableInvoice: 0,
    heldForStartedStay: 0,
    releasedToMemberPays: 0,
    startedStayAlerts: 0,
  };

  for (const settlement of candidates) {
    const deadline = groupSettlementReapDeadline(
      settlement.updatedAt,
      settlement.groupBooking.organiserBooking.checkIn
    );
    if (now < deadline) {
      continue;
    }

    try {
      const invoiceGate = await invoiceAllowsRelease(settlement, {
        now,
        deadline,
        checkIn: settlement.groupBooking.organiserBooking.checkIn,
        format,
      });
      if (invoiceGate === "held_for_money") {
        result.heldForInvoicePayment += 1;
        continue;
      }
      if (invoiceGate === "held_unreadable") {
        result.heldForUnreadableInvoice += 1;
        continue;
      }
      if (invoiceGate === "held_started_stay") {
        result.heldForStartedStay += 1;
        continue;
      }
      const released = await releaseSettlementChildren(settlement.id, {
        organiserBookingId: settlement.groupBooking.organiserBookingId,
      });
      if (released === null || released.length === 0) {
        // Settled (or already reaped) in the meantime — nothing to release,
        // nothing to notify. A rerun lands here, keeping the cron idempotent.
        continue;
      }

      result.reaped += 1;
      result.releasedChildBookings += released.length;

      // #2576 §8: the revert recorded a bounded hosting re-evaluation per released
      // child. Drain it now the revert has committed, so a joiner's other booking
      // that has just lost its cover reaches the officer queue and its owner's inbox
      // on this pass rather than the next. Unfiltered and limited to the released
      // set's own size, because the children belong to DIFFERENT joiners and there is
      // no single owner to scope the claim to. Best-effort; the general cron sweep is
      // the authority on completion.
      await settleHostingCoverageAfterCommit({
        limit: Math.max(released.length, 5),
      });

      await finishReap({
        settlement,
        released,
        format,
      });
    } catch (err) {
      logger.error(
        { err, settlementId: settlement.id, groupBookingId: settlement.groupBookingId },
        "Failed to reap stale group settlement"
      );
    }
  }

  await expireReapedChildren(now, result);

  const leftBehind = await releaseJoinersLeftBehindPaidSettlements(now);
  result.releasedToMemberPays = leftBehind.released;
  result.startedStayAlerts = leftBehind.startedStayAlerts;

  await resumeInterruptedOrganiserCancels(now, result, format);

  return result;
}

/**
 * Resume phase (#1236): re-drive an organiser-cancel group cleanup that a crash
 * interrupted. Since #1160 the cancel path claims the organiser booking to
 * CANCELLED atomically and calls settleGroupBookingOnOrganiserCancel only on the
 * winning cancel; a re-invoked cancel 409s and never re-enters cleanup, so a
 * crash mid-cleanup leaves ORGANISER_PAYS joiner children holding beds / PAID
 * under a CANCELLED organiser booking with nothing to re-drive them.
 *
 * GroupBooking.CANCELLED is now the FIRST, durable settlement fence (#1881), so
 * interrupted work is detected by remaining active organiser-settled children
 * under a CANCELLED organiser booking, regardless of the already-fenced group
 * status. The organiser Booking's `updatedAt` is untouched by the cleanup, so
 * `updatedAt < now - grace` excludes a cleanup that has only just started. Each
 * match re-invokes the same idempotent cleanup — the persisted
 * refund plan makes it reconstruct (never recompute) the per-child refund mirror
 * and the SUCCEEDED guard fires the Stripe refund at most once across re-drives.
 *
 * Credit-note durability (#1257/#1377): a re-drive cannot see a child whose
 * booking already committed CANCELLED (the ACTIVE_CHILD_STATUSES filter
 * excludes it), but this is no longer a gap. settleGroupBookingOnOrganiserCancel
 * now enqueues each child's Xero refund credit note in the SAME transaction as
 * the child cancel + refund mirror, so a CANCELLED child always carries its
 * queued credit-note operation — the crash window is closed for every source,
 * including Internet-Banking children the #1354 daily reconcile self-heal
 * cannot recover. That daily self-heal remains a Stripe-only backstop.
 */
async function resumeInterruptedOrganiserCancels(
  now: Date,
  result: GroupSettlementReapResult,
  format: ClubFormat,
): Promise<void> {
  const cutoff = new Date(now.getTime() - GROUP_CANCEL_RESUME_GRACE_MINUTES * 60 * 1000);

  const interrupted = await prisma.groupBooking.findMany({
    where: {
      paymentMode: GroupBookingPaymentMode.ORGANISER_PAYS,
      organiserBooking: {
        status: BookingStatus.CANCELLED,
        deletedAt: null,
        updatedAt: { lt: cutoff },
        linkedBookings: {
          some: {
            organiserSettled: true,
            deletedAt: null,
            status: { in: [...ORGANISER_CANCEL_ACTIVE_CHILD_STATUSES] },
          },
        },
      },
    },
    select: { organiserBookingId: true, organiserMemberId: true },
  });

  result.scannedInterruptedCancels += interrupted.length;
  let yearEndMonth: number | undefined; // #5604: once per run, and only when there is work
  for (const group of interrupted) {
    try {
      // Actor = organiserMemberId (a real Member FK); ipAddress is the cron tag.
      await settleGroupBookingOnOrganiserCancel(
        group.organiserBookingId,
        group.organiserMemberId,
        "cron:group-cancel-resume",
        format, (yearEndMonth ??= await refreshFinancialYearConfig()),
      );
      result.resumedInterruptedCancels += 1;
    } catch (err) {
      logger.error(
        { err, organiserBookingId: group.organiserBookingId },
        "Failed to resume interrupted organiser-cancel group cleanup"
      );
    }
  }
}

/**
 * Second phase (#1094): cancel PAYMENT_PENDING organiser-settled children of
 * FAILED settlements that sat unretried through another full reap window.
 * Scanned fresh after phase one so a settlement reaped in this run (whose
 * `updatedAt` the reap just refreshed) is never expired in the same run.
 */
async function expireReapedChildren(
  now: Date,
  result: GroupSettlementReapResult
): Promise<void> {
  const failedSettlements = await prisma.groupBookingSettlement.findMany({
    where: { status: PaymentStatus.FAILED },
    select: {
      id: true,
      status: true,
      updatedAt: true,
      groupBookingId: true,
      groupBooking: {
        select: {
          organiserBookingId: true,
          organiserMember: {
            select: { id: true, email: true, firstName: true, lastName: true },
          },
          organiserBooking: { select: { checkIn: true, checkOut: true } },
        },
      },
    },
  });

  for (const settlement of failedSettlements) {
    const deadline = groupSettlementReapDeadline(
      settlement.updatedAt,
      settlement.groupBooking.organiserBooking.checkIn
    );
    if (now < deadline) {
      continue;
    }

    try {
      const cancelled = await cancelReapedChildren(settlement.id, {
        organiserBookingId: settlement.groupBooking.organiserBookingId,
        checkIn: settlement.groupBooking.organiserBooking.checkIn,
        now,
      });
      if (cancelled === null || cancelled.length === 0) {
        // Retried, settled, or already expired in the meantime — nothing to
        // cancel, nothing to notify. A rerun lands here, keeping the cron
        // idempotent.
        continue;
      }

      result.expiredSettlements += 1;
      result.cancelledChildBookings += cancelled.length;

      await finishExpiry({ settlement, cancelled });
    } catch (err) {
      logger.error(
        { err, settlementId: settlement.id, groupBookingId: settlement.groupBookingId },
        "Failed to expire reaped group settlement children"
      );
    }
  }
}

type ReleasedChild = {
  id: string;
  checkIn: Date;
  checkOut: Date;
  // The child's own lodge: the freed beds are at this lodge, so its waitlist
  // queue (not the default lodge's) is the one to re-process (multi-lodge).
  lodgeId: string;
  /**
   * The released child's OWNER. A group settlement is a member's, and a joiner
   * books under their own membership, so this is never null in practice —
   * `bookingOwner().member.id` is `undefined` only for an organisation, which
   * cannot join a group booking (#3369).
   */
  memberId: string | undefined;
  memberEmail: string;
  memberFirstName: string;
};

/**
 * #3642 (`INV-PAY-105`): an unpaid Internet Banking settlement is released only
 * once its emailed invoice is known to carry no money. Xero is read first,
 * outside every lock.
 *
 * - Money on it (part-paid, or paid for a different total): the group keeps its
 *   beds and the operators are alerted (the owner's #3643 rule for single
 *   bookings: never release a hold that has started being paid).
 * - Xero has no such invoice (deleted there, or reconnected to a different
 *   organisation): alert, and release. Nothing here can be paid, and the
 *   abandon VOID reads it again and never voids what it cannot find.
 * - Xero cannot answer (disconnected, the integration switched off, down):
 *   held, with an alert, for up to seven days past the deadline
 *   (`UNREADABLE_INVOICE_HOLD_BOUND_MS`, the single-booking hold's bound too),
 *   then released with an alert. Seven days is long enough to reconnect Xero
 *   after the alert, and short enough that an outage cannot keep unpaid beds
 *   from other members indefinitely. Releasing is money-safe: nothing is
 *   voided without a successful read, and a payment that still arrives alerts
 *   inbound.
 * - The stay has started (#3635, `INV-PAY-016`): whether Xero shows the
 *   invoice unpaid, does not have it, or cannot answer, the group is kept and
 *   the treasurer alerted once, exactly as a single booking's hold is. The
 *   organiser may already have paid by a transfer nobody has reconciled, so a
 *   release would cancel joiners arriving on a paid invoice.
 *
 * Only a PENDING settlement with an invoice is read. A cancelled group's
 * invoice belongs to the cancellation VOID (`INV-PAY-035`).
 */
async function invoiceAllowsRelease(
  settlement: {
    id: string;
    status: PaymentStatus;
    source: PaymentSource;
    xeroInvoiceId: string | null;
    groupBooking: { status: GroupBookingStatus };
  },
  context: { now: Date; deadline: Date; checkIn: Date; format: ClubFormat }
): Promise<"release" | "held_for_money" | "held_unreadable" | "held_started_stay"> {
  const { format } = context;
  if (
    settlement.status !== PaymentStatus.PENDING ||
    settlement.source !== PaymentSource.INTERNET_BANKING ||
    !settlement.xeroInvoiceId ||
    settlement.groupBooking.status === GroupBookingStatus.CANCELLED
  ) {
    return "release";
  }
  const invoiceId = settlement.xeroInvoiceId;
  let state: GroupSettlementInvoiceState | null = null;
  let unreadableReason: string | null = null;
  if (!(await loadEffectiveModuleFlags()).xeroIntegration) {
    unreadableReason = "the Xero integration is switched off";
  } else {
    try {
      state = await readGroupSettlementInvoiceState(invoiceId, "reap group settlement");
    } catch (err) {
      unreadableReason =
        err instanceof XeroReconnectRequiredError
          ? "Xero is disconnected"
          : "Xero could not be reached";
      logger.error(
        { err, settlementId: settlement.id, invoiceId },
        "Could not read the group settlement invoice before releasing it"
      );
    }
  }

  // #3635 (`INV-PAY-016`, the orchestrator's decision: a group is treated
  // like a single hold on check-in day). A group whose stay has started is
  // never released by this reaper, whatever Xero says about its invoice short
  // of money on it: kept, and the treasurer told once. The club's day is read
  // outside every lock; the derivation is the one the single hold asks.
  const keepStartedStay = async (invoiceSays: string) => {
    if (!bookingStayHasStarted(context.checkIn, await clubTodayForStartedStay(context.now))) {
      return false;
    }
    logger.warn(
      { settlementId: settlement.id, invoiceId },
      "Group settlement past its deadline on a stay that has started; kept for reconciliation by hand"
    );
    await alertGroupSettlementStartedStayOnce(
      {
        settlementId: settlement.id,
        invoiceId,
        errorMessage: `The group's settlement has run out of time and its stay has started, and its combined invoice ${invoiceId} ${invoiceSays}. The group has been kept, not released: the organiser may already have paid by bank transfer that nobody has reconciled yet. Reconcile the invoice by hand; this alert is not repeated.`,
      },
      format
    );
    return true;
  };

  if (unreadableReason || !state) {
    const reason = unreadableReason ?? "Xero could not be reached";
    if (await keepStartedStay(`could not be checked (${reason})`)) return "held_started_stay";
    const holdUntil = new Date(context.deadline.getTime() + UNREADABLE_INVOICE_HOLD_BOUND_MS);
    if (context.now >= holdUntil) {
      await alertGroupSettlementInvoice(
        {
          kind: "reaper_released_unchecked",
          settlementId: settlement.id,
          invoiceId,
          errorMessage: `The group's settlement ran out of time and its combined invoice ${invoiceId} could not be checked (${reason}), so at the end of its hold the group was released without checking it. Its VOID waits until Xero can be read. If the organiser has paid, reinstate the group by hand.`,
        },
        format
      );
      return "release";
    }
    await alertGroupSettlementInvoice(
      {
        kind: "reaper_held_unreadable",
        settlementId: settlement.id,
        invoiceId,
        errorMessage: `The group's settlement has run out of time, but its combined invoice ${invoiceId} could not be checked (${reason}), so the group's beds are being held rather than released. Reconnect Xero; if it still cannot be checked seven days past the deadline, the group will be released unchecked, unless its stay has started by then, when it is kept for you to reconcile.`,
      },
      format
    );
    return "held_unreadable";
  }

  if (state.kind === "not_found") {
    // A 404 is no read of the money, as for the single hold (`INV-PAY-107`).
    if (await keepStartedStay("is not in the connected Xero organisation")) {
      return "held_started_stay";
    }
    await alertGroupSettlementInvoice(
      {
        kind: "invoice_not_found",
        settlementId: settlement.id,
        invoiceId,
        errorMessage: `The group's settlement has run out of time, and its combined invoice ${invoiceId} is not in the connected Xero organisation (deleted, or Xero was reconnected to a different organisation). The group is being released and nothing will be voided. Check the invoice in the organisation it was raised in.`,
      },
      format
    );
    return "release";
  }
  if (state.kind !== "has_money") {
    if (await keepStartedStay("shows no payment yet")) return "held_started_stay";
    return "release";
  }
  logger.error(
    { settlementId: settlement.id, invoiceId, state },
    "Group settlement invoice has started being paid; not releasing the group"
  );
  await alertGroupSettlementInvoice(
    {
      kind: "reaper_held_for_money",
      settlementId: settlement.id,
      invoiceId,
      errorMessage: `The group's combined invoice ${invoiceId} has ${describeGroupSettlementInvoiceMoney(state, format)} but is not fully paid, and the settlement's time has run out. The group's beds are being held rather than released. Reconcile with the organiser: collect the rest, or refund and release the group.`,
    },
    format
  );
  return "held_for_money";
}

/**
 * Revert the settlement's CONFIRMED unpaid children to PAYMENT_PENDING under
 * the same advisory lock the settle path takes. Returns null when the
 * settlement succeeded in the meantime (payment race — the payment wins).
 */
async function releaseSettlementChildren(
  settlementId: string,
  { organiserBookingId }: { organiserBookingId: string }
): Promise<ReleasedChild[] | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;

    const current = await tx.groupBookingSettlement.findUnique({
      where: { id: settlementId },
      select: {
        status: true,
        xeroInvoiceId: true,
        updatedAt: true,
        groupBooking: { select: { status: true } },
      },
    });
    if (
      !current ||
      !(REAPABLE_SETTLEMENT_STATUSES as readonly PaymentStatus[]).includes(
        current.status
      )
    ) {
      return null;
    }

    const candidateChildren = await tx.booking.findMany({
      where: {
        parentBookingId: organiserBookingId,
        organiserSettled: true,
        deletedAt: null,
        status: BookingStatus.CONFIRMED,
      },
      select: {
        id: true,
        checkIn: true,
        checkOut: true,
        lodgeId: true,
        member: { select: { id: true, email: true, firstName: true } },
        // #3369: the owner may be an Organisation; bookingOwner() reads both.
        organisation: { select: { name: true, email: true } },
      },
    });
    const lockedLodgeIds = new Set(
      candidateChildren.map((child) => child.lodgeId),
    );
    for (const lodgeId of [...lockedLodgeIds].sort()) {
      await acquireLodgeCapacityLock(tx, lodgeId);
    }
    const children = await tx.booking.findMany({
      where: {
        parentBookingId: organiserBookingId,
        organiserSettled: true,
        deletedAt: null,
        status: BookingStatus.CONFIRMED,
      },
      select: {
        id: true,
        checkIn: true,
        checkOut: true,
        lodgeId: true,
        member: { select: { id: true, email: true, firstName: true } },
        // #3369: the owner may be an Organisation; bookingOwner() reads both.
        organisation: { select: { name: true, email: true } },
      },
    });
    if (children.some((child) => !lockedLodgeIds.has(child.lodgeId))) {
      throw new Error(
        "Group settlement child lodge changed during reaper lock acquisition; retry",
      );
    }

    const claimedChildren: typeof children = [];
    // #3039: ONE Group Trip fan-out for the whole loop, not one per child. Every
    // child of this settlement is in the same trip, and each child's fan-out would
    // otherwise enumerate every other child — a bounded read per child, but O(n^2)
    // work and n-1 duplicate queue rows per sibling, all inside one transaction
    // holding the global and per-lodge keys. Shared and mutated by the seam; see
    // `GroupTripFanOutOptions`. NOT `bestEffort`: this revert TAKES cover away, so a
    // contended trip must roll the pass back rather than skip the escalation.
    const settledTripIds = new Set<string>();
    for (const child of children) {
      // Status-guarded revert (#1881): CONFIRMED -> PAYMENT_PENDING only. Under
      // the shared lock(1) a concurrent settle (which now also takes lock(1))
      // cannot interleave; the guard makes the no-clobber guarantee structural.
      const reverted = await tx.booking.updateMany({
        where: { id: child.id, status: BookingStatus.CONFIRMED },
        data: { status: BookingStatus.PAYMENT_PENDING },
      });
      if (reverted.count === 0) continue;
      claimedChildren.push(child);
      // PAYMENT_PENDING does not hold capacity: drop the bed allocations.
      await reconcileBedAllocationsForBookingWithLodgeLockHeld({
        bookingId: child.id,
        db: tx,
        previousRange: { checkIn: child.checkIn, checkOut: child.checkOut },
      });

      // #2576 §8. THIS REVERT DE-CONFIRMS A COVERAGE SOURCE, and it was the
      // asymmetric half of the settlement pair: `group-settlement.ts` records the
      // re-evaluation when a settlement CREATES cover, and nothing recorded it when
      // an automated failure TAKES cover away. CONFIRMED is a
      // `HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES` member and PAYMENT_PENDING is
      // not, so a joiner attending as the qualifying adult on this child stops
      // counting for every other booking on their account the moment this runs —
      // silently, with no incident, no owner email and no officer-queue entry, on a
      // booking whose own review snapshot still read "compliant".
      //
      // §8 names both classes this falls under, "payment or booking lifecycle
      // failure" and "automated status transitions", and requires exactly this:
      // allow the authoritative change and record the re-evaluation durably in the
      // same transaction. The cron drains it; nothing here can be refused.
      await enqueueOwnHostingCoverageReevaluation(
        child.id,
        tx,
        { cause: "SYSTEM_CHANGE" },
        undefined,
        { settledTripIds },
      );
    }

    // Write FAILED (bumping `updatedAt`) only when this pass did real work —
    // released children, or recorded the PENDING→FAILED abandonment. The
    // update restarts the clock the expiry phase (#1094) measures its second
    // window from, so re-writing it on every no-op pass over an already
    // FAILED settlement would keep reverted children in PAYMENT_PENDING
    // forever.
    const recordsAbandonment =
      claimedChildren.length > 0 || current.status !== PaymentStatus.FAILED;
    if (recordsAbandonment) {
      // Status-guarded FAILED claim (#1881): never overwrite a settlement a
      // concurrent settle already moved to SUCCEEDED/REFUNDED under lock(1).
      await tx.groupBookingSettlement.updateMany({
        where: {
          id: settlementId,
          status: {
            notIn: [
              PaymentStatus.SUCCEEDED,
              PaymentStatus.REFUNDED,
              PaymentStatus.PARTIALLY_REFUNDED,
            ],
          },
        },
        data: { status: PaymentStatus.FAILED },
      });
    }

    // #3642 (`INV-PAY-105`): a released settlement is no longer bound to its
    // combined Internet Banking invoice, so that invoice is retired in the same
    // commit — its VOID queued through the outbox, the settlement's pointer
    // dropped. Before this the reaper cancelled only a Stripe intent, and the
    // emailed invoice stayed AUTHORISED in receivables for a bill nobody owed.
    // A pass that finds an older FAILED row still carrying one (released before
    // this shipped) retires it too, without restarting the expiry clock. A
    // CANCELLED group's invoice is left alone: the cancellation VOID
    // (`INV-PAY-035`) owns it and reads the pointer this step would clear, and
    // a payment on it must read as "paid after the organiser cancelled".
    if (
      current.xeroInvoiceId &&
      current.groupBooking.status !== GroupBookingStatus.CANCELLED
    ) {
      await abandonGroupSettlementInvoiceInTx(tx, {
        settlementId,
        xeroInvoiceId: current.xeroInvoiceId,
        ...(recordsAbandonment ? {} : { preserveUpdatedAt: current.updatedAt }),
      });
    }

    return claimedChildren.map((child) => ({
      id: child.id,
      checkIn: child.checkIn,
      checkOut: child.checkOut,
      lodgeId: child.lodgeId,
      memberId: bookingOwner(child).member.id,
      memberEmail: bookingOwner(child).member.email,
      memberFirstName: bookingOwner(child).member.firstName,
    }));
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/**
 * Cancel the settlement's reverted PAYMENT_PENDING children under the same
 * advisory lock the settle path takes. Returns null when the settlement was
 * retried (PENDING again), paid (SUCCEEDED), or its expiry clock restarted in
 * the meantime — the retry always wins.
 */
async function cancelReapedChildren(
  settlementId: string,
  {
    organiserBookingId,
    checkIn,
    now,
  }: { organiserBookingId: string; checkIn: Date; now: Date }
): Promise<ReleasedChild[] | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;

    const current = await tx.groupBookingSettlement.findUnique({
      where: { id: settlementId },
      select: { status: true, updatedAt: true },
    });
    if (!current || current.status !== PaymentStatus.FAILED) {
      return null;
    }
    // Re-check the expiry deadline on the fresh row: a failed retry between
    // the scan and this lock restarted the clock.
    if (now < groupSettlementReapDeadline(current.updatedAt, checkIn)) {
      return null;
    }

    const children = await tx.booking.findMany({
      where: {
        parentBookingId: organiserBookingId,
        organiserSettled: true,
        deletedAt: null,
        status: BookingStatus.PAYMENT_PENDING,
      },
      select: {
        id: true,
        checkIn: true,
        checkOut: true,
        lodgeId: true,
        member: { select: { id: true, email: true, firstName: true } },
        // #3369: the owner may be an Organisation; bookingOwner() reads both.
        organisation: { select: { name: true, email: true } },
      },
    });

    const claimedChildren: typeof children = [];
    for (const child of children) {
      // Status-guarded cancel (#1881): PAYMENT_PENDING -> CANCELLED only, so a
      // concurrent settle retry that moved a child on cannot be clobbered.
      const cancelled = await tx.booking.updateMany({
        where: { id: child.id, status: BookingStatus.PAYMENT_PENDING },
        data: {
          status: BookingStatus.CANCELLED,
          ...RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
          // Best-effort field clearing (#177): this bulk reaper transition has
          // no per-booking audit context, so it mirrors the capacity-hold
          // sibling — clear the stale hold, no released audit.
          ...RELEASE_WHOLE_LODGE_HOLD_UPDATE,
        },
      });
      if (cancelled.count === 0) continue;
      claimedChildren.push(child);
    }

    return claimedChildren.map((child) => ({
      id: child.id,
      checkIn: child.checkIn,
      checkOut: child.checkOut,
      lodgeId: child.lodgeId,
      memberId: bookingOwner(child).member.id,
      memberEmail: bookingOwner(child).member.email,
      memberFirstName: bookingOwner(child).member.firstName,
    }));
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/** Post-commit side effects of the expiry phase: record events and notify. */
async function finishExpiry({
  settlement,
  cancelled,
}: {
  settlement: {
    id: string;
    groupBookingId: string;
    groupBooking: {
      organiserMember: { id: string; email: string; firstName: string; lastName: string };
    };
  };
  cancelled: ReleasedChild[];
}) {
  const organiser = settlement.groupBooking.organiserMember;
  const organiserName = `${organiser.firstName} ${organiser.lastName}`.trim();

  for (const child of cancelled) {
    await recordBookingEvent({
      bookingId: child.id,
      type: BookingEventType.CANCELLED,
      reason:
        "The group organiser's combined payment was never completed; this pending place has been cancelled.",
    });

    try {
      await sendGroupJoinCancelledEmail({
        bookingContext: {
          bookingId: child.id,
          recipientMemberId: bookingOwner(child).memberId ?? null,
        },
        email: child.memberEmail,
        firstName: child.memberFirstName,
        organiserName,
        checkIn: child.checkIn,
        checkOut: child.checkOut,
      });
    } catch (err) {
      logger.error(
        { err, bookingId: child.id },
        "Failed to send group join cancelled email to joiner"
      );
    }
  }

  logger.info(
    {
      groupBookingId: settlement.groupBookingId,
      settlementId: settlement.id,
      cancelledCount: cancelled.length,
    },
    "Expired reaped group settlement children"
  );
}

/** Post-commit side effects: void the intent, record events, notify, waitlist. */
async function finishReap({
  settlement,
  released,
  format,
}: {
  settlement: {
    id: string;
    amountCents: number;
    stripePaymentIntentId: string | null;
    groupBookingId: string;
    groupBooking: {
      // #2258: the organiser's own booking id gates the settlement emails.
      organiserBookingId: string;
      organiserMember: { id: string; email: string; firstName: string; lastName: string };
      organiserBooking: { checkIn: Date; checkOut: Date };
    };
  };
  released: ReleasedChild[];
  /** The club's format (#3565), resolved before any transaction by the caller. */
  format: ClubFormat;
}) {
  // Void the abandoned intent so a retained client_secret cannot capture. A
  // failed cancel is logged only: if the stale intent later captures, the
  // webhook safety net refunds it and alerts admins (#1021).
  if (settlement.stripePaymentIntentId) {
    try {
      await cancelPaymentIntentIfCancellable(settlement.stripePaymentIntentId);
    } catch (err) {
      logger.error(
        {
          err,
          settlementId: settlement.id,
          paymentIntentId: settlement.stripePaymentIntentId,
        },
        "Failed to cancel reaped group settlement intent; the webhook safety net covers a late capture"
      );
    }
  }

  for (const child of released) {
    await recordBookingEvent({
      bookingId: child.id,
      type: BookingEventType.BUMPED,
      reason:
        "The group organiser's combined payment was not completed in time; the held spot was released.",
    });
    processWaitlistForDates({
      checkIn: child.checkIn,
      checkOut: child.checkOut,
      // Re-process the freed lodge's own queue, not the default lodge's.
      lodgeId: child.lodgeId,
    }, format).catch((err) =>
      logger.error(
        { err, bookingId: child.id },
        "Failed to process waitlist after group settlement reap"
      )
    );
  }

  const organiser = settlement.groupBooking.organiserMember;
  const organiserBooking = settlement.groupBooking.organiserBooking;
  const organiserName = `${organiser.firstName} ${organiser.lastName}`.trim();

  try {
    await sendGroupSettlementExpiredEmail({
      bookingContext: {
        bookingId: settlement.groupBooking.organiserBookingId,
        recipientMemberId: organiser.id,
      },
      email: organiser.email,
      firstName: organiser.firstName,
      checkIn: organiserBooking.checkIn,
      checkOut: organiserBooking.checkOut,
      joinerCount: released.length,
      totalCents: settlement.amountCents,
    }, format);
  } catch (err) {
    logger.error(
      { err, groupBookingId: settlement.groupBookingId },
      "Failed to send settlement-expired email to organiser"
    );
  }

  for (const child of released) {
    try {
      await sendGroupJoinReleasedEmail({
        bookingContext: {
          bookingId: child.id,
          recipientMemberId: bookingOwner(child).memberId ?? null,
        },
        email: child.memberEmail,
        firstName: child.memberFirstName,
        organiserName,
        checkIn: child.checkIn,
        checkOut: child.checkOut,
      });
    } catch (err) {
      logger.error(
        { err, bookingId: child.id },
        "Failed to send settlement-expired email to joiner"
      );
    }
  }

  logger.info(
    {
      groupBookingId: settlement.groupBookingId,
      settlementId: settlement.id,
      releasedCount: released.length,
    },
    "Reaped stale group settlement"
  );
}

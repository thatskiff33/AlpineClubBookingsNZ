import "server-only";

import type { PaymentStatus, Prisma } from "@prisma/client";

import { groupSettlementRefundKey } from "@/lib/booking-ledger-posting-keys";
import { getRemainingRefundableCentsNetOf } from "@/lib/booking-payment-state";
import { groupCancelInProgress } from "@/lib/group-cancel-in-progress";
import { groupSettlementChildWorthCents } from "@/lib/group-settlement-invoice-binding";
import { readGroupChildMirrorForPlanReplay } from "@/lib/group-settlement-mirror-hand-back";
import { deserializeRefundPlan } from "@/lib/group-settlement-refund-plan";
import { allocateByLargestRemainder } from "@/lib/money-largest-remainder";
import { OPEN_HAND_BACKS_FOR_REFUND_APPEAL_SELECT } from "@/lib/manual-refund-task-settlement-rules";
import { organiserChildCommittedRefundCents } from "@/lib/organiser-child-refund";
import { formatCentsPlain } from "@/lib/utils";

/**
 * #5631 (owner decision, 30 Nov 2026; `INV-PAY-197`): HOW MUCH OF AN OLD
 * WHOLE-GROUP CARD REFUND EACH JOINER TAKES WHEN IT WAS PAID BACK BY BANK.
 *
 * The group cancel froze a `{joinerBookingId: cents}` split (pre-#3653). Where
 * every joiner's payment still has room for its saved share, the saved split
 * stands. Otherwise the whole refund is divided between the joiners that can
 * still take one, in proportion to each joiner's CURRENT booking value, with no
 * officer choice:
 *
 * - **Value** is `groupSettlementChildWorthCents`, the figure the group
 *   settlement charges a joiner (its price plus a recorded change fee).
 * - **Rounding** is `allocateByLargestRemainder`: whole cents that add up to
 *   the refund exactly. A tie goes to the lower booking id, so a second reading
 *   of the same rows gives the same split.
 * - **Left out**: a booking that is gone, is not cancelled, has no payment, is
 *   worth nothing now, or was cancelled by its own member with no refund made, owed or recorded.
 * - **Refused**, never clamped or shared out again: nobody left to take it, a
 *   share above what the joiner's payment has left, a joiner whose ledger
 *   already carries this settlement's refund line, or one its own member
 *   cancelled that has money already back, owed, or given back by that
 *   cancellation's own record. That refund may be the same money as its saved
 *   share, so nothing is paid on a guess. The record counts alone: before #3653
 *   such a cancellation said the money was refunded and left no refund row,
 *   debt or hand-back (`V5_PLANNED_REFUND_SHORT` in the census).
 *
 * No share is ever written yet when this is asked: the settlement is still
 * SUCCEEDED, and both the cancel and its replay flip it before the first mirror.
 * So an earlier refund on a joiner is some other refund, and takes up room.
 *
 * The close, the Stuck States list and the developer's report all read this one
 * planner (`INV-SSOT`). `lock` is for the close alone: it holds `lock(1)`, and
 * each joiner's `Payment` row is taken here in booking-id order
 * (`INV-LOCK-002`) before anything is written.
 */

type LegacyGroupRefundLeftOutReason = "gone" | "not-cancelled" | "no-payment" | "own-cancellation" | "worth-nothing";

export type LegacyGroupRefundDivision = {
  /** The split as the group cancel froze it. */
  savedPlan: Record<string, number>;
  joiners: { bookingId: string; valueCents: number; shareCents: number }[];
  leftOut: { bookingId: string; savedCents: number; reason: LegacyGroupRefundLeftOutReason }[];
};

export type LegacyGroupRefundSplit =
  | { kind: "saved"; shares: ReadonlyMap<string, number> }
  | { kind: "divided"; shares: ReadonlyMap<string, number>; division: LegacyGroupRefundDivision }
  | { kind: "group-cancelling" }
  | { kind: "refused"; reason: string };

type Sharer = { bookingId: string; valueCents: number; roomCents: number };

export async function planLegacyGroupRefundSplit(
  db: Prisma.TransactionClient,
  settlement: { id: string; stripePaymentIntentId: string | null; refundPlan: Prisma.JsonValue },
  options: { lock: boolean },
): Promise<LegacyGroupRefundSplit> {
  const saved = [...deserializeRefundPlan(settlement.refundPlan)]
    .filter(([, cents]) => cents > 0)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const sharers: Sharer[] = [];
  const leftOut: LegacyGroupRefundDivision["leftOut"] = [];
  let savedSplitStands = true;
  for (const [bookingId, savedCents] of saved) {
    const child = await db.booking.findUnique({
      where: { id: bookingId },
      select: {
        status: true,
        parentBookingId: true,
        finalPriceCents: true,
        payment: { select: { id: true, changeFeeCents: true } },
      },
    });
    const leaveOut = (reason: LegacyGroupRefundLeftOutReason) => leftOut.push({ bookingId, savedCents, reason });
    if (!child) {
      leaveOut("gone");
      continue;
    }
    // Its share is still the group cancel's to settle: dividing it now would pay it twice.
    if (await groupCancelInProgress(db, child)) return { kind: "group-cancelling" };
    if (child.status !== "CANCELLED") {
      leaveOut("not-cancelled");
      continue;
    }
    if (!child.payment) {
      leaveOut("no-payment");
      continue;
    }
    const mirror = await readGroupChildMirrorForPlanReplay(db, { bookingId, paymentId: child.payment.id }, options);
    const room = await readRoom(db, settlement, child.payment.id, mirror);
    if (!mirror.claimedByGroupCancel) {
      // The larger, not the sum: a refund made is usually the one its cancellation recorded.
      const givenBackCents = Math.max(room.spokenForCents, mirror.ownCancellationSettledCents);
      if (givenBackCents > 0) {
        return { kind: "refused", reason: `booking ${bookingId} was cancelled by its own member and ${formatCentsPlain(givenBackCents)} of its payment has gone back, is owed or was recorded as refunded, which may be the same money as its saved share` };
      }
      leaveOut("own-cancellation");
      continue;
    }
    if (savedCents > room.leftCents) savedSplitStands = false;
    const valueCents = groupSettlementChildWorthCents(child);
    if (valueCents <= 0) {
      leaveOut("worth-nothing");
      // Worth nothing now, but it can still take its saved share: only a division leaves it out.
      continue;
    }
    sharers.push({ bookingId, valueCents, roomCents: room.leftCents });
  }
  const posted = await db.bookingLedgerLine.findFirst({
    where: { postingKey: { in: saved.map(([bookingId]) => groupSettlementRefundKey(settlement.id, bookingId)) } },
    select: { bookingId: true },
  });
  if (posted) {
    return { kind: "refused", reason: `booking ${posted.bookingId}'s ledger already holds a refund line for this group payment` };
  }
  if (savedSplitStands && leftOut.every(({ reason }) => reason === "worth-nothing")) {
    return { kind: "saved", shares: new Map(saved) };
  }

  const totalCents = saved.reduce((sum, [, cents]) => sum + cents, 0);
  if (sharers.length === 0) {
    return { kind: "refused", reason: "none of the saved split's bookings is a cancelled booking of this group that is still worth anything" };
  }
  const shareCents = allocateByLargestRemainder(totalCents, sharers.map((sharer) => sharer.valueCents));
  const joiners = sharers.map((sharer, index) => ({ ...sharer, shareCents: shareCents[index]! }));
  for (const joiner of joiners) {
    if (joiner.shareCents > joiner.roomCents) {
      return {
        kind: "refused",
        reason: `booking ${joiner.bookingId}'s share would be ${formatCentsPlain(joiner.shareCents)} and its payment has ${formatCentsPlain(joiner.roomCents)} left to refund`,
      };
    }
  }
  return {
    kind: "divided",
    shares: new Map(joiners.filter((joiner) => joiner.shareCents > 0).map((joiner) => [joiner.bookingId, joiner.shareCents])),
    division: {
      savedPlan: Object.fromEntries(saved),
      joiners: joiners.map(({ bookingId, valueCents, shareCents: cents }) => ({ bookingId, valueCents, shareCents: cents })),
      leftOut,
    },
  };
}

/** What of the joiner's payment has gone back, is owed back or is promised by hand, and what that leaves to refund. */
async function readRoom(
  db: Prisma.TransactionClient,
  settlement: { stripePaymentIntentId: string | null },
  paymentId: string,
  payment: { status: PaymentStatus; amountCents: number; refundedAmountCents: number },
): Promise<{ spokenForCents: number; leftCents: number }> {
  const committedCents = settlement.stripePaymentIntentId
    ? await organiserChildCommittedRefundCents(db, { id: paymentId, refundedAmountCents: payment.refundedAmountCents }, settlement.stripePaymentIntentId)
    : payment.refundedAmountCents;
  // Every open hand-back, a cancellation's own (which carries no key) included: each is money still to go back.
  const open = await db.manualRefundTask.aggregate({ where: { paymentId, ...OPEN_HAND_BACKS_FOR_REFUND_APPEAL_SELECT.where }, _sum: { amountCents: true } });
  const promisedCents = open._sum.amountCents ?? 0;
  return {
    spokenForCents: committedCents + promisedCents,
    leftCents: getRemainingRefundableCentsNetOf({ ...payment, refundedAmountCents: committedCents }, promisedCents),
  };
}

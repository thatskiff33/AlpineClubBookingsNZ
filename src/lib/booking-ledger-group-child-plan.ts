/**
 * THE GROUP LINES HISTORY OWES ONE GROUP-SETTLED CHILD, PLANNED IN MEMORY
 * (#3854 scope 3 and its delta review's F1; design `docs/design/booking-ledger.md`
 * §5.2, §6; owner decision 2A on #3583).
 *
 * ONE planner, two readers (`INV-SSOT`):
 *
 *  - the back-post (`booking-ledger-back-post-group.ts`) reads the settlement,
 *    its children and the child's refund evidence under its locks, plans here,
 *    and posts what this returns;
 *  - the census (`booking-ledger-projection-census.ts`) plans the same lines
 *    from its one snapshot, without writing them, to decide whether a child
 *    with no lines is `GROUP_SETTLEMENT_OFF_LEDGER` — money the back-post WILL
 *    post and the census will then agree on — or a coverage gap that holds the
 *    gate (F1: a child the back-post would refuse is never waved through).
 *
 * Pure: it reads nothing. Every line comes from the live posters' planners and
 * keys (`booking-ledger-group-settlement-posting.ts`):
 *
 *   share   `planGroupSettlementShareLines` over every child the settlement paid
 *           (its captured payment, of the settlement's source), each at what
 *           that payment took for it (`joinerShareCents`). Sum or nothing: payments that do not add
 *           up to what the settlement collected post nothing, and the child is
 *           refused (`GROUP_SHARES_DO_NOT_RECONCILE`), never guessed.
 *   refund  `planGroupSettlementRefundLine` for a mirror plan's frozen share,
 *           only once the mirror is written (`mirrorPlanShareWritten`, the
 *           replay's own test); an unmirrored plan is the replay's to post.
 *   kept    an organiser cancel froze no CANCELLED snapshot (nor any kept or
 *           hand-back figure on its event), so the kept figure is the live
 *           cancel's own (`groupSettledChildKeptFrom`), re-derived from the
 *           payment as it stands: its refunds (a written mirror among them)
 *           and its open EDIT refund hand-backs (#3827, `INV-PAY-117`)
 *           together are what the cancel's refunds and the hand-backs it netted
 *           out came to, since an edit hand-back open at the cancel can since
 *           only have been paid (moving `refundedAmountCents` by what it
 *           closed) — never dismissed (`INV-PAY-117`'s refusal). A refund
 *           REQUEST's hand-back is not the cancel's: an appeal exists only on a
 *           cancelled booking (D-3813-7), so the live cancel never netted one.
 *           Open, it is the appeal's money in flight; paid, it posts its own
 *           refund and is taken back out of `refundedAmountCents` here;
 *           dismissed, nothing moved. Either way the kept figure stays what
 *           the cancel kept (#3854 sync lens F1). An appeal refunded to the
 *           organiser's card (#3956, `INV-PAY-123`) is the same: its debt
 *           and refund are in the child's refunds, made or owed, and come back
 *           out by its key (`organiserCardAppealRefundsFromRows`).
 */
import type { BookingStatus, ManualRefundTaskDirection, ManualRefundTaskKind, ManualRefundTaskStatus, PaymentSource } from "@prisma/client";

import type { BackPostRefusal } from "@/lib/booking-ledger-back-post-report";
import {
  planGroupSettlementRefundLine,
  planGroupSettlementShareLines,
  type GroupSettlementChildShare,
} from "@/lib/booking-ledger-group-settlement-posting";
import type { BookingLedgerPosting } from "@/lib/booking-ledger-write";
import { isCapturedPaymentStatus } from "@/lib/booking-payment-state";
import { cancellationKeptCents } from "@/lib/cancellation-kept";
import {
  deserializeRefundPlan,
  isMirrorRefundPlan,
  mirrorPlanRefundedCents,
  type OrganiserChildRefundEvidence,
} from "@/lib/group-settlement-refund-plan";
import { joinerShareCents, paidByEarlierGroupPayment, type JoinerPayment, type JoinerRefundDebt } from "@/lib/group-joiner-payment";
import { isEditRefundHandBackTask, isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { isGroupSettlementMirrorHandBackKind } from "@/lib/group-settlement-mirror-kinds";
import { isOrganiserChildAppealRefundKey, isOrganiserChildRefundKey } from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";

export type GroupChildSettlement = {
  id: string;
  source: PaymentSource;
  /** What the settlement collected: the shares must add up to it. */
  amountCents: number;
  stripePaymentIntentId: string | null;
  refundPlan: unknown;
  /** #4851: the plan's refund was closed on Stuck States as paid by bank (`legacyGroupRefundPaidByBank`). */
  refundPaidByBank: boolean;
};

/** One child of the organiser's booking that the organiser settled, as the settle flipped it. */
export type GroupChildSibling = {
  id: string;
  lodgeId: string;
  payment: (JoinerPayment & { status: string; source: PaymentSource }) | null;
  /** Its refund debts, which say whether an earlier payment of the group paid for it (`paidByEarlierGroupPayment`). */
  paymentRecoveryOperations: readonly JoinerRefundDebt[];
};

type ChildPayment = { status: string; source: PaymentSource; amountCents: number; refundedAmountCents: number };

/** Did the settlement pay this child — its captured payment, of the settlement's own source? */
function isPaidBySettlement<Payment extends Pick<ChildPayment, "status" | "source">>(
  payment: Payment | null,
  settlement: Pick<GroupChildSettlement, "source">,
): payment is Payment {
  return payment !== null && isCapturedPaymentStatus(payment.status) && payment.source === settlement.source;
}

/** How the organiser cancel refunded the child: the frozen `{childId: cents}` mirror plan, or #3653's per-child debts. */
function groupCancelRefundPlanKind(settlement: Pick<GroupChildSettlement, "refundPlan" | "stripePaymentIntentId">): "mirror" | "per-child" {
  return isMirrorRefundPlan(settlement) || !settlement.stripePaymentIntentId ? "mirror" : "per-child";
}

export type GroupSettledChildKeptPlan =
  | { kind: "mirror"; plannedRefundCents: number }
  | { kind: "per-child"; committedRefundCents: number };

/**
 * What the organiser's cancellation keeps of a child the settlement paid: what
 * it paid for the child less every refund made or still owed on it, so
 * `owed(b)` is zero once they post. `payment` as it stood when the organiser
 * cancelled it. The live cancel and the back-post share it.
 *
 * "Still owed" includes the payment's open edit and refund-request hand-backs
 * (#3827, `INV-PAY-117`): the cancel's refund was sized net of them
 * (`cancelRefundableBaseCents`), so the club does not keep them either — each
 * posts its own bank refund when the treasurer pays it, as on any booking
 * (`paidCancellationMoney`'s `paidAmountCents` nets them out the same way).
 */
export function groupSettledChildKeptFrom(
  payment: { amountCents: number; refundedAmountCents: number; openNonCancellationHandBackCents: number },
  plan: GroupSettledChildKeptPlan,
): number {
  const committedRefundCents =
    plan.kind === "per-child" ? plan.committedRefundCents : mirrorPlanRefundedCents(payment, plan.plannedRefundCents);
  // No credit applied and none restored: the organiser paid in money, so the
  // kept figure is what it retained (never below zero).
  return cancellationKeptCents({
    retainedAmountCents: Math.max(0, payment.amountCents - committedRefundCents - payment.openNonCancellationHandBackCents),
    appliedCreditCents: 0,
    creditRestoredCents: 0,
  });
}

/**
 * The child payment's hand-backs as the group history planner reads them
 * (#3827, `INV-PAY-117`; #3854 sync lens F1), from the rows already in hand
 * (the census's snapshot, which the back-post plans from too):
 *
 *  - `openEditRefundHandBackCents`: its OPEN edit refund hand-backs
 *    (`isEditRefundHandBackTask`) — the only hand-backs a live organiser
 *    cancel nets out, since no appeal exists before the child is cancelled.
 *  - `completedRefundRequestHandBackCents`: its COMPLETED refund-request
 *    hand-backs (`isRefundRequestHandBackTask`) — an appeal paid after the
 *    cancel, whose completion moved `refundedAmountCents` by its amount (a
 *    completed task's amount is what it settled; non-review kinds cannot be
 *    repriced), so the planner takes it back out to read the refunds as the
 *    cancel left them.
 *  - `completedOtherMirrorWritesCents` (#3949, `INV-PAY-137`): every OTHER
 *    completion that writes an Internet Banking child's mirror - an edit's
 *    hand-back, the joiner's own cancellation's (keyless,
 *    `isGroupSettlementMirrorHandBackKind`) and a refund-direction edit review.
 *    They are in `refundedAmountCents` and are NOT the plan's: the "is the
 *    plan's share written?" test takes them out (`mirrorPlanShareWritten`).
 *    The kept figure keeps them in: an edit's or a review's paid before the
 *    cancel were refunds it counted, an edit's paid after it the open
 *    hand-backs it netted (a review is refused after it), the same cents
 *    either way; a joiner-cancelled child takes its kept figure from its own
 *    snapshot.
 *
 * An open or dismissed refund-request hand-back counts for none: it moved
 * nothing, and the cancel never counted it.
 */
export type GroupChildHandBacks = {
  openEditRefundHandBackCents: number;
  completedRefundRequestHandBackCents: number;
  completedOtherMirrorWritesCents: number;
};

const OPEN: ManualRefundTaskStatus = "OPEN";
const COMPLETED: ManualRefundTaskStatus = "COMPLETED";
const EDIT_FINANCIAL_REVIEW: ManualRefundTaskKind = "EDIT_FINANCIAL_REVIEW";
const REFUND_TO_MEMBER: ManualRefundTaskDirection = "REFUND_TO_MEMBER";

export function groupChildHandBacksFromRows(
  paymentId: string,
  tasks: ReadonlyArray<{
    kind: string | null;
    status: string;
    occurrenceKey: string | null;
    paymentId: string | null;
    amountCents: number | null;
    settlementDirection: string | null;
  }>,
): GroupChildHandBacks {
  const sum = (matches: (task: (typeof tasks)[number]) => boolean) =>
    tasks.filter((task) => task.paymentId === paymentId && matches(task)).reduce((total, task) => total + (task.amountCents ?? 0), 0);
  return {
    openEditRefundHandBackCents: sum((task) => task.status === OPEN && isEditRefundHandBackTask(task)),
    completedRefundRequestHandBackCents: sum((task) => task.status === COMPLETED && isRefundRequestHandBackTask(task)),
    completedOtherMirrorWritesCents: sum(
      (task) =>
        task.status === COMPLETED &&
        ((isGroupSettlementMirrorHandBackKind(task) && !isRefundRequestHandBackTask(task)) ||
          // Exactly REFUND_TO_MEMBER, not `settlementRefundedMember` (ALP-1059):
          // this sums what moved the mirror, and only #3949's completion moves
          // it. A no-direction review completed before #3170 (whose check makes
          // every later one carry a direction), so before #3949: it refunded
          // the member but never touched `refundedAmountCents`.
          (task.kind === EDIT_FINANCIAL_REVIEW && task.settlementDirection === REFUND_TO_MEMBER)),
    ),
  };
}

/**
 * #3949 (`INV-PAY-137`): HAS A MIRROR PLAN'S SHARE BEEN WRITTEN ON THIS CHILD?
 * Before #3949 nothing but the organiser cancel moved an organiser-settled
 * child's `refundedAmountCents`, so any figure above zero meant "mirrored".
 * An Internet Banking child's paid-back edit and appeal hand-backs now move it
 * too, so the plan's share is written exactly when the total is above what
 * those hand-backs moved. The one test the cancel's recovery replay
 * (`executeGroupSettlementRefundPlan`) and this planner both ask, so the two
 * never disagree on whether the plan's refund is on the child.
 */
export function mirrorPlanShareWritten(refundedAmountCents: number, handBacks: GroupChildHandBacks): boolean {
  return refundedAmountCents - handBacks.completedRefundRequestHandBackCents - handBacks.completedOtherMirrorWritesCents > 0;
}

/**
 * #3956 (`INV-PAY-123`): a child's approved refund appeals paid out of the
 * organiser's combined card payment, which the cancel never counted:
 *
 *  - `recordedCents`: the debts Stripe has made (`SUCCEEDED`), which the
 *    executor wrote into `refundedAmountCents` and the refund rows;
 *  - `committedCents`: every such debt, made or still owed, as
 *    `organiserChildCommittedRefundFrom` counts them (made through the mirror
 *    and the refund rows, owed through `childOwedCents`).
 *
 * Each debt's amount is frozen at the approval and refused rather than clamped,
 * so its refund is exactly that amount.
 */
export type OrganiserCardAppealRefunds = { recordedCents: number; committedCents: number };

export function organiserCardAppealRefundsFromRows(input: {
  paymentId: string;
  paymentIntentId: string | null;
  operations: ReadonlyArray<{ status: string; amountCents: number; idempotencyKey: string; paymentId: string; paymentIntentId: string }>;
}): OrganiserCardAppealRefunds {
  const debts = input.operations.filter(
    (operation) =>
      input.paymentIntentId !== null &&
      operation.paymentIntentId === input.paymentIntentId &&
      operation.paymentId === input.paymentId &&
      isOrganiserChildAppealRefundKey(operation.idempotencyKey),
  );
  const sum = (rows: typeof debts) => rows.reduce((total, operation) => total + operation.amountCents, 0);
  return { recordedCents: sum(debts.filter((operation) => operation.status === "SUCCEEDED")), committedCents: sum(debts) };
}

/**
 * `organiserChildCommittedRefundCents`'s evidence, read from rows already in
 * hand (the census's snapshot): the child payment's recorded refunds, and its
 * `organiser_child_refund_` debts on the settlement's intent not yet SUCCEEDED
 * — the same filter `organiser-child-refund-committed.ts` (`committedCents`) puts in its
 * query. Exhausted debts count: the money is still owed.
 */
export function organiserChildRefundEvidenceFromRows(input: {
  paymentId: string;
  paymentIntentId: string;
  refunds: ReadonlyArray<{ status: string; amountCents: number }>;
  operations: ReadonlyArray<{ status: string; amountCents: number; idempotencyKey: string; paymentId: string; paymentIntentId: string }>;
}): OrganiserChildRefundEvidence {
  return {
    recordedRefundCents: input.refunds.filter((refund) => isRecordedRefundStatus(refund.status)).reduce((sum, refund) => sum + refund.amountCents, 0),
    childOwedCents: input.operations
      .filter(
        (operation) =>
          operation.paymentIntentId === input.paymentIntentId &&
          operation.paymentId === input.paymentId &&
          isOrganiserChildRefundKey(operation.idempotencyKey) &&
          operation.status !== "SUCCEEDED",
      )
      .reduce((sum, operation) => sum + operation.amountCents, 0),
  };
}

export type GroupChildPlan =
  | {
      kind: "plan";
      /** The share and any plan refund, posted after the child's confirmation. */
      postings: BookingLedgerPosting[];
      steps: string[];
      /** The organiser cancel's kept figure; null where the generic CANCELLED-snapshot reading applies. */
      cancellationKeptCents: number | null;
    }
  | { kind: "refuse"; reason: BackPostRefusal; detail: string };

/** The share of each joiner the settlement's CURRENT payment paid for, at what the payment took for them (`joinerShareCents`); never an earlier payment's joiner (#4521). */
export function currentPaymentShares(
  settlement: Pick<GroupChildSettlement, "source" | "stripePaymentIntentId">,
  siblings: readonly GroupChildSibling[],
): GroupSettlementChildShare[] {
  return siblings.flatMap((sibling) =>
    isPaidBySettlement(sibling.payment, settlement) && !paidByEarlierGroupPayment(settlement, sibling.paymentRecoveryOperations)
      ? [{ bookingId: sibling.id, lodgeId: sibling.lodgeId, shareCents: joinerShareCents(sibling.payment) }]
      : [],
  );
}

/**
 * The group lines history owes one child, or null where the settlement's current
 * payment did not pay it (the back-post then treats it as any other booking). A
 * joiner an EARLIER payment of the group paid for (`paidByEarlierGroupPayment`)
 * is in no share of the current one: what that payment took is no longer on the
 * settlement, so only its own receipt can say it (#4521).
 * `perChildCommittedRefundCents` is `organiserChildCommittedRefundCents` for the
 * child's payment, needed only for a child cancelled without a snapshot under a
 * per-child plan (`needsPerChildCommittedRefund`).
 */
export function planGroupChildLines(input: {
  child: { id: string; lodgeId: string; status: BookingStatus; cancelledWithoutSnapshot: boolean };
  payment: ChildPayment | null;
  settlement: GroupChildSettlement;
  /** Every child of the organiser's booking that the organiser settled, this one included. */
  siblings: readonly GroupChildSibling[];
  perChildCommittedRefundCents: number | null;
  /** The child payment's hand-backs now, as the kept figure reads them (`groupChildHandBacksFromRows`). */
  handBacks: GroupChildHandBacks;
  /** Its approved appeals' refunds to the organiser's card (`organiserCardAppealRefundsFromRows`). */
  appealRefunds: OrganiserCardAppealRefunds;
}): GroupChildPlan | null {
  const { child, payment, settlement } = input;
  const own = input.siblings.find((sibling) => sibling.id === child.id);
  if (!isPaidBySettlement(payment, settlement) || (own && paidByEarlierGroupPayment(settlement, own.paymentRecoveryOperations))) return null;
  const paid = currentPaymentShares(settlement, input.siblings);
  const shares = planGroupSettlementShareLines({ settlement, children: paid });
  // A joiner whose place is free has no part in the payment, so one that is unpaid, or paid for nobody, says nothing of theirs (#4521).
  if (!shares.reconciles && paid.find((share) => share.bookingId === child.id)?.shareCents !== 0) {
    return {
      kind: "refuse",
      reason: "GROUP_SHARES_DO_NOT_RECONCILE",
      detail: `settlement ${settlement.id} collected ${settlement.amountCents}; the ${paid.length} child payment(s) it paid come to ${shares.totalShareCents}`,
    };
  }
  const postings = shares.postings.filter((posting) => posting.bookingId === child.id);
  const steps = postings.map((posting) => `group share (${posting.unitCents})`);

  const planKind = groupCancelRefundPlanKind(settlement);
  const mirror = isMirrorRefundPlan(settlement);
  const plannedRefundCents = mirror ? (deserializeRefundPlan(settlement.refundPlan).get(child.id) ?? 0) : 0;
  // The refunds as the cancel left them: an appeal's card refund since is not its (#3956).
  const refundedBeforeAppealsCents = Math.max(0, payment.refundedAmountCents - input.appealRefunds.recordedCents);
  // #3949: a paid-back edit or appeal hand-back is in the total, and is not the plan's.
  const mirrored = mirrorPlanShareWritten(refundedBeforeAppealsCents, input.handBacks);
  // #3949 review round 3: only a child the organiser's cancel claimed (cancelled, no member cancel's snapshot) holds the plan's refund.
  const claimedByGroupCancel = child.status === "CANCELLED" && child.cancelledWithoutSnapshot;
  if (mirror && mirrored && claimedByGroupCancel) {
    const refund = planGroupSettlementRefundLine({ settlement, bookingId: child.id, lodgeId: child.lodgeId, refundCents: plannedRefundCents });
    if (refund) {
      postings.push(refund);
      steps.push(`group plan refund (${refund.unitCents})`);
    }
  }

  let cancellationKeptCents: number | null = null;
  if (child.status === "CANCELLED" && child.cancelledWithoutSnapshot) {
    // The payment as the cancel left it: a written mirror is already in its
    // refunds, so the plan's share is added only while unwritten; an edit
    // hand-back open at the cancel is either still open or, paid since, in
    // `refundedAmountCents`. An appeal paid since is in `refundedAmountCents`
    // too, but is not the cancel's, so it comes back out (F1, see the header).
    const refundedAtCancelCents = Math.max(0, refundedBeforeAppealsCents - input.handBacks.completedRefundRequestHandBackCents);
    const now = {
      amountCents: payment.amountCents,
      refundedAmountCents: refundedAtCancelCents,
      openNonCancellationHandBackCents: input.handBacks.openEditRefundHandBackCents,
    };
    if (planKind === "per-child" && input.perChildCommittedRefundCents === null) {
      throw new Error(`planGroupChildLines: child ${child.id} needs its committed per-child refund (#3854)`);
    }
    cancellationKeptCents = groupSettledChildKeptFrom(
      now,
      planKind === "mirror"
        ? { kind: "mirror", plannedRefundCents: mirror && mirrored ? 0 : plannedRefundCents }
        : {
            kind: "per-child",
            committedRefundCents: Math.max(0, input.perChildCommittedRefundCents! - input.appealRefunds.committedCents),
          },
    );
  }
  return { kind: "plan", postings, steps, cancellationKeptCents };
}

/** Whether `planGroupChildLines` needs the child's committed per-child refund: a snapshot-less cancel under #3653's plan. */
export function needsPerChildCommittedRefund(
  child: { status: BookingStatus; cancelledWithoutSnapshot: boolean },
  settlement: Pick<GroupChildSettlement, "refundPlan" | "stripePaymentIntentId">,
): boolean {
  return child.status === "CANCELLED" && child.cancelledWithoutSnapshot && groupCancelRefundPlanKind(settlement) === "per-child";
}

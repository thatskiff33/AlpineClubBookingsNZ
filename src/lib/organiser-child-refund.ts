/**
 * #3653 (`INV-PAY-114`): an organiser-settled child's refund out of the
 * organiser's COMBINED card payment.
 *
 * An organiser-pays group is settled by ONE Stripe PaymentIntent for the whole
 * group (`GroupBookingSettlement.stripePaymentIntentId`). Each joiner's booking
 * then carries a `Payment` mirror marked `SUCCEEDED` - but no
 * `PaymentTransaction`, because no intent of its own ever existed. The ordinary
 * refund machinery allocates refunds across a payment's transactions, so for a
 * joiner it found nothing to refund: an edit that reduced a joiner's booking
 * committed, its refund became recovery work that completed having refunded
 * nothing, and the organiser was never paid back.
 *
 * The contract here, for an edit's reduction and for a group cancellation alike:
 *
 *  1. THE DEBT IS WRITTEN FIRST, in the transaction that decides it, under the
 *     global `lock(1)` that transaction already holds: one
 *     `PaymentRecoveryOperation` per refund (`reserveOrganiserChildRefund`). Its
 *     amount is frozen there. The reservation refuses (an edit) or clamps (a
 *     cancellation, which cannot be refused) any amount that would take the
 *     joiner past what was paid for them, or the group past what the organiser
 *     was charged - counting refunds already recorded AND every debt still owed,
 *     so two reductions cannot both spend the same captured cents.
 *  2. THE PROVIDER CALL IS ONE IDEMPOTENT REFUND PER CHILD against the combined
 *     intent (`processOrganiserChildRefundOperation`), outside any transaction,
 *     keyed by the operation's own key. A replay first looks for a refund Stripe
 *     already holds under that key, because Stripe forgets a key after 24 hours.
 *  3. NOTHING IS CALLED REFUNDED UNTIL STRIPE ANSWERED. The child's
 *     `PaymentRefund` row (Stripe's own refund id), its `refundedAmountCents`
 *     mirror, its Xero refund credit note, the settlement's status and the
 *     operation's close all commit in ONE transaction, after the refund exists.
 *
 * A failed or ambiguous call leaves the operation owed; the recovery cron
 * replays it and alerts on exhaustion. No synthetic `PaymentTransaction` is
 * written for the combined intent (the issue rejects it): the refund row names
 * the combined intent and belongs to the child's `Payment`.
 */
import {
  BookingStatus,
  type MemberMoneyOrigin,
  PaymentRecoveryOperationStatus,
  PaymentRecoveryOperationType,
  PaymentSource,
  type PaymentRecoveryOperation,
  type Prisma,
} from "@prisma/client";

import { ApiError } from "@/lib/api-error";
import {
  cancelRefundableBaseCents,
  getRemainingRefundableCents,
  hasCapturedPayment,
} from "@/lib/booking-payment-state";
import { refundAppealHandedBackParts, type RefundAppealHandedBack } from "@/lib/edit-refund-hand-back";
import { groupSettlementOfOrganiserWhere, organiserHasPaidSettlement, paidByOrganiserCard } from "@/lib/group-organiser-paid";
import { calculateRefundAmount, type CancellationRule } from "@/lib/cancellation";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { cancelNotOwnedCents } from "@/lib/paid-cancellation-money";
import logger from "@/lib/logger";
import {
  buildOrganiserChildAppealRefundKey,
  buildOrganiserChildCancellationRefundKey,
  buildOrganiserChildModificationRefundKey,
  buildGroupSettlementRefundRecoveryIdempotencyKey,
  ORGANISER_CHILD_REFUND_KEY_WHERE,
} from "@/lib/payment-recovery-keys";
import { EXCLUDED_LEDGER_REFUND_STATUSES } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import {
  mirrorPlanRefundUnmade,
  organiserChildCommittedRefundFrom,
  readPerChildRefundPlan,
} from "@/lib/group-settlement-refund-plan";
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";
import { groupCancellationRefundSentence } from "@/lib/booking-modified-email-copy";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import {
  cardRefundObligationOfRecoveryKey,
  lockBookingRowForOwnerRead,
  postRefundObligation,
  resolveBookingMoneyPostingContext,
  type BookingJournalContext,
} from "@/lib/member-money/doors";

type Db = Prisma.TransactionClient;

/** The combined card settlement a child's refund comes out of. */
export type CombinedCardSettlement = {
  id: string;
  stripePaymentIntentId: string;
  amountCents: number;
};

/**
 * The organiser's combined CARD settlement behind an organiser-settled child, or
 * null when the booking is not one (an ordinary booking, or a group the
 * organiser settled by Internet Banking, which moves no card money).
 */
export async function findCombinedCardSettlementForChild(
  db: Db,
  booking: { organiserSettled: boolean; parentBookingId: string | null },
): Promise<(CombinedCardSettlement & { status: string; refundPlan: Prisma.JsonValue }) | null> {
  if (!booking.organiserSettled || !booking.parentBookingId) return null;
  const settlement = await db.groupBookingSettlement.findFirst({
    where: {
      ...groupSettlementOfOrganiserWhere(booking.parentBookingId),
      source: PaymentSource.STRIPE,
      stripePaymentIntentId: { not: null },
    },
    select: { id: true, stripePaymentIntentId: true, amountCents: true, status: true, refundPlan: true },
  });
  if (!settlement?.stripePaymentIntentId) return null;
  return { ...settlement, stripePaymentIntentId: settlement.stripePaymentIntentId };
}

/** The combined card settlement, only while it still holds the organiser's money; the refusal test the plan below throws on. */
async function findRefundableCombinedCardSettlement(
  db: Db,
  booking: { organiserSettled: boolean; parentBookingId: string | null },
) {
  const settlement = await findCombinedCardSettlementForChild(db, booking);
  return settlement && organiserHasPaidSettlement(settlement) ? settlement : null;
}

/** The refusal an edit gets when its reduction cannot be returned from the combined payment. */
export class OrganiserChildRefundRefusedError extends ApiError {
  constructor(message: string) {
    super(message, 409);
  }
}

/**
 * What an edit's reduction of an organiser-settled child will return to the
 * organiser's card, decided inside the edit's transaction. Null when the edit
 * returns nothing through Stripe. THROWS before the edit commits when the
 * booking was paid by the organiser's card but that payment cannot be found or
 * no longer holds the money, rather than letting the edit commit a refund that
 * cannot happen.
 */
export async function planOrganiserChildModificationRefund(
  db: Db,
  booking: {
    organiserSettled: boolean;
    parentBookingId: string | null;
    payment: { source: string } | null;
  },
  pendingRefundAmountCents: number,
): Promise<{ settlement: CombinedCardSettlement; amountCents: number } | null> {
  if (!paidByOrganiserCard(booking) || pendingRefundAmountCents <= 0) return null;
  const settlement = await findRefundableCombinedCardSettlement(db, booking);
  if (!settlement) {
    throw new OrganiserChildRefundRefusedError(
      "This booking was paid for by the group organiser, and the organiser's card payment can no longer be refunded, so this reduction cannot be saved. Contact the club to change it.",
    );
  }
  return { settlement, amountCents: pendingRefundAmountCents };
}

/** The child payment fields the caps read. */
type ChildPayment = { id: string; status: string; amountCents: number; refundedAmountCents: number };

type ReserveInput = {
  key: string;
  settlement: CombinedCardSettlement;
  childBookingId: string;
  childPayment: ChildPayment;
  amountCents: number;
  /** An edit is refused before it commits; a cancellation cannot be, so it clamps. */
  overCap: "refuse" | "clamp";
  posting: OrganiserChildRefundPosting;
};

/**
 * M6b (#4518, `INV-MONEY-058`): how the door's debt posts to the member-money journal. The context is resolved
 * before the caller's transaction (`INV-LOCK-004`).
 */
type OrganiserChildRefundPosting = {
  journal: BookingJournalContext;
  origin: MemberMoneyOrigin;
  actorMemberId: string | null;
  /** An approved appeal gives back beyond the policy, so its goodwill posts in the same batch. */
  concession?: boolean;
};

/**
 * What is already spoken for on the combined intent and on this child: counted
 * refunds Stripe has made, plus every child-refund debt not yet closed. A debt
 * whose refund is recorded closes in the SAME transaction (step 3 above), so
 * nothing is counted twice.
 */
async function committedCents(db: Db, paymentIntentId: string, childPaymentId: string) {
  const [recorded, owed] = await Promise.all([
    db.paymentRefund.aggregate({
      where: { stripePaymentIntentId: paymentIntentId, status: { notIn: EXCLUDED_LEDGER_REFUND_STATUSES } },
      _sum: { amountCents: true },
    }),
    db.paymentRecoveryOperation.findMany({
      where: {
        paymentIntentId,
        ...ORGANISER_CHILD_REFUND_KEY_WHERE,
        status: { not: PaymentRecoveryOperationStatus.SUCCEEDED },
      },
      select: { paymentId: true, amountCents: true },
    }),
  ]);
  return {
    recordedCents: recorded._sum.amountCents ?? 0,
    owedCents: owed.reduce((sum, op) => sum + op.amountCents, 0),
    childOwedCents: owed
      .filter((op) => op.paymentId === childPaymentId)
      .reduce((sum, op) => sum + op.amountCents, 0),
  };
}

/**
 * THE ONE ANSWER to "how much has already gone back to the organiser for this
 * child" (#3653 fix round). The larger of the child's stored mirror and the
 * refunds Stripe recorded against it (`PaymentRefund`, by Stripe's own id).
 *
 * The stored mirror alone is not safe to size from. `reconcilePaymentAggregates`
 * recomputes `refundedAmountCents` from the payment's TRANSACTION rows, and a
 * child has none for its combined-intent refunds, so any writer that reconciles
 * the child (an additional ask, say) zeroes it; the Xero inbound repair can
 * write an absolute, older figure. Either would re-promise refunded money to a
 * later reduction or cancellation. The refund rows survive both. The mirror
 * still wins when it is larger, because a group cancelled before #3653 wrote
 * its children's shares to the mirror with no per-child refund row.
 */
export async function organiserChildRefundedCents(
  db: Db,
  payment: { id: string; refundedAmountCents: number },
): Promise<number> {
  return Math.max(payment.refundedAmountCents, await recordedRefundCents(db, payment.id));
}

/** Σ the payment's `PaymentRefund` rows that count as money back (`isRecordedRefundStatus`). */
async function recordedRefundCents(db: Db, paymentId: string): Promise<number> {
  const recorded = await db.paymentRefund.aggregate({
    where: { paymentId, status: { notIn: EXCLUDED_LEDGER_REFUND_STATUSES } },
    _sum: { amountCents: true },
  });
  return recorded._sum.amountCents ?? 0;
}

/**
 * What a cancellation of this child must treat as already handed back: the
 * refunds made (`organiserChildRefundedCents`) plus every child-refund debt
 * still owed. The base a cancellation tiers from, for the organiser's cancel
 * and the joiner's own alike.
 */
export async function organiserChildCommittedRefundCents(
  db: Db,
  payment: { id: string; refundedAmountCents: number },
  paymentIntentId: string,
): Promise<number> {
  const [recorded, committed] = await Promise.all([
    recordedRefundCents(db, payment.id),
    committedCents(db, paymentIntentId, payment.id),
  ]);
  // The one formula, shared with the booking-ledger census (#3854 F1).
  return organiserChildCommittedRefundFrom(payment.refundedAmountCents, {
    recordedRefundCents: recorded,
    childOwedCents: committed.childOwedCents,
  });
}

/**
 * A joiner's OWN cancellation of a booking the organiser paid for by card
 * (#3653): the combined payment its refund comes out of - null when that
 * payment no longer holds money (so nothing can be returned) - and what the
 * policy must treat as already handed back. Read in the cancel's claim, under
 * its `lock(1)`, the lodge key, the joiner's member credit-ledger key (#3792)
 * and the payment row lock.
 */
export async function organiserChildCancelBasis(
  db: Db,
  booking: { organiserSettled: boolean; parentBookingId: string | null },
  payment: { id: string; refundedAmountCents: number },
): Promise<{ settlement: CombinedCardSettlement | null; committedRefundCents: number }> {
  const found = await findCombinedCardSettlementForChild(db, booking);
  if (!found || !organiserHasPaidSettlement(found)) {
    return { settlement: null, committedRefundCents: await organiserChildRefundedCents(db, payment) };
  }
  const settlement = {
    id: found.id,
    stripePaymentIntentId: found.stripePaymentIntentId,
    amountCents: found.amountCents,
  };
  return {
    settlement,
    committedRefundCents: await organiserChildCommittedRefundCents(db, payment, settlement.stripePaymentIntentId),
  };
}

/**
 * The debt the organiser's cancellation of the group already wrote for this
 * child, or null. It shares its key with the joiner's own cancellation, so a
 * joiner cancelling behind the group refunds nothing of its own: the group's
 * cancellation tiered this child and owes its refund. The executed cancel and
 * its preview both ask through here, so the preview can never quote a refund
 * the cancel will not make (#1491).
 */
export async function findGroupCancellationChildDebt(
  db: Db,
  settlementId: string,
  childBookingId: string,
): Promise<{ id: string; amountCents: number; status: PaymentRecoveryOperationStatus } | null> {
  return db.paymentRecoveryOperation.findUnique({
    where: { idempotencyKey: buildOrganiserChildCancellationRefundKey(settlementId, childBookingId) },
    select: { id: true, amountCents: true, status: true },
  });
}

/**
 * What a joiner's cancel behind the group's says about the group's refund, for
 * the cancel, its preview and its email alike: made once the debt has
 * SUCCEEDED, otherwise still running. The wording's one home is
 * `groupCancellationRefundSentence` (#3973).
 */
export function groupCancellationRefundNote(debt: { amountCents: number; status: string }, format: ClubFormat): string {
  return groupCancellationRefundSentence(formatCents(debt.amountCents, format), organiserChildRefundMade(debt));
}

/** #3973: an organiser child refund debt Stripe has made, by its own status (`SUCCEEDED`), never the run's answer. */
export function organiserChildRefundMade(debt: { status: string } | null): boolean {
  return debt?.status === PaymentRecoveryOperationStatus.SUCCEEDED;
}

/**
 * The allocation an organiser child refund debt carries: one slice naming a
 * transaction that cannot exist (see `reserveOrganiserChildRefund`), so a
 * worker older than #3653 fails the row rather than closing it. The executor
 * reads one thing from it - `reopenedAfterRefundId`, written when a debt whose
 * recorded refund Stripe later failed is reopened
 * (`recordOrganiserChildRefundStatus`, cron or webhook). The reopen restarts
 * the retry budget at 0 attempts; this marker survives every claim and re-arm,
 * and a debt carrying it is raised dead, not reopened again (`INV-PAY-114`).
 */
export function organiserChildRefundAllocationPlan(
  key: string,
  amountCents: number,
  reopenedAfterRefundId?: string,
): Prisma.InputJsonValue {
  return [
    reopenedAfterRefundId
      ? { paymentTransactionId: key, amountCents, reopenedAfterRefundId }
      : { paymentTransactionId: key, amountCents },
  ];
}

/** Whether this organiser child refund debt was reopened after Stripe failed a refund it had recorded. */
export function organiserChildRefundWasReopened(allocationPlan: Prisma.JsonValue): boolean {
  return (
    Array.isArray(allocationPlan) &&
    allocationPlan.some(
      (slice) =>
        typeof slice === "object" &&
        slice !== null &&
        !Array.isArray(slice) &&
        typeof slice.reopenedAfterRefundId === "string",
    )
  );
}

/**
 * THE ONE ROOM a child refund debt may take (step 1's cap): what the combined
 * payment still holds after refunds made and owed, and what the child's own
 * payment can still return after its refunds and its open debts. Read under the
 * caller's `lock(1)`, like the reservation that sizes from it.
 */
async function organiserChildRefundHeadroomCents(
  db: Db,
  settlement: CombinedCardSettlement,
  childPayment: ChildPayment,
): Promise<number> {
  const [committed, childRefundedCents] = await Promise.all([
    committedCents(db, settlement.stripePaymentIntentId, childPayment.id),
    organiserChildRefundedCents(db, childPayment),
  ]);
  return Math.max(
    0,
    Math.min(
      settlement.amountCents - committed.recordedCents - committed.owedCents,
      getRemainingRefundableCents({ ...childPayment, refundedAmountCents: childRefundedCents }) -
        committed.childOwedCents,
    ),
  );
}

/**
 * #3829 (epic #3813, D-3813-5): can the organiser's card return `amountCents`
 * for this child IN FULL - the plan's settlement test and the reservation's
 * room, asked before a caller that must not be refused writes anything. A
 * guest's acceptance re-price asks it, so a reduction the organiser's card
 * cannot return moves no code instead of failing the acceptance. True for a
 * booking the organiser did not pay for by card (nothing to ask).
 */
export async function organiserCardCanReturnInFull(
  db: Db,
  booking: { organiserSettled: boolean; parentBookingId: string | null; payment: { source: string } | null },
  childPayment: ChildPayment,
  amountCents: number,
): Promise<boolean> {
  if (!paidByOrganiserCard(booking) || amountCents <= 0) return true;
  const settlement = await findRefundableCombinedCardSettlement(db, booking);
  if (!settlement) return false;
  return amountCents <= (await organiserChildRefundHeadroomCents(db, settlement, childPayment));
}

/**
 * Write one child refund's debt (step 1). The CALLER holds `lock(1)`, which is
 * what makes the headroom read and the insert one decision: every writer of a
 * child refund debt and every recorder of one take it. Idempotent on `key`: an
 * existing row is returned unchanged, its amount frozen.
 *
 * M6b (#4518, `INV-MONEY-058`): the row's R05 posts with it, for the same cents (after any clamp), owed to the
 * child's own owner and named by the row's key, so the sender later reserves against the debt written here. The
 * caller takes the child's booking row before its Payment row (`INV-LOCK-002`).
 */
export async function reserveOrganiserChildRefund(
  db: Db,
  input: ReserveInput,
): Promise<PaymentRecoveryOperation | null> {
  const existing = await db.paymentRecoveryOperation.findUnique({ where: { idempotencyKey: input.key } });
  if (existing) return existing;

  const headroomCents = await organiserChildRefundHeadroomCents(db, input.settlement, input.childPayment);
  let amountCents = input.amountCents;
  if (amountCents > headroomCents) {
    if (input.overCap === "refuse") {
      throw new OrganiserChildRefundRefusedError(
        "The group organiser's card payment no longer holds enough to refund this reduction, so it cannot be saved. Contact the club to change it.",
      );
    }
    logger.error(
      { key: input.key, plannedCents: amountCents, headroomCents },
      "Organiser child refund clamped to what the combined payment still holds (#3653)",
    );
    amountCents = headroomCents;
  }
  if (amountCents <= 0) return null;

  const debt = await db.paymentRecoveryOperation.create({
    data: {
      type: PaymentRecoveryOperationType.REFUND_BOOKING_MODIFICATION,
      status: PaymentRecoveryOperationStatus.PENDING,
      bookingId: input.childBookingId,
      paymentId: input.childPayment.id,
      paymentIntentId: input.settlement.stripePaymentIntentId,
      amountCents,
      idempotencyKey: input.key,
      // A worker still running the code before #3653 reads this as an ordinary
      // modification refund. Pointing its frozen allocation at a transaction
      // that cannot exist makes that worker FAIL the row (and retry it) instead
      // of finding nothing to refund and closing it as done.
      allocationPlan: organiserChildRefundAllocationPlan(input.key, amountCents),
      nextRetryAt: new Date(),
    },
  });
  await postOrganiserChildRefundObligation(db, debt, input.posting);
  return debt;
}

/** The R05 of one child refund debt, under the scope its own key names (one map, `INV-SSOT`). */
async function postOrganiserChildRefundObligation(
  db: Db,
  debt: PaymentRecoveryOperation,
  { journal, origin, actorMemberId, concession }: OrganiserChildRefundPosting,
): Promise<void> {
  const owed = cardRefundObligationOfRecoveryKey(debt);
  if (owed?.kind !== "door") throw new Error(`Organiser child refund key ${debt.idempotencyKey} names no debt`);
  await postRefundObligation(db, journal, {
    bookingId: debt.bookingId,
    scope: owed.ref.scope,
    id: owed.ref.id,
    amountCents: debt.amountCents,
    origin,
    actorMemberId,
    debtorRead: "booking-row",
    concession,
  });
}

/**
 * The organiser-cancel refund of every paid child, planned under `lock(1)` and
 * written as one debt per child plus the settlement's frozen plan, in one
 * transaction. Each child gets the cancellation policy applied to what remains
 * of its payment - paid, less refunds made or owed, capped at what the booking
 * is now worth, less its non-refundable change fee (`cancelRefundableBaseCents`,
 * `INV-PAY-018`). Returns the plan, or the plan an earlier run froze.
 */
export async function planOrganiserCancelChildRefunds({
  settlementId,
  organiserBookingId,
  activeChildStatuses,
  daysUntilCheckIn,
  policy,
  actorMemberId,
}: {
  settlementId: string;
  organiserBookingId: string;
  activeChildStatuses: readonly BookingStatus[];
  daysUntilCheckIn: number;
  policy: CancellationRule[];
  actorMemberId: string | null;
}): Promise<Map<string, number>> {
  // Resolved before the transaction (`INV-LOCK-004`).
  const journal = await resolveBookingMoneyPostingContext();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const settlement = await tx.groupBookingSettlement.findUnique({ where: { id: settlementId } });
    if (!settlement?.stripePaymentIntentId) return new Map();
    const frozen = readPerChildRefundPlan(settlement.refundPlan);
    if (frozen) return frozen;
    if (settlement.refundPlan != null) return new Map(); // a pre-#3653 plan: not ours to extend
    if (!organiserHasPaidSettlement(settlement)) return new Map();
    const combined = {
      id: settlement.id,
      stripePaymentIntentId: settlement.stripePaymentIntentId,
      amountCents: settlement.amountCents,
    };
    const children = await tx.booking.findMany({
      where: {
        parentBookingId: organiserBookingId,
        organiserSettled: true,
        deletedAt: null,
        status: { in: [...activeChildStatuses] },
      },
      include: { payment: true },
      orderBy: { id: "asc" },
    });
    const plan = new Map<string, number>();
    for (const child of children) {
      const payment = child.payment;
      if (child.status !== BookingStatus.PAID || !payment || payment.source !== PaymentSource.STRIPE || !hasCapturedPayment(payment)) continue;
      // ALP-1060 (`INV-PAY-150`): the hold-back, read BEFORE the committed refunds (one counted twice, never missed).
      const heldBack = await readCardPlanHeldBack(tx, payment.id);
      const baseCents = cancelRefundableBaseCents({
        amountCents: payment.amountCents,
        refundedAmountCents: await organiserChildCommittedRefundCents(tx, payment, combined.stripePaymentIntentId),
        // #3827, ALP-1060 (`INV-PAY-117`): cash promised back by hand or held back by the card plan is not refunded
        // twice; the superseded hold-back alone (`organiserCard`), as the committed refunds count every child refund.
        openNonCancellationHandBackCents: await cancelNotOwnedCents(tx, payment.id, heldBack, { organiserCard: true }),
        finalPriceCents: child.finalPriceCents,
        changeFeeCents: payment.changeFeeCents,
      });
      if (baseCents <= 0) continue;
      const { refundAmountCents } = calculateRefundAmount(baseCents, daysUntilCheckIn, policy, "card");
      if (refundAmountCents <= 0) continue;
      // `INV-LOCK-002`: the booking row its R05 reads the owner under, before the Payment row that R05 takes.
      await lockBookingRowForOwnerRead(tx, child.id);
      const debt = await reserveOrganiserChildRefund(tx, {
        key: buildOrganiserChildCancellationRefundKey(settlement.id, child.id),
        settlement: combined,
        childBookingId: child.id,
        childPayment: payment,
        amountCents: refundAmountCents,
        overCap: "clamp",
        posting: { journal, origin: "APP", actorMemberId },
      });
      if (debt) plan.set(child.id, debt.amountCents);
    }
    if (plan.size > 0) {
      await tx.groupBookingSettlement.update({
        where: { id: settlement.id },
        data: { refundPlan: serializePerChildRefundPlan(plan) },
      });
    }
    return plan;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

function serializePerChildRefundPlan(plan: Map<string, number>): Prisma.InputJsonValue {
  return { perChildRefunds: Object.fromEntries(plan) };
}

/**
 * An edit door's half of step 1: write the debt `applyPaymentAdjustments`
 * decided (`organiserChildRefund`), keyed by this edit's `BookingModification`,
 * in the edit's own transaction and before it commits. A refusal here rolls the
 * edit back. `executeBookingModificationRefund` finds the row by the same key
 * after commit and runs it.
 */
export async function reserveOrganiserChildModificationRefund(
  db: Db,
  {
    plan,
    bookingId,
    payment,
    bookingModificationId,
    journal,
    actorMemberId,
  }: {
    plan: { settlement: CombinedCardSettlement; amountCents: number } | null;
    bookingId: string;
    payment: ChildPayment | null;
    bookingModificationId: string;
    journal: BookingJournalContext;
    actorMemberId: string | null;
  },
): Promise<PaymentRecoveryOperation | null> {
  if (!plan) return null;
  if (!payment) throw new Error(`Organiser child ${bookingId} has a refund to return but no payment row`);
  return reserveOrganiserChildRefund(db, {
    key: buildOrganiserChildModificationRefundKey(bookingModificationId),
    settlement: plan.settlement,
    childBookingId: bookingId,
    childPayment: payment,
    amountCents: plan.amountCents,
    overCap: "refuse",
    posting: { journal, origin: "APP", actorMemberId },
  });
}

/** `organiserCardAppealCap`'s answer for a booking the group organiser paid for by card. */
export type OrganiserCardAppealCap = {
  /** The combined payment the appeal is refunded from; null when nothing can be. */
  settlement: CombinedCardSettlement | null;
  maxRefundableCents: number;
  /**
   * The group cancel's own refund out of that payment is not done yet: a plan
   * frozen before #3653 whose one combined refund is still to be made, or its
   * `group_settlement_refund_recovery_` retry still owed. Until it is, nothing is
   * offered: that refund is recorded without the room this cap reads, so an
   * appeal sized now could promise money the cancel's refund then also takes
   * (#3956 review F1).
   */
  combinedRefundPending: boolean;
};

/**
 * #3956 (`INV-PAY-123`): THE ONE CAP on a refund appeal for a booking the group
 * organiser paid for by card - null for any other booking. It comes out of the
 * organiser's combined payment, so it is the room a child refund debt may take
 * (`organiserChildRefundHeadroomCents`: the combined payment's and this child's
 * refunds made and owed both count; the stored mirror alone is not safe to size
 * from), less the open hand-backs and late-cash credit the caller's
 * `refundAppealHandedBackParts` read - never its owed card refunds (#4124 F1):
 * the headroom already nets the child's organiser-child debts. Zero, with no settlement, once
 * that payment no longer holds the money, or while the group cancel's own
 * combined refund is not done (`combinedRefundPending`). The approval reads it
 * under `lock(1)` and refuses past it; the member's form, the review screen and
 * the booking page read it unlocked, as advice (`organiserCardAppealCeilingFor`).
 */
export async function organiserCardAppealCap(
  db: Db,
  booking: { organiserSettled: boolean; parentBookingId: string | null; payment: { source: string } | null },
  childPayment: ChildPayment,
  handedBack: RefundAppealHandedBack,
): Promise<OrganiserCardAppealCap | null> {
  if (!paidByOrganiserCard(booking)) return null;
  const found = await findCombinedCardSettlementForChild(db, booking);
  if (!found || !organiserHasPaidSettlement(found)) {
    return { settlement: null, maxRefundableCents: 0, combinedRefundPending: false };
  }
  if (await groupCancelCombinedRefundPending(db, found)) {
    return { settlement: null, maxRefundableCents: 0, combinedRefundPending: true };
  }
  const settlement = { id: found.id, stripePaymentIntentId: found.stripePaymentIntentId, amountCents: found.amountCents };
  const roomCents = await organiserChildRefundHeadroomCents(db, settlement, childPayment);
  const maxRefundableCents = Math.max(0, roomCents - handedBack.handBackCents - handedBack.lateCashCreditCents);
  return { settlement, maxRefundableCents, combinedRefundPending: false };
}

/** The group cancel's own combined refund still to make: a pre-#3653 plan's (`mirrorPlanRefundUnmade`), or its retry owed. */
async function groupCancelCombinedRefundPending(
  db: Db,
  settlement: { id: string; status: string; refundPlan: Prisma.JsonValue; stripePaymentIntentId: string },
): Promise<boolean> {
  if (mirrorPlanRefundUnmade(settlement)) return true;
  const retry = await db.paymentRecoveryOperation.findUnique({
    where: { idempotencyKey: buildGroupSettlementRefundRecoveryIdempotencyKey(settlement.id) },
    select: { status: true },
  });
  return retry !== null && retry.status !== PaymentRecoveryOperationStatus.SUCCEEDED;
}

/** What the screens and the member's appeal read of the cap: the ceiling, and whether a zero is only a wait (`OrganiserCardAppealCap.combinedRefundPending`). */
export type OrganiserCardAppealCeiling = { ceilingCents: number; combinedRefundPending: boolean };

/**
 * #3956: the appeal ceiling the screens and the member's appeal show - the
 * approval's cap net of `refundAppealHandedBackParts`, read unlocked as advice;
 * null unless the organiser paid by card. A cap held at zero only until the
 * group cancel's own refund is made says so (`combinedRefundPending`), so no
 * screen reads a wait as "nothing left". The approval re-reads both locked.
 */
export async function organiserCardAppealCeilingFor(
  db: Db,
  booking: { id: string; organiserSettled: boolean; parentBookingId: string | null; payment: { source: string } | null },
  payment: ChildPayment,
): Promise<OrganiserCardAppealCeiling | null> {
  if (!paidByOrganiserCard(booking)) return null;
  const handedBack = await refundAppealHandedBackParts(db, { id: payment.id, bookingId: booking.id });
  const cap = await organiserCardAppealCap(db, booking, payment, handedBack);
  return cap ? { ceilingCents: cap.maxRefundableCents, combinedRefundPending: cap.combinedRefundPending } : null;
}

/**
 * #3956 (`INV-PAY-123`): write an approved appeal's refund debt (step 1), keyed
 * by its `RefundRequest`, in the approval's transaction after it claimed the
 * request. The caller has already refused an amount over
 * `organiserCardAppealCap`; the reservation refuses rather than clamps, so an
 * approval never promises more than the organiser's card can return. A key
 * already taken - a debt from an earlier approval of this request - refuses
 * too, rather than reporting that frozen debt as this approval's refund.
 */
export async function reserveOrganiserChildAppealRefund(
  db: Db,
  input: {
    settlement: CombinedCardSettlement;
    refundRequestId: string;
    childBookingId: string;
    childPayment: ChildPayment;
    amountCents: number;
    journal: BookingJournalContext;
    actorMemberId: string | null;
  },
): Promise<PaymentRecoveryOperation> {
  const key = buildOrganiserChildAppealRefundKey(input.refundRequestId);
  const taken = await db.paymentRecoveryOperation.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
  if (taken) {
    throw new OrganiserChildRefundRefusedError(
      "This appeal already has a refund to the group organiser's card from an earlier approval, so it was not approved again.",
    );
  }
  const debt = await reserveOrganiserChildRefund(db, {
    key,
    settlement: input.settlement,
    childBookingId: input.childBookingId,
    childPayment: input.childPayment,
    amountCents: input.amountCents,
    overCap: "refuse",
    posting: { journal: input.journal, origin: "OFFICER", actorMemberId: input.actorMemberId, concession: true },
  });
  if (!debt) throw new Error(`Refund appeal ${input.refundRequestId} reserved no refund for its approved amount`);
  return debt;
}

/**
 * The most the Xero inbound repair may raise a card payment's refunded total to:
 * its stored total, or Stripe's recorded refunds if more. A Xero note is not that
 * evidence: it would shrink an organiser child's later cancellation (#3653), or
 * count one refund twice from two notes (#4444, `INV-PAY-126`, owner, 23 Nov 2026).
 */
export async function capCardRefundedTotalAtStripeRefunds(
  db: Db,
  payment: { id: string; refundedAmountCents: number },
  proposedCents: number,
): Promise<number> {
  const backedCents = await organiserChildRefundedCents(db, payment);
  if (proposedCents > backedCents) {
    logger.warn(
      { paymentId: payment.id, backedCents, proposedCents },
      "Xero-derived refund total exceeds the card payment's Stripe refunds; not raising it (#3653, #4444)",
    );
  }
  return Math.min(proposedCents, backedCents);
}

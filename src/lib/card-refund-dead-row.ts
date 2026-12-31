import type { Prisma } from "@prisma/client";

import { netCollectedPaymentSelect } from "@/lib/additional-ledger-gap";
import { SUPERSEDED_CHARGE_GAP_HINT, SUPERSEDED_PAYMENT_SHORT_HINT } from "@/lib/card-refund-repair-copy";
import {
  attributeRecordedRefunds,
  CARD_REFUND_OPERATION_WHERE,
  cardRefundsAttributedByOperation,
  isOwedCardRefundOperation,
  cardRefundSlicesByOperation,
  carriesCardRefundOperationMetadata,
  type CardRefundAttributionRow,
  isCountedCardRefund,
  isOpenCardRefundOperationStatus,
  isOwnUnstampedCardRefund,
  parseRefundAllocationPlan,
  unsentSliceCents,
} from "@/lib/open-card-refund-owed";
import { getNetCollectedCashParts } from "@/lib/payment-net-collected";
import { PAYMENT_RECOVERY_EXHAUSTED_WHERE } from "@/lib/payment-recovery-constants";
import {
  cardRefundFailedLaterRefundId,
  isGroupSettlementRefundRecoveryKey,
  isOrganiserChildRefundKey,
  isRowRaisedForAPerson,
} from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { refundHeadroomIncrementCents } from "@/lib/refund-headroom";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { heldOnUnexplainedRefund, lastErrorSuggestsStripeMayHaveRefunded, refundsToCheckIn, saysPayByBank, saysWaitingWillNotHelp, STILL_SENT_AFTER_ASKING, stoppedOnlyToAsk, toldToPayByBank, unexplainedRefundsIn } from "@/lib/card-refund-hold-refunds";
import { spareRefundRefusal, type AnsweredPayment, type SpareOnDebt } from "@/lib/card-refund-spare-refusal";
import { compareOrdinal } from "@/lib/ordinal-order";

/**
 * #3372, #4368: ONE DEAD CARD REFUND ROW, AS EVERY STUCK-STATES ACTION ON IT READS
 * IT (`INV-SSOT`). "Paid another way" (`card-refund-paid-another-way.ts`),
 * "Nothing left owed" and "Try the card again"
 * (`card-refund-dead-row-actions.ts`) read the same row, the same payment and
 * the same owed figure, and claim it on the same status guard
 * (`deadCardRefundOperationWhere`). Each claim moves the row off that guard -
 * a close to SUCCEEDED, a re-arm to PENDING with its attempts reset - so the
 * three exclude one another on the row itself, whichever commits first.
 *
 * Plain module (type-only Prisma import): no transaction, lock or provider here.
 */

/** The card refund operations the worker will never claim again (`isPaymentRecoveryOperationExhausted`'s twin). */
export const deadCardRefundOperationWhere = {
  ...CARD_REFUND_OPERATION_WHERE,
  ...PAYMENT_RECOVERY_EXHAUSTED_WHERE,
} satisfies Prisma.PaymentRecoveryOperationWhereInput;

/**
 * A refusal of a settlement of a dead row, with the status its route answers:
 * "Paid another way" (`CardRefundPaidAnotherWayError`, the same class),
 * "Nothing left owed" and "Try the card again". Thrown before or inside the
 * transaction, so nothing commits.
 */
export class DeadCardRefundActionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "DeadCardRefundActionError";
  }
}

/** Every dead-row settlement's refusal when the row was settled first (`DeadCardRefundRowRefusals.closed`). */
export const DEAD_CARD_REFUND_CLOSED = "This card refund has already been closed.";

/** Every dead-row settlement's refusal when its status-guarded claim or a re-read lost: nothing was written. */
export const DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING =
  "This card refund changed while you were settling it. The list has been refreshed: check it and try again.";

/** Refuses with it where a guarded write found the row, or the answer, moved since it was read. */
export function claimed(written: boolean): void {
  if (!written) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
}

/** The dead row, as each action reads it. */
export const DEAD_CARD_REFUND_OPERATION_SELECT = {
  id: true,
  type: true,
  status: true,
  attempts: true,
  idempotencyKey: true,
  bookingId: true,
  paymentId: true,
  paymentIntentId: true,
  paymentTransactionId: true,
  allocationPlan: true,
  amountCents: true,
  createdAt: true,
  updatedAt: true,
  lastError: true,
  stripeKeyPrefix: true,
} as const satisfies Prisma.PaymentRecoveryOperationSelect;

/** Its payment: the owed figure's inputs (every card refund row on it, and its recorded Stripe refunds). */
export const DEAD_CARD_REFUND_PAYMENT_SELECT = {
  id: true,
  xeroInvoiceId: true,
  ...netCollectedPaymentSelect,
  recoveryOperations: {
    ...netCollectedPaymentSelect.recoveryOperations,
    select: { ...netCollectedPaymentSelect.recoveryOperations.select, attempts: true, lastError: true, paymentIntentId: true, bookingId: true, stripeKeyPrefix: true, paymentId: true, paymentTransaction: { select: { paymentId: true, amountCents: true, refundedAmountCents: true } } },
  },
} as const satisfies Prisma.PaymentSelect;

export type DeadCardRefundPayment = Prisma.PaymentGetPayload<{ select: typeof DEAD_CARD_REFUND_PAYMENT_SELECT }>;
export type DeadCardRefundOperation = Prisma.PaymentRecoveryOperationGetPayload<{
  select: typeof DEAD_CARD_REFUND_OPERATION_SELECT;
}>;

/** #5535: `undoneRefundId` goes with what is left of an undone match's debt, so its cash stays held (`owedBesideSetAsideRefundsByTransaction`). */
/** ALP-1203: `carriedDebt` goes with it off a row that owes several debts, so what pays the rest is told as paying that debt. */
export type UnsentCardRefundSlice = { paymentTransactionId: string; amountCents: number; undoneRefundId?: string; carriedDebt?: string };

/** What one dead card refund still has to send: its own unsent slices, and what the figures say is owed. */
export interface DeadCardRefundStillOwed {
  /** Its own unsent slices, before any cap. */
  ownCents: number;
  /** `ownCents` capped at the card refund part Net Collected takes off its payment: the most a close may record. */
  owedCents: number;
  /** The transactions its unsent slices are on, in its plan's order. */
  unsentTransactionIds: string[];
  /** #4516: its unsent slices, what each still had to send, in its plan's order (a still-owed rest's plan). */
  unsent: UnsentCardRefundSlice[];
}

/**
 * #5268 review (`INV-SSOT`): THE ONE CLASSIFICATION OF A DEAD CARD REFUND ROW,
 * read by the list (`listDeadCardRefunds`), the settlements' lock
 * (`lockDeadCardRefundRow`) and the developer's repair. An organiser child's
 * refund out of the organiser's combined card, a pre-#3653 whole-group refund,
 * a card refund owed on its own payment (`isOwedCardRefundOperation`), or
 * none of those. The two group keys are tested first: the legacy key is never
 * an owed card refund, and an organiser child's is settled by its own buttons.
 */
export type DeadCardRefundRowKind = "organiser-child" | "legacy-group" | "charge-backed" | "not-a-card-refund";

export function deadCardRefundRowKind(operation: { type: string; idempotencyKey: string }): DeadCardRefundRowKind {
  if (isOrganiserChildRefundKey(operation.idempotencyKey)) return "organiser-child";
  if (isGroupSettlementRefundRecoveryKey(operation.idempotencyKey)) return "legacy-group";
  return isOwedCardRefundOperation(operation) ? "charge-backed" : "not-a-card-refund";
}

/**
 * What one dead card refund still owes, in cents: its own unsent slices
 * (`cardRefundSlicesByOperation`), capped at the card refund part Net
 * Collected takes off its payment, so no action can treat more as owed than
 * the figures say is owed. A replaced payment's refund held for a hand-made one
 * nobody can explain owes what the app was about to send (`heldSendCents`, ALP-1242).
 */
export function deadCardRefundStillOwed(payment: DeadCardRefundPayment, operationId: string): DeadCardRefundStillOwed {
  const own = cardRefundSlicesByOperation(payment).find(({ operation }) => operation.id === operationId);
  const plan = own ? parseRefundAllocationPlan(own.operation.allocationPlan) : null;
  const unsent = (own?.slices ?? []).map((slice, index) => ({ ...slice, carried: own && plan ? carriedDebtOf(own.operation.idempotencyKey, plan, plan[index]) : {} })).filter((slice) => unsentSliceCents(slice) > 0);
  const row = payment.recoveryOperations.find(({ id }) => id === operationId);
  const left = row ? heldSendCents(payment, row) : null;
  const unsentCents = (slice: (typeof unsent)[number]) => Math.min(unsentSliceCents(slice), left ?? Number.POSITIVE_INFINITY);
  const ownCents = unsent.reduce((sum, slice) => sum + unsentCents(slice), 0);
  return {
    ownCents,
    owedCents: Math.min(ownCents, getNetCollectedCashParts(payment).cardRefundOwedCents),
    // #3924 round 4 (M7): only the charges it still had to refund - a sent
    // slice's transaction is no longer where this money belongs.
    unsentTransactionIds: [
      ...new Set(unsent.map((slice) => slice.paymentTransactionId).filter((id) => id !== "")),
    ],
    unsent: unsent.map((slice) => ({
      paymentTransactionId: slice.paymentTransactionId,
      amountCents: unsentCents(slice),
      ...(slice.undoneRefundId ? { undoneRefundId: slice.undoneRefundId } : {}),
      ...slice.carried,
    })),
  };
}

/** A Stripe refund recorded on the payment, as "Nothing left owed" names it. */
export interface LaterStripeRefund {
  stripeRefundId: string;
  amountCents: number;
  /** When Stripe made it (its own time where recorded, else when the app recorded it), ISO instant. */
  madeAt: string;
}

/** What a dead row's last failure (`lastError`) tells the officer reading Stuck States. */
export interface CardRefundLastFailure {
  /** It looked like a timeout or a network error, so Stripe may have refunded after all. */
  stripeMayHaveRefunded: boolean;
  /** #5535: the Stripe refunds the app held the row on, for the officer to check; empty when nothing held it. */
  refundsToCheck: string[];
  /** ALP-1242: of those, the ones made by hand that it waits for an officer to explain. */
  refundsToExplain: string[];
}

export function cardRefundLastFailure(lastError: string | null): CardRefundLastFailure {
  return { stripeMayHaveRefunded: lastErrorSuggestsStripeMayHaveRefunded(lastError), refundsToCheck: refundsToCheckIn(lastError), refundsToExplain: unexplainedRefundsIn(lastError) };
}

/**
 * #4368 (owner decision, 25 Oct 2026; review C): the Stripe refunds that paid a
 * dead row whose own unsent slices are all filled - the ones the attribution
 * the owed figure runs gives THIS row (`cardRefundsAttributedByOperation`),
 * oldest first. "Nothing left owed" names them, and the treasurer checks them
 * in Stripe before closing. Empty while the row still has anything unsent of
 * its own: a $0 read only off the payment's cap (it holds nothing more to
 * refund) names no refund that paid this row, and is never closed here: a
 * developer closes it with the written repair's procedure B (#5268).
 */
export function laterStripeRefundsCovering(payment: DeadCardRefundPayment, operationId: string): LaterStripeRefund[] {
  if (deadCardRefundStillOwed(payment, operationId).ownCents !== 0) return [];
  return (cardRefundsAttributedByOperation(payment).get(operationId) ?? [])
    .map((refund) => ({
      stripeRefundId: refund.stripeRefundId,
      amountCents: refund.amountCents,
      madeAt: (refund.stripeCreatedAt ?? refund.createdAt).toISOString(),
    }))
    .sort((left, right) => left.madeAt.localeCompare(right.madeAt) || compareOrdinal(left.stripeRefundId, right.stripeRefundId));
}

/**
 * What there is to settle on a dead card refund owed on its own payment, or null
 * where "Card refunds Stripe gave up on" leaves it out (#4368 review C): with
 * nothing owed and no Stripe refund the attribution gives this row, no button
 * there could settle it. The list reads this, and so does the guard that keeps
 * an officer's answer from taking an open debt off it (#5535,
 * `openDebtLeavesTheList`).
 */
export function deadCardRefundToSettle(payment: DeadCardRefundPayment, operationId: string): { owed: DeadCardRefundStillOwed; later: LaterStripeRefund[] } | null {
  const owed = deadCardRefundStillOwed(payment, operationId);
  const later = owed.owedCents === 0 ? laterStripeRefundsCovering(payment, operationId) : [];
  return owed.owedCents <= 0 && later.length === 0 ? null : { owed, later };
}

/** `INV-SSOT` (ALP-1203): which debt of its row a slice is carried off as, by a part close or an Undo. Nothing where the row owed only one. */
export function carriedDebtOf(rowKey: string, plan: readonly RefundAllocationSlice[], slice: RefundAllocationSlice | undefined): { carriedDebt?: string } {
  return slice && plan.length > 1 && isRowRaisedForAPerson(rowKey) ? { carriedDebt: raisedDebtKey(rowKey, slice) } : {};
}

/** The refund the owed figure counts by amount on each slice no refund is marked on: a bank payment that closes the row is for less by that much. */
function refundsCountedUnmarked(payment: DeadCardRefundPayment, operation: Pick<DeadCardRefundOperation, "id" | "allocationPlan">): ReadonlyMap<number, string> {
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  const counted = new Map<number, string>();
  attributeRecordedRefunds(payment, (refund, { id }, sliceIndex, cents) => {
    if (id === operation.id && cents > 0 && plan?.[sliceIndex] && !plan[sliceIndex].madeRefundId) counted.set(sliceIndex, refund.stripeRefundId);
  });
  return counted;
}

/**
 * ALP-1203 (`INV-PAY-190`): the refunds that paid what such a close leaves out: those the officer was warned of, and those it counted. An
 * answer can still say one of these was for another debt: what it has left over is then this row's first, and holds no later one.
 */
export const refundsBesideBankClose = (payment: DeadCardRefundPayment, operation: Pick<DeadCardRefundOperation, "id" | "allocationPlan">, spare: SpareOnDebt | null): string[] =>
  [...(spare?.refundIds ?? []), ...refundsCountedUnmarked(payment, operation).values()];

/**
 * ALP-1203 (`INV-PAY-190`): the plan a bank payment closes the row with, naming the refund the owed figure counts on each slice that no
 * refund is marked on (`countedAtClose`): the close is for less by that much, and what is said of the refund later does not change it.
 * Undefined where there is none, so the plan stays as it was.
 */
export function planAtBankClose(payment: DeadCardRefundPayment, operation: Pick<DeadCardRefundOperation, "id" | "allocationPlan">): Prisma.InputJsonValue | undefined {
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  const counted = refundsCountedUnmarked(payment, operation);
  if (!plan || counted.size === 0) return undefined;
  return plan.map((slice, index) => (counted.has(index) ? { ...slice, countedAtClose: counted.get(index)! } : slice)) as unknown as Prisma.InputJsonValue;
}

/**
 * #4368 (decision 5; review A, B): why "Try the card again" may not re-arm
 * this dead row, or null when it may. The rule: where the app cannot show a
 * new request would not pay the member twice, it refuses. Read under the row's
 * locks by the re-arm itself, and by the list, so the button is offered only
 * where the re-arm would take it (the re-arm adds Stripe's own evidence,
 * `unadoptedOwnStripeRefunds`).
 *
 * - Nothing owed: there is nothing to send - "Nothing left owed" closes it.
 * - A row the app raised dead for a person, never to send: a refund Stripe
 *   failed later that is not asked for again (`INV-PAY-128`, `INV-PAY-142`: a
 *   retry that failed too, one made before the cutoff, one after a "Paid
 *   another way" close of the row that made it - the member may already be
 *   paid), a part close's still-owed rest (#4516: "a later close settles
 *   it"), and the debt of a match undone after its row closed (#5535: an Undo
 *   never sends). Those are settled with "Paid another way".
 * - Its last failure says Stripe may have refunded after all
 *   (`lastErrorSuggestsStripeMayHaveRefunded`): a re-arm runs outside Stripe's
 *   24-hour key window, and a refund made under the key before slice evidence
 *   existed (`INV-PAY-147`) is not adopted, so it could be sent again.
 * - The payment holds less than the row's own unsent slices: the runner sends
 *   a stored plan's slices as written (`INV-PAY-146`), so it could send more
 *   than the figures say is owed. "Paid another way" closes it instead.
 * - (Review F1) What the runner would send is not what the treasurer confirms:
 *   it sends every plan slice not marked `madeRefundId`, whole, whatever the
 *   owed figure says, and the preflight marks a slice only by its slice key.
 *   A slice a recorded refund filled but nobody marked (a refund made before
 *   slice evidence, a mark that failed) would be sent again, so the unmarked
 *   slices must add up to exactly the row's own unsent figure. A row with no
 *   stored plan cannot be checked, except a superseded intent's refund, whose
 *   runner sizes one request on its charge's ledger (review S1).
 * - (`INV-PAY-190`) A superseded intent's own charge gave some of its cents to
 *   another card refund: a refund made on it is marked on another row, so what
 *   the charge still holds is less than the member is owed, and a send of that
 *   much would close the row on the difference. The same goes for a stored plan
 *   the charge can no longer cover.
 * Where "Paid another way" cannot close the row either, the refusal says so
 * (`deadRowSettleHint`): the three #4492 refusals do not ask a developer; a
 * superseded charge that does not hold exactly what the row owes names the
 * written repair's procedure A (review S1, #5268).
 * - #4492: ANY refund Stripe failed later (`card_refund_failed_later_<refund>`)
 *   on the same payment, open or closed: it may be the same money as this row
 *   (a refund this row's door made whose answer was lost, then failed), and
 *   once it is re-sent and paid the row reads owed again - re-sending the row
 *   then would pay the member twice.
 *
 * Not asked of a row the runner stopped only to ask what a hand-made refund was for (`stoppedOnlyToAsk`, ALP-1242): whether the app may
 * send a row raised for a failed refund, or one beside such a row. The runner had both in view and was about to send.
 */
export function tryCardAgainRefusal(
  payment: { recoveryOperations: ReadonlyArray<{ id: string; idempotencyKey: string; allocationPlan?: unknown }>; refunds: CardRefundAttributionRow["refunds"] },
  operation: ReArmedRow & { id: string; status: string; idempotencyKey: string; lastError: string | null },
  owed: Pick<DeadCardRefundStillOwed, "ownCents" | "owedCents">,
  bankCloseRefusal: string | null = null,
): string | null {
  if (owed.owedCents === 0) {
    return "Nothing is left owed on this card refund, so there is nothing to send to the card.";
  }
  // Review S1: where "Paid another way" cannot close it either, the refusal says so and names the written repair (#5268).
  const settle = deadRowSettleHint(operation, owed, bankCloseRefusal);
  if (isRowRaisedForAPerson(operation.idempotencyKey) && !stoppedOnlyToAsk(operation)) {
    return `The app raised this refund for a person to settle, not to send to the card again. Check what the member is owed. ${settle}`;
  }
  if (lastErrorSuggestsStripeMayHaveRefunded(operation.lastError)) {
    return `Stripe may have made this refund after all, and the app cannot tell, so the card cannot be tried again. Check the Stripe dashboard: if Stripe refunded it, it shows here as nothing left owed once Stripe reports it. If not: ${settle}`;
  }
  if (owed.owedCents !== owed.ownCents) {
    return `This payment now holds less than this refund would send to the card, so the card cannot be tried again. ${settle}`;
  }
  // ALP-1242: the payment can have room again since, and that transfer may not be recorded yet.
  if (saysPayByBank(operation.lastError)) {
    return `An officer was told to pay this another way, so the card cannot be tried again. ${settle}`;
  }
  const sends = reArmWouldSendCents(operation);
  if (sends === null) {
    return `This refund keeps no record of exactly what it would send, so the app cannot check it against what is owed, and the card cannot be tried again. ${settle}`;
  }
  // A superseded intent's runner sends what its charge still holds, up to its amount: never more than the row's own
  // unsent figure, and less only where its charge was already part refunded - the money truly left to return (S1).
  const sizedOnLedger = isSizedOnLedger(operation);
  if (sizedOnLedger && sends === 0) {
    return `This refund's card charge holds nothing more to refund, so there is nothing to send to the card. ${settle}`;
  }
  if (sizedOnLedger ? sends > owed.ownCents : sends !== owed.ownCents) {
    return `Part of this refund was already refunded without being marked on it, so trying the card again would send a different amount from what is owed. ${settle}`;
  }
  if (ownChargeHoldsLessThanOwed(payment, operation, sends, owed.ownCents)) {
    return `This refund's card charge holds less than what is still owed on it, so sending what is left would not settle it and the card cannot be tried again. ${settle}`;
  }
  if (!stoppedOnlyToAsk(operation) && payment.recoveryOperations.some((other) => other.id !== operation.id && cardRefundFailedLaterRefundId(other.idempotencyKey) !== null)) {
    return `A refund Stripe failed later is on this payment, and it may be the same money as this one. Do not try the card again: check what the member is owed. ${settle}`;
  }
  return null;
}

/** Whether a superseded intent's charge can no longer pay what its row owes, though the runner would close the row on what it can (`INV-PAY-190`). */
function ownChargeHoldsLessThanOwed(
  payment: Parameters<typeof tryCardAgainRefusal>[0],
  operation: ReArmedRow & { lastError?: string | null },
  sends: number,
  ownCents: number,
): boolean {
  if (operation.type !== "REFUND_SUPERSEDED_PAYMENT") return false;
  if (!isSizedOnLedger(operation)) {
    const charge = ownCharge(operation);
    return charge !== null && refundHeadroomIncrementCents(charge, sends) < sends;
  }
  // Held for one nobody can explain, the row owes what its charge has left, unless nobody can tell whose the rest was (`heldSendCents`).
  return sends < ownCents && (heldOnUnexplainedRefund(operation.lastError ?? null) || chargePaidAnotherRow(payment, operation));
}

/** Whether a refund on the row's own charge is marked on a card refund: what that charge gave back paid another debt, not this one. */
function chargePaidAnotherRow({ recoveryOperations, refunds }: Parameters<typeof tryCardAgainRefusal>[0], { paymentTransactionId }: Pick<ReArmedRow, "paymentTransactionId">): boolean {
  const marked = refundIdsMarkedOnRows(recoveryOperations);
  return refunds.some((refund) => refund.paymentTransactionId === paymentTransactionId && isCountedCardRefund(refund) && marked.has(refund.stripeRefundId));
}

/**
 * `INV-SSOT` (ALP-1242): what a row sized on its charge's ledger still has to give back, where its charge can say: what the charge still holds,
 * as its runner sizes it. Money that went back before the row was raised is the member's already. Null where the row is sized another way,
 * its charge holds nothing, or what that charge gave back may have paid another debt, so what it holds may not be what the member is owed: the
 * owed figure gives a refund on it to another row, by a mark or by its amount, or some of it went back another way than by card.
 */
export function leftOnItsCharge(payment: CardRefundAttributionRow, operation: ReArmedRow & { id: string }): number | null {
  const sends = isSizedOnLedger(operation) ? reArmWouldSendCents(operation) : null;
  if (sends === null || sends === 0) return null;
  const gaveBack = payment.refunds.filter((refund) => refund.paymentTransactionId === operation.paymentTransactionId && isCountedCardRefund(refund));
  if (gaveBack.reduce((sum, { amountCents }) => sum + amountCents, 0) !== ownCharge(operation)!.refundedAmountCents) return null;
  const others = [...cardRefundsAttributedByOperation(payment)].filter(([id]) => id !== operation.id).flatMap(([, refunds]) => refunds.map(({ stripeRefundId }) => stripeRefundId));
  return gaveBack.some(({ stripeRefundId }) => others.includes(stripeRefundId)) ? null : sends;
}

/**
 * What such a row was raised to give back, for an answer to cut: that, and what refunds on its own charge have paid of it since, as an answer
 * marks those on the plan it writes. The row's whole amount where its charge cannot say.
 */
export function askedOfItsCharge(payment: CardRefundAttributionRow, operation: ReArmedRow & { id: string }): number {
  const left = leftOnItsCharge(payment, operation);
  if (left === null) return operation.amountCents;
  let paidSinceCents = 0;
  attributeRecordedRefunds(payment, (_refund, { id }, _slice, cents) => {
    if (id === operation.id) paidSinceCents += cents;
  });
  return Math.min(operation.amountCents, left + paidSinceCents);
}

/** `leftOnItsCharge`, only while the row waits for an officer to explain a hand-made refund: what the row, its answers and its bank close all say it owes. */
export const heldSendCents = (payment: CardRefundAttributionRow, operation: ReArmedRow & { id: string; lastError: string | null }): number | null =>
  heldOnUnexplainedRefund(operation.lastError) ? leftOnItsCharge(payment, operation) : null;

/** Charge figures read separately from Net Collected's additional-only transactions. */
export interface DeadCardRefundCharge {
  id: string;
  amountCents: number;
  refundedAmountCents: number;
}

/** Runner success (`succeededPaymentRecoveryData`). A bank close leaves a marker in `lastError`. */
function paidBackToTheCard(row: { status: string; lastError: string | null }): boolean {
  return row.status === "SUCCEEDED" && row.lastError === null;
}

/**
 * #4492: one bank-close refusal for the list and the locked close. No money or provider calls. Those two pass `spare` (`readSpareOnDebt`);
 * where it is null, a card refund an answer given again would pay is not refused for that.
 */
export function paidAnotherWayRefusal(
  payment: AnsweredPayment,
  operation: Pick<DeadCardRefundOperation, "id" | "type" | "status" | "idempotencyKey" | "allocationPlan" | "paymentTransactionId" | "paymentIntentId" | "lastError">,
  owed: DeadCardRefundStillOwed,
  charges: ReadonlyArray<DeadCardRefundCharge>,
  spare: SpareOnDebt | null = null,
): string | null {
  return spareRefundRefusal(payment, operation, spare) ?? failedLaterRefusal(payment, operation, owed, charges);
}

/** ALP-1242: beside a failed refund that has not gone back yet, for what the payment has left. */
const FAILED_REFUND_GOES_FIRST =
  "Another refund on this payment failed later and has not gone back yet. Settle that one first. Then close this row with Paid another way, for what it still shows as owed.";

/** The half of it no officer can lift: another refund on the payment that Stripe failed later may be the same money. */
export function failedLaterRefusal(
  payment: Pick<DeadCardRefundPayment, "recoveryOperations">,
  operation: Parameters<typeof paidAnotherWayRefusal>[1],
  owed: DeadCardRefundStillOwed,
  charges: ReadonlyArray<DeadCardRefundCharge>,
): string | null {
  const siblings = payment.recoveryOperations.filter((other) => other.id !== operation.id);
  const failedLater = siblings.filter((other) => cardRefundFailedLaterRefundId(other.idempotencyKey) !== null);
  const onCharge = (other: (typeof siblings)[number], transactionId: string | null, intentId: string | null) =>
    (!!transactionId && (other.paymentTransactionId === transactionId ||
      (parseRefundAllocationPlan(other.allocationPlan) ?? []).some((slice) => slice.paymentTransactionId === transactionId))) ||
    (!!intentId && other.paymentIntentId === intentId);

  // Born-dead PENDING rows were never sent: a later superseded send does not explain their failure.
  if (cardRefundFailedLaterRefundId(operation.idempotencyKey) !== null) {
    if (operation.status !== "FAILED") return null;
    for (const slice of owed.unsent) {
      if (!siblings.some((other) => other.type === "REFUND_SUPERSEDED_PAYMENT" &&
        paidBackToTheCard(other) &&
        onCharge(other, slice.paymentTransactionId, operation.paymentIntentId))) continue;
      const charge = charges.find(({ id }) => id === slice.paymentTransactionId);
      if (!charge || charge.amountCents - charge.refundedAmountCents < slice.amountCents) {
        return "The superseded charge was already sent back to the card, which is why this refund died. Closing it as paid another way would pay the member again, so it cannot be closed here.";
      }
    }
    return null;
  }
  if (isSizedOnLedger(operation)) {
    return failedLater.some((other) => onCharge(other, operation.paymentTransactionId, operation.paymentIntentId) &&
      !paidBackToTheCard(other))
      ? "Another refund on this charge failed later and has not gone back to the card yet, so this row cannot be closed as paid another way."
      : null;
  }
  if (failedLater.length === 0) return null;
  // ALP-1242: an answer, or Try the card again, still sends this one, so paying it by bank first could pay it twice. Not where the payment
  // holds less than it would send, or did once nothing was left to ask, so an officer was told to pay it: the app then sends nothing, and the
  // bank is the only way left, once no failed refund is still to go back.
  if (stoppedOnlyToAsk(operation) || toldToPayByBank(operation)) {
    if (owed.owedCents === owed.ownCents && !toldToPayByBank(operation)) return STILL_SENT_AFTER_ASKING;
    return failedLater.some(({ status }) => isOpenCardRefundOperationStatus(status)) ? FAILED_REFUND_GOES_FIRST : null;
  }
  // #5535: nothing sends a row held on the app's own refund, or on one that has failed since, so its officer is told what to do instead of waiting.
  return saysWaitingWillNotHelp(operation.lastError)
    ? "A refund Stripe failed later is on this payment, and it may be the same money. Paid another way is not offered here, and waiting will not bring it back. Work out what the member is still short, counting Stripe refunds and bank transfers already paid, including a transfer made for another row on this list. If a transfer already made is not in Comments on the member's record, write it there and do not pay it again. Pay only what is short, write that there too, and tell whoever looks after the site."
    : "A refund Stripe failed later is on this payment, and it may be the same money. The card is asked for it again, so this row cannot be closed as paid another way. If you have already paid the member, do not pay it a second time because it is still listed: tell whoever looks after the site.";
}

/** ALP-1242: whether Paid another way can close a row for less than it has to send, as its payment holds too little: a superseded intent's closes only whole. */
export const closesByBankForLess = (operation: Pick<ReArmedRow, "type">): boolean => operation.type !== "REFUND_SUPERSEDED_PAYMENT";

/** What a re-arm's send is read from: the row's stored plan, or a superseded intent's own charge (review S1). */
export interface ReArmedRow {
  type: string;
  paymentId: string;
  amountCents: number;
  allocationPlan: unknown;
  paymentTransactionId?: string | null;
  /** A superseded intent's charge, as its runner reads it; null or absent where unknown. Another payment's is ignored. */
  paymentTransaction?: SupersededCharge | null;
}

/** A superseded intent's charge, as its refund's settlements read it. */
export interface SupersededCharge {
  paymentId: string;
  amountCents: number;
  refundedAmountCents: number;
}

/** The row's charge, only while it is on the row's own payment (review R2: one rule for the list, the re-arm and the close). */
function ownCharge(operation: Pick<ReArmedRow, "paymentId" | "paymentTransaction">): SupersededCharge | null {
  const charge = operation.paymentTransaction;
  return charge && charge.paymentId === operation.paymentId ? charge : null;
}

/**
 * #4368 review R2 (`INV-SSOT`): THE ONE RULE OF WHEN "PAID ANOTHER WAY" CAN
 * CLOSE A SUPERSEDED INTENT'S REFUND - in full only, never for nothing, never
 * below its own unsent figure, and only while what it owes is exactly what its
 * charge on its own payment still holds, so the whole of it lands there and
 * the charge reads fully refunded (#3924 round 4, M7; round 5, F3). The close
 * enforces it (`assertSupersededCloseFillsItsTransaction`), and "Try the card
 * again" reads it to say whether "Paid another way" is the way out.
 */
export function supersededCloseFillsItsCharge(
  charge: SupersededCharge | null | undefined,
  paymentId: string,
  owed: Pick<DeadCardRefundStillOwed, "ownCents" | "owedCents">,
): boolean {
  return (
    !!charge &&
    charge.paymentId === paymentId &&
    owed.ownCents > 0 &&
    owed.owedCents === owed.ownCents &&
    charge.amountCents - charge.refundedAmountCents === owed.ownCents
  );
}

/**
 * #5268 delta review 1 (`INV-SSOT`): WHY "PAID ANOTHER WAY" CANNOT CLOSE A
 * SUPERSEDED INTENT'S REFUND, classified once. The close's refusal
 * (`closeCardRefundPaidAnotherWay`), the row's hint (`deadRowSettleHint`) and
 * procedure A (`planOwedShrink`) all read this, so one state has one route.
 * With `held` what the row's own charge still holds:
 * - `fills`: `supersededCloseFillsItsCharge` - Paid another way closes it.
 * - `charge-short`: the charge holds less than the row's own unsent figure and
 *   the payment does not hold less than that: procedure A.
 * - `both-short`: the charge holds less, and the payment as a whole holds less
 *   than the row's own figure too, but no less than the charge: lowering the
 *   row to the charge settles both, so procedure A.
 * - `payment-short`: the payment holds less than the row's own figure and
 *   less than the charge does, so lowering the row to the charge would not
 *   settle it: procedure C reports it (#5656).
 * - `other`: no charge on the row's own payment, nothing of its own unsent, or
 *   a charge holding more than the row has to send: procedure A says which.
 */
export type SupersededCloseShortfall = "fills" | "charge-short" | "both-short" | "payment-short" | "other";

export function supersededCloseShortfall(
  charge: SupersededCharge | null | undefined,
  paymentId: string,
  owed: Pick<DeadCardRefundStillOwed, "ownCents" | "owedCents">,
): SupersededCloseShortfall {
  if (supersededCloseFillsItsCharge(charge, paymentId, owed)) return "fills";
  if (!charge || charge.paymentId !== paymentId || owed.ownCents <= 0) return "other";
  const heldCents = charge.amountCents - charge.refundedAmountCents;
  const paymentShort = owed.owedCents < owed.ownCents;
  if (paymentShort && owed.owedCents < Math.min(heldCents, owed.ownCents)) return "payment-short";
  if (heldCents < owed.ownCents) return paymentShort ? "both-short" : "charge-short";
  return "other";
}

/** The procedure a superseded row's shortfall goes to: C only where the payment, not the charge, is what is short. */
export function supersededShortfallProcedure(shortfall: SupersededCloseShortfall): "A" | "C" | null {
  if (shortfall === "fills") return null;
  return shortfall === "payment-short" ? "C" : "A";
}

/**
 * Review S1, R1: where "Paid another way" cannot close this row either, say so.
 * The three #4492 refusals stop there. A superseded row goes where its
 * shortfall says (`supersededCloseShortfall`): procedure A, or C (#5268).
 */
export function deadRowSettleHint(
  operation: Pick<ReArmedRow, "type" | "paymentId" | "paymentTransaction">,
  owed: Pick<DeadCardRefundStillOwed, "ownCents" | "owedCents">,
  bankCloseRefusal: string | null = null,
): string {
  if (bankCloseRefusal) return "Paid another way cannot close it either.";
  if (operation.type !== "REFUND_SUPERSEDED_PAYMENT") return "Settle it with Paid another way.";
  const procedure = supersededShortfallProcedure(supersededCloseShortfall(operation.paymentTransaction, operation.paymentId, owed));
  if (procedure === null) return "Settle it with Paid another way.";
  return procedure === "C" ? SUPERSEDED_PAYMENT_SHORT_HINT : SUPERSEDED_CHARGE_GAP_HINT;
}

/** A superseded intent's refund with no stored plan: its runner sizes one request on its charge's ledger (S1). */
export function isSizedOnLedger(operation: Pick<ReArmedRow, "type" | "allocationPlan">): boolean {
  return operation.type === "REFUND_SUPERSEDED_PAYMENT" && !parseRefundAllocationPlan(operation.allocationPlan)?.length;
}

/**
 * #4368 review F1, S1: what the runner would send for a re-armed row.
 *
 * - A stored plan: every slice not marked `madeRefundId`, at its whole amount
 *   (`refundPlanOrRetryRefusals`, `processBookingModificationRefundOperation`).
 * - A superseded intent's refund with no plan: one request its runner sizes on
 *   the ledger after the preflight records Stripe's refunds - what its charge
 *   still holds, up to its amount (`refundHeadroomIncrementCents`,
 *   `processRefundSupersededPaymentOperation`). Read under the Payment row by
 *   the re-arm; any refund recorded after only lowers it.
 * - Any other row with no plan (a legacy booking modification's, whose runner
 *   derives its plan at the time), or a superseded one whose charge is not
 *   known: null - it cannot be checked.
 */
export function reArmWouldSendCents(operation: ReArmedRow): number | null {
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  if (plan && plan.length > 0) return plan.reduce((sum, slice) => sum + (slice.madeRefundId ? 0 : slice.amountCents), 0);
  const charge = ownCharge(operation);
  if (operation.type === "REFUND_SUPERSEDED_PAYMENT" && charge) return refundHeadroomIncrementCents(charge, operation.amountCents);
  return null;
}

/** A refund as Stripe lists it for an intent, as the re-arm and the runner's hold read it; a `Stripe.Refund` is one as listed. */
export interface ListedStripeRefund {
  id: string;
  status?: string | null;
  metadata?: Record<string, string> | null;
}

/**
 * #4368 review (B, F1): the refunds Stripe lists on this row's charges that a
 * request like this row's made - this booking's same kind of refund
 * (`isOwnUnstampedCardRefund`: its door's metadata, no slice key, so no slice
 * key ties it to a slice) - that still count and that no slice of any row is
 * marked with. The runner adopts a refund only by its slice key and a re-arm
 * runs outside Stripe's 24-hour key window, so a request sent for this row
 * could pay any of these again: the re-arm refuses while there is one. Being
 * matched by the owed figure's attribution does not clear it - the runner
 * sends by marks, not by that figure (review F1).
 */
export function unadoptedOwnStripeRefunds(
  payment: Pick<DeadCardRefundPayment, "recoveryOperations">,
  operation: { type: string; idempotencyKey: string; stripeKeyPrefix: string | null; bookingId: string },
  listed: ReadonlyArray<ListedStripeRefund>,
): string[] {
  const marked = refundIdsMarkedOnRows(payment.recoveryOperations);
  return listed
    .filter(
      (refund) =>
        isRecordedRefundStatus(refund.status ?? "unknown") && isOwnUnstampedCardRefund(operation, refund.metadata) && !marked.has(refund.id),
    )
    .map((refund) => refund.id);
}

/**
 * `INV-SSOT`: every reason a dead row, as it stands, is not put back in the queue, or null. The re-arm asks it under the locks, and an
 * officer's answer asks it beforehand of the row as the answer would leave it (`INV-PAY-190`), so what the dialog says will be sent is
 * what is sent. `listed` is what Stripe lists on the row's charges.
 */
export function rearmRefusal(
  payment: DeadCardRefundPayment,
  operation: DeadCardRefundOperation & Pick<ReArmedRow, "paymentTransaction">,
  { charges, listed, expectedOwedCents }: { charges: readonly DeadCardRefundCharge[]; listed: readonly ListedStripeRefund[]; expectedOwedCents: number },
): string | null {
  const owed = deadCardRefundStillOwed(payment, operation.id);
  const bankCloseRefusal = paidAnotherWayRefusal(payment, operation, owed, charges);
  const refusal = tryCardAgainRefusal(payment, operation, owed, bankCloseRefusal);
  if (refusal !== null) return refusal;
  // Review R1: a plan-less superseded row's ledger sizing is trusted only while every refund the owed figure gives
  // it is one its own request made.
  const foreign = foreignRefundsSizingSupersededRow(payment, operation, listed);
  if (foreign.length > 0) {
    return `This refund's card charge was part refunded by another refund (${foreign.join(", ")}), and if that refund failed later the app would owe it twice, so the card cannot be tried again. ${deadRowSettleHint(operation, owed, bankCloseRefusal)}`;
  }
  const unadopted = unadoptedOwnStripeRefunds(payment, operation, listed);
  if (unadopted.length > 0) {
    return `Stripe holds a refund made by this booking's same kind of refund (${unadopted.join(", ")}) that the app cannot match to what is owed, so a new request could pay the member twice and the card cannot be tried again. Check it in the Stripe dashboard, and settle anything still owed with Paid another way.`;
  }
  return owed.owedCents === expectedOwedCents
    ? null
    : "What is still owed on this card refund changed since you opened it. The list has been refreshed: check the amount and try again.";
}

/**
 * #4368 review R1, #4858 (`INV-SSOT`): THE ONE RULE OF WHEN A PLAN-LESS
 * SUPERSEDED ROW'S LEDGER SIZING CANNOT BE TRUSTED. A superseded intent's
 * refund with no plan is sized on its charge's ledger, which a refund another
 * door made counts as paid - and the owed figure's attribution may give that
 * refund to this row's slice. If it then fails later, the failed-later writer
 * (`findOwner`) does not take it as this row's (it lacks this row's metadata)
 * and raises a row of its own to pay it, while this row's runner re-sizes on
 * the ledger with that headroom back: the money would go twice. So the ledger
 * sizing is trusted only while every refund the attribution gives this row is
 * one this row's own request made (`carriesCardRefundOperationMetadata`, on
 * Stripe's own listing). Returns the refunds that are not - another door's,
 * the Stripe dashboard's, or ones Stripe did not list. Its readers: "Try the
 * card again" refuses a re-arm (read before the locks), and the runner holds
 * the row before it sends (`holdSupersededRowSizedOnAnotherRefund`, #4858).
 * Empty for a row with a stored plan: its slices are sent as written.
 */
export function foreignRefundsSizingSupersededRow(
  payment: CardRefundAttributionRow,
  operation: { id: string; type: string; idempotencyKey: string; stripeKeyPrefix: string | null; bookingId: string; allocationPlan: unknown },
  listed: ReadonlyArray<ListedStripeRefund>,
): string[] {
  if (!isSizedOnLedger(operation)) return [];
  return (cardRefundsAttributedByOperation(payment).get(operation.id) ?? [])
    .filter((refund) => {
      const onStripe = listed.find((each) => each.id === refund.stripeRefundId);
      return !onStripe || !carriesCardRefundOperationMetadata(operation, onStripe.metadata);
    })
    .map((refund) => refund.stripeRefundId);
}

import "server-only";

import type { Prisma } from "@prisma/client";

import type { CardPlanHeldBack } from "@/lib/card-plan-held-back";
import { DeadCardRefundActionError, supersededCloseShortfall, supersededShortfallProcedure, type UnsentCardRefundSlice } from "@/lib/card-refund-dead-row";
import type { PaidBackChoice, PaidBackRestChoice } from "@/lib/card-refund-paid-back";
import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL, SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL } from "@/lib/card-refund-repair-copy";
import { createStillOwedCardRefundRow } from "@/lib/card-refund-still-owed-row";
import { postPaidAnotherWayClose, recoveryRowSlices, resolveCardRefundSliceObligations, type BookingJournalContext, type PaidAnotherWayJournalClose } from "@/lib/member-money/doors";
import { buildCardRefundStillOwedRecoveryKey } from "@/lib/payment-recovery-keys";
import { parseRefundAllocationPlan, refundSliceCents } from "@/lib/refund-allocation-plan";
import { applyLocalRefundAllocation, RefundAllocationExceedsCapturedError, type RefundAllocationSlice } from "@/lib/payment-transactions";

/**
 * #4516 (owner, 2 Nov 2026: "Ask exactly and officer chooses"; `INV-PAY-122`): WHAT A PART "PAID ANOTHER WAY"
 * CLOSE DOES WITH THE REST. The treasurer says it, with no default:
 *
 * - "club-keeps": today's rule. The rest is owed nowhere; the journal clears it into a retained booking charge.
 * - "still-owed": the rest stays owed to the member. The close records what was paid on its own record, which
 *   closes the row it paid for exactly that (`raisedAmountCents` = the amount, so nothing reads as written off),
 *   and the rest moves to a row of its own (`buildCardRefundStillOwedRecoveryKey`), born dead: PENDING, attempts spent and
 *   no retry time, so the runner never claims it and nothing is sent to Stripe for it. "Refunds owed", Net
 *   Collected and the dead card refund list count it as every dead row is counted; a later close pays it, in full
 *   or in part again. The journal leaves the refund obligation open for the rest.
 */

/**
 * The full-or-part rule (owner, 8 Oct 2026), against what is still owed: "full" is exactly that; "partial" is more
 * than nothing and less than that. A refusal is a 400: the request does not say a consistent thing.
 */
export function paidBackChoiceRefusal(paidBack: PaidBackChoice, amountCents: number, owedCents: number): string | null {
  if (paidBack === "full" && amountCents !== owedCents) return "Paid back in full must be exactly what is still owed. Refresh and check the amount.";
  if (paidBack === "partial" && !(amountCents > 0 && amountCents < owedCents)) return "Paid back part of it must be more than nothing and less than what is still owed.";
  return null;
}

/** A refusal with the status the route answers: the request does not say a consistent thing. */
export function paidBackRestRefusal(paidBack: PaidBackChoice, rest: PaidBackRestChoice | null | undefined): string | null {
  if (paidBack === "partial" && !rest) {
    return "Say what happens to the rest: the club keeps it, or it is still owed to the member.";
  }
  if (paidBack === "full" && rest) return "A refund paid back in full has no rest to keep or owe.";
  return null;
}

/**
 * The slices of what is left after a part close: the unsent slices in the plan's order, less the paid amount from
 * the front, totalling exactly the rest (the owed figure can be capped below the slices, never above). #5535: what is
 * left of an undone match's debt still says so; ALP-1203: so does which debt of a row that owed several it is.
 */
export function stillOwedRestSlices(unsent: ReadonlyArray<UnsentCardRefundSlice>, paidCents: number, restCents: number): RefundAllocationSlice[] {
  const slices: RefundAllocationSlice[] = [];
  let skip = paidCents;
  let left = restCents;
  for (const slice of unsent) {
    if (left <= 0) break;
    const skipped = Math.min(skip, slice.amountCents);
    skip -= skipped;
    const cents = Math.min(left, slice.amountCents - skipped);
    if (cents <= 0 || slice.paymentTransactionId === "") continue;
    slices.push({ paymentTransactionId: slice.paymentTransactionId, amountCents: cents, ...(slice.undoneRefundId ? { undoneRefundId: slice.undoneRefundId } : {}),
      ...(slice.carriedDebt ? { carriedDebt: slice.carriedDebt } : {}) });
    left -= cents;
  }
  return slices;
}

/** The rest's own row, in the close's transaction, keyed by its record: a replay of the close cannot write two. */
export async function carryStillOwedRest(tx: Prisma.TransactionClient, input: {
  operation: { bookingId: string; paymentId: string; paymentIntentId: string };
  recordId: string;
  restCents: number;
  slices: RefundAllocationSlice[];
  closedAt: Date;
}): Promise<string> {
  return createStillOwedCardRefundRow(tx, {
    idempotencyKey: buildCardRefundStillOwedRecoveryKey(input.recordId),
    from: input.operation,
    amountCents: input.restCents,
    slices: input.slices,
    lastError: "Still owed after the treasurer paid part of a card refund another way (#4516). Close it as paid another way when it is paid.",
    raisedAt: input.closedAt,
  });
}

/** What the close's record and audit say happened, with the treasurer's choice for the rest. */
export function paidAnotherWayOutcome(paidBack: PaidBackChoice, rest: PaidBackRestChoice | null, by = ""): string {
  const how = `paid back in ${paidBack === "full" ? "full" : "part"} another way${by}`;
  if (paidBack === "full") return how;
  return `${how}; ${rest === "still-owed" ? "the rest is still owed to the member" : "the club keeps the rest"}`;
}

/**
 * ALP-1262 (`INV-PAY-190`): what a close pays and leaves of each debt its row owed, in the plan's order, as `stillOwedRestSlices` reads both:
 * so the journal and the row that carries the rest name the same debts. Cents no slice covers are the row's first debt's.
 */
async function debtsOfClose(tx: Prisma.TransactionClient, { operation, unsent, amountCents, restCents }: {
  operation: Parameters<typeof resolveCardRefundSliceObligations>[1]; unsent: ReadonlyArray<UnsentCardRefundSlice>; amountCents: number; restCents: number;
}): Promise<PaidAnotherWayJournalClose["debts"]> {
  const obligations = await resolveCardRefundSliceObligations(tx, operation);
  const debtKeys = (parseRefundAllocationPlan(operation.allocationPlan) ?? []).map((slice) => raisedDebtKey(operation.idempotencyKey, slice));
  const debts = obligations.map((obligation) => ({ obligation, amountCents: 0, restCents: 0 }));
  const place = (cents: "amountCents" | "restCents", total: number, slices: RefundAllocationSlice[]) => {
    for (const { carriedDebt, amountCents: placed } of slices) debts[Math.max(0, debtKeys.findIndex((key) => key === carriedDebt))]![cents] += placed;
    debts[0]![cents] += total - refundSliceCents(slices);
  };
  place("amountCents", amountCents, stillOwedRestSlices(unsent, 0, amountCents));
  place("restCents", restCents, stillOwedRestSlices(unsent, amountCents, restCents));
  return debts.filter((debt) => debt.amountCents > 0 || debt.restCents > 0);
}

/**
 * In the close's transaction, after its record and line: a still-owed rest's own row (`carryStillOwedRest`), then
 * R14 for the bank cash, its reservations closed without a refund and a kept rest's close-out
 * (`postPaidAnotherWayClose`, #4516), under the `lock(1)` and Payment row the close holds.
 */
export async function closePaidAnotherWayRest(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: {
  operation: { id: string; type: string; idempotencyKey: string; bookingId: string; paymentId: string; paymentIntentId: string; amountCents: number;
    stripeKeyPrefix: string | null; allocationPlan: Prisma.JsonValue };
  recordId: string; amountCents: number; owedCents: number; paidBack: PaidBackChoice; rest: PaidBackRestChoice | null;
  unsent: ReadonlyArray<UnsentCardRefundSlice>; unsentTransactionIds: readonly string[]; closedAt: Date; actingMemberId: string;
}): Promise<{ restCents: number; stillOwedOperationId: string | null }> {
  const { operation } = input;
  const restCents = input.owedCents - input.amountCents;
  const stillOwedOperationId = input.rest === "still-owed" && restCents > 0
    ? await carryStillOwedRest(tx, { operation, recordId: input.recordId, restCents, slices: stillOwedRestSlices(input.unsent, input.amountCents, restCents), closedAt: input.closedAt })
    : null;
  await postPaidAnotherWayClose(tx, journal, { bookingId: operation.bookingId, debts: await debtsOfClose(tx, { ...input, restCents }), recordId: input.recordId,
    amountCents: input.amountCents, restCents, rest: input.paidBack === "full" ? null : input.rest,
    // #4516 review L2: a slice already made answers its own reservation when its refund is recorded; never closed here.
    attemptKeys: [operation.idempotencyKey, ...recoveryRowSlices(operation).slices.filter(({ slice }) => !slice.madeRefundId).map(({ attemptKey }) => attemptKey)],
    transactionIds: input.unsentTransactionIds, closedAt: input.closedAt, actorMemberId: input.actingMemberId });
  return { restCents, stillOwedOperationId };
}

/**
 * #5535: the money of a close, past what the payment's other open card refunds will still send. A payment that owes more
 * than it holds has no such place for all of it, and the officer has already paid the member: then only a superseded
 * capture's cash is left alone, as before, and what is short shows on the refund that cannot be sent.
 */
export async function writePaidAnotherWay(
  tx: Prisma.TransactionClient,
  { heldBack, ...paid }: { paymentId: string; amountCents: number; preferTransactionIds: readonly string[]; heldBack: CardPlanHeldBack },
): Promise<void> {
  const allocatePaidAnotherWayCents = (heldBackByTransaction: ReadonlyMap<string, number>) => applyLocalRefundAllocation({ ...paid, heldBackByTransaction, store: tx });
  try {
    await allocatePaidAnotherWayCents(heldBack.byTransaction);
  } catch (error) {
    if (!(error instanceof RefundAllocationExceedsCapturedError)) throw error; // it is thrown before anything is written
    await allocatePaidAnotherWayCents(heldBack.superseded.byTransaction);
  }
}

/**
 * A superseded intent's refund closes only while what it owes is exactly what
 * its transaction still holds, so the whole of it lands there and the
 * transaction reads fully refunded (#3924 round 4, M7). Anything else is a
 * state the close cannot make true: the written repair's procedure A, or C
 * where the payment rather than the charge is short (#5268).
 */
export async function assertSupersededCloseFillsItsTransaction(
  tx: Prisma.TransactionClient,
  operation: { paymentTransactionId: string | null; paymentId: string },
  owed: { ownCents: number; owedCents: number },
): Promise<void> {
  const transaction = operation.paymentTransactionId
    ? await tx.paymentTransaction.findUnique({
        where: { id: operation.paymentTransactionId },
        select: { paymentId: true, amountCents: true, refundedAmountCents: true },
      })
    : null;
  // #4368 review R2, #5268 delta review 1 (`INV-SSOT`): the one classification (`supersededCloseShortfall`),
  // which the row's hint and procedure A read too, so the refusal names the procedure they name.
  const procedure = supersededShortfallProcedure(supersededCloseShortfall(transaction, operation.paymentId, owed));
  if (procedure !== null) {
    throw new DeadCardRefundActionError(
      procedure === "C" ? SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL : SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL,
      409,
    );
  }
}

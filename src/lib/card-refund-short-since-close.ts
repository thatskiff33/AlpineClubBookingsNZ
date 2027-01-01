/**
 * ALP-1286 (`INV-PAY-190`): WHAT A CARD REFUND A BANK PAYMENT CLOSED IS STILL SHORT OF, once a refund of the app's own that sent part of it
 * has failed. Two parts alike cannot be told apart, and a hand-made refund, a late one and a raised row may each name a different one, so
 * this goes by the cents of the whole card refund. Pure: the failed-later writer (`card-refund-failed-later.ts`) decides.
 */
import type { PaymentRecoveryOperation } from "@prisma/client";

import { slicesMadeFor } from "@/lib/card-refund-debt-still-paid";
import { stillPaysWhereCounted } from "@/lib/card-refund-live-answers";
import { centsLeftFor } from "@/lib/card-refund-marks";
import { slicesOwedAgainOf } from "@/lib/card-refund-slices-known";
import { cardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import type { readCardRefundBankCloses } from "@/lib/card-refund-still-owed-origin";
import { cardRefundFailedLaterRefundId } from "@/lib/payment-recovery-keys";
import { attributeRecordedRefunds, isCountedCardRefund, isOpenCardRefundOperationStatus, recordedAfterClose } from "@/lib/open-card-refund-owed";
import { parseRefundAllocationPlan, refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

type SlicesMadeFor = Parameters<typeof slicesMadeFor>;
type Payment = SlicesMadeFor[0];

type Closes = { carriedTo: ReadonlyMap<string, readonly PaymentRecoveryOperation[]> } & Awaited<ReturnType<typeof readCardRefundBankCloses>>;

/** The closed card refunds a refund of the app's own can have been made for. One still open owes what is owed on it by itself, so it is not asked. */
export const closedRowsMadeFor = (payment: Payment, senderIds: SlicesMadeFor[1], refund: SlicesMadeFor[2]): PaymentRecoveryOperation[] =>
  [...new Set(slicesMadeFor(payment, senderIds, refund).map(({ row }) => row))].filter(({ status }) => !isOpenCardRefundOperationStatus(status));

/** The one row a refund can have been made for, open or closed: its slice key names it, or no other fits. None where several do. */
export function onlyRowMadeFor(payment: Payment, senderIds: SlicesMadeFor[1], refund: SlicesMadeFor[2]): string | null {
  const [only, ...others] = new Set(slicesMadeFor(payment, senderIds, refund).map(({ row }) => row.id));
  return only !== undefined && others.length === 0 ? only : null;
}

/**
 * What the failure of a refund made for one of these leaves short, each with its cents and together never more than the refund was; or, where
 * none is short, the open rows that owe them already (`owedOn`). `counted`: the closed row its amount had counted it on, which can be another
 * card refund's, and is asked first: nothing else that fails would say that one is short. One whose close counted a refund that fails in
 * the same delivery (`alsoFailing`) is asked last, as that refund is decided after this one and owes only that card refund. Null where the
 * cents do not say: no bank payment closed one of them, or nothing is short and nothing owes it.
 */
export function shortOnceFailed(
  payment: Payment, { amountCents }: { amountCents: number }, madeFor: readonly PaymentRecoveryOperation[], counted: PaymentRecoveryOperation | undefined, closes: Closes, alsoFailing: ReadonlySet<string>,
): { short: Array<{ row: PaymentRecoveryOperation; cents: number }>; owedOn: string[] } | null {
  const isAskedAgain = (row: PaymentRecoveryOperation) => (parseRefundAllocationPlan(row.allocationPlan) ?? []).some((slice) => alsoFailing.has(slice.countedAtClose ?? ""));
  const standing = [...new Set([...(counted ? [counted] : []), ...madeFor])].sort((left, right) => Number(isAskedAgain(left)) - Number(isAskedAgain(right))).map((row) => ({ row, now: shortSinceBankClose(payment, row, closes) }));
  const own = standing.flatMap(({ row, now }) => (madeFor.includes(row) ? [now] : []));
  if (own.length === 0 || own.includes(null)) return null;
  let left = amountCents;
  const short = standing.flatMap(({ row, now }) => {
    const cents = Math.min(left, now?.cents ?? 0);
    left -= cents;
    return cents > 0 ? [{ row, cents }] : [];
  });
  const owedOn = own.map((now) => now?.owedOn ?? []);
  return short.length > 0 ? { short, owedOn: [] } : owedOn.every((ids) => ids.length > 0) ? { short, owedOn: [...new Set(owedOn.flat())] } : null;
}

/**
 * The cents of it nothing accounts for, and the open rows raised for refunds that had paid part of it; null where no bank payment closed it.
 * Taken off its amount: what the bank paid, what the club kept, what a part close or an Undo moved to a row of its own, what the refunds
 * known to pay it still do, and what the rows raised for it owe or owed.
 *
 * A refund counts where it is marked, the close counted it, or an officer named it; and by its amount alone only on a part whose counted
 * refund pays it no longer. Any other, on a row that keeps no plan or that an earlier release closed, may be another debt's, so its cents read as short, and are
 * listed for an officer. So are those of one marked since on a part the bank had paid: the member has them twice over, which is another
 * matter (`markedSincePaidByBank`). Each part is paid at most once. `owesItsMarks`: a
 * refund whose marks the caller owes again by themselves.
 */
export function shortSinceBankClose(
  payment: Payment,
  row: PaymentRecoveryOperation,
  { carriedTo, bankCloses, keptAtClose }: Closes,
  owesItsMarks?: string,
): { cents: number; owedOn: string[] } | null {
  const close = bankCloses.get(row.id);
  if (!close) return null;
  const rows = payment.recoveryOperations;
  const answers = payment.dashboardRefundAnswers;
  const counted = new Map(payment.refunds.filter(isCountedCardRefund).map((refund) => [refund.stripeRefundId, refund]));
  const raisedFor = new Set(rows.map(({ idempotencyKey }) => cardRefundFailedLaterRefundId(idempotencyKey)));
  const recordedAt = new Map(payment.refunds.map((refund) => [refund.stripeRefundId, refund.createdAt]));
  /** Marked before the close with one that has failed and no row was raised for: its own failure says what of it is owed (`slicesPaidBy`). */
  const isItsMarks = ({ madeRefundId, countedAtClose }: RefundAllocationSlice) =>
    madeRefundId !== undefined && (madeRefundId === owesItsMarks || (!countedAtClose && !counted.has(madeRefundId) && !raisedFor.has(madeRefundId) && !recordedAfterClose(row, recordedAt.get(madeRefundId) ?? null)));
  const isPaid = ({ owedAgain, madeRefundId = "", countedAtClose = "" }: RefundAllocationSlice) => {
    const made = counted.get(madeRefundId);
    return owedAgain === true || (made !== undefined && (countedAtClose !== "" || !recordedAfterClose(row, made.createdAt))) || (counted.has(countedAtClose) && stillPaysWhereCounted(answers, countedAtClose, row.id));
  };
  const named = answers.flatMap((answer) => (answer.answered && answer.paymentRecoveryOperationId === row.id ? (counted.get(answer.stripeRefundId) ?? []) : []));
  const plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
  // One no plan names, which by its amount pays a part whose counted refund does so no longer.
  let byAmount = 0;
  const isOnPlan = (id: string) => plan.some((slice) => slice.madeRefundId === id || slice.countedAtClose === id);
  attributeRecordedRefunds(payment, (refund, operation, sliceIndex, cents) => {
    const slice = plan[sliceIndex];
    if (operation.id === row.id && slice?.countedAtClose && !isPaid(slice) && !isItsMarks(slice) && !isOnPlan(refund.stripeRefundId) && !named.some((each) => each.stripeRefundId === refund.stripeRefundId)) byAmount += cents;
  });
  const raised = slicesOwedAgainOf(rows, row.id).map(({ slice }) => slice);
  const moved = (carriedTo.get(row.id) ?? []).filter((each) => cardRefundStillOwedSource(each.idempotencyKey)?.kind === "part-close");
  const accountedFor = close.paidCents + (keptAtClose.get(row.id) ?? 0) + moved.reduce((cents, each) => cents + each.amountCents, 0)
    + refundSliceCents(plan.filter((slice) => isPaid(slice) || isItsMarks(slice))) + byAmount
    + named.reduce((cents, refund) => cents + centsLeftFor(rows, row, refund), 0) + refundSliceCents(raised);
  const owedOn = rows.filter((each) => isOpenCardRefundOperationStatus(each.status) && slicesOwedAgainOf([each], row.id).length > 0).map(({ id }) => id);
  return { cents: Math.max(0, row.amountCents - accountedFor), owedOn };
}

/** Those cents by the debts of the card refund they can be (`debtsUnpaidSinceClose`), each once; what none names is on a slice that names none. */
export function debtsOfShort(cents: number, debts: ReadonlyArray<{ amountCents: number; carriedDebt?: string }>): Array<{ amountCents: number; debt?: { carriedDebt: string } }> {
  let left = cents;
  const byDebt = new Map<string | undefined, number>();
  for (const { amountCents, carriedDebt } of [...debts, { amountCents: cents, carriedDebt: undefined }]) {
    const takes = Math.min(left, amountCents);
    left -= takes;
    if (takes > 0) byDebt.set(carriedDebt, (byDebt.get(carriedDebt) ?? 0) + takes);
  }
  return [...byDebt].map(([carriedDebt, amountCents]) => ({ amountCents, ...(carriedDebt === undefined ? {} : { debt: { carriedDebt } }) }));
}

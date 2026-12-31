import type { PaymentRecoveryOperation } from "@prisma/client";

import { madeOutsideApp } from "@/lib/card-refund-earlier-key-refund";
import { refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { answeredPaidNone, debtsNamedByAnswers, refundsPlacedByMarkOnly, stillPaysWhereCounted } from "@/lib/card-refund-live-answers";
import { centsLeftFor, refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { centsOwedAgainFor, slicesOwingAgain } from "@/lib/card-refund-raised-debts";
import { slicesOwedAgainOf } from "@/lib/card-refund-slices-known";
import { compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import { madeSinceUnexplainedCutoff } from "@/lib/card-refund-unexplained-cutoff";
import { recoveryRowSlices } from "@/lib/member-money/doors";
import {
  attributeRecordedRefunds,
  cardRefundPaymentBeforeFailure,
  carriesCardRefundOperationMetadata,
  isCountedCardRefund,
  isOpenCardRefundOperationStatus,
  madeSince,
  madeSinceSliceOwed,
  parseRefundAllocationPlan,
  recordedAfterClose,
  stripeMadeAt,
  SUPERSEDED_REFUND_OPERATION_TYPE,
  type CardRefundOwedPaymentRow,
  openRowsOwingMore,
  unsentSliceCents,
} from "@/lib/open-card-refund-owed";
import { isRowBeingWorked } from "@/lib/payment-recovery-constants";
import { buildCardRefundFailedLaterRecoveryKey, cardRefundFailedLaterRefundId, cardRefundStillOwedSource, isBookingCancelCardRefundRecoveryKey, isRefundSliceKeyOfAnyGeneration } from "@/lib/payment-recovery-keys";
import { isUnmadeSlice, refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { madeRefundIdsOfPlan, REFUND_SLICE_KEY_METADATA, sameCardDebt } from "@/lib/refund-slice-evidence";

/**
 * #5535 (`INV-PAY-185`): ONE CARD DEBT, TWO REFUNDS, AND ONE OF THEM FAILS.
 *
 * Stripe can make the app's own refund and lose its reply. An officer refunds the same amount in the Stripe dashboard,
 * and the debt closes on that one. The debt has then been paid twice, and it is owed again only once both have failed.
 * These readings say who else pays, or already owes, the debt a failed refund was made for, by the marks on the rows
 * and the attribution the owed figure runs. Pure: the failed-later writer (`card-refund-failed-later.ts`) decides.
 */
type Row = PaymentRecoveryOperation;
type Payment = Omit<CardRefundOwedPaymentRow, "recoveryOperations"> & { recoveryOperations: Row[] };
type Debt = { paymentTransactionId: string; amountCents: number };

const isOpen = (row: { status: string }) => isOpenCardRefundOperationStatus(row.status);
const at = (operationId: string, sliceIndex: number) => `${operationId}/${sliceIndex}`;

/** Whether Stripe made it no earlier than the row was raised, whenever the row closed. */
const madeSinceRaised = (row: Row, refund: Payment["refunds"][number]) => madeSince(row.createdAt, refund);

/** The refund that fills each slice, by the owed figure's attribution. */
function refundBySlice(payment: Payment): Map<string, string> {
  const filled = new Map<string, string>();
  attributeRecordedRefunds(payment, (refund, operation, sliceIndex, cents) => {
    if (cents > 0) filled.set(at(operation.id, sliceIndex), refund.stripeRefundId);
  });
  return filled;
}

/** A slice a refund could have been made for; none on a superseded intent's row, which keeps no plan. */
type FitSlice = { row: Row; slice: RefundAllocationSlice | null; sliceIndex: number };

/** Every slice of a row's stored plan. */
const planSlices = (row: Row) => (parseRefundAllocationPlan(row.allocationPlan) ?? []).map((slice, sliceIndex) => ({ row, slice, sliceIndex }));

/**
 * Every slice a refund could have been made for, on the rows whose runner metadata it carries: the one its slice key names,
 * else each of its charge and amount. Two edits' refunds can carry the same metadata, so without that key it can be several.
 */
function slicesMadeFor(payment: Payment, senderIds: readonly string[], refund: Debt & { id: string; sliceKey: string | undefined }): FitSlice[] {
  const made = payment.refunds.find((each) => each.stripeRefundId === refund.id);
  const fits = payment.recoveryOperations
    // A row raised after Stripe made it did not send it.
    .filter((row) => senderIds.includes(row.id) && (made === undefined || madeSinceRaised(row, made)))
    .flatMap((row): Array<FitSlice & { keyed: boolean }> => {
      const plan = parseRefundAllocationPlan(row.allocationPlan);
      // A superseded intent's row keeps no plan: whatever its charge gave back paid it.
      if (plan === null) return row.type === SUPERSEDED_REFUND_OPERATION_TYPE && row.paymentTransactionId === refund.paymentTransactionId ? [{ row, slice: null, sliceIndex: 0, keyed: false }] : [];
      const { senderKeyPrefix } = recoveryRowSlices(row);
      return plan.flatMap((slice, sliceIndex) =>
        sameCardDebt(slice, refund) ? [{ row, slice, sliceIndex, keyed: refund.sliceKey !== undefined && isRefundSliceKeyOfAnyGeneration(refund.sliceKey, senderKeyPrefix, slice) }] : [],
      );
    });
  const keyed = fits.filter((fit) => fit.keyed);
  return keyed.length > 0 ? keyed : fits;
}

/**
 * The row that may be sending this refund now, or about to close on it: one a worker holds, or one its door may still be
 * working, with a slice the refund could have been made for, no other refund marked on it, and this failure not recorded
 * there already. Whatever slice the amounts counted the refund on, nothing is decided over that row: closed on a refund that
 * has failed, it would leave its debt unpaid and nobody told.
 */
export function rowSendingRefund(payment: Payment, senderIds: readonly string[], refund: Debt & { id: string; sliceKey: string | undefined }): Row | null {
  return (
    slicesMadeFor(payment, senderIds, refund).find(
      ({ row, slice }) => isRowBeingWorked(row) && (slice?.madeRefundId ?? refund.id) === refund.id && !(slice?.failedRefundIds ?? []).includes(refund.id),
    )?.row ?? null
  );
}

/**
 * The unmarked slice on an open row that this refund was made for, where it can be only that one. That row owes the failure,
 * whichever row the amounts counted the refund on: moved to its next key now, the slice cannot be closed on the failed
 * refund by a door that sent it and has not finished. `paidBy`: the refund that pays the slice by its amount without this one,
 * so nothing is owed on it.
 */
export function openSliceMadeFor(
  /** As it stands now, this refund failed. */
  payment: Payment,
  senderIds: readonly string[],
  refund: Debt & { id: string; sliceKey: string | undefined },
): { row: Row; sliceIndex: number; paidBy: string | undefined } | null {
  const [fit, another] = slicesMadeFor(payment, senderIds, refund);
  if (!fit?.slice || another || !isOpen(fit.row) || fit.slice.madeRefundId !== undefined) return null;
  return { row: fit.row, sliceIndex: fit.sliceIndex, paidBy: refundBySlice(payment).get(at(fit.row.id, fit.sliceIndex)) };
}

/**
 * ALP-1286: the open row that already owes what this refund of the app's own was made for, raised when the refund a bank close had counted
 * on that slice failed first (`readFailedAfterAnswer`). The app can record its own only after that: the slice is then marked with it, or
 * with nothing, and its failure owes nothing more. A row that does not say which debt it owes (`carriedDebt`) is only believed where its maker
 * has one slice of that charge and amount: of several, it may owe another. Null where any slice it could have been made for is not owed so. `filled`: the slice it
 * reads as paying, which says which it was made for where its sender has several alike.
 */
export function rowOwingSliceCountedAtClose(payment: Payment, senderIds: readonly string[], refund: Debt & { id: string; sliceKey: string | undefined }, filled: { operationId: string; sliceIndex: number } | null): Row | null {
  const fits = slicesMadeFor(payment, senderIds, refund);
  const paid = fits.filter(({ row, sliceIndex }) => row.id === filled?.operationId && sliceIndex === filled.sliceIndex);
  const owing = (paid.length > 0 ? paid : fits).map(({ row, slice }) => {
    if (isOpen(row) || (slice?.madeRefundId ?? refund.id) !== refund.id) return undefined;
    const isOnlyOne = slice !== null && planSlices(row).filter((each) => sameCardDebt(each.slice, slice)).length === 1;
    const isOwedBy = (owed: RefundAllocationSlice) => slice === null || (owed.carriedDebt === undefined ? isOnlyOne && sameCardDebt(owed, slice) : owed.carriedDebt === raisedDebtKey(row.idempotencyKey, slice));
    return payment.recoveryOperations.find((raised) => isOpen(raised) && slicesOwedAgainOf([raised], row.id).some((each) => isOwedBy(each.slice)));
  });
  return owing.every((row) => row !== undefined) ? (owing[0] ?? null) : null;
}

/**
 * What a closed row took from a refund that nothing on it names: its amount, less each slice that says what became of it, what other refunds
 * fill, what the bank paid and the club kept, and what is owed on a row of its own. A close names the refunds it counts (`planAtBankClose`), so
 * this is nothing but where the row keeps no plan, an earlier release closed it, or a refund it names has since failed or been said to pay another debt, or none, and no row owes it. A
 * refund an officer named the row for is one of those it is shared between (`centsLeftFor`), so it explains nothing here.
 * `countsLateOnCounted` (ALP-1286): a refund recorded since a bank close, the app's own that landed late, still pays a slice that close
 * counted another refund on. Only for what a failure leaves owing. An officer's answer asks without it: the refund the close counted paid
 * that slice, whatever landed there since, so it can be named for no other debt.
 */
export function centsClosedUnexplained(
  payment: Payment,
  row: Row,
  { carriedTo, bankCloses, keptAtClose }: { carriedTo: ReadonlyMap<string, readonly Row[]>; bankCloses: BankCloses; keptAtClose: ReadonlyMap<string, number> },
  { countsLateOnCounted = false }: { countsLateOnCounted?: boolean } = {},
): number {
  const plan = parseRefundAllocationPlan(row.allocationPlan);
  const recordedAt = new Map(payment.refunds.map((refund) => [refund.stripeRefundId, refund.createdAt]));
  const answers = payment.dashboardRefundAnswers;
  const paysHere = new Set(payment.refunds.filter((refund) => isCountedCardRefund(refund) && stillPaysWhereCounted(answers, refund.stripeRefundId, row.id)).map((refund) => refund.stripeRefundId));
  const paidSince = (refundId: string) => bankCloses.has(row.id) && recordedAfterClose(row, recordedAt.get(refundId) ?? null);
  const explained = (slice: RefundAllocationSlice | undefined) =>
    slice !== undefined && (slice.owedAgain === true || paysHere.has(slice.countedAtClose ?? "") || (slice.madeRefundId !== undefined && !paidSince(slice.madeRefundId)));
  const names = (refundId: string) => (plan ?? []).some((slice) => explained(slice) && (slice.madeRefundId === refundId || slice.countedAtClose === refundId));
  let left = row.amountCents - refundSliceCents((plan ?? []).filter(explained)) - (bankCloses.get(row.id)?.paidCents ?? 0) - (keptAtClose.get(row.id) ?? 0);
  // An undone match says so on its slice (`owedAgain`), where the row keeps a plan.
  for (const child of carriedTo.get(row.id) ?? []) if (!plan || cardRefundStillOwedSource(child.idempotencyKey)?.kind === "part-close") left -= child.amountCents;
  for (const raised of payment.recoveryOperations) {
    const failedId = cardRefundFailedLaterRefundId(raised.idempotencyKey);
    if (failedId !== null && !names(failedId)) left -= centsOwedAgainFor([raised], failedId, row.id);
  }
  const namedDebts = debtsNamedByAnswers(answers);
  attributeRecordedRefunds(payment, (refund, operation, sliceIndex, cents) => {
    if (operation.id !== row.id || explained(plan?.[sliceIndex])) return;
    const paysHereNow = !paidSince(refund.stripeRefundId) || (countsLateOnCounted && plan?.[sliceIndex]?.countedAtClose !== undefined);
    if (namedDebts.get(refund.stripeRefundId) !== row.id && paysHereNow) left -= cents;
  });
  return Math.max(0, left);
}

/** What moves a debt off its slice, and what pays it. */
type DebtLinks = {
  rows: readonly Row[];
  /** The refunds that count now. */
  counts: ReadonlySet<string>;
  /** A mark by one of these says nothing of what paid the debt: the one that failed, or one marked after a bank transfer had paid it (`markedSincePaidByBank`). */
  setAside: ReadonlySet<string>;
  /** The rows an Undo or a part close moved debt to (`cardRefundCarriedTo`), and what closed each row as paid by bank. Left out where the caller has asked those first. */
  carriedTo?: ReadonlyMap<string, readonly Row[]>;
  bankCloses?: BankCloses;
};

/** When a bank transfer closed each row "Paid another way", and what it paid, by row. */
type BankCloses = ReadonlyMap<string, { closedAt: Date; paidCents: number }>;

/**
 * The refunds marked on a row only after a bank transfer had closed it (`markOwnRefundsOnMovedDebts`), so that officers see the member paid twice.
 * That mark does not say what paid the debt: the bank did. Told by when the app first recorded the refund; or, for one it had recorded
 * before that close, by the bank having paid more than the slices no refund pays come to, which it could only do for a slice not marked yet.
 */
function markedSincePaidByBank(payment: Payment, bankCloses: BankCloses, counts: ReadonlySet<string>): Set<string> {
  const recordedAt = new Map(payment.refunds.map((refund) => [refund.stripeRefundId, refund.createdAt]));
  return new Set(
    payment.recoveryOperations.flatMap((row) => {
      const close = bankCloses.get(row.id);
      if (!close) return [];
      const slices = parseRefundAllocationPlan(row.allocationPlan) ?? [];
      const late = (id: string) => recordedAfterClose(row, recordedAt.get(id) ?? null);
      // A slice marked with a refund recorded since the close was not paid at it: the bank paid that one, and no other mark is in doubt for it.
      const paidMore = close.paidCents > slices.reduce((cents, slice) => cents + (slice.owedAgain || (slice.madeRefundId && counts.has(slice.madeRefundId) && !late(slice.madeRefundId)) ? 0 : slice.amountCents), 0);
      return madeRefundIdsOfPlan(slices).filter((id) => paidMore || late(id));
    }),
  );
}

/**
 * Where one slice's debt is now, once everything that moved it is followed. `refund`: marked with a refund that counts. `failed`: marked
 * with one that does not, and no row raised for it. `bank`: closed as paid by bank. `lost`: its links are gone, or come back on themselves.
 */
type DebtEnd = FitSlice & {
  /** On another row than the slice it was asked of. */
  moved: boolean;
} & ({ by: "refund" | "failed"; refundId: string } | { by: "bank"; closedAt: Date } | { by: "lost"; refundId?: string } | { by: "unmarked" });

/**
 * THE ONE WALK (`INV-SSOT`) FROM A DEBT TO WHERE IT STANDS, for the failure that asks who still pays it and the send that asks whether
 * it is already covered: an undone match to its new row, a mark by a failed refund to the row raised for it, a part close to its rest.
 * More than one end only where the debt was split.
 */
function debtEnds(fit: FitSlice, links: DebtLinks, through: readonly string[] = []): DebtEnd[] {
  const { row, slice } = fit;
  const here = { ...fit, moved: through.length > 0 };
  const slicesOn = (raisedBy: "undone-answer" | "part-close") =>
    (links.carriedTo?.get(row.id) ?? []).filter((each) => cardRefundStillOwedSource(each.idempotencyKey)?.kind === raisedBy)
      .flatMap((child) => planSlices(links.rows.find((current) => current.id === child.id) ?? child));
  const follow = (next: readonly FitSlice[]): DebtEnd[] =>
    next.length === 0 || next.some((each) => through.includes(each.row.id)) ? [{ ...here, by: "lost" }] : next.flatMap((each) => debtEnds(each, links, [...through, each.row.id]));

  if (slice?.owedAgain && links.carriedTo) return follow(slicesOn("undone-answer").filter((each) => sameCardDebt(each.slice, slice)));
  const refundId = slice?.madeRefundId === undefined || links.setAside.has(slice.madeRefundId) ? undefined : slice.madeRefundId;
  if (refundId !== undefined) {
    if (links.counts.has(refundId)) return [{ ...here, by: "refund", refundId }];
    const raised = links.rows.find((each) => each.idempotencyKey === buildCardRefundFailedLaterRecoveryKey(refundId));
    if (raised) return through.includes(raised.id) ? [{ ...here, by: "lost", refundId }] : follow(slicesOwingAgain(raised, row, refundId, fit.sliceIndex).flatMap((index) => planSlices(raised)[index] ?? []));
  }
  const closedAt = links.bankCloses?.get(row.id)?.closedAt;
  if (closedAt) {
    // What is left owed keeps its charge (`stillOwedRestSlices`), so a charge with no rest was paid by bank in full.
    const rest = slicesOn("part-close").filter((each) => each.slice.paymentTransactionId === slice?.paymentTransactionId);
    return rest.length > 0 ? follow(rest) : [{ ...here, by: "bank", closedAt }];
  }
  return [refundId !== undefined ? { ...here, by: "failed", refundId } : { ...here, by: "unmarked" }];
}

/** A slice's debt: `paid` by another refund that counts, or owed already on a row of its own; `owed` by nothing here; or the marks do not say. */
type Standing = "paid" | "owed" | "unclear";

/** What `failedRefundDebtStillPaid` answers. */
export type DebtStanding = { stillPaid: "paid" | "unclear" | null; owedOn: string[]; failingToo: string[] };

/**
 * Whether the debt a failed refund was made for is still paid, or owed, without it, where no closed row is marked with that
 * refund and no Undo or part close has moved the debt (`whereMovedDebtIs` answers first).
 *
 * - `"paid"`: every slice it could have been made for is on an open row, which owes what is still owed on it by itself; or
 *   is marked with another refund that counts, or one that failed and is owed by the row raised for it.
 * - `"unclear"`: only the amounts say another refund paid it, or two debts could each have made it and one is not paid: an
 *   officer checks, nothing is sent.
 * - null: nothing else pays it, so its failure is owed.
 *
 * `owedOn`: with `"paid"`, the open rows that debt is on, which owe what is still owed of it. One of them may have been held for
 * a person because this refund counted (`tellOfHeldRows`). `failingToo`: the refunds that had paid it and fail in this delivery,
 * whose own failures owe it.
 */
export function failedRefundDebtStillPaid({
  payment,
  senderIds,
  refund,
  alsoFailing,
}: {
  /** As it stands now, this refund failed. */
  payment: Payment;
  /** The rows whose runner metadata the refund carries exactly. */
  senderIds: readonly string[];
  refund: Debt & { id: string; sliceKey: string | undefined; recordedAt: Date | null };
  /** The other refunds the same delivery reports failed: each marked one is owed by its own decision, not yet made. */
  alsoFailing: ReadonlySet<string>;
}): DebtStanding {
  const answer = (stillPaid: DebtStanding["stillPaid"], owedOn: Iterable<string> = [], failingToo: Iterable<string> = []): DebtStanding => ({ stillPaid, owedOn: [...owedOn], failingToo: [...failingToo] });
  const rows = payment.recoveryOperations;
  const fits = slicesMadeFor(payment, senderIds, refund);
  if (fits.length === 0) return answer(null);

  const now = refundBySlice(payment);
  /** What refunds pay on the closed rows, and what this one pays on each. A superseded charge's row can take several. */
  const closed = new Map(rows.filter((row) => !isOpen(row)).map((row) => [row.id, row]));
  const paidOnClosed = (of: Payment) => {
    let cents = 0;
    const byThis = new Map<string, number>();
    attributeRecordedRefunds(of, (each, operation, _sliceIndex, paid) => {
      if (!closed.has(operation.id)) return;
      cents += paid;
      if (paid > 0 && each.stripeRefundId === refund.id) byThis.set(operation.id, (byThis.get(operation.id) ?? 0) + paid);
    });
    return { cents, byThis };
  };
  // It had counted on a row that closed on it. That debt is owed again, unless a refund that had paid nothing takes its place.
  const was = paidOnClosed(cardRefundPaymentBeforeFailure(payment, refund.id) as Payment);
  const counted = [...was.byThis].filter(([id]) => !recordedAfterClose(closed.get(id)!, refund.recordedAt)).reduce((cents, [, paid]) => cents + paid, 0);
  if (counted > 0) return answer(was.cents - paidOnClosed(payment).cents >= counted ? null : "unclear");

  const counts = new Set(payment.refunds.filter(isCountedCardRefund).map((each) => each.stripeRefundId));
  const owedOn = new Set<string>();
  const failingToo = new Set<string>();
  const standingAt = (end: DebtEnd): Standing => {
    if (end.by === "refund") return "paid";
    if (end.by === "unmarked") {
      if (!isOpen(end.row)) return end.moved || now.has(at(end.row.id, end.sliceIndex)) ? "unclear" : "owed";
      owedOn.add(end.row.id);
      return "paid";
    }
    if (!("refundId" in end) || end.refundId === undefined || !alsoFailing.has(end.refundId)) return "unclear";
    failingToo.add(end.refundId);
    return "paid";
  };
  const standings = new Set(fits.flatMap((fit) => debtEnds(fit, { rows, counts, setAside: new Set([refund.id]) })).map(standingAt));
  if (standings.size > 1 || standings.has("unclear")) return answer("unclear");
  return standings.has("paid") ? answer("paid", owedOn, failingToo) : answer(null);
}

/**
 * An open row's slice, once the refund marked on it, or made for it, has failed (`replanned`): the refund that then pays it by
 * its amount or its note, and when the app first recorded that one. It may already have been used, on a debt that closed on it
 * or by something sized since, which the caller asks (`moneySizedSince`). Null where the slice reads as owed, or where that
 * refund had counted on another open debt and no row owes more for it. `owedInstead`: the open rows that owe the amount in its
 * place, where that refund had counted on another open debt until now.
 */
export function refundTakingFreedSlice(
  payment: Payment,
  { failedRefundId, operationId, sliceIndex, replanned }: { failedRefundId: string; operationId: string; sliceIndex: number; replanned: readonly RefundAllocationSlice[] },
): { stripeRefundId: string; recordedAt: Date; owedInstead: ReturnType<typeof openRowsOwingMore> } | null {
  const recoveryOperations = payment.recoveryOperations.map((row) => (row.id === operationId ? { ...row, allocationPlan: replanned as unknown as Row["allocationPlan"] } : row));
  const after = { ...payment, recoveryOperations };
  const takes = refundBySlice(after).get(at(operationId, sliceIndex));
  const refund = payment.refunds.find((each) => each.stripeRefundId === takes);
  if (takes === undefined || !refund) return null;
  let paidOther = false;
  const before = cardRefundPaymentBeforeFailure(payment, failedRefundId);
  attributeRecordedRefunds(before, (each, operation, index) => {
    if (each.stripeRefundId === takes && isOpen(operation) && at(operation.id, index) !== at(operationId, sliceIndex)) paidOther = true;
  });
  const owedInstead = openRowsOwingMore(before, after);
  return paidOther && owedInstead.length === 0 ? null : { stripeRefundId: takes, recordedAt: refund.createdAt, owedInstead };
}

/**
 * Whether a refund of this charge and amount that still counts, made since one of these rows was raised, pays nothing the
 * app knows of. It may have paid the failed refund's debt, or have been for something else, so an officer checks. One an
 * officer said paid none of the debts here is not one of them. It can have paid this debt in two ways:
 *
 * - An officer made it in the dashboard after the failed one, having seen that one fail, or heard the member had no money.
 * - The debt closed on the app's own refund (`ours`), whose reply had been lost, and the officer had refunded it first. A row
 *   its door closed in the request that raised it (no `attempts`) lost no reply, so an equal refund made before is another
 *   door's. Where a dashboard refund failed, the runner finds the app's own in Stripe's list before it sends, and names it for
 *   the officer (`earlierKeyRefundsToHold`).
 */
export function equalRefundPaysNothingKnown(
  payment: Payment,
  { rowIds, debt, failedRefundId, ours, alsoFailing }: { rowIds: readonly string[]; debt: Debt; failedRefundId: string; ours: boolean; alsoFailing: ReadonlySet<string> },
): boolean {
  const failed = payment.refunds.find((each) => each.stripeRefundId === failedRefundId);
  const madeAfterFailed = (refund: Payment["refunds"][number]) => failed !== undefined && stripeMadeAt(refund) > stripeMadeAt(failed);
  const raised = payment.recoveryOperations.filter((row) => rowIds.includes(row.id));
  const placed = new Set([...refundBySlice(payment).values(), ...refundsPlacedByMarkOnly(payment.dashboardRefundAnswers ?? []), ...alsoFailing]);
  return payment.refunds.some(
    (refund) =>
      isCountedCardRefund(refund) &&
      !placed.has(refund.stripeRefundId) &&
      sameCardDebt(refund, debt) &&
      raised.some((row) => madeSinceRaised(row, refund) && (madeAfterFailed(refund) || (ours && row.attempts > 0))),
  );
}

/** Whether one of these rows was raised for the same debt, by its charge and amount: another refund that paid it failed first. */
export function raisedForSameDebt(rows: readonly Row[], raisedIds: readonly string[], debt: Debt): boolean {
  return rows.some((row) => raisedIds.includes(row.id) && (parseRefundAllocationPlan(row.allocationPlan) ?? []).some((slice) => sameCardDebt(slice, debt)));
}

/**
 * #5535: every row raised because a refund of one of these rows failed
 * (`madeByOperationId`), and every row raised for one of those in turn. One debt
 * can have two refunds in Stripe - the app's own, whose reply was lost, and a
 * dashboard refund that answered it. When the second fails, its debt moves to a
 * row of its own, and an officer may pay THAT row by bank before the first fails
 * too. The close is then on the raised row, not on the row that made the refund.
 * Where an Undo moved a maker's own debt is `movedDebt`'s to say, slice by slice:
 * a row an Undo raised names its maker too, but only for the version before this
 * one, and following it would hold another part of that maker's refund that fails.
 * No Undo moves a debt off a raised row: a failed-later row refuses it (`closedMatchUndo`).
 */
export function rowsRaisedFor(rows: ReadonlyArray<Row>, makerIds: ReadonlyArray<string | null>): string[] {
  const makers = new Set(makerIds);
  const raised = new Set<string>();
  for (let before = -1; before !== raised.size; ) {
    before = raised.size;
    for (const row of rows) {
      if (cardRefundStillOwedSource(row.idempotencyKey)?.kind === "undone-answer") continue;
      const madeBy = (parseRefundAllocationPlan(row.allocationPlan) ?? []).flatMap((slice) => slice.madeByOperationId ?? []);
      if (madeBy.some((id) => makers.has(id) || raised.has(id))) raised.add(row.id);
    }
  }
  return [...raised];
}

/** The refunds that fall on a row, and the cents of each it could take. `unexplained`: those of them made by hand that nobody can match to a debt. */
export interface RefundsBeyondDebts {
  cents: ReadonlyMap<string, number>;
  unexplained: ReadonlySet<string>;
}

/**
 * ALP-1129 (`INV-PAY-186`): A PAYMENT'S CARD REFUND DEBTS TAKEN TOGETHER. The refunds that hold this row before the app sends it by
 * itself: they have really gone out, they come to more than the debts they were for still needed, and the money left over falls on
 * this row. None where it is still owed. The caller reads the payment under its row lock, after recording what Stripe lists.
 *
 * WHICH REFUNDS. One Stripe lists now, that counts, that no slice is marked with but one a bank transfer had already paid
 * (`markedSincePaidByBank`), that no officer said paid none of the debts, and that the owed figure places on nothing, on this row, or on a
 * row closed by bank before it was recorded. One placed on another open row
 * is that row's to be held on, by this same rule when it runs, unless that row may be being sent now (`isRowBeingWorked`).
 *
 * WHAT IS LEFT OVER. Each was made for the debt that names it (`ownRefundIds`), or the slices the app's own could have been made for,
 * or, from the Stripe dashboard, every debt of its charge and amount raised by then. Where one of those is unpaid it takes its own
 * cents first, once between all the refunds. One an officer said repaid a debt was made for that one, whatever its charge and amount, less
 * what its marks have used (ALP-1203). One of the app's own that fits no debt, by charge and exact amount, is some other door's. One a full cancellation had already counted is
 * in that cancellation's figures (`keptNothingAt`).
 *
 * WHAT NOBODY CAN EXPLAIN (ALP-1242; owner, 27 and 28 Dec 2026, #5535). One made by hand in Stripe that fits no debt, that the owed figure
 * counts toward nothing and that no officer has answered for is left over in full, until an officer says what it was for. Not one Stripe
 * made before the release that asks (`unexplainedSinceSeconds`), nor, for a cancellation's own refund, or a row raised because Stripe failed
 * that refund, one recorded before the booking was cancelled (`cancelledAt`).
 *
 * WHOSE IT IS, so that this rule puts no cent of a refund on two rows (the #5535 hold can name it as well). First a row already held on it (`refundsToCheckIn`): what that row still owes, or,
 * once an officer closed it as paid by bank, what the club kept or the close left out, which the refund paid. Then this row's, the first to ask since. It is
 * never left for another row: that one may be sent by a door, or be given up on, without asking. A debt part covered is held whole.
 *
 * Returns the cents of each such refund this row could take, and which of them nobody can explain: the runner holds on any, and an officer's
 * answer settles the row by them (`card-refund-answer-settlement.ts`).
 */
export function refundsBeyondDebtsOn({
  payment,
  operationId,
  plan,
  listed,
  carriedTo,
  bankCloses,
  keptAtClose,
  unsentOnLedger,
  keptNothingAt,
  cancelledAt,
  unexplainedSinceSeconds,
}: {
  payment: Payment;
  operationId: string;
  /** The plan the caller is about to send; null for a row that stores none. */
  plan: readonly RefundAllocationSlice[] | null;
  /** Every refund Stripe lists on the payment's charges, by id. */
  listed: ReadonlyMap<string, { metadata: Record<string, string> | null }>;
  carriedTo: ReadonlyMap<string, readonly Row[]>;
  bankCloses: BankCloses;
  /** What the club kept of each row an officer closed as paid in part, by row. */
  keptAtClose: ReadonlyMap<string, number>;
  /** What the runner would send now for each row it sizes on its charge's ledger (`isSizedOnLedger`), by row. */
  unsentOnLedger: ReadonlyMap<string, number>;
  /** When the booking was cancelled with its policy keeping nothing; null for any other cancellation, or none. */
  keptNothingAt: Date | null;
  /** When the booking was last cancelled, whatever its policy kept; null where it was not. */
  cancelledAt: Date | null;
  /** The first second a refund nobody can explain counts from (`cardRefundUnexplainedCutoffSeconds`). */
  unexplainedSinceSeconds: number;
}): RefundsBeyondDebts {
  // Every slice is made, or its charge has nothing left to refund: nothing is sent, so there is nothing to hold.
  if (plan ? !plan.some(isUnmadeSlice) : unsentOnLedger.get(operationId) === 0) return { cents: new Map(), unexplained: new Set() };
  const rows = payment.recoveryOperations.map((row) => (row.id === operationId && plan ? { ...row, allocationPlan: plan as unknown as Row["allocationPlan"] } : row));
  const now = { ...payment, recoveryOperations: rows };
  const counted = new Map(payment.refunds.filter(isCountedCardRefund).map((refund) => [refund.stripeRefundId, refund]));
  const filledBy = new Map<string, string>();
  const placedOn = new Map<string, string>();
  /** What each refund is counted for on a row that keeps no plan: it came off what that row still had to pay, whoever names it, unless a bank payment had paid the row before the refund was recorded. */
  const onPlanless = new Map<string, Map<string, number>>();
  const planless = new Map(rows.filter((row) => parseRefundAllocationPlan(row.allocationPlan) === null).map((row) => [row.id, row]));
  const { operations } = attributeRecordedRefunds(now, (refund, operation, sliceIndex, cents) => {
    if (cents <= 0) return;
    filledBy.set(at(operation.id, sliceIndex), refund.stripeRefundId);
    if (!placedOn.has(refund.stripeRefundId)) placedOn.set(refund.stripeRefundId, operation.id);
    const row = planless.get(operation.id);
    if (row && !(bankCloses.has(row.id) && recordedAfterClose(row, refund.createdAt))) onPlanless.set(refund.stripeRefundId, new Map(onPlanless.get(refund.stripeRefundId)).set(operation.id, cents));
  });
  const marked = refundIdsMarkedOnRows(rows);
  const paidNone = new Set(payment.dashboardRefundAnswers.filter(answeredPaidNone).map((each) => each.stripeRefundId));
  const namedDebts = debtsNamedByAnswers(payment.dashboardRefundAnswers);
  const counts = new Set(counted.keys());
  const links: DebtLinks = { rows, counts, setAside: markedSincePaidByBank(now, bankCloses, counts), carriedTo, bankCloses };

  const madeFor = (refund: Payment["refunds"][number]): FitSlice[] => {
    const debt = { paymentTransactionId: refund.paymentTransactionId ?? "", amountCents: refund.amountCents };
    const same = rows.flatMap(planSlices).filter(({ slice }) => sameCardDebt(slice, debt));
    const own = same.filter(({ slice }) => slice.ownRefundIds?.includes(refund.stripeRefundId));
    if (own.length > 0) return own;
    const metadata = listed.get(refund.stripeRefundId)?.metadata ?? null;
    if (madeOutsideApp({ metadata })) {
      return same.filter(({ row, slice }) => madeSinceSliceOwed(row.createdAt, slice.owedSince ? new Date(slice.owedSince) : undefined, refund));
    }
    const senderIds = rows.filter((row) => carriesCardRefundOperationMetadata(row, metadata)).map((row) => row.id);
    // A superseded intent's row keeps no plan: whatever its charge gave back is its own progress, sized by its ledger.
    return slicesMadeFor(now, senderIds, { ...debt, id: refund.stripeRefundId, sliceKey: metadata?.[REFUND_SLICE_KEY_METADATA] }).filter(({ slice }) => slice !== null);
  };
  /** When a debt was paid without this refund, or that nobody can tell; null while it is unpaid. */
  const paidAt = (end: DebtEnd, refundId: string): Date | "unknown" | null => {
    if (end.by === "refund") return counted.get(end.refundId)?.createdAt ?? "unknown";
    if (end.by === "bank") return end.closedAt;
    if (end.by === "lost") return "unknown";
    const by = end.row.id === operationId ? undefined : filledBy.get(at(end.row.id, end.sliceIndex));
    return by === undefined || by === refundId ? null : (counted.get(by)?.createdAt ?? "unknown");
  };

  // A cancellation's own refund was decided with every refund recorded by then in view: its row, or one owing it again since Stripe failed it.
  const cancelRows = rows.filter((row) => isBookingCancelCardRefundRecoveryKey(row.bookingId, row.idempotencyKey)).map((row) => row.id);
  const decidedBy = cancelledAt !== null && [...cancelRows, ...rowsRaisedFor(rows, cancelRows)].includes(operationId) ? cancelledAt : null;
  const nobodyCanExplain = (refund: Payment["refunds"][number]) =>
    madeOutsideApp({ metadata: listed.get(refund.stripeRefundId)?.metadata ?? null }) && !namedDebts.has(refund.stripeRefundId) &&
    madeSinceUnexplainedCutoff(refund, unexplainedSinceSeconds) && !(decidedBy !== null && refund.createdAt < decidedBy);

  /** What each unpaid slice still has room for, shared by every refund that could have been made for it. */
  const room = new Map<string, number>();
  const spare = new Map<string, number>();
  const withNoReason = new Set<string>();
  const kept = new Map(keptAtClose);
  const unexplained = new Map<string, number>();
  const unexplainedOn = (row: Row) => unexplained.get(row.id) ?? centsClosedUnexplained(now, row, { carriedTo, bankCloses, keptAtClose });
  const inOrder = [...counted.values()].sort(compareRecordedCardRefunds);
  /**
   * Refunds made by hand on a replaced card payment's charge that its refund has already taken off what it sends, or sent: the charge had that
   * much less to give back. Each is accounted for there, whatever an officer would say it was for, so it holds neither that row nor another.
   * Read first, off the same cents as a refund an officer names for the row (`unexplained`): what these paid of it, that one did not.
   */
  const takenOnCharge = new Set<string>();
  const takenWhileOpen = new Map<string, number>();
  const takenOn = (row: Row) => (isOpen(row) ? takenWhileOpen.get(row.id) ?? row.amountCents - (unsentOnLedger.get(row.id) ?? refundSliceCents(parseRefundAllocationPlan(row.allocationPlan) ?? [])) : unexplainedOn(row));
  for (const { stripeRefundId: id, paymentTransactionId, amountCents } of inOrder) {
    if (!listed.has(id) || marked.has(id) || placedOn.has(id) || paidNone.has(id) || namedDebts.has(id) || !madeOutsideApp({ metadata: listed.get(id)?.metadata ?? null })) continue;
    if (madeFor(counted.get(id)!).length > 0) continue;
    const took = rows.find((row) => row.type === SUPERSEDED_REFUND_OPERATION_TYPE && row.paymentTransactionId === paymentTransactionId && takenOn(row) >= amountCents);
    if (!took) continue;
    takenOnCharge.add(id);
    (isOpen(took) ? takenWhileOpen : unexplained).set(took.id, takenOn(took) - amountCents);
  }
  /** What a refund an officer named a debt for pays of this row, where that debt is on it. */
  const onThisRow = new Map<string, number>();
  for (const refund of inOrder) {
    const id = refund.stripeRefundId;
    // Marked on a row a bank transfer had already paid, it paid that debt a second time, whoever named it.
    const debtId = links.setAside.has(id) ? undefined : namedDebts.get(id);
    const named = rows.find((row) => row.id === debtId);
    if (!listed.has(id) || (named === undefined && marked.has(id) && !links.setAside.has(id)) || paidNone.has(id)) continue;
    const on = rows.find((row) => row.id === placedOn.get(id));
    const paidLate = on && bankCloses.has(on.id) && (links.setAside.has(id) || recordedAfterClose(on, refund.createdAt));
    if (!named && on && on.id !== operationId && !paidLate && !isRowBeingWorked(on)) continue;
    const ends = (named ? planSlices(named) : madeFor(refund)).flatMap((fit) => debtEnds(fit, links)).map((end) => ({ end, paid: paidAt(end, id) }));
    if (!named && ends.length === 0) {
      // Counted toward a row by its charge alone, it is that row's progress.
      if ((on && !paidLate) || takenOnCharge.has(id) || !nobodyCanExplain(refund)) continue;
      withNoReason.add(id);
    }
    // What a bank close counted it as paying it did pay there, and the bank did not.
    let left = named ? centsLeftFor(rows, named, refund) : refund.amountCents;
    if (named && (bankCloses.has(named.id) || (!isOpen(named) && parseRefundAllocationPlan(named.allocationPlan) === null))) {
      unexplained.set(named.id, unexplainedOn(named));
      for (const holds of [unexplained, kept]) {
        const takes = Math.min(left, holds.get(named.id) ?? 0);
        holds.set(named.id, (holds.get(named.id) ?? 0) - takes);
        left -= takes;
      }
    } else if (named && isOpen(named) && parseRefundAllocationPlan(named.allocationPlan) === null) {
      // A superseded intent's row keeps no plan: it is one debt of its whole amount.
      const has = room.get(at(named.id, 0)) ?? named.amountCents;
      const takes = Math.min(left, has);
      room.set(at(named.id, 0), has - takes);
      left -= takes;
    }
    for (const [spot, cents] of new Map(ends.flatMap(({ end, paid }) => (paid === null && end.slice ? [[at(end.row.id, end.sliceIndex), end.slice.amountCents] as const] : [])))) {
      const has = room.get(spot) ?? cents;
      const takes = Math.min(left, has);
      room.set(spot, has - takes);
      left -= takes;
      if (named && takes > 0 && ends.some(({ end }) => end.row.id === operationId && at(end.row.id, end.sliceIndex) === spot)) onThisRow.set(id, (onThisRow.get(id) ?? 0) + takes);
    }
    // After the debt it was named for has had its own.
    if (named) for (const [rowId, cents] of onPlanless.get(id) ?? []) if (rowId !== named.id) left -= cents;
    if (left <= 0) continue;
    const countedByCancellation = keptNothingAt !== null && refund.createdAt < keptNothingAt && (!named || !isOpen(named)) && ends.every(({ paid }) => paid instanceof Date && paid < keptNothingAt);
    if (!countedByCancellation) spare.set(id, left);
  }

  for (const { operation, slices } of [...operations].reverse()) {
    const row = rows.find((each) => each.id === operation.id)!;
    if (row.id === operationId) continue;
    const unsent = slices.map((slice, sliceIndex) =>
      Math.min(isUnmadeSlice(slice) ? unsentSliceCents(slice) : 0, room.get(at(row.id, sliceIndex)) ?? slice.amountCents, unsentOnLedger.get(row.id) ?? slice.amountCents));
    // The bank may have paid less with nothing kept: what a refund took from what the payment still held, the close was never asked for.
    let cents = isOpen(row) ? unsent.reduce((sum, each) => sum + each, 0) : (kept.get(row.id) ?? 0) + (bankCloses.has(row.id) ? unexplainedOn(row) : 0);
    for (const id of refundsToCheckIn(row.lastError)) {
      const takes = Math.min(cents, spare.get(id) ?? 0);
      cents -= takes;
      if (takes > 0) spare.set(id, spare.get(id)! - takes);
    }
  }
  const falls = new Map(onThisRow);
  for (const [id, cents] of spare) if (cents > 0) falls.set(id, (falls.get(id) ?? 0) + cents);
  return { cents: falls, unexplained: new Set([...falls.keys()].filter((id) => withNoReason.has(id))) };
}

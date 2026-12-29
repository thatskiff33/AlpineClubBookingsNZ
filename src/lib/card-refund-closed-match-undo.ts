/**
 * #5535 (owner decision of 24 Dec 2026, `INV-PAY-176`): UNDOING A DASHBOARD REFUND'S MATCH AFTER ITS CARD REFUND CLOSED.
 *
 * The closed row stays closed. The slice the refund paid gives up its mark and says its debt moved (`owedAgain`), and
 * that debt is raised again on a row of its own, born dead (`buildCardRefundOwedAfterUndoRecoveryKey`), so nothing is
 * sent. `closedMatchUndo` is the one reading of whether that can be done and what it writes (`INV-SSOT`).
 * `openMatchUndoRefusal` and `paysNoneRefusal` are the same for a match, or an answer, on a card refund still open.
 * `dashboardMatchUndoStanding` is what the list and the email say of any match, its card refund open or closed. Pure.
 */
import { refundPlanWithoutMark } from "@/lib/card-refund-dashboard-answer-release";
import { restByItsRow } from "@/lib/card-refund-answer-undo";
import { carriedDebtOf, deadCardRefundRowKind, deadCardRefundStillOwed, deadCardRefundToSettle, failedLaterRefusal, type DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { planWithoutRefund, slicesPaidBy } from "@/lib/card-refund-part-repaid";
import { buildCardRefundOwedAfterUndoRecoveryKey } from "@/lib/card-refund-still-owed-keys";
import { getRemainingRefundableCents } from "@/lib/booking-payment-state";
import { attributeRecordedRefunds, isCountedCardRefund, isOpenCardRefundOperationStatus, isOwedCardRefundOperation, openRowsOwingMore, operationWindowTakes, parseRefundAllocationPlan, recordedAfterClose } from "@/lib/open-card-refund-owed";
import type { ClubFormat } from "@/lib/club-format";
import { getNetCollectedCashParts, refundsOwedOfCashParts } from "@/lib/payment-net-collected";
import { ALSO_PAID_TWICE_NOTE } from "@/lib/dashboard-refund-match-note";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { refundSliceCents } from "@/lib/refund-allocation-plan";
import { sameCardDebt } from "@/lib/refund-slice-evidence";

export const CLOSED_MATCH_NOT_UNDOABLE =
  "This card refund has closed, and it is not one the app can owe to the member again.";
export const MATCH_NOTHING_LEFT =
  "Everything this payment took has already gone back to the member, so no more can be owed from it.";
export const MATCH_TOO_LITTLE_LEFT =
  "This payment has too little left to owe this amount as well as its other refunds, so the app cannot owe it to the member again.";
/** A refund Stripe failed later stops the app closing any other card refund on the payment (`failedLaterRefusal`). */
export const CLOSED_MATCH_NOT_CLOSABLE_AGAIN =
  "A refund that Stripe failed later is on this payment, so the app could not let you close the debt again.";

export function closedMatchPaidByAnother({ stripeRefundId, countedLate }: Pick<MatchedDebtPaidBy, "stripeRefundId" | "countedLate">): string {
  return `Stripe refund ${stripeRefundId}, for the same amount on the same card payment, looks to have paid this card refund too, so the app will not owe it again. One refund can pay only one card refund: if another match names it too, count it for one of them.${countedLate ? ` ${ALSO_PAID_TWICE_NOTE} If it paid this one, mark the row on that list Resolved and say so in the note.` : ""}`;
}

/**
 * Why no officer could ever close this row on the payment as paid another way, or null: the rule the close itself runs. A bank payment that
 * only waits for a Stripe refund's answer is no reason: once that is given, the row can be closed.
 */
function notClosableAgain(payment: DeadCardRefundPayment, row: DeadCardRefundPayment["recoveryOperations"][number]): string | null {
  return failedLaterRefusal(payment, row, deadCardRefundStillOwed(payment, row.id), []) === null ? null : CLOSED_MATCH_NOT_CLOSABLE_AGAIN;
}

/** As `notClosableAgain`, of the other rows that owe the money instead of the match's own. */
function notClosableElsewhere(payment: DeadCardRefundPayment, paidBy: MatchedDebtPaidBy): string | null {
  const rows = payment.recoveryOperations.filter((row) => paidBy.owedElsewhere.some(({ operationId }) => operationId === row.id));
  return rows.map((row) => notClosableAgain(payment, row)).find((refusal) => refusal !== null) ?? null;
}

/** What a payment owes back, by the figures' own reading of its rows. */
function owes(payment: DeadCardRefundPayment): number {
  return refundsOwedOfCashParts(getNetCollectedCashParts(payment));
}

type LiveAnswer = DeadCardRefundPayment["dashboardRefundAnswers"][number];

/** The payment with this answer in place of any it holds for the same refund. */
function withAnswer(payment: DeadCardRefundPayment, answer: LiveAnswer): DeadCardRefundPayment {
  return { ...payment, dashboardRefundAnswers: [...payment.dashboardRefundAnswers.filter(({ stripeRefundId }) => stripeRefundId !== answer.stripeRefundId), answer] };
}

/** The payment with these rows, and the open question an Undo leaves in place of the match. */
function onceUndone(
  payment: DeadCardRefundPayment,
  stripeRefundId: string,
  recoveryOperations: DeadCardRefundPayment["recoveryOperations"],
): DeadCardRefundPayment {
  return withAnswer({ ...payment, recoveryOperations }, { stripeRefundId, answered: false, source: "undo", paymentRecoveryOperationId: null, sliceIndex: null });
}

/** The payment's rows with one row's plan replaced; null is a row that stores none. */
function withPlan(payment: DeadCardRefundPayment, operationId: string, plan: readonly RefundAllocationSlice[] | null): DeadCardRefundPayment["recoveryOperations"] {
  return payment.recoveryOperations.map((row) => (row.id === operationId ? { ...row, allocationPlan: plan as unknown as typeof row.allocationPlan } : row));
}

/** Another refund that paid a match's debt, as marked in place of the match, and what the payment's other debts then owe. */
export interface MatchedDebtPaidBy {
  stripeRefundId: string;
  /** What its slice carries once the match is off it: that refund's mark, and any other refund of ours still noted there. */
  mark: Pick<RefundAllocationSlice, "madeRefundId" | "ownRefundIds">;
  /** The open rows that owe more then, this one's other slices among them: by amount alone, that refund had counted on them. */
  owedElsewhere: Array<{ operationId: string; cents: number }>;
  /** By amount alone it counted on another row, closed before the refund was recorded: one paid by bank reads as paid back twice. */
  countedLate: boolean;
}

export const owedElsewhereCents = (paid: Pick<MatchedDebtPaidBy, "owedElsewhere">) => paid.owedElsewhere.reduce((sum, { cents }) => sum + cents, 0);

const plannedSlices = (row: DeadCardRefundPayment["recoveryOperations"][number]) => parseRefundAllocationPlan(row.allocationPlan) ?? [];

/**
 * The refund that also paid the match's debt, or null: one for the same amount on the same charge that Stripe made while a
 * row that held the debt was open (`operationWindowTakes`), such as the app's own request whose reply was lost. That row is
 * the matched one, or one an earlier Undo moved the debt off (`cameOff`, its slice saying so). One already placed on
 * another debt while the match stands paid that debt, so it is not it. Nor is one the app has a question on: an officer
 * has yet to say what that one paid, and the row that owes the debt is where they say it.
 *
 * A refund the slice notes as ours (`ownRefundIds`) comes first, though the amounts alone may have counted it on another
 * open debt: it was sent for this one, so that one is owed instead (`owedElsewhere`). One counted nowhere is taken before
 * it. One that a row had counted when it closed has been spent there; one recorded only after a row closed settled nothing
 * there, so it counts as placed nowhere, whatever row its amount fits, unless a mark says it paid that row. `ownOnly` stops at the noted ones, for a caller no
 * officer is watching: nothing else here shows that the app, not the treasurer, made a refund. `owed` is the debt where the
 * refund paid part of a slice, or several (`INV-PAY-190`): each is asked about by itself.
 */
export function matchedDebtAlsoPaidBy(payment: DeadCardRefundPayment, match: { operationId: string; stripeRefundId: string; ownOnly?: boolean; owed?: RefundAllocationSlice }, cameOff: readonly string[]): MatchedDebtPaidBy | null {
  const matched = payment.recoveryOperations.find((row) => row.id === match.operationId);
  const debt = match.owed ?? (matched && plannedSlices(matched).find((slice) => slice.madeRefundId === match.stripeRefundId));
  if (!matched || !debt || !isOwedCardRefundOperation(matched)) return null; // a whole-group refund is several bookings' debt
  const sameDebt = (each: { paymentTransactionId: string | null; amountCents: number }) => sameCardDebt(each, debt);
  const answered = new Set(payment.dashboardRefundAnswers.map((answer) => answer.stripeRefundId));
  const free = (refund: DeadCardRefundPayment["refunds"][number]) => isCountedCardRefund(refund) && sameDebt(refund) && !answered.has(refund.stripeRefundId);
  const marked = new Set(payment.recoveryOperations.flatMap((row) => plannedSlices(row).flatMap((slice) => slice.madeRefundId ?? [])));
  const counted = new Set<string>();
  const spent = new Set<string>();
  const late = new Set<string>();
  attributeRecordedRefunds(payment, (refund, operation) => {
    const closed = !isOpenCardRefundOperationStatus(operation.status);
    if (closed && recordedAfterClose(operation, refund.createdAt)) {
      late.add(refund.stripeRefundId); // that row was settled without it, so it is free to have paid this debt
      return;
    }
    counted.add(refund.stripeRefundId);
    if (closed) spent.add(refund.stripeRefundId);
  });
  const paidBy = (stripeRefundId: string, mark: MatchedDebtPaidBy["mark"]): MatchedDebtPaidBy => {
    const rows = withPlan(payment, matched.id, plannedSlices(matched).map((slice) => (slice.madeRefundId === match.stripeRefundId ? { ...slice, ...mark } : slice)));
    return { stripeRefundId, mark, owedElsewhere: openRowsOwingMore(payment, onceUndone(payment, match.stripeRefundId, rows)), countedLate: late.has(stripeRefundId) };
  };
  const notes = debt.ownRefundIds ?? [];
  const own = payment.refunds.filter((refund) => notes.includes(refund.stripeRefundId) && free(refund) && !marked.has(refund.stripeRefundId) && !spent.has(refund.stripeRefundId));
  const noted = own.find((refund) => !counted.has(refund.stripeRefundId)) ?? own[0];
  if (noted) {
    const stillNoted = own.flatMap((refund) => (refund === noted ? [] : refund.stripeRefundId));
    const mark = { madeRefundId: noted.stripeRefundId, ...(stillNoted.length > 0 ? { ownRefundIds: stillNoted } : {}) };
    return paidBy(noted.stripeRefundId, mark);
  }
  if (match.ownOnly) return null;
  const heldIt = payment.recoveryOperations.filter((row) => row === matched || (cameOff.includes(row.id) && plannedSlices(row).some((slice) => slice.owedAgain && sameDebt(slice))));
  const other = payment.refunds.find((refund) => free(refund) && !marked.has(refund.stripeRefundId) && !counted.has(refund.stripeRefundId) && heldIt.some((row) => operationWindowTakes(row, refund)));
  return other ? paidBy(other.stripeRefundId, { madeRefundId: other.stripeRefundId }) : null;
}

/**
 * Why the payment cannot owe the refund's amount again, or null: with its rows as an Undo leaves them and the open
 * question it leaves in place of the match, what the payment owes back must rise by exactly `amountCents`. So must what
 * it holds after `reservedCents`, a late charge's refund on its way back that no row here says (`UndoReading`).
 */
function shortfallOnceUndone(
  payment: DeadCardRefundPayment,
  stripeRefundId: string,
  amountCents: number,
  recoveryOperations: DeadCardRefundPayment["recoveryOperations"],
  reservedCents: number,
): string | null {
  const undone = onceUndone(payment, stripeRefundId, recoveryOperations);
  const heldCents = getRemainingRefundableCents(payment);
  if (owes(undone) - owes(payment) === amountCents && owes(undone) + reservedCents <= heldCents) return null;
  return tooLittleHeld(payment);
}

function tooLittleHeld(payment: DeadCardRefundPayment): string {
  return getRemainingRefundableCents(payment) === 0 ? MATCH_NOTHING_LEFT : MATCH_TOO_LITTLE_LEFT;
}

/**
 * Whether an answer would leave an open debt on no screen. A payment that holds nothing for a debt has it read $0.00, and
 * the list of card refunds Stripe gave up on keeps such a row only while a later refund counts on it
 * (`deadCardRefundToSettle`): take that refund away, and no officer can find the debt or close it. Of the row, not the
 * payment's total: a debt that still reads anything stays listed, however little that total moves. `undoneId`, the row
 * whose match goes, must be left with something to settle; any other row, only what it had.
 */
function openDebtLeavesTheList(before: DeadCardRefundPayment, after: DeadCardRefundPayment, undoneId?: string): boolean {
  return after.recoveryOperations.some((row) =>
    isOpenCardRefundOperationStatus(row.status) && deadCardRefundRowKind(row) === "charge-backed" &&
    deadCardRefundToSettle(after, row.id) === null && (row.id === undoneId || deadCardRefundToSettle(before, row.id) !== null));
}

/**
 * Whether the refund that also paid the match's debt can only be named, not marked here. Taken off a row closed without it,
 * it leaves that row to the next refund of the amount, which had counted on an open debt: that debt would read as owed though
 * it was paid.
 */
const marksAnotherDebtOwed = (paidBy: MatchedDebtPaidBy) => paidBy.countedLate && paidBy.owedElsewhere.length > 0;

/** Why a match on an open card refund can't be undone, `plan` being what its row would then hold, marked by `paidBy` if any; or null. */
export function openMatchUndoRefusal(payment: DeadCardRefundPayment, match: { operationId: string; stripeRefundId: string }, plan: readonly RefundAllocationSlice[] | null, paidBy: MatchedDebtPaidBy | null): string | null {
  if (paidBy !== null && marksAnotherDebtOwed(paidBy)) return closedMatchPaidByAnother(paidBy);
  const undone = onceUndone(payment, match.stripeRefundId, withPlan(payment, match.operationId, plan));
  return openDebtLeavesTheList(payment, undone, match.operationId) ? tooLittleHeld(payment) : null;
}

/** Why a refund can't be recorded as paying none of the debts, or null: the debt it counts on by its amount is lost the same way. */
export function paysNoneRefusal(payment: DeadCardRefundPayment, stripeRefundId: string): string | null {
  const answered = withAnswer(payment, { stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: null, sliceIndex: null });
  return openDebtLeavesTheList(payment, answered) ? tooLittleHeld(payment) : null;
}

/** Whether the refund paid one slice of the row exactly as it was sent, which only its mark says. An answer that cut one, or paid several, is folded back instead. */
export const paidOneWholeSlice = (allocationPlan: unknown, stripeRefundId: string): boolean => {
  const paid = slicesPaidBy(allocationPlan, stripeRefundId);
  return paid.length === 1 && !paid[0]!.slice.cutFrom;
};

/**
 * A closed row's slices once a refund that cut one, or paid several, is taken off it: each is owed again whole, as it was first asked
 * for. Null where the cents owed again are not the cents that refund paid: the row closed with the rest never sent. A rest that was sent
 * is refused before this (`restByItsRow`).
 */
function closedCutFolded(operation: DeadCardRefundPayment["recoveryOperations"][number], stripeRefundId: string): { closed: RefundAllocationSlice[]; owed: RefundAllocationSlice[] } | null {
  const paid = slicesPaidBy(operation.allocationPlan, stripeRefundId);
  const { plan, owed } = planWithoutRefund(operation, stripeRefundId);
  if (paid.length === 0 || refundSliceCents(owed) !== refundSliceCents(paid.map(({ slice }) => slice))) return null;
  // A row that stored no plan keeps the request it stood for: a refund made under it is still found.
  const bare = plan === null ? { cutFrom: paid[0]!.slice.cutFrom!.slice(0, 1) } : {};
  return { closed: (plan ?? owed).map((slice) => (owed.includes(slice) ? { ...slice, ...bare, owedAgain: true as const } : slice)), owed };
}

/** What an Undo is read with beside the payment. `reservedCents`: `readUnrowedReservedCentsByPayment`'s for it. */
export interface UndoReading {
  now: Date;
  reservedCents: number;
  /** The closed rows the matched debt came off, by an earlier Undo or part close (`cardRefundCameOffRowIds`). */
  cameOff: readonly string[];
}

export type ClosedMatchUndo =
  | { refusal: string }
  | {
      refusal: null;
      amountCents: number;
      /** The closed row's plan: each slice the refund paid unmarked, its debt moved. */
      closedPlan: RefundAllocationSlice[];
      /** The new row's slices: one, unless the refund paid several of the closed row's (`INV-PAY-190`). */
      owedSlices: RefundAllocationSlice[];
      /** The new row's key. */
      idempotencyKey: string;
      /** The refund of ours that already paid the new row, so another debt is the one owed again; or null. */
      paidBy: MatchedDebtPaidBy | null;
    };

/**
 * `payment` is read with `DEAD_CARD_REFUND_PAYMENT_SELECT`. Allowed only where what the payment owes back rises by
 * exactly what the refund paid, by the figures' own reading of the rows as they will stand: a payment that has given everything
 * back, or whose other debts already take what it holds, would owe the member less than the journal says, so it refuses.
 * So does a debt another refund of ours paid as well (`matchedDebtAlsoPaidBy`), which the journal gives that refund, unless
 * the figures had counted that refund on another open debt: the new row is then raised already paid by it, and the other
 * debt is the one owed. So does one whose new row, or that other debt's, no officer could then close: with a refund Stripe failed later on the payment, "Paid another way" is refused
 * (`paidAnotherWayRefusal`), and the member would be paid with the debt still listed.
 */
export function closedMatchUndo(
  payment: DeadCardRefundPayment,
  /** `alsoPaid`: the answer names another row, and its refund paid this one too (`INV-PAY-190`). */
  match: { answerId: string; operationId: string; stripeRefundId: string; alsoPaid?: boolean },
  { now, reservedCents, cameOff }: UndoReading,
): ClosedMatchUndo {
  const operation = payment.recoveryOperations.find((row) => row.id === match.operationId);
  const plan = operation && deadCardRefundRowKind(operation) === "charge-backed" ? parseRefundAllocationPlan(operation.allocationPlan) : null;
  const slice = plan?.find((each) => each.madeRefundId === match.stripeRefundId);
  if (!operation || !plan || !slice) return { refusal: CLOSED_MATCH_NOT_UNDOABLE };
  const whole = paidOneWholeSlice(plan, match.stripeRefundId);
  const folded = whole ? null : closedCutFolded(operation, match.stripeRefundId);
  if (!whole && folded === null) return { refusal: CLOSED_MATCH_NOT_UNDOABLE };
  const sliceIndex = plan.indexOf(slice);
  const paidBy = folded === null
    ? matchedDebtAlsoPaidBy(payment, match, cameOff)
    : [...slicesPaidBy(plan, match.stripeRefundId).map((paid) => paid.slice), ...folded.owed].map((owed) => matchedDebtAlsoPaidBy(payment, { ...match, owed }, cameOff)).find((other) => other !== null) ?? null;
  if (paidBy !== null && (folded !== null || paidBy.owedElsewhere.length === 0 || marksAnotherDebtOwed(paidBy))) return { refusal: closedMatchPaidByAnother(paidBy) };
  const owed = folded?.owed ?? [slice];
  const closedPlan = folded?.closed ?? refundPlanWithoutMark(plan, match.stripeRefundId).map((each, index) => (index === sliceIndex ? { ...each, owedAgain: true as const } : each));
  const amountCents = refundSliceCents(owed);
  const owedSlices = owed.map((each): RefundAllocationSlice => ({
    paymentTransactionId: each.paymentTransactionId,
    amountCents: each.amountCents,
    undoneRefundId: match.stripeRefundId,
    owedSince: each.owedSince ?? operation.createdAt.toISOString(),
    // For the version before this one, if a deploy is rolled back: it finds a bank close of this row only by its maker, and
    // would else send the member the closed row's own refund again when that one fails. `rowsRaisedFor` skips it here.
    madeByOperationId: operation.id,
    ...carriedDebtOf(operation.idempotencyKey, closedPlan, each),
    ...paidBy?.mark,
  }));
  const idempotencyKey = buildCardRefundOwedAfterUndoRecoveryKey(match.answerId, match.alsoPaid ? operation.id : undefined);
  const raised: DeadCardRefundPayment["recoveryOperations"][number] = {
    ...operation,
    id: idempotencyKey,
    type: "REFUND_BOOKING_MODIFICATION",
    status: "PENDING",
    idempotencyKey,
    amountCents,
    allocationPlan: owedSlices as unknown as typeof operation.allocationPlan,
    paymentTransactionId: null,
    createdAt: now,
    succeededAt: null,
    lastError: null,
  };
  const rows = [...withPlan(payment, operation.id, closedPlan), raised];
  const undone = onceUndone(payment, match.stripeRefundId, rows);
  const refusal = shortfallOnceUndone(payment, match.stripeRefundId, paidBy ? owedElsewhereCents(paidBy) : amountCents, rows, reservedCents)
    ?? (paidBy ? notClosableElsewhere(undone, paidBy) : notClosableAgain(undone, raised));
  return refusal !== null ? { refusal } : { refusal: null, amountCents, closedPlan, owedSlices, idempotencyKey, paidBy };
}

/** What the list, the email and the dialog say of undoing a match, by the figures the Undo itself reads. */
export interface DashboardMatchUndoStanding {
  /** Why it cannot be undone, or null when it can. */
  refusal: string | null;
  /** Its card refund is still open, and the payment no longer holds the whole amount, so its figure shows only what is left. */
  holdsLess: boolean;
  /** This other Stripe refund looks to have paid its card refund, so an Undo leaves nothing owed on that one; or null. */
  alsoPaidBy: string | null;
  /** With `alsoPaidBy`: what the payment's other card refunds are then owed instead, that refund having counted on them. */
  owedElsewhereCents: number;
  /** With `alsoPaidBy`: that refund may be listed as paying another card refund twice (`MatchedDebtPaidBy.countedLate`). */
  alsoPaidLate: boolean;
  /** Its card refund is still open, and a refund Stripe failed later would stop an officer closing it as paid another way. */
  notClosable: boolean;
  /** The payment has another card refund of the same amount, open or closed: the Stripe refund may have been meant for it. */
  equalDebt: boolean;
}

/**
 * Another card refund of the match's amount on the payment, whatever became of it: two debts and one refund for one of
 * them owe the same whichever it paid, so undoing the match could have the member paid once too often. A slice whose
 * debt an earlier Undo moved is said by the row it moved to, and a row this debt itself came off is not another debt.
 */
export function hasEqualDebt(payment: DeadCardRefundPayment, match: { operationId: string; stripeRefundId: string }, cameOff: readonly string[]): boolean {
  const owedSlices = payment.recoveryOperations.filter(isOwedCardRefundOperation).flatMap((row) =>
    (parseRefundAllocationPlan(row.allocationPlan) ?? [{ paymentTransactionId: "", amountCents: row.amountCents }]).map((slice) => ({ row, slice })),
  );
  const paid = owedSlices.find(({ row, slice }) => row.id === match.operationId && slice.madeRefundId === match.stripeRefundId);
  return paid !== undefined && owedSlices.some((other) => other !== paid && !cameOff.includes(other.row.id) && !other.slice.owedAgain && other.slice.amountCents === paid.slice.amountCents);
}

/**
 * A closed card refund's match is refused as the Undo refuses it (`closedMatchUndo`). An open one's debt stands on its own
 * row, so it is refused only where that row would leave the list with nothing to settle (`openMatchUndoRefusal`), not for
 * a payment that holds only part of it (`holdsLess`). That row was
 * there before the match and keeps the exits it had, so a refund Stripe failed later (`notClosable`) is said, not refused:
 * the Undo is also how an officer puts a refund recorded on the wrong open debt right. Either is refused first where the app
 * has sent the rest of a slice the refund paid part of, or may have (`restByItsRow`); only the Undo asks Stripe too.
 */
export function dashboardMatchUndoStanding(
  payment: DeadCardRefundPayment,
  match: { answerId: string; operationId: string; stripeRefundId: string },
  /** `madeByHand`: `refundsMadeByHand`'s for the payment. */
  reading: UndoReading & { format: ClubFormat; madeByHand: ReadonlySet<string> },
): DashboardMatchUndoStanding {
  const operation = payment.recoveryOperations.find((row) => row.id === match.operationId);
  const said = { refusal: null, holdsLess: false, alsoPaidBy: null, owedElsewhereCents: 0, alsoPaidLate: false, notClosable: false, equalDebt: hasEqualDebt(payment, match, reading.cameOff) };
  // Every row the refund paid part of, as the Undo reads them.
  const rest = payment.recoveryOperations.map((row) => restByItsRow(row, match.stripeRefundId, reading).refusal).find((refusal) => refusal !== null);
  if (rest !== undefined) return { ...said, refusal: rest };
  if (!operation || !isOpenCardRefundOperationStatus(operation.status)) {
    const undo = closedMatchUndo(payment, match, reading);
    return { ...said, refusal: undo.refusal, ...(undo.refusal === null && undo.paidBy ? { alsoPaidBy: undo.paidBy.stripeRefundId, owedElsewhereCents: owedElsewhereCents(undo.paidBy) } : {}) };
  }
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  const slice = plan?.find((each) => each.madeRefundId === match.stripeRefundId);
  // A whole-group refund's money is never this payment's own, so its figure has nothing to compare.
  if (!plan || !slice || !isOwedCardRefundOperation(operation)) return said;
  if (!paidOneWholeSlice(plan, match.stripeRefundId)) return { ...said, refusal: openMatchUndoRefusal(payment, match, planWithoutRefund(operation, match.stripeRefundId).plan, null) };
  // Nothing is owed on it then (`undoDashboardRefundAnswer` marks that refund): only another debt may be, on its own row.
  const paidBy = matchedDebtAlsoPaidBy(payment, match, reading.cameOff);
  if (paidBy !== null) {
    const elsewhere = owedElsewhereCents(paidBy);
    const markedPlan = plan.map((each) => (each === slice ? { ...each, ownRefundIds: undefined, ...paidBy.mark } : each));
    const refusal = openMatchUndoRefusal(payment, match, markedPlan, paidBy);
    if (refusal !== null) return { ...said, refusal };
    const marked = withPlan(payment, operation.id, markedPlan);
    return {
      ...said,
      alsoPaidBy: paidBy.stripeRefundId,
      owedElsewhereCents: elsewhere,
      alsoPaidLate: paidBy.countedLate,
      holdsLess: elsewhere > 0 && shortfallOnceUndone(payment, match.stripeRefundId, elsewhere, marked, reading.reservedCents) !== null,
      notClosable: notClosableElsewhere(onceUndone(payment, match.stripeRefundId, marked), paidBy) !== null,
    };
  }
  const unmarked = refundPlanWithoutMark(plan, match.stripeRefundId);
  const refusal = openMatchUndoRefusal(payment, match, unmarked, null);
  if (refusal !== null) return { ...said, refusal };
  const rows = withPlan(payment, operation.id, unmarked);
  const undone = onceUndone(payment, match.stripeRefundId, rows);
  const openRow = undone.recoveryOperations.find((row) => row.id === operation.id) ?? operation;
  return {
    ...said,
    holdsLess: shortfallOnceUndone(payment, match.stripeRefundId, slice.amountCents, rows, reading.reservedCents) !== null,
    notClosable: notClosableAgain(undone, openRow) !== null,
  };
}

import { PaymentRecoveryOperationStatus, type Prisma } from "@prisma/client";

import type { CardRefundState, CardShortfallTaskStatuses } from "@/lib/cancelled-refund-states";
import { isLaterTransfersTask } from "@/lib/late-cash-task-marks";
import { isCancellationOwnHandBack } from "@/lib/manual-refund-task-hand-back-population";
import {
  CANCEL_CARD_SHORTFALL_KEY_PREFIX,
  cancelCardShortfallPart,
  closeKeysOf,
} from "@/lib/manual-refund-task-settlement-rules";
import {
  buildBookingCancellationRefundIdempotencyKey,
  buildOrganiserChildCancellationRefundKey,
  bookingCancelCardRefundRecoveryWhere,
  buildCapacityClaimFailedRefundRecoveryKeyPrefixForBooking,
  CARD_REFUND_FAILED_LATER_RECOVERY_PREFIX,
  cardRefundFailedLaterRefundId,
  isBookingCancelCardRefundRecoveryKey,
} from "@/lib/payment-recovery-keys";
import { isPaymentRecoveryOperationInFlight } from "@/lib/payment-recovery-constants";
import { prisma } from "@/lib/prisma";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { CARD_REFUND_STILL_OWED_RECOVERY_PREFIX, cardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import { centsMadeBySlice, centsOnDebts, debtsOfRaisedRow, madeAfterClose, rowAtBankClose } from "@/lib/card-refund-raised-debts";
import { readCardRefundCarriedFrom } from "@/lib/card-refund-still-owed-origin";
import { withRefundsNamedSinceClose } from "@/lib/card-refund-told-since-close";
import { paidAnotherWayCloseCents } from "@/lib/paid-another-way-close-cents";
import type { FailedLaterCardRefund, PaidAnotherWayClose } from "@/lib/booking-narrative-cancelled-post-payment";
import { netCollectedCardRefundSelect } from "@/lib/additional-ledger-gap";
import { cardRefundMadeForOperation, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { refundSliceCents } from "@/lib/refund-allocation-plan";

type CardRefundRow = { id: string; status: PaymentRecoveryOperationStatus; attempts: number; nextRetryAt: Date | null };
/**
 * #4285 review: where these reads run - the app's client (the booking and
 * payment-link pages), or a caller's transaction, so the kept-capture alert's
 * drain reads the cancel's refund inside its one snapshot (`INV-SSOT`: one
 * reading, never a copy of it).
 */
type CardRefundStore = Pick<Prisma.TransactionClient, "paymentRecoveryOperation" | "manualRefundTask" | "payment" | "cardRefundDashboardAnswer">;
/** A cancel's card refund row, as these reads select it. */
const CANCEL_CARD_REFUND_ROW_SELECT = {
  id: true, idempotencyKey: true, paymentId: true, amountCents: true, allocationPlan: true, status: true, attempts: true, nextRetryAt: true, succeededAt: true,
} as const satisfies Prisma.PaymentRecoveryOperationSelect;
type CancelCardRefundRow = Prisma.PaymentRecoveryOperationGetPayload<{ select: typeof CANCEL_CARD_REFUND_ROW_SELECT }>;
/** A "Paid another way" close's record: what it paid back, and what the row still owed. */
type CloseRecord = { amountCents: number | null; raisedAmountCents: number | null };

/**
 * #4125: where a card cancel's refund stands on its recovery row, for the
 * narrative (`cardRefundState`); #4145: closed "Paid another way", what that
 * close's record says (`cardRefundClose`) - paid back, left unpaid, and made;
 * #4516: and a rest it left still owed, with what later closes of it paid.
 */
export interface CancelledCardRefund {
  cardRefundState?: CardRefundState;
  cardRefundClose?: PaidAnotherWayClose;
  /**
   * #4145: what a capacity race's rows planned to refund, together - the most its
   * card refund can be, where its CANCELLED snapshot froze the full charge
   * (before #4125). Absent on a member's cancel.
   */
  cardRefundPlanCents?: number;
  /** #4166: its refunds an event recorded that Stripe failed later, each by the row that owes it again. Absent when none. */
  cardRefundFailedLater?: FailedLaterCardRefund[];
}

/**
 * #4125: where one card refund recovery row stands. Closed `SUCCEEDED` is made,
 * unless its close is a "Paid another way" record (`closeKeysOf`); a row the
 * runner will still send is on its way (`isPaymentRecoveryOperationInFlight`);
 * any other is dead - stalled until the club acts.
 */
async function cardRefundRowState(
  row: CardRefundRow,
  store: Pick<Prisma.TransactionClient, "manualRefundTask">,
): Promise<{ state: CardRefundState; record?: CloseRecord }> {
  if (row.status === PaymentRecoveryOperationStatus.SUCCEEDED) {
    const record = await store.manualRefundTask.findFirst({
      where: { occurrenceKey: { in: closeKeysOf(row.id) } },
      select: { amountCents: true, raisedAmountCents: true },
    });
    return record ? { state: "paid-another-way", record } : { state: "settled" };
  }
  return { state: isPaymentRecoveryOperationInFlight(row) ? "on-its-way" : "stalled" };
}

/**
 * #4097 (`INV-PAY-129`): WHERE A CARD REFUND SHORTFALL'S CANCEL STANDS, for the
 * booking page and the public payment-link page, which hand it to the pure
 * narrative. Each part's task status, and - only on a cancel that has such
 * tasks - the card part's own refund: settled, still on its way, or closed as
 * "Paid another way" (its record under `closeKeysOf`).
 *
 * No `server-only` and no heavier import than Prisma: the payment-link page's
 * context module must stay importable outside a React server
 * (`cli-server-only-reach-census.test.ts`). #4285 review: the kept-capture
 * alert's drain reads it inside its snapshot (`store`), so a part paid since is
 * never said to be owed.
 */
export async function readCardShortfallTaskStatuses(bookingId: string, store: CardRefundStore = prisma): Promise<CardShortfallTaskStatuses> {
  const tasks = await store.manualRefundTask.findMany({
    // #5355 (Q1): and every four-way dismissal, so the page says the club kept it, or (review LOW 5) checked and closed it.
    where: { bookingId, OR: [{ occurrenceKey: { startsWith: CANCEL_CARD_SHORTFALL_KEY_PREFIX } }, { status: "DISMISSED", dismissalOutcome: { not: null } }] },
    select: { kind: true, occurrenceKey: true, status: true, dismissalOutcome: true, amountCents: true, partPaymentReviewPaymentId: true, reason: true },
  });
  const statuses: CardShortfallTaskStatuses = {};
  const dismissed = { CLUB_KEEPS: { bankPart: false, handBackCents: 0 }, RAISED_IN_ERROR: { bankPart: false, handBackCents: 0 } };
  for (const task of tasks ?? []) {
    const part = cancelCardShortfallPart(task);
    if (part) statuses[part] = task.status;
    const outcome = task.status === "DISMISSED" && task.dismissalOutcome ? dismissed[task.dismissalOutcome] : null;
    if (outcome && part === "bank") outcome.bankPart = true;
    // ALP-1136: a later transfer's task came after the cancel, so it is no part of the refund the page speaks of.
    else if (outcome && isCancellationOwnHandBack(task) && !isLaterTransfersTask(task)) outcome.handBackCents += task.amountCents ?? 0;
  }
  const any = (parts: { bankPart: boolean; handBackCents: number }) => parts.bankPart || parts.handBackCents > 0;
  if (any(dismissed.CLUB_KEEPS)) statuses.declined = dismissed.CLUB_KEEPS;
  if (any(dismissed.RAISED_IN_ERROR)) statuses.raisedInError = dismissed.RAISED_IN_ERROR;
  if (statuses.bank === undefined && statuses.check === undefined) return statuses;
  const cardRefund = await store.paymentRecoveryOperation.findUnique({
    where: { idempotencyKey: buildBookingCancellationRefundIdempotencyKey(bookingId) },
    select: { id: true, idempotencyKey: true, status: true, attempts: true, nextRetryAt: true },
  });
  // #4516 (round-3 review 1): a part close's rest still owed is said beside the close (`cardRefundClose.stillOwed`,
  // `readCancelledCardRefund`), so the card part stays "paid another way" and the narrative says both parts.
  if (cardRefund) statuses.card = (await cardRefundRowState(cardRefund, store)).state;
  return statuses;
}

/** #5535: the part of a closed row's plan whose dashboard-refund match was undone since (`owedAgain`): owed on a row of its own. */
function undoneMatchCents(allocationPlan: unknown): number {
  return (parseRefundAllocationPlan(allocationPlan) ?? []).reduce((sum, slice) => sum + (slice.owedAgain ? slice.amountCents : 0), 0);
}

/**
 * #4125: WHERE A CARD CANCEL'S REFUND STANDS when no REFUNDED event says it was
 * made, for the same two pages. One read, of the cancel's card refund row - the
 * member's cancel (`booking_cancel_refund_recovery_<booking>`) or the capacity
 * race's (`capacity_claim_failed_refund_recovery_<booking>_<intent>`) - plus a
 * second only for a closed row, to tell a "Paid another way" close from a
 * refund made, and read what its record says (#4145; summed over a capacity
 * race's rows) - with, from the row's payment, what its slices took from the
 * refunds recorded on it, by the rule the close used (`cardRefundMadeForOperation`). No row reads as absent (`undefined`), which the narrative
 * takes as on its way. Several rows (a second intent's capacity race) read as
 * the one furthest from done: a dead one first, then one still being sent.
 * #4285 review: read through `store`, a caller's transaction where it passes one.
 * #4516 (round-3 review 1): a close that paid back part and left the rest still
 * owed reads as closed "Paid another way", its rest beside it
 * (`cardRefundClose.stillOwed`), so the member is told both parts - and, once a
 * later close pays the rest, what that close paid back and left unpaid too.
 * #5535: a part whose dashboard-refund match was undone after the row closed is owed again on a row of its own, so it is
 * told with the parts that failed later (`cardRefundFailedLater`), never as refunded.
 */
export async function readCancelledCardRefund(bookingId: string, store: CardRefundStore = prisma): Promise<CancelledCardRefund> {
  const rows = await store.paymentRecoveryOperation.findMany({
    // On `@@index([bookingId])`, so the prefix match never scans the table.
    where: bookingCancelCardRefundRecoveryWhere(bookingId),
    select: CANCEL_CARD_REFUND_ROW_SELECT,
  });
  // `startsWith` is SQL LIKE, where `_` matches any one character, so the query alone
  // would let booking `ab`'s read take booking `abc`'s rows: the exact rule decides (#4147).
  const own = rows.filter((row) => isBookingCancelCardRefundRecoveryKey(bookingId, row.idempotencyKey));
  return cancelledCardRefundOf(bookingId, own, store);
}

/**
 * #4285 review: WHERE AN ORGANISER-CARD CHILD'S CANCEL REFUND STANDS - its debt
 * to the ORGANISER's card out of the combined payment (#3653,
 * `buildOrganiserChildCancellationRefundKey`), which the joiner's cancel and the
 * group's share. Read as `readCancelledCardRefund` reads a member's row; a
 * refund Stripe failed later reopens that debt itself, so its row says so. For
 * the kept-capture alert's drain, which names whose card it went to.
 */
export async function readOrganiserChildCancelledCardRefund(
  childBookingId: string,
  settlementId: string,
  store: CardRefundStore = prisma,
): Promise<CancelledCardRefund & { amountCents?: number }> {
  const debt = await store.paymentRecoveryOperation.findUnique({
    where: { idempotencyKey: buildOrganiserChildCancellationRefundKey(settlementId, childBookingId) },
    select: CANCEL_CARD_REFUND_ROW_SELECT,
  });
  if (!debt) return {};
  return { ...(await cancelledCardRefundOf(childBookingId, [debt], store)), amountCents: debt.amountCents };
}

/** The cancel's card refund rows, read as one: where they stand, and what Stripe failed later. */
async function cancelledCardRefundOf(bookingId: string, own: CancelCardRefundRow[], store: CardRefundStore): Promise<CancelledCardRefund> {
  const standings = await Promise.all(own.map(async (row) => ({ row, ...(await cardRefundRowState(row, store)) })));
  const cardRefundState = furthestFromDone(standings.map((each) => each.state));
  const { parts, close } = await readSinceClosed(bookingId, standings, store);
  return {
    cardRefundState,
    ...capacityRacePlanCents(bookingId, own),
    ...(parts.length > 0 ? { cardRefundFailedLater: parts } : {}),
    ...(cardRefundState === "paid-another-way" && close ? { cardRefundClose: close } : {}),
  };
}

/** Where one debt of a row raised since came from: the cancel's closed row, and the first row it went on to (`head`). */
type DebtPlace = {
  root: { row: CancelCardRefundRow; record?: CloseRecord };
  head: string;
  /** Only rests of that row's own part close lie between: the close says it (`cardRefundClose`), not a part of its own. */
  inClose: boolean;
  /** The first row to tell the debt as a part, so the one that adds it back to the close's made figure. */
  first: boolean;
  dated: boolean;
};

/**
 * WHAT BECAME OF A CLOSED CANCEL ROW'S DEBT SINCE, on rows of its own, read debt by debt (`debtsOfRaisedRow`): `INV-PAY-190`,
 * a refund made by hand can have paid several card refunds, so one row can owe more than this cancel's.
 *
 * #4166 (`INV-PAY-134`): a refund Stripe failed later on a row already closed is owed by a row of its own
 * (`card_refund_failed_later_<refund>`, #4104); it is this cancel's when one of the cancel's own rows made it, or a row of
 * this cancel's debt did (its retry failed too). Which row made it is what the writer recorded on the row
 * (`madeByOperationId`); a row raised before #4166 is read by the slice the refund fills as the payment stood before it
 * failed (`cardRefundPaymentBeforeFailure`). Each is told where the row that owes it last stands. Where the cancel's row
 * was paid another way, only a refund that close counted is told - made by Stripe by the close - and dated only if
 * recorded by it, as its event was (`dated`), and its cents go back on the close's made figure, which no longer counts them.
 *
 * #5535 (`INV-PAY-176`): a part whose dashboard-refund match was undone after its row closed is told the same way, by the row
 * that owes it again: the closed row's event and made figure counted it too.
 *
 * #4516 (`INV-PAY-122`): what a part "Paid another way" close left still owed is on a row of its own too
 * (`card_refund_still_owed_<record>`), through every close of a rest closed in part again. Off the cancel's own row it is
 * the close's: what is still owed, what later closes paid back and left unpaid, and (round-4 review 1) what the card made of
 * it, by what its slices took (`cardRefundMadeForOperation`). Off any other row it is a part of its own. A rest closed with
 * no record and nothing refunded is said as neither owed nor made.
 */
async function readSinceClosed(
  bookingId: string,
  standings: ReadonlyArray<{ row: CancelCardRefundRow; state: CardRefundState; record?: CloseRecord }>,
  store: CardRefundStore,
): Promise<{ parts: FailedLaterCardRefund[]; close?: PaidAnotherWayClose }> {
  const closed = standings.filter(({ state }) => state === "settled" || state === "paid-another-way");
  if (closed.length === 0) return { parts: [] };
  const paidAnotherWay = closed.flatMap(({ row, record }) => (record ? [{ row, record }] : []));
  // On `@@index([bookingId])`, and each key's own rule decides (#4146).
  const raised = async (idempotencyKey: Prisma.StringFilter, isRaised: (key: string) => boolean) =>
    ((await store.paymentRecoveryOperation.findMany({ where: { bookingId, idempotencyKey }, select: CANCEL_CARD_REFUND_ROW_SELECT })) ?? []).filter((row) => isRaised(row.idempotencyKey));
  const failed = await raised(exactPrefix(CARD_REFUND_FAILED_LATER_RECOVERY_PREFIX), (key) => cardRefundFailedLaterRefundId(key) !== null);
  const rests = failed.length > 0 || paidAnotherWay.length > 0 || closed.some(({ row }) => undoneMatchCents(row.allocationPlan) > 0)
    ? await raised({ startsWith: CARD_REFUND_STILL_OWED_RECOVERY_PREFIX }, (key) => cardRefundStillOwedSource(key) !== null)
    : [];
  const read = [...paidAnotherWay.map(({ row }) => row), ...failed, ...rests];
  if (read.length === 0) return { parts: [] };
  const carriedFrom = await readCardRefundCarriedFrom(store, rests.map((row) => row.idempotencyKey));
  const payments = (await store.payment.findMany({
    where: { id: { in: [...new Set(read.map((row) => row.paymentId))] } },
    select: { id: true, status: true, amountCents: true, refundedAmountCents: true, ...netCollectedCardRefundSelect },
  })).map(withRefundsNamedSinceClose);
  const paymentOf = (row: CancelCardRefundRow) => payments.find((each) => each.id === row.paymentId);
  const asTold = (row: CancelCardRefundRow): CancelCardRefundRow => ({ ...row, allocationPlan: paymentOf(row)?.recoveryOperations.find(({ id }) => id === row.id)?.allocationPlan ?? row.allocationPlan });
  // A refund that paid what a bank payment left unpaid as it closed the row, whenever it was recorded (`withRefundsNamedSinceClose`). A mark
  // with that same refund since changes nothing here, so this is not `slicesCountedAtClose`, which leaves such a slice to its mark.
  const paidBesideBank = (row: CancelCardRefundRow, refundId: string | null) => parseRefundAllocationPlan(asTold(row).allocationPlan)?.some((slice) => slice.countedAtClose === refundId) ?? false;
  // What a row's slices took from the refunds recorded on its payment, by the close's own rule.
  const madeOf = (row: CancelCardRefundRow) => {
    const payment = paymentOf(row);
    return payment ? cardRefundMadeForOperation(payment, row.id).madeCents : 0;
  };
  const restKind = new Map(rests.map((row) => [row.id, cardRefundStillOwedSource(row.idempotencyKey)?.kind]));
  const placeOf = (rowId: string, makers: readonly string[]): DebtPlace | null => {
    const path = [rowId, ...makers];
    const root = closed.find(({ row }) => row.id === path.find((id) => closed.some((each) => each.row.id === id)));
    if (!root) return null;
    const hops = path.slice(0, path.indexOf(root.row.id));
    if (hops.some((id, index) => paidByBankFirst(id, path[index + 1]))) return null;
    const head = hops[hops.length - 1]!;
    const onlyRests = (ids: readonly string[]) => restKind.get(head) === "part-close" && ids.every((id) => restKind.has(id));
    const inClose = onlyRests(hops);
    const place = { root, head, inClose, first: !inClose && (hops.length === 1 || onlyRests(hops.slice(1))), dated: restKind.get(head) !== "part-close" };
    const failure = root.record ? failed.find((row) => row.id === head) : undefined;
    if (!failure) return place;
    // F2: only what that close counted - its made figure and its event - is told, and added back.
    const refundId = cardRefundFailedLaterRefundId(failure.idempotencyKey);
    const refund = paymentOf(failure)?.refunds.find((each) => each.stripeRefundId === refundId);
    const closedAt = root.row.succeededAt?.getTime() ?? Number.POSITIVE_INFINITY;
    if (!refund || ((refund.stripeCreatedAt ?? refund.createdAt).getTime() > closedAt && !paidBesideBank(root.row, refundId))) return null;
    return { ...place, dated: refund.createdAt.getTime() <= closedAt };
  };
  const pool = [...standings.map(({ row }) => row), ...failed, ...rests].map(asTold);
  // An undone match's row first: where our own late refund came after a bank payment closed it and then failed, two rows tell that debt.
  const isUndone = (row: CancelCardRefundRow) => restKind.get(row.id) === "undone-answer";
  const raisedRows = await Promise.all([...rests.filter(isUndone), ...failed, ...rests.filter((row) => !isUndone(row))].map(async (row) => ({ row: asTold(row), ...(await cardRefundRowState(row, store)) })));
  // A refund first recorded after a bank payment closed its row, then failed: the bank had paid that debt, and the row raised for it tells nothing.
  const paidByBankFirst = (rowId: string, makerId: string | undefined) => {
    const refundId = cardRefundFailedLaterRefundId(failed.find((row) => row.id === rowId)?.idempotencyKey ?? "");
    if (refundId === null) return false;
    const isMarked = (row: CancelCardRefundRow) => parseRefundAllocationPlan(row.allocationPlan)?.some((slice) => slice.madeRefundId === refundId) ?? false;
    // Its maker; or, where that is the cancel's row and it did not keep the mark, the row an Undo had moved the debt to.
    const paid = raisedRows.find(({ row }) => row.id === makerId) ?? (pool.some((row) => row.id === makerId && isMarked(row)) ? undefined : raisedRows.find(({ row }) => isMarked(row)));
    return paid?.record !== undefined && madeAfterClose(paymentOf(paid.row), paid.row, refundId) && !paidBesideBank(paid.row, refundId);
  };
  const owing = raisedRows.map(({ row, state, record }) => {
    const links = { rows: pool, payment: paymentOf(row), carriedFrom };
    const bySlice = centsMadeBySlice(links.payment, row);
    const { debts, madeCents: made, lapsedCents: lapsed } = record
      ? rowAtBankClose(row, links)
      : { debts: debtsOfRaisedRow(row, links, bySlice), madeCents: [...bySlice.values()].reduce((sum, cents) => sum + cents, 0), lapsedCents: 0 };
    return { row, state, record, debts: debts.map((debt) => ({ ...debt, place: placeOf(row.id, debt.makers) })), made, lapsed };
  });
  const sumOf = (cents: ReadonlyArray<{ amountCents: number }>) => cents.reduce((sum, each) => sum + each.amountCents, 0);
  const debtsOff = (rowId: string, onRest: boolean) => sumOf(owing.filter(({ row }) => restKind.has(row.id) === onRest).flatMap(({ row, debts }) => debts.filter(({ makers }) => makers[0] === rowId && !paidByBankFirst(row.id, rowId))));
  const closes = paidAnotherWay.map(({ row, record }) => paidAnotherWayCloseCents(record, row.amountCents));
  const parts: FailedLaterCardRefund[] = [];
  const stillOwed: Array<NonNullable<PaidAnotherWayClose["stillOwed"]>> = [];
  let madeCents = paidAnotherWay.reduce((sum, { row }) => sum + madeOf(row), 0) + sumOf(owing.flatMap(({ debts }) => debts).filter(({ place }) => place?.first && place.root.record));
  for (const { row, state, record, debts, made, lapsed } of owing) {
    const places = debts.flatMap(({ place }) => place ?? []);
    if (places.length === 0) continue;
    // The row from its front (`debtsOfRaisedRow`): what the card made of it, what moved on with a refund that failed too, what lapsed
    // since a bank payment closed it (`rowAtBankClose`), what is its own to say (owed, or closed), and what a part close or an Undo
    // carried off it. What moved on or was carried off is told where it went.
    const behind = made + debtsOff(row.id, false) + lapsed;
    const main = Math.max(0, row.amountCents - behind - debtsOff(row.id, true));
    const told = record ? paidAnotherWayCloseCents(record, main) : undefined;
    for (const { root, head, inClose, dated } of places.filter((place, index) => places.findIndex((each) => each.root === place.root && each.head === place.head) === index)) {
      if (inClose) {
        madeCents += made;
        if (told) closes.push(told);
        else if ((state === "stalled" || state === "on-its-way") && main > 0) stillOwed.push({ amountCents: main, state });
        continue;
      }
      const ours = (from: number, cents: number) => centsOnDebts(debts, ({ place }) => place?.root === root && place.head === head, from, cents);
      const tell = (part: FailedLaterCardRefund) => (part.amountCents > 0 ? parts.push({ ...part, ...(dated ? {} : { dated }) }) : 0);
      const card = ours(0, made);
      const own = ours(behind, main);
      if (state === "settled" && !restKind.has(row.id)) {
        tell({ amountCents: card + own, state, madeAt: row.succeededAt });
        continue;
      }
      // Paid by card on a row still open for the rest, or closed by a bank payment of the rest: a part of its own, made.
      tell({ amountCents: card, state: "settled" });
      // Neither owed nor made, as a rest closed with no record is.
      tell({ amountCents: ours(behind - lapsed, lapsed), state: "paid-another-way", paidBackCents: 0, unpaidCents: 0 });
      if (told) tell({ amountCents: own, state, paidBackCents: ours(behind, told.paidBackCents), unpaidCents: ours(behind + main - told.unpaidCents, told.unpaidCents) });
      else tell(state === "settled" ? { amountCents: own, state: "paid-another-way", paidBackCents: 0, unpaidCents: 0 } : { amountCents: own, state });
    }
  }
  if (paidAnotherWay.length === 0) return { parts };
  const owedState = furthestFromDone(stillOwed.map((each) => each.state));
  return {
    parts,
    close: {
      paidBackCents: closes.reduce((sum, each) => sum + each.paidBackCents, 0),
      unpaidCents: closes.reduce((sum, each) => sum + each.unpaidCents, 0),
      madeCents,
      ...(owedState ? { stillOwed: { amountCents: sumOf(stillOwed), state: owedState } } : {}),
    },
  };
}

const FURTHEST_FROM_DONE_FIRST: readonly CardRefundState[] = ["stalled", "on-its-way", "paid-another-way", "settled"];

/** Several rows read as one: the one furthest from done - a dead one first, then one still being sent. */
function furthestFromDone<State extends CardRefundState>(states: readonly State[]): State | undefined {
  return FURTHEST_FROM_DONE_FIRST.find((state): state is State => (states as readonly CardRefundState[]).includes(state));
}

/** #4145: a capacity race's rows' frozen plans together (each row's amount where it has none), or nothing for a member's cancel. */
function capacityRacePlanCents(
  bookingId: string,
  rows: ReadonlyArray<{ idempotencyKey: string; amountCents: number; allocationPlan: unknown }>,
): { cardRefundPlanCents?: number } {
  const planned = rows
    .filter((row) => row.idempotencyKey.startsWith(buildCapacityClaimFailedRefundRecoveryKeyPrefixForBooking(bookingId)))
    .map((row) => {
      const plan = parseRefundAllocationPlan(row.allocationPlan);
      return plan ? refundSliceCents(plan) : row.amountCents;
    });
  return planned.length > 0 && planned.every((cents) => typeof cents === "number") ? { cardRefundPlanCents: planned.reduce((sum, cents) => sum + cents, 0) } : {};
}

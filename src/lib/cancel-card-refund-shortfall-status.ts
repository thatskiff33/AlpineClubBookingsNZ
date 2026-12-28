import { PaymentRecoveryOperationStatus, type Prisma } from "@prisma/client";

import { isLaterTransfersTask } from "@/lib/late-cash-task-marks";
import { isCancellationOwnHandBack } from "@/lib/manual-refund-task-hand-back-population";
import {
  CANCEL_CARD_SHORTFALL_KEY_PREFIX,
  cancelCardShortfallPart,
  closeKeysOf,
  type CardRefundState,
  type CardShortfallTaskStatuses,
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
import { CARD_REFUND_STILL_OWED_RECOVERY_PREFIX, type CardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import { centsMade, centsOnDebts, debtsOfRaisedRow } from "@/lib/card-refund-raised-debts";
import { cardRefundStillOwedChain } from "@/lib/card-refund-still-owed-origin";
import { paidAnotherWayCloseCents } from "@/lib/paid-another-way-close-cents";
import type { FailedLaterCardRefund, PaidAnotherWayClose } from "@/lib/booking-narrative-cancelled-post-payment";
import { netCollectedCardRefundSelect } from "@/lib/additional-ledger-gap";
import { cardRefundMadeForOperation, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";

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

/**
 * #4516 (round-3 review 1, `INV-PAY-122`): what part "Paid another way" closes of one row left still owed - each rest
 * on a row of its own (`card_refund_still_owed_<record>`), read as the row it was first owed on
 * (`cardRefundStillOwedOrigin`, through every close of a rest closed in part again): what later closes of those rests
 * paid back and left unpaid, and what nothing has paid yet, where it stands (born dead: `stalled`). Round-4 review 1:
 * a rest closed `SUCCEEDED` with no close record (`settled`) is never owed; it is told as made, by what its slices
 * took from the refunds recorded on its payment - the rule the close's own made figure uses
 * (`cardRefundMadeForOperation`), so a rest nothing refunded is not told at all.
 * #5535: the debt of a dashboard-refund match undone after its row closed is read the same way, but kept apart by what
 * first carried it off that row (`by`): the close never counted it, so it is told as a part of its own.
 */
type StillOwedRests = {
  paidBackCents: number;
  unpaidCents: number;
  made: Array<{ id: string; paymentId: string }>;
  owed?: StillOwedCardRefund;
};
type StillOwedCardRefund = NonNullable<PaidAnotherWayClose["stillOwed"]>;
type StillOwedBy = CardRefundStillOwedSource["kind"];
type StillOwedRestsOf = (originId: string, by?: StillOwedBy) => Promise<StillOwedRests | undefined>;

/** Each row's still-owed rests by the row's id: read once, and only when a close asks (`INV-SSOT`: the one reading). */
function stillOwedRestsReader(bookingId: string, store: CardRefundStore): StillOwedRestsOf {
  let read: Promise<Map<string, StillOwedRests>> | undefined;
  return async (originId, by = "part-close") => (await (read ??= readStillOwedRests(bookingId, store))).get(stillOwedRestsKey(originId, by));
}

const stillOwedRestsKey = (originId: string, by: StillOwedBy) => `${by}:${originId}`;

async function readStillOwedRests(bookingId: string, store: CardRefundStore): Promise<Map<string, StillOwedRests>> {
  const rests = await store.paymentRecoveryOperation.findMany({
    where: { bookingId, idempotencyKey: { startsWith: CARD_REFUND_STILL_OWED_RECOVERY_PREFIX } },
    select: { id: true, idempotencyKey: true, paymentId: true, amountCents: true, status: true, attempts: true, nextRetryAt: true },
  });
  const byOrigin = new Map<string, StillOwedRests>();
  for (const rest of rests ?? []) {
    const chain = await cardRefundStillOwedChain(store, rest.idempotencyKey);
    if (!chain) continue;
    const key = stillOwedRestsKey(chain.origin.id, chain.by);
    const sum = byOrigin.get(key) ?? { paidBackCents: 0, unpaidCents: 0, made: [] };
    const { state, record } = await cardRefundRowState(rest, store);
    if (record) {
      // Closed again: what that close paid back and left unpaid. A rest it left owed again is a row of its own.
      const close = paidAnotherWayCloseCents(record, rest.amountCents);
      sum.paidBackCents += close.paidBackCents;
      sum.unpaidCents += close.unpaidCents;
    } else if (state === "stalled" || state === "on-its-way") {
      sum.owed = { amountCents: (sum.owed?.amountCents ?? 0) + rest.amountCents, state: furthestFromDone([state, ...(sum.owed ? [sum.owed.state] : [])]) ?? state };
    } else {
      sum.made.push({ id: rest.id, paymentId: rest.paymentId });
    }
    byOrigin.set(key, sum);
  }
  return byOrigin;
}

/** What these rows' slices took from the refunds recorded on their payments, by the close's own rule. */
function madeByRows(rows: ReadonlyArray<{ id: string; paymentId: string }>, payments: ReadonlyArray<Parameters<typeof cardRefundMadeForOperation>[0] & { id: string }>): number {
  return rows.reduce((sum, row) => {
    const payment = payments.find((each) => each.id === row.paymentId);
    return sum + (payment ? cardRefundMadeForOperation(payment, row.id).madeCents : 0);
  }, 0);
}

/** #5535: the part of a closed row's plan whose dashboard-refund match was undone since (`owedAgain`): owed on a row of its own. */
function undoneMatchCents(allocationPlan: unknown): number {
  return (parseRefundAllocationPlan(allocationPlan) ?? []).reduce((sum, slice) => sum + (slice.owedAgain ? slice.amountCents : 0), 0);
}

/** #5535: a closed row's undone matches, each part said where the row that owes it again stands: owed, paid another way since, or made by card since. */
function undoneMatchParts(rests: StillOwedRests, payments: Parameters<typeof madeByRows>[1]): FailedLaterCardRefund[] {
  const { paidBackCents, unpaidCents, owed } = rests;
  const madeCents = madeByRows(rests.made, payments);
  return [
    ...(owed ? [{ amountCents: owed.amountCents, state: owed.state }] : []),
    ...(paidBackCents + unpaidCents > 0 ? [{ amountCents: paidBackCents + unpaidCents, state: "paid-another-way" as const, paidBackCents, unpaidCents }] : []),
    ...(madeCents > 0 ? [{ amountCents: madeCents, state: "settled" as const }] : []),
  ];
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
  const restsOf = stillOwedRestsReader(bookingId, store);
  const standings = await Promise.all(own.map(async (row) => ({ row, ...(await cardRefundRowState(row, store)) })));
  const cardRefundState = furthestFromDone(standings.map((each) => each.state));
  const failedLater = await readFailedLaterCardRefunds(bookingId, standings, store, restsOf);
  const planned = { ...capacityRacePlanCents(bookingId, own), ...(failedLater.parts.length > 0 ? { cardRefundFailedLater: failedLater.parts } : {}) };
  if (cardRefundState !== "paid-another-way") return { cardRefundState, ...planned };
  const closed = standings.flatMap(({ row, record }) => (record ? [{ row, record, ...paidAnotherWayCloseCents(record, row.amountCents) }] : []));
  // #4516 (round-3 review 1): a part close's rest still owed - and what later closes of it paid - is the close's too.
  const rests = (await Promise.all(closed.map(({ row }) => restsOf(row.id)))).flatMap((each) => (each ? [each] : []));
  const restsMade = rests.flatMap((each) => each.made);
  const payments = await store.payment.findMany({
    where: { id: { in: [...new Set([...closed.map(({ row }) => row.paymentId), ...restsMade.map((each) => each.paymentId)])] } },
    select: { id: true, status: true, amountCents: true, refundedAmountCents: true, ...netCollectedCardRefundSelect },
  });
  const owed = rests.flatMap((each) => (each.owed ? [each.owed] : []));
  const owedState = furthestFromDone(owed.map((each) => each.state));
  const sum = (cents: readonly number[]) => cents.reduce((total, each) => total + each, 0);
  return {
    cardRefundState,
    ...planned,
    cardRefundClose: {
      paidBackCents: sum([...closed, ...rests].map((each) => each.paidBackCents)),
      unpaidCents: sum([...closed, ...rests].map((each) => each.unpaidCents)),
      // #4166: a part that failed later counts as the close found it; the narrative says it by its own row.
      // #4516 round-4 review 1: a rest made by card since is made too, by the same rule.
      madeCents: madeByRows([...closed.map(({ row }) => row), ...restsMade], payments) + sum(closed.map(({ row }) => failedLater.madeByRow.get(row.id) ?? 0)),
      ...(owedState ? { stillOwed: { amountCents: sum(owed.map((each) => each.amountCents)), state: owedState } } : {}),
    },
  };
}

/**
 * #4166 (`INV-PAY-134`): THE CANCEL'S CARD REFUNDS THAT FAILED AFTER A CLOSE
 * RECORDED THEM. A refund Stripe failed later on a row already closed is owed
 * by a row of its own (`card_refund_failed_later_<refund>`, #4104); it is this
 * cancel's when one of the cancel's own rows made it, or a failed-later row of
 * this cancel did (its retry failed too). Which row made it is what the writer
 * recorded on the row (`madeByOperationId`: by metadata, and among several
 * failed-later rows, which all send the same, by the slice it fills);
 * a row raised before #4166 is read by the slice the refund fills as the
 * payment stood before it failed (`cardRefundPaymentBeforeFailure`). Each is
 * told by the last row of its chain, debt by debt where it had paid several
 * (`debtsOfRaisedRow`), and only where the cancel's row is closed: made (its event covers its whole plan), or paid another way, where only a
 * refund that close counted is told - made by Stripe by the close - and dated
 * only if recorded by it, as its event was (`dated`). Read only where one of
 * the cancel's rows closed. `madeByRow`: what each cancel row's counted failed
 * refunds were, for its close's made figure, which no longer counts them.
 * #5535 (`INV-PAY-176`): a part whose dashboard-refund match was undone after its
 * row closed is told here too, by the row that owes it again (`undoneMatchParts`):
 * the closed row's event and made figure counted it the same way.
 */
async function readFailedLaterCardRefunds(
  bookingId: string,
  standings: ReadonlyArray<{ row: Pick<CancelCardRefundRow, "id" | "idempotencyKey" | "amountCents" | "succeededAt" | "allocationPlan">; state: CardRefundState }>,
  store: CardRefundStore,
  restsOf: StillOwedRestsOf,
): Promise<{ parts: FailedLaterCardRefund[]; madeByRow: Map<string, number> }> {
  const none = { parts: [], madeByRow: new Map<string, number>() };
  const closed = standings.filter(({ state }) => state === "settled" || state === "paid-another-way");
  if (closed.length === 0) return none;
  const rows = await store.paymentRecoveryOperation.findMany({
    // On `@@index([bookingId])`; exact, and the key's own rule decides (#4146).
    where: { bookingId, idempotencyKey: exactPrefix(CARD_REFUND_FAILED_LATER_RECOVERY_PREFIX) },
    select: CANCEL_CARD_REFUND_ROW_SELECT,
  });
  const failed = (rows ?? []).flatMap((row) => {
    const refundId = cardRefundFailedLaterRefundId(row.idempotencyKey);
    return refundId ? [{ row, refundId }] : [];
  });
  const undoneOf = new Map(
    (await Promise.all([...closed, ...failed].map(async ({ row }) => [row.id, undoneMatchCents(row.allocationPlan) > 0 ? await restsOf(row.id, "undone-answer") : undefined] as const)))
      .flatMap(([id, rests]) => (rests ? [[id, rests] as const] : [])),
  );
  if (failed.length === 0 && undoneOf.size === 0) return none;
  const payments = await store.payment.findMany({
    where: { id: { in: [...new Set([...failed.map(({ row }) => row.paymentId), ...[...undoneOf.values()].flatMap(({ made }) => made.map((each) => each.paymentId))])] } },
    select: { id: true, status: true, amountCents: true, refundedAmountCents: true, ...netCollectedCardRefundSelect },
  });
  const paymentOf = (paymentId: string) => payments.find((each) => each.id === paymentId);
  // #5535: a refund made on the row owing an undone match again is that cancel row's too.
  const rootOf = new Map(closed.flatMap(({ row }) => [row.id, ...(undoneOf.get(row.id)?.made ?? []).map((each) => each.id)].map((id) => [id, row.id] as const)));
  const chain = [...closed, ...failed].map(({ row }) => row);
  // Each failed-later row's debts. `INV-PAY-190`: a refund made by hand can have paid several card refunds, so one row can owe more than
  // this cancel's. Of this cancel's: the cancel row it came off (`root`), and the row raised for the refund that one made (`head`).
  const failedDebts = failed.map(({ row }) => ({
    row,
    debts: debtsOfRaisedRow(row, { rows: chain, payment: paymentOf(row.paymentId) }).map((debt) => {
      const at = debt.makers.findIndex((id) => rootOf.has(id));
      return at < 0 ? { ...debt, root: null, head: null } : { ...debt, root: rootOf.get(debt.makers[at]!)!, head: { id: at === 0 ? row.id : debt.makers[at - 1]!, madeByRoot: debt.makers[at] === rootOf.get(debt.makers[at]!) } };
    }),
  }));
  const parts: FailedLaterCardRefund[] = [];
  const madeByRow = new Map<string, number>();
  for (const { row, state } of closed) {
    const undone = undoneOf.get(row.id);
    if (!undone) continue;
    parts.push(...undoneMatchParts(undone, payments));
    if (state === "paid-another-way") madeByRow.set(row.id, undoneMatchCents(row.allocationPlan));
  }
  const sumOf = (debts: ReadonlyArray<{ amountCents: number }>) => debts.reduce((sum, debt) => sum + debt.amountCents, 0);
  const counted = new Set<string>();
  for (const { row, debts } of failedDebts) {
    // What was paid of a row and failed later too is told by the row that owes that retry.
    const movedCents = sumOf(failedDebts.flatMap((each) => each.debts).filter(({ makers }) => makers[0] === row.id));
    if (movedCents >= row.amountCents) continue;
    const { paidCents } = centsMade(debts);
    for (const { root, head } of debts.filter((debt, index) => debt.root !== null && debts.findIndex((each) => each.root === debt.root && each.head?.id === debt.head?.id) === index)) {
      const close = closed.find((each) => each.row.id === root);
      if (!close || head === null) continue;
      const isOurs = (debt: (typeof debts)[number]) => debt.root === root && debt.head?.id === head.id;
      let dated = true;
      if (close.state === "paid-another-way" && head.madeByRoot) {
        // F2: only what that close counted - its made figure and its event - is told, and added back.
        const failure = failed.find((each) => each.row.id === head.id);
        const refund = failure && paymentOf(failure.row.paymentId)?.refunds.find((each) => each.stripeRefundId === failure.refundId);
        const closedAt = close.row.succeededAt?.getTime() ?? Number.POSITIVE_INFINITY;
        if (!refund || (refund.stripeCreatedAt ?? refund.createdAt).getTime() > closedAt) continue;
        dated = refund.createdAt.getTime() <= closedAt;
        // Once for the refund, though the rows it went on to can each tell a part of it.
        if (!counted.has(`${close.row.id}/${head.id}`)) madeByRow.set(close.row.id, (madeByRow.get(close.row.id) ?? 0) + sumOf((failedDebts.find((each) => each.row.id === head.id)?.debts ?? []).filter(isOurs)));
        counted.add(`${close.row.id}/${head.id}`);
      }
      const { state, record } = await cardRefundRowState(row, store);
      // #4516 (round-3 review 1): a part close's rest still owed is a part of its own, said where it stands; round-4
      // review 1: one made by card since is a part of its own too, made, by what its slices took.
      const rests = record ? await restsOf(row.id) : undefined;
      const owedCents = Math.min(rests?.owed?.amountCents ?? 0, row.amountCents);
      const restMadeCents = Math.min(madeByRows(rests?.made ?? [], payments), row.amountCents - owedCents);
      const told = record ? paidAnotherWayCloseCents(record, row.amountCents) : undefined;
      // #5535: the row closed on a dashboard refund whose match was undone since: that part is told by the row owing it again.
      const undone = undoneOf.get(row.id);
      const undoneCents = undone ? undoneMatchCents(row.allocationPlan) : 0;
      if (undone) parts.push(...undoneMatchParts(undone, payments).map((part) => ({ ...part, ...(dated ? {} : { dated }) })));
      // This cancel's part of each figure: what the card paid from the row's front, a bank payment behind that and what moved on, and
      // what is unpaid from the back (`debtsOfRaisedRow`).
      const ours = (from: number, cents: number) => centsOnDebts(debts, isOurs, from, cents);
      const restFrom = row.amountCents - owedCents - restMadeCents - undoneCents;
      const unpaidCents = (told?.unpaidCents ?? 0) + (rests?.unpaidCents ?? 0);
      const behindMade = paidCents + movedCents;
      const cardCents = ours(0, paidCents);
      // Paid by card on a row still open for the rest, or closed by a bank payment of the rest: a part of its own, made.
      const besideCents = state === "settled" ? 0 : cardCents;
      if (besideCents > 0) parts.push({ amountCents: besideCents, state: "settled", ...(dated ? {} : { dated }) });
      const mainCents = cardCents - besideCents + ours(behindMade, Math.max(0, restFrom - behindMade));
      if (mainCents > 0) parts.push({
        amountCents: mainCents,
        state,
        ...(dated ? {} : { dated }),
        ...(state === "settled" ? { madeAt: row.succeededAt } : {}),
        ...(told ? { paidBackCents: ours(behindMade, told.paidBackCents + (rests?.paidBackCents ?? 0)), unpaidCents: ours(restFrom - unpaidCents, unpaidCents) } : {}),
      });
      const oursOwedCents = ours(row.amountCents - owedCents, owedCents);
      const oursMadeCents = ours(row.amountCents - owedCents - restMadeCents, restMadeCents);
      if (oursOwedCents > 0 && rests?.owed) parts.push({ amountCents: oursOwedCents, state: rests.owed.state, ...(dated ? {} : { dated }) });
      if (oursMadeCents > 0) parts.push({ amountCents: oursMadeCents, state: "settled", ...(dated ? {} : { dated }) });
    }
  }
  return { parts, madeByRow };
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
    .map((row) => parseRefundAllocationPlan(row.allocationPlan)?.reduce((sum, slice) => sum + slice.amountCents, 0) ?? row.amountCents);
  return planned.length > 0 && planned.every((cents) => typeof cents === "number") ? { cardRefundPlanCents: planned.reduce((sum, cents) => sum + cents, 0) } : {};
}

import type {
  PaymentRecoveryOperationStatus,
  PaymentRecoveryOperationType,
} from "@prisma/client";

import {
  getRemainingRefundableCents,
  type BookingPaymentState,
} from "@/lib/booking-payment-state";
import { debtsNamedByAnswers, refundsPlacedByMarkOnly, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { compareCardRefundOperations, compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import {
  cardRefundFailedLaterRefundId,
  isRowOfFailedCardRefund,
  isRowRaisedForAPerson,
  cardRefundOperationRefundMetadata,
  isGroupSettlementRefundRecoveryKey,
} from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { isUnmadeSlice, parseRefundAllocationPlan, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/**
 * #3372 (owner, 7 Oct 2026: "count in both"): CARD REFUNDS STARTED BUT NOT YET
 * PAID BY STRIPE. A refund-type `PaymentRecoveryOperation` that has not
 * SUCCEEDED - pending, processing, or failed and waiting for a retry or a
 * person - is money the club has decided to send back to a card and has not
 * yet sent. It counts in "Refunds owed" and comes off Net Collected straight
 * away, like a refund owed by hand (`openHandBackOwedCents`). A dead one (its
 * retries spent) keeps counting until the treasurer closes it as paid another
 * way (owner, #3372, 7 Oct 2026: "Count + add close action";
 * `closeCardRefundPaidAnotherWay`).
 *
 * That covers a cancellation's card refund, an approved refund request's, an
 * edit's, an edit review's, a treasurer-approved late capture's, an organiser
 * child's (`INV-PAY-114`) and a superseded intent's (#3340). Not a group
 * organiser-cancel settlement's (`isGroupSettlementRefundRecoveryKey`): see
 * `isOwedCardRefundOperation`. Plain module (a type-only Prisma import), so a
 * client page can import the module that reads it.
 */

/** The operation types that send money back to a card. */
export const CARD_REFUND_RECOVERY_OPERATION_TYPES = [
  "REFUND_BOOKING_MODIFICATION",
  "REFUND_SUPERSEDED_PAYMENT",
] as const satisfies readonly PaymentRecoveryOperationType[];

const SUCCEEDED = "SUCCEEDED" satisfies PaymentRecoveryOperationStatus;
export const SUPERSEDED_REFUND_OPERATION_TYPE = "REFUND_SUPERSEDED_PAYMENT" satisfies PaymentRecoveryOperationType;

/**
 * Every card refund operation, open or closed, as a `PaymentRecoveryOperation`
 * where clause. The net-out reads the CLOSED ones too: a refund a closed
 * operation sent is that operation's, and must not be taken as an open one's
 * (`openCardRefundOwedCents`).
 */
export const CARD_REFUND_OPERATION_WHERE: {
  type: { in: PaymentRecoveryOperationType[] };
} = {
  type: { in: [...CARD_REFUND_RECOVERY_OPERATION_TYPES] },
};

/**
 * The unclosed card refunds, as a `PaymentRecoveryOperation` where clause.
 * "Unclosed" is every status but the terminal SUCCEEDED, so a status added
 * later counts as owed rather than silently dropping out.
 */
export const OPEN_CARD_REFUND_OPERATION_WHERE: {
  status: { not: PaymentRecoveryOperationStatus };
  type: { in: PaymentRecoveryOperationType[] };
} = {
  status: { not: SUCCEEDED },
  ...CARD_REFUND_OPERATION_WHERE,
};

/** Whether a card refund operation is unclosed: `OPEN_CARD_REFUND_OPERATION_WHERE`'s status, for a row already read. */
export function isOpenCardRefundOperationStatus(status: string): boolean {
  return status !== SUCCEEDED;
}

/**
 * #4104: a plan slice that made a refund Stripe failed later: the failure
 * re-planned it (`failedRefundIds`) onto its next key. Whether it was made
 * again since is `cardRefundSliceOwesFailedLaterRefund`.
 */
export function cardRefundSliceRecordsFailedLaterRefund(slice: Pick<RefundAllocationSlice, "failedRefundIds">): boolean {
  return (slice.failedRefundIds?.length ?? 0) > 0;
}

/**
 * #4104, #4221: a re-planned slice its row still owes: not made again since
 * (`madeRefundId`, the mark a slice made beside a refusal keeps). On an open
 * row, the runner sends it again; on a dead one, the treasurer pays it.
 */
export function cardRefundSliceOwesFailedLaterRefund(slice: Pick<RefundAllocationSlice, "failedRefundIds" | "madeRefundId">): boolean {
  return cardRefundSliceRecordsFailedLaterRefund(slice) && !slice.madeRefundId;
}

/**
 * #4104, #4312 (`INV-SSOT`): THE REFUNDS STRIPE FAILED LATER THAT ONE SLICE IS
 * SENT FOR - the one spelling, per slice, of the two links #4104 keeps: every
 * slice of a row of its own (`card_refund_failed_later_<refund>`, the key names
 * it) and a re-planned slice's `failedRefundIds`. Empty for a slice sent for
 * nothing that failed. Every per-slice reader asks it - the pairing, the mark,
 * the failed-later owner and the paid-another-way cover. A question about the
 * whole row (is it a row of its own, and so owed at its amount) reads the key
 * itself (`cardRefundFailedLaterRefundId`).
 */
export function cardRefundSliceFailedRefundIds(
  operation: { idempotencyKey: string },
  slice: Pick<RefundAllocationSlice, "failedRefundIds">,
): string[] {
  const byKey = cardRefundFailedLaterRefundId(operation.idempotencyKey);
  return [...new Set([...(byKey ? [byKey] : []), ...(slice.failedRefundIds ?? [])])];
}

/**
 * #4525 (Ledger M13): every refund Stripe failed later that a whole row is sent
 * for - the one its key names, and each slice's (`cardRefundSliceFailedRefundIds`).
 * A failed-later reversal invoice's manifest names its R13 from this.
 */
export function cardRefundRowFailedRefundIds(operation: { idempotencyKey: string; allocationPlan?: unknown }): string[] {
  const byKey = cardRefundFailedLaterRefundId(operation.idempotencyKey);
  const slices = parseRefundAllocationPlan(operation.allocationPlan ?? null) ?? [];
  return [...new Set([...(byKey ? [byKey] : []), ...slices.flatMap((slice) => cardRefundSliceFailedRefundIds(operation, slice))])];
}

/**
 * #4104 review (CM), #4312 round 8 (`INV-SSOT`): whether a Stripe refund
 * carries exactly the metadata this row's runner sends
 * (`cardRefundOperationRefundMetadata`), with optional per-slice evidence
 * (`INV-PAY-147`) - no door key missing, no unrelated key extra. The one
 * test of "this row's runner could have sent it": a refund another door or the
 * Stripe dashboard made never passes it.
 */
export function carriesCardRefundOperationMetadata(
  operation: Parameters<typeof cardRefundOperationRefundMetadata>[0],
  metadata: Record<string, string> | null | undefined,
): boolean {
  const expected = Object.entries(cardRefundOperationRefundMetadata(operation));
  const actual = metadata ?? {};
  return Object.keys(actual).filter((key) => key !== REFUND_SLICE_KEY_METADATA).length === expected.length &&
    expected.every(([key, value]) => actual[key] === value);
}

/**
 * #4368 review F3 (`INV-SSOT`): a refund this row's door made with no slice
 * evidence (`INV-PAY-147`) - its metadata (`carriesCardRefundOperationMetadata`)
 * and no `refundSliceKey`: made before slices carried their key, or by an
 * unkeyed send. No slice key can tie it to a slice, so only a mark or a
 * reader that knows its one request can (a superseded intent's first request,
 * `superseded-first-request-answer.ts`; "Try the card again"'s refusal,
 * `unadoptedOwnStripeRefunds`).
 */
export function isOwnUnstampedCardRefund(
  operation: Parameters<typeof cardRefundOperationRefundMetadata>[0],
  metadata: Record<string, string> | null | undefined,
): boolean {
  return carriesCardRefundOperationMetadata(operation, metadata) && !metadata?.[REFUND_SLICE_KEY_METADATA];
}

/**
 * #4312 round 7 (#4104, `INV-ADDPAY-047`): WHICH REFUNDS STRIPE FAILED LATER A
 * REFUND WAS SENT AGAIN FOR, by the record the recovery replay keeps and by
 * nothing else. The replay sends a slice for its failures
 * (`cardRefundSliceFailedRefundIds`) and marks that slice with the refund
 * Stripe made for it (`madeRefundId`, `refundPlanOrRetryRefusals`), so the
 * refund a slice is marked with answers that slice's failures. A refund no
 * slice is marked with - one made in the Stripe dashboard, say - answers none,
 * whatever its charge, amount or time.
 *
 * THE CHAIN. A failure that was itself a re-send passes on what it answered:
 * the slice marked with it lists its own failures, which join the answer. A
 * slice re-planned while its row is open loses its mark and lists the failed
 * re-send with the earlier failures (`card-refund-failed-later.ts`), so either
 * way each failure is reached once. Pure; every card refund row of the payment,
 * open or closed, as read.
 */
export function cardRefundFailuresAnsweredBy(
  operations: ReadonlyArray<{ idempotencyKey: string; allocationPlan: unknown }>,
  stripeRefundId: string,
): string[] {
  const marked = operations.flatMap((operation) =>
    (parseRefundAllocationPlan(operation.allocationPlan) ?? []).flatMap((slice) =>
      slice.madeRefundId ? [{ madeRefundId: slice.madeRefundId, failed: cardRefundSliceFailedRefundIds(operation, slice) }] : [],
    ),
  );
  const answered: string[] = [];
  const seen = new Set([stripeRefundId]);
  const toWalk = [stripeRefundId];
  for (let refundId = toWalk.shift(); refundId !== undefined; refundId = toWalk.shift()) {
    for (const slice of marked) {
      if (slice.madeRefundId !== refundId) continue;
      for (const failed of slice.failed.filter((id) => !seen.has(id))) {
        seen.add(failed);
        answered.push(failed);
        toWalk.push(failed);
      }
    }
  }
  return answered;
}

export { parseRefundAllocationPlan };

/**
 * #4117: what a card refund operation still has to send, by its own record:
 * its amount less the slices its plan marks made (`madeRefundId`). A marked
 * slice was made by Stripe and is never sent again, though the amount keeps
 * it (the cancellation's, the runner's and a refund request's rows). A row
 * with no marked slice reads its amount, exactly as before. Not the owed
 * figure: that also nets the refunds recorded since (`openCardRefundOwedByOperation`).
 */
export function cardRefundOperationUnmadeCents(operation: { amountCents: number; allocationPlan?: unknown }): number {
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  const madeCents = (plan ?? []).reduce((sum, slice) => sum + (slice.madeRefundId ? slice.amountCents : 0), 0);
  return Math.max(0, operation.amountCents - madeCents);
}

/** A card refund operation, as the owed figure reads it. */
export interface CardRefundOperationRow {
  id: string;
  type: string;
  status: string;
  idempotencyKey: string;
  amountCents: number;
  allocationPlan: unknown;
  paymentTransactionId: string | null;
  createdAt: Date;
  /**
   * When it closed; null while open (and on a row closed before the column was
   * written). A closed operation takes no refund recorded after it.
   */
  succeededAt: Date | null;
}

/** A refund recorded on the payment (`PaymentRefund`), as the net-out reads it. */
export interface RecordedCardRefundRow {
  /** Stripe's refund id: a plan slice marked with it (`madeRefundId`) is filled by this refund (#4117). */
  stripeRefundId: string;
  paymentTransactionId: string | null;
  amountCents: number;
  status: string;
  /** When the app recorded it. */
  createdAt: Date;
  /**
   * When Stripe made it (whole seconds); null or absent on a row that never
   * carried it. A refund Stripe made before a close and the app recorded after
   * it is still the closed operation's (#3924 round 5, concurrency F2).
   */
  stripeCreatedAt?: Date | null;
}

/** What the attribution of recorded refunds to card refund rows reads of a payment (`attributeRecordedRefunds`). */
export interface CardRefundAttributionRow {
  recoveryOperations: ReadonlyArray<CardRefundOperationRow>;
  refunds: ReadonlyArray<RecordedCardRefundRow>;
  /** #5535: what an officer has said a dashboard refund paid (`refundsPlacedByMarkOnly`). */
  dashboardRefundAnswers: ReadonlyArray<CardRefundLiveAnswerRow>;
}

/** A payment as `openCardRefundOwedCents` reads it. */
export type CardRefundOwedPaymentRow = BookingPaymentState & CardRefundAttributionRow;

/**
 * Whether a card refund operation's money belongs to the payment it hangs on.
 *
 * NOT A GROUP ORGANISER-CANCEL SETTLEMENT'S (#3924 money review, F3). That row
 * (`enqueueGroupSettlementRefundRecovery`) is only written for a settlement
 * whose `{childId: cents}` plan was frozen before #3653 - every later organiser
 * cancel refunds each child with its own operation, which this does read. Its
 * `paymentId` is an anchor for the schema FK and nothing else: the refund is one
 * Stripe refund for the whole group, out of the settlement's combined intent,
 * owed to the CHILDREN in that plan. Counted against the anchor payment it would
 * take another booking's money off that booking, capped at whatever that
 * payment happened to hold. Attributing it per child would need the frozen plan
 * and every child's refund mirror on every Net Collected read, for a legacy
 * row; it is left out, and the stuck-states page still lists it if its retries
 * run out.
 */
export function isOwedCardRefundOperation(operation: Pick<CardRefundOperationRow, "type" | "idempotencyKey">): boolean {
  return (
    (CARD_REFUND_RECOVERY_OPERATION_TYPES as readonly string[]).includes(operation.type) &&
    !isGroupSettlementRefundRecoveryKey(operation.idempotencyKey)
  );
}

/** One slice of an operation, as the net-out fills it, with what the plan says of its debt (`RefundAllocationSlice`). */
export interface CardRefundSlice extends Pick<RefundAllocationSlice, "failedRefundIds" | "owedAgain" | "undoneRefundId" | "countedAtClose"> {
  /** "" on a ledger refund with no plan yet: it names no transaction. */
  paymentTransactionId: string;
  amountCents: number;
  /**
   * A plan slice is filled only by a refund of EXACTLY its amount: Stripe answers
   * a slice's key with one refund of the slice's amount, so a refund of any other
   * amount is not this slice's. A superseded intent's slice is not exact - see
   * `operationSlices`.
   */
  exact: boolean;
  filledCents: number;
  /**
   * #4083/#4102: the Stripe refund that made this slice, on an attempt that met
   * a refusal. Filled by exactly that recorded refund, whenever it was made.
   */
  madeRefundId?: string;
  /** #4083: the key generation it moved to after Stripe refused it: it was refused, so is certainly unmade. */
  stripeKeySuffix?: string;
}

/**
 * The slices an operation still has to send, with nothing filled yet.
 *
 * - A frozen plan (#1097): each slice is replayed under its own Stripe key, so
 *   what the operation still owes is the plan's unsent slices. A slice marked
 *   made (`madeRefundId`) is filled by that refund alone (`attributeRecordedRefunds`).
 * - A superseded intent's refund (#3340): the whole of one transaction goes
 *   back, and the worker sends whatever that transaction still holds, up to the
 *   operation's amount (`processRefundSupersededPaymentOperation`). Any refund
 *   on that transaction after the operation was raised is therefore progress
 *   on it, whoever made it.
 * - A ledger refund with no plan yet has sent nothing (the plan is persisted
 *   before its first Stripe call): one unfillable slice of its amount, which the
 *   per-payment cap bounds, as the worker's own derivation is.
 */
function operationSlices(operation: CardRefundOperationRow): CardRefundSlice[] {
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  if (plan) {
    return plan.map((slice) => ({ ...slice, exact: true, filledCents: 0 }));
  }
  if (operation.type === SUPERSEDED_REFUND_OPERATION_TYPE && operation.paymentTransactionId) {
    return [
      {
        paymentTransactionId: operation.paymentTransactionId,
        amountCents: operation.amountCents,
        exact: false,
        filledCents: 0,
      },
    ];
  }
  return [{ paymentTransactionId: "", amountCents: operation.amountCents, exact: true, filledCents: 0 }];
}

/** Whether a slice takes this refund, of which `leftCents` is not yet placed. A marked slice takes only its own; one whose debt moved to another row takes none (#5535). The dashboard-answer match reads it too (INV-PAY-176). */
export function sliceTakes(
  slice: Pick<CardRefundSlice, "madeRefundId" | "paymentTransactionId" | "filledCents" | "amountCents" | "exact" | "owedAgain">,
  refund: Pick<RecordedCardRefundRow, "paymentTransactionId" | "amountCents">,
  leftCents: number,
): boolean {
  if (!isUnmadeSlice(slice) || slice.paymentTransactionId !== refund.paymentTransactionId) return false;
  if (slice.filledCents >= slice.amountCents) return false;
  return slice.exact
    ? leftCents === refund.amountCents && refund.amountCents === slice.amountCents
    : true;
}

/**
 * ALP-1203 (`INV-PAY-190`): the slices a refund pays together, where it is of exactly all that a row raised for a person still owes on its
 * charge. Such a row keeps a slice for each debt, and one of several debts is never sent by the app: whoever pays it back may do so in
 * one sum. The dashboard-answer match asks wherever this could come to hold (`couldPayInOneSum`).
 */
function slicesPaidInOneSum(operation: Pick<CardRefundOperationRow, "idempotencyKey">, slices: readonly CardRefundSlice[], refund: RecordedCardRefundRow, leftCents: number): readonly CardRefundSlice[] {
  if (!isRowRaisedForAPerson(operation.idempotencyKey) || leftCents !== refund.amountCents) return [];
  const owing = slices.filter((slice) => isUnmadeSlice(slice) && slice.paymentTransactionId === refund.paymentTransactionId && slice.filledCents < slice.amountCents);
  return owing.reduce((cents, slice) => cents + slice.amountCents - slice.filledCents, 0) === leftCents ? owing : [];
}

/** When Stripe made a refund: its own time where recorded, else when the app recorded it. */
export function stripeMadeAt(refund: Pick<RecordedCardRefundRow, "createdAt" | "stripeCreatedAt">): Date {
  return refund.stripeCreatedAt ?? refund.createdAt;
}

/** An instant's whole second, as Stripe dates a refund. The one floor every card-refund window reads. */
export function stripeSecondOf(at: Date): number {
  return Math.floor(at.getTime() / 1000);
}

/** An instant floored to its whole second, in milliseconds. */
function flooredToSecond(at: Date): number {
  return stripeSecondOf(at) * 1000;
}

/**
 * Whether an operation can take a refund: one MADE BY STRIPE at or after it
 * was raised and, once it closed, at or before its close. Also the window of a
 * re-send `charge.refunded` records before its slice is marked
 * (`unmarkedResendSlicesFor`, #4312 round 8).
 *
 * - One clock at both ends (#3924 round 7, money M3): the raised end reads
 *   Stripe's time too, against the raise floored to its second, so a refund
 *   Stripe made before the operation existed - a dashboard refund the app
 *   recorded late - is never the operation's, and one the operation asked for
 *   in the second it was raised still is.
 *
 * - The close bound (#3924 round-4 money review, M4): a closed operation's
 *   slices stop at its close, so a refund Stripe made later - another
 *   operation's retry - is never a closed operation's.
 * - Read against Stripe's own time, not the app's (#3924 round 5, concurrency
 *   F2): a refund an operation asked for, whose answer was lost (a timeout), is
 *   made by Stripe BEFORE the treasurer closes the operation as paid another
 *   way and recorded by the `charge.refunded` sync AFTER it. It is still that
 *   operation's, and so not an older open operation's same-amount slice; it is
 *   money the member was paid twice (`cardRefundSentAfterPaidAnotherWay`).
 *
 * A row closed before `succeededAt` was written has no close bound, as before.
 * STATED LIMIT: Stripe dates a refund in whole seconds, so a refund Stripe made
 * in the same second as a close, just after it, reads as made before it; and
 * one made in the second an operation was raised, just before it, reads as
 * made after it. A refund with no Stripe time is read at when the app recorded it.
 */
export function operationWindowTakes(
  operation: Pick<CardRefundOperationRow, "createdAt" | "status" | "succeededAt">,
  refund: Pick<RecordedCardRefundRow, "createdAt" | "stripeCreatedAt">,
): boolean {
  if (!madeSince(operation.createdAt, refund)) return false;
  if (operation.status !== SUCCEEDED || operation.succeededAt === null) return true;
  return stripeMadeAt(refund).getTime() <= operation.succeededAt.getTime();
}

/** The raised end of that window alone: Stripe made it no earlier than a debt was raised, whenever its row closed. */
export const madeSince = (raisedAt: Date, refund: Pick<RecordedCardRefundRow, "createdAt" | "stripeCreatedAt">) => flooredToSecond(raisedAt) <= stripeMadeAt(refund).getTime();

/** #5535 (`INV-SSOT`): the same of a slice, which can be older than its row: an Undo's row owes a debt first raised at `owedSince`. */
export const madeSinceSliceOwed = (rowRaisedAt: Date, owedSince: Date | undefined, refund: Pick<RecordedCardRefundRow, "createdAt" | "stripeCreatedAt">) =>
  madeSince(rowRaisedAt, refund) || (owedSince !== undefined && madeSince(owedSince, refund));

/**
 * Every card refund operation on one payment with its slices, each filled by
 * the refunds already recorded on the payment that are its own.
 *
 * WHICH RECORDED REFUND IS WHOSE (#3924 money review, F1 and F2). A refund's
 * `PaymentRefund` row and its `refundedAmountCents` are written slice by slice,
 * BEFORE the operation closes (`refundPaymentTransactions`, then
 * `completePaymentRecoveryOperation`), and a partial failure leaves an operation
 * open with some slices sent. A row carries no link to the operation that sent
 * it, so each is matched by what a slice's own refund must look like: on that
 * slice's transaction, of exactly its amount, inside the operation's window
 * (`operationWindowTakes`: made by Stripe no earlier than it was raised and,
 * once it closed, no later than its close). A refund made BEFORE an operation
 * was raised is never its: every writer that raises one after a partial
 * inline refund carries only the remainder, or marks what was made. All seven
 * pre-persisted doors - the appeal, the cancellation, a booking edit, the edit
 * financial review, the duplicate capture, the capacity race and the
 * treasurer-approved late capture - persist their plan before Stripe is asked
 * and mark every made slice with its refund, on close and on the runner's
 * success (`settlePrePersistedCardRefundRow`, `SETTLED_PRE_PERSISTED_DOORS`;
 * ALP-921, ALP-1006, ALP-1012), as an equal appeal's row can be raised while
 * their refund is in flight. Other rows' slices are marked beside a refusal, on
 * a failure's re-send, by a runner attempt that throws partway, by the resend
 * preflight for a refund made under its key (#4102, #4312), or by "Nothing left owed" (#5535).
 *
 * A MARKED SLICE (`madeRefundId`, #4083, #4102) is filled first, by the
 * recorded refund with exactly that Stripe id, whenever Stripe made it - a
 * pre-persisted door marks it after its inline attempt - and that refund then
 * leaves the pool, so it can fill nothing else (an older row's slice of the
 * same transaction and amount included) but another slice marked with it, up to its own cents (ALP-1203).
 * A marked slice whose refund is not recorded as made stays unfilled, and owed. Each other row fills at most one slice, or all of a row raised for a person that it
 * pays in one sum (`slicesPaidInOneSum`), and goes to the operation raised MOST
 * RECENTLY before it with a slice it fits - so a later operation's own refund,
 * open or closed, is never taken as an older open one's progress. A tie on
 * when rows were raised, or on when refunds were recorded, is broken by one
 * fixed order (`compareCardRefundOperations`, `compareRecordedCardRefunds`,
 * #4284), never by the order the rows arrive in. Every card
 * refund operation on the payment takes part, closed ones included, though only
 * open ones owe.
 *
 * So an unrelated later refund of a different amount nets nothing. One of
 * exactly a still-unsent slice's amount, on its transaction, made with no
 * operation behind it (a refund in the Stripe dashboard, an inline refund that
 * succeeded first time) is taken as that slice: for a refund the treasurer made
 * in the dashboard to settle a dead operation, that is the truth. Unless an
 * officer has said otherwise (#5535, `refundsPlacedByMarkOnly`): a refund whose
 * match was undone, that paid none of the debts, or that they named a debt for, fills no exact slice here but by its mark.
 * A slice a bank close counted a refund on (`countedAtClose`, ALP-1203) takes no other by its amount once that slice is accounted for: an
 * answer names a refund for it, or its failed refund is owed again on a row of its own. An equal one that stands then still pays the debt
 * it paid before. Until then nothing else says who paid that slice, and the debt an equal one leaves is owed.
 */
export function cardRefundSlicesByOperation(
  payment: CardRefundOwedPaymentRow,
): ReadonlyArray<{ operation: CardRefundOperationRow; slices: ReadonlyArray<CardRefundSlice> }> {
  if (!payment.recoveryOperations.some((operation) => isOwedCardRefundOperation(operation) && operation.status !== SUCCEEDED)) {
    return payment.recoveryOperations
      .filter(isOwedCardRefundOperation)
      .map((operation) => ({ operation, slices: operationSlices(operation) }))
      .sort((left, right) => compareCardRefundOperations(left.operation, right.operation));
  }
  return attributeRecordedRefunds(payment).operations;
}

/** A refund the attribution reads: recorded as made, on a transaction. */
export const isCountedCardRefund = (refund: RecordedCardRefundRow) => refund.paymentTransactionId !== null && isRecordedRefundStatus(refund.status);

/** A refund this app first recorded after a row closed paid nothing that close counted, though the row may be marked with it since (`markOwnRefundsOnMovedDebts`). */
export const recordedAfterClose = (row: { succeededAt: Date | null }, recordedAt: Date | null) =>
  row.succeededAt !== null && recordedAt !== null && recordedAt.getTime() > row.succeededAt.getTime();

/**
 * The attribution `cardRefundSlicesByOperation` describes, run whether or not
 * any operation is open, with the cents each closed operation took from refunds
 * the app recorded AFTER its close (`lateCentsByOperation`).
 */
export function attributeRecordedRefunds(
  payment: CardRefundAttributionRow,
  /** #4104: told which slice each recorded refund filled, and with how much (`cardRefundSliceFilledBy`). */
  onFill?: (refund: RecordedCardRefundRow, operation: CardRefundOperationRow, sliceIndex: number, cents: number) => void,
): {
  operations: Array<{ operation: CardRefundOperationRow; slices: CardRefundSlice[] }>;
  lateCentsByOperation: Map<string, number>;
} {
  const operations = payment.recoveryOperations
    .filter(isOwedCardRefundOperation)
    .map((operation) => ({ operation, slices: operationSlices(operation) }))
    .sort((left, right) => compareCardRefundOperations(left.operation, right.operation));
  const lateCentsByOperation = new Map<string, number>();
  const recorded = payment.refunds.filter(isCountedCardRefund);
  // The refunds a slice is marked with, and what is left of each: one can have repaid several debts (`card-refund-part-repaid.ts`).
  const leftOfMarked = new Map<RecordedCardRefundRow, number>();
  // #4104: a refund Stripe failed later whose debt was handed to a row of its
  // own (`card_refund_failed_later_<refund>`) is that row's to owe, never this one's.
  const handedOver = new Set(
    payment.recoveryOperations.flatMap((operation) => {
      const refundId = cardRefundFailedLaterRefundId(operation.idempotencyKey);
      return refundId ? [refundId] : [];
    }),
  );
  // `INV-PAY-190`: a refund a bank close counted on a slice, which an officer has since said repaid that row, pays that slice as a mark does.
  const named = debtsNamedByAnswers(payment.dashboardRefundAnswers);
  for (const { operation, slices } of operations) {
    for (const [sliceIndex, slice] of slices.entries()) {
      const paidBy = slice.madeRefundId ?? (!slice.owedAgain && named.get(slice.countedAtClose ?? "") === operation.id ? slice.countedAtClose : undefined);
      if (paidBy && handedOver.has(paidBy)) {
        slice.filledCents = slice.amountCents;
        continue;
      }
      const refund = paidBy ? recorded.find((each) => each.stripeRefundId === paidBy) : undefined;
      if (!refund) continue;
      const left = leftOfMarked.get(refund) ?? Math.max(0, refund.amountCents);
      if (leftOfMarked.has(refund) && left <= 0) continue;
      slice.filledCents = Math.min(slice.amountCents, left);
      leftOfMarked.set(refund, left - slice.filledCents);
      onFill?.(refund, operation, sliceIndex, slice.filledCents);
      if (recordedAfterClose(operation, refund.createdAt)) {
        lateCentsByOperation.set(operation.id, (lateCentsByOperation.get(operation.id) ?? 0) + slice.filledCents);
      }
    }
  }
  const byMarkOnly = refundsPlacedByMarkOnly(payment.dashboardRefundAnswers);
  // What is known of a row's refunds: those an answer names it for, and those that failed and are owed again on a row of their own.
  const known = [
    ...[...named].map(([refundId, operationId]) => ({ operationId, refundId, cents: payment.refunds.find((each) => each.stripeRefundId === refundId)?.amountCents ?? 0 })),
    ...payment.recoveryOperations.flatMap((raised) => {
      const refundId = cardRefundFailedLaterRefundId(raised.idempotencyKey);
      return refundId === null ? [] : (parseRefundAllocationPlan(raised.allocationPlan) ?? []).map((slice) => ({ operationId: slice.madeByOperationId, refundId, cents: slice.amountCents }));
    }),
  ];
  /** Whether one of them accounts for the slice: the refund counted on it, or one of its cents at least that no other slice of the row has. */
  const accountedFor = (row: { operation: CardRefundOperationRow; slices: CardRefundSlice[] }, slice: CardRefundSlice) =>
    known.some(({ operationId, refundId, cents }) => operationId === row.operation.id && (refundId === slice.countedAtClose ||
      (cents >= slice.amountCents && !row.slices.some((other) => other.madeRefundId === refundId || other.countedAtClose === refundId))));
  /** Fills what the refund pays, newest row first; whether it paid anything. */
  const place = (refund: RecordedCardRefundRow): boolean => {
    let leftCents = Math.max(0, refund.amountCents);
    for (let index = operations.length - 1; index >= 0 && leftCents > 0; index -= 1) {
      const candidate = operations[index];
      if (!candidate || !operationWindowTakes(candidate.operation, refund)) continue;
      const open = candidate.slices.filter((each) => !(each.exact && byMarkOnly.has(refund.stripeRefundId)) && ((each.countedAtClose ?? refund.stripeRefundId) === refund.stripeRefundId || !accountedFor(candidate, each)));
      const slice = open.find((each) => sliceTakes(each, refund, leftCents));
      for (const taking of slice ? [slice] : slicesPaidInOneSum(candidate.operation, open, refund, leftCents)) {
        const takenCents = Math.min(leftCents, taking.amountCents - taking.filledCents);
        onFill?.(refund, candidate.operation, candidate.slices.indexOf(taking), takenCents);
        taking.filledCents += takenCents;
        leftCents -= takenCents;
        if (recordedAfterClose(candidate.operation, refund.createdAt)) {
          lateCentsByOperation.set(candidate.operation.id, (lateCentsByOperation.get(candidate.operation.id) ?? 0) + takenCents);
        }
      }
    }
    return leftCents < refund.amountCents;
  };
  // One that paid nothing is tried once more: one recorded after it may have left a raised row owing exactly its cents.
  recorded.filter((refund) => !leftOfMarked.has(refund)).sort(compareRecordedCardRefunds).filter((refund) => !place(refund)).forEach(place);
  return { operations, lateCentsByOperation };
}

/**
 * #4104: the slice a recorded refund fills, by the attribution the owed figure
 * runs (`attributeRecordedRefunds`) - so a refund Stripe failed later is owed
 * again by the row that counted it as made, not by a second one. The caller
 * passes the payment as it stood before the failure (the refund still counted).
 */
export function cardRefundSliceFilledBy(
  payment: CardRefundOwedPaymentRow,
  stripeRefundId: string,
): { operation: CardRefundOperationRow; sliceIndex: number } | null {
  let owner: { operation: CardRefundOperationRow; sliceIndex: number } | null = null;
  attributeRecordedRefunds(payment, (refund, operation, sliceIndex) => {
    if (refund.stripeRefundId === stripeRefundId && owner === null) owner = { operation, sliceIndex };
  });
  return owner;
}

/**
 * #4104, #4166 (`INV-SSOT`): a payment as it stood before Stripe failed one of
 * its refunds later - that refund still counted (`pending`), and the row owing
 * it again (`card_refund_failed_later_<refund>`) not yet raised, so it cannot
 * take its own refund. What the failed-later writer reads as it raises that
 * row, and what the booking page reads to find which row made the refund.
 */
export function cardRefundPaymentBeforeFailure(payment: CardRefundOwedPaymentRow, stripeRefundId: string): CardRefundOwedPaymentRow {
  return {
    ...payment,
    recoveryOperations: payment.recoveryOperations.filter((operation) => !isRowOfFailedCardRefund(operation, stripeRefundId)),
    refunds: payment.refunds.map((refund) => (refund.stripeRefundId === stripeRefundId ? { ...refund, status: "pending" } : refund)),
  };
}

/**
 * #4166 (`INV-SSOT`): the row that made a refund Stripe failed later, from the plan of the row raised to owe it. An
 * explicit null there says no row made it; a row written before the maker was recorded is read by the attribution instead.
 */
export function failedLaterRefundMaker(payment: CardRefundOwedPaymentRow | undefined, refundId: string, allocationPlan: unknown): string | null {
  const recorded = parseRefundAllocationPlan(allocationPlan)?.[0]?.madeByOperationId;
  if (recorded !== undefined) return recorded;
  return payment ? (cardRefundSliceFilledBy(cardRefundPaymentBeforeFailure(payment, refundId), refundId)?.operation.id ?? null) : null;
}

/**
 * #4145 (`INV-PAY-134`): what the recorded refunds made of one operation's
 * slices - marked or matched, by the attribution the owed figure runs - and
 * when Stripe made the latest of them (`stripeMadeAt`). A slice whose refund
 * failed later and was handed to a row of its own counts nothing: no recorded
 * refund made it.
 */
export function cardRefundMadeForOperation(
  payment: CardRefundOwedPaymentRow,
  operationId: string,
): { madeCents: number; lastMadeAt: Date | null } {
  let madeCents = 0;
  let lastMadeAt: Date | null = null;
  attributeRecordedRefunds(payment, (refund, operation, _sliceIndex, cents) => {
    if (operation.id !== operationId || cents <= 0) return;
    madeCents += cents;
    const madeAt = stripeMadeAt(refund);
    if (lastMadeAt === null || madeAt.getTime() > lastMadeAt.getTime()) lastMadeAt = madeAt;
  });
  return { madeCents, lastMadeAt };
}

/**
 * #4368 review (C): the recorded refunds the attribution the owed figure runs
 * (`attributeRecordedRefunds`) gives each card refund row's slices, by row id -
 * marked or matched, the refunds that paid that row and nothing else. A refund
 * the attribution gives no row is in no entry.
 */
export function cardRefundsAttributedByOperation(
  payment: CardRefundAttributionRow,
): Map<string, RecordedCardRefundRow[]> {
  const byOperation = new Map<string, RecordedCardRefundRow[]>();
  attributeRecordedRefunds(payment, (refund, operation, _sliceIndex, cents) => {
    if (cents <= 0) return;
    const taken = byOperation.get(operation.id) ?? [];
    if (!taken.includes(refund)) taken.push(refund);
    byOperation.set(operation.id, taken);
  });
  return byOperation;
}

/**
 * #3924 round 5 (concurrency F2): what Stripe refunded to the card for each of
 * these closed operations AFTER the treasurer closed it as paid another way -
 * a refund Stripe made before the close and the app recorded after it
 * (`operationWindowTakes`). The member then has that money twice: by card, and
 * by the bank transfer the close recorded. Keyed by operation id; only the ids
 * asked for, and only where something came back.
 */
export function cardRefundSentAfterPaidAnotherWay(
  payment: CardRefundOwedPaymentRow,
  paidAnotherWayOperationIds: ReadonlySet<string>,
): Map<string, number> {
  const late = new Map<string, number>();
  for (const [operationId, cents] of attributeRecordedRefunds(payment).lateCentsByOperation) {
    if (paidAnotherWayOperationIds.has(operationId) && cents > 0) late.set(operationId, cents);
  }
  return late;
}

/** What a slice has still to send, in cents. */
export function unsentSliceCents(slice: CardRefundSlice): number {
  return Math.max(0, slice.amountCents - slice.filledCents);
}

/** #5535: the open rows that have more still to send in one reading of a payment than in the one before it, and by how much. */
export function openRowsOwingMore(before: CardRefundAttributionRow, after: CardRefundAttributionRow): Array<{ operationId: string; cents: number }> {
  const unsent = (payment: CardRefundAttributionRow) =>
    attributeRecordedRefunds(payment).operations
      .filter(({ operation }) => isOpenCardRefundOperationStatus(operation.status))
      .map(({ operation, slices }) => ({ operationId: operation.id, cents: slices.reduce((sum, slice) => sum + unsentSliceCents(slice), 0) }));
  const was = new Map(unsent(before).map(({ operationId, cents }) => [operationId, cents]));
  return unsent(after).map(({ operationId, cents }) => ({ operationId, cents: cents - (was.get(operationId) ?? 0) })).filter(({ cents }) => cents > 0);
}

/**
 * What each of one payment's open card refunds still owes, in cents, keyed by
 * operation id, before the per-payment cap: its slices' unsent parts
 * (`cardRefundSlicesByOperation`).
 */
export function openCardRefundOwedByOperation(payment: CardRefundOwedPaymentRow): Map<string, number> {
  const owed = new Map<string, number>();
  for (const { operation, slices } of cardRefundSlicesByOperation(payment)) {
    if (operation.status === SUCCEEDED) continue;
    owed.set(
      operation.id,
      slices.reduce((sum, slice) => sum + unsentSliceCents(slice), 0),
    );
  }
  return owed;
}

/**
 * What one payment still owes back by card, in cents: its open card refunds'
 * unsent slices (`openCardRefundOwedByOperation`), CAPPED PER PAYMENT at what
 * the payment still holds (`getRemainingRefundableCents`): money cannot be owed
 * back from a payment that no longer has it.
 */
export function openCardRefundOwedCents(payment: CardRefundOwedPaymentRow): number {
  let owedCents = 0;
  for (const cents of openCardRefundOwedByOperation(payment).values()) owedCents += cents;
  return Math.min(owedCents, getRemainingRefundableCents(payment));
}

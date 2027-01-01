/**
 * ALP-1024 (`INV-PAY-118`): WHAT OPEN CARD REFUND ROWS STILL OWE, BY CHARGE.
 *
 * The owed figure (`open-card-refund-owed.ts`) reads per operation and per
 * payment; these read the same slices by the transaction each names, through
 * that module's own attribution (`cardRefundSlicesByOperation`,
 * `unsentSliceCents`) and its one test of an open row
 * (`isOpenCardRefundOperationStatus`). Plain module, as the owed figure's is.
 */
import { refundsPlacedByMarkOnly } from "@/lib/card-refund-live-answers";
import {
  attributeRecordedRefunds,
  cardRefundSlicesByOperation,
  isCountedCardRefund,
  isOpenCardRefundOperationStatus,
  openCardRefundOwedCents,
  operationWindowTakes,
  SUPERSEDED_REFUND_OPERATION_TYPE,
  unsentSliceCents,
  type CardRefundOperationRow,
  type CardRefundOwedPaymentRow,
} from "@/lib/open-card-refund-owed";
import type { SupersededCaptureHeldBackReading } from "@/lib/superseded-capture-hold-back";

/**
 * What open card refund rows still have to send out of each charge, in cents,
 * keyed by transaction id: the unsent part of each slice of every open row
 * `includes` keeps (all by default). A plan-less row's slice names no charge
 * and sums under `""`.
 */
export function openCardRefundUnsentByTransaction(
  payment: CardRefundOwedPaymentRow,
  includes: (operation: CardRefundOperationRow) => boolean = () => true,
): Map<string, number> {
  const unsent = new Map<string, number>();
  for (const { operation, slices } of cardRefundSlicesByOperation(payment)) {
    if (!isOpenCardRefundOperationStatus(operation.status) || !includes(operation)) continue;
    for (const slice of slices) {
      unsent.set(slice.paymentTransactionId, (unsent.get(slice.paymentTransactionId) ?? 0) + unsentSliceCents(slice));
    }
  }
  return unsent;
}

/** Whether an open card refund row's cash is a new card plan's to leave alone: every type but a superseded intent's (`INV-PAY-150` holds that). */
function holdsCardPlanCash(operation: CardRefundOperationRow): boolean {
  return operation.type !== SUPERSEDED_REFUND_OPERATION_TYPE;
}

/**
 * What open card refund rows with a stored plan still owe out of each charge,
 * for a new card plan to leave alone (`cardPlanHeldBackByTransaction`). That
 * cash is out of no charge's `refundedAmountCents` yet, but a row is set to
 * send it, so a plan that takes it is refused by the member-money journal
 * (`C1_source_cap`) and left owed. A plan-less row names no charge here: the
 * caller places it (`openPlanlessCardRefundUnsentCents`). A superseded intent's
 * row (`REFUND_SUPERSEDED_PAYMENT`) holds nothing here: the superseded-capture
 * hold-back holds it (`INV-PAY-150`). A row owing a superseded capture's refund
 * again is in both readings (`supersededRefundsOwedAgainCents`); the caller's
 * per-charge cap bounds that overlap, holding back rather than refunding twice.
 * Only charges with something owed; uncapped.
 */
export function openCardRefundOwedByTransaction(payment: CardRefundOwedPaymentRow): Map<string, number> {
  const owed = openCardRefundUnsentByTransaction(payment, holdsCardPlanCash);
  owed.delete("");
  for (const [transactionId, cents] of owed) if (cents <= 0) owed.delete(transactionId);
  return owed;
}

/**
 * #5535 (`INV-PAY-176`): of that, what is owed on a charge a dashboard refund has left although an officer said it did
 * not pay the debt it fits: they undid its match, or recorded it as paying none (`refundsPlacedByMarkOnly`). Every
 * planned debt on that charge counts, whatever its amount and whenever raised, so the rest of one part paid stays in.
 * The charge alone may no longer cover them: `cardPlanHeldBackByTransaction` holds what it cannot on the payment's other
 * charges. A whole-group refund's row is never read (`cardRefundSlicesByOperation`). Uncapped.
 */
export function owedBesideSetAsideRefundsByTransaction(payment: CardRefundOwedPaymentRow): Map<string, number> {
  const byMarkOnly = refundsPlacedByMarkOnly(payment.dashboardRefundAnswers);
  const leftBySetAside = new Set(
    payment.refunds.filter((refund) => isCountedCardRefund(refund) && byMarkOnly.has(refund.stripeRefundId)).map((refund) => refund.paymentTransactionId),
  );
  const owed = new Map<string, number>();
  for (const { operation, slices } of cardRefundSlicesByOperation(payment)) {
    if (!isOpenCardRefundOperationStatus(operation.status) || !holdsCardPlanCash(operation)) continue;
    for (const slice of slices) {
      if (slice.undoneRefundId === undefined && !leftBySetAside.has(slice.paymentTransactionId)) continue;
      owed.set(slice.paymentTransactionId, (owed.get(slice.paymentTransactionId) ?? 0) + unsentSliceCents(slice));
    }
  }
  return owed;
}

/**
 * ALP-1230 (`INV-PAY-196`): what hand-made Stripe refunds an officer has been asked about, and has not answered for, took
 * off a charge that still owes one: counted there, made since an open debt on the charge was raised, and paying no slice by
 * its mark or its amount. It may have paid part of that debt, so the rest is not certain to be owed. A question an Undo left
 * is not one: that officer has said it did not pay. Nor is a refund nobody has been asked about. By charge.
 */
export function unansweredRefundCentsByTransaction(payment: CardRefundOwedPaymentRow): Map<string, number> {
  const placedCents = new Map<string, number>();
  const { operations } = attributeRecordedRefunds(payment, ({ stripeRefundId }, _operation, _slice, cents) => placedCents.set(stripeRefundId, (placedCents.get(stripeRefundId) ?? 0) + cents));
  const owing = operations.filter(({ operation }) => isOpenCardRefundOperationStatus(operation.status) && holdsCardPlanCash(operation));
  const asked = new Set(payment.dashboardRefundAnswers.flatMap((answer) => (answer.answered || answer.source === "undo" ? [] : [answer.stripeRefundId])));
  const unanswered = new Map<string, number>();
  for (const refund of payment.refunds) {
    const { paymentTransactionId: chargeId, stripeRefundId } = refund;
    if (chargeId === null || !isCountedCardRefund(refund) || !asked.has(stripeRefundId)) continue;
    if (!owing.some(({ operation, slices }) => operationWindowTakes(operation, refund) && slices.some((slice) => slice.paymentTransactionId === chargeId && unsentSliceCents(slice) > 0))) continue;
    const leftCents = Math.max(0, refund.amountCents - (placedCents.get(stripeRefundId) ?? 0));
    if (leftCents > 0) unanswered.set(chargeId, (unanswered.get(chargeId) ?? 0) + leftCents);
  }
  return unanswered;
}

/**
 * ALP-1024 review F2: what each open plan-less card refund row (not a
 * superseded intent's) still has to send, oldest raised first
 * (`compareCardRefundOperations`, the attribution's order). The runner derives
 * such a row's plan when it first runs (`payment-recovery.ts`), newest charge
 * first, so a new card plan that ignored it could take the very cash it will
 * land on; the caller places each one as the runner would. Rows with nothing
 * left to send are left out. ALP-1033: `beforeOperationId` stops at that row,
 * leaving it and every row raised after it out - the rows the runner places
 * ahead of the one it is deriving a plan for.
 */
export function openPlanlessCardRefundUnsentCents(payment: CardRefundOwedPaymentRow, beforeOperationId?: string): number[] {
  const planless: number[] = [];
  for (const { operation, slices } of cardRefundSlicesByOperation(payment)) {
    if (operation.id === beforeOperationId) break;
    if (!isOpenCardRefundOperationStatus(operation.status) || !holdsCardPlanCash(operation)) continue;
    const cents = slices.reduce((sum, slice) => sum + (slice.paymentTransactionId === "" ? unsentSliceCents(slice) : 0), 0);
    if (cents > 0) planless.push(cents);
  }
  return planless;
}

/** No live superseded capture: nothing held back. */
export const NO_SUPERSEDED_HELD_BACK: SupersededCaptureHeldBackReading = { byTransaction: new Map(), totalCents: 0 };

/**
 * ALP-1036 (`INV-PAY-118`, `INV-PAY-150`): the card refunds the payment still owes (`openCardRefundOwedCents`) less
 * what of them the superseded-capture hold-back already holds, for a cap that nets that hold-back beside this debt (a
 * refund appeal's). `Payment.amountCents` counts a superseded capture once (the gross of every captured charge), and two
 * kinds of open card refund row are in the hold-back too:
 * - a superseded refund row (`REFUND_SUPERSEDED_PAYMENT`): its unsent slice, held as what it would send
 *   (`reArmWouldSendCents`);
 * - a row owing a superseded refund again after Stripe failed it later: what the hold-back's own reader counts as owed
 *   again on the charge (`owedAgainByTransaction`, `supersededRefundsOwedAgainCents`), never every row on the charge.
 * Per charge, at most the hold-back there, so cash the hold-back does not hold stays owed here. The owed figure's
 * per-payment cap is left as it is, so a debt it caps nets to no more cash than the payment holds. Pure.
 */
export function cardRefundOwedBesideSupersededHeldBack(
  payment: CardRefundOwedPaymentRow,
  supersededHeldBack: SupersededCaptureHeldBackReading,
): number {
  const alsoHeld = openCardRefundUnsentByTransaction(payment, (operation) => !holdsCardPlanCash(operation));
  for (const [transactionId, cents] of supersededHeldBack.owedAgainByTransaction ?? []) alsoHeld.set(transactionId, (alsoHeld.get(transactionId) ?? 0) + cents);
  let heldTwiceCents = 0;
  for (const [transactionId, cents] of alsoHeld) heldTwiceCents += Math.min(cents, supersededHeldBack.byTransaction.get(transactionId) ?? 0);
  return Math.max(0, openCardRefundOwedCents(payment) - heldTwiceCents);
}

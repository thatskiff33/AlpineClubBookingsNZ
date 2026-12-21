/**
 * ALP-1024 (`INV-PAY-118`): WHAT OPEN CARD REFUND ROWS STILL OWE, BY CHARGE.
 *
 * The owed figure (`open-card-refund-owed.ts`) reads per operation and per
 * payment; these read the same slices by the transaction each names, through
 * that module's own attribution (`cardRefundSlicesByOperation`,
 * `unsentSliceCents`) and its one test of an open row
 * (`isOpenCardRefundOperationStatus`). Plain module, as the owed figure's is.
 */
import {
  cardRefundSlicesByOperation,
  isOpenCardRefundOperationStatus,
  SUPERSEDED_REFUND_OPERATION_TYPE,
  unsentSliceCents,
  type CardRefundOperationRow,
  type CardRefundOwedPaymentRow,
} from "@/lib/open-card-refund-owed";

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

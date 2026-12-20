/**
 * ALP-1024 (`INV-PAY-118`): WHAT OPEN CARD REFUND ROWS STILL OWE, BY CHARGE.
 *
 * The owed figure (`open-card-refund-owed.ts`) reads per operation and per
 * payment; these read the same slices by the transaction each names, through
 * that module's own attribution (`cardRefundSlicesByOperation`,
 * `unsentSliceCents`) and its one test of an open row
 * (`isOpenCardRefundOperationStatus`). Plain module (a type-only Prisma
 * import), as the owed figure's is.
 */
import type { PaymentRecoveryOperationType } from "@prisma/client";

import {
  cardRefundSlicesByOperation,
  isOpenCardRefundOperationStatus,
  unsentSliceCents,
  type CardRefundOperationRow,
  type CardRefundOwedPaymentRow,
} from "@/lib/open-card-refund-owed";

const SUPERSEDED = "REFUND_SUPERSEDED_PAYMENT" satisfies PaymentRecoveryOperationType;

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

/**
 * What open card refund rows still owe out of each charge, for a new card plan
 * to leave alone (`appealCardPlanHeldBackByTransaction`). That cash is out of no
 * charge's `refundedAmountCents` yet, but a row is set to send it, so a plan
 * that takes it is refused by the member-money journal (`C1_source_cap`) and
 * left owed. Two kinds of row hold nothing here: a plan-less one (no charge
 * chosen yet: the per-payment cap bounds it) and a superseded intent's
 * (`REFUND_SUPERSEDED_PAYMENT`, which the superseded-capture hold-back holds,
 * `INV-PAY-150`). A row owing a superseded capture's refund again is in both
 * readings (`supersededRefundsOwedAgainCents`); the caller's per-charge cap
 * bounds that overlap, holding back rather than refunding twice. Only charges
 * with something owed; uncapped.
 */
export function openCardRefundOwedByTransaction(payment: CardRefundOwedPaymentRow): Map<string, number> {
  const owed = openCardRefundUnsentByTransaction(payment, (operation) => operation.type !== SUPERSEDED);
  owed.delete("");
  for (const [transactionId, cents] of owed) if (cents <= 0) owed.delete(transactionId);
  return owed;
}

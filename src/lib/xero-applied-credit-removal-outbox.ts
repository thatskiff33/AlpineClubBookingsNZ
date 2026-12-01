/**
 * The outbox's one branch for taking applied credit back off a booking's
 * invoice in Xero: the credit-note deallocation, and (#5204) the return of
 * overpayment or prepayment cents to their document. Kept here so the queue's
 * dispatch chain stays one branch for both.
 */
import { deallocateExcessAppliedCreditForBooking } from "@/lib/xero-applied-credit-deallocation";
import { returnCashCreditForBooking } from "@/lib/xero-cash-credit-allocation";
import { XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE, type CashCreditReturnPayload } from "@/lib/xero-cash-credit-return-payload";
import { XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE } from "@/lib/xero-operation-outbox-payload";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";

type AppliedCreditRemovalPayload =
  | { queueType: typeof XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE; bookingId: string }
  | CashCreditReturnPayload;

export function isAppliedCreditRemovalPayload(payload: { queueType?: unknown } | null | undefined): payload is AppliedCreditRemovalPayload {
  return payload?.queueType === XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE || payload?.queueType === XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE;
}

export async function runAppliedCreditRemovalOperation(
  syncOperation: XeroOperationClaim,
  payload: AppliedCreditRemovalPayload,
  createdByMemberId: string | undefined,
): Promise<void> {
  if (payload.queueType === XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE) {
    await returnCashCreditForBooking(payload, { syncOperation, createdByMemberId });
  } else {
    await deallocateExcessAppliedCreditForBooking(payload.bookingId, { syncOperation });
  }
}

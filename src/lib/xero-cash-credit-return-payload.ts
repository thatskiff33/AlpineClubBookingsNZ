/**
 * #5204: the outbox payload of one return of a booking's overpayment or
 * prepayment cents to their document in Xero (`xero-cash-credit-allocation.ts`).
 * A leaf module, as `admin-credit-deduction-payload.ts` is, so the queue's
 * payload module only names it.
 */
import { asRecord, readString } from "@/lib/xero-json";

export const XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE = "APPLIED_CREDIT_CASH_RETURN" as const;

export interface CashCreditReturnPayload {
  queueType: typeof XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE;
  bookingId: string;
  /** The positive credit row whose writing handed the cents back. */
  restorationCreditId: string;
  /** The invoice stood paid, so no caller clears it: the return queues the clearing note itself. */
  clearReturnedCents: boolean;
}

export function readCashCreditReturnPayload(value: unknown): CashCreditReturnPayload | null {
  const row = asRecord(value);
  const bookingId = row && readString(row.bookingId);
  const restorationCreditId = row && readString(row.restorationCreditId);
  return row?.queueType === XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE && bookingId && restorationCreditId
    ? { queueType: XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE, bookingId, restorationCreditId, clearReturnedCents: row.clearReturnedCents === true }
    : null;
}

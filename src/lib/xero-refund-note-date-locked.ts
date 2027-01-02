import { isDefiniteXeroPeriodLockRefusal } from "@/lib/xero-cash-credit-refusal";
import { XERO_REFUND_NOTE_DATE_LOCKED_ERROR_CODE } from "@/lib/xero-operation-error-codes";

/**
 * #4391 (owner, 17 Oct 2026, #4214): Xero refused a refund request's FRESH note because the day it must carry - the
 * voided note's own - is in a locked period. The row fails with this message and a person raises the note by hand; it
 * is never dated another day, and a Retry keeps the same one.
 */
export class RefundNoteDateLockedError extends Error {
  override readonly name = "RefundNoteDateLockedError";
  readonly code = XERO_REFUND_NOTE_DATE_LOCKED_ERROR_CODE;
  constructor(documentDate: string, options?: ErrorOptions) {
    super(
      `Xero would not take this refund credit note because its date, ${documentDate}, is in a locked period. It must keep the date of the note it replaces, so the app will not date it any other day. Look in Xero first: if the note is not there, raise the credit note by hand in Xero. Then mark this job resolved.`,
      options,
    );
  }
}

/** The failure to record for a fresh note's refused create: the sentence above for a locked period, else Xero's own error. */
export function refundNoteCreateFailure(error: unknown, freshNoteDate: string | null): unknown {
  return freshNoteDate !== null && isDefiniteXeroPeriodLockRefusal(error) ? new RefundNoteDateLockedError(freshNoteDate, { cause: error }) : error;
}

# Size allowances for #5204 (overpayment-backed credit: spend and return)

The spend and the return of overpayment-backed credit live in their own
modules (`xero-cash-credit-slices.ts`, `xero-cash-credit-allocation.ts`,
`xero-applied-credit-removal-outbox.ts`, `xero-cash-credit-return-payload.ts`,
`xero-applied-credit-stamp.ts`). What is left below is the one line or one
branch each existing writer needs at the point where it already decides the
same thing for credit notes; moving it away would separate two halves of one
decision.

file: src/lib/member-credit.ts
lines: 1223
reason: the restore and the give-back hand overpayment cents back in the same
  transaction as the credit row they write (`INV-PAY-019`), so the call sits
  beside that write.

file: src/lib/xero-applied-credit-deallocation.ts
lines: 1030
reason: the deallocation's wait for other running applied-credit work names
  the overpayment return in the list it already keeps.

file: src/lib/xero-operation-retry.ts
lines: 2069
reason: the overpayment return is retried through the same applied-credit
  requeue path as the allocation and the deallocation, one branch beside each.

function: src/lib/xero-applied-credit-deallocation.ts#deallocateExcessAppliedCreditForBooking
lines: 394
reason: the list of queue types the deallocation waits for gains the
  overpayment return, in place.

function: src/lib/xero-modification-credit-notes.ts#createXeroCreditNoteForModification
lines: 441
reason: one call to the extracted gate that holds a note behind an unfinished
  overpayment return, placed with the note's other preconditions.

function: src/lib/xero-operation-retry.ts#getXeroOperationRetryMeta
lines: 348
reason: the retry support answer for the overpayment return sits beside the
  deallocation's, which reads the same stored payload.

function: src/lib/xero-operation-retry.ts#retryXeroSyncOperation
lines: 755
reason: the applied-credit requeue message names the overpayment return as its
  third case.

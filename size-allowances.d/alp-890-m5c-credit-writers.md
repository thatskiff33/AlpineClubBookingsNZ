# File-size allowances for alp-890

M5c posts each remaining credit writer's journal row beside the legacy write it
records, as M5b did. The new doors themselves went to their own module
(`credit-write-downs.ts`), and the doors' pure skip decisions to
`credit-skip-rules.ts`, so `credit-posting.ts` stays within its budget.

file: src/lib/member-credit.ts
lines: 1410
reason: the approval's journal post (`postApprovedAdjustment`) needs the
  request record and the reserve rows the approval writes in this file, inside
  its transaction. Moving it out would pass the approval's private record type
  across modules to save 44 lines.

file: src/lib/xero-inbound/credit-note-repairs.ts
lines: 1077
reason: the two mirrored applied-credit rows post beside the creates that
  write them, under the member key and before the Payment write in the same
  transaction; the posting helper is already its own small function.

function: src/lib/xero-inbound/credit-note-repairs.ts#repairAccountCreditAllocationBusinessState
lines: 401
reason: five lines: the journal context resolved once before the per-target
  transactions, and the two door calls beside the two creates they record.

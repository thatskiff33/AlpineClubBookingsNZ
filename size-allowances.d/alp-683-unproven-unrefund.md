# File-size allowance for #3911

file: src/lib/xero-inbound/credit-note-repairs.ts
lines: 1054
reason: the recount routes a total falling to nothing with no proof of
  capture into `decideUnprovenUnrefund` (`unproven-unrefund.ts`, where the
  locks, re-reads, write and alert wording live) and records the alert it
  returns on the payment's decision. What stays here is the branch, the call
  and the note-row re-read shared by both transactions as one closure; moving
  them out would split the recount's choice of transaction from the claim it
  makes on the row it read.

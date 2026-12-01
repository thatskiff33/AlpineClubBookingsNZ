# File-size allowance for #5466

file: src/lib/xero-inbound/credit-note-repairs.ts
lines: 969
reason: the rule that a note counted by a payment's own link is added by no
  allocation sits beside the recount's existing count-once rule for the note
  being synced (#4444), and reads the same closures over that recount's rows.
  Moving four lines out would split one decision across two files. The links'
  half of the rule lives in `linked-refunded-total.ts`.

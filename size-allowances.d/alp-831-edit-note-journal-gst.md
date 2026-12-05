# Size allowance for #5473 (the journal's GST on an edit's credit note)

The planning, the check and the manifest call live in helpers beside the
sender (`planEditNoteSend`, `checkSentNoteTax`, `recordSentNoteManifest`) and
in `xero-line-tax-send.ts`; what is left is one call each at the sender's own
seams: before the note is built, and right after Xero answers the create.

function: src/lib/xero-modification-credit-notes.ts#createXeroCreditNoteForModification
lines: 437
reason: the GST check has to run as soon as Xero answers the create, before the
  allocations, as the primary invoice's does; and the plan has to run after the
  key is minted and before the request is stored. Both are single calls at
  those two points of the one sequence, which splitting the function would
  only move, not remove.

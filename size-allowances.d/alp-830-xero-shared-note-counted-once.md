# File-size allowances for #5466

file: src/lib/xero-inbound/credit-note-repairs.ts
lines: 1011
reason: the recount asks the one shared-note rule (`shared-note-owner.ts`)
  which payment counts the note being synced, reads an edit's note from its
  links on its own booking's payment (D1), and after it recounts once the
  payments that booking's notes spill into (D2, `recountSpillRecipients`),
  which must call this module's own recount. The rule, the counting test and
  the spill arithmetic live in `shared-note-owner.ts`; what stays here is the
  call and the one follow-on recount.

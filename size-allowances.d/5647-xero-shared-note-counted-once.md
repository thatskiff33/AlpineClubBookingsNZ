# File-size allowances for #5466 (PR #5647)

file: src/lib/xero-inbound/credit-note-repairs.ts
lines: 1037
reason: the recount asks the one shared-note rule (`shared-note-owner.ts`)
  which payment counts the note being synced, reads an edit's note from its
  links on its own booking's payment (D1), decides that anchor too when its
  stored links say the note reaches past it (`anchorDecisionOfSync`, so a
  retried sync still does), or recounts only that anchor's spill recipients,
  reports what it decides so the sync raises one floor alert per payment
  (`onRecount`), and after it recounts once the payments that booking's
  notes spill into (D2, `recountSpillRecipients`), which must call this
  module's own recount. The rule, the counting test and the spill arithmetic
  live in `shared-note-owner.ts` and `linked-refunded-total.ts`; what stays
  here is which payments to recount and the one follow-on recount.

file: src/lib/xero-refund-note-link-repair.ts
lines: 932
reason: after each payment's commit the repair runs the shared-note recount
  for its booking's edit notes and returns what did not settle. The recount
  itself lives in `shared-note-recount.ts`; what stays here is the call after
  the commit, loaded at call time to keep the module graph acyclic, and the
  result field, and the report of a recount that cannot start. Splitting the
  apply loop for these lines would part the commit from the recount that must
  follow it.

# File-size allowance for #5561

file: src/lib/xero-inbound/credit-note-repairs.ts
lines: 1080
reason: the voided-note alert must be written inside the recount's own
  Payment-row transaction, after its claim is won, so the call sits beside that
  claim. What it decides is already in its own module
  (`uncounted-note-excess.ts`); only the condition and the call are here.

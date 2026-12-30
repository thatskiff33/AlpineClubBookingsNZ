# File-size allowances for ALP-1325 (the daily waitlist pass for nights left)

The claim is a module of its own and the step that starts the passes is in
`cron-waitlist.ts`. What is left here is the pass's own switch.

file: src/lib/waitlist.ts
lines: 1142
reason: the claim has to run inside the offer pass's transaction, straight after
  its locks, and the lodge filter on the list that pass walks; both are one
  statement, and moving them out would mean a second copy of the pass.

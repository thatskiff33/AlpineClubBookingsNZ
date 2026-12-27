# File-size allowances for ALP-1197

`group-cancel.ts` grows by two lines: the import, and the lock itself. The lodge key has to be taken in
the per-child transaction between its `lock(1)` and its status claim, so it
cannot live anywhere else. Splitting that transaction out is a separate piece
of work with its own risk, and would hide the lock order this change fixes
inside a much larger diff.

file: src/lib/group-cancel.ts
lines: 1134
reason: The lodge key must be taken inside the per-child transaction, between lock(1) and the claim; the growth is that line and its import.

function: src/lib/group-cancel.ts#settleGroupBookingOnOrganiserCancel
lines: 626
reason: The one added line is the lodge lock, whose place in this transaction is the fix.

file: src/lib/booking-delete.ts
lines: 756
reason: Soft deletion takes the same lodge lock in its own transaction; the five lines are the import, the lock, and the lodge id passed down two calls.

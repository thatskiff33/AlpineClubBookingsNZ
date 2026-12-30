# File-size allowances for ALP-1352

Each writer that records money going back on a card payment, or owed back on
it, calls the shared-note recount once after its commit (#5466). All of these
were at or over budget already.

file: src/app/api/admin/refund-requests/[id]/route.ts
lines: 710
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

file: src/lib/group-cancel.ts
lines: 1139
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

file: src/lib/manual-refund-task-reopen.ts
lines: 706
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

file: src/lib/manual-refund-task-resolution.ts
lines: 702
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

file: src/lib/organiser-child-refund-executor.ts
lines: 703
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

file: src/lib/payment-transactions.ts
lines: 1962
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

function: src/app/api/admin/refund-requests/[id]/route.ts#PUT
lines: 645
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

function: src/lib/group-cancel.ts#settleGroupBookingOnOrganiserCancel
lines: 629
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

function: src/lib/manual-refund-task-resolution.ts#resolveManualRefundTask
lines: 573
reason: one import and the call to `recountAfterCardReturn`, whose body lives in
  `shared-note-recount.ts`; the call has to sit straight after this writer's own
  commit, so moving it out would hide the one thing it must follow.

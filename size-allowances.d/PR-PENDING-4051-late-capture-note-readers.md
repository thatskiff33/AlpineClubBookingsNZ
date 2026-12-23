# Size allowances for #4051 PR 1 (a retried late-capture card note counts once)

An officer's retry of a refund credit note records the row it retried on the
new row (`retryOfOperationId`), so the coverage readers count an original and
its retries as one note when their correlation keys differ.

file: src/lib/xero-credit-notes.ts
lines: 1338
reason: the import, the one option and the one spread that records it, beside
  the other fields the note writer records for a retry. The writer's split is
  a refactor of its own, not part of a counting fix.

function: src/lib/xero-credit-notes.ts#createXeroCreditNote
lines: 650
reason: the one spread line, inside the recorded-payload fields every run of
  the note writes; nowhere else builds that payload.

file: src/lib/xero-operation-retry.ts
lines: 2005
reason: the one argument naming the retried row, in the refund-note branch of
  the retry; splitting the retry dispatcher is a refactor of its own.

function: src/lib/xero-operation-retry.ts#retryXeroSyncOperation
lines: 745
reason: the same one argument, in the one call that replays a refund note.

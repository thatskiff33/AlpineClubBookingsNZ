# Size allowances for #5343 (a late capture's per-refund notes held to its receipt)

file: src/lib/xero-credit-notes.ts
lines: 1350
reason: one import line. The note's execution now sizes a card refund's own
  note by `readCardRefundNoteRoom`, the one read the enqueue sizes it by too;
  it lives in `late-capture-note-room.ts` beside the cap it applies, and the
  call site itself is no longer than the read it replaced.

file: src/lib/xero-operation-outbox.ts
lines: 2646
reason: the same import line, for the enqueue's side of the same read.

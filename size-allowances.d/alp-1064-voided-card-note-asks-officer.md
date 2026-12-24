# File-size allowances for ALP-1064 (a voided card refund note asks an officer first)

What a voided note holds back, how a card note is sized, the scan and the
retry rule are new modules of their own (`card-refund-void-hold.ts`,
`card-refund-note-size.ts`, `card-refund-void-scan.ts`,
`card-refund-void-retry.ts`), and the gap reading moved out of
`xero-admin-health.ts`. What is left below is each caller's own wiring to them.
No function grew past its limit.

file: src/components/admin/xero-record-activity-panel.tsx
lines: 723
reason: the "Waiting for an officer" label beside the status badge, and its
  import. The operations list has the same label in its own row; the two rows
  have different layouts, so there is no shared piece to lift.

file: src/lib/stuck-state-dashboard.ts
lines: 1119
reason: one more counted item, written as the bank item beside it is, with its
  dependency and default. The counted items are one list in one function; a
  split of that list is a refactor of its own.

file: src/lib/xero-credit-notes.ts
lines: 1341
reason: the held close in the note's own run, the row closed as held, and the
  second look for a void on an older release's row. Each is a step of the run,
  in its order; the sizing itself moved out.

file: src/lib/xero-record-activity.ts
lines: 825
reason: one read of the held rows with their failure states, and one field
  spread, as the operations route does, and their imports.

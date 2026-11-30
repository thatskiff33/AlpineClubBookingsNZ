# File-size allowance for #5419

file: src/lib/xero-operation-retry.ts
lines: 2091
reason: the joining fee Retry has to claim its row through
  `runWithClaimedOriginal`, which is private to this module so every inline
  retry claims and abandons the original the same way (#3462). The new branch
  is one named function beside that helper; the row reading and the officer
  messages it needs live in `xero-outbox-entrance-fee-context.ts`, not here.

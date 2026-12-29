## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Read-only preview. No writer, key, order or inventory change (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003).
- Immutable pre-lock key source and mutable under-lock re-read: No lock needed. The flag uses the season row already read for the preview, not a decision to charge.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim or side effect. Save, billing, audit and outbox paths are unchanged.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open merge refs #6152, #6153, #6188, #6193 and #6195 do not overlap these files. #6195 changes family checks in billing, not the season predicate. Last ten merges on the preview and dialog files: #6128, #6005, #5956, #5927, #5772, #5547, #5513, #5316, #5322, #5424. The bulk assignment and dialog tests cover the additive flag. Existing invoice details and preview tokens are unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

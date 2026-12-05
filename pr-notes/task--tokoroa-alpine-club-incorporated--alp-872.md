## Plan Deviation

None.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: No writes or locks; the admin payments route reads formatting settings for its query validation message.
- Immutable pre-lock key source and mutable under-lock re-read: No lock acquisition or mutable state transition.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim or side effect. Invalid filters still return a validation error before the payment list is queried.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5745 supplies the wording pattern. The ten prior main merges touching the payments service were #5463, #5139, #5169, #5089, #5061, #4307, #4201, #3924, #3811 and #3863. No counterpart writer changes; the payments query tests cover the existing grammar, bounds and errors. The open PR list was unavailable in this checkout.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

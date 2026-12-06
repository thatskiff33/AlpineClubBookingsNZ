## Plan Deviation

- Other-lodge non-member rates are labelled and described in the central server's New Zealand dollars (`SERVER_RATE_CURRENCY`), not the club's currency. This is a lane engineering choice from the delta review on this PR, not an owner decision. It follows the brief's own rule for an amount in an outside system's currency (as for the AI budget check): the repo shows the rates are the central server's dollars (its wire contract, API schemas and 0..99999.99 dollar bound). Recorded on #5754.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: No new write, lock or transaction. The admin payments route reads the club's format for its query validation message. The other-lodge fees fill (`syncOwnOtherLodgesFromFees`) is unchanged apart from its "too high" problem text: it reads no club format, its stored audit detail keeps the old shape exactly, and its `updatedAt`-guarded `updateMany` claim and the values it stores are unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: No lock acquisition or mutable state transition.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim or side effect. Invalid filters still return a validation error before the payment list is queried.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5745 supplies the wording pattern. The ten prior main merges touching the payments service were #5463, #5139, #5169, #5089, #5061, #4307, #4201, #3924, #3811 and #3863. No counterpart writer changes; the payments query tests cover the existing grammar, bounds and errors. The open PR list was unavailable in this checkout.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

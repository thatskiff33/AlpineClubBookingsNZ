## Plan Deviation

- One extra Xero invoice read in an officer's Retry, after a card payment write Xero answered (a new provider call, which the plan said to stop for). The lane approved it on 2 January 2027 with six limits, in the Sekreton task ALP-1312 (plan revision 2); that decision is recorded there and not on GitHub. The gap it closes was found in the reviews of #6205.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: none added or changed. The PARTIAL invoice repair takes no advisory key; it runs under its row's claim (`INV-LOCK-001`; no key or order, `INV-LOCK-002`; no new site, `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: no lock. The payments are read from Xero under the claim, before the write and once after it.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. `runWithClaimedOriginal` claims PARTIAL to RUNNING with a guarded `updateMany` first, and every close and give-back is guarded on that claim. The finance task is raised after the claim and before the close. Its key names the booking, invoice and Xero payment, so a Retry that runs again raises no second.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6239, #6246, #6245, #6232, #6229, #6223, #6205, #6155, #6153 and #6149, the last ten merged on these files. #6239 (ALP-1270) marks a dropped connection or a 5xx as an unanswered write, which this Retry meets by looking in Xero first; its refusals do not reach a PARTIAL row. #6205 added the look before the payment, which this extends; #6155 added the payments on a named invoice, still left out. The counterpart writers (the credit-release sweep and the additional-capture receipt) are unchanged and read only. No schema change, so old code reads every row; it shows the two new codes as text.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

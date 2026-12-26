# File-size allowance for ALP-1125 (an officer's retry claims its own row)

file: src/lib/xero-operation-retry.ts
lines: 2085
reason: the added lines are the steps the two supplementary retry branches and
  the late card charge's requeue share, lifted out of `retryXeroSyncOperation`
  so that function does not grow. They use this module's own guarded requeue,
  lost-claim answer and claim give-back, which every other retry branch here
  uses too, so a module of their own would have to import this one back. The
  claim itself is already in `xero-supplementary-invoice-retry-claim.ts`.

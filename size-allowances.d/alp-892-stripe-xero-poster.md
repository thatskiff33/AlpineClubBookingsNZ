# File-size allowances for alp-892 (#4997 PR 2, the Stripe fee and payout poster)

The poster itself lives in its own modules (`xero-stripe-provider-postings.ts`,
`stripe-xero-posting-plan.ts`, `stripe-xero-posting-payload.ts`), and the
proposed ledger mapping keys moved out of `xero-account-mapping-keys.ts` so the
registry stays within its budget. What is left is the one line each shared
registry needs to name the new queue types and cron task.

file: src/lib/admin-cron-health.ts
lines: 982
reason: the payments-cron task's Cron Health label is one entry in a record the
  compiler requires to name every task (`PAYMENTS_CRON_HEALTH_LABELS`), so it
  cannot live anywhere else.

file: src/lib/xero-operation-retry.ts
lines: 2004
reason: Retry's stored-payload requeue chain must name the three Stripe posting
  types where every other stored-payload type is named; the line is the label
  helper's import, and the chain itself did not grow.

function: src/lib/xero-operation-outbox.ts#processQueuedXeroOutboxOperations
lines: 485
reason: the outbox's one dispatch chain must route the three new queue types
  (one branch, its census proves the chain covers every type); the branch
  calls a handler in its own module, and a neighbouring comment was folded
  onto its line to keep the growth to one.

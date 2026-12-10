# File-size allowances for #5069

The Stripe balance evidence sweep is one more task of the payments cycle, so the
cron health list needs its label. The label record is keyed by every payments
task, and the compiler refuses the new task without it.

file: src/lib/admin-cron-health.ts
lines: 980
reason: one label in the record of every payments-cycle task the health page
  shows; the record is exhaustive by type, and moving it out is its own refactor.

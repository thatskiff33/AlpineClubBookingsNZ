# File-size allowances for #5517

The bounce mailbox job is one more scheduled job, so it needs one more entry in
the scheduler and one more row in the cron health list. Both are flat
registries of every job; splitting either is a refactor of its own, not part of
adding a job.

file: src/instrumentation.node.ts
lines: 1700
reason: the scheduler registers every cron job in one place; the new job's
  thirteen lines reuse runRecordedCronTask rather than copying the recording
  boilerplate, and moving the registry out is its own refactor.

function: src/instrumentation.node.ts#register
lines: 1642
reason: the same registration, inside the one function that schedules every
  job on the cron leader; splitting it is a refactor of every job, not this one.

file: src/lib/admin-cron-health.ts
lines: 967
reason: one declarative row in the list of every cron job the health page
  shows; the list is the point, and a job missing from it would be invisible.

function: src/lib/admin-cron-health.ts#getAdminCronJobDefinitions
lines: 557
reason: the same row, in the one function that lists every job; a second list
  would let the two disagree about which jobs exist.

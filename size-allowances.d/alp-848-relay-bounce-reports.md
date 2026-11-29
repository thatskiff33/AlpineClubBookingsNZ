# Size allowances for #5520 (bounce reports from relay mail services)

file: src/app/api/admin/integrations/credentials/route.ts
lines: 357
reason: the write allowlist is the one place a credential namespace becomes
  writable, and the shape check for the relay services' webhook secrets
  belongs beside the other per-key entry checks (the ServerNZ address and
  the restore-validation DSN) that this route already runs before it writes.
  A save also answers with the stored row's version, which a later removal
  must name; the removal itself is its own route, not more lines here.

function: src/lib/email/core.ts#sendEmail
lines: 327
reason: two lines, at the one point a message is handed to the mail
  library: the per-send tag the mail service needs, and its spread into the
  message options. Both send paths must tag at the send itself, beside the
  SENT write that stores the id.

function: src/lib/cron-email-retry.ts#retryFailedEmails
lines: 418
reason: the same two lines as sendEmail, in the retry job's own send; the
  tag is fresh per send, so it cannot be hoisted out of the per-row loop.

function: src/lib/setup-readiness-db.ts#getSetupDatabaseSnapshot
lines: 519
reason: one more fail-soft read in the snapshot that gathers every setup
  fact; it follows the Stripe credential read beside it, and the Email
  Delivery check it feeds now lives in its own module.

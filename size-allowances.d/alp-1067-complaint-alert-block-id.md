# Function-length allowance for ALP-1067 (the complaint alert's block id)

function: src/lib/email/core.ts#sendEmail
lines: 305
reason: the two added lines take one optional field, the block a complaint
  alert reports, and hand it to `recordEmailAttempt`, which writes the row.
  There is no logic to split out; `sendEmail` was already three lines over the
  limit, and splitting it is a change of its own to every email send.

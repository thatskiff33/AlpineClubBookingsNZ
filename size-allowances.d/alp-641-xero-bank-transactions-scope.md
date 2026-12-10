# Size allowances for #4997 (PR 1)

The Operational Xero setup step now says "Reconnect Xero" when the connection
was granted before the app asked for `accounting.banktransactions`. The
sentence and the grant read live in `xero-granted-scopes.ts`; what stays here
is the one snapshot field, its use in the step's status and message, and one
import.

file: src/lib/setup-readiness.ts
lines: 2085
reason: the Operational Xero step's status and message are one ternary chain
  in this file, and the new warning has to sit in that order (ahead of the
  currency warning). Lifting the step out of the file is a refactor of every
  setup step's shape, not this issue's.

function: src/lib/setup-readiness-db.ts#getSetupDatabaseSnapshot
lines: 520
reason: the snapshot is one object literal built in this function; the new
  field is one line calling `missingXeroAccountingScopes`, beside the
  connection fields it depends on.

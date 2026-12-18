# File-size allowances for Sekreton ALP-944 (AI Diagnostics read-only role set up on every deploy)

The connection-string rules moved out of `database.ts` into the new
`derived-credential.ts`, and the deploy's note on the role into the new
`provision-note.ts`, so each file below grows only by what has to sit beside
the code it changes.

file: src/lib/diagnostics/tools/database.ts
lines: 1219
reason: the privilege probe now also reads the deploy's note on the role and
  reports `recordLookups` and `provisioned` beside the state it already
  derives; both come from the same one-row probe query and the same cache,
  so lifting them out would mean a second query or exporting the probe's
  internals. The header and import changes say where the connection string
  now comes from.

file: src/lib/diagnostics/tools/provision-role.ts
lines: 1224
reason: `buildCanWriteRelationSql`, the one definition of "this role can write
  this relation" that the runtime probe and the deploy's provisioning step
  both use (INV-SSOT), sits beside the grant list and least-privilege
  attributes it is checked against, and `buildAiDiagnosticsRoleSql` gains its
  optional `COMMENT ON ROLE` statement inside the same transaction.

# File-size allowance for ALP-1299

file: src/lib/config-transfer/categories/club-settings.ts
lines: 1239
reason: the import adds a missing settings row and, when an admin's save added
  it first, carries on into the update branch below it. Both live in one loop
  over the settings rows, so the new lines cannot leave it without splitting
  that branch from the row it reads.

file: src/lib/finance-report-mappings.ts
lines: 1040
reason: one helper that was already here now reads before it adds, with the
  reason written on it. Its only callers are in this file.

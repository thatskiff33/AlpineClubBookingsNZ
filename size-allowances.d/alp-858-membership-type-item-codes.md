# Size allowances for #5628 (deleting or merging a membership type removes its Xero item codes)

file: src/app/api/admin/membership-types/[id]/route.ts
lines: 457
reason: one statement and its one-line comment inside the delete transaction,
  so the type's Xero hut-fee item codes are deleted in the same transaction as
  the type. A helper module would add an import line for a one-line call and
  hide which rows the transaction deletes.

file: src/app/api/admin/membership-types/[id]/merge/route.ts
lines: 295
reason: the same one statement inside the merge transaction, before the
  source type is deleted, plus one comment line saying the target inherits
  none of the source's item codes. Splitting the merge transaction for it
  would separate the rule from the delete it belongs to.

# File-size allowances for ALP-975 (#5691: identity orders use compareOrdinal)

file: src/app/api/admin/subscriptions/route.ts
lines: 372
reason: the one added line imports the shared compareOrdinal (INV-SSOT-001)
  for an id or key sort that used localeCompare; splitting the module is a
  refactor of its own and not part of switching a comparator.

file: src/lib/bed-allocation-removal.ts
lines: 792
reason: the one added line imports the shared compareOrdinal (INV-SSOT-001)
  for an id or key sort that used localeCompare; splitting the module is a
  refactor of its own and not part of switching a comparator.

file: src/lib/config-transfer/categories/membership-fees.ts
lines: 1081
reason: the one added line imports the shared compareOrdinal (INV-SSOT-001)
  for an id or key sort that used localeCompare; splitting the module is a
  refactor of its own and not part of switching a comparator.

file: src/lib/xero-hardening-report.ts
lines: 1164
reason: the one added line imports the shared compareOrdinal (INV-SSOT-001)
  for an id or key sort that used localeCompare; splitting the module is a
  refactor of its own and not part of switching a comparator.

file: src/lib/xero-refund-note-link-repair.ts
lines: 925
reason: the one added line imports the shared compareOrdinal (INV-SSOT-001)
  for an id or key sort that used localeCompare; splitting the module is a
  refactor of its own and not part of switching a comparator.


# File-size allowances for #5604

file: src/lib/xero-organisation.ts
lines: 1019
reason: `peekXeroFinancialYearEndMonth` answers from the year-end cache while
  it is fresh and never calls Xero, so manual settlement's hosting drain can
  use the month the full resolution would return without breaking
  `INV-PAY-039`. The cache entry and its lifetime are private to this module
  and `getXeroFinancialYearEndMonth` now reads them through the same function,
  so the freshness rule stays in one place; a second module could not see the
  entry without exporting it.

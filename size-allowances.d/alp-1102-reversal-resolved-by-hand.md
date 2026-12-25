# File-size allowances for ALP-1102 (a reversal resolved by hand says whether its invoice was made)

The unrecorded invoice's texts, code reading and write guard are a module of
their own (`xero-unrecorded-reversal-invoice.ts`). What is left below is Retry's
own refusal of such a row. No function grew.

file: src/lib/xero-operation-retry.ts
lines: 2038
reason: Retry reads the row's reason, its error class and its requeue guard in
  one place, and each must see the reversal's code too. The reasons are a table
  keyed on every unrecorded-document code, so another cannot be missed. The error class extends
  one defined in this file, so moving it out would make the two files import
  each other.

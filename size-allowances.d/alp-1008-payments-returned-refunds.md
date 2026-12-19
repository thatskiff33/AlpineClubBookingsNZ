# File-size allowances for ALP-1008

The payments list prints one extra Amount line from the shared helper, and
diagnostics reports money returned beside the stored mirror. Both files were
already over budget.

file: src/app/(admin)/admin/finance/payments/page.tsx
lines: 1418
reason: two lines in the row map, the shared helper call and the credit-note
  line beside the existing paid breakdown; splitting a 1,400-line page for
  that would hide the Amount column from the rest of the row.

function: src/app/(admin)/admin/finance/payments/page.tsx#PaymentsPage
lines: 1066
reason: the same two lines sit in the page component that already renders
  every payments-list row; lifting the Amount cell out is a split of its own.

file: src/lib/diagnostics/tools/packs/finance-evidence.ts
lines: 850
reason: two additive fields on the one booking-finance row, money returned
  and whether a payment was taken, from the boolean this module already
  computes; splitting the evidence source for two fields would separate the
  row from the read that fills it.

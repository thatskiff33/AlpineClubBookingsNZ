# File-size allowances for ALP-1008

Diagnostics reports money returned beside the stored mirror. The file was
already over budget.

file: src/lib/diagnostics/tools/packs/finance-evidence.ts
lines: 850
reason: two additive fields on the one booking-finance row, money returned
  and whether a payment was taken, from the boolean this module already
  computes; splitting the evidence source for two fields would separate the
  row from the read that fills it.

# File-size allowances for ALP-1203 (a hand-made card refund against the debt it repaid)

file: src/lib/payment-transactions.ts
lines: 1954
reason: the two added lines post the journal once more, straight after the failure in
  the line above has been decided, in the same transaction; the ledger writer
  is the one place that holds both, so they cannot move without moving it.

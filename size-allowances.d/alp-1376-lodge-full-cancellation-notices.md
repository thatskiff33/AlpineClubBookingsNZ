# Size allowances for ALP-1376

The two notices live in modules of their own, and `payment-reconciliation.ts`
ends shorter than it began: its refund-failure alert moved to
`capacity-race-refund-failure-alert.ts`. One table takes one row.

file: src/lib/email-message-token-contract.ts
lines: 743
reason: one row in the table that says which tokens a template may leave empty;
  the table is the contract its test reads, so the row belongs in it.

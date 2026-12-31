# File-size allowances for #4521 (ALP-596)

file: src/lib/payment-transactions.ts
lines: 1971
reason: the seeding writer lives here and now states why it skips a row another writer made; the refusal it needs is in payment-intent-ledger-row-write.ts.

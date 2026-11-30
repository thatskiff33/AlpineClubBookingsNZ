# Size allowance for #5204 (converting an overpayment into credit)

The conversion itself lives in its own modules (`xero-cash-credit-conversion.ts`,
`xero-cash-credit-backing.ts`), and the source a request names is resolved in
`policies/member-credit.ts`. What is left below is the call at each step of
the two-person adjustment that already decides the same thing for a grant
account.

file: src/lib/member-credit.ts
lines: 1232
reason: the request and its approval store, check and stamp the converted
  document in the same transaction and under the same member key that already
  validate and write the adjustment; the fresh Xero read sits just before that
  transaction, beside the club-format read the approval already makes there.

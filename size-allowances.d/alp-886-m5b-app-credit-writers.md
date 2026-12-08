# File-size allowances for alp-886

The credit writers stay in the modules that already mint the member-credit
rows. The journal post is a few lines on each existing write. Lifting those
writers out, or the paid-invoice sync they sit in, would split one credit
grant across two files for a length check.

file: src/lib/member-credit.ts
lines: 1366
reason: the five app credit writers already live here, and each journal post
  is the door call on that existing write. Moving the writers out to stay
  under 700 lines would split the member-credit contract this change wires.

file: src/lib/xero-inbound/invoice-paid-effects.ts
lines: 1992
reason: the two direct cancellation grants stay beside the rows they create,
  as the plan requires, inside the paid-invoice sync. Splitting that sync
  to absorb thirteen lines is a refactor of its own.

function: src/lib/xero-inbound/invoice-paid-effects.ts#syncInternetBankingPaymentsForPaidInvoice
lines: 1625
reason: both R09 posts belong next to the two direct credit creates inside
  this sync. Lifting the 1600-line function out to absorb them is a refactor
  of its own, not part of routing the writers.

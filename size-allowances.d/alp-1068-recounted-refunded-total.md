file: src/lib/payment-transactions.ts
lines: 1961
reason: The recount of a payment's rows now asks whether a paid bank transfer has an invoice correction no row carries. The question, the reads and the decision are in two other modules; what grows here is the one call and the comment saying why it is there. The call has to sit inside the recount, between the payment amount it caps at and the status it feeds, so moving it out would mean moving the recount and its 17 callers.

file: src/lib/xero-inbound/invoice-paid-effects.ts
lines: 1994
reason: One import and one call. The fold is its own module; the call has to be beside the hand-back task it goes with, in the settle's own transaction.

function: src/lib/xero-inbound/invoice-paid-effects.ts#syncInternetBankingPaymentsForPaidInvoice
lines: 1625
reason: The one call above, in the arm that raises the hand-back task.

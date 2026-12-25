file: src/lib/payment-transactions.ts
lines: 1961
reason: The recount of a payment's rows now asks whether a paid bank transfer has an invoice correction no row carries. The question, the reads and the decision are in two other modules; what grows here is the one call and the comment saying why it is there. The call has to sit inside the recount, between the payment amount it caps at and the status it feeds, so moving it out would mean moving the recount and its 17 callers.

file: src/lib/xero-inbound/invoice-paid-effects.ts
lines: 1996
reason: One import and two calls. The fold is its own module; each call has to be in the settle's own transaction, one beside the hand-back task it goes with and one where the settle has just cancelled an organisation's booking for want of beds, which also says why it keeps no room for cash it cannot read.

function: src/lib/xero-inbound/invoice-paid-effects.ts#syncInternetBankingPaymentsForPaidInvoice
lines: 1627
reason: The two calls above, each in the arm that leaves an organisation's cash to be handed back.

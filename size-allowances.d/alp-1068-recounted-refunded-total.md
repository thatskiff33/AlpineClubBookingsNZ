file: src/lib/payment-transactions.ts
lines: 1964
reason: The recount of a payment's rows now asks whether a paid bank transfer has an invoice correction no row carries. The question, the reads and the decision are in two other modules; what grows here is the one call and the comment saying why it is there. The call has to sit inside the recount, between the payment amount it caps at and the status it feeds, so moving it out would mean moving the recount and its 17 callers.

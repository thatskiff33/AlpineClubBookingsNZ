# Size allowances for ALP-1077 (#5535: officers are told of each automatic dashboard refund match)

file: src/lib/stripe-webhook-service.ts
lines: 1610
reason: the refund handler keeps which matches its settle made and emails the
  officers last, after the refund's Xero note is queued; that order is the
  handler's own, so it cannot move out without moving the handler.

function: src/lib/admin-payments-service.ts#listAdminPayments
lines: 357
reason: one selected column list, the dashboard refund answers, beside the
  refunds and recovery rows that Net Collected already reads with it.

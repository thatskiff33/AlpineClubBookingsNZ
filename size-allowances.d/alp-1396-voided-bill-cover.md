# Size allowances for ALP-1396

function: src/lib/manual-subscription-payment.ts#applyManualSubscriptionPayment
lines: 336
reason: one call after the commit, before the receipt email; what it decides is in subscription-void-cover-settle.ts.

file: src/lib/xero-api-client.ts
lines: 822
reason: one three-line question, whether a call made now would be refused before it is sent; it can only be asked beside the limits it reads.

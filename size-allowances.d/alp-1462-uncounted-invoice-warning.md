# Size allowances for ALP-1462

file: src/app/api/admin/subscription-billing/route.ts
lines: 418
reason: one import, so the refresh can read the club's currency format before its transaction opens.

file: src/lib/xero-membership-sync.ts
lines: 1525
reason: the check hands what it did not count to the writes it already makes, in their own transactions; what counts, how it is stored and the save beside a void are in subscription-uncounted-invoice.ts.

function: src/app/(admin)/admin/finance/subscriptions/_components/subscription-billing-panel.tsx#SubscriptionBillingPanel
lines: 435
reason: one line that places the note, which is its own component.

function: src/lib/membership-subscription-billing.ts#buildSubscriptionBillingPreview
lines: 1662
reason: reads two more columns and the format, notes who a family charge covers though they owe nothing, and adds the warnings after the account pass; what they say is in subscription-uncounted-invoice.ts.

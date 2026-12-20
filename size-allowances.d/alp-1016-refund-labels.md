# File-size allowances for ALP-1016 (the refund line names a card only for a card payment)

file: src/app/(admin)/admin/finance/refund-requests/page.tsx
lines: 1053
reason: the two added lines are the payment's `source` on the page's local row
  type and its type-only `PaymentSource` import, which the refund line needs to
  ask `refundMethodWording`; splitting this page shell is a refactor of its own,
  not part of a one-label wording fix.

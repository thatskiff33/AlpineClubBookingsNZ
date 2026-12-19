- **A refund now names a card only when the payment was a card.** A paid
  Internet Banking payment that was refunded used to be badged "Refunded to
  Card" or "Partially Refunded to Card" on the booking page, Finance >
  Payments and AI diagnostics, though the club handed the money back by bank
  transfer or in cash, gave account credit, or recorded a Xero credit note.
  It now reads "Refunded" or "Partially Refunded" ("Credit Issued + Refund" or
  "Partial Credit + Refund" beside cancellation credit), with a sentence
  saying it was not refunded to a card. On Finance > Payments its Settlement
  chip and line read "Refund or credit", and the Settlement filter has a new
  option, "Refund or credit (not to card)". Card payments keep "Refunded to
  Card" and "Card refund".
- **For AI apps and saved links:** the payments list's and diagnostics'
  `settlementKind` value `cardRefund` now means a card payment's refund only;
  any other payment's refund is the new value `otherRefund`, and the AI app's
  `list_payments` description now says so. There is no deploy step, but after
  upgrading a saved `settlement=cardRefund` link or AI-app query returns card
  payments only: use `settlement=otherRefund` for Internet Banking refunds.

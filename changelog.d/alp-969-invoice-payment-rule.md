- **The Xero sync uses one rule to decide which payment an invoice belongs to (#5688).**
  A booking change's credit note was matched to a payment by a rule of its own,
  kept apart from the one every later recount uses. Both now use the same rule,
  so the sync and the recount cannot pick different payments for one invoice.
  No refund figure changes, except in two rare cases where the sync used to
  disagree with its own later recount.

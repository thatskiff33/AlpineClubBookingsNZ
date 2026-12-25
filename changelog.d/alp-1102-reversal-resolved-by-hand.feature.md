- **Resolving a failed card refund's reversal by hand now asks whether its
  invoice was made in Xero (ALP-1102).** When a card refund fails after its
  credit note reached Xero, and an officer closes it as **Paid another way**, the
  app makes an invoice in Xero to put the money back. If Xero refused that
  invoice and an officer marked the job **Resolved in Xero**, nothing recorded
  whether the invoice existed. The app went on counting the failed refund's
  credit note against the payment's other refunds, so it could ask about too
  little. With a $50 refund whose credit note was voided and a failed $30 refund,
  an officer was asked about only $20, and the other $30 was never raised in Xero
  or shown to anyone.

  Resolve now needs the number of the invoice you made, which the app checks in
  Xero, or your word that none was made. If it was made, **Stuck States** asks
  about the full $50. If you had already answered for $20, it asks again about
  the rest. The app never makes that credit note by itself.

  A job resolved before this release stays on the failed list under **Xero →
  Operations**, marked **Needs an answer**. Until someone answers it, the voided
  credit notes on the same payment cannot be answered.

  If Xero made the invoice and the app could not record it, the job now says so,
  links to it in Xero, and cannot be retried, which could have made a second
  invoice. Give its number, or void it in Xero and say none was made. See
  [the payments guide](../docs/guides/payments.md#resolve-a-failed-refunds-reversal-invoice).

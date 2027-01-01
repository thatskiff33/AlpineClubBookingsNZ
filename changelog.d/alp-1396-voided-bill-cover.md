- **A duplicate subscription invoice you void is no longer recorded as owed when
  another invoice covers the member (ALP-1396).** Say Sam is on the family's $300
  invoice and a $115 one was raised for him by mistake. Voiding the $115 in Xero
  used to leave it in the app's money ledger as owed for good. The app now clears it
  once it can read, in Xero, another approved or paid subscription invoice for the
  season on Sam's own Xero contact. If that invoice is later voided, credited in full
  or marked as not a subscription, the $115 is owed again. With no other invoice, the
  debt stays, as before. A voided family bill clears only when everyone on it is
  covered. If only some are, **Xero → Operations** tells an officer once, and the task
  closes itself when the debt clears, a new bill replaces it, or it no longer asks for
  anything. The first **Incremental Sync** of the day can take a minute or two longer.

  The paid-status refresh also stops a voided invoice hiding a newer one raised by
  hand on the same Xero contact. The member now reads as unpaid on the newer
  invoice, where they used to read as not invoiced and were offered for billing
  again. A hand-made invoice also now comes before an invoice the app raised for
  somebody else on the same contact, so a member can move from paid to unpaid. Beside a
  voided invoice, one credited in full no longer makes the member read as paid. Xero invoices, amounts and emails do not change. Nothing to do after
  upgrading: see [Subscriptions](../docs/guides/subscriptions.md).

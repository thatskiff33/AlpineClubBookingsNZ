- **A member no longer reads as paid on an invoice credited in full while their voided
  subscription bill is still owed (ALP-1445).** Say Sam's $115 bill was dated before
  the season began and you voided it in Xero, and a $300 invoice raised by hand for
  him was credited in full. Xero shows that $300 as paid and does not list the $115
  with the season's invoices, so the paid-status refresh marked Sam as paid and let
  him past the booking lockout. The app now also uses its own record of the voided
  bill: Sam reads as not invoiced and can be billed again. A $0 invoice beside a
  voided bill is treated the same way. With no voided bill for the season nothing
  changes, and an invoice paid by an overpayment or prepayment still counts as paid.
  If the voided bill was known only by the fee's own code, one raised again by hand with
  that code is still found, paid or not, so nobody is billed twice.
  A member already marked paid this way stays so until their own next check, so there is
  one check to make after upgrading: see [Subscriptions](../docs/guides/subscriptions.md).

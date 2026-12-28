- **Somebody is now told when the app's own later check of a late bank transfer's
  invoice is incomplete (ALP-1223).** When you close a refund task as "The money
  never arrived" and Xero can't be reached, the app says it will try again by
  itself. If that later try got only part of the answer from Xero, the app
  stopped checking and told nobody, so a real payment could be missed. The
  finance contacts now get one Xero Sync Error email for it, naming the invoice,
  giving the booking's address, and asking them to check the invoice in Xero and
  choose "Sync from Xero now". No email goes when the officer was already told
  to do that.

- **"Sync from Xero now" no longer says "Already in step" when Xero left out part
  of an invoice's payments (ALP-1222).** If Xero did not give an invoice's
  payments in full, the app decides nothing about any further payment on it, but
  a member's or booking's sync could still answer "Already in step", so a real
  bank transfer could go unnoticed. The sync now names the invoice and asks you
  to check it in Xero and the bank statement, or to try again later. It says so
  beside any other changes it made.

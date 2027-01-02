- **The member-money trial run now covers old subscription bills and joining
  fees, and still saves nothing (#4521).** After the bookings,
  `pnpm run member-money:back-post` tries every subscription bill the app made
  before the ledger recorded bills, a family's bills for one season together,
  and every joining fee invoiced before then. Example: a $115.00 bill voided
  and billed again at $92.00, with $50.00 paid and the rest let off, prints as
  billed $207.00, received $50.00, taken off $157.00, left owing $0.00. What
  was paid on an old bill is held only in Xero, so a new read-only command,
  `pnpm run member-money:read-old-invoices --out <file>`, reads those invoices
  on the live site into a private file, and the trial takes it with
  `--read-xero <file>`. The read is refused anywhere but the live site, and the
  trial itself asks Xero nothing. A bill whose invoice was not read is listed as
  "paid in Xero, amount not held". One with a credit in Xero the app has no
  record of, an invoice for a different amount, or a payment with no date is
  listed too, never guessed. A season on a Xero invoice no bill in the app names,
  or marked paid by hand with no bill, is counted and left for a later release,
  also where the member's season has since moved to another bill. An old joining
  fee whose link a member merge turned off is listed, and so are one invoice
  linked to two members and an invoice the member's own fee does not name. What is left out is totalled apart. Checks: the trial runs
  only where the installation is declared a copy
  (`APP_ENVIRONMENT_ROLE=non-production`), and asks for the database by name
  (`--copy-database`) when no settings file names one. The read prints the database it is
  pointed at and runs only on the one the site's settings name, keeps its file
  outside the repository, and shows nothing of a damaged file. `--season <year>`
  tries one season's bills, and `--member <id>` now tries a member's bills and
  joining fee as well as their account credit. The command ends with status 2 when any
  of these is left out, or has a note to look in Xero. No money moves and nothing changes in Xero.

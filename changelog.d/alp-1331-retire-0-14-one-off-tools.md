- **Two one-off tools for clubs upgrading to 0.14.0 are gone from this release
  (#5425).** `payments:audit-organiser-child-refunds` listed older organiser
  group refunds that Stripe had never made, and
  `xero:applied-credit-account-note-link-repair` switched off credit-note
  links that versions before 0.14.0 had put on the wrong booking. The faults
  behind both were fixed in 0.14.0. Nothing changes in how bookings, payments,
  credit or invoices work today.

  Only a club that upgraded from a version before 0.14.0 and never ran them
  would still want them. They remain available in the `v0.14.0` and
  `v0.15.0` release tags, with their instructions in each tag's
  `docs/MAINTENANCE.md`. They are not tested against any database schema after
  0.15.0, so run them against a copy of your database first, and read the note on
  each in this version's [maintenance guide](../docs/MAINTENANCE.md), which says
  where its results need checking by hand.

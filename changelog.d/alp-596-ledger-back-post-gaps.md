- **The booking-ledger back-post now handles old card payments with missing
  records, and reads the owner's acknowledgement file (#4521).** A payment from
  before the app kept a row per card charge gets its missing row. A card refund
  the app has no row for is recorded from Stripe's own stored records, or the
  booking is listed and nothing is posted for it. A refund is listed too
  where recording it would have the app ask for a new Xero refund note, now or
  once the booking has a Xero invoice, or make the refunded total read as short.
  A collected extra that may never have reached the payment's total is listed
  unless Stripe's stored records match. So is any old payment where a stored
  Stripe charge differs from the row it would get. An old payment's added row carries the
  payment's own date, so it never starts a reminder email. Everywhere in the app, that row
  now counts as older than an extra or a card charge asked for since: the newer
  one is the one shown as owing, and a refund comes off the newest charge first.
  A Xero retry never takes that row as proof that a change was paid. `--acknowledged <file>` takes
  the same file as `booking-ledger:census`. In both commands, an entry that
  matches nothing any more now fails the check until it is removed. No money
  moves, and nothing is sent to Stripe or Xero. Two parts of the app adding the
  same missing payment row at once no longer fails one of them.

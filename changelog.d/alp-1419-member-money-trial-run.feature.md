- **A trial run shows what the member-money journal would hold of every old
  booking, and saves nothing (#4521).** `pnpm run member-money:back-post` works
  out each ordinary booking's charge, payments and refunds from its own records,
  checks them, prints them in dollars and rolls them back. Each amount takes the
  day its own record says, and a day nothing proves is noted. A booking that cannot be proved is left out whole and listed
  with the reason, the gap and what to do. Payments for a whole group are listed
  as waiting for the next part. Run it on a restored copy, never the live site,
  because it takes the club-wide booking lock about once a booking. No money
  moves, and nothing is sent to Stripe or Xero. `booking-ledger:back-post` now
  names two problems it used to call an unexpected error: one Stripe charge
  named as both a payment's first charge and its extra, and a charge already
  recorded on another payment.

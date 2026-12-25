- **A group organiser is no longer invoiced while their card payment is still
  going through.** When an organiser paid for a group by card and then chose to
  settle by invoice, the app dropped the card payment and emailed the invoice
  without checking with Stripe. If the card payment then went through, the
  organiser was charged and invoiced for the same amount until the app refunded
  the card. The app now checks first. A card payment still processing gets the
  same "please wait" answer the card button gives. One already taken settles the
  group, or is refunded if the bill it paid has changed since, and no invoice is
  sent. If Stripe cannot be reached, nothing is invoiced and the organiser is
  asked to try again, and to contact the club if it keeps happening. A card
  payment that was started but never paid can still be changed to an invoice,
  and so can one the club refunded in full in Stripe itself. One gap remains: a
  card payment approved in the moments after the check is still refunded
  automatically, and the admins are told. The page also now says "Everyone you
  paid for is confirmed" straight after a payment, because someone may have
  joined too late to be on it, and shows the amount that was paid even when the
  page was opened before the bill changed.

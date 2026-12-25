- **Settling a group by card no longer risks a second card payment on top of one
  already taken.** If the bill had changed since the organiser paid, for example
  because someone joined, pressing the card button again started a second payment
  beside the first. The app now uses the payment it already has: it settles the
  group, or is refunded if the bill it paid has changed, and someone who joined
  later pays for their own place. A payment recorded while another window is
  still starting a new one is kept, and the new one is cancelled. If the group's
  payment was changed in another window, the organiser is asked to reload and
  choose how to pay again, and the first window's payment still works. If the
  group's bookings change while a card payment is being started, the organiser is
  asked to reload instead of being shown a payment for the wrong total. If
  another window already had that payment and it is paid, it is refunded unless
  the total matches again. A group whose old card payment belongs to a
  Stripe account the club no longer uses can be paid by card again instead of
  failing every time. Going from card to invoice and back to card always starts a payment
  that works. A payment the club has already refunded in full in Stripe never
  marks the group as paid, and the admins are told about it. They are also told,
  once for each payment, when the club's Stripe key is not allowed to read the
  charges the app needs to check.

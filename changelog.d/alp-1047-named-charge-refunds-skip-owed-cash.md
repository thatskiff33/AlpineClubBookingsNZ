- **A card payment that arrives after a booking's beds are gone is now refunded from that payment itself, and two
  other refunds no longer take cash another refund is already sending back.** When the last beds went while a card
  payment was completing, the app cancels the booking and refunds the payment. If the booking also held a newer card
  charge, it could refund that newer charge instead and leave the payment just taken unrefunded. It now refunds only
  the payment just taken, and leaves alone any part another open card refund is still sending from it; that part is
  raised as a task to check. Marking that task paid back, like a cancellation's part, now waits until the other refund
  has gone through. Approving the refund of a late card payment is refused, with the task left open, while another
  refund on the booking is still set to come out of that payment, instead of asking for the same money twice; the
  officer is told to take it to the treasurer before dismissing it, as the member may still be owed the rest. A booking's
  duplicate charge refund is unchanged: where another refund is already sending part of that charge back, it is
  refused and shown on "Refunds owed" for a person, as before.

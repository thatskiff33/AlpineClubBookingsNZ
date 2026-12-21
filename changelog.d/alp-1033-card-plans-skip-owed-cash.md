- **A cancellation, a booking edit and an edit financial review no longer plan a card refund onto card cash another
  refund is already sending back.** When a booking was charged twice, the app refunds the duplicate charge straight
  away. A cancellation, a shortened stay or a review refund made while that refund was still in flight was planned
  onto the same duplicate charge, refused there by the money journal, and left on "Refunds owed" as a failed card
  refund, although the first charge still held the money. Each of these card refunds now skips whatever open card
  refunds will still take from each charge, as an approved refund appeal's already does, and is paid from the first
  charge. The cancel preview quotes the card the same way. If a cancellation's card refund still comes up short
  because of such a refund, the rest is raised as a part to check, and the app will not pay that part out of the other
  refund's money: it says to mark it again once that refund has gone through. A booking edit whose refund does not fit
  beside such a refund is still saved without a plan and logged as an error, as before: the recovery run plans it once
  the other refund has finished, for what the card then holds. Where the cards cannot carry an edit financial review's
  refund, the review is refused and names the refunds not yet made, and the task stays open. The upgrade does not
  retry refunds already stuck this way. Review them on
  [Stuck States](../docs/guides/stuck-states.md#close-a-card-refund-stripe-gave-up-on). Use **Paid another way** only
  after repaying the member. Do not issue a new refund in the Stripe dashboard.

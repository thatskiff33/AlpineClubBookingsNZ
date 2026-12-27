- **The app no longer retries a card refund that the payment's other refunds have
  already covered (ALP-1129).** Say a booking owed a member two card refunds of $80.00,
  and the first went back twice: by the app, whose reply from Stripe was lost, and
  again in the Stripe dashboard. The member had their $160.00, but the app read
  each refund by itself, still showed the second as owed and sent it: $240.00 for
  $160.00. Before it retries a card refund by itself, the app now takes all the card
  refunds the payment owes together, and sets against each the refunds Stripe really
  made on its own card charge for its exact amount. Where they already cover this one, or
  the app cannot tell, it sends nothing, emails the finance officers and lists the
  refund under **Card refunds Stripe gave up on**. **Try the card again** checks
  the same way. A refund that failed or was cancelled never counts as cover, nor
  does one an officer has said paid none of these debts. Five things to know. A
  card refund sent at once, as part of a booking change or a cancellation, does not
  get this check yet. Nor does a refund out of a group organiser's card payment. A
  dashboard refund counts for a debt only when it was made on that debt's own card
  charge and for its exact amount. Any other is read as goodwill, so it never stops
  a refund that falls due after it, even where it paid a debt a second time
  (ALP-1203). A goodwill refund that looks like a second payment of an earlier debt
  can stop every later refund on that payment, one after another, though each is
  still owed. And a stopped refund that turns out to be paid can still show an amount
  owed until a later release can close it.
  [Stuck States](../docs/guides/stuck-states.md#one-debt-paid-twice-and-another-still-listed)
  says what to do in each case.

- **The app can now send Stripe's fees and payouts to Xero, but it stays off until a later release adds the screen to turn it on (#4997).**
  Once switched on from a start date the treasurer chooses, each fee Stripe
  keeps becomes one Spend Money from the Stripe Bank Account (one Stripe gives
  back becomes Receive Money), and each payout becomes one transfer of the
  whole payout into the new Stripe Payouts Bank Account mapping, each
  referenced by Stripe's own id and date. A fee dated in a period already
  locked in Xero is sent dated the first open day and says so on its line; a
  payout dated in a locked period is held as "period locked" in Xero
  Operations until the period is unlocked and Retry is pressed, or it is marked
  Resolve in Xero. Background Jobs gains a "Stripe fees and payouts queued for
  Xero" row, which reports the poster as off. Deploying sends nothing to Xero
  and changes no existing document.

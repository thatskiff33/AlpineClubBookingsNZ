- **Finance → Xero has a new "Stripe fees and payouts" card, where a treasurer can prepare to send Stripe's fees and payouts to Xero; posting itself stays locked in this release (#4997).**
  The card holds the two settings the poster needs: the start date, which is
  the switch, and the Stripe supplier contact every fee names. It ticks off
  what posting still needs (the Xero connection's bank-transactions
  permission, the three account mappings on Xero Setup, the tax categories,
  the contact) and shows where Stripe's GST on its fee is recorded, with a
  link to the GST page; check with the club's adviser before turning input
  GST on.

  **Show what would post** previews a start date before anything is saved: how
  many fees, payouts and payout returns would post and their totals, Xero's
  lock date, each fee that would be re-dated past a locked period (check each
  for one already typed in by hand, which would count it twice) and each
  payout that would be held as "period locked". Anyone with finance view can
  run it; saving needs finance edit.

  **The start date cannot be saved yet.** The card says so and the date is
  disabled, because the documents the app would send have not yet been checked
  against a recorded Xero sandbox. A later release unlocks it. Until then
  nothing is sent to Xero, and a treasurer can choose the contact and run the
  preview. Once unlocked, a start date is saved only after its preview has
  been read and the confirmation ticked, and the save is refused if what would
  post has changed since.

  While posting is on, the Xero check on System Health reports an unset
  mapping, a missing permission, a payout held for a locked period and any
  other failed posting. The Stripe clearing report
  (`pnpm run member-money:stripe-clearing`) gains an `xero` block saying what
  happened to each fee and payout, with the re-dated fees and held payouts
  listed; its verdict and exit codes are unchanged. Steps:
  [Post Stripe fees and payouts to Xero](../docs/guides/xero.md#post-stripe-fees-and-payouts-to-xero).

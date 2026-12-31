- **Refunds from a group organiser's payment are now recorded joiner by joiner
  in the member-money journal (#4518).** When one person pays for a whole group,
  money can go back for a single joiner: an edit, a cancellation, an approved
  appeal, or the organiser cancelling the group. The journal now records what is
  owed back on that joiner's own booking, and what was repaid, by card or by bank
  transfer.

  Before the app asks Stripe for one of these refunds, it checks that the joiner's
  share of the group's payment still covers it. If it does not, no money is sent, the
  edit or cancellation still stands, and the refund waits for the treasurer on Stuck
  States. A group card payment that arrived too late to pay for anything, and is
  refunded in full, is recorded too.

  Nothing changes in what members or organisers are refunded, in the emails they get,
  or in what is sent to Xero. Each refund request the app sends to Stripe is the same
  as before. For a group card payment that arrived too late, the app now sends none in
  five cases: Stripe already holds the app's refund of it; Stripe holds an earlier app
  refund for a different amount or group; staff have already refunded it by hand; the
  journal has no room left for the refund; or the group is paid with it, or it is the
  first payment the journal recorded for the group. If the app cannot record the refund
  in the journal first, it sends none yet, emails the officers, and tries again each time
  Stripe sends the payment again. The read-only money checks now also list
  group refunds that do not match the group's payment; groups paid for before the
  journal recorded their payment are listed as history, to be filled in later.

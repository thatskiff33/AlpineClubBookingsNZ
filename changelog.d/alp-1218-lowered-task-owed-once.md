- **A refund request's money is no longer owed a second time when a later bank
  transfer arrives (ALP-1218).** On a cancelled booking, an officer can close a
  refund task for a late bank transfer and put it back on the queue later. If an
  approved refund request had used part of that money in between, the task goes
  back for less. When the request was later closed, or the task was closed
  again, the next transfer could raise a task for the request's part as well as
  the new money. For example, $40 used by a request and then $10 more in Xero
  raised a task for $50. It now raises $10.

  This happened only where the first payment was recorded at the booked price
  because the app could not read the full amount in Xero. A task put back before
  this release does not say which request used its money, so its lowered part can
  still be asked for again: check the member's account credit before paying one.
  If you close the refund request as declined, its part still counts as dealt
  with: pay that member back another way if you still owe them the money.

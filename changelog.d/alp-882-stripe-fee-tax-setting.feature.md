- **A Full Admin can choose where the GST on Stripe's fee is recorded (#4520).**
  On Finance → GST, the starting choice keeps that tax inside the Stripe fees
  expense. That is also what a club that has never chosen gets. A Full Admin
  can instead record it as input GST, after checking with the club's adviser.
  A club not registered for GST cannot record input GST here: a fee whose own
  date falls in an unregistered period keeps that tax on the fee. Fees already
  in the journal stay as they were posted. The card says whether recording
  those fees is on. Turning that job on while input GST is chosen needs
  `--previous-colour-drained`, as
  [Maintenance](../docs/MAINTENANCE.md) describes. Saving input GST while that
  recording is already on asks you to confirm the previous version has
  finished. A past GST period cannot be changed while a Stripe fee in those
  dates was recorded as input GST. When the club records the tax
  separately, set the Xero account "GST on Stripe fees" before an export would
  send that leg. This follows the review of #5777.

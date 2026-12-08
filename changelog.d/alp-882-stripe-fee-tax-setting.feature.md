- **A Full Admin can choose where the GST on Stripe's fee is recorded (#4520).**
  On Finance → GST, the starting choice keeps that tax inside the Stripe fees
  expense. That is also what a club that has never chosen gets. A GST-registered
  club may instead record it as input GST, which it may be able to claim, after
  checking with its adviser. Fees already in the journal stay as they were
  posted. The card says whether recording those fees is on. That job stays off
  until the owner turns it on, as
  [Maintenance](../docs/MAINTENANCE.md) describes. When the club records the tax
  separately, set the Xero account "GST on Stripe fees" before an export would
  send that leg. This follows the review of #5777.

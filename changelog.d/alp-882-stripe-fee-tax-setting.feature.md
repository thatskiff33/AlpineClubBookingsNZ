- **A Full Admin can choose where the GST on Stripe's fee is recorded (#4520).**
  On Finance → GST, the starting choice keeps that tax inside the Stripe fees
  expense. That is also what a club that has never chosen gets. A GST-registered
  club can instead record it as input GST, after checking with its adviser. Fees
  already in the journal stay as they were posted. The job that records Stripe
  fees is still turned off until that choice is confirmed and the other
  conditions in [Maintenance](../docs/MAINTENANCE.md) are met. When the club
  records the tax separately, set the Xero account "GST on Stripe fees" before
  an export would send that leg. This follows the review of #5777.

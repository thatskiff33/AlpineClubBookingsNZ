- **Booking cancellation code split into named steps, with no change in
  behaviour (#4927).** The single 2,100-line function behind every booking
  cancellation now reads as a short sequence of named steps: the checks, the
  no-payment, pending and never-captured branches, and the paid path's claim
  and its manual, credit, organiser and card refund steps. Every lock, re-read,
  status check, refund, credit, Xero, ledger, waitlist, bed-release, email and
  audit step runs in the same order as before. The code that removes a
  partner's shared double-bed nights when a partnership ends or two members
  merge moved into its own modules, also unchanged. Nothing to do after
  upgrading.

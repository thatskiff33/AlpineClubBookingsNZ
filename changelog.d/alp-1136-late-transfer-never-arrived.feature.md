- **A bank transfer that was only a typing mistake in Xero can now be taken out
  of a cancelled booking's records (ALP-1136).** When Xero shows money arriving
  after a cancellation, the app raises a task in **Money to settle**. If the
  money never came, dismiss that task with the new choice **The money never
  arrived**: the refund is cancelled, and Net Collected stops counting the
  payment. A real transfer that arrives later then gets a task of its own.
  Before, the app took it for the one already dealt with and said nothing.
- **Money that may be hiding behind a refund task closed as Raised in error is
  now pointed out (ALP-1136).** The app still raises no second task for it,
  because the member may already have been given account credit by hand. But if
  the payments on the invoice have changed since that task was closed, or the app
  never recorded them, every admin who can edit Finance gets *Money on a
  cancelled booking's invoice* once, asking them to check the bank statement. A
  part payment waiting for review also comes back when a different payment
  replaces the one it noted, not only when the total goes up.

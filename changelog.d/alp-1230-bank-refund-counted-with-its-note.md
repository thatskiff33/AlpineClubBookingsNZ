- **A cancelled booking paid by bank transfer no longer gives back more than was paid (ALP-1230).**
  It happened when one refund was known only from its Xero credit note and a later booking change gave
  back the rest. A member who paid $400 had $360 refunded, then a change gave back the last $40. If they
  cancelled before the $40's own credit note was made, they got the $40 again. The app now adds the two
  refunds, so it shows $400 refunded and gives nothing more.

  **What changes for officers:** where the app can't tell whether a credit note typed into Xero is for a
  refund already made or for a second one, it no longer pays and stays silent. It puts that part of the
  refund on hold, emails everyone who can edit finance, and lists it on
  [Refunds & Credits](../docs/guides/refund-requests.md#answer-a-refund-on-hold) with two answers: "Same
  refund", which pays it, or "Second refund", which pays nothing. The page, the email and the refund task
  list every refund the app has on record, and ask whether the member has had one, by bank transfer or in cash, that is not in the list. The member is told it is on hold while
  the club checks, and gets the answer by email. Where an officer already pays the refund by hand, the
  refund task says what to check first.

  If another refund on the booking changes while one is on hold, for example because Stripe fails an older
  card refund, the page says how much of the hold is left to refund and pays that amount, or closes the hold if
  nothing is left.

  If the app records a refund made by hand in Stripe but can't then ask what it was for, Stripe now sends the event again,
  so the question is not lost.

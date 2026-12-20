- **Season starts and the hosting review no longer depend on which year-end the
  server last looked up.** Every age-tier season start, subscription billing
  bound and adult-member hosting check now takes the club's financial year-end
  month as resolved for that request or run. Before, a background job that had
  not looked the year-end up yet treated a club with a June (or any non-March)
  year-end as a March club, so it could tier a member, price an age-up or judge
  a host against the wrong season. For clubs with a March year-end, amounts and
  dates are unchanged. One timing difference for a club that follows its Xero
  year-end: when a booking is settled by manual payment or by deposit on a
  server that has not yet read the year-end from Xero, the adult-member hosting
  re-check waits for the next scheduled pass rather than running at once under
  March. Nothing to do after upgrading.

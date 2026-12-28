- **Turning a Xero overpayment into member credit now checks that the app's
  saved contact for it is up to date (ALP-1278).** The app holds back money a
  member was already given as credit. It looked for that credit by the contact
  it had saved for the overpayment. If the overpayment had since moved to
  another contact in Xero, the earlier credit was not found. A member already
  given $150 could then be given the same $150 again, and hold $300. Approval
  now stops and asks the officer to refresh the list from Xero first. After the
  refresh the request is checked for the contact it is on now, and can be
  approved or rejected as usual. A second record in Xero of money the app
  already recorded for the member is also held back when the first one is used up
  and still saved under the old contact. A contact change made in Xero is needed for
  this to happen: linking or merging members in the app does not cause it.

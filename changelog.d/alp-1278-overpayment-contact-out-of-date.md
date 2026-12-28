- **Turning a Xero overpayment into member credit now checks that the app's
  saved contact for it is up to date (ALP-1278).** The app holds back money a
  member was already given as credit. It looked for that credit by the contact
  it had saved for the overpayment. If the overpayment had since moved to
  another contact in Xero, the earlier credit was not found. A member already
  given $150 could then be given the same $150 again, and hold $300. Approval
  now stops and asks the officer to refresh the list from Xero first. After the
  refresh the request is checked for the contact it is on now, and can be
  approved or rejected as usual. Only a change made in Xero can put the saved
  contact out of date: linking or merging members in the app does not.
- **A second Xero record of a member's own money is now found after their
  contact changes (ALP-1278).** The app holds back an overpayment for the same
  amount as a receipt it recorded within 14 days, because it may be the same
  money recorded twice. It compared only the contact saved with the receipt. It
  now also checks the contact linked to the member the receipt was for.

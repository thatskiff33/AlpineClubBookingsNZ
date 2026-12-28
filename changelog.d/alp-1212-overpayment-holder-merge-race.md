- **Merging two members can no longer let one Xero overpayment become credit
  twice (ALP-1212).** Before an overpayment is turned into member credit, the
  app works out how much of it is already credit, and how much to hold back
  because the money may have been credited before. If two other members were
  merged at that exact moment, credit or a deduction moving between them could
  be missed or counted for the wrong credit. With $150 of a $300 overpayment
  already converted, a request to convert the whole $300 for a third member
  could be approved. An officer could also be allowed to deduct credit that was
  not a duplicate. The app now notices the merge and works the figures out
  again, wherever it uses them: requests and approvals to convert, to deduct a
  duplicate or to mark one as sorted in Xero, the finance page and the list of
  credit requests. If merges keep happening, the officer is asked to try again
  shortly and nothing is changed.

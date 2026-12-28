- **Merging two members can no longer let one Xero overpayment become credit
  twice (ALP-1212).** Before an overpayment is turned into member credit, the
  app works out how much of it is already credit. If two members were merged
  at that exact moment, the credit moving between them was missed: with $150
  of a $300 overpayment already converted, a request to convert the whole $300
  for a third member could be approved. The app now notices the merge and
  works the figure out again, for the request, the approval and the finance
  page. If the credit keeps moving, the officer is asked to try again shortly,
  as before.

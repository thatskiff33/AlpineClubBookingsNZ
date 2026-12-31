- **A family is no longer billed twice when a child is sent their own
  subscription invoice (ALP-1343).** An unpaid invoice for the whole family can
  sit on a child's own Xero contact. If the app linked that invoice to the child
  and then raised the child's own part-season invoice, it forgot the family's,
  and the next billing run could invoice the family again. The app now remembers
  both. The family stays under "Already invoiced", showing the number of the
  invoice that holds it, and **Xero → Operations** lists the member as having two
  live subscription invoices, with what to check in Xero and when to press
  **Resolve (fixed in Xero)**. The child's own invoice is still emailed straight
  away. At a club with a per-member fee for the age group the child started the
  season in, the family is not held back, as before: the notice asks an officer
  to check, and **Mark family as already invoiced** stops a second family
  invoice. The protection also works if Xero notifies the club before the app
  saves the new invoice. Voiding the child's invoice does not cause a replacement
  while the other link is active. Changing the member's Xero contact, or merging
  the member into another record, does not release the family.
  Known joining fees do not hold the family. For another mistaken match, or an
  invoice on a wrong contact, a finance editor can choose **Not a subscription
  for this season** under **Already invoiced**. The correction is logged, changes
  nothing in Xero and cannot be undone.
  Families billed twice before this release are not found by it. Nothing
  to do after upgrading.

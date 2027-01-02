## Who

officer

## What to do

Wait one day after this release is running. Failed Xero credit note events retry themselves, so
most need nothing from you. Then open Xero in the Finance area of Admin, find the Inbound Events
panel and set its status filter to failed.

Look for a credit note event whose error says "local slices are ambiguous" or "invalid funding
provenance". Press Retry on it once. If it fails again with other words, those words say
what is wrong. If they say the member's credit is short, or that Xero allocates more than the
credit has left, lower that note's allocation in Xero to what the member can cover, then press
Retry again.

If the note was moved whole from one booking to another of the same member, lowering it is not
the answer: give that one to a developer (ALP-1409).

Do not also give or take the same money by hand. Where somebody already gave a member back
credit for one of these notes by hand, the retry will give it again: ask for an adjustment
that takes one of the two away.

## How to check it worked

The Inbound Events panel shows no failed credit note event with either of those messages.

A member whose note was cut in Xero before this release may have more credit now. On the member's
page in Admin, the Account Credit card shows it as a row described "Xero allocation
reconciliation for booking" with the booking's reference. The row's amount is the difference
between what the app had recorded and what Xero shows. One such row for each cut is right. Two
rows for one cut are not: give that to a developer.

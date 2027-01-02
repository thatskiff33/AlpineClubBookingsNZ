## Who

officer

## What to do

Do the first part before or during the deploy: write down which members are affected, because afterwards
the failed events retry themselves within about 15 minutes and leave the failed list. Open Xero in the Finance area of Admin,
find the Inbound Events panel and set its status filter to failed. List every credit note event whose
error says "local slices are ambiguous" or "invalid funding provenance". Open each note in Xero: its
contact is the member, and its reference names the booking. For each one, write down the member's
Account Credit balance from their page in Admin, what the note is allocated to now in Xero, and
whether anybody has already given the member that credit back by hand.

An hour after the new version is running, look at each listed member again. Where a note had been
cut or removed in Xero, the member now has the difference. If somebody had also given it by hand,
the member has it twice: ask for an adjustment that takes one of the two away.

Then set the filter to failed again. For a listed note that still fails, read the new words:

- the member's credit is short, or Xero allocates more than the credit has left: lower that note's
  allocation in Xero to what the member can cover, then press Retry;
- part or all of the note was moved from one booking to another of the same member: give it to a
  developer (ALP-1409). Lowering it is not the answer;
- the note "was put on invoice": give it to a developer, and make no adjustment. This can also
  appear for a note that was not on your list, where in the past an allocation was removed and then
  put back, or put on another booking.

If the new version is already running and nobody made the list, set the filter to processed instead.
The panel lists events by the time they were created, and a retried event keeps its old one, so go by
the Processed time. For each credit note event processed since the deploy, however old it is, open the
note in Xero to find its member, then look at the Account Credit card on that member's page. A line
"Xero allocation reconciliation for booking" dated since the deploy is money this change gave back:
check nobody had given it by hand as well.

## How to check it worked

The Inbound Events panel shows no failed credit note event with either of the two messages you
searched for. Each listed member's balance has gone up by what was cut or removed from their note
in Xero, once, and is unchanged where nothing was.

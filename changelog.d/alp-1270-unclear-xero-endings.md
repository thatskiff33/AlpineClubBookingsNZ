- **A dropped connection, a Xero outage or a server restart no longer leads to a
  second invoice or credit note (ALP-1270).** In all three the document may
  already be in Xero, but the app sent it again when it was queued once more, when
  the nightly check ran, or when an officer pressed **Retry all**. Xero took the
  second one. The app now holds the document, as it already did after a time-out,
  until an officer has looked in Xero. The row on **Xero Operations** says what to
  check, and officers are emailed once where the connection dropped or Xero gave
  an error. A request Xero refused, or that never reached it, is not held.

  Expect a few rows to settle after an outage: about 4 for an hour on a quiet day,
  and 12 with a booking every five minutes. Everything else stays queued and goes
  by itself. Joining fees are no longer held at all, because the app looks in Xero
  for the first one before it sends another.

  Where nothing is owed on a cancelled booking and its invoice may be in Xero,
  **Retry** now looks there first. It closes the operation only if there is none,
  and otherwise asks for the invoice's number.

  On upgrade, operations already failed by **Mark failed** or **Reset stale
  running**, and not settled since, start to hold further copies too. Ones that
  failed earlier with a dropped connection or a Xero error are left out of **Retry
  all** where the app can tell, a credit note also where a later Retry of it
  failed for another reason. **Retry** on one of them still sends it: check Xero
  first. The app cannot tell for an invoice that was retried since, because the
  Retry's error replaced the first.

  A credit note's **Retry** sends it as a new operation. If that one is cut off
  too, only the new operation can be retried, once you have looked in Xero. If it
  is stuck as running, mark it failed first.
  Before, **Retry** on the old one could make a second note. Once you resolve a
  later operation for a note, the earlier ones for that note are settled too. So
  they are once any operation has made the note, even one that finished late, or
  one that has still to put the note on its invoice.
  Two refunds of one payment are kept apart, so settling one never holds back the
  other's credit note.

  A booking change's account credit note and an older **Retry** of it are now one
  note, though the old version filed them under two names. **Retry** on the older
  one makes the member's account credit again, not a credit on the invoice, and
  **Resolve** asks for its number.

  **Resolve** is now refused on a joining fee's, subscription's or group's invoice,
  and an age-group change's credit, that failed this way before the upgrade as
  well: **Retry** is what links it.

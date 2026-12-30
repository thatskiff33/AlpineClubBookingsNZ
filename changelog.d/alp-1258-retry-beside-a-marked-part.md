- **A Retry no longer bills a member twice for a part of a booking change an
  officer raised by hand (ALP-1258).** One change can have two failed extra
  invoices in **Xero Operations**, for example $90 and a later $120 that includes
  the $90. If you raised the $90 by hand and marked only that one non-replayable,
  a **Retry** of the $120 still sent it, so the member was asked for $210.

  The app now refuses that **Retry**. It names the operation that was marked and
  says to look in Xero first, then raise by hand only what is missing. This
  applies to a mark made with **Mark non-replayable** at any time, and to one made
  with **Resolve (fixed in Xero)**, however old. An amount the app billed on an
  invoice of its own beside a marked part can still be retried.

  A mark cannot be undone. If you marked an invoice that nobody raised, that
  amount is yours to bill by hand too, once nothing for that change is still queued,
  running or waiting for a card payment. The steps are in "Raise an extra invoice by
  hand" in [the Xero guide](../docs/guides/xero.md).

- **A member is no longer billed twice when an amount settles after an officer
  raised part of a booking change by hand (ALP-1225).** Xero could refuse a
  change's $90 extra invoice. An officer raised the $90 by hand and marked the
  failed operation in **Xero Operations**. If another $30 of the same change
  settled later, the app sent the change's full $120, so the member was asked for
  $210.

  **Mark non-replayable** and **Resolve (fixed in Xero)** now mean that part is
  yours to bill, and the app never adds it to a later invoice. The $30 goes on an
  invoice of its own, but only where the app knows every amount billed or marked
  for the change and they come to exactly the rest of what it bills. In every
  other case nothing is sent. The $30 is recorded for an officer in the booking's
  history, saying that an earlier part was marked and to look in Xero first. An
  amount the member already has a card request for is always recorded, never
  billed again.

  A review of that change you settle after **Resolve (fixed in Xero)** on the
  change's own invoice is refused, as before: collect that amount another way.
  **Resolve** is now also refused while an amount billed on an invoice of its own
  for that change is still queued or being sent. If that amount's own invoice was
  refused, its **Retry** is refused once the change's invoice is resolved.

  An invoice already in the queue when you press **Mark non-replayable** still
  goes. So keep to the order in "Raise an extra invoice by hand" in
  [the Xero guide](../docs/guides/xero.md): mark first, then look in Xero, then
  raise only what is missing.

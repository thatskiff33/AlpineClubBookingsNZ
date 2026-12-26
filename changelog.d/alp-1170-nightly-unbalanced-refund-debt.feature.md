- **The nightly booking money check now finds a refund debt that is below zero
  or does not balance between its members (#5668).** After two member records are merged, a
  withdrawn refund debt could be left at minus $30 on one record and plus $30 on
  the other. The check compared each booking's total, which came to nil, so it
  passed. Only a report the owner runs by hand could see it.

  Admins who receive payment failure alerts are now emailed once for each such
  debt, and **Stuck States** lists it until it is gone. Both say whether the
  owner's repair can close it or it needs a person, and which command to run.
  Nobody should be paid or charged because of the alert alone. The check still
  only reads; it repairs nothing.

  After upgrading, the first nightly run alerts any such debt already in the
  records. Until it is gone it also holds the booking ledger's cut-over gate
  closed. Some kinds cannot be repaired yet. Known causes include a payment whose
  own card refund was counted toward another debt, and a debt refunded by card and
  then also closed with **Paid another way**. In some of them the member was paid
  the right amount; in others they may have been overpaid.
  [What to do about each, and how to check what the member was paid](../docs/MAINTENANCE.md#when-the-nightly-check-says-a-refund-debt-is-out-of-balance-5668),
  is in the maintenance guide.

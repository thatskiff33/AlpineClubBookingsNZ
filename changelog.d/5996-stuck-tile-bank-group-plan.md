- **Stuck States: a cancelled Internet Banking group no longer sits on the
  "unexecuted settlement refund" tile for good.** The tile counted every
  cancelled group's settlement that stored a refund plan, but a group paid by
  Internet Banking never has a card refund to make, so it never cleared. The
  tile now counts only settlements with a card refund still to make. Nothing to
  do after upgrading.

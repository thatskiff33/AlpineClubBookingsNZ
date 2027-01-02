- **A credit note made from a member's account credit now syncs with Xero (ALP-1430).** When credit with no Xero
  credit note of its own pays for a booking, the app makes one note for it in Xero, however many credits it
  came from. Every later sync of that note failed, even when nothing had changed. If an officer cut or removed
  its allocation in Xero, the member did not get the money back, and cutting the price or cancelling the
  unpaid booking failed too.

  An unchanged note now syncs quietly. A cut or a removal gives the member the difference once, taken from the
  newest credit first. A rise takes it from the oldest credit first. A rise that the member's credit
  cannot cover is refused, and the failed Xero event says by how much. A cancelled booking's credit still
  does not move, and officers are told once.

  A note that pays two invoices of the same booking now counts both amounts. Before, one overwrote the other.

  Not yet followed (ALP-1409): an allocation that is removed in Xero, synced, and then put back on a live
  booking, the same one or another, even for less. The member keeps the credit the removal gave them, and the
  note's event stays failed in the Xero page's Inbound Events panel, saying it "was put on invoice". Give it to a
  developer. Do not take the credit back with an adjustment: that can leave the same money waiting to be taken twice.

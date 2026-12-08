- **A booking invoice lists its guests in the same order every time.**
  The invoice was taking guests in whatever order the database returned
  them. Two sends of the same booking could swap lines, and a cent of GST
  could move from one line to another. Guests are now listed oldest first,
  with the guest's id breaking a tie — the same order the booking page
  already uses. An invoice already in Xero keeps its amounts and tax. When
  each line is still the same guest, that line is worded for that guest's own
  part of the stay, so someone billed as two parts does not have the whole
  booking written on both lines, even when a longer or shorter stay has
  changed the amount. When the guests are not in that order, each line keeps
  the name already on it and the dates are still brought up to date.

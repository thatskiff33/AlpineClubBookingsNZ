- **A booking invoice lists its guests in the same order every time.**
  The invoice was taking guests in whatever order the database returned
  them. Two sends of the same booking could swap lines, and a cent of GST
  could move from one line to another. Guests are now listed oldest first,
  with the guest's id breaking a tie — the same order the booking page
  already uses. An invoice already in Xero keeps the names it has when
  those lines' amounts are not in this order, so one guest's name is not
  written onto another's amount.

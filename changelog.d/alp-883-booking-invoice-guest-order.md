- **A booking invoice lists its guests in the same order every time.**
  The invoice was taking guests in whatever order the database returned
  them. Two sends of the same booking could swap lines, and a cent of GST
  could move from one line to another. Guests are now listed oldest first,
  with the guest's id breaking a tie — the same order the booking page
  already uses. An invoice already in Xero keeps each guest's name on the
  amount it already has when those amounts are not in this order, and still
  rewrites the stay dates. A longer or shorter stay changes the amount, so
  the dates would otherwise stay as the invoice was first written.

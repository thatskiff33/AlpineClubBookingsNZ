- **A bank transfer on an invoice shared by two bookings is no longer missed
  (ALP-1153).** When two bookings' payments were linked to one Xero invoice,
  the app settled them in whatever order the database returned them. If it took
  the other booking first, the whole update failed and the booking that holds
  the invoice was never settled, credited or handed back its money. The booking
  that holds the invoice now always goes first. The other one is still refused,
  and the failed update still shows for an operator to sort out.

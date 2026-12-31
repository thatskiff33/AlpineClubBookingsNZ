- **Credit the club kept from a cancelled booking no longer goes back to the member when Xero changes (ALP-1408).**
  If a booking was paid partly with account credit and partly by card or bank transfer, and its cancellation
  gave none of the credit back, removing or cutting the credit's allocation in Xero used to put that credit
  on the member's account without telling anybody. Raising it charged the member. Now the member's balance
  stays as the cancellation left it, and officers are told what changed in Xero and by how much, as they
  already were for other cancelled bookings. That alert is
  sent even when another Xero error has just used the hourly alert email, and is sent again if the first try
  fails. The daily Xero credit check goes quiet about a change only once officers have been sent the alert. It also compares a
  booking cancelled before it was invoiced with the credit the club kept, not all the credit that was used.

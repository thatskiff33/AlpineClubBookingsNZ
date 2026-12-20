- **The booking page and the payment link now say a booking is paid only when the club's payment records show the money arrived** (#4069, stage 2). Before, a booking whose status read paid was always described as paid, and a confirmed booking was always asked for its whole price. Now:
  - a booking partly paid, for example after a change raised its price, shows **Balance to pay** with only what is left, never the whole price again;
  - a group joiner whose organiser pays is told so, and the payment link no longer offers them a payment;
  - a booking whose records cannot show the figure, such as one paid by bank transfer before the current records began, says the page cannot show what is still to pay, with no amount and no "paid", and points the member to the club;
  - a confirmed booking whose card payment has just landed already reads as paid;
  - a member linked as a guest on someone else's booking sees only "Booking confirmed" on a confirmed stay, or nothing where a group organiser pays, and never the owner's amounts.

  The payment link offers a payment only when the whole amount is owed, and the amount it charges is unchanged. The booking page's own "Payment required" card still follows the booking's status until a later change, so for now it can still appear beside these messages. Nothing to do after upgrading.

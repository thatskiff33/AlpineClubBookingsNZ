- **An approved booking's email now gives someone with no login a way to pay
  (ALP-1281).** When an officer approved a booking under review, the email told
  everyone to complete payment on their booking page. Someone who booked through
  the public request form has no login, so they could not open it. They now get
  a payment link in the email, with the amount due. It replaces any payment link
  they had. Members who can sign in are told what their booking needs: pay, save
  a payment method, or nothing. If the lodge has no beds for the booking, the
  email asks them not to pay yet. If the email cannot be sent, or no payment link
  can be made, the officer sees a warning to contact the member. **If your club
  has its own saved wording for "Booking Review Approved"**, it keeps its fixed
  sentence about completing payment. Open **Admin → Messages & email → Email
  Messages** and replace that sentence with `{{approvalNote}}`, or press
  **Restore Default**. The payment-link email is a new message, "Booking Review
  Approved Payment Link", which you can reword too.

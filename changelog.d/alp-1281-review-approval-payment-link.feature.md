- **An approved booking's email now gives someone with no login a way to pay
  (ALP-1281).** When an officer approved a booking under review, the email told
  everyone to complete payment on their booking page. Someone who booked through
  the public request form has no login, so they could not open it. They now get
  a payment link in the email, with the amount due. It replaces any payment link
  they had. Members who can sign in are told what their booking needs: pay, save
  a payment method, or nothing. A booking paid by internet banking is pointed to
  the club's invoice. If the lodge has no beds for the booking, the email asks
  them not to pay yet, always in the built-in wording. If the email cannot be
  sent, no payment link can be made, or the mail server has not answered after 10
  seconds, the officer sees a warning to check with the member. The audit log
  records what became of each approval email. In your own wording for "Booking
  Review Approved", the new `{{approvalNote}}` token is the sentence that says
  what the booking needs. The payment-link email is a new message, "Booking
  Review Approved Payment Link", which you can reword too.

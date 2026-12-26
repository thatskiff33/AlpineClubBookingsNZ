- **Officers are no longer told that a waitlist offer was sent, or that the
  member was not told, when the offer email may only have arrived (ALP-1141).**
  If the app stops while it is sending an offer email, nobody can say whether
  the member has it. The **Admin Waitlist Offer** alert now says so and asks for
  a check with the member, instead of saying the offer has been sent. It also
  waits while the offer email is recorded but not yet handed to the mail server,
  and is not sent if the offer ends during that wait. If an
  officer then presses **Try again** while **No emails** is on for the booking,
  or the member's address is blocked, the Waitlist page keeps **Offer email may
  already have arrived** and says why the second copy was not sent. The booking
  page's list of withheld emails says the same. Email Deliverability, the
  officers' alert and the Waitlist page now give the "check first" advice in the
  same words. If an offer runs out before its email was handed to the mail
  server at all, officers now get the "not sent" alert, and the member gets no
  "offer expired" email for an offer they never heard about. How often emails are
  tried again has not changed.

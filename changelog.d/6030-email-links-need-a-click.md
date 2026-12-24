- **Links in emails now wait for a button before they do anything.** Mail
  scanners and link previews open every link in an email, which could use up a
  link before the person saw it. The links that verify an email address, change
  a sign-in email, confirm a booking request and sign a member in now open a
  page with one button, and nothing happens until it is pressed. If the press
  cannot be finished because the connection dropped or the site is busy, the
  confirmation pages say so and keep the button. A guest who opens a
  booking-request link but does not press **Confirm my email** stays under
  "Awaiting verification". The waiting page's link is kept out of session
  recordings and web server logs. Links already sent keep working. Nothing to do
  after upgrading.

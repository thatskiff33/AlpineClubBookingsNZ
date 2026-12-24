- **Links in emails now wait for a button before they do anything.** Mail
  scanners and link previews open every link in an email, which could use up a
  link before the person saw it. The links that verify an email address, change
  a sign-in email, confirm a booking request and sign a member in now open a
  page with one button, and nothing happens until it is pressed. If the press
  cannot be finished because the connection dropped or the site is busy, the
  page says so and keeps the button. The three account emails now say to open
  the page and press the button there; wording your club has customised is not
  changed. A guest who opens a booking-request link but does not press
  **Confirm my email** stays under "Awaiting verification". The waiting page's
  link is kept out of session recordings, web server logs and Sentry
  performance traces. Links already sent keep working. Nothing to do after
  upgrading.

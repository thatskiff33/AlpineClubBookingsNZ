- **A waitlist offer the app had not yet started to email is no longer sent once
  its lodge is switched off (ALP-1221).** If the app made an offer and stopped
  before starting on its email, it sent the email later without checking that the
  lodge was still open. It now checks. When the offered lodge is switched off, it
  sends nothing and puts the booking back in its original place on the waitlist.
  Offers the member has already been emailed are not affected. If the app has no
  address it can email the member at, the offer stays open and the officers are
  told, as before. If the app had already started on the email, a retry can still
  send it.

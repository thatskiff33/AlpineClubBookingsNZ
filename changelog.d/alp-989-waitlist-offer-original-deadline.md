- **A late waitlist offer email still gives the member their full time to accept
  after the club's offer window changes (#5467).** When an offer's email could not
  be sent straight away, the time to accept is counted again, once, from when the
  email goes, up to the start of the check-in day. If the server's
  `WAITLIST_OFFER_HOURS` had been changed between the offer and that email, this
  was skipped, and the member was left with only what remained of the first
  deadline.

  Each new offer now remembers the deadline it was made with. Nothing needs setting up.

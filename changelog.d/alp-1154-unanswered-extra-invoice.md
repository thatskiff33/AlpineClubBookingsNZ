- **An extra invoice Xero never answered for is no longer sent twice
  (ALP-1154).** When the app sent an extra invoice for a booking change and no
  answer came back, that invoice could already be in Xero. If another amount for
  the same change then settled, or an officer pressed **Retry** more than about 6
  minutes later, the app could send a second one: $210 asked for a $120 change.
  This closes the shorter time-outs that ALP-1125 left open.

  The app now repeats only that same request, and only for the first 5 minutes
  after Xero first heard it, while Xero still recognises it. After that, and for
  any other amount on the same change, it sends nothing. An amount that settles
  meanwhile is recorded for an officer to bill, unless repeating that request
  settles the doubt (ALP-1179). The app
  also ends an extra invoice's request itself after 30 seconds without an
  answer. That makes a late arrival at Xero unlikely, not impossible.

  Each message and record gives the way out. Press **Mark non-replayable** on every
  failed operation for that change, look in Xero for the invoice, raise by hand
  only what is missing, and only once the full amount is billed mark every
  failed operation for that change resolved under **Xero Operations**. You may see
  this more often than before, because a short time-out now counts too. The
  explanation on an extra invoice that timed out, or that failed on Xero's side,
  no longer says to resolve it as soon as an invoice is found: that row can be
  the only sign that part of the charge is still unbilled. Where an earlier try
  is still in the queue, the message says to wait for it before raising anything
  by hand. Where the invoice is in Xero and only its payment was not recorded, the
  explanation says that instead. Where nothing of the invoice was sent, because
  only a lookup before it failed or the app could not connect to Xero, it says so,
  and that a Retry is all that is needed.

  While this version is being installed, the old version can still send, raise or
  mark an extra invoice without these checks. Avoid pressing **Retry** on one
  until the update has finished. An extra invoice the old version had started and
  put back in the queue is not sent again: it goes to an officer, even if Xero was
  only refusing requests for a while.

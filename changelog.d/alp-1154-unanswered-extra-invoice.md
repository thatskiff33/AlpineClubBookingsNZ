- **An extra invoice Xero never answered for is no longer sent twice
  (ALP-1154).** When the app sent an extra invoice for a booking change and no
  answer came back, that invoice could already be in Xero. If another amount for
  the same change then settled, or an officer pressed **Retry** more than about 6
  minutes later, the app could send a second one: $210 asked for a $120 change.
  This closes the shorter time-outs that ALP-1125 left open.

  The app now repeats only that same request, and only for the first 5 minutes,
  while Xero still recognises it. After that, and for any other amount on the
  same change, it sends nothing. An amount that settles meanwhile is recorded for
  an officer to bill, not billed by the app.

  Each message and record gives the way out. Look in Xero for the invoice, raise
  by hand only what is missing, and only once the full amount is billed mark every
  failed operation for that change resolved under **Xero Operations**. You may see
  this more often than before, because a short time-out now counts too.

  While this version is being installed, the old version can still send, raise or
  mark an extra invoice without these checks. Avoid pressing **Retry** on one
  until the update has finished. An extra invoice the old version had started and
  put back in the queue is not sent again: it goes to an officer, even if Xero was
  only refusing requests for a while.

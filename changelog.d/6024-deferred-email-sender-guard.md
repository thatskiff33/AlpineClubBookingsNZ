- **An email left for the retry job is no longer overwritten while it is being
  sent (#5616).** Three emails (an invoice for a booking change, an extra
  invoice for a group organiser, and a note that a payment was refunded) are
  recorded first and sent by the half-hourly email retry job. If the server
  stalled for a quarter of an hour while recording one, a late "blocked
  address", "No emails" or "not the live site" result could have been written
  over a record the job was already sending. At worst, a late "could not
  check" result could have marked an email already sent as failed, and the job
  would have sent the member the same email again. This was found by reading
  the code; it has not been seen to happen.

  That late result now changes nothing once the job has taken the email. The
  job makes the same checks itself before it sends.

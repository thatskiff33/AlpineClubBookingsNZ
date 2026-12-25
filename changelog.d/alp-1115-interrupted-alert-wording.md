- **A club's saved "email failed" wording no longer replaces the "delivery not
  confirmed" alert (ALP-1115).** If the app stops while it is sending an email,
  officers are told the recipient may already have it, and to check before
  sending it again. That alert shared an entry under Email Messages with the
  ordinary failure alert. If a club had saved its own wording there, officers
  read that instead, usually that the email had failed and would not be retried,
  so a member could be sent a second copy.

  The alert is now its own entry, **Admin Email Interrupted**, and cannot be
  turned off. It also covers an email the app stopped before sending at all, when
  no copy was kept. A club can reword it, but must keep the title that says which
  of the two it is, whose email and which email it was, what happened to it and
  what to do. Wording saved for **Admin Email Failure** still applies to an email
  whose automatic retries ran out.

  Who gets the alerts and how often emails are retried are unchanged. Nothing to
  do after upgrading.

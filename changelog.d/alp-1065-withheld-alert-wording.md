- **The "Email Withheld" alert no longer asks officers to re-send an email the
  app is about to send itself (ALP-1065).** When the app cannot read a
  booking's **No emails** setting it holds the email back and tells officers.
  The alert always said the email would not be retried and asked for a re-send,
  even when the app does retry it, so a member could get two copies.

  The alert now names the email and says which case applies: the app will try
  it again, so leave it; the part of the app that sends it normally sends a new
  one, so wait; a guests' payment link was held back, so send a fresh one from
  the booking page; the app cannot tell, so ask the recipient first; or no copy
  was kept, so check the booking and send a fresh one. No alert is sent when
  the app's retry job has already picked the email up.

  The alert is now its own entry, **Admin Email Withheld**, under Email Messages.
  Before, wording a club had saved for **Admin Email Failure** also replaced this
  alert, so it could still say the email would not be retried. That saved wording
  now applies only to emails whose retries ran out.

  Which emails are held back, who gets the alert and how often the app retries
  are unchanged. Nothing to do after upgrading.

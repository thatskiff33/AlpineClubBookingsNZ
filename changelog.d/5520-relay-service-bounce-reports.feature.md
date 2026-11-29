- **Bounces and spam complaints are now handled for clubs that send through
  SMTP2GO, Mailgun, Postmark, SendGrid or Resend (#5520).** Until now the app
  learned about bounces and complaints only from Amazon SES, so a club on one
  of these services kept emailing an address that bounced, an email that
  bounced still read as sent, and officers were not told when a member marked
  a club email as spam. Such a club now gets the same handling as SES: the
  address is blocked, the email that bounced shows as bounced, and officers
  get the complaint alert.

  To turn it on, set `EMAIL_RELAY_SERVICE` to the service's name beside the
  other mail settings, then open Email Deliverability: a new card shows the
  webhook address to give the service and takes its signing key or a
  generated password (Full Admin; stored encrypted and never shown again). The
  setup page's Email Delivery step says whether it is connected. Steps for
  each service are in
  [the Email Deliverability guide](../docs/guides/email-deliverability.md#connect-bounce-reports-from-your-mail-service).
  Nothing changes for a club that does not set it: the webhook listens only
  to the service `EMAIL_RELAY_SERVICE` names, and refuses every report until
  that service's secret is saved. A report that fails its check is refused and
  changes nothing, and a report sent twice counts once. A delay the service is
  still retrying is not treated as a bounce, and nor is the service declining
  to send to an address already on its own suppression list. The page lists
  every stored secret, including one left from a service no longer in use, and
  a Full Admin can remove any of them.

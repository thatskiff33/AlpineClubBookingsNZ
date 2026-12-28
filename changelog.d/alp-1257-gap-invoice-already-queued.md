- **A booking's unbilled remainder is no longer called "already queued" when its
  extra invoice will not go out.** A booking changed while its first Xero invoice
  is being raised gets the difference on a second invoice. If Xero refused that
  second invoice and an officer marked it non-replayable or resolved, or if it was
  withdrawn, the next check still counted it as on its way, so the money was
  neither billed nor put in front of the treasurer. A marked one now raises the
  usual `PRIMARY_INVOICE_UNDERBILLED` task in **Admin > Xero > Operations**, and a
  withdrawn one is queued again. A failed one that can still be retried is left for
  its **Retry**, and no second invoice is queued beside it. Nothing to do after
  upgrading (ALP-1257).

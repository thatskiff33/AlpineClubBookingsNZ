- **When someone voids a card refund's credit note in Xero, the app now asks an officer instead of making another
  overnight (#6010).** Until now the nightly credit check raised a fresh credit note for the refund every time one was
  voided, even when the void was deliberate. The refund stays recorded, because Stripe shows the money went out, and
  nothing is raised in its place by the nightly check, a retry, the booking repair tool or a later refund on the same
  booking. A refund that never had a credit note, or whose note failed, still gets one as before.

  These refunds are listed on **Stuck States** under **Voided or retired card refund notes to answer**, and the nightly
  alert counts them. Credit notes voided before this upgrade are included, unless other notes already cover all of the
  payment's refunds. On the Xero operations list, a credit note held back this way is marked **Waiting for an officer**, and
  retrying it is refused with the reason.

  There is nothing to configure: `XERO_ENABLE_BANK_REFUND_VOID_WRITES` is for bank transfer refunds only.

- **A GST-registered club that does not use Xero can now give members a tax invoice (#5291).**
  Until now, with the Xero module off, a booking made while the club had recorded itself as
  GST-registered had no invoice to download, and the booking page asked the member to contact the club.
  The **Download invoice** button now saves a **Tax invoice** for it, showing the club's GST number and the
  GST included in the total. The GST is the amount in the club's own records for that booking, to the cent.

  **You need to set the number first.** It is a new **GST number** card on **Finance → GST**, and anyone
  with finance edit access can change it. Until it is set, those bookings keep the ask-the-club line, and
  officers see on the booking page what to set. Every change is in the audit log.

  A booking with no charge recorded yet, such as a card booking not paid yet, still asks the member to
  contact the club. There is one number for the whole club, so an older booking's invoice downloaded after you change it
  shows the new number. A club that is not registered, or has never recorded its GST status, sees no change:
  its document is still titled **Invoice**, with no GST wording. Ask the club's adviser to confirm the
  document shows everything the club needs. See [the GST guide](../docs/guides/gst.md#gst-number).

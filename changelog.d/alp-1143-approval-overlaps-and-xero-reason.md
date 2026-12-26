- **Approving a school booking that holds the whole lodge now warns you about
  the bookings already on those nights** (ALP-1143). The warning names them, up
  to five and then how many more, with their dates, and stays until you close
  it. Before, the message said only that the booking was confirmed. A member's
  whole-lodge approval now gives the same warning, and the whole-lodge hold
  control on a booking uses the same sentence, so they name the bookings too.
  If the check for other bookings fails, both approval messages say so instead
  of saying nothing.
- **An approval no longer says the Xero module is off when its setting could
  not be read** (ALP-1143). The approval is still saved, no Xero invoice is
  raised, and the message and the admins' email now say that the setting could
  not be read and that an invoice has to be made by hand. When the module
  really is off, the words are unchanged. This covers school and member
  whole-lodge approvals.
- Nothing to do after upgrading, unless you saved your own wording of the admin
  alert for a school booking or a member's whole-lodge booking that needs a
  manual invoice. Your copy keeps sending as saved, so it still says the Xero
  module is off. The email messages page flags it until you add
  `{{manualInvoiceNote}}` or restore the default (ALP-1143).

- **A change saved "without emailing" that adds money owing by Internet
  Banking now still sends the member a payment request (relates to #1705 and
  #5288).** When account credit had paid a booking in full and it had no
  invoice yet, an officer's price increase saved without emailing told nobody:
  the change email was skipped and Xero's invoice email was held back. The
  member now gets one short message, "Payment needed for your booking change",
  with the amount due after their credit and how to pay it. The officer's
  dialog says so before they save, and says to tell the member yourself if the
  change lowers what they owe, as no new request goes for that. The audit log
  records whether the request went. It goes as soon as the change is saved. If
  that send fails it is tried again, but not if the booking has since been paid
  or cancelled or a later change altered what is owing. It is not sent while the
  booking's "No emails" switch is on.
  The same request now goes when a guest's approval request is declined or runs
  out and leaves such a booking owing. See
  [Save a change without emailing the member](../docs/guides/bookings.md#save-a-change-without-emailing-the-member).

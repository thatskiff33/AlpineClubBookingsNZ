- **The officers' reminder about unpaid split booking guests now says what
  happened to the payment link (#5489).** When a member's non-member guests are
  still unpaid and there is no saved card, officers get a reminder. It used to say
  that a payment link had been emailed to the member, even when none had gone.

  It now says which of these happened: the link was emailed; the booking's No
  emails switch held it back; it could not be sent, or could not be confirmed as
  sent; an earlier link is still active, so no new one went; or the member's own
  place is not settled either, so no link was sent. It also no longer says the
  member paid by internet banking, because they may have paid by card.

  Nothing changes in when the reminder is sent, or in the email members get. If
  your club saved its own wording for **Admin Split Settlement Unpaid**, keep
  `{{settlementActionNote}}` in it, and remove any line of your own that says a
  link was emailed.

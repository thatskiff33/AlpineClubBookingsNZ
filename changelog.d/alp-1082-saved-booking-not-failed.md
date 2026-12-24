- **A booking that was saved no longer says "Failed to create booking".** When
  an email or alert could not be prepared after a booking, draft or waitlist
  entry was saved, the member was told it had failed, and pressing the button
  again could make a second booking. The failed notice is now logged and the
  member goes on to the booking. When the website has a fault while saving, the
  member now sees "We could not confirm whether your booking was created. Open
  My Bookings to check before trying again." instead of "Failed to create
  booking". When a change an AI app asked for is answered with a server fault (a
  5xx answer), the app is told the same: it is not known whether the change was
  made, so check before trying again. The "booking system is busy" message is
  unchanged. Nothing to do after upgrading.

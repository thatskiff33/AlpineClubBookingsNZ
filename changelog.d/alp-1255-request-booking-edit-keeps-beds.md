- **Editing an approved booking request no longer gives its beds away
  (ALP-1255).** Changing an approved, unpaid booking from a booking request,
  even to correct a guest's name, used to move it to **Payment Pending**. That
  status holds no beds, so another party could book them, and its reminders and
  payment deadline stopped. The booking now stays **Pending**, keeps its beds
  and its deadline, and can still be paid. A bed is given up only when the
  change removes a guest or a night. The same now holds when an officer approves
  such a booking after its changes were sent for review, unless other bookings
  have taken its beds, as could happen before this release. It then becomes
  **Payment Pending** and holds none. The officer sees a warning that stays on
  screen until closed, with a link to the booking, and the audit log records it.

  Correcting a name on such a booking also no longer forgets that an officer
  knowingly let it in over capacity, so it is not cancelled for that later.

  **Confirm pending guests now** no longer appears on such a booking while money
  is owed and there is no saved card to charge, because it would have released
  the beds. Pressed from a page that was already open, it says the beds are
  already held. After upgrading, check the converted requests still to come:
  a booking edited before this release is not put right by itself.

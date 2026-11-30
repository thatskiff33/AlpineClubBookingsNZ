- **Closing a confirmation puts the keyboard back where it was (#5618).**
  The confirmation dialog is opened from the page rather than from a button
  the dialog itself knows about, so dismissing it used to drop keyboard focus
  onto the page and a keyboard or screen-reader user lost their place.
  Cancelling or confirming now returns focus to the control that opened the
  dialog, when that control is still on the page.

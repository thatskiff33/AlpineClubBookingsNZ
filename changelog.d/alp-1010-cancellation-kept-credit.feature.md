- **A cancelled booking now shows how much of the account credit used for it
  was not returned (ALP-1010).** On the booking page, the Cancellation Outcome
  card adds "Previously applied credit not returned" beside the restored
  credit, whether or not a payment was taken. On Finance > Payments, the
  Settlement column adds "Applied credit not returned" under the row's other
  settlement lines. Net Collected already counted this credit; only the
  figure is new. A guest on the booking still sees no account-credit figures.
  If your club edited a booking message to use `{{creditAmount}}` or
  `{{creditRestored}}`, those now come out blank for a guest on the booking,
  who may not see the owner's account credit. AI apps and diagnostics do not
  carry the new figure.

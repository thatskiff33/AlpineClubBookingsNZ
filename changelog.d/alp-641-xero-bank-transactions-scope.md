- **The app now asks Xero for its bank-transactions permission, and says when the club's connection lacks it (#4997).**
  Xero needs `accounting.banktransactions` for Spend Money, Receive Money and
  bank transfers, and for the receipt a member's own money is recorded with
  (#5527). A connection made before this release keeps its old permissions
  until Xero is reconnected, and the Operational Xero step on the setup page
  now says "Reconnect Xero" and names what is missing. This release also adds
  the one Xero wrapper the Stripe fee and payout poster will send through. It
  has no caller yet, so nothing new is sent to Xero.

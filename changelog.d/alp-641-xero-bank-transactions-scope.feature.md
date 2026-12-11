- **The app now asks Xero for its bank-transactions permission, and says when the club's connection lacks it (#4997).**
  `accounting.banktransactions` is expected to be Xero's permission for Spend
  Money, Receive Money and bank transfers (to be confirmed against Xero's test
  environment). The receipt a member's own money is
  recorded with (#5527) is expected to need it too. Add it to the club's Xero
  app's allowed permissions before deploying, or Xero is expected to refuse
  the next reconnect. A connection made before this release keeps its old permissions
  until Xero is reconnected, and the Operational Xero step on the setup page
  now says "Reconnect Xero" and names what is missing. This release also adds
  the one Xero wrapper the Stripe fee and payout poster will send through. It
  has no caller yet, so nothing new is sent to Xero.

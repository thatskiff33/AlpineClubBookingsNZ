## Who

owner

## What to do

Once the new release is serving, reconnect Xero from Admin > Finance > Xero Setup so the connection is granted `accounting.banktransactions`. A reconnect before the deploy grants nothing new, because the old release still asks Xero for the old scopes. Until the reconnect, Xero is expected to refuse the member's-own-money receipt (#5527) and, once it is built, the Stripe fee and payout poster (#4997).

## How to check it worked

The Operational Xero step on Admin > Club settings > Setup no longer says "Reconnect Xero", and shows the connection as connected.

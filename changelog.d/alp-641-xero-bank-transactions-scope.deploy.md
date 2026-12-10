## Who

owner

## What to do

Before or during the deploy, add `accounting.banktransactions` to the allowed scopes of the club's Xero app in the Xero developer portal (https://developer.xero.com/app/manage), then, once the new release is serving, reconnect Xero from Admin > Xero > Setup so the connection is granted it. Until then Xero refuses the member's-own-money receipt (#5527) and, once it is built, the Stripe fee and payout poster (#4997).

## How to check it worked

The Operational Xero step on Admin > Setup no longer says "Reconnect Xero", and shows the connection as connected.

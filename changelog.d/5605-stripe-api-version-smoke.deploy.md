## Who

operator

## What to do

After deploying, run one smoke check on staging in Stripe test mode, because stripe-node 23.2.0 moves the app's pinned Stripe API version from `2026-10-28.endive` to `2026-11-18.endive`: take a card payment, charge a saved card, and refund a payment. Leave the Stripe webhook endpoint's own API version setting alone in the same deploy; webhook events keep arriving at the version set on the endpoint (as for #4029).

## How to check it worked

The payment, the saved-card charge and the refund each succeed on staging, and each shows in the booking's payment history and in the Stripe test dashboard.

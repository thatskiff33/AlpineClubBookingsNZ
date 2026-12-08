## Who

operator

## What to do

Before or during the deploy, leave Stripe fee and payout postings off. The switch ships off, and fee or payout journal rows appear only after `pnpm run member-money:stripe-postings --enable`. Once those rows exist, the previous colour's Stripe clearing report reads them as incomplete during cutover or after a rollback.

## How to check it worked

While the switch is still off, the Stripe clearing report has no fee or payout journal rows from this release. After the switch is turned on, the serving colour lists those rows as posted, and a rolled-back colour lists the same rows as incomplete.

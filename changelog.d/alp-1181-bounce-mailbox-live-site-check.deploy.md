## Who

operator

## What to do

Before or during the deploy, if the club's bounces are read from a mailbox, check that the live site is declared as live: its `.env` says `APP_ENVIRONMENT_ROLE=production`, and Admin → Club settings → Environment Safety says Production. From this release only a declared live site reads the mailbox. The standard deploy script already refuses to run without that line, so this matters most for a site deployed another way, or with the safer override switched on. If it is not declared, follow [Declare a live site](https://github.com/thatskiff33/AlpineClubBookingsNZ/blob/main/docs/guides/environment-role.md#declare-a-live-site).

## How to check it worked

The Bounce mailbox card at Admin → Help & system → Email Deliverability shows no warning that this site does not read the mailbox, and its last check is less than an hour old. On a copy of the site the warning is expected, and nothing needs doing.

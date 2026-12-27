## Who

operator

## What to do

Before or during the deploy, if the club's bounces are read from a mailbox, check that the live site is declared as live: its `.env` says `APP_ENVIRONMENT_ROLE=production`, and Admin → Club settings → Environment Safety says Production. From this release only a declared live site reads the mailbox. The standard deploy script already refuses to run without that line, so this matters most for a site deployed another way, or with the safer override switched on. If it is not declared, follow [Declare a live site](https://github.com/thatskiff33/AlpineClubBookingsNZ/blob/main/docs/guides/environment-role.md#declare-a-live-site).

## How to check it worked

Allow 35 minutes after the deploy has finished (the job runs every 30, and a run can take a few), then check both of these on the live site. The website and the scheduled jobs run separately and each reads the setting for itself, so one can be right while the other is not.

- At Admin → Help & system → Background Jobs, the Bounce mailbox job has a run that started after the deploy finished and was a success. A failed run says why, and a run skipped with the reason `not-live-site` means the jobs take this site for a copy.
- At Admin → Help & system → Email Deliverability, the Bounce mailbox card shows no warning that this site does not read the mailbox, and its last check is later than the end of the deploy. An earlier time is the old release's check and proves nothing.

On a copy of the site the warning and the skipped runs are expected, and nothing needs doing.

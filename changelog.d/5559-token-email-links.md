- **Single-use links in emails always use your site's own address (#5559).**
  Hardening for every email that carries a one-time or private link: sign-in,
  password reset, email verification, invitations, nominations, membership
  cancellation, pay and quote links, group and school confirmations, chores,
  and the booking confirmation with its calendar file. The link is now built
  in one place on `NEXTAUTH_URL` and reaches the template as one whole value,
  such as `{{resetUrl}}` or `{{payUrl}}`; the raw `{{token}}` is no longer
  offered. The **Public URL** email setting no longer changes any address in
  these emails, so if yours differs from `NEXTAUTH_URL` their links now point
  to `NEXTAUTH_URL`. In **Email Messages**, a single-use link has to stand on
  its own, with a space or new line on each side. A saved template in the old
  form (`{{BASE_URL}}/reset-password?token={{token}}`) keeps working and opens
  with the link value in its place. A saved template whose link has other text
  against it, is missing, or still uses `{{token}}` is not sent: members get the
  built-in wording, and the editor says so until you fix and save it. An email
  already waiting to be retried when you upgrade is resent as it was stored.

# Email Deliverability

Audience: Operator

## What it is

A monitoring page for what actually reached members: which recipients are
**suppressed** (bounced or complained), which sends need attention after
provider retry exhaustion or a fail-closed security retirement, whether
tokenised emails (sign-in, pay links) needed recovery, and whether admin alerts
had to escalate. It answers "did the email
get through?" where [Delivery Rules](notification-rules.md) answer "should it
have been sent?". Find it at **Admin → Help & system → Email Deliverability**
(`/admin/system/email-deliverability`).

It reads from the same data as [System Health](health.md) (it is the email
slice of that page) and refreshes on demand. The remediation actions on it —
clearing a suppression, reissuing a token email, trying a failed email again,
archiving a failure — are **support**-area edit actions; a view-only support role sees the figures but cannot act.

## When you'd use it

- A member says they never received a booking, payment, or password email.
- You want to check whether a bounced or complained address is being suppressed.
- After a provider outage, you want to see what failed and reissue the important
  tokenised emails.

## Step-by-step

### Investigate a delivery problem

1. Open **Email Deliverability**. Use **Refresh** (top right) to pull the latest
   figures; the last-refresh time is shown beside it.

   ![Email Deliverability: the Email Deliverability, Token Email Recovery, Exhausted Email Failures, and Admin Alert Delivery sections with their summary counts](../images/admin/admin-email-deliverability.png)

2. Read the four sections top to bottom:
   - **Email Deliverability** — active recipient **suppressions** (addresses the
     provider bounced or that complained). Clear a suppression once the address
     is known good. See [Blocked addresses](#blocked-addresses-bounces-and-complaints)
     for what a block covers.
   - **Token Email Recovery** — tokenised emails (sign-in / pay links) that
     failed and were scanned for reissue; reissue the ones a member still needs.
   - **Exhausted Email Failures** — sends that need operator attention. Most used
     every provider retry attempt, but a legacy booking email can instead be
     retired without another send when the worker cannot safely re-prove the
     recipient's authorization. Read the displayed **Failure reason** for the
     authoritative cause and next step. For a security retirement, regenerate a
     fresh email through the current booking workflow and manually re-send it
     only if the recipient still needs it. Complete that instruction before
     choosing **Archive**. Never recover or copy an old retained email body; the
     retirement clears it by design. What else a row offers is covered in
     [Deal with an exhausted email failure](#deal-with-an-exhausted-email-failure).
   - **Admin Alert Delivery** — admin alerts that had to escalate within the
     lookback window because no recipient received them at send time. A later
     retry may since have delivered one; the row records the send, not the
     outcome.

### Blocked addresses: bounces and complaints

A suppression blocks **this site's own emails** to the address: every send and
every retry checks it first and is refused. One limit: if the block cannot be
read at that moment (the database does not answer), a new send goes ahead,
while a retry is left for the next run. Invoices emailed by Xero are not
covered by the block (owner decision D7): Xero sends them from its own servers
and the block is not consulted. A block is added at once for a complaint or a
permanent bounce, and from the second temporary bounce (a full mailbox, say).

- **A bounce** marks that one email as bounced in the email log; the address's
  other emails keep their status.
- **A complaint**, usually the recipient marking an email as spam, marks no
  email: the email arrived, so it keeps showing as sent. Officers who receive
  **Reported issues** alerts (owner decision D4) get one **Admin Email
  Complaint** alert per complaint report for each address it names (owner
  decision D6), and again if the report is redelivered after an officer lifted
  the block and the address is blocked again by then. It gives the address,
  the complaint's type, the members whose record uses the address, which email
  it was about if the app can tell, and a link back here.
- **A "not spam" report**, the recipient moving a club email out of their spam
  folder, changes nothing: no block, no alert (owner decision D5).

Where the bounce comes from depends on how the club sends email. Amazon SES
reports bounces and complaints to the site by itself. Any other mail server
emails a "delivery failed" message back to a mailbox instead, which the site
reads only if you name that mailbox (see
[Read bounces from your mailbox](#read-bounces-from-your-mailbox)).

To lift a block, choose **Clear** on its row under **Active suppressions**, once
the member asks to receive email again or the address is fixed. Clearing needs
Support & System edit. Exhausted failures to that address then show whatever
can still be done for them, which for some (an email about a booking since
deleted, say) is nothing but **Archive**.

### Connect bounce reports from your mail service

Bounces and complaints are read automatically for AWS SES. A club sending
through **SMTP2GO, Mailgun, Postmark, SendGrid or Resend** connects that
service once (#5520):

1. Ask whoever runs the deployment to set `EMAIL_RELAY_SERVICE` to the
   service's name (`smtp2go`, `mailgun`, `postmark`, `sendgrid` or `resend`)
   beside the other mail settings
   ([`CONFIGURATION.md`](../../CONFIGURATION.md#bounce-and-complaint-reports-from-a-relay-service)).
   Until then this page says bounce reports are not read.
2. Open **Email Deliverability**. A card at the top, **Bounce and complaint
   reports from** your service, shows **Not connected**, the webhook address to
   give the service, and what to switch on there.
3. In the service, add the webhook:
   - **SMTP2GO:** add a webhook with the address shown, choose JSON output,
     and select the bounce and spam events. Choose **Generate** on the card
     first and put the password where the address says `<password>`.
   - **Postmark:** on the transactional message stream's webhooks, add the
     address shown and select **Bounce** and **Spam Complaint**. Generate the
     password as for SMTP2GO.
   - **Mailgun:** add the address for **Permanent Failure**, **Temporary
     Failure** and **Spam Complaints**, then copy the **HTTP webhook signing
     key** from **Settings → API Security**.
   - **SendGrid:** in **Settings → Mail Settings → Event Webhook**, add the
     address, select **Bounced** and **Spam Reports**, switch on
     **Signed Event Webhook**, save, and copy the verification key it shows.
   - **Resend:** add a webhook with the address for `email.bounced` and
     `email.complained`, then copy its signing secret (it starts `whsec_`).
4. Paste the password, key or secret into the card and save. Only a Full
   Admin can, and it is never shown again. The card then reads **Connected**,
   and so does the **Email Delivery** step on the setup page.

From then on a bounce or complaint from the service is handled exactly as
above: the address is blocked, a bounced email shows as bounced, and officers
are told about a complaint. A delay the service is still retrying changes
nothing. A report that does not carry the right password, key or signature is
refused and changes nothing; a report sent twice counts once. To change the
secret, save a new one here and in the service at the same time: reports sent
in between are refused and the service retries them.

Only the service named in `EMAIL_RELAY_SERVICE` is listened to. To stop
reading its reports, a Full Admin chooses the card's **Remove stored …**
button (it names the password, key or secret); the service's reports are then
refused until a new one is saved. If a secret is still stored for a service the club no longer uses, the
page lists it under **Stored secrets for mail services not in use**. It lets
nothing in, and a Full Admin can remove it there. If someone else replaced a
secret after you opened the page, removing it is refused: reload and try again.

When a mail service has put an address on its own suppression list, it stops
sending to that address and reports that it declined. The app does not treat
that as a new bounce or complaint, and the email still shows as sent here. If
a member is not getting email and is not blocked on this page, check the
service's own suppression list and clear the address there.

### Read bounces from your mailbox

If the club sends through an ordinary mailbox account or its web host's mail
server, bounces come back as "delivery failed" emails to a mailbox (usually
the address the site sends from). Name that mailbox in the **Bounce mailbox**
card at the bottom of this page, and every 30 minutes the club's live site
reads it and handles each bounce as described in
[Blocked addresses](#blocked-addresses-bounces-and-complaints). A
[copy of the site](#on-a-copy-of-the-site-or-one-not-declared-as-live) does not.

1. Choose **Set up** (a Full Admin only, after a recent sign-in: the password
   is sent to the server you name).
2. Enter the mail server's IMAP name (such as `mail.example.org`), the
   encryption (**TLS** on port 993 unless your host says otherwise), the
   mailbox's user name and password, and the folder bounces arrive in
   (usually `INBOX`). Then **Save**. The user needs to be allowed to mark
   messages in that folder as read, which an ordinary mailbox account is; a
   shared or delegated mailbox may need that permission added.
3. The card shows when the mailbox was last checked and what happened. If it
   says it could not reach the server, sign in, or find the folder, check those
   details with your mail host. It also shows how many messages in the mailbox
   were not bounce reports.

What the site does with the mailbox, and what it does not:

- It marks each bounce report it has handled as read, so you can see in the
  mailbox which bounces the site has dealt with. That is the only change it
  makes: nothing is moved or deleted, and no other message is marked. It also
  remembers which messages it has read, so marking a report unread again does
  not make it count twice.
- It opens only standard delivery-failure reports. Of other mail it reads
  only the line saying what kind of message it is, leaves it as it was, and
  counts it. The card shows that count ("14 messages in this mailbox were not
  bounce reports"), so you can tell when the mailbox is collecting replies or
  other mail someone should read. Only the number is kept: not who sent a
  message, its subject or anything in it. The count starts again when you
  name a different server, user name or folder.
- A report about an email the site did not send is marked as read and changes
  nothing else.
- If the mail server will not let the site mark a message as read, bounces
  are still handled; the reports just stay unread in the mailbox. Ask your
  mail host to let that user mark messages as read.
- It looks only at mail that arrived in the last 30 days, and a bounce counts
  only for an email the site sent within those 30 days, to the address the
  report names. A forged "bounce" from someone else cannot block a member.
- One known limit (owner decision, 30 Nov 2026): a report counts only when it
  returns the id the site recorded for the email. Rarely, when the site
  re-sends an email that was stuck and the first attempt has already been
  settled, it keeps no id for that copy. A bounce of that copy read from the
  mailbox changes nothing. The address is still blocked by the next bounce of
  an email the site did record. Amazon SES reports are not affected.
- Warnings that a server is still trying ("delayed") change nothing. Spam
  complaints are not reported this way.
- Changing the server or user name needs the password again. **Turn off
  bounce reading** removes the password and stops the reading.

### Read bounces from a Google or Microsoft mailbox

Google Workspace or Gmail, and Microsoft 365 or Outlook, do not let an outside
app read a mailbox with its password. The site signs in to them the way they
accept instead (OAuth), through an app your club registers with the provider
itself. No app is shared between clubs. Spam complaints are not covered:
neither provider reports them to the sender.

**Before you start: register your club's app.** The **Bounce mailbox** card
shows a redirect URI when you pick Google or Microsoft. Register it exactly as
shown. If the card says instead that the site's public address is not set,
whoever runs the site needs to set `NEXTAUTH_URL` first: no sign-in can start
without it.

- **Google Workspace or Gmail.** In the Google Cloud console, create a
  project and set up its OAuth consent screen. Choose **Internal** if the
  mailbox is in your club's Google Workspace. Choose **External** for a
  personal Gmail account, then publish the app ("In production"): an app left
  in testing loses its access after 7 days. Google shows an "unverified app"
  warning when you sign in to an unverified external app; for your own
  mailbox you can continue past it. Create an OAuth client of type **Web
  application**, add the redirect URI, and copy its client id and secret. The
  site asks for Google's full mail scope (`https://mail.google.com/`), the
  only one that lets an app read a mailbox over IMAP.
- **Microsoft 365 or Outlook.** In the Microsoft Entra admin centre, register
  an app with a **Web** redirect URI, add a client secret, and copy the
  application (client) id and the secret's value. For a Microsoft 365 mailbox,
  an app for your organisation only is enough: enter your directory (tenant)
  id or domain in the card. For a personal Outlook.com account, register an
  app that accepts personal accounts and leave the directory empty. The site
  asks for `IMAP.AccessAsUser.All` and `offline_access`. IMAP has to be turned
  on for the mailbox; a Microsoft 365 administrator can turn it off.

**Connect it.**

1. Choose **Set up** (or **Edit**) on the **Bounce mailbox** card, as a Full
   Admin after a recent sign-in, and pick **Google Workspace or Gmail** or
   **Microsoft 365 or Outlook**.
2. Enter the client id and secret (and for Microsoft, the directory if your
   app needs one), and the folder bounces arrive in (usually `INBOX`).
3. Choose **Sign in with Google Workspace or Gmail** or **Sign in with
   Microsoft 365 or Outlook**. If your own sign-in to this site was confirmed
   more than a minute ago, the site asks you to confirm it's you first, so you
   have at least four minutes at the provider. Sign in there as the mailbox
   bounces come back to, usually the address the site sends from, within five
   minutes of confirming. You come back to this page, which says whether it
   worked.
4. The card then shows the provider, the mailbox, the app and whether its
   access is saved. The mailbox shown is the address the provider gave for the
   account, and the one the site signs in as; if it is not the mailbox's own
   address, ask your administrator why. The club's live site reads bounces
   within 30 minutes and handles them exactly as in
   [Read bounces from your mailbox](#read-bounces-from-your-mailbox).

The client secret and the access the provider grants are kept encrypted and
never shown again. To sign in again with the same app, leave the secret empty.
A sign-in that comes back without finishing (you cancel at the provider, or
it refuses) keeps nothing: the site removes the client secret it was holding
for it, and you start again. One you never come back from, or come back to
too late, keeps that secret saved until the next sign-in replaces it, a
password is saved, or bounce reading is turned off. With no mailbox set up
the card says a sign-in was left unfinished and offers **Cancel the
unfinished sign-in**, which removes it.

**When you turn it off or change it.** **Turn off bounce reading** removes the
client secret and the access from the site, and so does saving a password
mailbox instead. What happens at the provider differs:

- **Google.** The site then asks Google to cancel the access, and the card says
  whether Google confirmed. If it did not, sign in to the Google account that
  was connected before, which may not be the one the card shows now, go to
  [myaccount.google.com/permissions](https://myaccount.google.com/permissions)
  and remove your club's app if it is listed. Leave it if another site uses that
  access, or if the card shows a Google sign-in with that account: removing it
  stops that mailbox being read. Bounce reading is off, or changed, either way.
  Google cancels everything that account allowed under the same Google Cloud
  project, so an app of yours that shares the project asks that account to sign
  in again.
- **Google, the lasting record.** The card's message is gone once you dismiss it,
  or leave or reload the page. The [audit log](audit-log.md) keeps it: the entry for the
  change names the Google account that was dropped, and the entry after it says
  whether Google confirmed. No entry after it means not confirmed: remove the
  app as above, with the same two exceptions. If the card says the site could not
  confirm whether the change was made, look there too.
- **Google, access the site cannot cancel.** These leave the club's app with
  access at Google that the site does not cancel. In each, remove the app at the
  address above only if no other site uses that access and the card does not show
  that mailbox:
  - a sign-in that someone else's change overtook, which the card says;
  - a sign-in where Google gave no verified address, which the card says;
  - a sign-in that failed on this site after you allowed it at Google, for
    example because the connection dropped;
  - a sign-in that a [database restore](backups.md#restore-a-backup-full-admin)
    replaced;
  - a change after which the server stopped before Google answered, so the audit
    log has no answer.

  For a sign-in that was not saved, the audit log shows only that it was
  started, not which Google account allowed it.
- **Google, on a copy of the site.** Only the club's live site asks Google. A
  copy, a site not yet
  [declared as the live site](environment-role.md#declare-a-live-site), or one
  that could not read which installation it is, removes what it saved and says
  Google was not asked, because the live site may be using the same access. For
  a copy, do not remove the app at Google either, unless no other site uses that
  access. If your live site says this, someone must remove the app by hand: see
  [Troubleshooting](#troubleshooting).
- **Google, when you sign in again.** Signing in as a different Google account,
  or with Microsoft instead, cancels the earlier Google access in the same way.
  Signing in again as the same account does not, because Google could cancel
  the new access too. If you changed to an app in a different Google Cloud
  project, remove the old one at the address above, unless another site uses
  that access. On a copy of the site, the old app may be the live site's:
  removing it would stop the live site reading bounces.
- **Microsoft.** Microsoft gives the site no way to cancel only its own access,
  so its app keeps its access until you remove it in the account's security
  settings. On a copy of the site, leave it unless no other site uses that access.

**When the card says it could not sign in,** the access was removed or has
run out. Choose **Edit** and sign in again. This happens when someone removes
the app's access, when the client secret expires (Microsoft secrets have an
end date), when the Gmail account's password changes, after six months
without use for Google, or when a Google app is still in testing. Microsoft
gives the site a fresh grant on each check, which the site keeps.

**Sending limits.** These are the provider's figures for sending, not for this
feature, so check they suit your club's volume before sending through these
accounts. As published on 1 Dec 2026, and subject to change by the provider:

- Google Workspace: 2,000 messages a day per user (500 on a trial), 10,000
  recipients a day, 3,000 external recipients a day, and 100 recipients per
  message over SMTP.
- Gmail (personal): about 500 emails a day, and 500 recipients per message.
- Microsoft 365 (Exchange Online): 10,000 recipients a day, 30 messages a
  minute, and up to 1,000 recipients per message.
- Outlook.com (personal): Microsoft sets separate limits for personal
  accounts; check its current figures.

**Sending through Microsoft 365 with a password is ending.** Microsoft has
announced that sending with a password over SMTP (SMTP AUTH Basic
authentication) is turned off by default for existing Microsoft 365 tenants
from the end of December 2026, and that an administrator can turn it back on
only until a final removal date it has yet to set. This feature reads bounces;
it does not change how the site sends. Check Microsoft's current timeline
before relying on a Microsoft 365 account for sending.

Known limits:

- One mailbox, the account that signed in. A Microsoft shared mailbox is not
  supported.
- A bounce counts only when it carries the id the site gave the email. Google
  also names that id in its reports, which the site reads when the copy of
  your email at the end of the report is missing.

### On a copy of the site, or one not declared as live

Only the club's live site reads the mailbox, because reading marks each bounce
report as read there. Which site this is comes from
[Environment Safety](environment-role.md), never from a guess. Where a mailbox
is named and a site does not read it, the **Bounce mailbox** card says so and why:

- **A copy** (a test site, or a restored backup) connects to nothing and asks
  Google or Microsoft for nothing. Its runs are recorded as **Skipped** and
  nothing needs doing. Any last check the card shows may be the live site's,
  from before the copy was made.
- **A site that has not said which it is, or could not read its own safety
  setting**, does not read the mailbox either. Its runs are recorded as
  **Failed** on [Background Jobs](background-jobs.md), because if this is the
  live site its bounces are waiting. Follow the card:
  [declare the live site](environment-role.md#declare-a-live-site) or, for the
  safety setting, check the database. The next run then starts on the bounces
  waiting inside the 30-day limit above, up to 200 messages a run.

You can still name a mailbox, sign in and turn it off on either. Signing in on
a copy gives that copy its own access. Google allows 100 such accesses for each
Google account and app, and a new one past that ends the oldest without warning
([Google's page](https://developers.google.com/identity/protocols/oauth2#expiration)).
So do not keep signing in on copies with the live site's app.

### Deal with an exhausted email failure

Each row in **Exhausted Email Failures** shows **Open booking** when the email
was about a booking that still exists (or *Booking no longer exists* when it was
deleted), and **Open member** when the email was addressed to a known member.
What you can do next depends on whether the system kept a copy of the message:

1. **The row has Try again.** The system still holds the message. Choose
   **Try again** and confirm. Nothing is sent straight away: the email goes back
   to the retry job, which sends it on its next run (usually within 30 minutes)
   after checking again that the recipient is not suppressed, that the booking's
   **No emails** switch is off, and that any link to the booking is still right
   for the recipient.
   If that one attempt fails too, the row comes back here. If someone else
   already pressed it, or the email has since gone out, you are told so; refresh
   the list.
2. **The row has Send a fresh copy from the booking.** It is a booking
   confirmation, pre-arrival reminder or guest payment link about a booking that
   still exists. These carry a door code or payment link, so no copy was kept and
   **Try again** is not offered. Follow the link and send a fresh copy, as in
   [Send a fresh copy of a booking email](#send-a-fresh-copy-of-a-booking-email);
   the failure archives itself once the copy has gone.
3. **The row says the address is blocked.** Nothing can be sent to it while
   its suppression stands, so **Try again** and the other resends are not
   offered. If the member asks to receive email again, clear the suppression
   (see [Blocked addresses](#blocked-addresses-bounces-and-complaints)); the row
   then shows whatever can still be done for it, which may be nothing but
   **Archive**. Otherwise choose **Archive**.
4. **The row says it can't be resent from here.** The message held a sign-in
   link, a door code or a payment link, so no copy was kept, or its copy was
   cleared when it was retired. A booking approval email keeps no copy either,
   because the officer who approved it was told to contact the member. A booking email saved before the club's
   per-booking **No emails** switch existed is treated the same way: it records
   no booking, so the retry job could never check it and would only retire it
   again. An email about a booking that has since been deleted is treated the
   same way: it is not sent, because the booking it describes no longer exists.
   Use **Open booking** or **Open member** to send the member a fresh message
   (a deleted booking has no link), or, where the row says so, reissue it from
   **Token Email Recovery**. Then choose **Archive**.

**An email the app stopped while sending.** The app records each email just
before it hands it to the mail server. If the app stops between the two (a
crash, deploy or restart), the retry job finds the email within about an hour
with the default mail settings (longer if the mail server timeouts have been
raised, up to about two and a half hours). If it had not reached the mail
server, the retry job sends it, and you see nothing. An officer alert that its
own feature sends again (a payment, refund, Stripe or unsent-notice alert) is
left to that feature instead. Otherwise the row lands here, and every admin
whose role can **edit** Support & System gets an email about it:

- **May already have been delivered** on the row means the app stopped while
  the email was being handed over, so the recipient may have it. It is not
  sent again by itself. Ask the recipient, or check the booking, before you
  choose **Try again**: the confirmation warns that they may receive it twice.
  If they have it, choose **Archive**. If you try again and that copy fails, the
  row comes back with the same note and the same admins are told again, because
  the first copy may still have arrived. The failure reason is then the new
  attempt's own (ALP-1121). If that copy is instead withheld because **No
  emails** is on for the booking, or stopped because the address is blocked, the
  row leaves this list (ALP-1141). After **No emails**, the booking page goes on
  saying that an earlier copy may have arrived; it does not list an email
  stopped by a blocked address. For the offer email of a live waitlist offer,
  the Waitlist page goes on saying so in both cases.
- A failure reason starting **Never sent** means it never reached the mail
  server and no copy was kept. Some features send their email again by
  themselves, so check the recipient has not had a newer copy, then send a
  fresh one from the booking or member if needed, and archive the row.

Emails the app stopped on more than seven days ago are not looked at.

**Archive and Try again together.** Both are recorded in the audit log, and
the newer of the two decides where a row shows. A row you archived and then
tried again shows as active if it fails again; a row tried again and then
archived stays archived — unless the email failed again after you archived
it, in which case it is active again.

**Totals.** **Total exhausted** counts every exhausted failure. The list itself
reads only the newest 200; when there are more, a note says so, and the active
and archived counts then cover only those 200.

### Send a fresh copy of a booking email

The booking confirmation, the pre-arrival reminder and the guests' separate
payment link carry a door code or a single-use payment link, so the club never
keeps their body and a failed one is never retried. To get the member the
message anyway, send a **fresh copy** from the booking.

1. From the failure's **Send a fresh copy from the booking** link, or straight
   from the booking's page, open the **Send a fresh copy of a booking email**
   section. It lists the three emails, says how many earlier copies failed, and
   says why an email cannot be sent right now (for example "This stay has
   ended").
2. Choose the email's **Send fresh …** button and confirm. You choose only which
   email; you cannot change the address, the wording or any amount.
3. Read the result under the button. Only "Sent to …" means the member was sent
   it. Anything else — the booking's **No emails** switch, a suppressed or
   placeholder address, a copy of the site that does not email members — says
   nothing was sent and what to fix first.

What a fresh copy is:

- **Newly rendered, never recovered.** It is built from the booking as it is
  now: its current owner (an organisation's contact for an organisation
  booking), dates, party, price, payment state and the lodge's current door code.
- **A new payment link.** The guest payment link goes to the separate guest
  booking's owner, as it always does. Sending it makes a new link and the old
  one stops working; you cannot send another within a minute.
- **One at a time.** The same email cannot be sent again for the same booking
  within two minutes after a recorded send. This check does not reserve a send: two officers submitting at exactly the same time may both send a confirmation or reminder. Payment links use the existing locked one-minute cooldown.
- **Recorded only when sent.** A sent copy archives that email's earlier
  exhausted failures for the booking, with the reason "Superseded by a fresh copy
  sent from the booking", and writes a "Fresh copy of a booking email sent" row
  to the audit log, linking the new delivery log and the earlier failed copies. The failed rows themselves stay in the email log as history.
  A send that did not go out archives and records nothing.
  If the email was sent but its archive or audit write failed, the result warns
  you to check the delivery log before sending again.
- **The daily reminder still runs.** A pre-arrival reminder sent within the
  daily reminder's window counts as that reminder; one sent earlier does not, so
  the member still gets the usual reminder nearer the stay.

You need **Bookings** edit access to send. With view access the section shows
what failed but the buttons stay off. **Token Email Recovery** is unchanged and
still reissues nomination, account-setup and membership-cancellation emails
from this page.

## Settings reference

This is a monitoring page with two settings, both Full Admin only: the relay
service's bounce-report secret
([Connect bounce reports from your mail service](#connect-bounce-reports-from-your-mail-service)),
and the **Bounce mailbox**
([Read bounces from your mailbox](#read-bounces-from-your-mailbox)): mail
server, port, encryption (TLS or STARTTLS, never unencrypted), user name,
password and folder; or, for Google Workspace or Gmail and Microsoft 365 or
Outlook, the club's app (client id, client secret, and for Microsoft the
directory) and a sign-in
([Read bounces from a Google or Microsoft mailbox](#read-bounces-from-a-google-or-microsoft-mailbox)).
With no mailbox named, bounces are not read from a mailbox. The figures it
shows:

| Section | Key figures | Action available |
| --- | --- | --- |
| Bounce and complaint reports (relay services only) | Whether the declared service's webhook is connected, its address | Save or remove the service's webhook secret; remove a secret stored for a service not in use (Full Admin) |
| Email Deliverability | Active suppressions (bounced/complained recipients) | Clear a suppression (support edit) |
| Token Email Recovery | Active / reissued / scanned counts, per-failure list | Reissue a token email (support edit) |
| Exhausted Email Failures | Active / reviewed / total exhausted / max attempts / scanned counts, plus each row's failure reason, booking and member links | Try again when the row holds a copy of the message; for a booking confirmation, pre-arrival reminder or guest payment link, send a fresh copy from the booking (bookings edit); otherwise follow the displayed recovery instruction; then archive (support edit) |
| Admin Alert Delivery | Recent escalations, lookback window (days) | — (informational) |

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| A member never got any email | Their address is suppressed after a bounce/complaint | Confirm the address, then clear the suppression here |
| An address keeps bouncing but is never blocked, on SMTP2GO, Mailgun, Postmark, SendGrid or Resend | The service's bounce reports are not connected, or `EMAIL_RELAY_SERVICE` names a different service | Connect them: [Connect bounce reports from your mail service](#connect-bounce-reports-from-your-mail-service) |
| The service's webhook log shows failed deliveries with a 401 | The password, key or secret saved here differs from the service's, or none is saved | Save it again here, copied from the service (or generate a new password and update the webhook address) |
| A member who marked an email as spam still got an invoice | Invoices are emailed by Xero, which the block does not cover (owner decision D7) | Nothing to fix in the app; contact the member if needed |
| An exhausted failure says the address is blocked | The recipient bounced or complained | Clear the suppression if they want email again; otherwise archive the failure |
| A nomination, account-setup or membership-cancellation email never arrived | The tokenised email failed | Reissue it from **Token Email Recovery** |
| A booking confirmation, pre-arrival reminder or guest payment link failed and was not retried | It carries a door code or payment link, so no copy is kept to retry | Follow **Send a fresh copy from the booking** and send a fresh copy; the failure archives itself once the copy has gone. If the booking has been deleted there is no link: contact the member directly, then archive the failure |
| An email failed after a provider outage and the row has **Try again** | The retry job used all its attempts during the outage | Once the provider is working, choose **Try again**; the next retry run sends it |
| A row says **May already have been delivered** | The app stopped while it was handing that email to the mail server, so it cannot tell whether it arrived | Check with the recipient. Choose **Try again** only if they did not get it; otherwise archive the row |
| A failure says **Never sent** | The app stopped before handing the email over, and the message kept no copy | First check that the recipient has not had a newer copy, as some features send their email again by themselves. If they have not, send a fresh one from the booking or member. Then archive the row |
| A failure says it was not retried because recipient authorization context predates #2362 | The legacy booking email was retired fail-closed; this is a security retirement, not three provider send attempts | Follow the displayed instruction: regenerate a fresh email through the current booking workflow, manually re-send it only if it is still needed, then archive the failure |
| The action buttons are greyed out | Your role has support view, not edit | Ask a full admin for Support & System edit access |
| Lots of exhausted failures at once | A provider outage or misconfiguration | Check email delivery config in [`../../CONFIGURATION.md`](../../CONFIGURATION.md#email-delivery); once resolved, try again the rows that offer it and archive the rest |
| The list says it shows only the newest 200 | More than 200 exhausted failures exist | Work through and archive the newest; **Total exhausted** is the true figure |
| Figures look stale | The page snapshots on load | Click **Refresh** |
| Members' addresses that bounce keep being emailed, and the club does not use Amazon SES | No bounce mailbox is named | Name it in the **Bounce mailbox** card |
| The **Bounce mailbox** card says this site does not read the mailbox, or bounces are not being read | This site is a copy, has not been declared as the club's live site, or could not read its safety setting | On a copy, nothing. On the live site, follow the card; see [On a copy of the site](#on-a-copy-of-the-site-or-one-not-declared-as-live) |
| The **Bounce mailbox** card says the last check could not sign in | The password changed, or was stored under an encryption key the site no longer has | Choose **Edit** and enter the password again |
| The **Bounce mailbox** card says it could not reach the server | Wrong server name or port, the server is down, or the name points at a private network address, which is refused | Check the details with your mail host |
| The **Bounce mailbox** card says a Google or Microsoft mailbox could not sign in | The app's access was removed or ran out, or its client secret expired | Choose **Edit** and sign in again; enter a new client secret if it expired |
| Signing in with Google or Microsoft returns "The provider would not finish the sign-in" | The client id, client secret or redirect URI in the app registration does not match the card | Copy the redirect URI from the card into the app registration exactly, and enter the client id and secret again |
| The **Bounce mailbox** card says Google did not confirm that the earlier access is cancelled | Google refused the request (the access may already have been removed there), did not answer in time, or the saved access could no longer be read | Sign in to the Google account that was connected before (the [audit log](audit-log.md) names it, and still does after the message has gone), go to [myaccount.google.com/permissions](https://myaccount.google.com/permissions) and remove your club's app if it is listed. Leave it if another site uses that access, or if the card shows a Google sign-in with that account |
| The **Bounce mailbox** card says the site could not confirm whether a change was made | The connection dropped, or the server did not answer in time or reported an error, so the change may or may not have been made | Reload the page and check what the card shows. If a Google sign-in was removed, the [audit log](audit-log.md) says whether Google confirmed; no entry saying so means it did not, so follow the row above for that account |
| A Google sign-in was not saved, and the card says Google still allows the access you gave | Someone else changed the mailbox during the sign-in, or Google gave no verified address | Sign in again. If you will not, remove your club's app at [myaccount.google.com/permissions](https://myaccount.google.com/permissions), unless another site uses that access or the card shows that mailbox |
| The **Bounce mailbox** card says Google was not asked to cancel the earlier access | This site is a copy, has not been declared as the club's live site, or could not read which installation it is | On a copy, nothing to do unless no other site uses that access; then remove your club's app at [myaccount.google.com/permissions](https://myaccount.google.com/permissions). On the live site, remove it there from the account the [audit log](audit-log.md) names, unless another site uses that access or the card shows a Google sign-in with that account. Then check the site is [declared as live](environment-role.md#declare-a-live-site) |
| A bounce arrived but nothing changed | It was a delay warning, was not a standard delivery-failure report, or was about an email sent more than 30 days ago or to a different address | Nothing to fix; clear or block the address by hand if needed |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling monitoring guides: [System Health](health.md),
  [Background Jobs](background-jobs.md), [Audit Log](audit-log.md).
- Comms hub: [Notifications & Email](notifications.md).
- Reference: email delivery configuration in
  [`../../CONFIGURATION.md`](../../CONFIGURATION.md#email-delivery) and the email
  section of [`ARCHITECTURE.md`](../ARCHITECTURE.md).

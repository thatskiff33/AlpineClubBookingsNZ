# Delivery Rules

Audience: Operator

## What it is

A per-template switch that decides whether each automated admin or system email
is actually sent when a job or alert fires. Every template has a built-in
default; you can leave it, quieten it to send only when there is real content,
or turn it off entirely. Find it at
**Admin → Messages & email → Delivery Rules**
(`/admin/messages/notification-rules`). You can also open it from the
**Delivery Rules** card on the Notifications & Email hub.

Delivery rules are edited under the **support** ("Support & System") permission
area: a support **edit** role can change a rule; a view-only support role sees
the list but the selector is disabled.

## When you'd use it

- A recurring digest or alert is too noisy and you want it sent only when it has
  something to report.
- You are switching a provider off temporarily and want to stop a class of email
  at the source.
- You want to re-enable an alert that was previously turned off.

## Step-by-step

### Change a template's delivery mode

1. Open **Delivery Rules**. Each row is one template, with its **Default** shown
   beneath the name.

   ![Delivery Rules: a list of email templates, each with its default mode noted and a delivery-mode selector on the right](../images/admin/admin-notification-rules.png)

2. Use the selector on the right to pick a mode. The change **saves
   automatically** — there is no separate Save button.
3. A template shown as **Locked** cannot be changed here — its delivery is
   essential (for example a security or bearer-token email, or a money alert
   such as *Bank transfer amount needs checking*, #3979, *Money on a cancelled
   booking's invoice*, ALP-1131, or a card payment dispute, #4911) and is fixed by the
   system. The always-on admin alerts are listed under
   [Recipients](notification-recipients.md#always-on-alerts).

## Settings reference

| Mode | What it does |
| --- | --- |
| **Always send** | The email is sent every time its trigger fires |
| **Only when content exists** | The email is sent only when it has something to report (e.g. a digest with at least one item); otherwise it is skipped |
| **Do not email** | The template is suppressed — the trigger runs but no email goes out |
| **Locked** (not a choice) | The template's delivery is essential and cannot be changed |

| Element | Detail |
| --- | --- |
| Default | Each row shows its built-in default mode; the constraint on a new rule is that unknown templates default to that value |
| Autosave | Selecting a mode PUTs immediately; a failed save reverts the row and shows an error toast |
| Stale-rule notice | A banner appears if any delivery rules point at templates that no longer exist ("N stale delivery rules need database cleanup") |

The **Your authenticator was reset** email (#4618) is account-security mail,
like the password-reset and email-change notices. It goes to the member whose
authenticator and passkeys were reset, and no booking flag withholds it.

**Booking Cancelled: Lodge Full When Payment Arrived** (ALP-1376, listed as
*Admin Lodge Full Booking Cancelled*) is an ordinary admin template here, on by
default. It tells officers that a card payment or bank transfer arrived after the
lodge had filled, so the booking, or only the place for a member's guests, was
cancelled, and what goes back. Each officer can also turn it off with their
payment failure preference.

Think before you set it to *Do not email*. A bank transfer credited to the member
in full no longer sends the **Payment Failed** alert, because this notice gives
the same amounts. A club that turns this notice off is not told of those
cancellations at all. The member is still told, and **Payment Failed** still comes
when there is something to check: an organisation's booking, nothing credited, a
part payment, cash shared with other bookings on the invoice, an amount Xero did
not give in full, or a refund that only a Xero credit note records.

**Waitlist Offer Blocked** (ALP-1447) is an email to a member, so it is not
listed here. It tells a waiting member which lodge cannot offer them a place, and
why ([Waitlist](waitlist.md#when-a-rule-blocks-an-offer)). To stop it for one
booking, turn on that booking's **No emails**. That also pauses offers to it.

The three "not sent" alerts, **Booking confirmation not sent**, **Waitlist
email not sent** and **Booking email not sent** (#5433), are ordinary admin
templates here. Each tells officers that an email a member was owed did not
reach them and will not be sent automatically. Set one to *Do not email* and
that email is still dropped, but nobody is told.

**An email to a member could not be sent** (*Admin Email Withheld*) is
different: it is locked, so it cannot be turned off here. The app sends it when
it could not read a booking's **No emails** setting and held an email back. The
alert says what happens next, so do what it asks rather than sending the email
again straight away (ALP-1065):

| The alert says | What to do |
| --- | --- |
| The app tries it again by itself | Do not send it again. The next try is usually within the hour. It is sent if **No emails** is off and not sent if it is on. If the setting still cannot be read, the app keeps trying, without another alert |
| The part of the app that sends it normally sends a new one | Do not send one yet: it usually goes within a few hours. If the recipient still has not had it by the next day, check the booking, then contact them or send a fresh one if **No emails** is off |
| A payment link for the guests was held back | Check the booking. If **No emails** is off, check the recipient has not had a newer link, then send a fresh one from the booking page. The app may take about two days to send one itself, or not send one |
| The app could not confirm that it had recorded the email | Wait until the app has been working normally for a few hours, then ask the recipient before you send anything |
| It will not be retried | Check the booking. If **No emails** is off, check the recipient has not had a newer copy, then send a fresh one |

No alert is sent when another part of the app has already picked the email up.

**Admin Email Interrupted** is locked in the same way. The app sends it when it
stopped (a crash, deploy or restart) while it was sending an email, and will not
send that email again by itself (ALP-1115):

| The alert's title | What to do |
| --- | --- |
| *Email delivery not confirmed* | The recipient may already have the email. Check with them before you press **Try again** in [Email Deliverability](email-deliverability.md#deal-with-an-exhausted-email-failure), or they could get it twice. If you press it and that copy fails, you get this alert again, because the first copy may still have arrived (ALP-1121) |
| *Email delivery permanently failed*, saying the email was never sent | No copy was kept. Check the recipient has not had a newer copy, then send a fresh one |

**Admin Email Failure**, also locked, has the title *Email delivery permanently
failed* too. It says the email failed after several attempts and will not be
retried. It is not used for an email marked **May already have been delivered**.

**Confirm pending guests now** asks whether to email the member (#5470). When
the booking's saved card is charged, **Confirm and email member** sends the
member one booking confirmation, whether the officer's click or Stripe's
payment notice finishes the booking. **Confirm without emailing** sends none,
and that holds for the charge the officer started even when it finishes after
the click (the card network still processing it, or a lost reply). It is
dropped, and the member confirmed as usual, when the member has to complete the
payment themselves: their bank asks them to approve it, or they pay through
their own payment link or the booking's payment page. A later officer who
confirms with **Confirm and email member** also drops it, including on an
earlier charge the click picks up. **Confirm without emailing** does not stop
the confirmation of a payment the click did not start: the member's own
payment already in progress on that card, an earlier charge still going
through that the click uses instead of charging again, or a charge the same or
another officer started earlier with **Confirm and email member**. That
earlier payment's own choice stands, and the result is the same whichever of
the click and Stripe's payment notice finishes the booking, except after a
rare database failure between the card's answer and the app recording it,
when the member may not be confirmed. The officer is then told "This payment
was not started by your click, so the member gets their usual confirmation."
instead of "The member was not emailed.", and the audit log records no
suppression. The other answers after **Confirm without emailing** say what
happens to the member's email too (#5681):

- **Another payment had already paid the booking** while the click was going
  through: the officer is told what that payment decided (the member was not
  emailed, or gets that payment's usual confirmation), followed by what
  became of the officer's duplicate charge. When the app cannot tell which
  payment paid the booking (it was paid in cash or by bank transfer, or the
  duplicate was kept for an admin to check), the officer is told that that
  payment's own rules decided.
- **The charge is still processing**: the officer is told whether the member
  will be emailed when it completes. A "do not email" choice still gives way
  if the charge fails and is handed to the member to pay, or an officer
  confirms it again with emailing on.
- **The card needs the member's bank approval**: once the booking is handed
  back, the officer is told the member gets their usual confirmation when they
  complete it.
- **The charge was taken but the booking could not be finalised yet**: the
  officer is told whether the member will be emailed when it is.

The officer is told nothing about email when the app cannot be sure: the
booking was no longer the click's to hand back, the hand-back failed, the
member's bank approval is still to come on a charge that reads "do not email"
(the member's own payment page clears that choice), the charge's record could
not be written before the failure, or the record could not be read. Answers
that confirm nothing, such as a refused or failed charge, say nothing about
email either. These are not delivery rules and are not set on this page.

### Bulk email categories

Delivery rules govern automated emails. Bulk email that an admin sends —
[Communications](communications.md) and a notice's
[email on publish](member-notices.md#email-on-publish-optional) — is governed by
the member's own preferences instead, according to its category (#4987,
[`INV-PRIV-026`](../invariants/analytics-and-privacy.md#inv-priv-025)):

| Category | Member preference | A member who never saved preferences |
| --- | --- | --- |
| **Club notice** — club business | **Club notices**, on unless turned off | Receives it |
| **Club newsletter** — optional news | **Club newsletters**, off unless turned on | Does not receive it |

Email suppression (bounces and complaints) applies to both. A complaint also
sends officers the **Admin Email Complaint** alert, once per complaint report
for each address it names (owner decision D6; a report redelivered after its
block was lifted can alert again, #5568), on the Reported issues preference
(D4); like any admin alert, it can be muted here, and then none is sent (#5469).

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| The selector is disabled | Your role has support **view** but not **edit** | Ask a full admin for Support & System edit access |
| A template shows **Locked** | Its delivery is essential and fixed | Nothing to change — it is intentionally not editable |
| "N stale delivery rules need database cleanup" | A stored rule references a removed template | Raise it with a developer; it is a data-cleanup task, not an operator setting |
| An email still arrives after I set *Do not email* | A different template covers that event, or the change did not save | Confirm the row saved, and check the exact template name against [Email Messages](email-messages.md) |
| A member asked for a password reset or sign-in link and got nothing | 3 requests for that email had already been made since the hour's count began, from any internet address. A request counts even when it sends nothing, and further requests that hour are answered normally but send nothing (#4613). It is a security limit, not a delivery rule | Ask them to wait an hour and request one again. See [SECURITY.md](../SECURITY.md#per-account-email-request-limits-4613) |

## Related links

- Back to the [documentation hub](../README.md).
- Hub: [Notifications & Email](notifications.md).
- Sibling guides: [Recipients](notification-recipients.md),
  [Email Messages](email-messages.md),
  [Email Deliverability](email-deliverability.md).
- Reference: the template catalogue in
  [`../../src/lib/email-message-registry.ts`](../../src/lib/email-message-registry.ts).
  Which templates are admin alerts, and which of those cannot be muted, is in
  [`../../src/lib/email-message-template-classes.ts`](../../src/lib/email-message-template-classes.ts).

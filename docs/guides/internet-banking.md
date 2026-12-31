# Internet Banking

Audience: Operator

## What it is

The settings for **Xero-invoiced Internet Banking payments** (bank transfers):
whether beds are held while a payment is pending, how long that hold lasts, and
the minimum lead time required before check-in. Find it at **Admin → Finance → Internet Banking** (`/admin/finance/internet-banking`); the page's back-link goes to
**Xero Setup** (`/admin/finance/xero/setup`).

Internet Banking is a **finance** permission area: finance view to read, finance
**edit** to save. It depends on the Xero integration and the Internet Banking
payments module — the page shows whether each is on.

## When you'd use it

- You want to offer (or stop offering) Internet Banking as a booking payment
  method backed by a Xero invoice.
- You need to change how long a bed is held while waiting for a bank transfer to
  reconcile, or the minimum notice before check-in for an Internet Banking booking.

## Step-by-step

### Configure holds and lead time

1. Go to **Admin → Finance → Internet Banking**. The badges show whether the
   module is ready, Xero is on, and Internet Banking is on.

   > This page only exists when the **Xero integration** and **Internet Banking
   > payments** modules are both enabled (`src/config/feature-routes.ts`);
   > otherwise the route returns *Not Found*. The demo seed leaves Xero off, so no
   > screenshot is captured here.

2. Tick **Hold beds while Internet Banking payment is pending** to confirm bookings
   immediately and release them if Xero has not reconciled payment before the hold
   expires.
3. Set the **Hold duration** (1–30 days) and the **Minimum lead time before
   check-in** (0–365 days), then click **Save Settings**.

## Settings reference

| Setting | What it controls | Default | Notes / constraints |
| --- | --- | --- | --- |
| Hold beds while Internet Banking payment is pending | Whether a bed is held pending reconciliation | from server | When on, bookings confirm immediately and release if unpaid at hold expiry |
| Hold duration | How long a pending-payment hold lasts | from server | Integer 1–30 days |
| Minimum lead time before check-in | Minimum notice for an Internet Banking booking | from server | Integer 0–365 days |

When a held booking's hold expires unpaid, the payment cron cancels the booking,
fails the pending payment, queues an invoice-clearing credit note, and emails the
member — see the operational-Xero behaviour in
[`ARCHITECTURE.md`](../ARCHITECTURE.md#operational-xero).

**A hold that has started being paid is kept, not cancelled** (#3643). Before it
releases a hold, the cron reads the booking's invoices from Xero. If Xero shows
any payment against them — say $150 of a $300 invoice — the booking stays
confirmed, its beds stay held, and admins get one **Internet banking hold needs
attention** email with the booking reference, the invoice link, and what has
been paid and what is still owing. Nothing is refunded or credited. Either wait
for the member to pay the rest (the booking is marked paid once Xero shows the
invoice fully paid), or cancel the booking in the app. The cancellation records
the part payment as money received, applies the club's cancellation policy to
it and returns the refundable share as account credit, and clears only what the
invoice still owes with a credit note reading "Unpaid balance cleared - booking
cancelled". The cancel dialog checks Xero the same way before you confirm, so
the credit it shows is the credit the cancellation gives. If the booking belongs
to an organisation, or Xero cannot give the amount paid exactly, the app cannot
credit the payment: the email says so, an officer's cancel treats the booking as
unpaid (no refund, no credit, invoice left open) and the treasurer is emailed to
settle the payment by hand in Xero, and a member cancelling online is asked to
contact the club. That cancel also puts one item with no amount in **Money to
settle** on the admin payments page. Once you have settled the payment in Xero
and cleared what the invoice still owes, close the item with a note saying what
you did; the Xero repair tool then stops listing the booking for review.

**Cancelling an organisation's booking it has already paid for.** A member's
refund for a bank transfer is held as account credit. An organisation has no
account, so the app never offers it credit. When you cancel its paid booking and
your cancellation policy gives money back, the app puts one task in **Money to
settle** on the admin payments page and emails admins. Pay the organisation by
bank transfer, then mark the task paid back. The amount uses the policy's
account-credit percentage, and the cancel dialog shows it before you confirm.
For example, a $300 booking cancelled at 50% raises a task for $150. An
organisation that paid by card is refunded to that card, at the card
percentage.

**An organisation's payment that arrives too late.** When a transfer arrives for a
booking that is already cancelled, or that has to be cancelled because the lodge
has no beds left, a member gets the money as account credit. An organisation has
no account, so the app puts one hand-back task in **Money to settle** on the
admin payments page and emails admins. Pay the organisation back by bank
transfer, then mark the task paid back. If Xero did not say in full how much
arrived, the task and the email say so: check the bank statement first. If
nothing arrived, dismiss the task as **The money never arrived**. If the app says
it can't tell which recorded payment the refund is for, choose **Not now** and ask
the treasurer to check the booking's payments. If a
different amount arrived, dismiss the task as **Raised in error** with a note,
pay back what did arrive, and raise its credit note in Xero by hand. The app will
not show that refund, so put the amount you paid in the note, and check that note
before you approve any later refund request for the booking. When it was the
lodge that had no beds left, the organisation is emailed that its booking is
cancelled and that the club will be in touch.

**When the lodge had no beds left** (ALP-1376), the member or organisation gets
one **Booking Cancelled: the Lodge Was Full** email. It gives the reason and says
what goes back. Officers get one notice of the cancellation with the same
figures, unless your club has [turned that notice off](notification-rules.md).
Officers get a **Payment Failed** alert as well only when there is
something to check: an organisation's booking, a part payment, cash shared with
other bookings on the invoice, a refund recorded only in Xero, or an amount Xero
did not give in full.

**Another transfer after that.** If more money then arrives on the same invoice,
the app does not credit it, for a member or an organisation. It puts a separate
task in **Money to settle** for the extra amount only, and emails admins. For
example, $120 arrived and was credited, then another $180: the task is for $180.
The task is raised once Xero gives the invoice's cash in full. Check the invoice
in Xero and the bank statement, return the money, then mark the task paid back.
If the money was already sent back, dismiss it as **Already paid another way**;
if you already added it as account credit by hand, as **Raised in error**. If the
money was never there, because someone typed a payment in Xero by mistake,
dismiss it as **The money never arrived** and fix the mistake in Xero too: the
refund is cancelled, and any payment recorded with it comes out of the booking's
records, so Net Collected no longer counts it. If a real payment arrives later, the app raises a
new task for it. If you have marked any of that transfer as paid back, the app
refuses. You can put the task back if the money does turn up, unless a newer task
may be for the same transfer. Work from the newer task, and ask the treasurer if
the bank statement shows more money than it is for.

When you close the task the app reads the invoice from Xero again, so a real
payment that has already replaced the mistake gets its task straight away. If
Xero couldn't be reached, the app says it has not finished and tries again by
itself, even after a restart. If that later try gets only part of the answer,
the finance contacts get one **Xero Sync Error** email, usually within half an
hour of it: check the invoice in Xero, then open the booking and choose **Sync
from Xero now**. If no new task or email arrives and you still expect a payment,
choose **Sync from Xero now**. If the task is an older one, raised before the
app recorded which payments it was for, the app does not read the invoice and
says so. Take the mistake out of Xero, then open the
booking and choose **Sync from Xero now**. If Xero answered but did not say in
full how much has been paid, the app asks you to do the same. If that sync gets
only part of the answer too, it says so and names the invoice: check the invoice
in Xero and the bank statement, or try again later. If the sync could not finish,
try it again. If the first
payment is also deleted and typed in again while the mistake is still in Xero, a
new task for the mistake may appear: take the mistake out of Xero, then close
that task the same way. The mistake may also have stopped the app clearing what
the invoice still owed after the cancellation. The app doesn't try that again,
so if the cancelled booking's invoice still shows an amount due, raise the
credit note in Xero by hand.

**Raised in error** tells the app the money was dealt with, so it raises no
second task for that amount. If the payments on the invoice have changed since
the task was raised, or the app never recorded which ones they were, it cannot tell new money from
old. It then sends *Money on a cancelled booking's invoice* once, naming the
closed task, and asks you to check the bank statement. If money arrived that
nobody has returned, put that task back on the list and pay it there. When the
email names a different amount from the task's, it asks you to return the money
and raise its Xero credit note by hand, and to leave the task closed.

When the booking has an item with no amount for a part payment, the extra is noted on
that item instead, and the item comes back if you had closed it. It also comes
back when a different payment of the same or a smaller amount replaces the one it
noted. If money is
noted on it while you are closing it, the app refuses and asks you to look
again.

**When the first transfer came before the cancellation.** The cancellation
already dealt with that money under your cancellation policy, so only what
arrives afterwards is owed back. For example, $300 was paid, the booking was
cancelled, and another $100 arrived: the task is for $100, whatever the policy
kept of the $300. The app acts only once Xero shows the invoice as paid. The same
goes for the rest of a part payment that arrives after the cancellation. The task counts everything the invoice took beyond what the app
had recorded, so it can include extra money that came before the cancellation but
was never recorded. If Xero sends an old invoice again, a task can appear for
extra money somebody already returned, so check before you pay.

Sometimes the app cannot tell how much was paid before the cancellation, for
example because it kept the amount it had instead of the invoice's, or two
bookings share the invoice. It then raises no task and credits nothing. If the
invoice shows more than the app's receipts hold, it sends *Money on a cancelled
booking's invoice* to every admin who can edit Finance, once for each higher
invoice total. The email gives the booking reference, the invoice number, both
figures and the amount to check. A later one asks only about what is new since
the last, and reminds you to check whether the earlier amount was dealt with.
Check the invoice in Xero and the bank statement, and return by hand anything
that arrived after the cancellation.

No email goes when the receipts already hold as much as the invoice shows. That
can hide a late payment where an old receipt is too high: a receipt recorded as
$300 on an invoice that had taken $200, then another $100, says nothing.

**The booking records what the invoice collected** (#3979). When Xero shows a
booking's invoice paid, the app records the money the invoice actually took, so
a booking whose price changed before its invoice was raised is settled at the
new price, and its refunds and credits are sized from it. A credit note that
lowers an invoice nobody has paid yet (*Invoice correction — nothing refunded*)
is a price correction: a $300 invoice cut by $100 and paid $200 shows $200 paid
and nothing refunded. If the app cannot be sure the payment belongs to this
booking alone, it keeps the amount it had; either that, or a payment that is not
what the booking owes, sends admins with finance edit access a **Bank transfer
amount needs checking** email (it cannot be switched off) and puts a note on the
booking's history.

**When a credit note stops counting.** Where the app kept the amount it had, it
counts an invoice correction as money refunded. If that credit note is then
cancelled in Xero, taken off the invoice, or has its amount on the invoice cut,
the refund stops counting, in full or in part. For
example, $300 is recorded, a $100 correction was counted, and the booking is now
$200: once the correction is cancelled the app holds $300 against a $200
booking. Cancelling the booking credits the member up to the $200, less the
policy, and not the other $100. The app cannot tell whether the member paid that
$100, or has already had it back, so it gives nothing back by itself. It sends
the same **Bank transfer amount needs checking** email, usually within half an
hour, and puts a note on the booking's history. If the money is accounted for
again before the email goes, for example because the credit note is back on the
invoice or the booking was cancelled and its policy covered the money, no email
is sent. If the booking's price covers the whole recorded
amount, a cancel credits all of it under the policy and no email is sent. That
is so even where account credit also paid part of the booking: the policy keeps
its share of the bank transfer and of the credit, and no email asks about either.

When the email arrives:

1. Check first whether the money has already gone back to the member, by a
   cancellation, a bank transfer or a credit. The credit note may have recorded a
   refund, or an earlier alert may have been about the same one: never give the
   same money back twice.
2. Check the invoice in Xero. Refund or credit the amount only if the member paid
   it and has not had it back.
3. If you give it back outside the app, have that recorded on the payment
   **before the booking is cancelled**. Otherwise a later cancellation can give
   back some or all of the same money, for example where an extra payment or a
   supplementary invoice is still unpaid, or account credit paid part of the
   booking. There is no screen for this: ask the owner or a developer, who follows
   [MAINTENANCE.md](../MAINTENANCE.md#record-a-refund-made-outside-the-app-on-a-bank-transfer-5561).
4. If the credit note is back on the invoice in full, the app counts it again and
   nothing is needed for that email.

If the booking has a supplementary invoice that was cancelled in Xero, the figure
in the email can be too high: the app may not have read the cancellation yet, and
never learns it for an invoice made by hand. If an earlier email about the same
bank transfer may be about some of the same money, the new one gives the most the
two can be about together: never give back more than that for both.

**When the email follows a cancelled booking.** Cancelling a booking also reports
a credit note that stopped counting earlier and was never asked about: one
cancelled before the app had this check, or while the booking's price still
covered the money. The booking may also hold money the club's own policy kept on
an earlier change. That money is not owed back, so the email also gives the total
kept above the booking's price. Before refunding anything:

1. Find what the policy kept. In the booking's history, find any earlier change
   that lowered the price, and compare that drop, less any change fee, with what
   was given back for it. The history does not show what was given back. Look at
   **Account Credit** on the member's page, or at the credit notes in Xero.
2. Leave out any change made before the invoice was paid, including the one the
   cancelled credit note was for. Its credit note in Xero says "Invoice
   correction". It only lowered the invoice, so nothing was given back for it,
   and its drop is not money a policy kept.
3. Take off the total what the policy kept, and any money given back for an
   earlier alert that was not recorded on the payment before the booking was
   cancelled. What is left, up to the amount the email asks about, is the most
   that can be owed. Then check it as above.

Two examples, each with $300 recorded and a $100 correction that is cancelled:

- The correction took the price to $200. A later cut to $100 gave back $50 and
  the policy kept $50. The email asks about $100 and the total is $150. Take off
  $50 and $100 is left, so all $100 may be owed.
- The price was still $300 when the correction was cancelled. A later cut to $200
  gave back $50 and the policy kept $50. The email asks about $50 and the total is
  $50. Take off $50 and nothing is left, so nothing is owed.

**Checking recorded bank-transfer amounts is an operator task.** After an
upgrade that brings this change, ask whoever runs the club's booking system to
run the settled-cash audit (`pnpm run payments:audit-ib-settled-cash`, see
[MAINTENANCE.md](../MAINTENANCE.md#audit-bank-transfer-receipts-settled-at-a-stale-figure-3979)).
It lists bookings settled at an old figure. There is no screen to correct one:
the owner or a developer corrects the recorded amount and the refunded total
together, in the database. It also lists organisations' late payments that an
earlier version reported as account credit and never gave back.

If Xero shows the invoice **paid in full** but the app has not caught up, the
email says so; the next Xero sync marks the booking paid. If the invoice
**cannot be read** (Xero disconnected, down, or the invoice missing there), the
hold is kept too and admins get one email. The cron keeps trying and releases the
hold itself once Xero shows the invoice unpaid. If it still cannot be read seven
days after the hold deadline, the hold is released and a second email goes out;
the invoice-clearing credit note is only created once Xero can be read and shows
the invoice still owes it. If the check-in date arrives first, the stay has
started, so the hold is not cancelled at all: it is left for you to reconcile by
hand, with one email saying so. The cron does not read Xero for a stay that has
started, whatever the invoice shows.

**An extra amount after a booking change.** The booking's confirmation shows
what each issued supplementary invoice still owed when it was checked, with its
own invoice number and bank-transfer instructions. A part payment or applied
credit reduces that invoice's remaining amount; its original price increase is
not presented as what remains due. **Check more invoices** reaches the rest
when there are many, without combining observations from different checks into
one total. If Xero cannot confirm an amount, or the invoice has not yet been
issued, the page says so. A voided invoice may have a replacement: check Xero
before treating its withdrawal as money waived. The group's combined invoice
remains the organiser's responsibility.

**Groups work the same way.** When an organiser pays for a group with one
combined Internet Banking invoice and the settlement runs out of time while Xero
cannot show that invoice, the group keeps its beds for up to seven days past the
deadline, then is released. Once the check-in date of a group with an invoice
arrives, the group is never released by the app, even if Xero shows the invoice
unpaid or no longer has it: it is kept, and the treasurer gets one email, because the organiser may
already have paid by bank transfer (#3635).

The email goes to admins with the **payment failure** notification switched on.
A send that fails is retried on the next run, including the email for a hold
already released; one that reaches nobody (every address suppressed, for
example) is tried again a day later, not every run.

**An organiser cannot be invoiced over a card payment that is still going
through.** Choosing Internet Banking for the group first checks the group's card
payment with Stripe. If it is still processing, the organiser is asked to wait.
If it has already been taken, no invoice is sent: it settles the group, or is
refunded if the bill it paid has changed since. Someone who
joined after the card payment was started then pays for their own place. If
Stripe cannot be reached, nothing is invoiced and they are asked to try again,
and to contact the club if it keeps happening. If an organiser does, check the
club's Stripe key: waiting never clears a revoked key, or a restricted one
without the access `DEPLOYMENT.md` lists. A card payment that was started but never paid is dropped,
and the invoice is sent. Choosing card again checks the same way. The app does
not start another card payment for a group while it can see that one was taken
and not refunded. If that payment no longer matches the bill, the app tries to
refund it and alerts the club. The organiser is told to check with the club
before paying again.

**When the organiser cancels a group they paid for.** Each joiner's refund is
recorded in the app's ledger, and the club repays the organiser by bank
transfer. A task appears in **Money to settle** on the
[payments board](payments.md#pay-back-a-refund-for-a-cash-booking): it holds
the total as each joiner's place is cancelled and lists their shares. The task
is the record. Admins get the **Manual refund needed** email once the cancel
has worked through the joiners; if it could not go out, a background job sends
it later, and a task raised after the first was paid back gets its own email
(#4042; details in [payments](payments.md#pay-back-a-refund-for-a-cash-booking)).

**When a place in a group the organiser paid for costs more** (#4299). The app
bills the organiser, not the joiner, on a separate Xero invoice for the extra
and any late-change fee, and emails them the **Group Organiser Extra Invoice**
message. Reconcile the organiser's bank transfer against that invoice in Xero as
usual; the app reads the payment from Xero and records it on the joiner's
place. If the place is later cut back or cancelled, the app waives what is
still unpaid with a credit note (or voids an invoice nothing was paid on) and
refunds the paid part at the cancellation policy's percentage through the
organiser's refund task. If Xero shows the organiser's payment reversed after
part of it was refunded, the app changes nothing and puts a task in **Xero
Operations**: fix it in Xero, then choose **Resolve (fixed in Xero)**.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Everything is read-only ("… can view Internet Banking settings but cannot change them") | Your finance role is view-only | Ask a finance-edit admin |
| The page shows **Xero off** / **Module Not Ready** | The Xero integration or Internet Banking module is off | Enable Xero and the Internet Banking module — see [`CONFIGURATION.md`](../../CONFIGURATION.md#module-controls-and-admin-modules) |
| An expired hold was not cancelled and an **Internet banking hold needs attention** email arrived | Xero shows part (or all) of the invoice paid, or the invoice could not be read | Follow the email: wait for the rest, or cancel the booking in the app (the part payment is credited under the policy); reconnect Xero if it could not be read |
| A member is told a payment "the club needs to settle by hand" stops them cancelling online | The booking has a payment recorded that the app cannot credit (an organisation's booking, or Xero could not give the amount exactly) | An officer cancels it; the treasurer is emailed to settle the payment in Xero |
| A **Bank transfer amount needs checking** email arrived | The app kept the amount it had recorded (the payment could not be tied to this booking alone), or the member paid more or less than the booking owes (#3979), or a credit note that was taking money off the transfer was cancelled in Xero, taken off the invoice or cut, and left the recorded amount above the booking (#5561) | Check the invoice in Xero. Refund or credit an overpayment, or collect a shortfall. For a credit note, check first that the money has not already gone back. If the recorded amount is wrong, the owner or a developer corrects it with the refunded total, in the database (see the settled-cash audit in MAINTENANCE.md) |
| You get *Money on a cancelled booking's invoice*, saying the app has raised no refund task | More bank transfer money is on the invoice than the app's receipts hold, and the app cannot tell how much came before the cancellation (ALP-1131) | Check the invoice in Xero and the bank statement. Return by hand anything that arrived after the cancellation. If the email says an earlier notice covered part of it, check whether that part was dealt with. It is sent once for each higher invoice total |
| You get *Money on a cancelled booking's invoice*, naming a refund task closed as Raised in error | The money on the invoice may be what that task was for, or a new payment: the invoice's payments may have changed since the task was raised (ALP-1136) | Check the bank statement. If money arrived that nobody has returned, put that task back on the list and pay it there; if the email names a different amount, return it and raise its Xero credit note by hand instead. If it was already given back, do nothing |
| You get *Money on a cancelled booking's invoice*, saying the app left money off the refund list | A refund on that payment is recorded only by its Xero credit note, so it may already have given the money back (ALP-1245) | Check the credit note in Xero, any account credit given, the refund tasks the email names and the bank statement. If the money has gone back, do nothing. If it has not, return the amount in the email by hand and raise its Xero credit note by hand |
| Cancelling says the booking's payment changed while it was being cancelled | A further payment reached Xero after the cancel checked it | Cancel again; it re-reads Xero |
| Members aren't offered Internet Banking at checkout | The module is off, or the booking is inside the minimum lead time | Turn the module on and check the **Minimum lead time** value |
| An admin alert says "Booking may have been paid twice — card and Xero" | A card payment had already settled the booking, and Xero then reported its Internet Banking invoice paid too (#3638). The bank payment is recorded; nothing was refunded | Check the invoice's payment in Xero: if it is separate money from the member, agree with them which payment to refund; if it is the card money matched to the invoice by hand, correct the match in Xero |
| The same alert says the booking was "paid by card and later cancelled" | The booking was paid by card and cancelled, and a bank transfer then arrived against its Internet Banking invoice (#3638). The cancellation already settled the card payment; the bank payment is recorded and was not credited | Check the payment in Xero; if it is the member's money, return it or add it to their account credit |

## Related links

- Back to the [documentation hub](../README.md).
- Feature hub: [Finance dashboard](../finance-dashboard/README.md), and the
  [Xero subsystem](../xero/ARCHITECTURE.md).
- Sibling guides: [Payments](payments.md), [Xero Sync](xero.md),
  [Booking Messages](booking-messages.md).
- Reference: [operational Xero](../ARCHITECTURE.md#operational-xero) and the
  [payment and settlement](../invariants/payment-and-settlement.md) and
  [booking dates and capacity](../invariants/booking-dates-and-capacity.md)
  invariants.

# Stuck States

Audience: Operator

## What it is

A single operator queue for records that have got **stuck** — a payment that
never settled, a booking mid-transition, a Xero sync that didn't complete, an
email that exhausted its retries, a waitlist or bed-allocation edge case. Each
signal is grouped by domain, ranked by severity, given an owner, and linked
straight to the screen where you fix it. Find it at **Admin → Help & system → Stuck States**
(`/admin/system/stuck-states`).

The page is computed on each visit (it shows when it was generated). It is
read-only apart from the money actions below: settling a card refund Stripe
gave up on (**Paid another way**, **Try the card again**, **Nothing left
owed** or **Record the Stripe refund**), undoing a Stripe refund the app matched by itself, picking the refund a
voided bank refund note recorded, and answering a card refund's voided credit
note, which moves no money. It complements [System Health](health.md) (which watches services)
by watching **data** — see [`ARCHITECTURE.md`](../ARCHITECTURE.md)
(stuck-state dashboard).

## When you'd use it

- Your daily sweep for anything that silently fell out of a normal flow.
- A member reports a payment or booking that's "stuck" and you want to find and
  clear it fast.
- After an incident (provider outage, failed deploy) to catch records left
  mid-transition.

## Step-by-step

### Work the queue

1. Go to **Admin → Help & system → Stuck States**. The summary tiles show the count of
   **Critical**, **Warning**, and **Info** records and the total open signals.

   ![Stuck States with severity summary tiles, per-domain cards, and the operator queue table linking each signal to its fix screen](../images/admin/admin-stuck-states.png)

2. Scan the **per-domain cards** (payment, booking, Xero, email, waitlist, bed
   allocation, lodge) for where the problem is.
3. In the **Operator Queue** table, each row names the signal, its severity, its
   owner, and a count. Click **Open** to go straight to the screen that resolves
   it. An empty queue shows "No stuck states found."

### Bank transfer alerts not delivered

This critical Finance item means one of three emails about a bank transfer failed
three times: *Bank transfer amount needs checking*, *Money on a cancelled
booking's invoice* (ALP-1131), or *Bank transfer refund to check* (ALP-1230). The existing Xero inbound job retries unsent
markers older than ten minutes, using the same claim as invoice deliveries. After
three failed sends it stops emailing; the item remains visible in Stuck States.
Each row under the signal names the booking and its owner (#4959): open the
booking, check the amount against Xero, and read its staff timeline for the
marker. The timeline gives the amount to check and the invoice, not everything the
email said, so for a cancelled booking check everything its invoice shows in Xero
and return by hand what arrived after the cancellation. **Open** goes to Payments. A refund
on hold is not there: answer it on
[Refunds & Credits](refund-requests.md#answer-a-refund-on-hold). One whose refund
task says **CHECK FIRST** is on Payments. No payment amount
or booking status is changed by the retry (#4446).

### Close a card refund Stripe gave up on

When the club refunds a card and Stripe fails, the app retries the refund
automatically. After the last retry it stops, and the refund becomes stuck. It
still counts in **Refunds owed** and still comes off **Net Collected** (owner
decision on #3372, 7 Oct 2026), because the club still owes the member that
money. Stuck card refunds are also counted in the **Exhausted recovery
operations** row of the Operator Queue.

To see them you need **Support view** (for this page) and **Finance view** (for
the list). To settle one - **Paid another way**, **Try the card again** or
**Nothing left owed** - you need **Finance edit**. With view-only access every
button is disabled, and the banner above the list says why.

**Settle each one on this list here, never with a new refund in the Stripe
dashboard** (owner decision 7 on #4361, 25 Oct 2026). A new dashboard refund
on a booking paid by bank transfer is credited in Xero twice (#4327). A dead
refund out of the group organiser's card is on this list too: pay the
organiser. A newer per-joiner refund offers **Try the card again**; the old
whole-group refund does not. **Paid another way** on either records a refund
Stripe already holds and pays nobody again, or records the bank payment and
queues a Xero refund credit note, worded as a bank transfer, on each joiner's
invoice; a joiner with no Xero invoice gets none, and the dialog says so first.
An old refund whose bookings have changed since is divided for you
([below](#an-old-whole-group-refund-whose-bookings-changed)).
Never a new dashboard refund. A charge-backed row offers:

- **Paid another way** - you paid the member back yourself, for example by
  bank transfer (below).
- **Try the card again** - the app asks Stripe to refund the card again
  ([Try the card again](#try-the-card-again)).
- **Nothing left owed** - shown instead of the other two once a later Stripe
  refund on the payment covers the refund, and the row reads **nothing left
  owed** ([Nothing left owed](#nothing-left-owed)).
- **Record the Stripe refund** - shown when a refund made in the Stripe
  dashboard could have paid this debt and the app will not guess which one
  (INV-PAY-176). Say which card refund it repaid, or that it repaid none. **Your
  answer can send money to the card** (ALP-1203): the app works out what is still
  owed, and sends it
  ([Say what a Stripe refund was for](#say-what-a-stripe-refund-was-for)).

When the app can tell which card refund a Stripe dashboard refund paid, it
records that itself, emails the finance officers and lists the match under
[Refunds matched automatically](#undo-a-refund-the-app-matched-by-itself).

**Before you pay the member another way, check Stripe.** Open the payment in the
Stripe dashboard and compare its refunds with this refund's amount. A row that
says **Stripe may have refunded: check the Stripe dashboard first** failed with
a timeout, a network or Stripe server error, Stripe saying the money was
already refunded, or Stripe refusing a reused key, so the refund may have gone
through after all. An `idempotency_error` on a card refund ("Keys for
idempotent requests can only be used with the same parameters") means Stripe
already received the refund under that key, so it has almost certainly been
made (#4101). If Stripe did refund it, its refund shows on the payment once
Stripe reports it: the amount still owed drops, and once nothing is left owed
the row says so and offers **Nothing left owed**. Such a row does not offer
**Try the card again**: the app cannot tell whether Stripe already refunded
it, and asking again could pay the member twice.

**A refund stopped before it was sent** (#4359, #4858). Before the app asks
Stripe for a card refund again, it reads the refunds Stripe already holds on
that card charge. It sends nothing, stops retrying and lists the refund here
straight away when any of these is true:

- a refund made in the Stripe dashboard since the debt arose is on the charge;
- for a refund that replaces a superseded payment, another part of the app -
  a booking change whose card refund went through first time, say - has
  since refunded part of the same charge. The app would otherwise send only
  the rest, and if that other refund later failed, the member could be paid
  twice;
- a refund the app made itself is on the charge, one whose reply from Stripe
  was lost, and it may already have paid this debt (#5535). The app never takes
  it as the payment, even when it looks certain: a cancellation, a booking
  change or another refund here may already have counted that money;
- the refunds already made on the payment come to more than the other debts they
  were for, so this one may already be paid (ALP-1129). Say a member was owed
  $80.00 twice. The first $80.00 went back twice, once by the app and once in the
  Stripe dashboard. They have had their $160.00, so sending the second refund
  would make it $240.00 ([below](#one-debt-paid-twice-and-another-still-listed));
- someone made a refund by hand in Stripe that the app can't match to any card
  refund it owed (ALP-1242). The row then says **On hold: waiting for an officer to
  say what Stripe refund ... was for**
  ([below](#a-card-refund-on-hold-for-a-refund-made-by-hand)).

The officers' email and the [audit log](audit-log.md) (under **Payment**) say
which, and name the Stripe refunds. For a refund stopped since the release that
added this, the row here and the **Paid another way** window name them too.
Where the row offers **Record the Stripe refund**, use that first
([Say what a Stripe refund was for](#say-what-a-stripe-refund-was-for)). Otherwise
check the booking and those refunds, then settle anything still owed with **Paid
another way**.

**When the refund is one the app made itself, first work out what the member
has had back in all** (#5535). Add up the refunds on the payment that went
through in Stripe **and every bank transfer already paid for the booking**,
including one paid for another refund on this list. A row closed with **Paid
another way** has left the list, so look for it in the [audit log](audit-log.md)
under **Payment**, and look for a transfer noted in **Comments** on the member's
record. Compare the total with everything the club owed back on the booking:

- **An officer has already paid this refund by bank transfer, and no row records
  that money:** do not pay it again. Record it with **Paid another way**. If one
  transfer paid more than one row, record on each only its own share: an $80.00
  transfer for two $40.00 rows is $40.00 on each. Left unrecorded, a row still
  reads as owed and the next officer pays it a second time. If the transfer was
  for only part and they are still short, write it in **Comments** straight away,
  pay the rest, then record both together as **Paid back in full**. For example,
  $25.00 of $40.00 was paid: note it, pay the other $15.00 and close the row for
  $40.00. If it was for only part and they are not still short, because the rest
  reached them by card, record that part and choose **The club keeps the rest**.
  Where **Paid another way** is not offered, write the transfer in **Comments**
  instead (below).
- **They have been paid short:** pay them the rest and use **Paid another way**.
- **They have been paid in full in any other way,** including by a transfer another
  row records: never use **Paid another way**. Close the row
  with **Nothing left owed** where it is offered. Where it is not, leave the row
  there. It stays in **Refunds owed** and on this list, although nothing is owed,
  until a later release lets you record that the refund paid it (ALP-1139).
- **The row says nothing is left to pay, but they have been paid short:** do not
  close it with **Nothing left owed**. That can happen when a cancellation used
  up the rest of the card payment and a refund counted on this row then failed.
  Tell whoever looks after the site.

**When this row does not offer Paid another way** (#5535). That button goes away
once another refund on the payment has failed later: it then shows here as a row
of its own. Waiting will not bring the button back, even after that other refund
has gone through.

1. Work out what the member is still short, counting Stripe refunds and bank
   transfers as above. Count a refund that is still on its way to them as paid.
2. If that is anything, pay only that by bank transfer.
3. Write it down where the next officer will look, with any transfer already made
   that is not there yet: open the member's page,
   **Contact & Personal**, **Edit**, and add the booking, the amount and the date
   to **Comments** ([Members](members.md#the-member-detail-page)). That needs
   membership edit; if you do not have it, ask someone who does. Do not use the
   booking's own **Notes**: the member can change them, and they are locked once
   the booking is cancelled.
4. Tell whoever looks after the site, and say what you paid.

For example, two booking changes owe a member $40 each. One refund fails, the
officer pays that $40 by bank and closes its row, and the other row is still
here with no button. Stripe alone makes the member look $80 short; they are
short $40.

The row stays on this list until a later release can close it. **Do not pay it a
second time because it is still listed.** Until then your bank transfer is on no
row here, no entry in the member's money journal and no Xero note: the comment
you wrote is its only record in the app.

One case is different: a refund that replaces a superseded payment. If the
refund its email names has since failed, **Paid another way** comes back on that
row once the failed refund has gone back to the card. The row says why (#4492).

**A refund Stripe refused** (#4083, #4096). When a booking change or a
cancellation refunds a card and Stripe answers straight away that the refund
failed or was cancelled, Stripe sent nothing back. The officers are emailed
once for the refusal, saying how much Stripe refused, and again if the retries
run out. The app asks again as a new request
each time, because Stripe would otherwise repeat its refusal. If the retries
run out, the row carries no **Stripe may have refunded** warning: Stripe sent
nothing. Once the Stripe dashboard shows that refund as failed or cancelled,
you can pay the member another way and close it here.

The same holds for a reviewed change's card refund, an approved late card
charge's, a duplicate charge's and a refund after the dates filled up (#4103).
Two cases are different. An automatic refund of a late card charge on a
cancelled booking that Stripe refuses is held on the payments board for a
treasurer to approve, whatever the club's setting, and approving it asks
Stripe again as a fresh request. A late-charge refund from the booking repair
tool that Stripe refuses fails, and running the repair again asks Stripe
afresh. An old group organiser's refund, and the refund of a stale group payment,
are retried automatically and then listed below. The newer per-joiner refund
can be tried on the organiser's card again; the old whole-group refund
cannot, and is settled with **Paid another way**. A bank close queues each
joiner's Xero refund credit note itself, except for a joiner with no Xero
invoice. Never a new dashboard refund.

If the group is still open, the organiser can pay for new joiners once the
card refunds and **Paid another way** bank transfers together return every
joiner's share of the original payment. Anyone already asked to pay for
themselves still does so. A group whose last refund was closed by bank before
this release stays as it was: its organiser is still told it is already
settled, and new joiners pay for themselves. If Stripe also refunds a share
paid back by bank, check both payments yourself: group refunds do not appear
on the **Card refunds paid back twice** list.

A per-joiner refund that Stripe accepted and failed later is taken back out and
asked for again once, no sooner than about a day after it was first made. If
Stripe accepts that one and later fails it too, the app stops asking: finance
is emailed and the refund is listed below straight away, for **Try the card
again** or **Paid another way** (ALP-889).

**A refund Stripe accepted and failed later** (#4104). Stripe can accept a card
refund as pending and report it failed days later, for example when the card
has been closed. The app then takes it back out of the refunded total and owes
it again: it shows under **Refunds owed**, the officers are emailed once, and it
is asked for again as a new request. Where it was the cancellation's own card
refund, the member's booking page stops saying that amount was refunded and says where
the new request stands: on its way, refunded again, waiting on the club, or
paid back another way (#4166). Five kinds are not asked for again, and are
listed here under **Card refunds Stripe gave up on** straight away, for you to
pay the member another way and close:

- a retry that Stripe also accepted and then failed;
- a refund Stripe **created** before the release that added this, unless a
  refund the app is still working on counts it - the member may already have
  been paid back by hand, so check Stripe and your bank first;
- a refund whose card refund you had already closed as **Paid another way**
  (#4210) - the bank transfer you recorded may already have paid it, so check
  that transfer first. After a part close the figure can include what that
  close recorded as no longer owed: check its record before paying. If the
  member is still owed anything, settle it with **Paid another way**, never
  with a new refund in the Stripe dashboard. After a close that paid back
  everything, nothing is left to close here: the row stays in the **Exhausted
  recovery operations** count, and the health check's payment recovery result
  stays red, until a developer closes it with procedure B of
  [the written repair](#card-refunds-that-ask-for-a-developer);
- a refund whose debt another refund may already have paid (#5535) - the row says
  "Another refund on this booking may already have paid the member what it was
  for". See below;
- a refund made by hand in Stripe that a closed card refund had counted on
  (ALP-1286, ALP-1347). See the next part.

**A card refund was closed, and a Stripe refund made by hand that it counted on fails**
(ALP-1286, ALP-1347). For example: a member was owed $90.00, someone refunded $70.00 by hand in
the Stripe dashboard, and you paid the other $20.00 by bank and closed the card refund.
If Stripe then fails the $70.00, the member has only had $20.00. The app lists the
$70.00 here and emails the officers. It does not send it. This happens whether or not
anyone has said what the hand-made refund was for.

The same happens in these cases:

- You were warned that a Stripe refund may have paid $50.00 of an $80.00 card refund, so
  you paid $30.00 by bank and chose **The club keeps the rest**. The $50.00 then fails.
- The payment had only $70.00 left to give back, so the app asked you for $70.00 of an
  $80.00 card refund. A hand-made refund that had used up the payment then fails, and the
  other $10.00 is listed.
- You closed a card refund with **Nothing left owed** because a hand-made refund had paid
  it, and that refund fails.

If two Stripe refunds fail at the same time, each amount still owed is listed once.

Only the part the member is still short of is listed, and only once.

1. Check whether the member has already had the money.
2. If not, pay it by bank transfer.
3. Record it with **Paid another way**.

If a bank transfer has already paid it, go to step 3. If a card refund has, do not use
**Paid another way**: tell whoever looks after the site. Never make a new refund in
Stripe. If the app's own refund of the same money landed after you closed the card
refund, that one still pays the member, so nothing is listed unless it fails too. If it
lands only once the row is listed here, the row stays: that is what step 1 is for.

The list shows the amount and the buttons. These steps are in the email, not on the
row. Another card refund of the same amount on this booking keeps its own buttons
beside this row, before and after you settle it: they are different money. The
exceptions are a card refund that replaced a payment, and one closed before this
release: the app cannot say which debt their row owes, so the other's buttons stay off.

You may see one amount listed for a check though nothing is owed. If the bank paid part
of a card refund, and the app's own late refund of that same part then fails, the app
lists it: the bank transfer may have been meant to pay it. Check before you pay.

**One card refund paid twice, and one of the two fails** (#5535). Stripe can make
the app's refund while its reply is lost, and an officer then refunds the same
amount in the Stripe dashboard. The member has been paid twice. If the app's own
refund then fails, the member still has the dashboard one, so the app asks for
nothing and lists nothing: the [audit log](audit-log.md) says why, under
**Payment**. If the dashboard one fails, the app looks for its own before it sends
anything, finds it, and lists the refund here for you to check. The member has
that money, so do not pay it again, unless the booking was cancelled, changed or
refunded while both refunds counted: then add up as below.

If both fail, the money is owed once. Where the app has not stopped and listed the
refund here yet, it asks for the money once by itself. Where it has, the refund stays
here for you and is never asked for again automatically, because you may have paid it
already. The officers are emailed that the other refund has failed too, and the row
says which. If you were told to leave it while that refund counted, that no longer
holds: add up as below. A failed dashboard refund the app had matched to nothing can be
the same money as a card refund still owed on the booking. The email says so: do not
pay both.

The app cannot always tell. It holds the refund here, sends nothing and emails the
officers when only the amounts match, or when the booking was cancelled, changed
or refunded while both refunds still counted. It does the same when any booking
was being changed at the moment the failure arrived. When the booking was
cancelled, changed or refunded, the app gave back less because the second refund
counted, so the member can be short even though the first debt is paid. For
example: a member paid $100.00, a change to the booking owed them $40.00, and both
refunds of it went through. A cancellation then gave back the last $20.00. If one
$40.00 refund fails, the member has $60.00 of their $100.00.

Add up everything the member has had back, by card and by bank transfer, and what
this booking's other card refunds are still to send. Compare it with what they were
due back:

- **An officer has already paid this refund by bank transfer, and no row records
  that money:** do not pay it again. Record it with **Paid another way**. If one
  transfer paid more than one row, record on each only its own share. If it was
  for only part and they are still short, write it in **Comments** straight away,
  pay the rest, then record both together. If they are not still short, record
  that part and choose **The club keeps the rest**. Where the row does not offer
  **Paid another way**, write the transfer in **Comments**.
- **They are short:** pay them only what is missing and use **Paid another way**,
  if the row offers it.
- **They have had it all in any other way,** including by a transfer another row
  records: never use **Paid another way**. Leave the row there if
  it does not offer **Nothing left owed**; it stays in **Refunds owed** although
  nothing is owed (ALP-1139).

Xero can be left over-credited. Each of the two refunds had its own refund credit note,
and when one fails and nothing is sent again, its note stays. The Xero reconciliation
report then lists the payment under **Stripe refund coverage above the refunded total**,
for you to correct in Xero. Until you do, a later refund on that payment gets no note.

A refund whose retries had already run out when it failed stays here too, with
the failure noted on it.

When you close one of these, Xero may already hold the card refund credit note
raised while the refund still counted. The dialog says how much of the refund
that note covers: you pay back that much with no new note, and a note worded as
a bank transfer is queued only for anything beyond it. If you pay back less than
the card note covers, Xero credits more than went back; the Xero reconciliation
report lists it as refund coverage above the refunded total, for you to correct
in Xero.

A refund the app did not make for the booking - one made by hand in the Stripe
dashboard, or an older group refund - that fails is not asked for again. Unless a
card refund here had counted on it (above), it is not under Refunds owed either. The officers are emailed with its Stripe refund
id, and the [audit log](audit-log.md) records it under **Payment**. Find it in
the Stripe dashboard: if the member is still owed, pay them another way and
record it - never with a new refund in the Stripe dashboard. If an officer
recorded that it paid no debt here, or undid its match to one, a card refund it
was once matched to is owed, or already settled, on its own row: settle that
row, and don't pay it a second time. Raise no refund note for it in Xero: the card refund
credit note raised while Stripe counted it, if there is one, already records
it, and a second note would credit them twice. If they are no longer owed, the Xero
reconciliation report lists that note as refund coverage above the refunded
total, for you to correct in Xero.

If you pay the member back another way, for example by bank transfer, close the
refund here:

1. Under **Card refunds Stripe gave up on**, find the booking. Each row shows
   how much is still owed and when the refund started.
2. Click **Paid another way**. With view-only access the button is disabled,
   and the banner above the list says why.
3. The dialog says how much is still owed, and what will be recorded in Xero
   (below). If the amount still owed changes while the dialog is open, the
   dialog says so and clears the amount you typed. If it changes just as you close
   it, the close is refused and the list refreshes: check the amount and close
   it again.
4. Choose how much you paid back. Nothing is chosen for you, and the app never
   guesses from the amount:
   - **Paid back in full**: the amount is fixed at what is still owed.
   - **Paid back part of it**: type the amount you paid. It must be more than
     nil and less than what is owed. A problem with the amount is shown once
     you have typed it or left the box. Then answer **What happens to the
     rest?** Nothing is chosen for you, and the close waits for an answer:
     - **The club keeps the rest**: the dialog says how much will
       no longer be owed. If the row warned that a Stripe refund may have paid some
       of it, that amount is recorded as paid by the refund, not kept.
     - **The rest is still owed to the member**: the dialog says how much
       stays on this list.

   A refund that replaces a superseded card payment closes only in full.
5. Under **How was it paid back? (required)**, say how you paid the member
   back. The note goes in the [audit log](audit-log.md) under **Payment**.
   Until it is filled in, the button stays disabled and says why.
6. Click **Close as paid another way**.

The amount is recorded as refunded on the payment, the same way a refund you
complete by hand is recorded. Stripe is not asked again.

**What a part close does with the rest is your choice** (owner decisions on
#3372, 8 Oct 2026, and #4516, 2 Nov 2026):

- **The club keeps the rest**: the rest stops being owed. It leaves Refunds
  owed, and the club's records keep it as part of what the booking was
  charged. A later refund on the same booking, for example from a booking
  change reviewed after the cancellation, pays only its own share - it does
  not pick up the difference. Net Collected goes **up** by the amount kept,
  because the club no longer treats it as owed.
- **The rest is still owed to the member**: the rest stays in Refunds owed, as
  an entry of its own on this list. Stripe is not asked for it again. When you
  pay it back, close that entry as paid another way too, in full or in part.
  Until then, the member's booking page and payment link say both parts: what
  you paid back, and that the rest is still being refunded. After that close,
  they say everything you paid back.

After a **full** close, Net Collected stays where it was: the money moves from
"owed back" to "refunded".

**Xero** (owner decisions on #3372, 8 Oct 2026). Every kind of card refund - a
cancellation's, an approved refund request's, a booking change's, a late card
charge's or a superseded payment's - queues a Xero refund credit note for
exactly the amount paid back, worded as a bank transfer ("Refund requested via
internet banking") and dated the day you closed it, as long as the app has a
Xero invoice to credit. When a card note already covers some of what you pay
back, closing also queues an invoice for that covered amount, recording the
failed card refund's money back in the Stripe account, and the bank-transfer
note is for the full amount. Paying back less than the card note leaves the
difference on the Xero reconciliation report. If the payment's invoice is still on its way to Xero,
the app does not know of one yet: the dialog says no note is queued, and you
check Xero and record the refund there by hand if it needs one.

**A late card charge** - one taken after its booking was cancelled, which you
chose to refund - is credited against its own record in Xero, never the
booking's invoice. If Xero has no record of the charge yet, closing the refund
first records it: an invoice for the whole charge, paid into the Stripe account
on the day Stripe took it. That is the same record the app makes when you
choose to keep a late charge instead of refunding it. Once that record is in
Xero, the refund credit note for the amount you paid back follows, as a bank
transfer, dated the day you closed it, and naming that record. Xero then shows
both movements - the money into the Stripe account and the money out of the
bank - and the charge nets to nil, or to what was given up after a part
payment.

The note always waits for the record: it is not queued until the record is in
Xero. If the charge's record is already on its way - a booking change's invoice
that is queued or sending - closing the refund queues nothing more, and the
note follows once that invoice is in Xero. If a record fails to send, press
**Retry in background** on its failed operation in [Xero](xero.md), and the
note follows. When the record has already failed, the dialog and the
confirmation say so rather than "on its way". A record that failed after it may
already have reached Xero - the late charge's own receipt, or a booking
change's invoice - is never retried automatically, not even by closing the
refund: check Xero for it first. If it is not there, retry it, and the note
follows. If it is there, what you do depends on whether the app linked it:

- **Not linked** - you found it in Xero, but its failed operation names no
  Xero invoice: mark the operation resolved as fixed in Xero, and record the
  refund by hand.
- **Already linked** - the operation names its Xero invoice, or the retry
  refuses because the booking change's invoice is already in Xero: mark it
  resolved as fixed in Xero, and do that first, before you record anything by
  hand. Do **not** record by hand the amount you paid back another way: the
  app raises that note against the invoice, through the nightly credit check
  or the Xero repair tool. Any part of the charge that Stripe refunded to the
  card is different. Once the operation is resolved the app raises no note
  for a card refund of the charge, so record that by hand. The retry's
  message names both amounts, and when nothing, or $0, was closed as paid
  another way, it says to record any card refund by hand. A card note that
  is not in Xero - still waiting, failed before it reached Xero, or refused
  by Xero - is in the amount to record by hand. A note an officer retried
  from Xero Operations counts once it is in Xero, even though the original
  waiting note still shows as failed or was marked resolved. A card note that
  may be in Xero is named separately, so check Xero for that credit note and
  record it by hand only if it is not there. That is a note the app tried to
  send and cannot tell whether Xero took, or one voided in Xero, which another
  note may have replaced. If the charge still has another invoice in Xero, or one
  on its way there, the app notes its card refunds against that one: record
  none of them by hand, because the app notes any not yet noted the next time
  it notes the charge. The exception is a card note voided in Xero. On a card
  payment whose booking has a Xero invoice, the nightly credit check
  [raises a fresh one](payments.md#answer-a-bank-refund-whose-xero-credit-note-was-voided).
  Otherwise raise it by hand: a bank transfer payment is listed
  [here](#pick-the-refund-a-voided-bank-refund-note-recorded), and a card
  payment whose booking Xero never invoiced is not listed anywhere.

The Xero repair tool a developer runs retries the other failed records, and
queues a note that never followed its record. If the note itself fails, the
record stays in Xero: press **Retry in background** on the failed note in Xero
Operations. The nightly credit check queues a note that was never queued, but
does not retry one that failed. If an officer recorded the charge in Xero by
hand before the app sent it, no note is raised: record the refund by hand too.
The repair tool names the amount: what was refunded to the card, less any note
already in Xero for it, plus what you paid back another way. A card note that
may be in Xero is named separately: check Xero for it before you record that
part. Whenever the charge's record was resolved by hand
and that finding does not apply - the app's own invoice in Xero whose operation
was resolved by hand, a change's invoice resolved before the app sent it, or
once a note for the close exists - the repair tool names the card refunds to
record by hand on their own. It names each charge once at most, and not at all
when the app raises the note. Either finding is a reminder only. It keeps
appearing after you record the refund by hand, and that is expected: the app
cannot see what you record by hand in Xero. The close's finding stops only once
a note for the close exists.

The dialog says before you close what will be recorded in Xero, and the
confirmation says what was queued. When nothing is, check the refund is
recorded in Xero and raise the note by hand if it needs one. When you close the
last refund on the list, the section stays and says the list is empty until you
leave the page; the same goes for the paid-back-twice list below.

**Paid back twice.** If Stripe did refund the card after all and the refund
reaches the app after you closed it, the booking appears under **Card refunds
paid back twice**, with both amounts. The member then has the money twice:
contact them to recover the extra, and record what you agree in Xero.

Once it is sorted out, mark the row resolved (owner decision on #3372, 9 Oct
2026). You need **Finance edit**; with view-only access the button is disabled
and the banner above the list says why.

1. Click **Resolved** on the row.
2. Under **How was it sorted out? (required)**, say what you agreed with the
   member, for example that they paid the extra back by bank transfer.
3. Click **Mark resolved**.

The row leaves the list, and your note goes in the [audit log](audit-log.md)
under **Payment**. Nothing is refunded or charged, and nothing is sent to Xero:
record what you agreed there yourself. If Stripe later refunds the card again
for the same refund, the row comes back with the new amount. If that happens
while the dialog is open, the dialog says so; if it happens just as you mark it
resolved, the app refuses and the list refreshes, so you only ever resolve the
amount you saw.

### An old whole-group refund whose bookings changed

A group cancelled before refunds were made per joiner has one refund for the
whole group, and a saved split of it between the joiners. If the bookings have
changed since, that split may no longer fit: a booking has gone or was cancelled
by its own member, or an edit's refund left too little on it for its share.

Close it with **Paid another way** as usual, for the whole amount. The app
divides the refund between the joiners itself, in proportion to what each
booking is worth now (its price plus any change fee), and there is nothing for
you to choose (owner decision, 30 Nov 2026). The shares always add up to the
refund, to the cent. Each joiner's share goes on their booking and is credited on
their Xero invoice. The audit log entry keeps the saved split, each joiner's
value and share, and any booking left out.

- **A booking left out** is one that is gone, is no longer cancelled, was
  cancelled by its own member with no refund made, owed or recorded, has no
  payment or is worth nothing now.
- **If it says the group's cancellation has not finished**, wait until every
  joiner's booking shows as cancelled, then close it again.
- **If it says the refund cannot be divided**, nothing was written. One cause is
  a joiner who cancelled their own booking and has had money back, is owed it, or
  was told then that it was refunded: the whole refund might pay that share
  twice. See
  [Card refunds that ask for a developer](#card-refunds-that-ask-for-a-developer).

### Undo a refund the app matched by itself

When someone refunds a card in the Stripe dashboard and the refund fits exactly
one card refund the member is owed, the app records that it paid that debt. It
then sends nothing more for it. Each time, it emails the officers who receive
**Payment failures** alerts, once
([Notification Recipients](notification-recipients.md)). A match you record
yourself sends no email.

**Refunds matched automatically** lists these matches for the last 90 days,
newest first (#5535). You need **Finance view** to see it, and **Finance edit**
to undo a match. You need **Support view** as well. Each row shows the booking, who it belongs to, the amount, the
Stripe refund with the date it was made, when the app matched it, and whether
the card refund it paid is still open or has closed. After 90 days
a match drops off the list, and if its card refund has closed it can no longer be
undone.

If a match is right, nobody needs paying. If its card refund is still listed under
**Card refunds Stripe gave up on**, close it there with **Nothing left owed**. If
the Stripe refund was for something else:

1. Click **Undo match** on its row.
2. The dialog names the Stripe refund, the member and what they will then be
   owed. If it says the booking has another card refund of the same
   amount, read [the note below](#two-card-refunds-of-the-same-amount) first.
   Click **Undo match** to confirm, or **Keep the match**. You may be
   asked to confirm it's you.

Undoing sends nothing to the member or the card. The money is usually owed
again, once, and counts in **Refunds owed**. The dialog says when it is not:

- **If the card refund had closed**, it stays closed. The money is owed on a row
  of its own under **Card refunds Stripe gave up on**, which says which match was
  undone. The app never tries the card for it. First check the payment in Stripe
  for another refund that really paid the debt. If there is one, choose **Record
  the Stripe refund** on the row and name it, then close the row with **Nothing
  left owed**. Otherwise pay the member another way, such as by bank transfer,
  not with a new refund in Stripe. Then close the row with **Paid another way**.
  The app looks at Stripe once after the undo and asks about any other refund
  that fits. If it could not reach Stripe, that refund may not be offered there.
  Do not record the undone refund in its place, and do not pay the member again.
  Tell whoever looks after the site, so the row can be closed.
- **If the card refund was still open**, it stays open and goes on owing the
  money, and the app sends nothing for it for now. Once it is listed under
  **Card refunds Stripe gave up on**, choose **Record the Stripe refund** on its
  row. If no Stripe refund paid this debt, choose **It paid none of
  them (goodwill)**, and the app says whether it then sends the card refund. If it
  does not, use **Try the card again** or **Paid another way**. If the
  app had not tried the card yet, as just after someone clicked **Try the card
  again**, the undo stops it trying, and the officers get the usual **Payment
  failures** email saying so.
  - Where the payment no longer holds the whole amount, the dialog says so, and
    **Refunds owed** shows only what is left. Settle the amount shown on the row.
    If the member is owed more than that, pay the rest another way and record it
    in your accounts: the app will not record the rest. If the dialog says to tell
    whoever looks after the site instead, do that before you pay anyone.
  - Where another Stripe refund looks to have paid the same card refund, the dialog
    names it. Check in Stripe that it was for this debt. If it was, nobody needs
    paying: once the row is listed under **Card refunds Stripe gave up on**, close
    it there with **Nothing left owed**. If it was for something else, tell whoever
    looks after the site: the member may still be owed this money. The dialog also
    says when that refund may be listed under **Card refunds paid back twice**. It
    leaves that list once the match is undone, so don't ask the member for that
    money. If they have already paid it back, pay it to them another way, not in
    Stripe, and record it in your accounts: the app will not record it.
  - Where the app had counted that other Stripe refund on another card refund on
    the booking, the dialog says that one is owed instead. Close this row with
    **Nothing left owed**, and settle the other from its own row. If the other is
    not listed, the app is still trying it: do not pay it as well. The dialog can
    say this of a closed card refund too: a row for it is then listed that owes
    nothing. If Stripe later fails either refund, so that a card refund is owed
    again, the officers get the usual **Payment failures** email saying so.
  - Where a refund that Stripe failed later is on the payment, the dialog says the
    row will offer neither **Try the card again** nor **Paid another way**. Tell
    whoever looks after the site before you pay that debt.

An undone match can't be put back on this list. If you undid the wrong one, use
**Record the Stripe refund** on the row that owes the money and record that the
refund paid it after all. Do it before any of that row is paid back: once part of
it has been, the refund no longer fits it. Then close the row with **Nothing left
owed**. That is then your own record.

If you recorded **It paid none of them (goodwill)** by mistake, undo that
record before any of the debt is paid back, by the app or by you. If part of it was paid another way
first, the rest stays listed and can't be closed with **Nothing left owed**. Do
not pay it. Tell whoever looks after the site.

The app refuses **It paid none of them (goodwill)** where the payment holds
nothing more for a card refund it now counts that Stripe refund on, because that
card refund would then be on no list. The message says to check Stripe and the bank
for another payment of the debt, and what to do if there is none. Then close the
card refund with **Nothing left owed**. You don't have to answer the question first.

#### Two card refunds of the same amount

A booking can have two card refunds of the same amount, and one Stripe refund.
Whichever of the two that refund was meant for, the member is owed the same in
total: beside that refund, the two need one more payment between them, and it may
already have been made. If you undo the match and then pay both, the member gets
one of them twice. Where the booking has another card refund of the same amount,
open or closed, the dialog and the email say so. Undo only if the Stripe refund
paid neither.

Where such a match can't be undone, first decide what the Stripe refund was for.

- **The other card refund:** don't pay this one. The two need one more payment
  between them. Check Stripe and the bank for it, not counting the matched refund.
  - If you find it, pay nothing and tell whoever looks after the site. The app may
    still list the other card refund as owed, or send it.
  - If you don't, and the other is listed as still owed, settle it from its row. If
    the row shows less than the full amount, or can't be settled there, pay nothing
    yet and tell whoever looks after the site.
  - If you don't, and it isn't listed as still owed, pay nothing yet. The app may
    still be sending it: tell whoever looks after the site.
- **Something else altogether:** check for a payment of this card refund. Don't
  count the matched refund, or a payment of the other card refund. If there is one,
  pay nothing. If there is none, pay the member another way, not in Stripe, and
  record it in your accounts.

#### One debt paid twice and another still listed

The email and the audit log say "Refunds already made on this payment come to
more than the other debts they were for" (ALP-1129). They name the Stripe refunds
to check. Add up what the member has had back, as in
[Close a card refund Stripe gave up on](#close-a-card-refund-stripe-gave-up-on),
and compare it with everything they were owed. Then:

- **The row asks which debt a Stripe dashboard refund paid.** Answer that first.
  If it paid none of them, record that. That answer is your say-so: the app takes
  this debt as still owed and sends it
  ([Say what a Stripe refund was for](#say-what-a-stripe-refund-was-for)).
- **They have had it all, and the row says nothing left owed.** Close it with
  **Nothing left owed**.
- **They have had it all, and the row still shows an amount owed.** If part of it
  was a bank transfer no row records, record that with **Paid another way**.
  Otherwise do not use that button, which would record a payment nobody made:
  leave the row there. **Try the card again** sends nothing while those refunds stand: the app
  checks again and stops again. The row stays listed until a later release can
  close it (ALP-1139).
- **They have had part of it.** Pay the rest by bank transfer, record that amount
  with **Paid another way**, and choose **The club keeps the rest**. The member
  already has the rest by card. A refund that replaces a superseded card payment
  closes only in full, so its part cannot be recorded: leave the row there, and
  write what you paid in **Comments** on the member's page, as step 3 of "When
  this row does not offer Paid another way" says.
- **They have had none of it.** Pay them and close it with **Paid another way**.

If Stripe later fails any refund on the payment, the debt it was for is owed again,
a row stopped here that still shows an amount owed says so, and officers are emailed.
The row may then not offer **Paid another way** or **Try the card again**: see "When
this row does not offer Paid another way" under
[Close a card refund Stripe gave up on](#close-a-card-refund-stripe-gave-up-on).

A refund can also give up before this check finishes, say when Stripe or the app's
database does not answer. Its row then names no refund to check, even where an
earlier try had named one. Count what the member has had before you pay it.

The app asks this only when it retries a card refund, or when you use **Try the
card again**. A refund it sends at once, as part of a booking change or a
cancellation, goes without the check. So does a refund out of a group
organiser's card payment. If a member had already been refunded
twice, check what they have had before you make a change that refunds them again.

A refund counts for a debt only when it was made on the same card charge as that
debt and for its exact amount, or when an officer said it repaid the debt. The app
doesn't guess about any other refund made by hand in Stripe: it holds the member's
next card refund and asks
([A card refund on hold for a refund made by hand](#a-card-refund-on-hold-for-a-refund-made-by-hand)).

The app can also stop a refund that is still owed, because it cannot see what
another one was for:

- **A goodwill refund** made in the Stripe dashboard on the same card charge, for
  the same amount as an earlier debt, after that debt was paid and before this one
  arose. It looks like a second payment of the earlier debt. Use **Record the
  Stripe refund** and record that it paid none of them. The app then sends this one,
  and stops no later refund for it.
- **A second payment already put right.** Marking it **Resolved** is a note, and the
  app can't tell whether the member gave the money back or it was set against the
  next refund. It still stops the next refund the payment owes, whatever its
  amount, and every one after it. If the member gave it back, pay what is owed and
  use **Paid another way**.
- **A dashboard refund of any amount on another card charge of the same booking**,
  made after this debt arose, with nobody having said what it paid. Record that it
  paid none of them, and the app sends this one.

#### Another card charge the app could not read

The email and the row say "The app could not read the refunds on another card
charge of this payment", and name that charge. The app checks every card charge of
the payment before it retries a refund, so while one can't be read it sends nothing.
The charge the refund is for is not the problem.

- **Stripe did not answer.** The app tried five times. Look at the refunds on the
  named charge in the Stripe dashboard. If none of them paid this debt, use **Try
  the card again** once Stripe is answering, or **Paid another way** if that button
  is not offered.
- **Stripe says it has no such charge.** The app stops on the first try. Look for
  the charge in the Stripe dashboard, in live and in test mode. If it is there, tell
  whoever looks after the site: the app may be reading the wrong account or mode. If
  it isn't, **Try the card again** will stop here again: count what the member has
  had back, pay what is still owed and use **Paid another way**. Every later card
  refund retried on this payment stops the same way.

#### When a match can't be undone

Some rows say why they can't be undone instead of offering the button. A match on
a card refund that is still open can't be undone while that card refund is being
sent: wait until it finishes, then refresh. Nor can it when the payment holds
nothing more for that card refund. Undone, it would owe $0.00 and be on no list, so
nobody could settle it. Where the payment still holds part of it, the match can be
undone. One whose card refund has closed can't be undone when:

- **Everything this payment took has already gone back to the member**, or it has
  too little left to owe this amount as well as its other refunds. A refund of a
  late card charge that is on its way back counts too. The app cannot owe the
  member money the payment no longer holds.
- **A refund that Stripe failed later is on this payment**, whether it is still
  owed or has been sent again. The app could not let you close the debt again.
- **Another Stripe refund looks to have paid this card refund as well.** The row names
  it. It was made before the card refund closed, or before an earlier **Undo
  match** moved the debt, for the same amount on the same card payment, so undoing the match would
  leave nothing owed. If the member was paid another card refund of the same amount
  by bank, this refund may also be listed under **Card refunds paid back twice**, and
  the row says so. If it paid this one, don't ask the member for that money, and
  mark the listed row **Resolved**, saying so in the note. If they have already paid
  it back, it no longer counts as a payment of this debt. One refund can pay only one
  card refund: if two matches name it, count it for one of them, and the member is
  still owed the other. The same goes where the card refund is open: it can't be undone when the
  app would then show a card refund as owed that had been paid.
- **It is not one the app can owe to the member again.** It paid part of a whole
  group's refund, which belongs to several bookings, or its closed row no longer
  shows this refund.

Unless the booking has another card refund of the same amount (above), check Stripe
and the bank for another payment of the debt where a match can't be undone. Don't
count the Stripe refund the message names there, which is the one that was matched.
If there is none, the member is still out of pocket: pay them another way, not in
Stripe, and record it in your accounts, because the app will not record it. If there
is one, there is nothing to pay.

If the card refund is still open, close it either way: once it is listed under
**Card refunds Stripe gave up on** and reads **nothing left owed**, use **Nothing
left owed** there. If it is never listed, tell whoever looks after the site.

A match leaves the list when it is undone, when Stripe later fails that refund,
or after 90 days. Undoing one is recorded in the [audit log](audit-log.md) under
**Payment**.

### Say what a Stripe refund was for

When a refund made by hand in the Stripe dashboard stops one of the app's card
refunds, the app needs to know what it was for (ALP-1203). You need **Finance
edit**, and may be asked to confirm it's you.

1. Under **Card refunds Stripe gave up on**, click **Record the Stripe refund** on
   the row.
2. Pick the card refund it repaid, or **It paid none of them (goodwill)**.
3. Read what the app will do. It says how much it will send to the card and when,
   before anything is recorded.
4. Click **Record the answer**.

Say a member is owed $80.00:

- **The hand-made refund was $25.00 of goodwill.** The app sends the $80.00.
- **It repaid $50.00 of the debt.** The app sends the other $30.00.
- **It repaid all $80.00.** The app sends nothing and closes the card refund.
- **It repaid part and was also goodwill.** Pick the card refund it repaid. The app
  sends only what is left over from the whole of it. If that leaves the member short,
  pay the difference another way.

What you say about one Stripe refund settles every card refund waiting on it. If one
$100.00 refund repaid two of $80.00, the first closes and the app sends $60.00 for
the second.

**A Stripe refund is used once.** If a card refund has already closed with the refund
counted as part of it, you can't pick another that still owes money: the app says it
"already paid another card refund on this payment". Pick **It paid none of them
(goodwill)**. The closed one stays closed, and the others are still owed in full.

**Nothing is sent yet when another Stripe refund is still unexplained.** The app names
it. Answer that one too: the last answer decides what is sent. If an answer already
repays part of the debt, or came to more than the card refund you picked and may pay
part of this one, **Paid another way** waits for those answers too. Do not pay the
full amount by bank transfer.

**Paid another way** also waits where a refund you have answered came to more than the
card refund you picked, and settling this one by that answer would pay some of it. The
row says to do that first.

Sometimes no answer can settle it. **Paid another way** is then offered, and the row
warns how much may already be paid. For example: "may already have paid $60.00 of
this". Check that refund in Stripe before you pay. If it did pay that much of an
$80.00 card refund, pay the member the other $20.00 and choose that the club keeps the
rest. The app records the $60.00 as paid by that Stripe refund. If it says another Stripe
refund may have paid part too, say what that one was for first, then close this again. You can still
undo what that Stripe refund was recorded for on another card refund. That one is then owed again,
and this one stays closed. You can't undo it on this one: if the refund did not pay it, tell
whoever looks after the site. If the refund later
fails, the $60.00 is listed here again for you to pay. A card refund you closed this way
before the app recorded that is not listed: if you are told its Stripe refund failed, pay
the rest to the member yourself. If the refund paid all of it, don't pay the member
again: tell whoever looks after the site.

Where the refund could pay two card refunds, each dollar is shown on one of them only. If
the warning changes while the window is open, the app asks you to choose again. If **Try
the card again** is there and the row names no Stripe refund to check, use that first:
the app checks the refund before it sends anything.

After **Undo** or a part bank payment, the balance may have its own row. Choose
that row or the original debt. The app counts the Stripe refund against that balance and
never sends a balance left by a bank payment to the card.

**The rest of a part-repaid card refund can wait up to 30 minutes** after the app last
tried it, in case an earlier try is still going through. The app then says the time,
for example "The app will send $30.00 to the card at 2:35 pm." Until the first try, the
card refund is under **Waiting to be sent after an answer**.

If Stripe reports the old whole refund only after the split refund has been paid,
officers get one warning that the member may have been paid back twice. It names
the card refund row and Stripe refund IDs. Check them against the booking and
agree how to recover any overpayment before paying anything else. The app sends
no further refund; a failed warning is retried by the payments alert sweep. A part
you paid by bank and closed with **Paid another way** counts as paid. If you still
have the rest to pay, the warning says not to pay it until you have checked.

The row stays on the list, and the app says why, when:

- the app cannot send it safely, for the same reasons that
  [Try the card again](#try-the-card-again) is not offered. Your answer stays
  recorded. Settle what is owed with **Paid another way**, if the row offers it;
- Stripe shows that the app's own refund went through after all. Nothing is sent.
  Check it in Stripe.

If the app could not read Stripe, nothing is recorded. Try again in a few minutes.

Where a card refund is still on hold and a Stripe refund you have already answered can
pay some of it, the window says what that answer would do. Click **Settle it by that
answer**. This can happen when Stripe later fails a refund the answer was waiting on.
Until you click it, **Paid another way** may say to do this first.

**To take an answer back,** click **Undo**: on the row, or under **Waiting to be sent
after an answer**. The card refund goes on hold again for the whole amount. You can do
this until the app sends the money. After that it says, for example, "$30.00 has
already gone back to the card, so this answer cannot be undone." You also can't undo
it while the money is being sent, or while the app does not know whether Stripe sent
it. Once the card refund has closed, a record you made can't be undone. A match the
app made by itself may still be
([above](#undo-a-refund-the-app-matched-by-itself)).

**If Stripe later fails the hand-made refund,** a goodwill one leaves nothing owed. If
it had repaid debts, one row owes their shares again. The app does not send it:
check with the member, then use **Paid another way**. The rest that the app
sent stays sent. If another Stripe refund you recorded came to more than its card
refund, what is left over pays those shares first. The row owes only what is still
short, and there is no row if nothing is. The same goes for a refund the app matched
by itself, but there the app sends what is still short to the card.

**This is different from a card refund you paid partly by bank.** When you close one
with **Paid another way** for part of it, the app never sends what is left. That stays
listed for you to settle.

### A card refund on hold for a refund made by hand

When someone refunds a member by hand in the Stripe dashboard and the app can't match
it to a card refund it owed, the app doesn't guess (ALP-1242; owner decision, 27 and 28
Dec 2026). It holds the member's next card refund on that payment and asks what the
hand-made one was for.

**What you see.** The row under **Card refunds Stripe gave up on** says **On hold:
waiting for an officer to say what Stripe refund ... was for**, with the refund's
amount and date and what the app will do on each answer. Officers who get payment
failure alerts are emailed once. There is no reminder.

**How long.** Until every Stripe refund the row names has an answer. The member may
still be owed the money and is not told about the hold, so answer soon.

**What to do.** Look at the refund in Stripe and ask whoever made it. Then use
**Record the Stripe refund**
([Say what a Stripe refund was for](#say-what-a-stripe-refund-was-for)). Do not pay the
member another way first.

Say a member is owed two card refunds of $80.00. The app pays the first. Then someone
pays them $50.00 and $30.00 by hand in Stripe. The app holds the second $80.00:

- **Both repaid them.** Record that each repaid a card refund. The app closes the held
  one and sends nothing. The member has had $160.00.
- **Both were goodwill.** Record that each paid none. The app sends the $80.00.
- **The $50.00 repaid them and the $30.00 was goodwill.** The app sends $30.00.

A refund made by hand **before** the club owed the money can be the one that repaid it:
someone refunds $50.00 in Stripe, and the booking is changed afterwards. Say that it
repaid the held card refund, and the app sends only the rest.

One answer is enough. A refund you called goodwill holds no later card refund.

**Another Stripe refund can hold it next.** The window works from what the app has
asked you about so far. If the app then finds another refund made by hand that nobody
has explained, it sends nothing, says so straight away and asks about that one too.

**If the held card refund re-sends one that Stripe failed,** the app can't record that
the hand-made refund repaid it. If it did, do not pay that amount again. If the window
offers the first card refund of that money, say it repaid that one: the row then says how
much may already be paid, and what is left to pay. Otherwise tell whoever looks after the
site.

**If the payment now holds less than the held card refund,** the app can't send it,
even as goodwill. The email and the row say so. Give your answer first. If money is still
owed, pay what the row shows and close it with **Paid another way**. If another refund on
that payment failed and has not gone back yet, the row tells you to settle that one first.
From then on the app never sends that card refund itself, even if the payment has room
again. If the payment has nothing left at all, the card refund is not on this list: the
email says so, and whoever looks after the site can close it.

**If the held card refund gives back a card payment the app had replaced,** the row shows
what that card payment has left. Someone may have refunded part of it already, and that
part is not owed twice. If that part may have paid a different refund, the row keeps the
whole amount and the app does not send it: do what the row says after your answer.

**A row that says the app sent nothing and to check a refund** is a different hold, on a
refund made by hand after the club owed the money. If Stripe has also failed a refund on
that payment, goodwill does not send it. Follow what the row says.

**What is not held:**

- a refund someone made by hand before your club installed the release that added this.
  One for exactly the amount of a card refund the club owed can still hold a later one,
  as it could before;
- a booking's cancellation refund, for a refund by hand that was recorded before the
  cancellation;
- any card refund, for a refund by hand on a card payment the app had replaced, where
  the app had already sent back that much less on it;
- a refund the app sends at once, as part of a booking change, or out of a group
  organiser's card payment. Count what the member has had before a change that refunds
  them.

**If the booking is cancelled while the card refund waits,** the cancellation counts
the held card refund as still owed in full. If you then say the hand-made refund repaid
it, the member can end up short by that amount (ALP-1400). Add up what they have had
before you leave it.

If you close the held row with **Paid another way** without answering, the hand-made
refund holds the next card refund too.

### Try the card again

Use this when you want the app to ask Stripe to refund the card again, for
example after an outage that outlasted its retries (owner decision 5 on
#4361).

1. Under **Card refunds Stripe gave up on**, click **Try the card again** on
   the row.
2. The dialog says how much the card will be asked for. Click **Try the card
   again** to confirm, or **Cancel**.

The refund leaves the list and goes back to the automatic retries, from the
start. Nothing is sent from the dialog itself. Before any refund is sent, the
app reads the refunds Stripe already holds on the charge (#4359): one it can
match to this refund is counted instead of sent again, and one made in the
Stripe dashboard since stops it again for you to check. Where Stripe holds a
refund of the same kind on the booking that the app cannot match - an older
one, made before refunds carried the details that match them - the button
refuses rather than risk paying twice.
If the card fails again, the refund comes back to this list, and the officers
are emailed as before. Only use it if you have not paid the member back
another way. It is recorded in the [audit log](audit-log.md) under
**Payment**.

The row says why instead of offering the button when trying the card again
could pay the member more than they are owed:

- nothing is left owed (use **Nothing left owed**);
- its last failure looks like Stripe may have refunded it after all;
- the payment now holds less than the refund would send;
- part of the refund was already refunded without being marked on it, so the
  app would send more than is owed, or the refund keeps no record of exactly
  what it would send;
- the card charge of a refund that replaces a superseded payment holds
  nothing more to refund, or another refund has already returned part of it;
- the app raised the refund for a person to settle, not to send again: a
  refund Stripe failed later that is not asked for again, the rest of a part
  close that is still owed, or a debt owed again because an officer undid its
  match with a Stripe refund;
- a refund Stripe failed later is on the same payment, whether it is still
  owed or has since been sent again. The two may be the same money, so **Paid
  another way** is not offered either, and the row says why (#4492). Not where
  that one is listed for what a bank payment left out of another card refund
  (ALP-1286): both then keep their buttons. If you have already
  paid the member, do not pay it a second time because it is still listed: tell
  whoever looks after the site. One case is different: a refund the app stopped only to
  ask about ([below](#a-card-refund-on-hold-for-a-refund-made-by-hand)). The app still
  sends that one, or, where the payment holds too little, **Paid another way** closes it
  once the failed refund has gone back. The same
  is true of a refund that replaces a superseded payment while that failed
  refund has not gone back to the card, and of a failed refund that died
  because the superseded charge was already sent back.

Where **Paid another way** cannot close the refund for a different reason - a
refund that replaces a superseded payment whose charge no longer holds exactly
what it owes - the row says to ask a developer to follow procedure A of
[the written repair](#card-refunds-that-ask-for-a-developer). That includes a
refund whose payment as a whole holds less too, as long as it holds no less
than the charge. Where the payment holds less than both the refund and its
charge, the row names procedure C instead: the figures do not say which is
wrong, so do not pay it until that is decided (#5656).

If the list changes while the dialog is open, for example someone else
settles the refund, the request is refused and the list refreshes.

### Nothing left owed

When Stripe refunds on the payment have paid everything a refund here still
had to send - Stripe's own answer arriving late, for example - the row reads
**nothing left owed** and offers **Nothing left owed** instead of the other two
buttons. Only refunds the app matches to this refund count: one on the same
charge, for exactly the amount it still had to send, made after it started.

1. Click **Nothing left owed**. The dialog names the Stripe refund that
   covers it, with its amount and date. Check it in the Stripe dashboard.
2. Click **Close with nothing left owed**.

The refund leaves the list and the **Exhausted recovery operations** count.
No money moves, nothing is sent to Stripe and nothing changes in Xero: the
Stripe refund that covered it is already recorded on the payment. The close, and the refund it names, are recorded in the
[audit log](audit-log.md) under **Payment**. If the refunds on the payment
change while the dialog is open, or something is owed again (that refund
failed), the close is refused and the list refreshes. If the covering refund
fails after the close, the app owes it again on a refund of its own, as for
any refund Stripe fails later.

A refund with nothing left owed and no Stripe refund matched to it is not
listed - for example when the payment holds nothing more to refund because of
a refund of another amount. It still shows in the **Exhausted recovery
operations** count, and its row there says to ask a developer to follow
procedure B of [the written repair](#card-refunds-that-ask-for-a-developer),
which closes it once Stripe, the app and Xero agree.

The rows under **Exhausted recovery operations** name each operation's
booking and owner and what it was for. A row that is also on **Card refunds
Stripe gave up on** says to settle it there (#4959). A card refund that is not
on that list says which procedure closes it (#5268).

### Card refunds that ask for a developer

A few card refunds Stripe gave up on cannot be settled by any button. Each one
says so and names a procedure of the written repair in
[Repair a card refund Stuck States cannot settle](../MAINTENANCE.md#repair-a-card-refund-stuck-states-cannot-settle-5268).
A developer follows it with you; it is a dry run first, it never moves money
and it never writes to Xero. Paying the member and recording it stay with the
buttons here. This is every such state (#5268):

| What you see | How a refund gets there | Can it still happen? | What settles it |
| --- | --- | --- | --- |
| **Paid another way** answers "This superseded payment's refund no longer matches what its charge still holds"; the row's note under **Try the card again** says "Paid another way cannot close it either, so" and names procedure A | Other refunds have already come out of the replaced card payment's charge, so it holds less than the refund asks for. Before #4879 an edit's review by card refund, or closing a different refund as paid another way, could do it | Yes. Refunds from before #4879 remain. A refund made in the Stripe dashboard on that charge before the refund was raised does the same, and so does one of a different amount on a refund that keeps a stored plan. On a refund with no stored plan, a dashboard refund made after it was raised counts as part of it and leaves no gap | A developer runs **procedure A**, which lowers the refund to what the charge holds. Where part of the gap paid another refund on the booking, it stops until the developer confirms that part is refunded from the booking. You then pay the rest and close it with **Paid another way** |
| **Paid another way** answers "This superseded payment's refund cannot be closed here: its payment as a whole reads as holding less than both this refund and its charge"; the row's note says "Paid another way cannot close it either, because its payment as a whole reads as holding less than both this refund and its charge" | The payment's figures read less than both the refund and its charge, so lowering the refund to the charge would not settle it. The tests reach it only by setting the figures directly, two ways: an open hand-back on the booking counted first, and a payment's refunded total read above its charges' refunds | Not known: no test produces it through the app's own screens, and whether one can is part of #5656 | **Procedure C** reports it and writes nothing. No procedure settles it until #5656 ships: the report goes to the club's owner. Do not pay anything on it until that is decided |
| The refund is not on this list; its row under **Exhausted recovery operations** says "Nothing is left owed on it, so no button closes it" | The payment has nothing more to give back because refunds of other amounts returned the money, so no one Stripe refund covers this one. A refund held after a **Paid another way** close that paid back everything is the same state: its note ends "If nothing is left owed, there is nothing to close there" | Yes | A developer runs **procedure B**, which closes it once Stripe, the app and Xero agree |
| **Nothing left owed** answers "No Stripe refund on this payment is matched to this card refund" | The same state as the row above, met from a list that was open while the refunds changed | Yes | Refresh the list. If the refund has left it, **procedure B** |
| The row on this list says "The app sent nothing. Check this Stripe refund before paying the member", its email says "The app made a refund that may already have paid this debt", and the member turns out to have been paid in full. Its email says what to do then: "record that transfer with Paid another way" for a bank transfer nobody has recorded, and otherwise "never use Paid another way: close it with Nothing left owed where Stuck States offers that" | The app's own refund went through while its reply was lost, another refund answered the debt, and that one failed later. The debt was raised again as a refund of its own, so it still reads as owed (#5535) | Yes, until ALP-1139 ships | Nobody's repair: **procedure B** refuses it, because it still reads as owed. If a bank transfer paid them and no row records it, record it with **Paid another way**. Otherwise do not use that: use **Nothing left owed** where it is offered, or leave the row |
| The row on this list says "The app sent nothing. Check this Stripe refund before paying the member", its email says "Refunds already made on this payment come to more than the other debts they were for", and the member turns out to have been paid in full | One debt was refunded twice, by the app and in the Stripe dashboard or twice in the dashboard, and that covered this one as well (ALP-1129) | Yes, until ALP-1139 ships | Nobody's repair: it still reads as owed, so **procedure B** refuses it. Follow [One debt paid twice and another still listed](#one-debt-paid-twice-and-another-still-listed): use **Nothing left owed** where it is offered, or leave the row |
| "This card refund is not settled with this button. Refresh the list and use the buttons shown on its row" | A button was used on a refund it does not settle: a list left open, or a group refund sent to a single booking's button | Yes, and it is harmless | Nobody's repair. Refresh and use the row's own buttons |
| "This refund comes out of the group organiser's card payment. Refresh the list and use Try the card again or Paid another way on its own row" | The same, for a refund out of the group organiser's card | Yes, and it is harmless | Nobody's repair. Refresh and use the row's own buttons |
| A group refund's button answers "Stripe holds a refund for this amount on the organiser's card that cannot be told apart from this refund", or "Stripe holds another refund on the organiser's card" | Stripe holds a refund on the organiser's card that carries nothing to match it by: one made in the Stripe dashboard, or an older one. The app cannot tell whose refund it was | Yes, until #4361 stage 3 lets you match a dashboard refund here | **Procedure C** reports what Stripe holds on that card and writes nothing. Compare it with the group's rows. No procedure closes it until #4361 stage 3 ships |
| An old whole-group refund's **Paid another way** answers "This old whole-group refund's saved split no longer matches its cancelled bookings, and it cannot be divided between them" | A group cancelled before refunds were made per joiner, whose bookings have changed since. **Paid another way** normally divides the refund between the joiners itself ([above](#an-old-whole-group-refund-whose-bookings-changed)). Here it could not: no joiner's booking is still worth anything, a share is more than a joiner's payment still holds, a refund is already on a joiner's booking, or a joiner who cancelled their own booking has had money back, is owed it or has a refund recorded on that cancellation | Only for those old refunds. New group refunds are per joiner | **Procedure C** names which of those it is and writes nothing; the report goes to the owner |
| "This refund does not match the group organiser's card payment" | A group refund recorded against a card payment that is not the organiser's | Not expected | **Procedure C** reports it and writes nothing; the report goes to the owner |
| "This card refund is recorded against a different booking from its payment, which should not happen" | Nothing in the app makes one. The check stays as a safeguard | No | **Procedure C** reports it. If you ever see it, it is a defect to report, not a refund to settle |

A refund that only waits is not on this table. Where a row says a refund
Stripe failed later has not gone back to the card yet (#4492), wait for that; no
developer is needed. A row stopped because the app made a refund itself is not
waiting: follow "When this row does not offer Paid another way" under
[Close a card refund Stripe gave up on](#close-a-card-refund-stripe-gave-up-on).


### Pick the refund a voided bank refund note recorded

**Voided or retired bank refund notes to answer** (finance view to see it,
finance edit to act; #4162) lists bank refunds whose Xero credit note was voided
in Xero, or retired because Xero does not hold it (#5233), where the app could
not tell which refund the note was for. Each row shows the booking, the
note's amount, its number and the day the app found it voided.

1. Press **Pick the refund**. The dialog lists the payment's bank refunds that
   are still recorded, with their amounts and the day each was marked paid back.
   For a refund request's note it lists only that request's refund.
   A refund whose amount is exactly what the note still has to account for is
   marked **matches the note's amount**. A refund that its own live credit note
   in Xero still records, even in part, is not offered - taking it back would
   take back the whole refund - and the row says how much of it still has a
   live note; if the voided note recorded the rest of it, check Xero and record
   the answer. A refund larger than what is left of the note's amount is not
   offered either. Nor, for a refund request's note, is one the payment's records
   no longer hold.
2. Choose the one the voided note recorded and press **Take this refund back**.
   The app takes that refund back out of the payment's records - the same undo
   it runs by itself for a note it can match - and the refund appears on
   **Money to settle** with the question "Has the money gone to the member?"
   ([guide](payments.md#answer-a-bank-refund-whose-xero-credit-note-was-voided)).
   Nothing is sent to the member or raised in Xero.
3. If the note recorded **more than one refund**, it stays on the list, saying
   how much is still to pick. Pick the next refund the same way; the row leaves
   the list once the refunds picked add up to the note's amount. Each picked
   refund gets its own question on Money to settle. A note whose amount the app
   **cannot read** takes one pick only, and the row says so.

Some rows have nothing to pick. A note that recorded a **card refund the club
paid back another way** keeps that refund recorded: raise its credit note again
from the Xero repair tool, then press **Record the answer** and say what you did
(this moves nothing). A note that recorded a **card refund made through Stripe**
(#4312) keeps that refund recorded too and has no bank refund to take back.
The app never raises its credit note again, not even after a later refund of
the same payment: if Xero should still show that refund, raise a credit note
for it by hand in Xero, then press **Record the answer** and say what you did.
If Stripe failed that refund later and the app sent it again, the voided note
may also have stood for the refund sent in its place: check whether that
refund has a credit note of its own in Xero for its full amount, and if not,
raise one by hand for what is missing.
A **retired** note (an operator retired it because Xero did not hold it, #5233)
is always called retired on its row, never voided. If the original note is now
in the connected organisation, choose **Undo retirement** (#5678). Check the
organisation, give a reason and confirm; a fresh sign-in may be required.
Finance edit is needed; view-only officers see the button disabled. Undo checks
the original note live, restores its links and closes its open **Refund to
re-confirm** items itself, without another payout or credit note. A replaced
note or a replacement still being made is refused, and so is an undo while a
hand-back raised, or put back on the queue, since may leave out its refund, or while a refund from a change
to the booking would, with the note, pass what was paid: the message says what to
settle first.
A retired note later voided in Xero is a voided note: its row offers the
ordinary answers, not Undo. If the club kept the
refund, put its item back on the queue first. See the
[recovery procedure](../MAINTENANCE.md#find-refund-notes-xero-voided-that-the-app-still-counts-4336).

Any other row with nothing to pick says why in one line -
no bank refund left that the note could have recorded, the payment's records no
longer holding it, or a credit note resolved by hand in Xero with no amount the
app can read. Check the payment in Xero, then press **Record the answer** and
say what you found (this moves nothing either). A note held back for **over a
week** by another credit note still being raised in Xero on the same payment is
shown so it cannot hide: check that payment's Xero operations.

The list also holds the credit note of an approved **refund request** (#4391). Two
of its rows say what to check before you pick:

- **An officer marked its credit note as fixed in Xero.** Another note may already
  stand for the refund. Check Xero first. If one does, pick the refund, then on
  Money to settle answer **Yes, I already recorded it in Xero myself** with that
  note's number. Do not ask for a fresh one, or Xero would hold two.
- **The app holds the one note both as the payment's own and as a refund
  request's.** It has a row for each. Check the payment in Xero before you pick.
  While one row still has a refund to pick, the other takes no answer.

Where a request had two notes voided, only one question is asked. The other note
waits while that refund is on Money to settle. It comes onto this list afterwards if
the club kept the money: check Xero and record what you found. A note retired because
Xero did not hold it stays listed meanwhile, for **Undo retirement** only.

Until the club switches the follow-up on (`XERO_ENABLE_BANK_REFUND_VOID_WRITES`,
see [`UPGRADING.md`](../UPGRADING.md)) a row for one of the payment's own notes is
for information only, and says so. A refund request's row can always be acted on.
**Undo retirement** remains available for a mistaken retirement either way.

### Card refunds whose Xero credit note was voided

**Voided or retired card refund notes to answer** (finance view to see it;
#6010) lists card refunds whose Xero credit note was voided in Xero, or retired
because Xero does not hold it (#5233). Stripe shows each refund went out, so it
stays recorded and there is no question about whether the member was paid. The
only question is whether Xero needs a credit note for it, and the app never
answers that by itself.

Each row shows the booking, the refund money waiting for an answer, the voided
note's number and the day the app found it. When the note was
for a different amount, or its amount cannot be read, the row says so. The money
shown may include a refund made after that note, so check the payment's refunds
before you answer.

Press **Answer** and choose one (Finance edit; you may be asked to confirm it's
you). None of them sends or takes back any money:

- **Make a new credit note.** The app queues one for the amount shown, against
  the same invoice as the voided one. If it fails in Xero it is retried like any
  other; if it is voided too, the refund comes back here.
- **I've already made one.** Give the credit note's number. The app reads it in
  Xero first: it must be approved or paid, for the same contact and in the same
  currency as the booking's invoice (with no invoice, the currency your Xero
  organisation keeps its books in), for exactly the amount shown, and not
  allocated to another invoice. It is then recorded as this refund's note.
- **None is needed.** Only if Xero should hold no credit note for this refund.
  Say why: the reason goes in the audit log. The app does not ask about this
  money again, except in these cases. If another voided note covers the same
  refund, that note is listed next: answer it too. If a card refund on the
  payment fails later and the app cannot tell which one you meant, the row comes
  back with the reason given before. The row can also come back if a credit note
  was made for this refund after all, its payment's receipt was voided in Xero,
  or someone records the reversal invoice of a failed refund on the payment. A
  later refund on the same payment is still asked about, or gets its own credit
  note.

Each row is answered **once**. If someone else has answered it, or the amount
has changed since you opened the page, nothing is recorded and the list
refreshes so you can check again. An answer cannot be undone here, so check
before you choose **None is needed**.

**Make a new credit note** is refused when the booking has no invoice in Xero to
credit: make the note in Xero yourself, then choose **I've already made one**.

**None is needed** can be refused while a card refund on the payment that failed
is still being put right, because the amount shown can still change. When the
payment has more than one voided note, so can the other two answers. Answer once
that refund has been sent again or closed; it is on this page too if it is stuck.
If you have already closed it, wait until its reversal invoice shows as sent on
the Xero operations list.

All three answers are refused when that reversal invoice was **resolved by hand
without saying whether it was made in Xero**, because the amount shown may be too
small. Find the job under **Xero → Operations** and press **Say if it was made**,
then answer here ([how](payments.md#resolve-a-failed-refunds-reversal-invoice)).
If the invoice was made, the amount here goes up. A row already answered can come
back for the rest: with a new note made for $20 of a $50 refund, it asks about
the other $30 only. The same happens when you record the replacement for a
reversal invoice that was voided in Xero
([how](payments.md#when-the-reversal-invoice-was-voided-and-made-again)).

Any answer about a card refund can be refused because "an earlier "None is
needed" answer on this payment was about more money than is waiting on it now".
That usually follows a return to an older version of the app, or an update. It
can also follow a receipt voided in Xero, a refund total being put right, or a
credit note recorded by hand for more than its refund. Nothing is wrong with
your answer: the overnight check sorts out the earlier one, and may list it
again. Answer the next day. If the message says someone
resolved a Xero operation on the payment within the last hour, answer again in
an hour.

What the app still does by itself:

- A refund on the same payment that never had a credit note, or whose note
  failed, gets one overnight as before. With $50 waiting here and another $30
  refund, the $30 is raised and the $50 waits.
- A voided note that other credit notes have already replaced is set aside
  overnight and never asked about. A new refund made on such a payment before
  that night's run may be listed here instead of getting its note; it waits for
  an answer like any other row.
- A voided note is set aside only when the payment's other notes cover all of
  its refunds. If one of them failed at Stripe, or another voided note is
  waiting too, the note is kept, and may be listed after you answer the other
  one or after a later refund. The note of a refund the club paid back another
  way is judged on its own: it is set aside once a new note covers that refund.

A **retired** note's row says not to raise another credit note for it, and does
not offer **Make a new credit note**. If the original note is live in the
connected organisation, use **Undo retirement**, as for a bank refund's.
It restores note cover; the card refund's cash stays recorded. The other two
answers remain available for the cases they describe. A refund the club paid back another
way on a card payment is listed too when its own note was voided.

Somebody is told in two places: this list, with the signal **Voided or retired
card refund notes to answer** in the Operator Queue, and the nightly credit check's alert, which gives the number
waiting and the payment ids, never a name. That is the only notice, so sweep
this page if the alert is quiet. A refund on a booking that has no Xero invoice
of its own (a late card charge the club kept) shows only in these two places,
not on the booking page.

There is nothing to switch on. `XERO_ENABLE_BANK_REFUND_VOID_WRITES` is for
a bank-transfer payment's own refund notes only.

### A booking change's card request that stopped on its first refusal

When a booking change raises the price, the app asks the member's card for the
extra. If that request could not be set up at the time, the app retries it in
the background. In one rare order, two changes to the same booking end up with
the same card request, already recorded for the first change. The retry for the
second change would then be refused every time, so it stops on the first
refusal instead of running out its retries (#4081). It shows in the **Exhausted
recovery operations** count at once, at the full attempt count however few times
it ran, and the officers get one "Payment Failed" email. The email names the
change as the booking's history shows it (for example "Guests Added") and says
its card request is "already recorded for another change to the same booking".

Nothing has been written off: the money for the second change is still owed.
To collect it by hand:

1. Open the booking and compare its changes with its additional card requests.
   Check the request named in the email in the Stripe dashboard.
2. If that one request already asks for both changes' money, nothing more is
   needed once the member pays it.
3. Otherwise ask the member for the second change's amount another way, such as
   the supplementary invoice the Xero repair tool raises unpaid for a change
   whose card request stopped, and record it as paid when the money arrives.

### The nightly money check and credit faults

Every night at 05:30 the app checks that each booking's payment records agree
with its booking ledger, the record of every charge, payment and refund on it
(#4910). The check only reads; it never changes or repairs anything. Four
signals come from it, or from the daily credit check:

- **Booking money records disagree** (Critical): the check found a booking
  whose figures do not match, or could not be compared. The row names the
  kind of mismatch and the booking. Admins who receive payment failure alerts
  are emailed the first time each one is found, never again for the same one.
  If that email fails, or no admin is set to receive it, the run shows a
  warning on [Background Jobs](background-jobs.md) and a later night tries
  again. A person with server access runs `pnpm run booking-ledger:census`
  for the full report; the app does not fix these itself.
  `REFUND_PAYABLE_UNBALANCED` is a refund debt that is below zero or does not
  balance between its members, for example after two records were merged. It is
  counted and emailed once per debt. The row says whether the owner's repair can
  close it or it needs a person; do not pay or charge anyone because of it alone.
  Where it needs a person, the member may have been overpaid.
  [The maintenance guide](../MAINTENANCE.md#when-the-nightly-check-says-a-refund-debt-is-out-of-balance-5668)
  has the steps, and how to check what the member was paid.
- **Known booking money classes not acknowledged** (Info): known history the
  club's owner has not yet signed off. These are not new faults. The server
  has no copy of the owner's sign-off file, so they stay listed. They are
  never emailed. Nothing you do in the app clears them, so they are left out
  of the Stuck States number in the admin sidebar. Two kinds are not listed,
  because the check accounts for them to the cent: a refund given as account
  credit, and a booking with no payment recorded as received.
- **Money check did not run** (Warning): the latest nightly run failed, or
  there has been no good run for more than 36 hours. Anything else the check
  shows is from its last good run. Open [Background Jobs](background-jobs.md)
  for the error. A check that has never run, as on a new installation before
  its first night, shows nothing here; Background Jobs lists it as missing.
- **Members with negative credit** and **Cancelled bookings still holding
  credit** (Critical): account credit that should not be possible. Open the
  member's credit history, or the booking, to find the cause before anyone
  runs the repair described in the maintenance guide.

The same nightly run also counts bookings whose price records do not
reconcile. That count names no booking, so it is a sentence on the first two
signals and never a signal alone; when neither shows, nor does the count. A Finance report shows the same count for
the dates it covers, and `pnpm run booking-money:census` prints the breakdown.

## Settings reference

The page has no settings. What it shows:

| Element | Meaning |
| --- | --- |
| Summary tiles | Counts of Critical / Warning / Info records and total open signals |
| Domain cards | Per-domain (payment, booking, Xero, email, waitlist, bed allocation, lodge) counts and highest severity |
| Operator Queue | One row per signal: domain, description, severity, owner, count, and an **Open** link to the fix screen |
| Generated timestamp | When the dashboard was last computed (shown in the header) |
| Card refunds Stripe gave up on | Each dead card refund still owed, with **Paid another way** and **Try the card again**, and each one a later Stripe refund covers, with **Nothing left owed**. Shown to Finance view (on a page that needs Support view), settled with Finance edit |
| Waiting to be sent after an answer | Card refunds waiting for their first try after an answer, with the amount, the time and **Undo the answer about** the Stripe refund. Shown to Finance view, undone with Finance edit |
| Refunds matched automatically | Each Stripe dashboard refund the app matched to a card refund by itself in the last 90 days, with **Undo match** or why it can't be undone. Shown to Finance view, undone with Finance edit |
| Voided or retired card refund notes to answer | Each card refund whose Xero credit note was voided or retired, with the money waiting on an officer. Shown to Finance view, answered with Finance edit |
| Card refunds paid back twice | Each refund closed as paid another way that Stripe also refunded to the card afterwards, with both amounts and a **Resolved** action. Shown to Finance view, resolved with Finance edit |

### Who sees the named rows

Signals that point at particular records expand into a short list naming the
members or bookings behind the count — **Members with no reachable email
address** lists the members; **Bookings without required adult member cover**
and **Bookings with unnamed guests** name each booking and its owner; and the
payment signals (cancelled bookings with an unrecorded refund, the three
recovery-operation signals, the two stale group settlements and undelivered
bank transfer amount alerts) name each booking and its owner too (#4959).
The money check signals name the bookings and members behind them (#4910).

Each row is read with the same filter as the count, so the list and the count
never disagree. At most 50 rows show; a longer list ends "and N more". Each
signal's **Open** link goes to its rows on this page, or to [Background
Jobs](background-jobs.md) for operations the app is still retrying.

The named rows are membership-roll detail, so they appear **only if you also
have Membership view access**. The payment rows also show amounts, so they need
**Finance view as well**. The money check rows put a member or a booking's
owner beside a money fact, so they need both too. An admin without them sees
the same signal and the same count — just not the names or links. This keeps
the queue useful to
support staff (they can see a problem exists and hand it on) without widening
who can read the membership roll or the club's money.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| **Bookings with unnamed guests** shows a count | An upcoming school/organisation or member whole-lodge booking still lists generated placeholders ("Guest 2", "School Child 5"), so the chore list and arrival roster would print those instead of real people | Most bookers are chased automatically as check-in approaches, but not all of them: a school list the contact already **confirmed** while leaving the placeholder names in place gets no further prompt, and a booking still held for approval is not chased at all. So open each booking named under the signal and edit the guest names yourself. Renaming a guest does not change their age group or the price. **This never holds up a stay** — the booking, check-in and [Chore Roster](roster.md) all work exactly as normal while the count stands |
| **Bookings without required adult member cover** shows a count | A booking that was confirmed with the adult-member cover the club requires has since lost it — an officer overrode the refusal, a membership lapsed, another booking on the same account was cancelled, or a payment or lifecycle change removed the person who was covering it. It only appears where the lodge is set to **stop** a non-compliant booking and to allow cover from another booking on the same account (see [Booking Policies](booking-policies.md)) | Open the booking. Four things clear it, and any one of them is enough: put a qualifying adult member back on the party or on another confirmed booking on the same account for those nights, amend the booking so the uncovered nights go away, approve a policy exception for it, or cancel it. The entry clears itself once one of those is true — there is nothing to tick off. **The stay is never held up over this and nothing is ever cancelled automatically**: the beds and the payments are untouched while the count stands, and the booking owner has already been emailed once about it |
| A signal reappears after you act | The underlying record is still in the stuck state | Follow the **Open** link and complete the resolution there; the signal clears on the next generation |
| A payment/Xero signal is Critical | A settlement or sync didn't complete | Open it and reconcile; see [Payments](payments.md) / [Xero Sync](xero.md) |
| An email signal shows exhausted failures | Delivery retries ran out | Investigate in [Email Deliverability](email-deliverability.md) |
| Counts look stale | The dashboard is computed per visit | Reload the page to regenerate |
| **Money check did not run** shows | The nightly booking money check failed, or has not completed for more than 36 hours | Open [Background Jobs](background-jobs.md) and read the **Booking money check** error. Its other signals still show the last good run |
| **Booking money records disagree** shows after a repair | The check runs once a night | It clears after the next nightly run finds the booking in agreement |
| **Paid another way** says the refund "is still being retried" | Stripe has retries left, so the refund is not stuck yet | Wait. It only appears in the list once its last retry has failed |
| **Paid another way** says the payment "no longer holds that much to refund" | Another refund or credit on the same payment used the money since the page loaded | Reload the page and check the amount still owed |
| **Paid another way** says the refund "changed while you were closing it", or that the amount is "more than this refund still owes" | A refund was recorded on the payment, or someone else closed it, since the page loaded. The list refreshes behind the dialog | Check the new amount still owed, and Stripe, before closing again |
| A row says **Stripe may have refunded** | Its last retry failed with a timeout, a network or Stripe server error, Stripe saying it was already refunded, or an `idempotency_error` (Stripe already received this refund) | Check the payment's refunds in the Stripe dashboard before paying the member another way |
| **Paid another way** says paid back in full "must be exactly what is still owed" | What is owed changed since the page loaded | Reload the page, check the amount, and choose again |
| The dialog says what is still owed changed, or closes and says the refund is no longer waiting | A refund was recorded, or someone else closed it, while the dialog was open | Check the new amount, or the payment, before doing anything more |
| **Paid another way** says the late card charge's Xero record "changed while you were closing it" | An officer resolved or withdrew the charge's record in Xero while you were closing the refund | Reload the page. The dialog then says what will be recorded in Xero now |
| **Exhausted recovery operations** counts a booking change's card request that stopped on its first refusal, and the email says its card request is "already recorded for another change to the same booking" | Two changes to one booking ended up with one card request, recorded for the other change; a retry would be refused the same way, so the app stopped at once | The money is still owed. See [A booking change's card request that stopped on its first refusal](#a-booking-changes-card-request-that-stopped-on-its-first-refusal) |
| **Try the card again** or **Nothing left owed** says the card refund "changed while you were settling it", or "is being tried again" | Someone else settled or retried it, or a refund was recorded on the payment, since the page loaded. The list refreshes behind the dialog | Check the row again before doing anything more |
| A voided card refund note answered **None is needed** is listed again | A card refund on the same payment failed at Stripe since, and the app cannot tell which refund the answer was about. Or its Xero receipt was voided, or a credit note was made for it, and a later refund may be what is waiting | Read the earlier reason on the row, check the payment's refunds, and answer again |
| **Answer** on a voided card refund note says an earlier **None is needed** answer "was about more money than is waiting on it now" | Usually an older version of the app raised a note for that money, or recorded a failed refund, and left the earlier answer as it was | Nothing was recorded. The overnight check settles the earlier answer, and may list it again. Answer the next day |
| A card refund's credit note was voided in Xero and no new one appeared overnight | The app asks an officer instead of making another (#6010) | Find it in [Card refunds whose Xero credit note was voided](#card-refunds-whose-xero-credit-note-was-voided) |
| **Answer** on a voided card refund note says another credit note for this payment is on its way to Xero | A new note for the payment is queued or being sent, and could be mistaken for the one you asked for | Wait until it shows as sent on the Xero operations list, then answer again |
| **Nothing left owed** says "something is owed on this card refund again" | The Stripe refund that covered it failed or was taken back | Check what the member is owed and settle it with **Paid another way** |
| A row offers no **Try the card again** and says why | Trying the card again could pay the member more than they are owed | Follow what the row says: usually settle it with **Paid another way** |
| **Record the answer** says the card refund "changed while you were settling it" | Another refund, answer or settlement was recorded since the page loaded, so what the app would send has changed. Nothing was recorded | Read what the app says it will send now, then answer again |
| **Record the answer** says Stripe's refunds could not be read | Stripe did not answer. Nothing was recorded | Try again in a few minutes |
| **Mark resolved** says Stripe's refund to the card changed | Stripe refunded the card again since you opened the dialog | Check the new amount with the member before marking it resolved |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling monitoring guides: [System Health](health.md),
  [Background Jobs](background-jobs.md), [Email Deliverability](email-deliverability.md),
  [Audit Log](audit-log.md).
- Reference: the stuck-state dashboard in [`ARCHITECTURE.md`](../ARCHITECTURE.md).

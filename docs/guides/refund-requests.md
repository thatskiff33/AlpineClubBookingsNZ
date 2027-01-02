# Refunds & Credits

Audience: Operator

## What it is

One review queue for two money-back flows: member **refund appeals** (approve a
refund to the original card or as account credit, or reject) and admin-raised
**manual credit approvals** (a second admin approves a credit adjustment). Find it
at **Admin → Finance → Refunds & Credits** (`/admin/finance/refund-requests`).
While requests are pending, their count shows on the **Finance**
entry in the admin menu and on this page's link on that hub's landing page.

Refunds & Credits is a **finance** permission area: finance view to read the
queue, finance **edit** to approve, reject, or process. Amounts are integer cents;
a refund is capped at the remaining refundable amount on the payment, less any
refund the club has already promised back by bank transfer for an earlier booking
change and not yet sent ([Payments](payments.md)), and any card refund on the
payment not yet made (being retried, or stopped and listed on [Stuck States](stuck-states.md#close-a-card-refund-stripe-gave-up-on)).

## When you'd use it

- A member has appealed a cancellation refund and you need to decide the amount and
  method.
- An admin has requested a manual account-credit adjustment that needs a second
  admin's approval.
- You are auditing approved or rejected refunds and credits.

## Step-by-step

### Review the queues

1. Go to **Admin → Finance → Refunds & Credits**. Filter by **Pending** (the
   default), **Approved**, **Rejected**, or **All**. The page shows **Refund
   Appeals** and **Manual Credit Approvals**. **Reset** restores Pending while
   preserving unrelated URL context.

   **Refund Appeals** shows 25 appeals a page, with a total line such as
   "Showing 1–25 of 40" and previous and next arrows with page numbers when
   there is more than one page. **Pending** lists the oldest appeal first; the other filters
   list the newest first. Changing the filter returns to page 1, and the page
   stays in the address. **Manual Credit Approvals** is not paged.

   ![Refunds & Credits page: the status filter, the Refund Appeals section, and the Manual Credit Approvals section](../images/admin/admin-refund-requests.png)

### Approve or reject a refund appeal

1. On a pending appeal, click **Review**. Set the **Refund Amount** (pre-filled
   to the smaller of the requested and maximum refundable amount; the max is shown)
   and optional **Admin Notes** (visible to the member).
2. Click **Approve & Refund** — a dialog repeats the refund amount and asks
   whether to email the member; the refund is processed either way and your
   choice is recorded in the audit log. Or click **Reject** (also with an email
   choice). Check the amount: if it is wrong, click **Go back**, which closes the
   dialog without refunding and keeps what you typed.

   If the appeal's booking has **No emails** switched on
   ([Bookings](bookings.md#turn-off-all-emails-for-one-booking)), the outcome
   email cannot be sent either way, so the dialog says so and offers only
   **Approve refund** / **Reject appeal**. The money still moves exactly as it
   would have; the withheld outcome email is listed on the booking for you to
   relay.

   **Manually settled (cash / off-Xero) payments cannot be approved here.** If
   the booking's payment was recorded with **Record manual payment** on the
   booking page, approving its appeal is refused (a 409 with the reason) —
   there is no card money to refund, so approving would silently refund $0
   while telling the member money is coming. The booking's cancellation
   already raised a **manual refund task** in the queue on **Admin → Finance → Payments** (`/admin/finance/payments`) for what the cancellation policy returns;
   complete the task there once the club has actually paid the member back. If
   the member declined or it was settled another way, **Dismiss** asks why and
   records that answer (#5355; see [payments](payments.md#pay-back-a-refund-for-a-cash-booking)). Settle any
   further refund with the treasurer.

   **Internet banking bookings get a bank-transfer task (#3827).** When the
   booking was paid by internet banking (reconciled in Xero), there is no card
   to refund either, but approving works: the approved amount, or the part of
   it a card refund cannot carry on such a booking paid partly by card, raises one
   **refund task** in the queue on **Admin → Finance → Payments**, and the
   member's email says the club **will** refund them by bank transfer. Send the
   money, then mark the task paid back there; that is when the payment records
   the refund, and when the app queues this appeal's own Xero refund credit
   note for exactly the amount paid back. Approving queues no note for that
   part (a card refund's note is still queued at approval). Each appeal gets
   its own note, so a second appeal on the same booking gets one too. Until
   the task is done its amount counts as already promised, so a second appeal
   on the same booking can only be approved for what is left. If the member
   then says they do not want it, dismiss the task with **The member declined
   it**: that part of the refund is cancelled, the appeal's "Refunded" leaves it
   out and a line under it says it was declined (#5740). See
   [Payments](payments.md#pay-back-a-refund-for-a-cash-booking).

   **What counts as refunded.** The appeal list, Cancellation Outcome card and
   connected AI apps use the same figure as this screen. If a card refund fails
   later, the part owed again drops out of **Refunded** until it is paid. A part
   already closed as **Paid another way** stays in, for the amount that close
   says was paid, even if a late card refund for the same money then fails.
   Closing a card refund does not by itself count it as refunded. One closed as
   **Nothing left owed**, or by a developer because the payment had nothing left
   to give, counts only the refunds recorded for it. If the refund behind a closed
   debt later fails, that amount comes out of **Refunded** too. Where an older
   closed refund's records do not say what paid it, the app keeps counting it.
   Appeals share the payment's remaining balance, newest first, even across pages.
   An older card appeal counts the card refunds made as it was approved, where the
   records show they were its own. Approvals before 6 October 2026 did not record
   their card and bank parts. For those the app can also count another refund of
   exactly the approved amount, if it was made while the appeal waited and nothing
   records what it was for. A line gives any amount with **no refund recorded
   against this appeal**: the card plan fell short, another refund used
   up the payment's balance (so a **Paid another way** close may cover less than
   was approved), the refund behind a closed debt later failed, or an older
   appeal has no task or matching refund.
   It may have been refunded another way, so check Stripe, Xero and the bank
   records with the treasurer before paying it. No button in the app clears the
   line, and closing the card refund as **Paid another way** leaves it there. It
   stays after the amount is paid by bank or cash, so note the payment in your
   records. Stripe's own records can still change it: a later refund of exactly
   the missing amount clears it where the app can match it to this card refund.
   A short card plan creates no task for the difference.

   **What the member sees.** Lines say what has no refund recorded, what is
   still to be refunded by bank transfer or in cash, how much of a card refund
   has not been confirmed as made, what was declined, and what is not being
   paid under this appeal because the club closed it: raised in error,
   dismissed before reasons were kept, or the rest of a card refund closed as
   paid another way for less. Where a card refund could not be queued for retry,
   or an amount has no refund recorded, the member is told, as you are, that a
   refund made another way does not show.
   A cancelled booking's page keeps every appeal made on it, with its decision
   and your note, even once nothing more can be refunded; only the form for a
   new appeal goes. The booking's owner and a Full Admin see that list. The
   member's reason, the decision and your note also show in the booking's
   **Transaction History**, to the booking's owner and to officers who can open
   the booking. Another member who is only a guest on the booking sees there that
   an appeal was made and whether it was approved or rejected, but never the
   reason or your note. They see amounts for the latest appeal only: what was
   asked for and what was approved.
   The member is not emailed when these change. A guest viewing the booking is
   told what was declined or closed, but not what was refunded, what is still to
   be paid or what has no refund recorded.

   **Money already returned another way is not offered again.** The most you
   can approve also leaves out any refund task still open on the booking's
   payment (including one a cancellation raised, for example for an
   organisation's late bank transfer), any account credit the member
   already received because their bank transfer arrived after the booking was
   cancelled, and any card refund on the payment not yet made: one refused
   or failed after the card provider accepted it, and being retried, or one
   stopped and listed on [Stuck States](stuck-states.md#close-a-card-refund-stripe-gave-up-on) for you to close as paid another way. When a
   card refund is what lowered it, the review shows "Less $X of card refund not
   yet made for this payment (retrying, or stopped and listed on Stuck states)."
   under **Max refundable**, never more than it actually took off. The member's
   own appeal form uses the same limit, and tells the member that a card refund
   still owed back to them is left out of it. It gives the amount, unless the
   appeals listed above it already give it all, or list an older card refund
   that could not be queued for retry, which the limit does not leave out.

   **A group joiner's booking the organiser paid for by card is refunded to the
   organiser's card (#3956).** When a group organiser paid for everyone in one
   card payment, the joiner's booking has no card payment of its own, so
   approving its appeal refunds the amount out of the organiser's payment, back
   to the card the organiser paid with. The refund is made straight away, or
   retried automatically if the card provider does not answer. Its Xero refund
   credit note is queued once the refund has gone through, not at approval. The
   joiner is emailed that the refund went (or is on its way) to the organiser's
   card, and the organiser is emailed that it is being refunded to their card
   for that joiner's share. Your notify choice covers both emails. The most you
   can approve is what the organiser's payment can still return for this booking
   after the group's cancellation refunds; the review screen says so under
   **Max refundable**, and the joiner's appeal form says the same. Approving
   more is refused with a message naming how much can still be refunded;
   approve that amount or less, or decline the appeal. When that payment has
   nothing left for the booking, the appeal can only be declined. While the
   group cancellation's own refund to the organiser's card has not been made
   yet (an older group cancellation still being retried), approval is refused
   until it has.

   A booking paid by **card** whose card ledger shows less refundable than the
   amount you approve refunds what the card can carry and logs the difference
   for investigation; it never turns into a bank-transfer task.
3. The settlement shows how much went **to card** versus **as credit**, including
   any restored prior credit.

### Answer a refund on hold

Sometimes the app can't tell whether a member has already had a refund. A
booking change gives a member $200 back by bank transfer. Later, someone types a
$200 credit note for that member straight into Xero, without saying what it is
for. It may be the paperwork for the $200 already paid, or for a second $200.

If the member then cancels, or changes the booking again, the app pays what it is
sure of and puts the rest **on hold**. It emails everyone who can edit finance,
once, and lists a **refund on hold** on this page, with the amount, the credit
note's number, the day the app first saw it and the day the earlier refund was
raised. The member is told the amount is on hold while the club checks, and that
the club will let them know. They asked for nothing, so it is not an appeal.

1. Read the list of every refund the app has on record for the payment: the
   amount, the date, and how it went: in cash, as account credit, to a card, or on
   the refund list and not yet paid. One you marked paid says "by bank transfer or
   in cash", unless you told the app it was cash.
2. If one that is **not yet paid** in the list has in fact been paid, mark that
   one paid on the refund list first, then come back. It is not a second
   refund, and it must not be paid twice. If one says **by bank transfer or in
   cash**, the app has no record of which, so find out first.
3. Ask one question: **Has the member had a refund for this booking, by bank
   transfer or in cash, that is not in this list?** Check the club's bank account
   and its cash records.
   - Refunds for their other bookings don't count.
   - One refund can be several transfers, or one transfer several refunds, so
     compare the amounts. Don't just count the refunds.
   - Match how each one went. A bank transfer is not the account credit, card
     refund or cash refund listed for the same amount, so it is not in the list.
   - If you can't find out, leave it on hold.
4. Give one of the two answers. Each asks you to confirm and whether to email the
   member. You can't undo either in the app, so check first.
   - **No: Same refund: pay $200.00.** The amount goes on the refund list on
     **Admin → Finance → Payments**. Send it, then mark it paid there. It is
     the whole amount on hold, or what is left of it (see below). Dismissing it there later does not reopen the
     question: the credit note stays answered as the same refund.
   - **Yes: Second refund: pay nothing.** The credit note is counted as a refund the
     member already has, so it can't be asked for again.

Another refund can change while this one is on hold. If Stripe fails an older card
refund, for example, that money is owed to the card again. The page then says how
much is left, such as "Only $20.00 of the $70.00 on hold can be refunded now", and
**Same refund** pays $20.00. Where nothing is left, **Same refund: pay nothing**
closes it, and the member is told the rest went back another way. Don't choose
**Second refund** just to close it: that counts a refund they never had.

If an officer has still to say what a refund made by hand in Stripe paid, the page
offers only **Second refund** until they have. They say so on
[Stuck States](stuck-states.md#say-what-a-stripe-refund-was-for), once the app
stops retrying the card refund it may have paid, usually within six hours of that
refund failing. Until then, leave this on hold. If Stuck States refuses the
answer, tell whoever looks after the site, and leave this on hold until they have
settled the card refund.

If the request names several credit notes, one answer covers them all. Where one
is only paperwork and another is a real second refund, neither button is right:
void the paperwork note in Xero, choose **Second refund**, then approve a refund
appeal for what is still owed.

If the booking is cancelled while a refund from an earlier change is on hold, the
cancellation's part is added to the same request. If that happens while you have
the page open, the app refuses the old amount: reload and answer again. If the
credit note has been voided in Xero since, the page says so.

Where an officer pays the refund anyway (an organisation's booking, a booking the
group organiser paid for by bank transfer, or a cash payment that is cancelled),
nothing is put on hold. The refund task says **CHECK FIRST**, names the credit
note, and shows the same list and question. If the member has had a refund that is not
in the list, dismiss the task and choose **Raised in
error**. The app then counts that refund. If the credit note was for less than the
task, the part still owed comes back on the list as a new task. Any other reason
says nothing about the credit note, so the app asks again at the next refund. You
can still give that answer while a card payment on the same booking is disputed.

A refund you enter by hand for a booking change, and a refund a group organiser
gets when their whole group is cancelled, leave out the credit note's amount. The
app doesn't ask about it there. The first is refused if it needs that money, and
the message says to check the credit note. Check a group's credit notes before you
cancel it: if one only repeats a refund already recorded, void it in Xero first.

The app never holds a refund when it is sure: there is no credit note, the credit
note is older than every other refund on the booking, or it is the one the app
made itself.

### Approve or reject a credit adjustment

1. On a pending manual credit approval, click **Approve** or **Reject**. If *you*
   raised the request, you cannot approve it — "Needs another admin to approve this
   request" — this is the two-person rule. A credit grant shows the Xero account
   the requester chose (the member's own money, or goodwill). You cannot change
   it. A grant requested before that choice existed has to be rejected and asked
   for again. An approved adjustment is applied to the member's credit ledger. A
   goodwill grant also queues its Xero credit note at that moment.
   A credit of the **member's own money** (#5527) also shows where the money
   arrived, the bank account or the Stripe account, as the requester chose it:
   on approval the app records it in Xero as an overpayment received into that
   account, not a credit note ([how](xero.md#unallocated-payments)). The member
   can use it straight away. Xero applies it once the receipt is recorded; if
   it is stuck the booking invoice stays short until finance acts in **Xero operations**.
   A "Member's own money" request made before officers chose where the money
   arrived cannot be approved: reject it and ask again. Credit the member
   already holds from a converted overpayment does not stop a new receipt. Both
   officers see existing open or converted documents; the approver must confirm
   this grant is for different money. A receipt the app recorded whose credit
   is used up is not listed. For the same money, convert the existing document
   instead.
2. A deduction takes credit that has no Xero note first. If it must take credit
   that already has a Xero credit note, approving it also corrects Xero
   ([how](#deducting-credit-that-has-a-xero-note)). A deduction is refused while
   the credit's own Xero note is still being raised, or its own-money receipt is
   still being recorded: approve it once Xero has it. Once recorded, an
   own-money credit is deducted like converted credit (step 4), and is never
   converted again.
3. A conversion of a Xero overpayment or prepayment shows "From a Xero
   overpayment (no credit note)" in place of an account
   ([how conversions work](xero.md#unallocated-payments)). Approving it reads
   the document from Xero and refuses more than Xero still holds.
   A mark that an overlap was **sorted in Xero** changes no credit: approve it
   only if the member no longer has that money twice, counting anything paid
   back to them ([how](xero.md#marking-an-overlap-as-sorted-in-xero)): finance
   settled it in Xero, or an ordinary deduction already took the duplicate off
   the member's other credit, which you can check in their credit history. If they still have it
   twice, reject the mark and
   [deduct the duplicate](xero.md#deducting-a-duplicate-by-name) instead, even
   if the grant itself was spent. A mark and a deduction of a duplicate on one
   document can refuse each other: the message says what to do
   ([why](xero.md#when-one-document-needs-both)).
4. Credit converted from an overpayment is deducted last, after the member's
   other credit, oldest first. Nothing changes in Xero: the money stays on the overpayment,
   and **Xero Unallocated Payments** lists it as out of step with the app until
   finance refunds or uses it there. Credit still being returned to an
   overpayment after a cancellation cannot be deducted until the return
   finishes, and one deduction cannot take both credit-note credit and
   overpayment credit: deduct them separately.
5. A **deduction of a duplicate**, asked for on **Xero Unallocated Payments**,
   names the grant and the overpayment or prepayment it is for
   ([how](xero.md#deducting-a-duplicate-by-name)). It takes only credit
   converted from that document. Before approving, check that the grant and the
   document are the same money, and compare the two figures shown: what was
   deducted since the grant without naming a duplicate (counting any since
   undone in Xero), and what left the document in Xero outside the app. If
   money that left Xero already settled any of the amount asked for, reject it.
   If one of those deductions did, reject it too, unless the reason says the
   extra will be put back ([why](xero.md#when-one-document-needs-both)). Money
   paid back to the member, or used by hand in Xero for something they owe, does
   not settle it while they still have it twice. It cannot be withdrawn once
   approved.

### Deducting credit that has a Xero note

Approving the deduction takes the money off the member's balance at once, so
it cannot be spent, and queues one Xero correction:

- If the whole of an unused note is taken back, and the note backs no other
  credit in the app, the note is **voided** in Xero.
- Otherwise the app raises an invoice in Xero for **only the amount taken back**,
  on the member's contact with the note's account and tax rate (none on an
  untaxed note), and allocates it against the note. Xero does not email it. The
  note's remaining credit then matches the member's credit in the app to the
  cent. Earlier uses of the note are kept.
- A deduction that reaches into several notes makes one such change per note.
  The app checks every one of those notes in Xero before it changes the first.

While the correction runs, the member's credit card shows **Waiting for Xero
correction**. The member sees the deduction and its reason once Xero is
corrected. If the correction fails it stays on the
[Xero operations list](xero.md) and the credit stays held: **Retry** it once the
cause is fixed in Xero. **Cancel correction** on the member's credit card gives
the credit back, but only for notes where Xero holds nothing of the correction:
no note voided for it and no correction invoice. Once one note of several is
corrected, the button reads **Cancel the unfinished part**. Cancel checks Xero
itself each time.

- **No note corrected yet, and Xero holds a correction invoice:** retry; the
  retry finds the invoice and finishes it once. If the retry can never finish,
  void the correction invoice in Xero (its reference starts "Credit
  deduction"), then cancel.
- **Xero may have been changed and the app could not tell** (a timeout or lost
  reply): cancel is refused. Retry until it finishes. A correction cannot be
  marked resolved.
- **One note of several is already corrected and the rest cannot be:** see
  [below](#when-only-some-of-the-notes-can-be-corrected).
- **The member was merged into another member:** the correction moves with the
  credit. Look for it on the surviving member's credit card and retry or cancel
  it there. A cancel already under way when the merge lands is refused, and
  nothing is changed.

#### When only some of the notes can be corrected

A deduction across notes A and B may correct A, and then find that B was
changed in Xero (spent, or voided when the app was to bill it back). The retry
fails with "NOTE_CHANGED_IN_XERO". The member's credit card shows how much is
corrected in Xero and how much is not.

1. If B was spent in Xero by mistake, remove that allocation in Xero so the
   note has the amount free again, then **Retry**. If the deduction takes the
   whole of B, and B backs no other credit in the app, the app was to void it:
   voiding B in Xero and retrying also finishes it.
2. Otherwise press **Retry** once on the [Xero operations list](xero.md). It
   fails again, and shows the app that nothing is still on its way to Xero.
3. Press **Cancel the unfinished part** on the member's credit card. The app
   checks B in Xero and gives back only the amount it was to take from B, which
   the card shows. The amount taken from A, and any credit that needed no
   correction, stays deducted. The member is told the amount that stayed
   deducted.
4. If cancel says Xero already holds part of the correction, void the correction
   invoice for B in Xero (its reference starts "Credit deduction"), then cancel
   again.
5. Read the message. If it stays on screen and names an amount with nothing
   behind it in Xero, follow the steps below before the member spends it.

#### When cancelled credit has nothing behind it in Xero

Both cancels look at each note they give credit back to. What to do depends on
how note B changed in Xero. In each example B is for $50.00 and backs one credit.

- **B was voided.** All the credit still left on B in the app has nothing behind
  it, not only what the cancel gave back: if the deduction was to take $30.00,
  the app shows $50.00 for B and Xero shows nothing. The message names the
  $50.00. Ask the treasurer whether the member should keep it. If not, deduct
  **all the credit still left on B**, here $50.00. A deduction of only the $30.00
  fails with "NOTE_CHANGED_IN_XERO" on every retry. If the member should keep
  it, deduct it the same way, then grant it again.
- **B was edited down**, say from $50.00 to $10.00. The message names the
  $40.00 that has nothing behind it. Nothing in the app reports this later. Ask
  the treasurer to put B back to $50.00 in Xero. If the member should not keep
  the $40.00, then request a deduction of $40.00. Until B is put back, a deduction
  of $40.00 or of all $50.00 fails with "NOTE_CHANGED_IN_XERO".
- **B was used in Xero** (an offset or a payment made against it). There is no
  message and nothing to ask the treasurer. The app takes that credit back itself
  when it [reads the use](xero.md#a-credit-note-used-or-un-used-in-xero), usually
  within about 15 minutes. Wait for that before requesting another deduction.

A new deduction takes credit with no note first, then the oldest credit. If the
member holds such credit ahead of a voided B, add it to the amount so the
deduction reaches all of B, then grant that part again. If part of B was used or
deducted before it was voided, or B backs more than one credit, the deduction of
what is left on it fails too: **Cancel correction** and ask a developer. Ask one
also if B backs more than one credit and was used in Xero, because the app does
not take that back by itself.

### Post or reverse opening credits

A club moving in from another system loads the credit its members already held
in one batch ([Moving in from your old system](moving-in.md#6-credit-post-the-opening-credits)).

1. On the **Opening credits** card, click **Import opening credits** and choose
   a CSV. It needs a **Member ID** or **Email** column and one amount column:
   **Amount** (a plain number such as `25.50`) or **Amount Cents**. **First Name**, **Last Name** and
   **Description** are optional. A file holds up to 500 rows; a zero amount is
   skipped and a negative one refused.
2. The preview shows the matched members, the rows to fix, the total to post,
   and every line. **Post** stays disabled until every row matches exactly one
   member.
3. Click **Post $X to N members**. The credits are added in one go, under one
   audit entry with the total. Nothing is emailed, and no Xero credit note or
   card charge is made: the money was settled before the move. This needs no
   second admin, because the total is what you approve, but a row for the
   admin posting it is refused. The same file cannot
   post twice, and a member still holding an opening credit from an unreversed
   batch is refused, so a corrected file cannot credit anyone twice.
4. A posted batch is listed with its total and who posted it. **Reverse batch**
   removes every credit in it after you give a reason, which stays on the
   batch and its audit entry; members see only "Opening credit reversed". It
   is refused, and nothing changes, if any member has spent any of their
   opening credit or had any credit deducted since the batch posted.

When a member later spends an opening credit on a booking, the app raises a
Xero credit note for the amount spent. Its line is coded to
the optional **Opening Credits** account in **Xero Setup → Account mapping**,
never to goodwill (`INV-PAY-162`):

- **Your club already carries the old credit in Xero** (a member credits held
  liability, or open credit notes or overpayments on members' contacts): set
  **Opening Credits** to that liability account so spending relieves it, and
  deal with any open old-system credit notes or overpayments first so the same
  money is not recorded twice.
- **Your club never recorded the old credit in Xero:** leave it unset, and
  spent opening credit is coded to the hut-fee refunds account.

While **Opening Credits** is set, the spent credit is its own line on the
credit note, sent with the Xero tax rate mapped to the **Exempt** tax category
([Xero](xero.md#map-the-clubs-tax-categories-xero-setup)); every other line, and
every line while it is unset, is taxed as before. A GST-registered club maps
Exempt first: the app will not save the account, or send a spent opening
credit, without it. It also refuses **Opening Credits** on an account another
mapping already uses.

Confirm which case applies, and the treatment, with your treasurer or
accountant. The [moving-in guide](moving-in.md#6-credit-post-the-opening-credits)
has the detail.

## Settings reference

This is a review queue — its per-review inputs:

| Control | What it does | Notes / constraints |
| --- | --- | --- |
| Status filter | Pending / Approved / Rejected / All | Default is Pending; synced to the URL |
| Reset | Restore Pending | Always visible; disabled at defaults; preserves unrelated URL context |
| Refund Amount | The amount to refund | The label names the club’s currency, such as **Refund Amount (NZD)**; enter a plain number such as `25.00`; capped at the remaining refundable amount |
| Admin Notes | Note visible to the member | Optional |
| Notify choice (approve/reject) | Whether the member is emailed | Recorded in the audit log either way |
| Approve / Reject (credit) | Action a manual credit adjustment | Two-person rule: the requester cannot approve |
| Cancel correction / Cancel the unfinished part | Stop a deduction's Xero correction and give back what Xero has not corrected | Finance edit; only for notes where Xero holds none of the correction |
| Import opening credits | Preview and post a moving-in club's opening credit | Finance edit; one approval; up to 500 rows; a file posts once |
| Reverse batch | Remove a whole opening-credit batch | Finance edit; a reason is required; refused once any of it is spent |

Paid membership subscriptions are not refunded; cancellation credit and GST are
governed by the [cancellation policy](../CANCELLATIONS.md#refund-policy).

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| An appeal shows **Approved** and its audit entry is there, but the member says no approval email arrived and the card refund showed as made later | The server stopped in the moment after the approval was saved and before the card refund was asked for. The approval, its audit entry and the card refund's retry were all saved together, so the retry made the refund (and queued its Xero note), but the approval email is sent only by the approval itself and was never sent | Check the refund on the booking's payment, then tell the member their appeal was approved, by email or phone. Nothing needs re-approving |
| Everything is read-only ("… can view refund appeals, credit approvals and opening credits but cannot approve, reject, process, import or reverse them") | Your finance role is view-only | Ask a finance-edit admin |
| A credit approval is disabled for me | You raised it — the two-person rule needs a different reviewer | Ask another admin to review it |
| The refund amount won't go above a certain figure | It is capped at the remaining refundable amount (paid minus already refunded, minus any refund task still waiting to be sent by bank transfer, minus account credit already given for a bank transfer that arrived after the cancellation, minus any card refund not yet made: retrying, or stopped and listed on Stuck States) | Refund up to that cap; the rest may already be refunded, credited or promised back |
| Approving a group joiner's appeal says the organiser's card payment "can refund at most" a smaller amount | The organiser paid for the group by card, and that one payment has already returned money for the group's cancellation or other changes (#3956) | Approve the amount it names or less, or decline the appeal |
| Approving a group joiner's appeal says the organiser's card payment "has nothing left to refund for it" | That payment has already returned everything it can for this booking (#3956) | Decline the appeal |
| Approving a group joiner's appeal says the group cancellation's own refund "is still being made or reconciled" (the review screen says the same where it would show the maximum, and the member is told to appeal once it is made) | An older group cancellation's single refund to the organiser's card is still being retried (#3956) | Wait for the automatic retry to make that refund, then approve; or decline the appeal. If no retry has started yet it shows under **Unexecuted group settlement refunds** on [Stuck States](stuck-states.md), and the recovery queue retries it. If the retry has used all its attempts it is listed there under **Card refunds Stripe gave up on**: pay the organiser and close it with **Paid another way**. Where that button refuses, its message names the [written repair](stuck-states.md#card-refunds-that-ask-for-a-developer) a developer follows |
| The queue is empty | The status filter excludes the request | Switch to **All** to see approved/rejected items |
| An opening-credit row says **Unmatched** | No member has that ID or email, or two members share the email and the name does not tell them apart | Fix the ID or email, or add **First Name** and **Last Name** |
| Posting says the file was already posted | The same rows were posted as an earlier batch | If that batch still stands, nothing to do. If it was reversed, change the file (such as a description) so it posts as a new batch |
| Posting says the app could not verify whether the opening credits were posted | The connection dropped before the answer came back, so the batch may or may not have posted | Close the import and look for the batch in the **Opening credits** list. If it is there, it posted. If not, import the file again; the same file cannot post twice |
| A row says the member already has an opening credit | An earlier batch that has not been reversed credited them | Reverse that batch, or leave the member out of this file |
| A deduction says the credit's Xero note is still being raised | The grant's own credit note is queued for Xero | Approve once the note exists (the Xero operations list shows it) |
| A credit correction failed with "NOTE_CHANGED_IN_XERO" | The note was used, changed or voided in Xero after the deduction was approved | If one note is already corrected, follow [the steps for a part-corrected deduction](#when-only-some-of-the-notes-can-be-corrected). Otherwise **Cancel correction** if offered. Before you request another deduction, see [what changed in Xero](#when-cancelled-credit-has-nothing-behind-it-in-xero): for a voided note, deduct all the credit still left on it in the app, not only what was given back |
| A credit correction failed with "NOTE_MIXED_LINES" | The note has lines with different accounts or tax rates, so the app cannot bill it back | **Cancel** it and correct the note in Xero by hand |
| **Cancel** says Xero already holds part of the correction | The correction of a note still shown as not corrected (an invoice, or the voided note) reached Xero | **Retry**; it finds the correction and finishes it once, and a voided note always finishes this way. If the retry can never finish and the correction is an invoice, void that invoice in Xero, then **Cancel** |
| **Cancel** says the correction may already have changed Xero | The last run wrote to Xero: it corrected one note before it failed on the next, or a reply was lost | **Retry** it once. If it fails again with "NOTE_CHANGED_IN_XERO", cancel then works: follow [the steps for a part-corrected deduction](#when-only-some-of-the-notes-can-be-corrected). After a timeout or lost reply, retry until it finishes |
| **Cancel** gives the credit back and says some of it has nothing behind it in Xero | When Xero was checked, the note was voided, or was for less than the app's credit from it | Follow [the steps for credit with nothing behind it](#when-cancelled-credit-has-nothing-behind-it-in-xero) before the member spends it |
| **Cancel** says Xero could not be checked just now | Xero was unreachable, busy or disconnected | Nothing was changed. Cancel again shortly |
| **Cancel** says the correction is running, or ran while it was being checked | The queue picked the correction up at the same moment | Reload the member, then **Retry** or **Cancel** |
| **Reverse batch** is refused | A member has spent part of their opening credit, or had credit deducted since it posted | Correct that member with a credit adjustment instead |

## Related links

- Back to the [documentation hub](../README.md).
- Feature hub: [Finance dashboard](../finance-dashboard/README.md).
- Sibling guides: [Payments](payments.md), [Subscriptions](subscriptions.md),
  [Cancellation Requests](membership-cancellations.md), [Members](members.md),
  [Moving in from your old system](moving-in.md).
- Reference: the
  [refund and credit lifecycle](../STATE_MACHINES.md#refund-and-credit-lifecycle),
  the [refund policy](../CANCELLATIONS.md#refund-policy) and
  [GST treatment](../CANCELLATIONS.md#gst-treatment) in `CANCELLATIONS.md`, and
  the [payment and settlement invariants](../invariants/payment-and-settlement.md).

# Subscriptions

Audience: Operator

## What it is

Where you track and drive **annual membership-fee billing** — see each member's
subscription status per season, preview and confirm the annual billing batch,
reconcile paid status from Xero, and mark a member paid manually for cash/cheque
payments. Find it at **Admin → Finance → Subscriptions** (`/admin/finance/subscriptions`).

Subscriptions is a **finance** permission area: finance view to read status and
previews, finance **edit** to change settings, confirm billing, retry Xero
delivery, or mark a member paid. All amounts are integer cents; the season year
runs April–March by default (it follows the financial year-end month, which is
configurable — see [Subscription lockout](subscription-lockout.md)).

## When you'd use it

- It is time to invoice the year's annual membership fees.
- You are chasing unpaid or overdue subscriptions, or reconciling paid status from
  Xero.
- A member paid by cash or cheque (no Xero invoice) and you need to mark them paid.
- You are switching the club between family and individual billing.

## Step-by-step

### Review subscription status

1. Go to **Admin → Finance → Subscriptions**. Summary cards show Total, Paid,
   Unpaid, Overdue, and Not Required; filter by **Season Year**, **Status**, **Age
   Group**, and **Xero Contact Group**. **Reset** restores the list filters, sort,
   and page while keeping the selected **Season Year** as the billing context.

   ![Subscriptions page: the season/status filters, summary cards, and the members table with subscription status and Xero invoice columns](../images/admin/admin-subscriptions.png)

2. Each row shows the member, **Access**, age group, Xero contact group, status,
   Xero invoice link, and paid date. Access uses the same four account-readiness
   states as Members: **No login** (neutral), **Not invited** (warning),
   **Invited** (information), and **Can log in** (success). It does not describe
   the member's role. Xero group colours are categorical only; stable group
   identity assigns `cat1` through `cat6` and intentionally reuses a colour when
   needed, so names — not colour — remain the identity. Filtering, row order,
   and whether a page loaded the cached catalog do not change that assignment.

   A subscription viewer who also has membership view can use the member name
   to open the read-only member detail page. A finance-only viewer sees the same
   name as plain text: the page does not advertise a membership route they
   cannot open. Only **linked** members are checked in Xero — unlinked members
   stay *Not Invoiced* until a Xero contact is linked or created.

> **Who shows as *Not Required*.** A member's **membership type** — not their
> login role — decides whether they owe a subscription. A member shows *Not
> Required* only when their season membership type opts out (Life, School,
> Non-Member, and the operational Admin/Lodge accounts), or their age group is
> not subscription-liable. An administrator who is also an ordinary fee-paying
> member (a normal membership type) shows their real Paid / Unpaid status here,
> on their profile, in the members list, and in the CSV export — all of which
> read the same rule. To exempt someone from subscriptions, change their
> membership type; changing only their admin permission does not.
>
> **Assignment changes reconcile the current-season row.** When you assign a
> REQUIRED-type season membership to a member who previously showed *Not Required*
> (for example an operational Admin/Lodge account being made a paying member),
> their current-season subscription row is re-derived on save from *Not Required*
> to *Not Invoiced*, so the members list, member detail, and subscription history
> immediately agree with the booking gate. Rows that carry a real Xero invoice, a
> charge/family coverage, or a manual mark-paid are never changed.
>
> The reconcile runs in the REQUIRED direction only: if you later reassign that
> member back to a Not Required type before any invoice exists, the row keeps
> showing *Not Invoiced* in the raw subscription history until the next Xero
> membership sync re-derives it. All status badges, list filters, exports, and
> the booking gate derive from the membership type and stay correct throughout —
> the stale value is visible only in the history ledger and can never cause a
> charge.
>
> **Before deploying #2149:** because membership type (not login role) now decides
> liability, audit for any operational-role accounts (Admin/Lodge) that hold a
> REQUIRED-type season assignment. The next Xero membership sync will begin
> reflecting their real subscription (Paid/Unpaid/Not Invoiced) state — this is
> intended, but worth a pre-deploy check so no operational account is unexpectedly
> invoiced. Give any such account a NOT_REQUIRED membership type (or remove the
> assignment) if it should stay exempt.

### Refresh paid status from Xero

1. Click **Incremental Sync** for the normal low-cost refresh, or **Repair Stale
   Linked Members** for a broader backfill of linked members that may be stuck.
   The first refresh of the day for a season can take a minute or two longer: it also
   reads, one at a time, the invoices that may cover each
   [voided bill](#run-the-annual-billing-batch). Keep the page open until it answers. For
   a past season nothing else makes that check, so run it with that **Season Year** chosen.

   Nothing in the app cuts the page's refresh short. If your club runs another proxy in
   front of the site, that proxy may, and the page then says **Sync failed**. An AI app
   stops waiting after 25 seconds and says it is not known whether this was done. Either
   way the refresh carries on. Wait a few minutes and reload the page before you run it again.

### If the club does not use Xero

Subscription invoices are raised and emailed through Xero. While the **Xero
integration** module is off (see [Modules](modules.md)), you can still bill
members, in the app only:

- The billing panel says **Confirming bills in the app only**, and the
  button reads **Confirm in the app only**. No Xero invoice is made or emailed for
  these charges, now or if you switch Xero on later. To send Xero invoices
  instead, switch Xero on before you confirm.
- The app emails nobody. Tell each member what they owe.
- When a member pays, use **Mark as paid (manual)** on their row. For a family
  charge, mark every member it covers: the payment is recorded once the last of
  them is marked. Until then the charge reads **owed, some members marked paid**.
  A member who is exempt, or has paid on an invoice of their own, does not need
  marking.
- If you mark a member paid again after their charge was closed as already paid,
  and they have not been billed again, the payment is recorded and shown as held
  for them, as it was before you unmarked it.
- Approving a membership application bills the new member's subscription in the
  app only and records any joining fee as owed. The approval warns you, so you can
  tell the member. The app cannot record a joining fee's payment yet.
- If a member's cancellation is approved while their app-only charge for the current
  season is unpaid, the charge is let off, but only when they are the last member it covers and nobody on
  it is marked paid. It then reads **let off**.
- **An age-group top-up is not billed while Xero is off.** A member who moves to a
  dearer age group part-way through the season owes the difference, but the app
  does not charge it, and has no way to record its payment. The preview goes on
  showing it, so tell the member yourself if you want to collect it. Age-group
  credits are not raised either. Confirming with Xero on raises both. A credit
  against an app-only charge also waits until that charge is marked paid.
- If a member is marked paid, or invoiced, while a batch is being confirmed, the
  confirm refuses with **Billing preview changed** and saves nothing. Refresh and
  confirm again. A mark that lands on a charge confirmed a moment earlier is
  refused the same way: refresh and mark again.
- An app-only charge cannot be withdrawn in the app, so check the preview first.
- If charges were queued before Xero was switched off, the panel says how many
  are **waiting for Xero**. They are raised (if not already) and emailed
  automatically when Xero is switched back on. If Xero is switched off while a
  batch is being confirmed, the batch's charges are still created and the
  confirm says they are waiting for Xero. Before switching it on, mark every member who has already
  paid: a charge not yet invoiced in Xero is then held as **Conflict** for you
  to close, instead of being invoiced.

### Run the annual billing batch

If the club chose **Their age today**, run the preview again after a birthday.
A newly liable member gets a part-season invoice; a member moving between
paying tiers gets a top-up or credit for the difference. The birthday month
counts in full. Review the **Age-group adjustments** before confirming, even
if there are no annual charges. For a shared invoice, follow the preview's
instruction to settle the change in Xero rather than billing the family twice.

A member gets one age-group adjustment a season, for no more months than their
season invoice billed. If a date of birth or join date is corrected after an
adjustment was raised, the preview names the earlier one and raises no second:
settle the difference in Xero. Approving a membership application fills in
**Joined Date** with the approval day, where it is empty, so a member approved
after their birthday is billed from joining. For a member added some other way
on or after their birthday with no Joined Date, the preview warns that the
age-group change is counted from the birthday: fill in their Joined Date and
preview again if they joined later.

A rejoining member keeps their old Joined Date. For a member who was not billed
at the start of the season and has no Joined Date in it, the preview counts the
day they were first assigned a membership type for the season, or the day their
application was approved if that was earlier, as the day they joined, when that
is after the birthday. A member with either before their birthday is billed
from the birthday. If they have neither and their Joined Date is before the
season, the preview bills from the birthday and warns: set their Joined Date to
the day they rejoined if that was later. Looking a member up in Xero never
changes the day the preview counts from. One case is left: if a Xero check
looked a returning member up before their application was approved, the
approval treats them as already covered for the season and records no approval
day, so they are billed from the birthday. Set their Joined Date to the day
they rejoined. If their record predates the birthday by more than a day and
has no Joined Date, the preview does not warn you about them.

When two Joined Dates differ, the merge uses the later one as the day the member
came back and asks you to check it, unless either record already shows a return
that day or later. The app keeps
an approval day or a merge's day apart from the Joined Date: changing the Joined
Date to another season, or clearing it, leaves that day in place and the preview
still counts from it, with no warning. Only a Joined Date in the season being
billed is used instead. So correct a wrong Joined Date before you merge.

Later previews recognise the invoice they were
sent and ask for nothing more. If what it was worked out from is changed
afterwards, such as the date of birth, join date, membership type or fees, the
preview may ask you to settle the change in Xero.

A credit comes off the member's season invoice in Xero, once that invoice is
raised, for as much as the invoice still owes; any rest becomes credit on the
member's account. Once the invoice is paid, the whole credit goes to their
account. A credit is only ever set against the season invoice it was worked
out from. While that invoice is voided, deleted or still a draft in Xero, the
credit waits for it to be raised again, since nothing was paid. If the season
was billed again on a new invoice, or ends with none, the credit is not
applied: it shows as failed under **Xero Operations** for Finance to settle in
Xero, and the billing preview names it too. Once the app has chosen the
invoice and how much goes on it, it keeps to that, so a member is never
credited twice. If the invoice is paid or voided after that choice but before
the credit note is applied, the credit shows as failed under **Xero
Operations** (see [Xero](xero.md)). Find its credit note in Xero by the
reference starting `MEMSUB-AGEUP-` and settle the credit there. Age-up credit
notes post to the **Age-up Credits** account mapping, or to Subscription
Income until the club sets one.

1. In **Annual Membership Fee billing**, set the **Decision date** and click
   **Refresh preview**. Confirm the **Invoice due days** (default 30) and the
   **Family billing mode** if needed.
2. Review the preview total, charges, and any exceptions, then click **Confirm and
   queue annual batch**. Confirmation **freezes** the fee, proration, recipient,
   family coverage, due days, and amount before Xero work is queued — it creates
   durable invoice work and cannot be undone by later fee or family changes.
   A member without a season assignment uses their role's stored default
   membership type, even if an officer archived that type. Archiving stops new
   assignments; it does not erase an existing member's annual fee. The preview
   uses the type's saved subscription rule and an effective annual fee. If the
   type is missing, or a required fee is missing, the preview shows an exception
   instead of inventing a charge. Review archived-type charges before confirming.
3. In the **Durable charge queue**, use **Retry** on any charge that failed,
   conflicted, or is still queued. A charge billed in the app only has no
   **Retry**, because it never gets a Xero invoice. A charge that conflicted because its members
   had **already paid** (for example, marked paid for cash) never invoices on
   Retry: use **Close: already paid** on it instead (see
   [Troubleshooting](#troubleshooting)).

**Members are never double-billed.** The preview skips any member whose season
subscription is already **paid** *or* already carries a **live Xero invoice**
(status Unpaid, Overdue, or Paid — including invoices raised by the older Xero
sync path that pre-date the durable charge queue). A manually marked-paid member
(cash, no Xero invoice) is skipped too. Skipped members with a live invoice are
listed — with their invoice number — under the collapsed **Already invoiced**
panel below the preview, so you can see exactly who was suppressed and why, and
they are never included in a confirmed batch.

**Which invoices stop a second family charge?** When
a family is invoiced once for a **per-family** fee, the preview suppresses a
second family charge if a family member already holds a live season invoice or an
active per-family coverage claim. That suppression is deliberately narrow: it
applies **only when the member holding the invoice is themselves billed
per-family**. If one member of the family is billed **per-member** (their own
personal subscription invoice) while the rest are billed per-family, that
personal invoice **no longer blocks the family fee** — the family is still billed
once for the per-family members, and the per-member member stays skipped for their
own invoice. A suppressed family is shown, with the covering member and invoice
number, under the collapsed **Already invoiced** panel.

**Only a proven per-member basis lifts suppression.** The family is billed only
when the invoice-holder's own basis resolves to **per-member** — the one case
where their live invoice can be a personal invoice. Any other holder keeps the
family **suppressed** (never silently re-billed): a *no-invoice* fee basis, or a
basis that cannot be resolved at all — their type is *not required* (for example
a Life Member holding the legacy family invoice), no type resolves, or there is
no fee row for their type. Unresolvable cases are tagged **Unresolved basis** in
the **Already invoiced** panel. To re-bill such a family, either fix the holder's membership type/fee so a
real basis resolves, or void the stale invoice in Xero (which releases the block
and re-bills the group as one entry).

Under **Their age today**, a child may get a personal invoice for the rest of
the season. If their previous age group now has a per-family fee, the preview
still holds the family back. If that group has no fee, the preview recognises
the child's own part-season invoice while the new fee is per member. Any other
invoice linked to the child then holds the family back as **Unresolved basis**.
If the previous group has a per-member fee, the preview treats any invoice
linked to the child as their own. Use the override below if it covered the family.

An archived stored role-default type can establish the invoice-holder's basis
when its effective fee is per-member. A missing type or fee still leaves the
family suppressed.

**Mark a family as already invoiced (operator override).** Sometimes an older,
ambiguous invoice already covered a whole family, but it sits on a member whose
current billing basis is per-member — so the automatic suppression above will not
recognise it and the family would be billed again. On a per-family charge in the
preview, use **Mark family as already invoiced** (finance edit) to record that
the family is already covered for the season, with an optional note (for example
the covering invoice number). A marked family is suppressed from billing — shown
in the **Already invoiced** panel with an **Operator marked** indicator — until
you **Unmark** it there, which restores it to the next billing run. Marking keeps
an audit row even after you unmark. Use it only when you know a real invoice
covers the family; to re-bill, unmark it.

**If an invoice arrives during confirmation.** Just before billing each family,
the run checks again for a marker and for invoices that would keep the family
out of the preview. If it finds either, nobody is billed and you need a fresh
preview. A marker or invoice saved after its own check can still arrive too
late to stop the charge. Check what each invoice covers before voiding anything
in Xero. Two invoices are not necessarily duplicates: a relative may owe a
personal fee as well as the family owing its fee. Void only a confirmed duplicate
of the same family fee for the same season.

**Voided/deleted invoices re-open billing.** If you **void or delete** a
member's subscription invoice in Xero, the next paid-status refresh clears the
local invoice link, marks the underlying durable charge **Voided** (kept for
audit, never retried), and releases its coverage so the member becomes
**re-billable**. A fresh preview then lists them again, and confirming produces a
**new** charge and invoice. A voided invoice no longer counts as an outstanding
"Unpaid" subscription, so it also stops [locking the member out of
bookings](subscription-lockout.md) — void an invoice only when you intend to
re-bill or clear the obligation. The app's money ledger still records the voided
amount as owed until a new bill replaces it, or until it sees that another invoice
covers the member.

**When a voided duplicate stops being owed.** Sam is on the family's $300 invoice,
and a $115 one was raised for him by mistake. You void the $115 in Xero. The app
stops recording it as owed once it can read, in Xero, another approved or paid
subscription invoice for the season on **Sam's own Xero contact**. If that invoice
is later voided, credited in full or marked **Not a subscription for this season**,
the $115 is owed again. The app checks when Xero reports a change, and at the first
refresh of each day.

Xero shows an invoice credited in full, or one for $0, as paid. Once the app has voided
a bill of Sam's for the season, it does not count such an invoice raised by hand: at
his next paid-status check he reads as not invoiced, and can be billed again.

If you then raise Sam's subscription again by hand, put it on your usual subscription
account. The app looks for a fee's own code only where **Item code matching** is set to
**Use membership fee item codes**, which is not the default (see
[Subscription lockout](subscription-lockout.md)). Even then, beside an invoice credited
in full, one that carries only that code counts as his only if the voided bill was known
by nothing more, because a hut fee can share that code. Otherwise he reads as not
invoiced even after paying the new one. The billing preview then
[points the invoice out](#when-the-preview-points-out-another-invoice): use
**Mark as paid (manual)**, and do not bill him again. An invoice known only by the fee's
code also never clears the voided bill from the money ledger, even where Sam reads as
paid.

**Not a subscription for this season** is offered only for a second invoice, not for
the one Sam's own row is on. If that one is wrong, correct it in Xero. If it is
somebody else's, change its contact there to that person. If it should not exist,
void it, removing any payment first. The $115 is then owed again, and Sam can be
billed.

**If you changed the contact and Sam still can't be billed**, Xero did not tell the app.
The $115 comes back at the next daily check, but Sam's row stays on the other invoice.

1. Go to **Admin → Finance → Xero Sync**, open **Contact Sync**, and under **Targeted
   force sync** choose **Membership status** and Sam. This works for the current season.
   For a past season, open **Inbound Events** there instead, set **Category** to
   **INVOICE** and press **Replay** on any event for that invoice (if none is listed,
   change the invoice's reference in Xero, and the event Xero then sends does the same).
2. Press **Refresh preview** here. If Sam is still under **Already invoiced** with that
   invoice, choose **Not a subscription for this season** beside it.

- **A family bill needs everyone covered.** If you void a $300 bill for Sam and Ann
  and only Sam has another invoice, the whole $300 stays owed. The next daily check
  tells you once in **Xero → Operations**, if Ann is still a member. To settle it,
  raise Ann an invoice in Xero, on her own Xero contact, dated in the season, with the
  subscription account. That contact must be linked to Ann in the app (see
  [Members](members.md)). If it is not, the app cannot see her invoice, and the $300
  stays owed with no reason shown. Once it can, it clears the $300 and closes the task. With a
  per-family fee this is the only way: Sam's invoice holds the whole family back, so
  **Refresh preview** offers nothing. With a per-member fee you can bill Ann here
  instead, and that bill replaces the $300. The daily check also closes the task if Ann
  is marked paid by hand or leaves, or if Sam's own invoice is voided, and opens it again
  if it is needed.
- **Give an invoice you raise by hand a new reference.** One copied in Xero from an
  invoice the app raised keeps the app's reference (it starts `MEMSUB-`), so the app
  takes it for its own and not as cover.
- **An invoice on a parent's contact does not prove Sam is covered.** The app cannot
  tell who a hand-made invoice is for, so his $115 stays recorded as owed. **Mark
  family as already invoiced** does not change that. Check who the invoice covers. If
  it covers Sam, do not collect the $115, and do not bill him again just to clear
  it. If it does not, bill him: the new bill replaces the old debt.
- **A bill with a payment on it is never cleared this way**, nor one marked paid by
  hand or billed in the app only.
- **Changing Sam's Xero contact brings the $115 back**, because the other invoice is
  no longer on his contact. Cancelling his membership does not.
- **While the release that brought this in is being deployed, a season can be owed twice.**
  If the old version bills Sam again in those minutes, after his $115 was cleared and came
  back, the app may show $230 owed. Collect only the newer bill, and give the older charge
  to a developer.

**Age-tier-exempt members are not billed and raise no exception.** When a
membership type charges *by age tier* and a member's age tier does not require a
paid subscription (for example a Child or Infant tier), that member has no annual
fee by design. The preview lists them — with their age tier — under the collapsed
**Exempt** panel below the preview, and they never raise a "no effective annual
fee" (`MISSING_FEE_SCHEDULE`) exception. Confirming the batch records a
**Not required** subscription for them for the season, so their booking status
stays consistent, but creates no charge and no Xero work. A per-family fee is
unaffected: a family that contains an exempt child is still billed once, so the
child stays in the family's coverage rather than the Exempt panel.

**Refreshing the preview clears stale exceptions.** Exceptions are stored so they
persist between visits. Once you have fixed what caused one (for example added the
missing fee, or linked the Xero account), press **Refresh preview** as a
finance-edit admin: the fresh preview auto-resolves any stored exception it no
longer regenerates — including club-level ones such as a missing Xero account
mapping — and records that the resolution came from the refresh (not a confirm
run). Genuine, still-failing exceptions stay listed in their current wording.
A view-only finance user's Refresh only re-reads the preview and never changes
stored exceptions.

### When the preview points out another invoice

Under **Check before confirming**, the preview names a member it is about to bill who
has another invoice in Xero for the season that the app did not count as a
subscription. For example: "Sam Example has another invoice in Xero for this season
that the app did not count as a subscription: INV-0003 for $115.00, paid." It is only
a warning. Sam's charge stays in the preview, and confirming still bills him.

1. Look at the invoice in Xero.
2. If it was his subscription and is **paid**, use **Mark as paid (manual)** on his
   row. For a family's charge, mark everyone the charge covers, or the family is still
   billed.
3. If it is his subscription and is **not fully paid**, do not bill him again. Move it
   to your usual subscription account in Xero. Then press **Incremental Sync** on this
   page, which uses the season you have chosen.
4. Press **Refresh preview**. If the invoice was for something else, carry on.

The preview leaves out an invoice that is plainly for something else: one for a booking
in the app, one the app raised itself, one credited in full, and one whose every line
uses a hut-fee, joining-fee or promo code, or your own hut-fee account, and no code or
account a membership fee uses. A hut fee that shares a membership fee's code is still
pointed out. An invoice some of which a credit note took off reads "part credited": the
amount shown is the whole invoice, not what was paid.

**Members not checked yet.** The list comes from each member's last paid-status check,
not from Xero as the preview opens. A line above the charges says how many members
billed here have not been checked. Press **Repair Stale Linked Members**, then
**Refresh preview**. Do this at the start of each season, before the annual run. If the
page then reports an error, or the preview still counts members, run it again, the next
day if Xero's daily limit was reached. The app
looks for new and changed invoices in the background, for the current season only. To
see one at once, or for another season, choose the season, press **Incremental Sync**,
then **Refresh preview**.

**Members the app could not check.** A second line names members billed here whom the
repair cannot clear. Look at their invoices in Xero before you confirm. They are:

- **A member whose row still says Not Required** from before they owed a subscription.
- **A member with no row for the season whose bill was voided in Xero.** The app keeps
  what it finds on the row, and does not add one for a voided bill. They are not in the
  list on this page, so there is no **Mark as paid (manual)** for them. If another
  invoice of theirs is their subscription, do not bill them again: move it to your usual
  subscription account in Xero, press **Incremental Sync**, then **Refresh preview**.

A family's bill can cover a child who owes nothing under your club's rules. They are not
named here.

**What neither line covers.** Look in Xero yourself before you confirm for:

- **A family's payer the charge does not cover**, such as a parent who needs no
  subscription but receives the family's bill. The app does not look at the payer's own
  invoices, so a family invoice already paid on their contact is not pointed out.
- **A member merged from two records.** An invoice on the duplicate's Xero contact is
  not pointed out after the merge.
- **A member with no Xero contact**, who is never checked.

A member billed as you approve their application is billed without a preview.

### Mark a member paid manually

1. On a member's row (finance edit), **Mark as paid (manual)** records a payment
   made outside Xero (with an optional note) without creating an invoice. It is
   only offered when the member is unpaid and has no Xero invoice. **Mark as
   unpaid** reverses a manual payment.
2. The confirmation dialog asks the standard email question. **Mark paid and
   email member** sends the member a short receipt — the season, the amount, and
   the date you recorded it. **Mark paid without emailing** records exactly the
   same payment and tells nobody. The subscription is marked paid either way, and
   your choice is written to the audit log.
   The receipt shows an amount only when the club has one recorded for that
   member alone. A family fee is left off, because that figure is the whole
   family's bill and the other members may still owe theirs; so are a
   no-invoice fee and a season with no charge recorded at all.
   The confirmation banner tells you what actually happened: a receipt "is being
   emailed", or could **not** be sent (a placeholder or suppressed address). The
   payment is recorded either way — a failed email never undoes it.
3. The note is for the club's records only (for example "cash", "cheque #123").
   The member never sees it.
4. Reversing a manual payment never emails the member — there is no
   "your payment was un-recorded" notice.

## Settings reference

| Control | What it does | Default | Notes / constraints |
| --- | --- | --- | --- |
| Season Year / Status / Age Group / Xero Contact Group | Filter the member list | current season / all | A season runs from the month after the financial year-end — April–March by default |
| Reset | Restore list filters, sort, and page | all / default sort / page 1 | Keeps the selected Season Year; disabled at defaults |
| Incremental Sync | Low-cost Xero paid-status refresh | — | Only checks linked members |
| Repair Stale Linked Members | Broader backfill for stuck linked members, and those not yet checked for other invoices | — | Slower; linked members only |
| Decision date | The date the billing preview is computed for | today | NZ date-only |
| Invoice due days | Days until an annual invoice is due | 30 | Integer 1–365 |
| Family billing mode | Bill families via a billing member, or bill members individually | via billing member | Per-family fee schedules require billing-member mode |
| Confirm and queue annual batch | Snapshot the previewed charges and queue Xero work | — | Freezes fee/recipient/amount; cannot be undone by later changes. Reads **Confirm in the app only** while Xero is off, and then queues no Xero work |
| Retry (charge) | Re-attempt a failed/queued charge | — | Idempotent per charge |
| Close: already paid (charge) | Close a charge that conflicted because every member it covers has already paid | — | Finance edit; reason required and audited; only while every covered member is still paid and no invoice attempt for it is queued or running; raises no Xero invoice; a repeat does nothing. On a charge billed since this was added, cash you marked paid is then shown as **held** for the member: it is not refunded and is not credit they can spend |
| Mark as paid (manual) / unpaid | Record/reverse a non-Xero payment | — | Only when unpaid with no Xero invoice; never calls Xero |
| Email the member on mark-paid | Sends the member a payment receipt | no default — you must choose | Paid only; the choice is audited. Reversals never email |
| Mark family as already invoiced / Unmark | Suppress/restore a per-family charge you know is already covered | — | Finance edit; idempotent; keeps an audit row on unmark |

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| The billing panel and Actions column are read-only | Your finance role is view-only | Ask a finance-edit admin |
| **Subscriptions could not be loaded** in place of the counts | The list could not be read: an outage or a dropped connection | Press **Try again**. If it keeps failing, tell your club administrator. The counts are hidden on purpose: zero Unpaid would not be a real answer |
| A member stays "Not Invoiced" | They have no Xero contact link. Or the charge was billed in the app only, which leaves the row **Not Invoiced** until it is marked paid | Link or create a Xero contact in [Members](members.md), then run a refresh. For an app-only charge nothing is wrong: the charge queue shows **In the app: owed** |
| A charge stays **Queued** with no Xero invoice number long after it was confirmed | A fault before this release (#3971) stopped the invoice being raised. This page shows no error for it; the reason, "Membership subscription charge not found: [REDACTED]", is on the charge's **Failed** operation in **Xero → Operations** | Press **Retry in background** on that operation (see the [Xero Sync guide](xero.md#troubleshooting)), or press **Retry** on the charge here. Use one or the other: either raises the one invoice |
| The button reads **Confirm in the app only**, and **Retry** is greyed out | The Xero integration module is off, so there is no Xero invoice to raise | Confirm if you want to bill in the app only, or switch Xero on in [Modules](modules.md) first ([without Xero](#if-the-club-does-not-use-xero)) |
| An approval warns that the new subscription charge is billed in the app only | The Xero integration module is off | Tell the member what they owe, and use **Mark as paid (manual)** on their row when they pay |
| A charge reads **In the app: owed** and has no **Retry** after Xero is switched on | It was confirmed while Xero was off, so it is never invoiced in Xero | Collect it outside Xero and mark it paid by hand |
| A closed charge says money is **held** for the member | The payment you marked paid on it was recorded before the charge was closed, and a closed charge asks for nothing | Nothing is wrong. If it was marked by mistake, use **Mark as unpaid** on the subscription |
| A sync fails | Xero is disconnected or errored | Check the Xero connection in the [Xero Sync guide](xero.md) |
| A charge stays **Conflict** saying the covered subscription is already paid, and **Retry** doesn't clear it | The members it covers were marked paid (usually cash) after the charge was queued, so it correctly raised no Xero invoice | If they really have paid, press **Close: already paid** on the charge and give a reason; it shows **Not required**, marked as closed, and no longer offers Retry. If a payment was recorded by mistake, reverse it first (**Mark as unpaid** on the subscription, or void it in Xero) and then **Retry** to invoice. If only some of the members have paid, the charge says so and **Close: already paid** isn't offered: record the remaining payments and then close it, or reverse **every** payment recorded for it and then Retry (Retry alone conflicts again while anyone on it is paid). If a payment is reversed after the close, that member is billed again in the next preview, on a new charge. On a per-family charge the whole family fee is billed again, and if only some members' payments were reversed the preview shows a **Check before confirming** warning first. If the family has two closed charges, only the newest one counts. Until a payment is reversed, a closed family stays billed: a member who joins later is not invoiced for it. Exempt (**Not required**) members count as paid for the close, and since they paid nothing there is nothing of theirs to reverse: changing an exempt member's membership type later doesn't bill the family again, and asks you to decide instead (below). Approving a membership application never confirms through the warning: that family is left uninvoiced and the warning stays under the exceptions for Finance to check and confirm. The close is refused while an invoice attempt for the charge is still queued or running in **Xero → Operations**: wait for it to finish, then close |
| A closed charge shows "This charge was closed as already paid while Xero invoice … was being raised for it" | An invoice attempt was already in Xero when the charge was closed. That invoice was not emailed and is not recorded against any member here | Void it in Xero promptly: until then the membership sync may attach it to the recipient's subscription. The charge stays closed, and the note stays on it as the record; once the invoice is voided there is nothing more to do |
| **Needs your decision** shows a member of a family whose charge was closed as already paid | The member was exempt (**Not required**) when the family's charge was closed and now needs a subscription, or their payment under an older closed charge was reversed while the family's newer closed charge still stands, or the family is held back by another member's own Xero invoice, family charge or an operator's already-invoiced marker while they owe — reversed, or exempt at the close and now owing; the exception names what holds it. The family is not billed again for them: with two closed charges, the newest one decides (the owner's rule). A member the closed charge covered who is still exempt — for example a child whose age tier needs no subscription — has nothing to decide and isn't listed | Decide how to bill them. If the family fee already covers everyone in the family, use **Mark as paid**. Otherwise invoice just the difference in Xero by hand: link or create the member's Xero contact first, so the sync can link the invoice, then raise it to that contact with the club's subscription account. If a paid member's payment is later reversed, that invoice doesn't stop the family being billed again, but the preview warns you first (**Check before confirming**) that the member already holds it, so you can check it in Xero before confirming the full family fee. A parent's own family invoice, raised by hand, still holds the family back when they were paid at the newest close. The exception stays open, and is counted under **Needs your decision**, until the member is paid or holds that invoice; the next run or refresh then resolves it |
| A member who joined a family after its charge was closed as already paid is listed as **already billed** | A closed family charge keeps the family billed until a paid member's payment is reversed, so a later joiner is not invoiced for the family fee | Finance decides how to bill this member |
| Straight after a member paid through a Xero invoice is moved to an exempt membership type and back, the preview offers their closed family for billing again | Moving them to the exempt type clears their invoice link, and moving them back reads **Not invoiced** until the paid-status refresh links that still-paid invoice again. In that window the preview reads their payment as reversed | Run **Incremental Sync** (or wait for the daily refresh) and refresh the preview before confirming |
| **Mark as paid (manual)** isn't offered | The row already has a Xero invoice, is already paid, or is not required | Record the payment against the invoice in Xero instead |
| **Confirm and queue annual batch** says "Billing configuration changed after preview." or "Billing preview changed; refresh and confirm the current preview." | Something the bill depends on changed after the preview was drawn up, such as a fee, a member's family, or a payment or Xero invoice recorded for one of the members, or for a relative in a family being billed, at that moment. Nobody was billed | Press **Refresh preview**, check it, and confirm again |
| A member is missing from the preview | They are already paid, or already hold a live Xero invoice for the season | Check the collapsed **Already invoiced** panel; record payment against the existing invoice in Xero, or void it there to re-bill |
| **Xero → Operations** says "A voided family subscription bill is still owed" | Another invoice covers only some of the members the voided bill was for | Check in Xero who the other invoice is for. If it leaves someone out, raise that member an invoice in Xero, on their own Xero contact, linked to them in the app, with the subscription account and a new reference: the app then clears the old debt and closes the task. With a per-member fee you can bill them here instead. If it covers everyone, do not collect the old amount, and choose **Resolve (fixed in Xero)** |
| The subscription check still lists a voided duplicate as owed (`VOIDED_DEBT_STANDS`) | The app has not found another invoice on the member's own Xero contact that it can read as this season's subscription. The member may have no Xero contact linked in the app | Link the contact in [Members](members.md) if it is missing. Then see [when a voided duplicate stops being owed](#run-the-annual-billing-batch) |
| A voided-invoice member still won't re-bill | The paid-status refresh has not run since you voided the invoice in Xero | Run **Incremental Sync** (or the daily refresh), then refresh the preview — the member reappears with a new charge |
| A per-family fee raised an exception | The club bills individually but the schedule is per-family | Re-base the schedule to per-member/no-invoice in [Fees](fees.md), or switch the family billing mode here |
| A mixed-basis family is billed again after a member's personal invoice | The personal invoice is a **per-member** charge, so it does not cover the family fee | Expected; if a real invoice already covered the whole family, use **Mark family as already invoiced** on that preview entry |
| **Xero → Operations** says "This member has two live subscription invoices in Xero for one season" | The app found another invoice, often a family bill, before saving the member’s own. It still emails the new invoice. The other invoice prevents a replacement if you void the new one | Check both in Xero. Only void the second if the first covers everyone on it. If the second holds a payment, credit it and refund the money instead. If both are right, leave them. If the family is already covered but the preview offers its fee, use **Mark family as already invoiced**. Then choose **Resolve (fixed in Xero)**. This closes the task, not the hold |
| **Already invoiced** shows an unrelated invoice or one credited in full | A fee code may match more than one kind of invoice. The app skips known joining fees, but a manual invoice can still match | Check the invoice and contact in Xero. Correct a wrong contact on the member, without voiding anyone else’s bill. Changing the contact does not release the hold. If the other invoice belongs to someone else or does not cover this season, a finance editor can choose **Not a subscription for this season** beside its number and confirm. This logs the decision for that member and season without changing Xero. It cannot be undone: after a wrong press, **Mark family as already invoiced** holds the family again, but not a member billed on their own, who is billed again if that invoice is voided later. Check the refreshed preview before billing |
| A family you marked still shows in the preview | The marker was released, or you marked a different season | Check the **Already invoiced** panel for the **Operator marked** indicator; re-mark for the correct season if needed |
| A child/infant member is missing from the preview | Their age tier does not require a subscription | Expected — check the collapsed **Exempt** panel; confirming records a Not-required season row, no invoice |
| A `MISSING_FEE_SCHEDULE` (or other) exception won't clear after you fixed it | The stored exception only clears on an edit-gated preview refresh | As a finance-edit admin, press **Refresh preview**; the fresh preview auto-resolves any exception it no longer regenerates |

## Related links

- Back to the [documentation hub](../README.md).
- Feature hub: [Finance dashboard](../finance-dashboard/README.md), and the
  [Xero subsystem](../xero/ARCHITECTURE.md).
- Sibling guides: [Fees](fees.md), [Members](members.md),
  [Subscription Lockout](subscription-lockout.md), [Xero Sync](xero.md),
  [Family Groups](family-groups.md).
- Reference: the
  [membership subscription charge lifecycle](../STATE_MACHINES.md#membership-subscription-charge-lifecycle)
  and
  [member subscription status transitions](../STATE_MACHINES.md#member-subscription-status-transitions),
  the [membership subscription billing](../../CONFIGURATION.md#membership-subscription-billing)
  and [manual mark-paid](../../CONFIGURATION.md#manual-mark-paid-clubs-that-do-not-use-xero-or-cash-payments)
  references, and the
  [subscription invoice workflow](../AUTHORITATIVE_FEES.md#subscription-invoice-workflow)
  in `AUTHORITATIVE_FEES.md`.

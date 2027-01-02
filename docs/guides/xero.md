# Xero Sync

Audience: Operator

## What it is

The dashboard for the club's operational **Xero** integration: monitor the
connection, run contact and membership syncs, work the outbound operations queue
and inbound webhook events, audit contact-group and link mismatches, and watch the
daily API budget. Day-one **account/item mappings and one-time import** live on a
separate **Xero Setup** page, and auto-grouping rules on the **Xero member
grouping** page. Find the dashboard at **Admin → Finance → Xero Sync**
(`/admin/finance/xero`).

Xero is a **finance** permission area: finance view to read, finance **edit** to
run syncs, retry operations, replay events, or change mappings and rules. Most
panels appear only once Xero is connected. Xero pushes and reconciliation are
idempotent — retrying the same work never double-charges.

A booking edit's credit note may appear in Xero before its bank refund has
been sent. It corrects the invoice, but the app records the refund only when
the treasurer marks the edit's refund task paid back. Dismissing that task
does not record a refund (#4315).

## When you'd use it

- You are connecting Xero for the first time, or reconnecting it.
- A booking invoice, payment, or subscription did not sync and you need to retry or
  investigate it.
- You want to import members from Xero contacts, repair link mismatches, or audit
  contact-group membership.
- You are preparing a club for its first real use and need every member to have
  a Xero customer before invoices start going out.
- A member has been erased here and you want to know whether they left a Xero
  customer behind.
- You are checking the daily Xero API budget or reconciliation health.

## Step-by-step

### Check the connection and health

1. Go to **Admin → Finance → Xero Sync**. The **Connection Status** panel shows
   whether Xero is connected (and the tenant/token), and the **Health Snapshot**
   summarises unlinked members, failed issues, pending operations, paid bookings
   missing invoices, group/link mismatches, credit used in Xero, and API budget.

   > **Missing invoices** lists a paid booking only when the club's own records
   > hold no invoice for it — no invoice id stamped on its payment and no active
   > primary-invoice link. That is the same test the booking's own page and the
   > invoice queue use (#3001, #3467), so a booking whose invoice operation
   > **Failed** *after* Xero had accepted the invoice is not listed: the accounts
   > already hold it, and raising it again from here would duplicate it. Such a
   > booking shows under **Failed** operations instead, and its own page says
   > what did and did not reach Xero. A booking whose records hold neither is
   > listed, and **Trigger All Missing** raises an invoice for it.

   > **Group mismatches** counts two kinds of entry (#5234). One *to re-sync*
   > is a member a grouping rule matches whose Xero contact sits in the wrong
   > managed group; the bulk re-sync on **Xero member grouping** repairs it.
   > One *to review by hand* is a member no rule matches (often an
   > organisation) whose contact still sits in a managed group. The re-sync
   > never touches those, so the panel names each one with the group it sits
   > in: remove the contact from that group in Xero, or add a grouping rule
   > that covers the member, then press the panel's **Refresh**, which
   > re-fetches both kinds from Xero. Stuck States counts both kinds and its
   > link opens the panel.

   > The whole Xero area (`/admin/finance/xero`, `/admin/finance/xero/*`, `/admin/finance/internet-banking`)
   > is gated by the **Xero integration** module (`src/config/feature-routes.ts`)
   > and returns *Not Found* when it is off. The demo seed leaves Xero disabled,
   > so no screenshots are captured for these pages; enable the module to see them.

2. Use **Connect Xero** / **Disconnect Xero** on the connection panel.
   Disconnecting stops invoicing, payment reconciliation, subscription paid-status
   detection, and finance syncs until you reconnect (your data inside Xero is not
   changed).

3. **Go to Xero** (top right of the page) opens Xero in a new tab so you can
   chase up whatever you just spotted. It sits in the page header, so it is
   there whichever sections you have expanded. When
   the club's Xero organisation is known, the link takes you straight into *that*
   organisation's dashboard — useful if your Xero login covers several
   organisations. If the app cannot read the organisation, or Xero is not
   connected here, the button still works: it becomes a plain Xero sign-in
   (labelled **Log in to Xero**) and Xero decides which organisation you land in.
   It is never disabled, because opening Xero is exactly what you want when the
   connection here is broken.

### Run syncs and work the queues

1. **Contact Sync** runs a broad link pass (**Sync Contacts from Xero**) or a
   **Targeted force sync** to repair a single member, invoice, or membership.
2. **Membership Status Refresh** checks Xero invoices for active members
   (**Incremental Refresh** or **Repair Backfill**) — this also runs as a daily
   cron, and only linked members are refreshed.
3. **Xero Operations** lists outbound sync attempts; retry active failures, reset
   stale running jobs, or mark an individual operation non-replayable / resolved.
   Each row shows its operation id in full, the id a message names. **Retry Active
   Failed** lists the operations it did not queue, each with its id and reason.
   The list leaves out failures that cannot be replayed, and a refusal made when a
   retry runs is shown only on that row.
   If a booking invoice says the card payment was not recorded and the invoice
   checks did not finish, choose **Retry in background**. The app checks the
   same invoice again, applies any outstanding credit and records the card
   amount, not the full bill. It does not charge the member again. If it
   says a request timed out, look at the invoice in Xero before you retry: the
   payment or credit may already be there.

   - **Only the card payment or only the credit is there:** choose **Retry in
     background**. It adds what is missing and records the one already there. It
     knows the app's card payment by its reference, not its amount.
   - **Neither is there:** choose **Retry in background**. It adds both.
   - **Both are there:** choose **Retry in background**. It adds nothing and
     closes the operation.
   - **You recorded the card payment yourself:** do not retry, as the app could
     record it again. Check the credit is on the invoice too, then mark the
     operation resolved.

   If the operation still says this after one Retry, read the error at the end of
   its message, fix that, then choose Retry once more. For a late card payment the
   club kept, Retry also checks for a refund note.

   An operation still **Running** after 15 minutes is stuck: nothing will finish
   it. Its row shows **Mark failed**. Give a reason, and it moves to **Failed**
   with an audit entry, keeping any earlier error so you can see what to fix.
   Fix the cause, then check Xero for the document before you press **Retry in
   background**: the stuck run may have created it, and the row cannot say. Until
   you settle the row, the app sends no other copy of that document by itself, and
   **Retry all** leaves it out (ALP-1270). Follow the steps on the row. **Reset
   stale running** does the same for every stuck operation at once.
   An extra invoice for a booking change is different: once its stuck run may
   have reached Xero, **Retry** on it is always refused. Check Xero, raise by hand
   only what is missing (and nothing while another operation for that change is
   queued, running or waiting), and once the change's full amount is billed, mark every
   failed operation for that change resolved.
   A stuck inbound `WEBHOOK_RECONCILE` operation needs none of this: **Replay** its
   event and that attempt takes the operation over. An event whose worker
   crashed is no longer left waiting: once it has been **Processing** for 15
   minutes the automatic worker resets it and processes it again, taking the
   operation over too. **Replay** does the same at once for an event already
   past those 15 minutes, and is refused while it is still being processed.
   An event that has stopped the server three times running is not retried by
   itself again: it stays **Processing**, an error is logged on each run, and
   only **Replay** retries it. Mark failed still works on the operation, and
   lets the automatic retry start counting again.
   Mark one **resolved** only after you have fixed it in Xero yourself: it is
   then treated as done and is never retried or recreated automatically,
   though the repair tool still lists it for information. You cannot resolve
   one while a retry of it is running, or an applied-credit allocation at all
   (retry those). If you later void a card refund's credit note in Xero, even
   one you resolved, the app does not make another: it lists the refund on
   [Stuck States](stuck-states.md#card-refunds-whose-xero-credit-note-was-voided)
   for an officer to answer (#6010). A credit note operation held back this way is marked
   **Waiting for an officer** here, with the reason and no Retry button:
   it has neither finished nor failed, and retrying it would change nothing.
   One already **Repaired** or **Superseded** keeps that label instead.
   Choosing **Failed** under **Status** also picks **Active only** under
   **Failure**, so a row that was repaired later, superseded or marked resolved
   stops crowding out the ones that still need you. A line above the list says
   how many are hidden; **Show them** (or **All failures** in the **Failure**
   selector) brings them back, and they stay as the audit trail. Only the view
   changes, never a row's status. A saved link that carries just the Failed
   status still shows every failed row (#4220).
   A failed operation (and the booking page's invoice warning) says **why** in
   plain English: what happened, what it means for the club, and **What to do**,
   including whether the app tries again by itself. Xero's own wording and the
   stored error code sit under **Show technical details**; quote those when you
   ask for help. When the reason is hidden for privacy, or is one the app does not
   recognise, the explanation says so instead of guessing (#4278).
   **Inbound Events** lists stored webhooks with a per-event **Replay**. Each
   queue has its own **Reset** for filters and page; it keeps the current section,
   the sibling queue's URL state, and unrelated URL context.

### Create or link a member's Xero contact

1. On a member's admin page (or the members-list editor), the **Xero** panel lets
   you **link** an existing Xero contact or **create** a new one.
2. **Creating a contact needs only a first name, last name, and email.** Email is
   required because Xero uses it for invoice delivery and contact matching;
   everything else — phone, date of birth, joined date, and both the postal and
   physical addresses — is optional. Xero's contact-create API itself requires
   only a unique contact name.
3. When optional profile fields are blank the panel shows a small note (e.g.
   *"Profile incomplete: postal address, joined date — missing details will
   simply be left off the Xero contact"*) and still lets you create the contact. Blank
   addresses and an all-blank phone are simply omitted from the payload rather
   than sent as empty blocks. Date of birth and joined date are never sent to
   Xero on create; the joined date round-trips only through Xero's *company
   number* field on the import/backfill path.
4. Before a brand-new contact is created the app checks for **similar existing
   Xero contacts** and asks you to confirm if any are found, so link an existing
   contact where one already exists.
   If you also ask for the joining fee invoice at an amount other than the one already
   recorded for the member, or the member has two joining fees after a merge, the app
   refuses before it creates anything. For a different amount, leave the amount blank
   to invoice the amount recorded. With two joining fees a blank amount is refused too:
   choose not to raise the joining fee invoice, and give a reason, to create the contact.
5. If Xero creates the contact, or the local link/import/unlink commits, but a later
   bookkeeping or subscription step fails, the page says exactly which part is
   already complete. **Do not repeat Create, Link, Unlink, or Import.** Check the
   reloaded member and follow the displayed **Member Status Repair Backfill** remedy
   when refresh or cleanup remains pending.
6. That recovery warning stays visible while the current view reloads and if the
   reload fails. On member detail, use **Try again** from the warning. The members
   list refreshes its current results automatically; Contact Sync and diagnostics
   direct you to reload the status or open the affected member before another
   Xero action.
7. Linking a member to the contact Xero already created is the remedy for the
   "contact created, link unconfirmed" case, and it now also **closes that
   operation**, so the member can be merged and deleted again straight away. If
   Xero turns out to hold a *different* contact for the member, the operation
   deliberately stays open — that is a duplicate for someone to look at — and the
   member's Xero panel says which operation is blocking their merge and deletion,
   and where to clear it.
7. If the app can prove only that a contact create is still running or awaiting
   recovery, it says exactly that and hides **Create in Xero** without claiming a
   contact was created. Resetting the stale operation does not make Create safe:
   reload the member, then explicitly resolve the operation only after checking
   Xero and the member's current link.
8. Profile/contact updates reserve the current member and Xero contact before
   sending anything. A failed member update retry is rebuilt from the member's
   current profile and link; it never replays the stored request if that member
   was deleted, merged, or unlinked.
9. Account deletion and Xero contact writes exclude one another. If either page
   asks you to reload and retry, check the member and deletion request first; do
   not repeat Create or Link while deletion or contact recovery remains pending.
   A deleted/anonymised member cannot be sent to or re-linked with Xero, and its
   former active contact ledger is retired with anonymisation.

### Create the missing Xero contacts in bulk

Use this when a club is starting out, or coming back after a spell where members
were added here but not in Xero, and nobody knows how many members have no Xero
customer. It lives in **Members with no Xero contact** on the Xero Sync page and
it works in two halves: a dry run that only reads, then a confirmation that
creates a small batch at a time.

1. Run **Contact Sync** first. Until Xero's contacts have been pulled in at
   least once, the dry run cannot tell who already has a contact — it says so
   and refuses to answer rather than showing you counts that would send you
   towards duplicates.
2. Open **Members with no Xero contact** and press **Run the dry run**. Nothing
   is written here and nothing is sent to Xero. You get counts and three lists.
3. **Ready to create or link** is what the confirmation will act on. A row
   marked as matching an existing Xero contact will be *linked* to it, not given
   a second one; a row with no match is still searched for in Xero live before
   anything is created, because a missing link here is not proof that Xero has
   no contact.
4. **Needs a decision** is the list worth your time. Nothing is done for these,
   because each one has more than one defensible answer: two members sharing an
   email address, an address that belongs to a school's own Xero customer,
   several Xero contacts on one address, or a contact under a different name.
   Fix the underlying record — give a dependant their own address, link a
   contact by hand from the member's Xero panel, tidy duplicates in Xero — and
   the member moves into the first list on the next dry run.
5. **Not eligible** is informational: school records, anonymised accounts,
   walk-in placeholders with no real address, and members missing a first name,
   last name or email.
6. Press **Create the next N**. You will be asked to confirm, and the
   confirmation states exactly what is about to happen — how many brand-new Xero
   contacts will be created and how many members will be linked to contacts Xero
   already has. The batch size is chosen for you from what each member costs in
   Xero API calls, so it is smaller on a club that uses contact groups.
7. One member failing does not stop the batch. For **almost every** failure the
   member is left exactly where they were and the next run picks them up with
   nothing duplicated — a failed Xero search, a name that collides with an
   existing contact, a contact that belongs to a school. The one exception is a
   row that says the action **completed only in part**: there, something did
   reach Xero, and the rule for that is the same as everywhere else on this page
   — *do not repeat the action*, resolve it from **Operations** instead. The
   result list names every member and says which of these happened to them.
8. Run the dry run again and repeat until the count reaches zero.

> Running it twice is safe, with that one exception. Every contact goes through
> the same path a booking invoice uses, which searches Xero first and carries a
> per-member key, so a repeat converges on the one contact rather than making a
> second.

### Check what an erasure left in Xero

Erasing a member here removes their details from this application. It **does not
ask Xero to change, archive or delete their contact**, and that is deliberate:
Xero is the club's accounting system, it is administered separately, and that
decision is not this application's to make. So where an erased member had a Xero
customer, that customer is still in Xero — and until now nothing told you so.

> **What erasure does do in Xero.** It cancels the member's future bookings, and
> cancelling one they had paid for raises a credit note, exactly as any other
> cancellation would. That is ordinary accounting, and it is the only thing an
> erasure causes in Xero. The contact itself is never touched.

**Erased members with a Xero contact** on the Xero Sync page is that telling. It
is a notice rather than a tool: nothing on it changes anything in Xero, and the
one button that reaches Xero at all only asks it a question.

1. Open the section. It lists one line per Xero contact that an erasure left
   behind, oldest erasure first, with a link straight to that contact in Xero.
2. Each line says which kind of erasure it was. An **account deletion request**
   leaves the member record here with the person's details removed, so the id is
   a link you can follow. A **member delete** removed the record altogether, so
   the id is shown but goes nowhere.
3. Decide in Xero, if you decide anything at all. Archiving the contact, merging
   it with another, editing it or leaving it exactly as it is are all legitimate
   answers, and this application is not asking for any of them. Invoices and
   accounting history raised against a contact stay valid and usable whatever
   you choose.
4. When you have archived some of them, press **Check these in Xero**. That asks
   Xero about the contacts on the list — archived ones included — and the ones
   you have dealt with drop off it, counted instead of listed.

> **Who can do what here.** Anyone with finance access can read the list.
> Pressing **Check these in Xero** needs finance *edit* access, because it
> spends a share of the club's daily Xero allowance — and if that allowance runs
> out, invoice and payment syncing stop for the rest of the day. If you can see
> the list but the button is greyed out, that is why.

> **Contact Sync will not do that for you, and nothing else will either.** It
> only fetches contacts that are *not* archived, so the moment you archive one
> it becomes invisible to it; and the erasure deleted this application's cached
> copy of the contact, so there is nothing here for it to update. The button is
> the only thing that ever makes this list shrink. A line you never deal with
> stays on the list indefinitely, which is correct — there really is a customer
> in Xero that nothing here points at any more.

> Nothing here names the erased person, and the check does not bring their
> details back: it keeps the contact's status and nothing else. The lines carry
> an id and a link, because the details are exactly what the erasure removed —
> and they are still in Xero, where they are yours to read.

### Set up mappings and import (Xero Setup)

1. Open **Xero Setup** (`/admin/finance/xero/setup`, back-linked from **Integrations**) to
   configure account and item **mappings** and run one-time import/link tools.
   The **Xero Mappings** shortcuts in Finance Setup and the setup checklist open
   its **Account mapping** step (`?step=mapping`); if an earlier step is still
   unfinished, the wizard opens that step first.
2. **Age-up Credits** is the account (and, if you like, the item) for the
   credit note a member gets when they move mid-season to a cheaper or free age
   group under the *Their age today* subscription rule (see
   [Subscriptions](subscriptions.md)). It is optional: until you set it, these
   credits post to the **Subscription Income** account, the one their season
   invoice was coded to, and the setup checklist says so. Membership
   cancellation credits keep their own **Membership Cancellation Credits**
   mapping.
3. **Import Members from Xero** maps each contact group to an age tier and can send
   invite emails; **Repair Canonical Links** and **Scan for Duplicates & Family
   Groups** clean up the link ledger.

**Save Changes** is available once something on the step has changed. It saves
the account mappings and credit-note items together, and the hut-fee and
joining-fee items together. It sends only the group or groups you changed.

**Refresh Xero reference data** asks Xero again for its accounts and items.
Pressed while you are editing, it renews only those two lists: your unsaved
changes stay exactly as they are and the editor stays open (#5753). Pressed
with the editor closed, it also re-reads the saved mappings. A chosen code the
lists do not hold, such as an account archived or an item deleted in Xero,
stays chosen and its own field says so, whether or not you are editing. The
item list holds the items Xero has marked as sold, so an item no longer sold
is flagged too. Choose another code, or refresh again if the account or item
is new in Xero. A refresh while editing leaves any message already on screen,
such as a save that was only partly made, in place; if the refresh itself
fails, it says so beside the Refresh button.

Each account mapping offers only the kind of Xero account it can use: a bank
mapping lists bank accounts, an income mapping lists revenue accounts, and so
on.

**Stripe Fees**, which is optional, lists every expense account whatever type
Xero gives it: expense, overhead, direct costs or depreciation (#5567). A club
that books card fees to an overhead account, such as Bank Fees, can choose it.
Save still refuses an account that is not an expense account at all, such as a
bank or liability account.

**GST on Stripe fees** is the account for the GST Stripe adds to its fee, and
only when Finance → GST records that tax separately from the fee. It lists
liability accounts and current assets, which an expense mapping does not. Leave
it unset while that tax stays inside the Stripe fees expense, and ask the
club's adviser which account to use when it does not. See
[GST on Stripe fees](gst.md#gst-on-stripe-fees).

**Goodwill & Write-Offs**, also optional, is the account for account credit an
officer grants as goodwill, so the accounts show what the club chose not to
collect apart from its refunds. Until you choose an account, goodwill posts to
the **Hut Fee Refunds** account. Like Hut Fee Refunds, it takes either kind of
account (#5917), listed under **Revenue accounts** and **Expense accounts**:

- a **revenue** account shows goodwill as a reduction of income. Its credit
  note line carries the club's GST on income, as it always has;
- an **expense** account shows goodwill as a cost the club chose to bear. Xero
  does not allow a GST-on-income rate on an expense account, so that line
  carries the rate mapped to **Sales tax on expenses** on the
  [Tax categories card](#map-the-clubs-tax-categories-xero-setup) instead.

Which kind the account is comes from your Xero chart of accounts. A
GST-registered club, or one with a registration scheduled, maps **Sales tax on
expenses** first. On save, the account mapping checks the account goodwill
credit notes will use once the save lands: the **Goodwill & Write-Offs** one,
or the **Hut Fee Refunds** one while no goodwill account is chosen. So it
checks a save that sets or clears **Goodwill & Write-Offs**, and one that
changes **Hut Fee Refunds** while goodwill has no account. It refuses that
account when it is an expense account and **Sales tax on expenses** has no
rate Xero allows on expenses, or when your chart of accounts does not list it
with a class, so the app cannot tell which kind it is. A save that leaves that
account as it is, such as one changing only another mapping, is not refused.
While goodwill credit notes rely on an expense account and can still carry
GST (a registration in force or scheduled, or a refundable booking or an unsent
goodwill grant made under an earlier one), **Sales tax on expenses** cannot be
cleared on the Tax categories card, and a configuration import that puts
goodwill on an expense account without it warns. A goodwill
line whose account comes from a Xero item is unchanged.

**Hut Fee Refunds**, the account refund credit notes are coded to, takes
either kind your club prefers (#5235), and its list is headed **Revenue
accounts** and **Expense accounts**:

- a **revenue** account shows refunds as a reduction of hut fee income. This is
  the default (`200`), so a club that changes nothing sees no change;
- an **expense** account shows refunds as their own cost line and leaves income
  gross.

The same account takes the nights a booking edit removes, on whichever invoice
or credit note the edit raises. With an expense account, an edit that removes
some nights and adds others therefore shows the removed nights as a cost and
the added nights as income, not one net figure.

Which is right is your treasurer's or accountant's call. Either way the credit
note carries the same GST as the invoice it refunds. Xero decides which tax
rates may be used on an expense account, so when a GST-registered club chooses
an expense account the save asks Xero, and refuses it on the row if a tax rate
refund notes can still carry (the rate of any registered period a refundable
booking was made in, or one in force from today) cannot be used on expenses:
Xero would reject those credit notes. Map **Hut Fee Refunds** to a revenue
account instead, or ask your accountant which account and rate to use. The Xero
check on [System Health](health.md) warns if that changes later in Xero. A
failed card refund's reversal invoice is coded like the card refund note it
undoes, even if the mapping has changed since.

A **Hut Fee Refunds** item, if you set one, goes on the credit note for a bank
refund to a group organiser, as it does on other refund notes (#5565). With an
item and no account chosen, Xero uses the item's own account; with both, the
line carries the item and your chosen account. Waiving an unpaid organiser
extra is not a refund: its credit note uses the refunds account without the
item.

The finance dashboard's **Xero vs booking reconciliation** takes refunds off
hut fee income either way, because booking revenue already leaves out refunded
nights. A refund on a separate account is shown beside the income it reduces,
and a refund on the income account itself is already netted in by Xero. So a
correctly posted refund does not show as a variance in a month that also holds
the invoice it refunds, and a real gap still does. Everything coded to the
refund account is read as a refund, and the app codes more than refunds there:
goodwill while **Goodwill & Write-Offs** is unset, spent opening credit while
**Opening Credits** is unset, and credit a member had already paid for. Set
those two mappings to keep the figure clean. If the refund account shows a
credit balance for a month, the reconciliation reports **Check refund account**
rather than a tie; a failed refund undone in a later month does this too.
Changing the refund account makes earlier months show a gap equal to their
refunds when the old account was separate from income, because only the
current account is read
([reconciliation contract](../finance-dashboard/finance-revenue-reconciliation-contract.md#gross-income-versus-refunds)).

**Save refuses the wrong kind of account.** When you set or change a mapping,
the app checks the code against your chart of accounts, reading it from Xero
first if its copy is more than an hour old, and refuses, for example, an asset,
liability or bank account on **Hut Fee Refunds**, or a code that is not an
active account (an archived one). Revenue mappings take any income account:
revenue, sales or other income. The message names the mapping and nothing is
saved. If Xero cannot be reached the save says so; try again. Only while Xero
is not connected is a code saved unchecked. **Refresh Xero reference data** on
the mappings card renews the copy; do that first for an account just created in
Xero. A stored code the chart does not list gets its own notice on its row.
If a configuration import is running, the save asks you to try again. A code saved before
this check existed is left alone when you save other mappings, and the setup
checklist and the mapping row point it out. The checklist uses the last stored chart even after its hour is up; refresh it if the account has changed in Xero. If another save changes an account
code after yours starts checking it but before it writes, reload and try again.

**Hut-fee item codes belong to their membership type.** Deleting a membership
type, or merging it into another, deletes its hut-fee item codes with it
(#5628). A merge does not copy the source type's codes to the target: the
target keeps its own, so map any cell it is missing on purpose. The database
enforces this, so no item code can name a type that no longer exists. Before
this release a deleted or merged type's codes were left behind and every later
save of **Account mapping** was refused with "Unknown membership type"; the
upgrade deletes those left-behind codes. If those were the only hut-fee item
codes the club had, hut-fee lines afterwards use the single hut-fee item code
from the account mappings, as for a club that never mapped any cell.

**Clearing a hut-fee item code deletes it.** Setting a cell to **Not set**, or
pressing **Clear all**, and saving deletes that cell's stored item code
(#5707). Before this release the save left a cleared cell out, the stored code
came back on reload, and invoices kept using it. From the next invoice on, a
guest line that used the cleared cell takes the same membership type and
season's all-ages cell if that is set, and otherwise carries no item code and
is coded by the hut-fee account mapping. If no hut-fee item code is left
stored at all, hut-fee lines use the single hut-fee item code from the account
mappings, as for a club that never mapped any cell. **Clear all** clears every
stored code of the membership types the grid lists, including a code the grid
has no column for: an all-ages code left on a type that now prices by age
group, or the reverse, or a code for an age group the club no longer uses.
When there are such codes, the form says how many the save will also remove.
Setting one cell to **Not set** clears that cell only. A membership type the
grid does not list keeps its stored codes, and they still count as mapped
cells. Invoices and credit notes already in Xero are not changed. The save's
audit entry lists the cells it cleared and the item code each held, so a code
cleared by mistake can be set again. Clearing a joining-fee item code
already worked: it blanks the code and joining-fee lines use the single
joining-fee item code from the account mappings.

### Post Stripe fees and payouts to Xero

The **Stripe fees and payouts** card on **Finance → Xero**, under the tax
categories, lets the app send what Stripe keeps and pays out, so nobody types
it into Xero by hand (#4997). Each fee becomes a Spend Money from the
**Stripe Bank Account** coded to **Stripe Fees**, and each automatic payout
becomes a transfer from the **Stripe Bank Account** to the **Stripe Payouts
Bank Account**, dated as Stripe dated it. A manual payout and a dispute's fee
are not sent: keep entering those by hand.

**Posting cannot be switched on in this release.** The card says so, and the
start date stays disabled. These Xero documents have not yet been checked
against a recorded Xero sandbox; a later release unlocks the start date once
they have. Until then you can do steps 1 to 3 and run the preview, and nothing
is sent to Xero whatever is stored.

Anyone with finance view sees the card and can run the preview. Changing it
needs finance edit.

1. **Set what posting needs.** The card ticks off each item: Xero connected
   with permission to post bank transactions (reconnect Xero if it is
   missing), the **Stripe Bank Account**, **Stripe Fees** and **Stripe Payouts
   Bank Account** mappings on **Xero Setup**, the tax categories a
   GST-registered club's fees use (Exempt, and Sales tax on expenses when
   Stripe's GST is recorded as input GST), the Stripe supplier contact, and a
   finished read of Stripe's balance records, which the payments job makes by
   itself.
2. **Choose the Stripe supplier contact.** Choose **Edit**, search your Xero
   contacts for Stripe and pick it. Every fee names this contact. Create it in
   Xero first if it is not there. This saves without a start date.
3. **Check the GST on Stripe fees.** The card shows where Stripe's GST on its
   fee is recorded. Check with the club's adviser before turning input GST on;
   it is changed on [the GST page](gst.md#gst-on-stripe-fees).
4. **Pick the start date: the cutover from hand entry.** Fees and payouts
   Stripe dated on or after this day post; no fee or payout before it ever
   does. The one exception is a payout return: while posting is on, when
   Stripe returns a payout the app has already sent, the app sends the
   return, whatever its date, so do not enter a return of such a payout by
   hand. While posting is off the app sends no return, so enter it by hand,
   as below under **Switching off**. Enter everything
   else before the date by hand as you do now, and stop entering fees and
   payouts by hand from the date on. A fee or payout already typed in for
   a day on or after the start date would be counted twice, so choose a date
   you have not yet entered. The date cannot be earlier than the oldest Stripe
   record the app holds; the preview names that day if the date is too early.
   The app may hold only the later part of that oldest day. If you start on
   it, check Stripe for fees earlier that day and enter those by hand.
5. **Read the preview.** **Show what would post** counts the fees, payouts and
   payout returns from that date, with their totals and Xero's lock date, and
   lists two groups to act on:
   - **Fees to be re-dated.** A fee dated on or before Xero's lock date cannot
     be posted on its own day, so it posts on the first open day after the
     lock, and its line says "re-dated after Xero lock" with Stripe's date.
     Check each one for a hand-typed twin: if the fee was already entered in
     the locked period, the two would count it twice. Choose a later start
     date to leave those fees out.
   - **Payouts to be held as "period locked".** A payout is never re-dated.
     One dated on or before the lock is not sent and waits for you (see
     below).
   If something still stops the date being saved, the preview lists it and
   offers no confirmation.
6. **Tick the confirmation and save.** The tick records that you have read the
   preview. Until #4621 is built, also record each Stripe payment the app did
   not create (Payment Links, Checkout pages, dashboard charges) in Xero at
   its **gross** amount: the app posts that payment's fee, so entering it net
   of the fee would take the fee off twice. If what would post has changed
   since you read the preview, the save says so; read the new preview and save
   again. Changing the date discards the preview and the tick.

**Answer a held payout.** A held payout shows under **Xero Operations** as a
failed operation that begins "Period locked", and the Xero check on
[System Health](health.md) reports an error while one waits. Either unlock the
period in Xero and press **Retry** (only while posting is on; see
**Switching off**), or, if you entered the payout by hand,
use **Resolve (fixed in Xero)** with that entry's date and amount in the
reason. Never do both. If you have since moved the start date past the
payout's date, Retry cancels it instead: enter it in Xero by hand if it is not
already there.

**A re-dated fee that turns out to have a twin.** The app does not send a
posted fee again, so remove one of the two in Xero. The hand entry sits in a
locked period, so that is usually the app's re-dated one.

**Switching off.** **Clear the start date** and save; no preview is needed.
Fees and payouts already sent stay in Xero. One that was queued but not yet
sent is cancelled and is not sent when posting is switched on again, so enter
it by hand. Moving the start date later does the same for any fee or payout
queued before the new date. A return of a payout the app already sent is
still sent while posting is on, whatever its date, so do not enter it by hand.
Switching off does not clear a payout already held for a locked period or a
posting that failed, and the Xero check on System Health keeps reporting
them. While posting is off, **Retry** sends nothing new. If an earlier try's
answer was lost and Xero already holds the document, Retry adopts it as
posted; otherwise it cancels the posting, and the check stops reporting it.
So press **Retry** first under **Xero Operations**, and enter by hand only a
posting it cancels: typing in one Retry would have adopted puts it in Xero
twice. Once posting can be switched on (not in this release), you can instead
switch it on again first, then answer a held payout as above.

How it works: [Stripe fees and payouts](../xero/ARCHITECTURE.md#stripe-fees-and-payouts-4997).

### Subscribe to Xero webhooks, including credit notes

This app does not register webhook events. In the Xero developer portal
(**My Apps → your app → Webhooks**), paste the delivery URL from **Xero Setup →
Webhooks**, then tick **Invoices**, **Contacts**, and **Credit Notes**. Credit
Notes is what tells this app when a credit note is created, updated, or voided.
Save the webhook, copy its signing key into the setup wizard, and **Verify**.
Without the Credit Notes tick, a void made in Xero stays invisible here until
something else reads that note.

### A credit note used or un-used in Xero

When the treasurer uses a member's credit note in Xero directly (an offset against an
invoice that is not a booking's, or a payment made against it) the app notices
without anyone using the credit first. Within about 15 minutes of the change, once
the note has been left alone for two minutes, the credit the note funded is written
down so it is no longer offered to the member, and an **Admin Adjustment** row
appears on the member's credit history: "credit used in Xero outside the app,
removed". The member's balance goes down by that amount and they are not emailed. If
you undo the use in Xero, a second row gives the credit back. Credit that a booking
has already been given is left alone here: it is released, and the booking's invoice
left unpaid in Xero, only if Xero then refuses it (see the troubleshooting row).

That case gets an early warning instead (#4220). The **Credit used in Xero** tile on
the Health Snapshot counts the credit notes Xero shows used outside the app while a
booking is still waiting for its credit to be allocated from them, so Xero would
refuse that allocation, including a booking whose credit has not been allocated at
all yet. The booking repair check
(`pnpm run xero:booking-repair --dry-run`) names each booking with the finding
`APPLIED_CREDIT_NOTE_CONSUMED_EXTERNALLY`. Neither changes anything: check the note
in Xero, and undo the use there if it was a mistake. The count follows Xero by the
webhook and sync delay, so a use shows, and an undo clears, after the note's next
update reaches the app. A note Xero has not sent the app since this change, or one
whose figures do not add up, is not counted. A booking whose allocation was resolved
in Xero is not counted: the repair check reports it as resolved instead. A cancelled
booking is counted while the app still has its credit to allocate: always for a slice
it has not sent, and for the rest only if the booking was cancelled after its payment
was taken. If the tile shows **Unknown**, the server did not report the
count; reload once the update has finished.

Each change has an audit entry (`xero.credit_note.outside_spend_mirrored` or
`xero.credit_note.outside_spend_restored`). A note voided or deleted in Xero is never
changed automatically; it is reported to the error log for an officer to look at.
The exception is the app's own change: while an officer's deduction is correcting
a note, the note is left alone and looked at again later, and a note voided by a
completed deduction is not reported
([deducting credit that has a Xero note](refund-requests.md#deducting-credit-that-has-a-xero-note)).
Operators can switch the writes off with no deploy
([how](../xero/ARCHITECTURE.md#the-inbound-credit-note-mirror-4270)); while off, the log
says what it would have done.

### Unallocated payments

Sometimes a member pays more than they owe, or pays before any invoice exists.
Xero records that money as an **overpayment** or a **prepayment** on the
member's contact. **Finance → Xero Unallocated Payments**
(`/admin/finance/xero/unallocated-payments`) lists every one that still has a balance:

- its type, date and balance left (and the original amount when some has been
  used), shown with its currency's code (for example AUD 50.00) when that is
  not the club's;
- the member whose Xero contact it is, or **No member linked** when no member is
  linked to that contact (an organisation, or a contact not yet linked);
- a link to the contact in Xero, where the document is listed.

The list refreshes nightly. **Refresh from Xero** reads it again now (finance
edit only, a few times a minute at most). A refresh reads every page from Xero
before it changes anything, so a failed read leaves the list as it was and says
so. What the page says:

- **Xero could not be read. Nothing was changed; it is safe to try again.** Xero
  failed in a way the app has no more specific message for. A known cause (an
  expired Xero connection, one of Xero's rate limits, Xero temporarily
  unavailable, or a document the app cannot read) says that instead; in each
  case nothing was changed.
- **Refreshed from Xero.** The new list is shown.
- **Refresh saved. Reload the page to see the list.** The refresh was saved but
  the new list could not be loaded with it; reloading the page shows it.
- **We could not confirm whether the refresh from Xero was saved.** Something
  failed while the new list was being saved. Reload the page to see the list as
  it is now; refreshing again is safe.
- **The service response could not be read, so we could not verify whether the
  refresh from Xero was saved.** The reply was lost on the way back. Reload the
  page to check.

A document that is fully used or voided in Xero drops off the list at the
next refresh.

**Convert to credit.** A finance editor can turn a document into the linked
member's account credit, so the member can spend it on bookings in the app:

1. Click **Convert to credit** on its row. The amount starts at what is left
   to convert; change it if only part should become credit, and give a reason.
2. Click **Send for approval**. A different finance officer approves it under
   **Manual Credit Approvals** or on the member's **Account Credit** card,
   where it shows as "From a Xero overpayment (no credit note)".
3. On approval the app reads the document from Xero again and refuses more
   than Xero still holds, less any credit already converted from it and any
   earlier grant held back (below). No credit note is raised: the money is
   already in Xero. When the member spends the credit, the app applies the
   overpayment to the booking's invoice.

If approval says the document **now belongs to another contact** or **has a
different date or total** in Xero, click **Refresh from Xero**. Check the
revised amount available before approving again. The new details may match
credit already granted or a receipt the app recorded. You can reject the
request without refreshing.

A row whose contact is not linked to a member says **Link the contact to a
member to convert** instead; link the member's Xero contact first. A document
in another currency cannot be converted. While credit from a document is
**being returned to it** after a cancellation, nothing is offered: convert it
once the return has finished.

**Money already given as ordinary credit.** Before conversion existed, the
only way to give a member their own money back was an ordinary grant under
"Member's own money", which raises a credit note. Nothing links that grant to
the overpayment, so the app cannot tell a grant for this payment from one for
other money. It treats as possibly the same money every "Member's own money"
grant (or a grant from before grants named an account) to the member linked
to the document's contact, approved or still waiting for approval, made on or
after the document's date. Such a grant counts for what was not since deducted
from its own credit, even if it was since spent or voided. That much of the
document is held back from conversion, and the page lists it under **Out of
step with the app**. Deducting the duplicate from the grant's credit releases
exactly that much to convert (#5682).

- If the grant was for this payment, the member already has the credit: do
  not convert the document, and resolve it in Xero without paying it to the
  member. Once it is resolved, the entry may ask for a deduction: unless the
  member now has the money twice, do not deduct for it, mark it as sorted in
  Xero ([below](#marking-an-overlap-as-sorted-in-xero)).
- If it is a request still waiting for approval, the member does not have
  that money yet, and a request from before #5527 can no longer be approved:
  reject it. If it was for this payment, convert what the page then offers;
  if it was for other money, ask for it again choosing where it arrived.
- If the grant was for other money, the app cannot release the hold: apply
  the document by hand in Xero, as before. Do not, if an ordinary deduction of
  a duplicate left the amount here (see "Cases to watch", below).

**A member's own money is now a receipt the app records** (#5527). Since
#5527 an officer who credits a member's own money (an overpayment, or a
payment made twice) chooses where the money arrived: the bank account, or the
Stripe account for a card payment. On approval the app itself records the
money in Xero as a **receive overpayment** into that account, with the
reference "App credit" and the credit's id, and links it to the credit. No
credit note is raised, and no income is recorded until the member spends the
credit on a booking.

- **Treasurer: match, never create.** The bank statement line for that money
  must be matched in bank reconciliation to the app's overpayment (search by
  the reference or the amount). Never create a new overpayment or receive
  money transaction for it: that would record the money twice. The page
  flags an app receipt Xero still shows unreconciled 30 days after its date,
  and holds back and flags another overpayment on the same contact, or on the
  contact now linked to the same member, for the same amount within 14 days of
  one, as possibly the same money recorded twice. That is a likeness, not
  proof: check it in Xero, remove the duplicate there if it is one, and do not
  deduct the member's credit for it.
  The app keeps checking a receipt after the member has spent it, and stops
  once it is reconciled, once its bank transaction is deleted in Xero, or 90
  days after the app first recorded it. A receipt the app could not read from
  Xero within those 90 days is no longer checked, and one reconciled in the
  bank after that keeps its unmatched flag: check those in Xero.
- **Only explicitly mapped accounts can receive money.** Set **Member Money
  Received at Bank** or **Stripe Bank Account** under Xero account mappings.
  Without a bank feed for the Stripe account, its receipt may always show as
  unmatched. This still needs checking in the owner's demo company.
- **Members can use the credit straight away.** Xero applies it to the
  booking once the receipt is recorded. If the receipt is stuck, the booking's
  Xero invoice stays short by that amount until finance acts. While any receipt
  is waiting for this member, a deduction of goodwill credit is refused too.
- **In Xero operations**, correct a mismatched receipt or remove a duplicate in
  Xero, then **Retry** to use the matching receipt. If the money arrived but
  no live receipt remains, choose **Record the receipt again**. If the money
  never arrived, choose **Withdraw this credit** while it is wholly unspent;
  the member's history then reads "the money did not arrive", the officer's
  reason stays in the audit log, and Manual Credit Approvals shows the
  approved request as withdrawn.
  If it has been used, check the affected bookings first. Do not create a
  receipt by hand or mark the operation resolved.
- **Check existing money first.** Requester and approver see open or converted
  overpayments and prepayments on the contact, and any document behind credit
  the member holds from another contact after a merge. For genuinely different
  money, the approver confirms that on the record; a decided request shows the
  documents confirmed then, and the page never advises deducting that grant
  as a duplicate of them. If it is the same money, convert
  the existing document instead. While a member's receipt is still being recorded,
  nothing on their Xero contact can be converted, and the app's own receipts
  are never offered for conversion.
- **Requests from before #5527.** A "Member's own money" request made before
  officers chose where money arrived cannot be approved: reject it and ask
  again. Grants already raised as credit notes stay as they are in Xero;
  whether to change them is an open owner question.

The earlier-grant hold-back includes receipt grants regardless of the amount.
The duplicate check can also hold back a genuine second overpayment. There is
no override: apply that payment by hand in Xero. Neither check sees a grant to a different member, such as a family
member, who is not linked to the document's contact. After merging members,
check the surviving member's credit against any overpayment or prepayment the
merged member's credit came from.

**Out of step with the app.** Above the table the page lists each document
whose credit in the app no longer matches Xero:

- credit from it was **deducted in the app** while Xero still holds the money.
  Check the member's credit history first. If they already have the money,
  because the deduction took off a duplicate or its credit was put back since,
  resolve it in Xero without paying it to them. Otherwise refund it or use it in
  Xero, or convert it again;
- Xero holds **less than the app's credit** from it (refunded, voided or applied
  by hand in Xero, or nothing left at all): check it in Xero before the member
  spends that credit;
- the credit now belongs to a member on **another Xero contact**, for example
  after merging two members: Xero will not apply it to that member's invoices;
- an **earlier ordinary grant may be the same money** (above), in up to two
  parts, each with its own amount:
  - the part **held back from conversion**: if an approved grant was for this
    document, the member already has that money, so do not convert it, and
    resolve it in Xero without paying it to them. Once it is resolved there,
    Xero holds less, so the same cents may read as a part beyond the
    hold-back: unless the member now has them twice, do not deduct for them,
    [mark them as sorted in Xero](#marking-an-overlap-as-sorted-in-xero).
    For other money, apply that part by hand in Xero, unless an ordinary
    deduction of a duplicate left it here
    (see "Cases to watch", below). A request **still
    waiting for approval** is not their money yet and can no longer be
    approved: reject it; if it was for this document, convert what the page
    then offers; if it was for other money, ask for it again choosing where it
    arrived;
  - any part of the grant **beyond the hold-back**, up to the credit converted
    from the document that is still in the app: if an approved grant was for
    this document, the same money may be credited twice, so
    [deduct the duplicate](#deducting-a-duplicate-by-name) once. If finance
    already resolved the held-back part in Xero, and the member does not have the
    money twice, do not deduct: mark it as sorted. A waiting request from before #5527
    cannot be approved, so reject it; for other money, nothing needs changing
    there;
  - a part **already deducted in the app as a duplicate**: finance only has to
    resolve that amount in Xero, without paying it to the member. Do not
    convert or deduct it again.
  Approved grants and waiting requests are listed as separate parts, each with
  its own amount. Waiting requests are counted first as the part beyond the
  hold-back, since they can only be rejected, so the deduct advice never covers
  money the member paid. After a part-conversion the hold-back alone may cover
  the grant; the page then gives no advice to deduct.

  **What clears the part beyond the hold-back.** It clears by itself when:

  - **Deduct the duplicate** is approved for it. That takes only credit
    converted from this document;
  - an ordinary deduction, asked for on the member's **Account Credit** card,
    comes off **the grant's own credit**. The grant then counts for that much
    less. For example, $300 was overpaid and converted, and $100 of the same
    money was also granted. Deduct $100 and the member holds $300, with nothing
    listed;
  - an ordinary deduction comes off **credit converted from this document**.
    That amount moves into the held-back part, with no **deducted in the app**
    entry for it;
  - two officers [mark it as sorted in Xero](#marking-an-overlap-as-sorted-in-xero).

  An ordinary deduction does not say what it is for. It takes the member's
  other credit first (credit with no note, then credit-note credit, corrected
  in Xero) and converted credit last, oldest first. It can miss the duplicate,
  so use **Deduct the duplicate** for one.

  A deduction whose Xero correction is still queued ends the advice at once,
  but releases nothing to convert until the correction completes. If it is
  cancelled, or the completed correction is undone in Xero and the member gets
  the credit back, the advice returns.

  **Convert first, then settle.** Convert what the page offers, and have it
  approved, before finance settles the held-back part in Xero. For example,
  $400 was overpaid, $100 of it was granted and $200 converted. The page offers
  $100 and holds back $100. If the held $100 is settled in Xero first, the
  $100 left to convert is held back in its place and the page offers nothing.
  The member is still owed that last $100. To put it right:

  1. Undo the $100 settled in Xero, then click **Refresh from Xero**.
  2. Convert the $100 the page now offers, and have it approved.
  3. Settle the held $100 in Xero again, and refresh.
  4. Mark it as sorted in Xero. The member ends with $400.

  If it cannot be undone, finance applies the last $100 by hand in Xero for the
  member. If the settled $100 was refunded to them, they already have their $400
  ($300 credit and $100 paid back), so nothing more is owed: finance settles the
  last $100 in Xero without paying it to them. Either way the page may then ask
  for a $100 deduction. Do not deduct: mark it as sorted. A mark never releases
  money to convert, because the app cannot tell these cases apart.

  Cases to watch:

  - The app cannot tell a deduction that removes the duplicate from one made
    for another reason, such as a fee. If a fee comes off the grant's credit,
    the advice falls and the room to convert rises by that much too. Check the
    member's credit history before converting what is released.
  - A credit note that pays for more than one credit does not say whose cents
    were deducted, so an ordinary deduction on it does not lower the grant. The
    entry stays listed: see the next point.
  - If an ordinary deduction already took the duplicate off the member's other
    credit, the entry stays listed although their balance is right. Do not deduct
    again. Mark the duplicate as sorted in Xero, giving the deduction as the
    reason; the second officer checks the deduction in the member's credit
    history. The mark does not record why it was made, so if a held-back part
    is settled in Xero later, the page asks for that much more to be deducted:
    count this deduction first, and mark the held-back part too. If a duplicate
    on this document was already deducted by name, no mark is taken: see
    [one duplicate dealt with both ways](#when-one-document-needs-both).
    If that deduction came off credit converted from another document,
    that document lists the amount as held back, or as deducted in the app. Do
    not convert it again on the strength of that. Resolve the amount there in
    Xero, without paying it to the member or using it for something they owe.
  - After a grant is answered, a later ordinary deduction for another reason,
    such as a refund or a fee, can be listed as held back or as already
    deducted as a duplicate. Check the credit history. If it was for a refund,
    that amount can be paid to them. If it was for a fee, apply it to that fee
    in Xero.
  - An ordinary deduction off a grant that a mark, money settled in Xero or
    **Deduct the duplicate** already answered can, when the member also has a
    second duplicated grant, make the page ask for too much. Check the credit
    history before deducting.
  - A grant with no Xero receipt or credit note of its own can stay listed when
    one deduction took both credit-note credit and the grant's credit, was
    cancelled, and was then made again. The credit the cancellation gave back
    counts as newer credit, so the second deduction can look as if it came off
    that. Check the credit history and do not deduct again.
  - A grant made before grants named an account has no Xero receipt or credit
    note of its own. The app works out which of the member's deductions came
    off it from the order of the member's credit now, oldest first. That can
    change when older credit is spent, returned or merged in from another
    member. So without a new deduction, the advice for such a grant can fall
    or return, and the amount that can be converted can rise or fall with it.
    Check the credit history before deducting or converting on the strength of
    it.
  - Credit on a credit note that was spent in Xero outside the app, and then
    came back, is taken to be a deduction undone, because Xero does not say
    whose cents returned. The advice may return although the deduction stands.
    The app also records only the net change between two readings of the note it
    acted on (it waits while a correction or a booking's use of the note is in
    progress). It cannot record outside spending of credit a booking already
    holds, or of credit gone from the member's balance. If a correction is
    undone and other credit on the note is spent outside the app that way, the
    deduction still counts by up to the amount spent, and that much can be
    converted twice. **Refresh from Xero** on this page does not read credit
    notes, so check the credit note's history in Xero before converting.

  Only a deduction of converted credit beyond the part is listed as deducted
  in the app, and exactly that much can be converted again.

#### Deducting a duplicate by name

Use **Deduct the duplicate** when an approved grant and credit converted from
this document are the same money, and the member still holds that converted
credit (#5682). The grant may already be spent. The deduction
takes only credit converted from this document, never the member's other credit.

For example, a member has $500 converted from an older overpayment and $300
from a newer one, and was also granted $100 of the newer one, which they have
spent. The app holds $800, but $700 is right. An ordinary $100 deduction would
come off the older overpayment and leave the advice standing. This one leaves
$500 and $200.

1. Check the member's credit history. The app cannot tell whether an ordinary
   deduction off the member's other credit, or money settled in Xero, already
   dealt with the duplicate. If one dealt with all of it, do not deduct again:
   mark it as sorted. If money settled in Xero dealt with only part, mark that
   part first, then deduct the rest. If an ordinary deduction dealt with only
   part, follow [When one document needs both](#when-one-document-needs-both).
   Money paid back to the member, or used by hand in Xero for something they owe,
   does not deal with it while they still have it twice.
2. Under the advice, find the grant and click **Deduct the duplicate**. The
   amount starts at the most it can take. That is the least of what still reads
   as credited twice for that grant, the page's advice to deduct, and what the
   member has left of this document's credit. Give a reason and click **Send
   for approval**.
3. A different finance officer approves or rejects it under **Manual Credit
   Approvals** or on the member's **Account Credit** card. It shows the grant
   and the document, and, from the last refresh, what Xero held, how much had
   left outside the app, and how much was deducted since the grant without
   naming a duplicate, counting any since undone in Xero. Reject it if money that
   left Xero already settled any of the amount. Reject it too if one of those
   deductions did, unless the reason says the extra will be put back
   ([why](#when-one-document-needs-both)). If it says Xero holds less than the
   converted credit still in the app, find out why first: this deduction may not
   explain that, yet once it is approved the page may stop listing it. If that
   money was paid back to the member, or used by hand in Xero for something they
   owe, deduct that much as well, with an ordinary deduction on their
   **Account Credit** card. Approval reads the document from Xero again.
4. The document then lists the amount as **already deducted in the app as a
   duplicate**. First convert anything the page still offers for the document and
   have it approved: once the amount is resolved in Xero, the page offers less.
   Finance then resolves it there, before any other part held back. Do not pay it
   to the member or use it for something they owe: they still have it, as the
   grant. At the next refresh the entry clears. If that much had already left
   Xero, the entry clears without this step, or shows as held back.

- **It is refused** when it is for more than the member has left of the
  document's credit, while credit is being returned to the document, and while
  a mark on the same grant, or another deduction that may be for the same
  duplicate, waits for approval. Decide the waiting one first. After a merge,
  or when two members hold the document's credit, two of these can wait at once
  and each is refused because of the other: reject one, then ask for it again.
  Neither button shows for a grant while a mark or a named deduction for it
  waits.
- **It is also refused** while a mark on this document names money Xero still
  holds ([why, and what to do](#when-one-document-needs-both)). While a
  booking's use of the document's credit is not yet recorded in the app, it can
  take only the advice less that use, because Xero may already have given that
  money out. Wait for it to be recorded, refresh, and deduct the rest. If the
  page lists a problem with that booking's use, fix that first.
- **If the member was paid back more than it can take**, for example because
  they have spent some of this document's credit, deduct the rest on their
  **Account Credit** card.
- **It answers that grant once, on every document**, as a mark does. Nothing
  more of this document can be converted because of it. A grant answered here
  is no longer held back on the member's other documents, so more of those may
  be convertible.
- **It cannot be withdrawn once approved.** If it was wrong, apply that amount
  by hand in Xero for the member.
- **After merging members**, the request waits on the surviving member and is
  approved there. If the document's Xero contact is then linked to nobody, the
  approval is refused until that is fixed.

#### When one document needs both

An ordinary deduction can take one part of a duplicate off the member's other
credit, and leave another part to deduct by name. If the first part were marked
and the second deducted by name, finance would settle the second in Xero, and
the page would read that as the marked money leaving. It would then ask for the
same money again. So the app refuses whichever comes second, and the page shows
the reason in place of the button:

- **Marked first**: nothing can be deducted by name while Xero still holds the
  marked money. If finance has settled it since, click **Refresh from Xero**.
  If the mark was a mistake, withdraw it.
- **Deducted by name first**: a mark can cover only money that has left Xero
  beyond that deduction, such as a held-back part finance settles later.

To finish, answer the rest by name, then put back what was taken twice:

1. If you marked it because of the ordinary deduction, withdraw that mark.
2. Click **Deduct the duplicate** for what the page asks, even if that is more
   than is left of the duplicate. In the reason, say that you are following these
   steps and will put back the extra. Then have it approved.
3. Work out what to put back. Add up every deduction for this duplicate: the
   ordinary one and each one by name. Then take off:
   - the duplicate itself: the approved grants for this money, plus what was
     converted from this document, plus any of it paid back to the member or used
     by hand in Xero for something they owe, less the document's total. It is
     never more than the converted, paid back and used amounts together
   - anything already put back.

   What is left was taken twice. If nothing is left, put nothing back. If the
   answer is below zero, deduct that much with an ordinary deduction. That can
   happen when the document's credit ran out before the whole duplicate was
   taken.

   Two things to watch in the sum:
   - Count credit only once if it was deducted and then converted again, or if
     the app took it off for a refund, a fee or a booking and finance then
     settled that in Xero. If both happened to the same credit, count the part
     that had both once more, as money used.
   - If a grant was for money on more than one document, first convert what was
     never converted there and the page now offers, then do one sum for those
     documents together. Add up their deductions, what was converted from them
     and their totals, and count the grant once.
4. Put that amount back:
   - If the ordinary deduction took credit from another overpayment or
     prepayment, first convert again there what the page offers, up to what the
     deduction took from there and never more than the amount to put back. If the
     page says to convert once something finishes, wait for that.
   - Add the rest as **Goodwill** credit on the member's **Account Credit**
     card. In the reason, name the deduction it puts back. That includes what a
     grant still holds back on the other document, and anything taken from the
     app's own receipt, which never converts.
5. Finance resolves the amount deducted by name in Xero, as for any deduction by
   name. If you added Goodwill credit for another overpayment or prepayment,
   finance also resolves that much on that one, without paying it to the member.

Use Goodwill even where the deduction took the member's own money. A new
**Member's own money** grant would count as one more possible duplicate. The
treasurer can move the amount to another account in Xero.

For example, a member overpaid $400 and holds $100 of goodwill. $300 of the
overpayment was converted, and $300 of it was also granted. The duplicate is
$300 plus $300 less $400, so $200. An ordinary $100 deduction took the goodwill.
The page asks for $200, so deduct $200 by name. The deductions come to $300, so
put $100 back. The member ends with $500: the $400 they paid and the $100
goodwill.

The sum is the same if the member has spent some of the converted credit. Say
they had spent $150 of it, so the page asked for only $150. The deductions then
come to $250, and $50 is put back.

Two more examples, each with $100 of goodwill and a grant the member has spent:

- **Converted twice.** $300 was overpaid and converted. $50 of it was deducted by
  mistake and converted again, so the history shows $350 converted. Count $300.
  $100 of it was also granted, so the duplicate is $100 plus $300 less $300: $100.
  An ordinary $100 deduction took the goodwill, and $100 was deducted by name. Put
  $100 back. The member ends with $300.
- **One grant, two overpayments.** $500 and $300 were overpaid and converted, and
  one $400 grant covered $200 of each. The duplicate is $400 plus $800 less $800:
  $400. $200 was deducted by name on each, and an ordinary $100 deduction took the
  goodwill, so $500 in all. Put $100 back. The member ends with $500.

#### Marking an overlap as sorted in Xero

When finance has already settled the held-back money by hand in Xero, nothing
in the app shows it. Xero holds less, so the page may ask for a deduction
although the member holds the right credit. For example, $300 was overpaid,
$100 of it was granted as ordinary credit and the other $200 converted.
Finance then settles the last $100 in Xero. The page asks for $100 to be
deducted, but the member rightly holds $300. Mark it instead (#5682).

Mark it only if the member no longer has the money twice, counting anything
paid back to them or used by hand in Xero for something they owe. That is so
when finance settled it in Xero in any other way, or when an ordinary deduction
already took the duplicate off the member's other credit. If the deduction came
off credit converted from this same document, the page asks only for what is
still held twice, so deduct that. If the $100 above was paid back to the member,
they have it twice, even if they have spent the grant itself:
[deduct the duplicate](#deducting-a-duplicate-by-name), and do not mark it.

1. Under the advice, find the grant and click **Mark as sorted in Xero**. The
   amount starts at the most you can mark. That is the part of the grant beyond
   what is held back now, as far as money has left the document in Xero outside
   the app. Even where nothing has left Xero, the grants listed can together be
   marked for as much as the page asks to deduct, so the amount shown is not proof that anything was settled.
   Check the document in Xero and mark only what finance settled. Give a reason and click **Send
   for approval**.
2. A different finance officer approves or rejects it under **Manual Credit
   Approvals** or on the member's **Account Credit** card, where it shows as
   "No credit is added: overlap sorted in Xero". It also shows what the document
   held at the last refresh, and how much had left it outside the app, beyond
   the credit converted from it, that no approved mark or deduction of a
   duplicate accounts for. Check that against Xero before approving. If Xero holds less than the credit
   converted from the document that is still in the app, it says so: a mark does
   not settle that, so find out why first.
   If the reason given is an ordinary deduction, nothing need have left Xero:
   check that deduction in the member's credit history instead.
   Otherwise, if less has left than the mark says, first look for a mistaken mark on the
   same document to withdraw. If there is none, or what left was a booking's
   use the app has still to record, reject it. Approval reads the document
   from Xero again. It refuses more than can still be marked, and refuses
   while a deduction of that credit is waiting for approval: decide the
   deduction first. It also refuses while credit from the document is
   being returned to it, or just after a booking's use of it changed: the
   page shows no advice then either. Refresh the list and try again.

An approved mark adds and deducts no credit, sends nothing to Xero and tells
the member nothing. It ends the advice to deduct for that much of that grant,
on every document, and is kept in the audit log. It does not release anything
to convert. The member's credit stays as it was.

- **To take a mark back**, click **Withdraw** beside it under **Marked as
  sorted in Xero** on the same page, and give a reason. One finance officer is
  enough, because a withdrawal only brings the advice back. Each mark names
  the document it was recorded on, with that document's balance, so check that
  it is the right one. A mark shows there while a document its grant counts
  against is on the page, or the document it was recorded on, even if that
  document's contact is now linked to another member.
- **If the grant's credit is deducted later**, the mark has nothing left to do
  and can stay.
- **If money returns to the document in Xero**, or its balance was never
  settled, the hold-back shows again by itself. A mark never hides it.
- **Pending marks change nothing.** The advice stays until the second officer
  approves.

The flags wait while credit is being returned to a document, and after a
booking's use of it changes until the next refresh.

Each entry clears by itself once Xero and the app agree again at a refresh,
apart from the earlier-grant cases above that wait for a deduction or a mark,
or that are for other money.

**Needs attention.** Once credit backed by one of these documents exists, the
app applies it to a booking's invoice in Xero when the member spends it, and
takes it back off the invoice when the booking is cancelled, expires or is
reduced. When Xero will not do one of those, the page lists it under **Needs
attention**, above the table, with:

- what went wrong, in the failed operation's own words;
- the amount, the document and the member;
- **Open booking**, and **Retry in Xero operations** where there is an
  operation to retry.

A document with something under **Needs attention** stays on the list even
when Xero shows it fully used. The most likely message is:

> Xero could not return this credit because the accounting period is locked or
> closed. Finance needs to resolve this in Xero, then retry. The invoice has
> not been cleared.

The member already has their credit back in the app. What is unfinished is
Xero: the overpayment is still applied to the cancelled booking's invoice, and
the app holds back the credit note that would clear that invoice until the
credit is returned, so the invoice is never cleared twice. Move the lock date
or reopen the period in Xero, then retry the operation under **Xero →
Operations**. The app does not retry a refusal like this by itself. Any other
refusal shows Xero's own reason: fix that in Xero, then retry the same way.

The booking repair check (`pnpm run xero:booking-repair --dry-run`) names the
same bookings: `CASH_CREDIT_RETURN_FAILED` for a return that failed,
`CASH_CREDIT_SPEND_UNCONFIRMED` for credit a booking holds that Xero has not
applied (the document is on a different contact, or was used or voided in Xero
first), and `CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED`, a report-only note of
credit the app's records show still applied in Xero with nothing left to
return it.

### Card refunds missed before each one got a credit note

A card refund on a bank transfer that the app never gave a credit note can
still leave Xero showing the money as received. The booking repair lists each
one that has no note of its own. It leaves out a refund the app has already
noted. While a refund credit note for that payment can still be sent or
retried (queued, running, waiting on a payment, or failed and still
replayable, including a requeue), or while Xero has made a note the app has
not recorded, the refund is listed as `HISTORICAL_CARD_REFUND_MAYBE_COVERED`,
with no action. The finding names that operation and says to retry it, or
mark it resolved, first. When the operation is one Xero already completed and
the app has not recorded, do not retry it: mark it resolved. It does not
create the note.

```bash
pnpm run xero:booking-repair --booking <bookingId> --dry-run
```

`HISTORICAL_CARD_REFUND_MISSING_NOTE` is a refund with no note of its own.
Raise a credit note in Xero for the amount it names, against the invoice it
names. Several refunds on one payment share what is still uncovered, oldest
first, so the amounts together do not exceed it. One that has nothing left
says to raise the older note first and run the dry run again. When it says the
date falls in a locked period, date the note in an open period. Then record
the note you raised. A plain `--apply` does not do
this, and one run records one note. Pass the booking the finding names, and
`--actor` as the member id of the person recording it. The missing-note
finding names any other credit notes already on the payment. A note whose
amount cannot be read is listed to be checked, with no action.
`--apply` also applies every other safe action on that booking and sends
queued Xero work, so read that booking's whole dry run first. Recording the
note creates nothing in Xero:

```bash
pnpm run xero:booking-repair --booking <bookingId> --apply --apply-action '<exact-action-key>' --credit-note-number '<number as Xero shows it>' --actor <member id>
```

The number is looked up exactly as you type it: one with a space before or
after it is refused, and nothing is recorded until you remove the space.
Run the dry run again for that booking. That refund should no longer be listed.
If apply says a refund note on the payment can still be sent or retried,
nothing was recorded: check Xero for the note you raised, and run the dry run
again once that operation finishes.
`HISTORICAL_CARD_REFUND_MAYBE_COVERED` means other credit notes on the payment
may already cover the refund, an older refund on the payment uses what is
still uncovered, or a refund note on the payment can still be sent or retried
(including one Xero made that the app has not recorded). A note for money paid
another way counts, and so does a note recorded by hand that has no link. A
note for a bank hand-back, or for a refund request, does not. Check the notes
it names, or retry or mark the operation it names, before raising another.
When it says to raise the older note first, do that and run the dry run
again. A hand-back or a refund-request note does not hide a card refund that
still has none of its own. The owner runs this in production. An agent never
does. The same steps are in `docs/MAINTENANCE.md` under "Reconcile booking and
Xero records".

### Manage auto-grouping (Xero member grouping)

1. **Xero member grouping** (`/admin/finance/xero/member-grouping`, also linked from the
   sidebar) chooses the grouping **mode** (None / Membership Type / Membership Type
   + Age) and the **rules**. Each rule can target a **set of age tiers** — tick
   any subset, or tick none for **"All age tiers"** (the wildcard). When rules
   overlap, the **most specific wins**: `type + tiers` beats `type-only` beats
   `tiers-only`, and among tiered rules **fewer tiers is more specific** (an
   "all age tiers" rule is the least specific). A **"Refresh from Xero"** button
   re-pulls the contact-group cache and a **"Last synced"** header shows when it
   last refreshed; a read-only **dry-run diff** must be reviewed before any
   heavyweight **bulk re-sync**. Changing a mode or rule (including a tier set),
   or refreshing from Xero, never re-groups existing members automatically and
   invalidates any prior dry-run. For the full cutover procedure, follow the
   [Xero member grouping runbook](../XERO_MEMBER_GROUPING_RUNBOOK.md).
2. **Groups by subscription category** (same page) puts members in an existing
   Xero group by their subscription category this season, alongside the mode
   and rules. Pick a group for each category you want grouped (Individual
   covers members with no category); leave the rest on **No group**. Press
   **Edit** first, and **Save** when done; **Cancel** drops the changes. The app
   never makes, renames or deletes a Xero group: make the group in Xero first,
   then use **Refresh from Xero** so it appears in the picker. A group a type
   or age rule already uses is not offered. If a chosen group is deleted in
   Xero, the card shows **Group no longer in Xero** and syncs of that
   category's members fail until you choose another group. Saving moves nobody
   straight away: run the dry run, check the **category add** lines, then the
   bulk re-sync. After that, members move when their category changes,
   including through **Set Subscription Category** in bulk. Clearing a group,
   or deleting a category, leaves its members in that Xero group; remove them
   in Xero if you need to. At the start of a new season, run the dry run and
   bulk re-sync once members' new categories are set.

### Change the club's GST treatment

The club's GST registration, rate and Xero tax code for each period are on
**Finance → GST**, which **Finance → Xero** links to: see the [GST
guide](gst.md). With Xero on, a GST-registered period whose rate or code
changes is checked against Xero's tax rates before it is saved, so the tax code
must be active in Xero and usable on revenue; if Xero cannot be read, the
change waits until the connection works. A registration is saved even while
the **Opening Credits** account is mapped and **Exempt** has no usable rate;
the health check then warns, and spent opening credits wait until Exempt is
mapped. On a card booking, the booking's Xero invoice operation fails instead;
retry it from the **Xero Operations** list once Exempt is mapped.

The Xero health check warns if the tax code in force is missing or inactive in
Xero, its rate differs, Xero's GST registration disagrees with the card, a
mapped tax category's rate has gone, the **Opening Credits** account is mapped
while a GST-registered club has no usable **Exempt** rate, the **Opening
Credits** account is stored on the Xero account another mapping uses, **Hut
Fee Refunds** is on an expense account and Xero says the tax code in force
cannot be used on expenses, or goodwill credit notes land on an expense account
while **Sales tax on expenses** has no usable rate. The account mapping
refuses to save a shared **Opening Credits** account, so that warning appears
only for mappings stored before the refusal existed; choose an account for
**Opening Credits** that no other mapping uses. How it works: [Tax
treatment](../xero/ARCHITECTURE.md#tax-treatment).

**The Goodwill & Write-Offs warning** (#5563, #5917). A goodwill credit note
on an expense account carries the **Sales tax on expenses** rate. The check
warns when goodwill lands on an expense account, the **Goodwill & Write-Offs**
one or the **Hut Fee Refunds** one standing in while no goodwill account is
chosen, and **Sales tax on expenses** is not mapped for the connected Xero
organisation, or is mapped to a rate Xero does not allow on expenses. Until it
is fixed those goodwill credit notes cannot be sent: a grant's own note, and a
goodwill share of a booking's credit note, wait in the Xero queue and are
tried again every few minutes. On a card booking, the booking's Xero invoice
operation fails instead; retry it from the **Xero Operations** list once
**Sales tax on expenses** is mapped. The warning names the account, and says
when it is the Hut Fee Refunds account standing in. It is judged while a
goodwill note can still carry tax: a registration in force or scheduled, a
refundable booking made under an earlier one, or a grant whose credit note
was queued under an earlier one and has not yet been sent. A club whose
goodwill is on a revenue account, or whose **Sales tax on expenses** rate is
usable, sees no goodwill warning.

The check also warns when the account goodwill credit notes use is not in the
stored chart of accounts with a class. The app cannot tell whether such a line
is income or an expense, so it sends none: each operation fails and is retried
from the **Xero Operations** list once the account is fixed. Refresh the chart
of accounts, and choose another account if that one has gone.

- Map **Sales tax on expenses** to a rate Xero allows on expenses on the
  [Tax categories card](#map-the-clubs-tax-categories-xero-setup). That clears
  the warning.
- Or choose a revenue account for **Goodwill & Write-Offs**, if your
  accountant prefers goodwill shown as a reduction of income.

The check reads the chart of accounts the app last stored, not Xero, so use
**Refresh Xero reference data** on the mappings card after changing an account
in Xero. It takes Xero's tax rates from the app's copy, which is up to 15
minutes old; once the copy is older, the check reads the rates from Xero again.
It says nothing about an account that chart does not list, or a line whose
account comes from a Xero item.

The tax code check looks only at today's treatment. Bookings made under an
earlier treatment still use that treatment's tax code on their later edits,
credit notes and refunds, so keep an earlier code active in Xero while such
bookings remain: archiving it makes those documents fail in Xero.

### Map the club's tax categories (Xero Setup)

Once Xero is connected, the **Tax categories** card sits under the account
mappings on **Xero Setup**'s **Account mapping** step, and on **Finance →
Xero**. It maps each of the club's four tax categories to a tax rate your own
Xero organisation provides, so the app never assumes a Xero tax code:

| Category | Where its Xero tax rate comes from | Used by |
| --- | --- | --- |
| Sales tax on income | The **Finance → GST** page, read-only here | Bookings, subscriptions, fees and their credit notes |
| Sales tax on expenses | This card | A Stripe fee sent to Xero whose GST is recorded as input GST ([Post Stripe fees and payouts to Xero](#post-stripe-fees-and-payouts-to-xero)); a goodwill credit note line on an expense account (#5917) |
| Exempt | This card | A spent opening credit coded to the Opening Credits liability account; a Stripe fee sent to Xero with no input GST claimed |
| Zero rated | This card | Nothing yet |

1. A Full Admin chooses **Map** on a category, picks a rate and saves. Other
   finance admins see the card read-only. Each picker offers only rates that
   are active in Xero and suit the category: Exempt and Zero rated must be 0%,
   and Sales tax on expenses must be usable on expenses.
2. **Clear** removes a mapping. Saving and clearing are both in the audit log.
   **Exempt** cannot be cleared while the **Opening Credits** account is
   mapped and the club is, or is scheduled to be, GST-registered: unset that
   account on the account mapping first. That holds while Xero is disconnected
   too, so the mapping is still there when you reconnect; only a mapping
   chosen in a different Xero organisation from the one connected now clears.
3. A mapping belongs to the Xero organisation it was chosen in. If you connect
   a different organisation, the card and the health check say so; map the
   category again.

While the club is not GST-registered, Xero documents carry no tax and no
category is used. While it is, a line in a category that is not mapped — or
whose rate Xero has removed, made inactive or changed so it no longer suits the
category (an Exempt rate edited to a non-zero percentage, say) — is held back
with an error, not sent with a guessed code. **If your club is GST-registered and is moving in
with opening credits, map Exempt before you map the Opening Credits account.**
The account mapping refuses to save **Opening Credits** until you do, and
refuses it on an account another mapping already uses, naming that mapping.
Likewise, map **Sales tax on expenses** before you choose an expense account
for **Goodwill & Write-Offs** (#5917). A
spent opening credit that cannot be sent waits in the Xero queue with a message
naming the category, and is tried again by itself every few minutes; where it
is part of a card booking's invoice operation, that operation fails with the
same message and is retried by hand once the category is mapped
([Moving in](moving-in.md#6-credit-post-the-opening-credits)).
Nothing changes on upgrade: until you map a category, every document is sent
exactly as before. How it works:
[`INV-CONFIG-008`](../invariants/product-configuration.md#inv-config-008).

**The app checks a rate against its own copy of Xero's tax rates, which can be
up to 15 minutes old** (#5375). When the app sends a line in a mapped category,
such as the Exempt line of a spent opening credit, it reads Xero's tax rates
from a copy it keeps for up to 15 minutes (`CACHE_TTL_MS` in
`src/lib/xero-tax-rates.ts`); it does not ask Xero each time. So for up to 15
minutes after a rate is changed or archived in Xero, the app can still send a
line with that rate. Once the copy is renewed, a line with that rate is no
longer sent: it waits in the Xero queue or, on a card booking, the booking's
invoice operation fails, as described above. This card, the **Finance → GST**
page and the Xero health check also read a copy of that age, so
they can take as long to show the change. A save does not use a copy: mapping
a category on this card, saving a GST-registered treatment, and the Exempt
check made when the **Opening Credits** account is saved each read Xero's
rates fresh. A copy belongs to the Xero organisation it was read from, so
after you connect a different organisation it is not used.

### Resume the club's GST figures after Xero changed them

A new booking invoice, a booking change's supplementary invoice and a booking
change's credit note tell Xero the GST on each line, shared out from the club's
own figure, so Xero's GST and the club's records agree to the cent. On a
change, each line's GST is within a cent of that line's own GST at the club's
rate; a change whose GST cannot be shared that way goes with Xero's
own GST, and the app records why. After each one is raised (and each
booking invoice updated), the app checks Xero kept it.

A document can be sent twice: a first try that got no answer from Xero (a
timeout, or Xero was down), then a second. If the two tries carried different
GST figures (the first went while paused, say), Xero may be holding the first
try's document, so its GST differing from the second try's does not by itself
pause the overrides. For a booking change's invoice or credit note, a first
try Xero refused does not count: the second is checked like any other.

If Xero changed the GST on any line, the app pauses: new invoices and credit
notes go to Xero without the club's GST figures and Xero works the GST out
itself. **GST overrides paused** appears on the Finance dashboard and in the
Xero health check, and the **GST overrides** card on **Finance → Xero** lists
each flagged document by kind ("Invoice", "Supplementary invoice" or "Edit
credit note") with the GST sent and the GST Xero holds on each line.

1. Open each listed invoice or credit note in Xero and check its GST.
2. On the card, tick **I've checked these in Xero** and write what you
   found.
3. Choose **I've checked these, resume**. This needs finance edit access.

Resuming changes nothing in Xero and re-sends nothing; the next new invoices
and credit notes carry the club's figures again. Documents sent before this
was released (#5473), or while paused, keep the GST Xero worked out, which can
differ from the club's records by a cent or so a line; the app does not
correct them. Check that treatment with the club's accountant.
Combined group settlement invoices, refund notes and account-credit notes
still let Xero work out their GST. An invoice flagged after you opened the card
keeps the pause on until it is checked too. How it works:
[The journal's GST on each line](../xero/ARCHITECTURE.md#the-journals-gst-on-each-line-5208).

### Raise an extra invoice by hand

A booking change can have its own extra invoice in Xero. When the app refuses to
send one, or cannot tell whether Xero has it, you may have to raise it yourself.
Follow this order, so that no failed one can be sent again beside yours
(ALP-1179).

1. Open **Xero Operations** and find every operation for the booking change. If
   one is queued, running or waiting for a card payment, raise nothing by hand
   yet. Wait for it to finish.
2. Press **Mark non-replayable** on every failed one. If the app refuses, a
   retry of that invoice is on its way or has just run: do what the message
   says, then start again. Leave a
   **PARTIAL** one alone: its invoice is already in Xero, and **Retry** only
   records its payment.
3. Look in Xero at the invoices for the booking. Compare them with what the
   change should bill. See below about an amount settled later.
4. Raise by hand only what is missing. If the member has already paid by card,
   never ask them to pay again.
5. Once the change's full amount is billed, and not before, press **Resolve
   (fixed in Xero)** on every failed operation for that change. The app asks where
   the change was billed: give the invoice's number if it is in Xero, so the app
   can match the member's payment to it, or say the change was billed another way
   (ALP-1198, ALP-1295). Give one invoice's number once. On the change's other
   failed operations, say it was billed another way.

If a message tells you to **Retry** an operation, do that instead. Do not mark it,
or any other operation for that change: a mark cannot be undone.

**What a mark stops, and what it does not.** It stops that one invoice from being
sent again, by **Retry**, **Retry all** or the queue. If the same invoice is
already waiting for a card payment, it is stopped when its turn comes and shows as
a failed operation: raise it by hand if it is missing. A few failed operations
stopped before the app had settled what to send. Marking one of those stops
whichever invoice for that change's total is waiting in the same way.

It also stops **Retry** of any failed invoice for the same change at another
amount (ALP-1258). For example, Xero refuses a $90 invoice, then $30 more settles
and Xero refuses the full $120 too. You raise the $90 by hand and mark it. A
**Retry** of the $120 would bill the $90 twice, so the app refuses it and says that
an officer marked an earlier part. Mark the $120 non-replayable too, look in Xero,
and raise the missing $30 by hand. An amount the app billed alone, on an invoice of
its own, can still be retried until you resolve the change's own invoice.

**If you marked an invoice but nobody raised it.** The app cannot tell, and a mark
cannot be undone, so that amount is yours to bill by hand. First wait for any
operation for the change that is queued, running or waiting for a card payment: it
may still bill the amount. Then look in Xero to be sure the invoice is not there.
Mark every failed operation for the change non-replayable, then raise by hand
everything that is missing: in the example, the full $120. Then press **Resolve
(fixed in Xero)** on each of them.

**What happens to an amount settled later on the same change** (ALP-1225). Your
mark, or **Resolve (fixed in Xero)**, means that part is yours to bill. The app
never adds it to a later invoice. It bills the later amount alone, on an invoice
of its own, only where all of these are right:

- the amount is settled as a new invoice, not on the member's card request;
- the app knows the amount of every invoice for the change, marked or sent;
- those amounts come to exactly what the change bills before the new amount.

For example, Xero refuses a $90 invoice. You raise the $90 by hand and mark the
operation non-replayable. A $30 amount settles later, so the change now bills $120. The app
sends one invoice, for $30.

In every other case it sends nothing and records the new amount for an officer in
the booking's history. The entry says that an earlier part was marked. Look in
Xero first for what was billed by hand, then raise only what is missing.

After **Resolve (fixed in Xero)** on the change's own invoice, the app refuses a
later review of that change as money owed, and says to collect that amount another
way. It refuses to retry a later amount's own failed invoice too, because the full
amount was billed by hand. It also refuses to resolve while any invoice for the change is queued or being
sent, one for a later amount included.

An invoice already queued when you press **Mark non-replayable** on another one is
not changed by it. That includes a late card payment's invoice that a **Retry** put
back on the queue. Any other **Retry** of the change's own invoice looks for your
mark once more just before it sends. If it finds one it sends nothing, and the
operation goes back to failed with the same message. A **Retry** already past that
last check still goes. So look in Xero again once nothing for the change is queued or
running, and after any later amount on that change settles.

**When the app asks Xero again by itself.** Where Xero never answered, and
another amount on the same change settles within 5 minutes, the app asks Xero
once more for that same invoice. It bills the new amount only if all of these are
right:

- the invoice stored for that attempt is word for word what was sent, and nothing
  it is made from has changed since;
- the request still goes under the same key, for the same booking change;
- the invoice went to Xero before the new amount was settled, and its total leaves
  room for the new amount within what the change bills;
- the invoice Xero answers with is authorised or paid, is for the same contact,
  and has the same total and the payment that was expected;
- the app has linked that invoice to the booking change, and the link still stands.

If any one of them is wrong it bills nothing more and records the new amount for
an officer. It compares nothing else.

If the app stops while it is asking, that attempt stays as running, and later as
stuck, in **Xero Operations**. It then says which settled amount was waiting on
it. Look in the booking's history and at its invoices in Xero before you bill that
amount: it may have been billed, or left to an officer, already. Two gaps remain. If
the app stops after Xero answered but before the new amount got its invoice, the
finished row says nothing. And if you **Retry** the stuck attempt, the new attempt
does not repeat the note, so write the amount down first.

### Resolve a booking's failed invoice

When a booking's own invoice fails, put right what stopped it and press **Retry
in background**. If you make the invoice in Xero by hand instead, tell the app
which one it is. Until you do, the app cannot match the member's payment to it,
and a booking whose beds are held for a bank transfer is cancelled when the hold
runs out, even if the member has paid.

1. Make the invoice in Xero, for the member's own contact and for exactly what the
   booking is worth now, before any account credit on it. Approve it. Where the
   box in step 3 shows an amount, use that amount unless it offers both.
2. Straight away, before you wait for any payment, open **Xero Operations** and
   find the failed operation.
3. Press **Resolve (fixed in Xero)** and give the invoice's number. The app checks
   it in Xero, links it to the booking, and picks up any payment already on it.

If the booking needs no invoice, or was billed another way, choose **No invoice is
needed, or it was billed another way**. The app then matches no payment in Xero to
the booking, and a bank transfer hold still runs out. If **Xero Operations** lists
another failed invoice for the same booking, resolve that one the same way, and do
not press **Retry** or **Retry Active Failed** first: either would send it. Where Xero never answered,
the app does not offer that answer, because the invoice may be there: give its
number, or press **Retry in background**. An operation marked non-replayable has no
Retry, so it takes either answer. A number lifts that mark, because the app then
only reads your invoice and sends none.

**If Retry failed too**, look for the first invoice in Xero even if the latest
error says the app could not connect. When the app remembers an unanswered
send, it accepts that send's total or the booking's worth now. Where Xero never
answered a Retry either, that Retry's total is accepted too. Give the
number of the invoice that stands. The app works out the difference from that
invoice. If another operation already names it, finish linking it with **Retry
in background** on that operation. If two invoices stand, ask the treasurer to
check both and their payments before doing anything else.

An older Retry may have replaced the only record of the first send. The app
then checks the latest request and answer alone. If it refuses the right number
because the booking changed, do not remove a payment, void the invoice, choose
**No invoice is needed** or retry. Ask the treasurer to check what was billed
and paid before the hold expires.

**If you resolved one before this was released** (ALP-1295). The app asked only for
a reason, so it does not know which invoice you made, and the number cannot be
added to that operation now. Look in Xero for the booking's invoice. Once the
member has paid it, [record the payment on the booking by
hand](payments.md#record-a-payment-made-in-cash-or-by-an-off-xero-bank-transfer),
before any bank transfer hold runs out: a booking cancelled by the hold cannot be
marked paid. Do not force sync the booking: that sends a second invoice. A
booking change's extra invoice resolved that way is the same: look for its
payment in Xero yourself.

## Settings reference

| Area | What it does | Notes / constraints |
| --- | --- | --- |
| Connect / Disconnect Xero | Establish or remove the operational Xero connection | Finance edit; disconnect stops invoicing/reconciliation/paid-status |
| Contact Sync / Targeted force sync | Broad or single-record contact link/repair | Finance edit |
| Membership Status Refresh | Refresh current-season paid status from Xero | Also a daily cron; linked members only |
| Xero Operations | Filter and page outbound work; retry / reset / mark non-replayable / resolve it | Dataset Reset keeps the section and Inbound state; write actions need finance edit and are idempotent |
| Inbound Events | Filter and page stored webhooks; replay an event | Dataset Reset keeps the section and Operations state; Replay needs finance edit |
| Xero Setup → Mappings | Account/item code mappings and hut/joining fee item codes | Finance edit; joining-fee amounts live in [Fees](fees.md); Age-up Credits falls back to Subscription Income while unset |
| GST (Finance → GST) | Record the club's GST periods, and where the GST on Stripe's fee is recorded | Full Admin only; on its own page, linked from here; checked against Xero; bookings already made keep their treatment; fee tax already in the journal stays as posted ([guide](gst.md)) |
| Tax categories | Map Sales tax on expenses, Exempt and Zero rated to Xero tax rates; shows Sales tax on income | Full Admin only; shown once Xero is connected; checked against Xero |
| Stripe fees and payouts | The start date from which Stripe's fees and payouts post to Xero, and the Stripe supplier contact; previews what would post | Finance view to read and preview, finance edit to save; shown once Xero is connected; the start date is locked in this release ([steps](#post-stripe-fees-and-payouts-to-xero)) |
| Member grouping | Grouping mode + rules, dry-run, bulk re-sync | Finance edit; never auto-re-groups; runbook-driven cutover |
| Members with no Xero contact | Dry run over unlinked members, then create or link in small batches | Finance edit to create; needs a Contact Sync first; schools and ambiguous rows are never acted on; the batch size is shown on the button |
| API budget / Usage | Daily call volume, rate limits, recent failures | Read-only meter |

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Saving **Account mapping** says **Unknown membership type**, or that a membership type was deleted while you were editing | The save names a membership type that no longer exists: it was deleted or merged, in another tab or by another officer, after this page loaded | Reload the page and save again. The reloaded form has no cells for the deleted type, whose item codes went with it (#5628) |
| Only the Connection panel shows | Xero is not connected | Click **Connect Xero**; the sync/health panels appear once connected |
| Xero Setup's **Connect** step cannot confirm the organisation name | The one read that fetches the name failed — Xero was busy, briefly unreachable, or the authorisation is no longer accepted | The step now says which of those it was and what to do. **Xero needs re-authorising**: disconnect and connect again (no button is offered, because retrying cannot fix it). **Xero's daily limit reached**: the cap resets at midnight UTC (about midday in New Zealand); **Try again** is still offered, since the reset may land while you are on the page. **Per-minute limit / could not reach Xero**: press **Try again**. Each press makes at most one fresh call — nothing retries by itself, so it never spends Xero calls you did not ask for |
| The Connect step says **your admin role cannot read the Xero organisation details** | Your role has no finance access | Ask a full admin to finish the step, or to give your role finance access. No **Try again** is offered, because it cannot help |
| The Connect step says **your sign-in has expired** | The session went, not the permission — nothing is wrong with your role or with Xero | Sign in again (another tab is fine), then press **Try again**. Nothing entered in the wizard is lost |
| The Connect step shows the organisation as **"the last organisation we saw"** rather than a green tick | The name came from cache because the live re-check failed — most often because the club revoked this app inside Xero's own **Connected apps** screen, which leaves the stored connection looking healthy | Treat the name as unconfirmed. Follow the warning above it: usually disconnect and connect again, re-authorising the app in Xero |
| Operations/events are read-only ("… can view Xero operations but cannot retry…") | Your finance role is view-only | Ask a finance-edit admin |
| The Xero check on System Health says goodwill credit notes use an expense account and **Sales tax on expenses** has no usable Xero tax rate | A goodwill line on an expense account carries the Sales tax on expenses rate, which is unmapped or mapped to a rate Xero does not allow on expenses, so those notes cannot be sent (#5563, #5917) | Follow [the Goodwill & Write-Offs warning](#change-the-clubs-gst-treatment): map **Sales tax on expenses** to a rate usable on expenses on the Tax categories card, or choose a revenue account for **Goodwill & Write-Offs** |
| Saving the account mappings says a goodwill line **needs the Sales tax on expenses tax category** | The club is, or is scheduled to be, GST-registered, the account goodwill credit notes would use (the **Goodwill & Write-Offs** one, or **Hut Fee Refunds** while goodwill has none) is an expense account, and Sales tax on expenses has no usable rate (#5917) | Map **Sales tax on expenses** on the Tax categories card, then save again; or choose a revenue account for **Goodwill & Write-Offs** |
| Saving the account mappings says the goodwill account **is not listed with a class** in the chart of accounts | The account goodwill credit notes would use is not in the connected organisation's chart with a class, so its tax cannot be decided (#5917) | Use **Refresh Xero reference data**, then choose an account the chart lists |
| Clearing **Sales tax on expenses** says it **is in use** | Goodwill credit notes use an expense account and can still carry GST: the club is, or is scheduled to be, GST-registered, or a refundable booking or an unsent goodwill grant was made while it was, so each one carries that rate (#5917) | Choose a revenue account for **Goodwill & Write-Offs** first, or map Sales tax on expenses to another rate Xero allows on expenses |
| An outbound operation is stuck **Failed** | A push failed and needs a replay (or was fixed directly in Xero) | **Retry in background**, or **Resolve (fixed in Xero)** with a reason. A booking's invoice also asks for [the number of the one you made](#resolve-a-bookings-failed-invoice), and a booking change's [where it was billed](#raise-an-extra-invoice-by-hand) |
| The start date on **Stripe fees and payouts** is disabled and the card says posting cannot be switched on in this release | The Xero documents the app would send have not yet been checked against a recorded Xero sandbox | Nothing to fix. Choose the contact and run the preview now; a later release unlocks the date ([steps](#post-stripe-fees-and-payouts-to-xero)) |
| Saving a start date on **Stripe fees and payouts** says what would post has changed since the preview was read | A fee or payout arrived, or Xero's lock date moved, between the preview and the save | Nothing was saved. Read the new preview, tick the confirmation and save again |
| The Xero check on System Health says Stripe payouts are **held because their period is locked in Xero** | A payout or payout return is dated on or before Xero's lock date, so it was not sent; a payout is never re-dated | [Answer the held payout](#post-stripe-fees-and-payouts-to-xero): unlock the period and **Retry**, or **Resolve (fixed in Xero)** with the hand entry's date and amount. While posting is switched off, **Retry** sends nothing new: it adopts the document if Xero already holds one, and otherwise cancels the posting; enter a cancelled one by hand, as the check says |
| **Retry** on a failed extra invoice for a booking change is refused | The app refuses a retry it can see would bill the same charge twice, or only part of it (ALP-1119). Another invoice for the change is on its way or waiting for the member's card payment, was marked as made by hand, or is already in Xero; a larger request for the change failed, was sent or closed without an invoice; or the amount first queued was withdrawn, marked non-replayable or lost. It also refuses where Xero never answered an earlier attempt, so that invoice may already be there (ALP-1125) | Do what the message says: wait, retry the operation it names, or check the invoice in Xero and bill any difference by hand. Before you raise anything by hand, follow [the order for raising one by hand](#raise-an-extra-invoice-by-hand). If the member already paid by card and has not been refunded, never ask them to pay again: record in Xero only what it does not show. Only where the message offers it, and **no payment is recorded** on an invoice for less than the full charge, you can instead void it there, let the app record the void, and press **Retry**: the full amount goes out. Never void one with a payment recorded on it: the retry could record that payment twice |
| **Retry** on an extra invoice says an earlier attempt **may already be in Xero** | Xero never answered an earlier attempt for the same booking change, so that invoice may be there. Xero remembers a request for about 6 minutes from the first time it hears it. The app can repeat the same request safely for the first 5; after that a repeat could be a second invoice (ALP-1154). If another amount for the change settles in those 5 minutes, the app does that once by itself, and bills the new amount only when Xero's answer is right on every point listed under [that section](#raise-an-extra-invoice-by-hand) (ALP-1179). It sends nothing else for that change, and a retired invoice is not brought back beside it when a late card payment arrives. Waiting does not change the answer | Follow [the order for raising one by hand](#raise-an-extra-invoice-by-hand): mark first, then look in Xero, then raise only what is missing. Where a message or an audit record says the app **may still send an invoice for this booking change by itself**, raise nothing by hand while an operation for that change is queued, running or waiting for a card payment. Wait for it to finish, then check Xero |
| A failed extra invoice says **The app did not send this extra invoice to Xero** | Just before sending, the app found another invoice for the same booking change on its way, in Xero, or possibly in Xero, or it could not finish that check (ALP-1125). Nothing was sent by this attempt | Follow the message on the row; it is shown in full. Where it says the app **could not finish its last check**, wait a few minutes and **Retry**. Otherwise compare the invoices in Xero with what the change should bill before you mark the row resolved, and follow [the order for raising one by hand](#raise-an-extra-invoice-by-hand) if something is missing |
| A **REVIEW** operation, `PRIMARY_INVOICE_REFUND_NOTE_REFUSED`, says a refund of a cancelled booking has no credit note | The booking was cancelled before it had its invoice. The invoice was raised later with the whole card payment on it, but the app would not queue the refund's credit note, because a refund note on that payment was resolved by hand and its amount cannot be read (ALP-1294) | Look in Xero for a credit note for the refund. If there is none, raise it against the invoice and record its refund from the Stripe account. Then choose **Resolve (fixed in Xero)** |
| A **REVIEW** operation, `PRIMARY_INVOICE_CARD_MONEY_LEFT_OFF`, says some of a cancelled booking's card money is not on its invoice | The invoice was raised for less than the card payments: part had been refunded for a change made before the invoice, or more was paid for a change made while it was being raised (ALP-1294) | Compare the card payments and refunds in Stripe with the payments on the booking's invoice, receipts and credit notes in Xero, and put the difference right in Xero. Then choose **Resolve (fixed in Xero)** |
| **Retry** on a booking's failed invoice answers **No invoice was created: this booking was cancelled**, or **was paid with account credit** | Nothing had been paid when the booking was cancelled, or it was paid wholly with account credit and the member got all of it back. So nothing is owed, not even a change fee, and the app raises no invoice and emails nobody (ALP-1294) | The operation is closed. If Xero never answered an earlier attempt, the app has looked there for an invoice with the booking's reference and found none; one that is there keeps the operation open instead (ALP-1270). A cancelled booking that had been paid by card, or whose credit the club kept in part, still gets its invoice, without an email, because Xero needs it to show the money the club kept and to hang the refund's credit note on |
| A **REVIEW** operation, `PRIMARY_INVOICE_UNMATCHED_CASH`, asks you to check a payment on a booking's primary invoice | You gave the number of an invoice the app had no record of, and it already held money that does not carry the reference of the booking's card payment (ALP-1198). The app counted that money as part of the card payment, so the invoice is not paid twice, and the operation says whether it recorded the rest: it may have, there may have been none left to record, or it could not confirm that Xero took it. If the club no longer held the card payment, because it was refunded, the app recorded none, and the operation says so | Look at the payments on the invoice in Xero. Where the operation could not confirm the rest and it is not there, press **Retry in background** on the invoice's own operation. If the money already there is the same card payment typed in by hand, nothing is wrong. If it is separate money, such as a bank transfer, the member has paid that much more: put the payments right in Xero, then refund it or keep it as credit if it is not owed. Then **Resolve (fixed in Xero)** |
| A **REVIEW** operation, `PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT`, asks you to check a payment the app took as the card payment | An officer pressed **Retry** on a booking's invoice whose card payment was missing. The invoice already held a payment of exactly that amount, but without the card payment's reference, or another card payment for the booking could have the same one (ALP-1312). The app closed the operation and sent no second payment. The operation gives that payment's date | Look at the payments on the invoice in Xero. If that payment is the card payment typed in by hand, nothing is wrong. If it is separate money, such as a bank transfer, the card payment is missing: record it on the invoice by hand from the Stripe account. If the invoice has no room for it, the member has paid too much: refund the extra or keep it as credit. Then **Resolve (fixed in Xero)** |
| A booking's invoice says **Xero answered with a card payment that is no longer on the invoice** | **Retry** sent the missing card payment, and Xero answered with one that is not on the invoice: most likely the same payment, deleted there a few minutes ago. Xero repeats its first answer to a request for about 6 minutes (ALP-1312). Nothing was recorded | Wait ten minutes, then press **Retry in background** again |
| A booking's invoice says **Xero accepted the card payment, but the app could not read the invoice afterwards** | The payment is probably in Xero, but the app could not check, so it recorded nothing (ALP-1312) | Press **Retry in background**. The app looks for the payment on the invoice first, and does not send it again if it is there |
| A failed operation says **Xero did not answer in time** | The request went out and no clear reply came back, so the document may be in Xero. The connection may have dropped, Xero may have answered with an error of its own (ALP-1270), or the app ended the request: it does so after 60 seconds without an answer (ALP-1198), and an extra invoice's after 30 (ALP-1154). A request Xero refused, or that never reached it, does not say this | **An extra invoice for a booking change** (the same steps where its row says **Xero had a problem on its own side**): follow [the order for raising one by hand](#raise-an-extra-invoice-by-hand): mark first, then look in Xero, then raise only what is missing. Do not mark the row resolved just because you find an invoice there; the row may be the only sign that part of the charge is still unbilled. **Retry** is refused where the invoice may be there, because the member could be billed twice. If the row says that what failed was only a lookup, this attempt raised nothing: **Retry in background** in a few minutes. **Any other document:** the row says what to do, and the app also emails the officers once about it. Look for the document in Xero first. If it is there, use **Resolve (fixed in Xero)**. For a **booking's invoice** the box asks for its number: the app checks that invoice in Xero, links it to the booking and picks up any payment already on it. An invoice whose reference names another booking, or is the one the app gives an entrance fee or a subscription, is refused; one with no reference, or your own words, is taken. The operation leaves the failure list once that is done; if the linking fails, **Retry in background** finishes it. Until then the booking cannot be recorded as paid by hand. For a credit note behind a member's credit the box asks for its number too, so the credit can be spent. A note already refunded in Xero, or partly used elsewhere, is refused. If the document is not there, **Retry in background**. Xero ignores a repeat for only about 6 minutes, so a retry without checking can make a second document. **Where the app can look for itself** (a credit allocation, an entrance fee, a subscription, an age-group change's credit, a Stripe posting), the row says to press **Retry in background** straight away: the app looks in Xero first and makes nothing twice. **Resolve** is refused for an entrance fee, a subscription and an age-group change's credit, because the app would not know which document is the member's. **A change to something already in Xero**, such as an updated invoice, says to press **Retry in background** straight away too, because doing it twice makes nothing twice. **A row marked non-replayable** has no Retry: finish it in Xero by hand if it is still needed, then **Resolve** it (ALP-1270), with the number of a booking's invoice. Not a **REQUEUE** row, which only records a Retry: follow the steps on the latest operation for the same record that says Xero did not answer. **Retry on a credit note** sends it again as a new operation. If Xero does not answer that one either, act on the new operation only: **Retry** on the earlier one is refused and names it, and settling it settles both. **Where the row is PARTIAL**, the document is in Xero already: look for the step that did not finish, such as the payment on the invoice. Until you settle the row, the app sends no other copy of that document by itself, a payment's other refund credit notes wait, and **Retry all** leaves the row out. **If the booking changed meanwhile**, the app deals with the difference once the invoice is linked, as it does for any booking invoice. If the booking was cancelled meanwhile, it raises a **REVIEW** operation for the whole invoice. If nothing is owed on the cancelled booking, **Retry in background** looks in Xero for the booking's reference first. It closes the operation if no invoice is there, and otherwise asks for the invoice's number (ALP-1270). **A group's combined invoice** cannot be resolved: if it is in Xero, void it there, moving any payment on it first. Then, whether it was there or not, press **Retry in background**, at least 10 minutes after it failed; the app then raises the invoice the group needs now, if it still needs one (ALP-1198) |
| After a Xero outage, **Retry all** leaves some operations out | Xero answered those with an error, or the connection dropped, so what they sent may be there. The app stops sending for two minutes each time and keeps the rest queued, so an hour's outage usually leaves a handful of rows: about 4 on a quiet day, 12 with a booking every five minutes (ALP-1270) | Settle each by the steps on its row, one at a time: look in Xero, then **Resolve (fixed in Xero)** or **Retry in background**. Everything still queued goes by itself once Xero is back |
| A part-finished extra invoice says **This invoice is already in Xero** | Xero raised the invoice, but recording its payment there did not finish (ALP-1154) | Check the invoice in Xero. If the payment is on it, use **Resolve (fixed in Xero)**. If not, **Retry in background**, which records the payment and raises no second invoice |
| A failed extra invoice's explanation adds **Xero never answered an earlier try of this invoice** | The row's latest error is something else (a contact Xero refused, for example, or Xero refusing a repeat whose wording changed because another share of the change was settled meanwhile), but an earlier try, on the same row or on the one this Retry repeats, went out and got no reply, so the invoice may already be in Xero (ALP-1154) | Check Xero for the invoice before you fix the error shown or retry. Before you raise anything, follow [the order for raising one by hand](#raise-an-extra-invoice-by-hand) |
| A failed extra invoice says **The app could not connect to Xero** | The connection never opened, so this try sent nothing (ALP-1154) | **Retry in background** in a few minutes. If the row adds that Xero never answered an earlier try, follow the row above first |
| A failed extra invoice says **Xero saw the same request key used for a different request** | Xero holds this invoice under the wording first sent, and a share settled since may have changed it, so what is there may bill too little (ALP-1154) | Do not mark it resolved because you find an invoice. Follow the steps above for an extra invoice that Xero did not answer in time |
| **Mark non-replayable** on a failed extra invoice for a booking change is refused | The same invoice is already queued or being sent again, or was while you pressed it, so the mark would not stop it. Nothing was marked (ALP-1119, ALP-1179) | The message says which it is. Wait for one still going to finish. If it looks stuck, use **Mark failed** on it. Then check Xero and press it again if the operation is still failed |
| **Resolve (fixed in Xero)** on a failed extra invoice for a booking change is refused | Another invoice for the same change is queued, running or waiting for the member's card payment, or ran while you pressed it. Resolved means the money was billed by hand, so that one could bill it again. Nothing was marked (ALP-1179) | Wait for the operation the message names to finish, then check Xero before you resolve this one |
| Either mark on a failed extra invoice says **the booking system is busy right now** | Something else is working on the same booking change (ALP-1179) | Nothing was marked. Wait a moment and press it again |
| A resolved credit note says **the app does not know this credit note's number** | The note stands behind a member's credit, and it was resolved before the app asked for its number (ALP-1198). The credit cannot be used in Xero without it | Find the credit note in Xero and give its number on that row |
| **Resolve (fixed in Xero)** on a failed refund credit note asks for a credit note number, or refuses the one you typed | The app records which Xero credit note stands for that refund, so one note never records two refunds (#4421) | Type the number of the note you made for this refund, as Xero shows it (for example `CN-0123`). A number with a space before or after it is refused: remove the space. It must be approved or paid, for the amount the box shows, the booking's Xero contact (the member's, or the organisation's) and the currency of the booking's invoice (with no invoice, the one your Xero organisation keeps its books in), allocated to no other invoice, and not already recorded here; the box says which check failed. If a retry of the job ran meanwhile, wait for it and check Xero first ([Payments guide](payments.md#resolve-a-refund-credit-note-xero-could-not-raise)) |
| **Resolve (fixed in Xero)** on a failed refund credit note says the app cannot read its amount | The job's stored amount is unreadable, so no note can be checked against it, and **Retry** refuses it too (#4421) | Use **Mark non-replayable** on it (it stops re-runs; the row stays listed) and ask the treasurer what Xero needs for that refund. Don't also make a credit note by hand |
| **Resolve (fixed in Xero)** on a failed refund credit note says a later run already made its note | A retry of it, or another run of the same note, already raised its credit note in Xero (#4421) | Nothing to resolve: that note records the refund. Don't make another by hand; if you did, ask the treasurer whether to void it. If that earlier note was later voided in Xero, follow the voided-note task on the treasurer's refund list instead |
| A failed operation is marked **Needs an answer** and says it was resolved by hand, but nobody has said whether its invoice was made | It is the reversal invoice of a failed card refund. How much credit the payment's other refunds need in Xero depends on whether that invoice exists (ALP-1102) | Look in Xero on the member's contact, then press **Say if it was made**: give the invoice's number, or say no invoice was made ([Payments guide](payments.md#resolve-a-failed-refunds-reversal-invoice)) |
| An operation says **its invoice was voided or deleted in Xero**, so the failed refund's credit note counts again | The invoice that put a failed card refund's money back was voided in Xero, by hand or to fix it (ALP-1160) | If another invoice is live in its place, press **Record its replacement** and give its number, then record its payment into the Stripe account in Xero yourself. If none is and the failed refund's own credit note is still live, Xero stays over-credited by that refund, and its Stripe account short by the same amount: make a new reversal invoice and record it the same way, or ask the treasurer. If that note was voided too, make no invoice, and void any live one made in its place ([Payments guide](payments.md#when-the-reversal-invoice-was-voided-and-made-again)) |
| You voided a failed card refund's reversal invoice in Xero, and its operation shows no **Record its replacement** button | The app has not heard of the void yet (ALP-1160) | Replay that invoice's notice under **Inbound Events**, then reload the operation ([Payments guide](payments.md#when-the-reversal-invoice-was-voided-and-made-again)) |
| A failed operation says **Xero made the invoice for this failed refund, but the app could not record it**, and offers no Retry | The invoice that puts a failed card refund's money back exists in Xero, and the app does not count it. A retry could make a second one (ALP-1102) | Press the link to open it in Xero, then **Resolve (fixed in Xero)** with its number, and record its payment into the Stripe account in Xero yourself. Or void it in Xero, then say none was made ([Payments guide](payments.md#when-xero-made-the-invoice-and-the-app-could-not-record-it)) |
| An allocation is **Failed** with `CREDIT_NOTE_SPENT_OUTSIDE_APP`: "the credit note this allocation needs has only $X left in Xero; it was used outside the app" | The credit note was used in Xero directly (an offset, a payment made against it, a manual allocation) and the app was not told, so it tried to apply credit Xero no longer has. Xero refused the allocation, so nothing changed in Xero | **A booking's applied-credit allocation fixes itself**: the app writes the used credit down, stops counting it as applied to the booking, and closes the failed rows, which leave Active failures labelled "Closed: credit used outside the app". The member's credit balance does not change. The released amount is now unpaid on the booking's invoice in Xero, which is where to collect it from (Xero's receivables); the booking page in the app does not show a balance for a booking that was already paid, and an email asking the member to pay follows in a later release. A failure recorded before this release clears the same way when you **Retry in background** on the booking's applied-credit allocation (or its invoice, on a card booking). **Any other credit-note allocation** (for example a booking change's credit note) still fails and stays: if the use in Xero was a mistake, reverse it there and **Retry in background**. A retry that fails with the same message on an applied-credit allocation means something the app could not account for is involved (for example the credit was used on one of the club's own invoices, which the normal sync handles, or the note is shared by several credits): leave it and ask for help. If you reverse the use in Xero **after** the app has converged, the app gives the credit back by itself within about 15 minutes (see "A credit note used or un-used in Xero") |
| A Xero sync alert says **the refunds Xero accounts for on a bank-transfer payment add up to less than the refunds the club recorded on it** | Xero is short a refund credit note for money the club has paid back. The alert names the payment, its booking and, when Xero gave one, the credit note whose change raised it. The app kept its own record of the refunds. It is not raised while a refund credit note for the payment is still waiting to be sent to Xero (or failed and can still be retried), nor while the nightly job will settle a voided one by itself, and an invoice correction (a price cut) counts beside the recorded refunds, so none of these makes Xero look short. When a bank-transfer payment is recorded paid, the booking's staff timeline shows **Bank-transfer refunds kept above what Xero shows**, and the alert is sent once even if the app stopped part-way: it stays owed until it reaches an admin or waits in the email retry, and the hourly limit on other Xero alerts does not hold it back | The alert's advice, in its own words: "A refund on this payment may have no Xero credit note of its own: a later refund can be counted under the payment's first refund note instead of getting its own. Check the booking's invoice in Xero and raise a credit note by hand only for a refund whose credit note was never raised. Never raise one by hand for a refund whose credit note was voided in Xero: a voided note is handled on the treasurer's refund list or on Stuck States, and once it has been answered there, any replacement note comes from that answer." Open the booking's invoice in Xero and compare its refund credit notes with the refunds on the booking. A note you raise by hand is not linked to the payment in the app, so the alert can come back when the payment's other notes change in Xero: check your note is there and carry on. The payment's refunded total stays at the club's own record unless an older version had already lowered it; see [the deploy note](../xero/ARCHITECTURE.md#a-later-refund-folded-into-the-first-note-4230) |
| A credit note voided in Xero still looks live here | The Xero app is not subscribed to Credit Notes, or the void was delivered before credit-note events were reconciled | In the Xero developer portal (**My Apps → your app → Webhooks**), tick **Credit Notes** as well as Invoices and Contacts. Then open **Inbound Events**, filter Category to CREDITNOTE, and **Replay** the void. A later void is recorded on its own. A payment's voided refund note is then switched off, whatever the payment, and the payment's refunded total is recounted. Replaying the same void again recounts it again and does not undo or re-adopt anything, though it may send the refund divergence alert again. A refund request's own voided note is switched off too, but the sync itself moves no refunded total: that night's follow-up takes a bank-transfer refund back out. An internet-banking payment's voided refund is then handled each night as [Voided bank-transfer refund notes](../xero/ARCHITECTURE.md#voided-bank-transfer-refund-notes-4162) describes |
| A membership subscription invoice operation is **Failed** with "Membership subscription charge not found: [REDACTED]" | A fault before this release (#3971): the job lost the charge it was meant to invoice, so the member was never invoiced | Press **Retry in background** on the row. It goes back to the queue and the next Xero run invoices and emails the member; check the charge in [Subscriptions](subscriptions.md) afterwards. If one charge has several failed rows, only the newest offers the button; the older ones are superseded and need nothing, and show as repaired once it succeeds |
| An operation is stuck **Running** with no Retry button | Its run stopped without finishing it — a worker was interrupted, or (before this release) a requeue failed early | After 15 minutes the row shows **Mark failed**. Use it, fix the cause named in the error, then **Retry in background**. Not for the card payment for credit used in Xero, which an alert says "may or may not be recorded": it is never sent again and has no Retry. Check the booking's invoice in Xero, record the payment by hand if it is missing, then press **Mark failed** and **Resolve (fixed in Xero)** (ALP-1271). If the payment operation is queued or lacks a start time, **Mark failed** is unavailable. Ask your system administrator for help instead. Not for an extra invoice for a booking change that may have reached Xero: check Xero, raise by hand only what is missing (and nothing while another operation for that change is queued, running or waiting), and once the change's full amount is billed mark every failed operation for it resolved (ALP-1125) |
| A **REQUEUE** row says "not marked replayable" | A requeue is never replayed itself. Its error names the original operation and says where that operation now stands | Find the original operation it names. If it is back to **Failed**, fix the cause and requeue it again |
| A **REVIEW** operation, `PRIMARY_INVOICE_OVERBILLED` or `PRIMARY_INVOICE_UNDERBILLED`, says a booking's primary invoice bills more or less than the booking is worth | The booking was changed in the seconds its first Xero invoice was being raised (#3980, `INV-PAY-136`). A shortfall is normally billed automatically on a supplementary invoice; this task appears when the invoice bills too much, or when no change could carry the shortfall — including a change already billed by the invoice for a late card payment the club kept (#4324), when the message asks you to bill only what that invoice does not. The same goes where another invoice for one of those changes is on its way, was already sent, failed and may still be retried, or may be in Xero from an attempt Xero never answered (ALP-1125, ALP-1154, ALP-1257), or where the shortfall's own invoice failed and an officer marked it non-replayable or resolved without giving its number (ALP-1225, ALP-1257). Where you resolve it by giving the invoice's number (ALP-1198, ALP-1295), that invoice bills the shortfall: no task is needed, and there is nothing more to bill. Any other mark raises nothing by itself. After one of those, if the app had already closed a task for that shortfall, the task opens again at the next scheduled run, within about 15 minutes, unless the booking has been cancelled: choose Resolve on it before you bill. If you marked it without giving a number and there never was a task, one appears only if the booking's first invoice operation runs again, and one that has finished normally does not, so bill the difference yourself when you mark it. In each of those cases mark every failed operation for those changes resolved too, once the full amount is billed. It also appears for the whole invoice when you give the number of an invoice the app had no record of and the booking was cancelled meanwhile (ALP-1198), and for what is still due when a booking was cancelled while the app was raising its invoice (ALP-1294). If the club kept some of the card payment, that message says how much: do not void that invoice, because the money belongs on it. The same goes where the club kept some of the account credit that paid for the booking (ALP-1294): the message says how much to allocate to the invoice from the member's own credit notes, and how much to credit. Use more than one note if needed. Raise a new one only for what the member does not hold. The message says by how much and, for an overcharge, how the change was settled (refund paid out, account credit, an unpaid request reduced). Where the app can tell that a card payment no invoice has recorded holds the whole shortfall, it says not to ask the member to pay again. A message without that sentence does not mean nothing was paid: look for a payment, or a card payment receipt, before you ask. **While a shortfall's task is open, the app still tries to bill it**: at every scheduled run, about every 15 minutes, it checks again, and once nothing else can bill those changes it sends the invoice and closes the task. That happens only where another invoice for those changes is withdrawn before it reaches Xero, or finishes with no invoice there; voiding one in Xero does not count. It never happens where no change could carry the shortfall, where another invoice is already in Xero or an officer marked one, or on a cancelled booking; the message says which. The closed task says "Closed by the app, not by a person" and names the operation that sends the invoice; do not bill that one by hand. A card payment for the change that had failed because the invoice was missing goes back in the queue then, and is recorded once the invoice is in Xero, with any part no invoice can take reported to you. While the task is open, a card payment for one of the shortfall's own changes is recorded only if all of it fits invoices already there: otherwise none of it is, so that no part is lost. A payment for any other change does not wait for the task: the part that fits is recorded at once and you are told of the rest. Where another invoice was already sent or marked, that holds too, and the app will not send this one, so resolve the task rather than wait. The exception is a shortfall no change could carry, which the app can never send: there the part that fits is recorded at once. Once **you** have resolved the task, **Retry in background** on the card payment records the part that fits an invoice the app knows of, and tells you what is left. If you **Retry** a failed invoice yourself instead, Retry the card payment's failed operation too once the invoice is in Xero. If you record such a payment in Xero yourself, first choose **Resolve (fixed in Xero)** on its failed operation, or it can be recorded twice. Once **you** resolve the task, the app never bills that shortfall | Check the invoice in Xero. **For an overcharge**, raise a credit note for the amount if one is due, keeping in mind any refund already paid out, then **Resolve (fixed in Xero)**. **For a shortfall**, leave the task open only while another invoice for those changes is on its way, or failed and you are going to Retry it, and look again when that has finished. Otherwise the app will not send this one, so do not wait for it. To bill it by hand, choose **Resolve (fixed in Xero)** FIRST, then bill it, or only the part another invoice does not cover where the message says there is one. Billing first and resolving later can bill the member twice. If Resolve is refused because the app sends the invoice itself, do not bill it by hand. **Retry** is not available on the task: if the app's own invoice failed, retry that operation |
| A booking is under **Failed** operations but not under **Missing invoices** | Its invoice reached Xero before a later step of the same operation failed; the list reads the club's invoice records, not the operation's status | Nothing to raise — do not **Trigger All Missing** for it. Open the booking to see which step is outstanding, then **Retry in background** or **Resolve (fixed in Xero)** on the operation |
| A booking-invoice operation here is **Failed**, part-finished, or stuck **Running**, and you want to know which booking it belongs to | These rows are stored against the payment, not the booking, so the booking is not obvious from this screen | The booking says it itself: a full admin opening that booking sees a warning naming what Xero does and does not have, with a link back to this screen. **Retry in background** or **Resolve (fixed in Xero)** on the operation clears the warning, without touching the booking, the payment or the invoice |
| A member's grouping looks wrong | The mode/rules changed but existing members were not re-grouped automatically | Run the **dry-run diff**, then **bulk re-sync** per the [runbook](../XERO_MEMBER_GROUPING_RUNBOOK.md) |
| A bulk re-sync halted | The daily Xero API limit was reached | Use **Resume re-sync** the next day |
| Subscription paid-status isn't updating | The member has no Xero contact link | Link/create a contact, then run a membership refresh |
| Create/link/unlink/import says the action completed only in part | The provider or canonical member change committed before a later local step failed | Do not repeat the action; reload/try again from the persistent warning, check the current link, then run **Member Status Repair Backfill** when directed. The message also names anything else left unfinished — the member's **Xero record links may still be active** (check them on the member and deactivate any that remain), and the **audit entry may be missing** so the action may not appear in the member's history |
| **Member merge** or **account deletion** is refused for a member whose Xero contact looks fine | An open member CONTACT operation still blocks both, most often a create whose Xero contact was made under a different id | The member's Xero panel and the refusal both name the operation. Open **Xero → Operations**, find it, and either wait for it to finish or use **Resolve (fixed in Xero)** once the contact is correct in Xero. Linking the member to the contact that create actually made closes it by itself |
| The dry run says Xero contacts have never been synced | The local copy of Xero's contacts is empty, so every member would look like they have no contact | Run **Contact Sync** on this page first, then run the dry run again |
| The dry run warns that the cached contact list is old | The counts come from the last Contact Sync, and a contact added in Xero since then looks here like no contact at all | Run **Contact Sync**, then the dry run again, before creating anything |
| Creating is refused because "what would happen has changed" | Something moved between the dry run you reviewed and pressing the button — a contact was found, archived or claimed | Nothing was created. Run the dry run again and review the new plan |
| A row failed saying Xero could not be searched | The search failed for a reason other than the daily limit, so nothing was done rather than risk a second contact for somebody who already has one | Try again later. The member is unchanged |
| A row failed saying Xero already has a contact with this name | Xero will not allow two contacts with the same name, and nothing here decides on a name alone whether it is the same person | Check the contact in Xero. Link this member to it by hand if it really is them, or rename the old contact |
| A member stays in **Needs a decision** after a batch | Nothing is ever guessed for these rows — the batch deliberately skipped them | Read the reason on the row and fix the record it names: split a shared email address, link a contact by hand from the member's Xero panel, or tidy duplicate contacts in Xero |
| A batch stopped part way saying Xero's daily limit was reached | The club has spent its Xero API calls for the day | Nothing is half-done: come back tomorrow, run the dry run again, and carry on. The limit resets at midnight UTC, about midday in New Zealand |
| A row failed saying the Xero contact belongs to a school | That Xero customer is the school's own record, and one Xero customer belongs to one local record | Give the person their own email address, or link them to their own contact by hand. Never re-use the school's contact for a person |
| **Force sync → Contact** for a walk-in owner | Walk-in owners have a placeholder email, so Xero cannot be searched by email for them | It works: the re-sync asks Xero by exact name instead. A live contact with that name is re-linked; only when Xero has no live contact of that name is a new one created |

## Related links

- Back to the [documentation hub](../README.md).
- Feature hub: the [Xero subsystem architecture](../xero/ARCHITECTURE.md) and the
  [Finance dashboard](../finance-dashboard/README.md).
- Sibling guides: [Subscriptions](subscriptions.md), [Payments](payments.md),
  [Internet Banking](internet-banking.md), [Members](members.md).
- Reference: the
  [Xero outbox and reconciliation lifecycle](../STATE_MACHINES.md#xero-outbox-and-reconciliation-lifecycle),
  the [Xero member grouping runbook](../XERO_MEMBER_GROUPING_RUNBOOK.md),
  [operational Xero](../ARCHITECTURE.md#operational-xero) and the
  [Xero member grouping](../../CONFIGURATION.md#xero-member-grouping) reference,
  and the [Xero member grouping invariants](../invariants/integrations.md#xero-member-grouping-e8-1934).

## Pick up a change made in Xero now

After recording a payment, changing a credit-note allocation or voiding a note
in Xero, use **Sync from Xero now** on the member's Xero contact panel or the
booking detail page. These read Xero and reuse the scheduled inbound repairs
and credit-note mirror. The result reports changed financial records (including
subscription status) and contact fields, or **Already in step**. A refund or
hand-back item raised or changed under **Money to settle** counts too, such as a
part-payment review put back on the queue or told of later cash. So does a
settlement notice recorded on a booking, such as one for late cash (ALP-1342).
Refreshing links and caches alone is not counted as a financial change. A failed
sync may have updated some records; retrying is
safe. Finance view-only users see disabled controls; Finance edit is required.
All scopes share an officer rate limit of three requests per minute and record
an audit entry under Xero.

If Xero did not give an invoice's payments in full, a sync that finishes, for a
member, a booking or the whole club, says how many invoices that was, names each
one and never says **Already in step** (ALP-1222, ALP-1342). The app may not have
dealt with every payment on it. Check the invoice in Xero and the bank
statement, or try again later. A sync that could not finish names no invoice:
try it again.

On a booking, a refund note that Xero says does not exist (one raised in
another Xero organisation before a reconnect, say) no longer fails the sync: it
is listed as **Xero has no such note** with a **Retire** button. **Retire**
opens a dialog naming the connected organisation; tick that it is the club's
and the note is not in it, then confirm (you may be asked to sign in again).
The app re-checks the connection and reads the note once more, then records
the link as deleted and recounts the refunded total and refund-note cover as
for a voided note. Only **Undo retirement** can restore it; a later sync alone
cannot. An invoice Xero cannot find is named and
passed over rather than failing the sync, and a retirement whose recount did
not finish is listed again with **Finish recount**.
Opening the dialog and retiring have their own limit of six requests a minute
([runbook](../MAINTENANCE.md#find-refund-notes-xero-voided-that-the-app-still-counts-4336), #5233).

If a retired note turns up in the right organisation, choose **Undo retirement**
beside it in the booking's sync result, on its **Refund to re-confirm** item
under **Money to settle**, or on its retired-note row on **Stuck States**.
Check the organisation in the confirmation, give a reason and sign in again
if asked. A Finance editor can do this alone; view-only officers see the button
disabled. The app reads the original note live and checks its status, contact,
currency, amount and invoices. Missing or replaced notes, a changed connection
and unfinished replacement jobs are refused. So is an undo while the open
hand-backs would, with the note, give back more than was paid, while one raised,
or put back on the queue, since the retirement may leave out its refund, or while a
**Refund to re-confirm** item for another note may be the same refund: the message names
the item and what to do with it. Put an item dismissed as **the club
keeps it** back on the queue first. Undo closes open re-confirmation items,
restores the links and recounts every payment reached: no second payout or
credit note. If interrupted, refresh and retry from any booking the note is on;
if none offers Undo, or only the closing Xero check failed, use **Sync from Xero
now** on the booking. See the
[recovery procedure](../MAINTENANCE.md#find-refund-notes-xero-voided-that-the-app-still-counts-4336).

**Sync everything from Xero now**, on **Admin → Finance → Xero Sync**, runs the
same bounded inbound cycle and credit-note sweep as the scheduler. Existing
cursors, batch limits and sweep throttling still apply. It shares a database
run claim with scheduled and HTTP cron runs; **A sync is already running** means
no second cycle started. A stopped worker's database connection releases the
claim automatically. Scoped buttons do not move the club's contact or membership
delta cursors, so use those when you need a particular record refreshed now.

The same page shows **Last webhook received**. Signed, valid deliveries count,
including empty verification pings; rejected requests do not. When connected,
a warning appears strictly after the saved quiet period, with a **Needs
Attention** entry and a Stuck States item. The default is 24 hours. Use
**Edit → Save/Cancel** to choose 1–720 hours. A connection that has never received
a webhook gets the full threshold from its connection time. No quiet-period
warning appears while disconnected or while the Xero module is disabled.

**Refund notes voided before #4288 (#4336).** A club that ran a version before
#4341 may hold refund credit notes that Xero voided but the app still counts.
The owner finds them with the read-only report
`pnpm run xero:revived-refund-note-report`, then uses **Sync from Xero now** on
each listed booking. **Sync everything from Xero now** does not revisit them.
What each line needs and what happens next:
[MAINTENANCE.md](../MAINTENANCE.md#find-refund-notes-xero-voided-that-the-app-still-counts-4336).

Webhook receipt history and the quiet-period policy remain local to each
installation during configuration transfer, like the Xero connection itself.

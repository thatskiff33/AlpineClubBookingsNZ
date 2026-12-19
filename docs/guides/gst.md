# GST

Audience: Operator

## What it is

The club's GST registration history, one dated period at a time. Each period
says whether the club was GST-registered, at what rate, and, for a registered
period, how often it filed GST returns and on which accounting basis. Find it
at **Admin → Finance → GST** (`/admin/finance/gst`). The page is there whether
or not the Xero module is on.

The app records the GST in each price from the period in force when the
booking, subscription or entrance fee was made. The member-money journal, every
Xero document and the app's own booking invoice all read this history. Prices
members pay never change; only how much of each price is GST does.

The return frequency and accounting basis are a record for the club. The app
does not calculate GST from them.

## Who can see and change it

- Any admin with finance view can see the history.
- Only a Full Admin can add, edit or delete a period. Other officers see the
  page read-only, with a note saying so.
- Every save and delete is in the [audit log](audit-log.md), with the period
  before and after.

## The table

Each row shows the period's start, the day the next period starts, the
treatment, the GST return record and whether the period has ended, is in force
or is scheduled. **Not recorded** means a registered period has no return
record yet. A first period marked **not recorded by the club** is the app's
own default (registered at 15% from 1 October 2010), which the club has never
saved.

## Add or edit a period

1. Choose **Add a period**, or **Edit** on a row.
2. Set whether the club is GST-registered and the rate. For a registered
   period, choose the **GST return frequency** and **GST accounting basis**.
   With the Xero module on, also choose the **Xero tax code**; the app checks it
   against Xero's tax rates before saving. With Xero off, the app keeps the code
   it already has.
3. Set **Starts on**, tick the confirmation and choose **Save period**.

Which dates a save may use depends on whether it changes the registration,
rate or Xero code on any date:

- A change that leaves those alone, such as recording the return frequency or
  basis of a past period, can be saved for any period.
- A change to today's registration, rate or code starts tomorrow at the
  earliest. Bookings already made keep the treatment they were made under for
  their whole life, including later edits, credit notes and refunds; the form
  counts how many have nights after the date.
- A change to past dates is saved only if it ends before today and no booking,
  subscription, entrance fee or account credit grant was charged in the dates it
  changes. A Stripe fee already recorded as input GST in those dates counts
  too, on the fee's own date. Otherwise the page says how many were, and nothing is saved.

To record a past gap in registration, add the period that follows the gap first,
then the gap. For example, a club registered since 2010, unregistered from
April 2020 and registered again from April 2026 adds the April 2026 period
before the April 2020 one.

The first period can be edited, including its start date, but not deleted.
Moving its start later is refused while anything was charged in the dates it
would leave.

## Delete a period

Choose **Delete** on any row but the first. The period before it then runs on
in its place, under the same date rules as a save.

## Xero

With the Xero module on, the Xero health check warns if the tax code in force
is missing or inactive in Xero, or Xero's GST registration disagrees with this
page. See [Xero](xero.md#change-the-clubs-gst-treatment). The app does not read
or compare Xero's own GST basis or return period settings.

How it works: [Tax treatment](../xero/ARCHITECTURE.md#tax-treatment).

## GST on Stripe fees

Stripe adds GST to the fee it charges the club. This is separate from the GST
in a member's price, which the periods above decide.

On the same page, **GST on Stripe fees** says where that tax is recorded once
the club starts recording Stripe fees in its journal. The starting choice, and
the choice a club that has never set it has, keeps the tax inside the Stripe
fees expense. A Full Admin can instead record it as input GST. A club not
registered for GST cannot record input GST here: a fee whose own date falls in
an unregistered period keeps that tax on the Stripe fees leg. Check the choice
with the club's adviser before saving: the save asks for that confirmation, and
warns when the period in force today is not GST-registered.

Only a Full Admin can change it. Anyone with finance view can see it.

Fees already in the journal stay as they were posted. Changing the choice
affects fees recorded after the change. The card says whether those fees are
being recorded. Recording starts off, and turning it on is a separate step;
see [Maintenance](../MAINTENANCE.md). If recording is already on, saving input
GST also asks you to confirm the previous version of the application has
finished, because that version cannot read a journal line on the input-GST
account.

When the tax is recorded separately, set the Xero account **GST on Stripe
fees** on the Xero account mappings screen before an export would send that
leg. Leave it unset while the tax stays inside the fee. The Stripe clearing
report names the account. When the journal already holds an input-GST leg and
new fees keep the tax on the Stripe fees leg, it says so, and that a fee
already posted to input GST still needs the code.

The same choice decides the tax on each Stripe fee the app sends to Xero. The
**Stripe fees and payouts** card on **Finance → Xero** shows the choice in
force and links back here; it cannot change it. For a fee dated in a
GST-registered period: while the tax stays inside the fee, it goes to Xero as
Exempt with no tax, unless the journal already recorded input GST for that fee;
recorded as input GST, or already recorded so in the journal, it goes as Sales
tax on expenses with that tax amount. A fee dated in a period the club was not
GST-registered for goes with no tax type. Check with the club's adviser before
turning input GST on. See
[Post Stripe fees and payouts to Xero](xero.md#post-stripe-fees-and-payouts-to-xero).

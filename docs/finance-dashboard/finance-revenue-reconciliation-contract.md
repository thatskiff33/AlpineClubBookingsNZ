# Finance Revenue Reconciliation Contract

This document defines the revenue reconciliation surfaced on the finance revenue
report (`src/lib/finance-revenue-reconciliation.ts`).

## Purpose

For each recent month, compare the hut-fee income recognised in Xero against the
hut-fee revenue the booking system recorded over the same period, so finance can
spot a material gap and investigate.

## Inputs

- Xero income: the latest stored `PROFIT_AND_LOSS_MONTHLY` `FinanceSnapshot` per
  calendar month (newest snapshot per month is kept, so a daily re-sync of the
  current month does not crowd out earlier months).
- Booking hut fees: `BookingGuestNight.priceCents` summed over `stayDate` in the
  period, for realized bookings only (`FINANCE_REALIZED_BOOKING_STATUSES`, and
  never a soft-deleted booking, #3745), split
  into member and non-member via `BookingGuest.isMember`.
- Paid subscription count: `MemberSubscription` rows with status `PAID` and
  `paidAt` in the period.
- Chart of accounts: the latest `CHART_OF_ACCOUNTS` `FinanceSnapshot`
  (AccountID-to-GL-code map) for GL-code matching.

## Matching P&L income lines

P&L income lines are matched to hut-fee and subscription income by GL code:

- Each P&L row carries the account's Xero AccountID in an "account" cell
  attribute. The chart-of-accounts snapshot maps AccountID to GL code.
- The matched GL code is compared against the configured `hutFeesIncome`
  (default `200`), `hutFeeRefunds` (default `200`) and `subscriptionIncome`
  (default `203`) account codes from `src/lib/xero-mappings.ts`
  (`getAccountMapping`).
- Hut-fee and subscription income are read from every income section, so an
  account Xero lists under **Other Income** is found too.
- Label keyword matching (hut fee keywords; subscription/membership keywords) is
  the documented fallback, used only when the chart-of-accounts snapshot is
  unavailable or a P&L snapshot predates account-id capture. Label matching is
  brittle (for example the account "Annual Subs" matches neither "subscription"
  nor "membership"), which is why GL-code matching is preferred.

Each reconciliation period reports `incomeMatchStrategy` as `GL_CODE` or
`LABEL` so it is clear which path was used.

## Gross income versus refunds

The booking figure is net of refunds: a cancelled booking's nights leave the
sum when its status leaves the realised list, and an edit that removes nights
deletes or reprices them. So the Xero side is compared net as well, as
`xeroNetHutFeesCents`: hut-fee income less hut-fee refunds (#5564). Where the
refunds are depends on the **Hut Fee Refunds** mapping, which may be a revenue
or an expense account (#5235). The account a refund line names is decided by
the same rule posting uses (`hutFeeMappingLineCodes` in
`src/lib/xero-hut-fee-account-rule.ts`), so the two cannot disagree. Each period
reports which case applied as `refundAccount`; it is worked out on each read,
not stored:

| Case | `refundAccount` | How the net figure is formed |
| --- | --- | --- |
| Refunds and income share one code (the default `200`, or any code both mappings name) | `SAME_ACCOUNT_AS_INCOME` | Xero nets each refund credit note into the income account, so its line is already net. Nothing more is taken off, or refunds would count twice. |
| Refunds on a separate revenue account (a contra-income line) | `SEPARATE_ACCOUNT` | The row sits in an income section, usually negative, and is added as reported. |
| Refunds on a separate expense account | `SEPARATE_ACCOUNT` | The row sits in a cost or expense section as a positive cost and is subtracted. |
| Refund lines carry a Xero item code and the account is left on its default, so no account code is sent | `ITEM_ACCOUNT_UNKNOWN` | Xero codes the line to the item's own account, which the app cannot see. Nothing is taken off the income figure, and the dashboard's detail line says so. |
| Label matching (no chart of accounts, or rows without account ids) | `NOT_IDENTIFIED` | No refund account can be read. The hut-fee label keywords are matched in the first income section, as before, so a revenue line whose name contains "hut fee" (such as "Hut Fee Refunds") is netted in, but refunds on an expense account are not. |

Which side a separate refund row is on comes from the profit and loss section
it sits in, the same section keywords the revenue and costs report pages use
(`src/lib/finance-pnl-snapshot.ts`). If the income account moves off `200` and
the refund mapping stays on its default, refunds post to `200` and that account
is read as the separate refund account.

`xeroHutFeesIncomeCents` stays the income account's own figure and
`xeroHutFeeRefundsCents` the separate refunds (positive for money given back,
null when there is no separate account or no row), so the dashboard shows the
working. A month with refunds and no new hut-fee income still has a Xero figure:
the refunds alone, even when the month's profit and loss has no income section.

A separate refund account normally shows money given back. When it shows a net
credit for the month (`xeroHutFeeRefundsCents` negative), either something
other than refunds is on it, or a refund was undone in a later month than it
was made: a card refund in March that fails has its reversal invoice in April,
which leaves April in credit. The two cannot be told apart from the account's
total, and adding that credit could cancel a genuine gap. Such a period reports
`refundAccountHasCredit: true` and is always `DOES_NOT_TIE`, however close the
sums; the dashboard's badge reads **Check refund account** and the detail line
says the refund account has a credit balance. A month in credit because of a
reversal stays flagged for as long as it is shown: check the account once and
read the flag as explained.

A refund is matched only in the month Xero records it. A booking invoiced in
one month and refunded in the next shows as variance in both, in opposite
directions, like any other timing difference.

The adjustment reads only what Xero records on the two mapped accounts, never
the booking total, so a genuine gap still shows as variance in every case: for
example a missing invoice, a refund recorded in the app but not in Xero,
goodwill coded to the income or refund account, or a cancellation fee the club
kept on a cancelled booking. Goodwill on its own **Goodwill & Write-Offs**
account is not read, so it shows no gap. Limits:

- the refund account must hold hut-fee refunds only. Anything else coded to it
  reads as a refund. That includes goodwill while **Goodwill & Write-Offs** is
  unset, and spent opening credit while **Opening Credits** is unset, since both
  fall back to it, and credit a member had already paid for, which always
  posts there. A net credit on the account is flagged as above, but a smaller
  non-refund entry that leaves it a net debit is not;
- the refund account is not read when refund lines take a Xero item's own
  account (`ITEM_ACCOUNT_UNKNOWN`). The same gap exists for **Hut Fees Income**:
  its mapped code is read even when invoice lines take an item's account;
- today's mappings are applied to every past month. After the refund account
  is changed, when the old account was separate from income, an earlier month's
  refunds sit on that old account, which is no longer read, so that month shows
  a false gap equal to its refunds. Refunds that Xero netted into the income
  account itself are still counted.

## Membership income

Membership income is reported from Xero only. The app stores the paid-membership
count, not a local membership fee amount, so no local membership revenue figure
is fabricated.

## Status and tolerance

Per period the variance is `Xero net hut-fee income − booking hut fees`.
Status:

- `TIES` when the absolute variance is within tolerance (the greater of $50 or
  1% of the Xero net hut-fee figure, so a large gross income cannot widen the
  band).
- `DOES_NOT_TIE` when the variance exceeds tolerance, or the separate refund
  account shows a net credit (`refundAccountHasCredit`), whatever the variance.
- `XERO_UNAVAILABLE` when no hut-fee income can be identified from the snapshot
  (no snapshot, or no row on either the income or a separate refund account;
  with label matching, no income section). Booking-system figures
  are still reported for context.

The overall status is `DOES_NOT_TIE` if any period does not tie, else
`XERO_UNAVAILABLE` if every period is unavailable, else `TIES`.

## Expected reconciling items

- Timing: booking revenue is recognised by stay night, whereas Xero income
  follows invoice/accrual timing.
- Goodwill and kept cancellation fees: these can change Xero income without a
  matching change to the booking nights (see "Gross income versus refunds").
- Currency: NZD is assumed. Non-NZD lines are not separated out.

These are why a small, persistent variance can be normal; the tolerance absorbs
minor timing differences.

# The Booking Ledger — Design

**Status:** Design, not implementation (#3532, stage 4 of programme #3527).
Nothing in this document changes runtime behaviour. Its outputs are the model,
the posting rules, the projection guard, the cut-over order, the invariant gap
analysis in §9, and the child issues in §10, each of which ships on its own.
The proposed successor, extending this design to all member money, is the
[member money ledger design](member-money-ledger.md) (#4461).

**Audience:** developer / agent. An operator reads §1 and §2 and stops.

---

## 1. The problem in one paragraph

A booking's money lives in mutable columns that mirror one another —
`Booking.finalPriceCents`, `Payment.amountCents`, `creditAppliedCents`,
`refundedAmountCents`, `additionalAmountCents`, `changeFeeCents` — held
consistent by `INV-PAY-047`'s identity (*collected + credited + owed = price*)
and by the fences, locks and censuses that a large part of the invariant
catalogue exists to describe. Every money event updates the mirror; the Xero
documents are built from the columns, the member email from them again, the
booking history narrates them a third time. The bugs of the last two years
(#2397, #2902, #3170, #3193, #3220, #3340) are all one shape: two projections of
the same money disagreeing. Programme #3527's stages 0–3 closed the doors that
let a person type a number; this stage designs the structure that makes the
disagreement unrepresentable.

## 2. The answer in one paragraph

One append-only table, `BookingLedgerLine`. Every money fact about a booking is
a posted line: what kind of fact, its sign, its quantity and unit price, which
guest strand and which nights, what event anchored it, how it settled, when it
was posted, and which earlier line it reverses. Charge lines (a guest-night at
a rate tier, a change fee, a promotion) and settlement lines (a card capture,
a bank receipt, credit applied, a card refund, a bank refund, credit issued)
share the table. **Balance is derived, never stored.** An edit is a reversal
plus a re-post, never a delta. The Xero documents, the member's statement, the
booking history and the finance reports are renderings of slices of the same
rows (`INV-SSOT`). Today's `Payment` columns become a projection of the ledger,
guarded by a census that they agree, and are retired once the reads have moved.

## 3. What already has the ledger's shape

The design builds on, and must not replace, what #3272 and #3530 landed:

| Existing row | Ledger reading | Kept as |
| --- | --- | --- |
| `BookingGuestNight` (`priceCents`, `priceSource`; `INV-MONEY-028`, `INV-MOD-028`) | the charge line for one guest-night, with provenance | the source of `GUEST_NIGHT` lines at confirmation; a night row stays the *authority for what was sold*, the ledger line is its posting |
| `BookingModification.priceLines` (`ModificationLine`, `INV-MOD-058`) | signed guest-night runs and a promo delta per edit — a reversal-and-re-post already, folded into runs | the exact payload of `EDIT_*` postings; the ledger adds an anchor and a `postedAt`, nothing else |
| `PaymentTransaction` (`PRIMARY` / `ADDITIONAL`, `carriedAskCents`) | a settlement line per capture, or an *ask* (an obligation, not money) | captures post `SETTLEMENT` lines; an ask is **not** a line (§5.3) |
| `PaymentRefund` | a negative settlement line, card method | posts `SETTLEMENT` lines with `method = CARD`, sign −1 |
| `MemberCredit` (`CANCELLATION_REFUND`, `BOOKING_MODIFICATION_REFUND`, `ADMIN_ADJUSTMENT`, `BOOKING_APPLIED`) | credit issued (−, `ACCOUNT_CREDIT`) or applied (+, `ACCOUNT_CREDIT`) | stays the member's credit ledger (`INV-PAY-019`: account credit lives solely in `MemberCredit`); the booking ledger posts the booking-side leg and links the credit row |
| `ManualRefundTask` `EDIT_FINANCIAL_REVIEW` shares (`INV-MOD-055`, `INV-PAY-061`) | a person's settlement decision on a parked edit | posts one `ADJUSTMENT` line per completed share, anchored on the task, where no closure re-price already records that money (§5.3) |
| `INV-MONEY-030` / `INV-MONEY-031` (stored readers record their source; verdicts are derived) | the reader discipline the ledger generalises | the projection guard is this verdict extended to settlement |

The one-line test for every later child: **if the row already exists, the
ledger posts from it; it never re-derives it.** A ledger line is a posting of a
fact recorded elsewhere until the cut-over makes the line the fact (§7).

## 4. The model

```prisma
model BookingLedgerLine {
  id                String                @id @default(cuid())
  bookingId         String
  /// CHARGE lines price the stay; SETTLEMENT lines move money; ADJUSTMENT
  /// lines are a person's named decision (INV-MONEY-007). Nothing else exists.
  side              LedgerSide
  kind              LedgerLineKind
  sign              Int                   // +1 or -1, checked
  quantity          Int                   // guest-nights, or 1
  unitCents         Int                   // >= 0
  amountCents       Int                   // == sign * unitCents * quantity, checked
  /// CHARGE only: which strand and which nights. NULL on settlement lines.
  bookingGuestId    String?
  nightStart        DateTime?             @db.Date
  nightEndExclusive DateTime?             @db.Date
  rateMembershipTypeId String?
  ageTier           AgeTier?
  /// CHARGE only: the guests this line is for, as named when it was posted
  /// (owner decision D-3532-3, 23 Sep 2026) — the same self-contained shape
  /// `ModificationLine.guestNames` already uses, so a document rendered from a
  /// line reads the same years later whatever happened to the guest row since.
  guestNames        String[]
  /// What posted it. Exactly one anchor per line (checked): the booking's own
  /// confirmation, a modification, a review task, a payment transaction, a
  /// refund, a member-credit row, or a cancellation.
  anchorKind        LedgerAnchorKind
  anchorId          String
  /// SETTLEMENT only: how the money moved (INV-PAY-101's decision, recorded).
  settlementMethod  SettlementMethod?
  /// A reversal names the line it reverses; a reversed line is never edited.
  reversesLineId    String?               @unique
  postedAt          DateTime              @default(now())
  postedByMemberId  String?               // a person's decision; NULL for the system
  /// Narration only, never read for money (INV-MOD-058's discipline).
  narration         String
  /// Idempotency key, deterministic from the event (#3595, INV-MONEY-033),
  /// built only in `booking-ledger-posting-keys.ts`. Unique; the write door
  /// inserts with ON CONFLICT DO NOTHING, so the same event posted twice is a
  /// no-op rather than a duplicate or an abort.
  postingKey        String?               @unique
  lodgeId           String

  booking   Booking          @relation(...)
  reverses  BookingLedgerLine? @relation("Reversal", fields: [reversesLineId], references: [id])
  reversedBy BookingLedgerLine? @relation("Reversal")

  @@index([bookingId, postedAt])
  @@index([anchorKind, anchorId])
}

enum LedgerSide        { CHARGE SETTLEMENT ADJUSTMENT }
enum LedgerLineKind    {
  GUEST_NIGHT        // CHARGE: one guest, one night, one rate tier
  CHANGE_FEE         // CHARGE
  CANCELLATION_FEE   // CHARGE: what a cancellation keeps under the policy (#3611)
  PROMOTION          // CHARGE: negative amount, the promo adjustment
  GROUP_DISCOUNT     // CHARGE: negative amount
  CARD_CAPTURE       // SETTLEMENT +
  BANK_RECEIPT       // SETTLEMENT +   (Internet Banking, Xero-reconciled)
  CREDIT_APPLIED     // SETTLEMENT +   (account credit consumed)
  CASH_RECORDED      // SETTLEMENT +   (manual mark-paid, INV-PAY-001)
  CARD_REFUND        // SETTLEMENT -
  BANK_REFUND        // SETTLEMENT -   (hand-back completed, #3529 credit note)
  CREDIT_ISSUED      // SETTLEMENT -   (account credit minted to the member)
  AGREED_ADJUSTMENT  // ADJUSTMENT ±   ("Adjustment agreed with member: <note>")
}
enum LedgerAnchorKind  { CONFIRMATION MODIFICATION REVIEW_TASK PAYMENT_TRANSACTION PAYMENT_REFUND MEMBER_CREDIT CANCELLATION GROUP_SETTLEMENT }  // GROUP_SETTLEMENT: #3854
enum SettlementMethod  { CARD INTERNET_BANKING ACCOUNT_CREDIT CASH }
```

Four database checks carry the rules that must never depend on a writer
remembering them (`20261006010000_add_booking_ledger_line`): `sign IN (1, -1)`;
`amountCents = sign * unitCents * quantity` with `unitCents` and `quantity` not
negative; a `GUEST_NIGHT` names its strand and nights; and no other kind names
any of them. **Which side a kind belongs to is not a database check**: the write
door refuses a kind on the wrong side (`assertPostable`, #3611), and nothing
else does. `reversesLineId` is unique, so a line is reversed at most once. There is **no `UPDATE` and no `DELETE`** on this table
from application code; `booking-ledger-append-only-census.test.ts` scans the
tree for either (the `stored-night-price-repair-census` pattern), the §6 census
reports PostgreSQL's update and delete counts for the table as information, and
the write door exposes only `create` and `createMany`.

The database can enforce this as well (#4453). A deployment that uses the
[least-privilege roles](../../DEPLOYMENT.md#least-privilege-database-roles)
connects the application as a role holding only INSERT and SELECT on this table:
an UPDATE, DELETE, TRUNCATE, `INSERT … ON CONFLICT DO UPDATE` or
`SELECT … FOR UPDATE` against a line is refused with SQLSTATE `42501`, whatever
the code path (`database-roles.realdb.test.ts`). The other routes are closed too:
- views over the table are SELECT-only for the application;
- `SECURITY DEFINER` routines are refused;
- a booking's or lodge's key cannot be changed at all: a `BEFORE UPDATE OF "id"`
  trigger on each parent raises `restrict_violation`
  (`20261125010000_restrict_booking_ledger_key_updates`), and since #4514 the
  foreign keys are `ON UPDATE RESTRICT` as well, so nothing rewrites `bookingId`
  or `lodgeId`.

Migrations run as the role that owns the table, which the grant does not
cover. Referential actions run with the owner's rights too, so a cascade would
be a route around the grant; **none reaches a line**. Owner decision D1 on
[#4482](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4482), delivered by
[#4514](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4514)
(`20261127050000_retain_ledger_history_on_booking_delete`, `INV-MONEY-043`), made
every key a line holds `ON DELETE RESTRICT ON UPDATE RESTRICT`. Deleting a booking
that has lines is refused for every role, so a booking with money is
soft-deleted or left as it is, never hard-deleted.

### 4.1 Derived quantities, and the one place they are derived

```
charged(b)   = Σ amountCents over side = CHARGE     for booking b   (net of reversals)
settled(b)   = Σ amountCents over side = SETTLEMENT for booking b
adjusted(b)  = Σ amountCents over side = ADJUSTMENT for booking b
owed(b)      = charged(b) + adjusted(b) - settled(b)
```

`owed(b) > 0` is "the member owes"; `< 0` is "the club owes the member"; `0`
is settled. One pure module, `src/lib/booking-ledger-balance.ts`, is the only
home of those four sums and of the slices §8 renders from. It takes rows and
returns figures; it reads nothing.

### 4.1a Idempotency: every posting is keyed, and confirmation is fenced

Added after C1 shipped (#3595, `INV-MONEY-033`), because the first draft of
this design did not say, and C1's review lens that would have asked was cut
short. Two rules, because the first fix found one was not enough.

**Every posting carries a key** derived from the event it records — never from
when it was posted or by whom — and the write door inserts with
`ON CONFLICT DO NOTHING`. The same event produces the same key and the second
write is a no-op. That it is a *skip* and not a *refusal* is the point: a
refused statement aborts the caller's transaction (#3590's review). Every key
is built in `src/lib/booking-ledger-posting-keys.ts` and nowhere else — a
child that hand-rolled a spelling would produce keys that never collide with
the ones it was meant to. A **reversal** is keyed by the reversed line's *id*
(every line has one; a line posted before #3595 has no key), so a second
reversal of one line is a skipped replay rather than a second, different
posting the unique `reversesLineId` could silently absorb.

**A key makes one event idempotent — not a booking's confirmation.** A booking
can pass the settle's PAID claim twice: an officer marks it paid, reverses the
mark-paid (restoring a payable status), and the member then pays by card. In
between, its nights can change — a date shift recreates them, a guest removed
and re-added gets a new id — so per-night keys would all be new and the whole
charge would post again. The first cut of #3595 claimed keys alone closed
this; its review showed they do not. So the settle also **fences per
booking**: under its own global `lock(1)`, it asks whether any confirmation
line exists for the booking (keyed or not, so #3580-era lines fence too) and
posts nothing if one does.

That fence has a consequence C3 must honour: **an edit to a booking that is
already confirmed on the ledger posts modification lines, whatever its payment
status** — including in the window between a mark-paid reversal and the next
settle, because the next settle will post nothing.

Two limits, stated rather than hidden. A line the *old* colour posts during a
blue/green drain has no key and the old colour has no fence, so a booking
re-settled by the old colour inside that window could post twice; C4's census
reports it. And C4's back-post (#3583) must fence per booking the same way,
not rely on keys alone, because it runs over lines that predate them.

### 4.2 What is deliberately not in the model

- **No running balance column, no `status`.** Both are derived; a stored copy
  is the mirror this design retires.
- **No Xero or Stripe id on the line.** The anchor row carries the provider's
  id (`PaymentTransaction.stripePaymentIntentId`, `MemberCredit.xeroCreditNoteId`,
  `XeroObjectLink`); a line points at the anchor. Provider identity is
  `INV-PAY-014`/`INV-PAY-015`'s concern and stays where it is.
- **No `Money` outside cents** (`INV-MONEY-001`, `INV-MONEY-003`). Currency is
  the club's (#3563), never per line.
- **No personal data beyond the guest names D-3532-3 puts there.** No email, no
  member id beyond `postedByMemberId` (the officer who decided), no note except
  the narration a person typed for an `AGREED_ADJUSTMENT`. A name on an
  immutable row cannot be corrected later, which is the cost the owner
  accepted for self-contained lines; a correction is a reversal and a re-post,
  like every other correction here.
- **No line for an *ask*.** An unpaid additional-payment request is an
  obligation the derived `owed(b)` already states; storing it as a line would
  reintroduce `additionalAmountCents` under another name (§5.3).

## 5. Posting rules: every money event the system handles today

Each row answers the acceptance criterion *which lines are posted, and by
whom*. "Writer" is the module that owns the transaction today. Where a child
found a single point every one of those writers already passes through, the
lines are posted there instead, from the same rows, inside the same
transaction — so the column names the ORIGIN of the fact, and each child's
prose says where it is actually posted. §5.2's preface is the case in point.

### 5.1 Pricing the stay (CHARGE)

**How C3 (#3582) actually posts an edit, which corrects the table as first
written.** `ModificationLine` runs fold across guests and nights, while C1
posts one line per guest-night and a reversal names exactly one line — so "a
reversal per removed run" cannot be built. Each priced edit posts **per
guest-night, from its own before and after**, through `diffGuestNights`, the
per-night step extracted from `diffBookingPricing` so the stored lines and the
ledger read one differ (`INV-SSOT`): one reversal per removed or repriced night
naming that night's **live** line (never one an earlier edit already
reversed), keyed `reversal:<lineId>`; one `GUEST_NIGHT` per added night, keyed
on the modification; a `PROMOTION` reversal and re-post when the promotion
moved, and a `CHANGE_FEE` when the edit charged one, both keyed on the
modification. Every line is anchored on the edit's `BookingModification`,
reversals included, so an edit's slice is what that edit changed. **Sum or
nothing**: the lines must add up to `priceDiffCents + changeFeeCents`, and a
night with no live line, a live line at a different price, or any other
disagreement posts nothing and is logged for C4 (#3583) to count (its census
names it coverage, `UNPOSTED_EDIT`). Since #4317 the before side is each night's
`INV-MOD-028` value (`pricingSideFromStoredGuests`), the figure the edit priced
with. An edit posts only where every night it reverses has exactly one live
single-night line at that value: a strand whose rows reconcile (R1) does,
whatever their provenance. A strand valued by a split (R2 or R3) differs from
the lines its confirmation posted, and a night whose blank row confirmation
skipped has no live line, so those edits post NOTHING (`LIVE_LINE_DISAGREES`,
`NO_LIVE_LINE`) - never a wrong line. Each such edit is an `UNPOSTED_EDIT` gap,
and **every one closes the cut-over gate**, where a park posted nothing and
raised none. `booking-money:census` counts the bookings an edit would leave so
(`ledgerNightValues`, #4317 review M3); wave B's script
(`bookings:edit-review-cleanup`, D5) re-posts them through the closure poster.
A line that poster refuses stays listed and is not forced. Only a booking already confirmed on the ledger posts (§4.1a), asked under
`lock(1)`.
The planner is `booking-ledger-modification-posting.ts`; the writer calls are in
`booking-ledger-modification-sync.ts` (`INV-MONEY-036`).

**How C3b (#3611) posts a cancellation** (owner decision B, 24 Sep 2026; fix
round of its review). Inside the transaction that flips the booking to
`CANCELLED`, under the `lock(1)` every cancel path already takes first, and only
for a booking confirmed on the ledger, all anchored on the `CANCELLATION` (the
booking id) and posted in one batch:

- one reversal of every **live** `GUEST_NIGHT`, `PROMOTION` and
  `AGREED_ADJUSTMENT` line (the chain walk an edit uses, so no line is reversed
  twice), keyed `reversal:<lineId>`. A stand-in (§5.3) goes with the stay,
  because the kept figure below already counts every cent the club holds;
- the live `CHANGE_FEE` lines stay while the kept figure covers them (a change
  fee is not refundable, `INV-PAY-018`); below them they are reversed too;
- one `CANCELLATION_FEE`, keyed `cancellation:<bookingId>:fee`, for the kept
  figure less the change fees that stayed — or the whole kept figure where they
  were reversed — when above zero. Narrated "Cancellation fee retained" (the
  decision's wording) where the kept figure is the policy's own; otherwise
  "Cancellation: amount retained (policy fee plus earlier charges)", or "(less
  than the policy fee)", so the line never calls other money a fee.

**The kept figure, and its one relationship to the CANCELLED event.** Both come
from one call, `paidCancellationMoney` (`paid-cancellation-money.ts`), which
also returns the refund and the restore exactly as the cancel path always
computed them (a group organiser's cancel has its own kept figure for its
settled children, below):

```
retainedAmountCents = max(paid − refund, 0)             (the CANCELLED event; the member's narrative)
ledgerKeptCents     = retainedAmountCents + (applied − restored)
policyKeptCents     = (refundableBase − refund) + changeFee + (creditBase − restored)
ledgerKeptCents − policyKeptCents = paidAboveRefundable + (applied − mirrorApplied) + (mirrorApplied − creditBase)
```

**The ledger's figure can hold more than the policy decided** (review D1), and
says so. Paid money above price plus change fee — an edit's kept-back
reduction, a captured `CHARGE_TO_MEMBER` share, a legacy double payment — and
applied rows the mirror never counted, and applied credit above what the
booking is now worth (`creditBase`, capped with the money paid at the price
like the card slice, #3809: a credit-paid reduction's kept-back share), are
outside the refundable base, so no tier refunds them, even at 100%. The ledger keeps them so `owed(b)` reaches
zero; the claim logs a warning naming both components, the line's narration
stops calling them a fee, and the snapshot freezes the difference. Whether that
money deserves a line of its own is the Xero rendering's question (C6, #3585).

`paid` is the payment net of earlier refunds, change fees included; `applied` is
the credit the booking's applied rows actually hold, which the mirror can
disagree with. Only the paid `cancelBooking` branch and the organiser cancel's
settled children (#3854) keep anything - and, since #3809, the unpaid branch on
a payment that captured money and was refunded whole, which keeps the applied
credit its tier did not restore (`INV-PAY-115`); every other cancel keeps
nothing. A group organiser's settled child keeps its share of the settlement
less every refund made or still owed on it, the cancel's own plan included
(`groupSettledChildCancellationKeptCents`): its #3653 per-child debts for a card
settlement, its frozen mirror-plan share otherwise, counted whether or not the
refund has gone through yet - and its open edit or refund-request hand-backs,
which the cancel's refund was sized net of (#3827, `INV-PAY-117`). That cancel
freezes no snapshot, so the back-post re-derives the figure from the payment as
it stands, netting only open edit hand-backs and taking a paid refund appeal's
hand-back back out of its refunds: an appeal exists only after the cancel, which
never counted it (`booking-ledger-group-child-plan.ts`). The CANCELLED snapshot freezes `ledger: { keptCents,
policyKeptCents, keptBeyondPolicyCents, appliedCreditCents, creditRestoredCents, appliedCreditBaseCents }`
in the same claim, so #3583's
back-post replays the figure instead of re-deriving it from a mirror that keeps
moving. A booking cancelled with no such snapshot kept nothing. Once the
refund, credit, restore or hand-back that follows has posted (§5.2), `owed(b)`
is zero for every share direction and route (fixtures in
`booking-ledger-cancellation.test.ts`), unless the mirror the policy tiered off
disagrees with the ledger's own settlement lines — a difference C4 reports.

The planner is `booking-ledger-cancellation-posting.ts`, the writer calls
`booking-ledger-cancellation-sync.ts`.

**The review closure's re-price and the admin price rebase are one event.**
`rebaseBookingPriceFromStrands` has exactly one caller, the closure of an
`EDIT_FINANCIAL_REVIEW`, so the two rows below post once. Its before is the
ledger's own live lines — an open review fenced every edit door until #4344
wave C2 (`INV-PAY-066`), and the one door it did not fence, the admin date
shift, posts its own lines in step — and the sum
check (the lines must equal the re-base's own movement of the final price)
proves the ledger was in step rather than assuming it. The completion takes
`lock(1)` as its first lock for this (`docs/CONCURRENCY_AND_LOCKING.md`).

| Event today | Lines posted | Anchor | Writer |
| --- | --- | --- | --- |
| Booking confirmed / paid for the first time (`booking-create.ts`, the pay routes, waitlist confirm, quote conversion) | one `GUEST_NIGHT` (+) per `BookingGuestNight` row, quantity 1, `unitCents = priceCents`, rate tier and age tier from the guest's snapshot (`INV-MOD-010`); one `PROMOTION` (−) for `promoAdjustmentCents` when non-zero. As built (C1, `booking-ledger-confirmation-posting.ts`), nothing else: no `GROUP_DISCOUNT` (`discountCents` is a projection of the promotion, `INV-MONEY-031`, so a line would count it twice) and no `CHANGE_FEE` — a change fee charged before the booking was confirmed on the ledger has no line, which #3583 back-posts, and counts until then as coverage `UNPOSTED_CHANGE_FEE` (review of #3611, V4) | `CONFIRMATION` / booking id | the settle body (`INV-PAY-038`: mark-paid, card and IB all enter it) and #4019's whole-lodge credit/$0 approval and zero-cash edit settlements, and (#4660) a $0 or fully credit-covered create or pay-step settle, and (#4738) the zero-price confirm-draft, waitlist-confirm, confirm-pending-guests, pending-confirm cron and force-confirm doors, through the shared `booking-ledger-confirmation-sync.ts` poster after PAID; for a group organiser's settled child, which never enters it, the group settle, through the same planner and per-booking fence (#3854) |
| Whole-lodge / officer flat price (`INV-MONEY-004`) | the same `GUEST_NIGHT` lines from the night rows the rebase wrote; a flat price that does not divide is a `GUEST_NIGHT` per strand at the rebased strand figure (`INV-MOD-038`) | `CONFIRMATION` | same |
| Booking edited and priced (four doors + batch, `INV-MOD-044`) | per guest-night, all or nothing (the rule above); a `PROMOTION` reversal + re-post when the promo delta is non-zero; a `CHANGE_FEE` (+) when the edit charged one | `MODIFICATION` / modification id | the four edit services and the batch path, in the transaction that already writes `priceLines` (`INV-MOD-058`) |
| Admin date shift (`adminShiftBookingDates`, #3741) | the same per-night rule: each old-date night's live line reversed, each new-date night posted at the same figure, netting to the row's zero; both sides read as written rows, since a shift sells nothing | `MODIFICATION` / the `ADMIN_DATE_SHIFT` row | `adminShiftBookingDates`, under the `lock(1)` it takes first |
| Booking edited and **parked** before #4317 (`INV-MOD-040`) | **nothing** — a parked edit wrote structure, never an amount; the lines post when the review closes. Since #4317 no edit parks: every edit is the priced row above | — | — |
| Booking cancelled — member or admin cancel (all four `cancelBooking` branches), the linked provisional child, the internet banking hold-expiry release, a group organiser's settled children, the settle's capacity void, the late internet banking capacity cancel, and `cron-confirm-pending`'s three hold-window cancels | the rule above. Only the paid `cancelBooking` branch (and the unpaid branch's tiered credit on a captured, refunded-whole payment, #3809) and a group organiser's settled children keep anything; every other path keeps nothing and posts reversals only. A settled child keeps its share less every refund made or owed on it (#3854; before #3854 it held no settlement line and kept nothing) | `CANCELLATION` / booking id | each cancel path, in the claim transaction that flips the booking `CANCELLED`, under its `lock(1)` |
| Review closed by re-pricing (`INV-MOD-055`) — the admin price rebase (`booking-review-price-rebase.ts`). The closure calls it, and so does the one-off headline script (#4343) | reversal of every live `GUEST_NIGHT` the re-price changed + re-post at the new figure, and the promotion likewise — all or nothing against the re-base's movement of the final price; **nothing** where the re-base declines, writes no history row, or the poster refuses (`LIVE_LINE_DISAGREES`, `NO_LIVE_LINE`). A refusal stays listed and is not forced | `MODIFICATION` / the `PRICE_REBASE` history row the re-base writes (both money components zero) | the closure (`recordReviewClosurePricing`), under `lock(1)`; the headline script uses the same poster |

### 5.2 Moving money (SETTLEMENT)

**How C2 (#3581) actually posts these, which refines the "Writer" column
below.** The capture, receipt, cash and card-refund rows do not post from each
writer. Every one of those writers already ends in `reconcilePaymentAggregates`
— the one place the `Payment` mirror is derived from `PaymentTransaction` and
`PaymentRefund` rows — so a single sync runs there and CONVERGES the ledger
from the same rows: it posts a line for every captured transaction and
recorded refund that lacks one, and a reversal for every line whose source no
longer holds. Insert-only would not have been sound: a mark-paid reversal flips
its row from `SUCCEEDED` to `FAILED`, and a refund can fail after it was
recorded. "Captured" and "recorded" are the mirror's own predicates
(`payment-transaction-status.ts`), so the ledger's capture lines equal
`Payment.amountCents` whenever anything is captured (with nothing captured the
column falls back to the latest primary's face amount, which is not money).
The refund side is honest where the column is not: `refundedAmountCents` only
ever rises, is seeded without refund rows on legacy payments, and is moved by
credit and hand-back refunds that have no `PaymentRefund` row — so after a
refund fails, the ledger reverses it while the column keeps counting it.
`INV-PAY-050` already names that column as not cash evidence; §6's refund
identity is therefore one C4 (#3583) must classify, not assert. Three writers
bypass the chokepoint and call the same sync explicitly: the manual mark-paid
settle, its reversal, and the Xero payment-received path, which writes its
Internet Banking receipt row and sets the payment's columns itself — the one
review of #3604 found missing.

**Refund lines are posted after the provider answers, not before.** The table
below says "before the provider call"; that is when the *debt* is made durable
(`INV-ADDPAY-018` — the `PaymentRefund`/recovery row), and it still is. The
ledger line records money actually returned, so it converges from the row once
the row says so. Posting it before the provider answered would record a refund
that might never happen. The credit rows and the hand-back
are not payment transactions and never pass through it; they post from their
own writers (#3599, `INV-MONEY-035`).

**Credit lines are insert-only, and a restore is not a reversal** (#3599,
correcting the table as first written). No writer changes a `MemberCredit`
row's amount, type or booking link — a census holds that — so each
booking-linked row posts one line keyed by its id, with the booking-side
amount the row's negation, and nothing is reversed. The cancel path restores
applied credit *tiered by policy* (#1164), so a restore can be less than
what was applied, and it is one row for however many applied rows the booking
holds: a reversal, which copies the reversed line in full, would over-state
every tiered restore. The restore row posts `CREDIT_ISSUED` for exactly what
was restored instead, anchored on the `CANCELLATION` because it returns
credit the member already spent, where every other `CREDIT_ISSUED` converts
money the booking held. The anchor says nothing about `refundedAmountCents`:
whether a credit row moved it depends on its writer, and C4 must not classify
by anchor. (The database refuses to delete a booking that a credit row or a
line names, so neither a link nor a line goes with it: `INV-MONEY-043`, #4514.)

| Event today | Lines posted | Anchor | Writer |
| --- | --- | --- | --- |
| Card capture, PRIMARY or ADDITIONAL (`INV-PAY-055`, `INV-PAY-081`) | `CARD_CAPTURE` (+) for the captured amount, `method = CARD` | `PAYMENT_TRANSACTION` | the Stripe webhook / recovery settle, inside the fenced claim |
| Internet Banking invoice paid (`INV-PAY-015`, `INV-PAY-026`) | `BANK_RECEIPT` (+) for the cash evidenced, `method = INTERNET_BANKING` — since #3979 the PRIMARY row carries the cash the invoice collected, not the figure it was born with (`INV-PAY-125`) | `PAYMENT_TRANSACTION` | the inbound Xero reconciler's settle |
| Account credit applied at confirmation (`INV-PAY-002`, `INV-PAY-024`) | `CREDIT_APPLIED` (+), `method = ACCOUNT_CREDIT`, linked to the `BOOKING_APPLIED` `MemberCredit` row; a clamp give-back (a positive applied row) posts a negative one, and so does a credit-paid booking's review share, which goes through that same `giveBackAppliedCredit` (#3791, `INV-PAY-113`), and its ordinary price reduction (#3809, `INV-MOD-011`) | `MEMBER_CREDIT` | every writer of the row, through `syncBookingLedgerCredits` |
| Manual mark-paid (`INV-PAY-001`, `INV-PAY-038`) | `CASH_RECORDED` (+), `method = CASH`, `postedByMemberId` = the officer | `PAYMENT_TRANSACTION` | the mark-paid settle |
| Mark-paid reversal (`INV-PAY-045`) | reversal of the `CASH_RECORDED` line | `PAYMENT_TRANSACTION` | the reversal |
| Card refund — cancellation tier, reduction, superseded payment, duplicate capture (`INV-MOD-011`, `INV-PAY-043`, `INV-PAY-065`) | `CARD_REFUND` (−), `method = CARD` | `PAYMENT_REFUND` | converges from the `PaymentRefund` row once it records the refund (see above: the debt is durable before the provider call, `INV-ADDPAY-018`; the ledger line follows the answer) |
| Cancellation credited to account (`CANCELLATION_REFUND`) | `CREDIT_ISSUED` (−), `method = ACCOUNT_CREDIT`, linked to the credit row | `MEMBER_CREDIT` | every writer of the row (the cancel paths and the Xero inbound credit mints), through `syncBookingLedgerCredits` |
| Reduction credited to account (`BOOKING_MODIFICATION_REFUND`) | `CREDIT_ISSUED` (−), `method = ACCOUNT_CREDIT` | `MEMBER_CREDIT` | `createBookingModificationCredit`, through `syncBookingLedgerCredits` |
| Hand-back completed on the `local-allocation` route — an IB/cash cancellation (`CANCELLED_BOOKING_HAND_BACK`, #3529), or a review refund the club sends back itself — on a payment that is not a card payment | `BANK_REFUND` (−), `method = INTERNET_BANKING` by #3529's wording decision (`refundMethodForEditReviewRoute`, `INV-PAY-101`), `postedByMemberId` = the officer. A legacy task on a card capture posts none: that money goes back on the card and posts `CARD_REFUND` from its refund row. A card refund shortfall's part (`INV-PAY-129`) - a card cancellation's, or a capacity race's part to check (`INV-PAY-135`) - does post one on the card payment, since that money went back by hand | `REVIEW_TASK` | `manual-refund-task-resolution.ts` |
| Applied credit restored on cancellation (`INV-PAY-019`) | `CREDIT_ISSUED` (−) for exactly what was restored — **not** a reversal of the `CREDIT_APPLIED` line, because the restore is tiered (see above) | `CANCELLATION` (the booking) | `restoreCreditFromBooking`, through `syncBookingLedgerCredits` |
| A group organiser's settlement paid — card capture, or the combined Internet Banking invoice's inbound reconcile (#3854) | per child it paid: the child's confirmation lines (§5.1, fenced per booking), and its share — the child's own `finalPriceCents`, never a split of the total — as `CARD_CAPTURE` (`method = CARD`) or `BANK_RECEIPT` (`method = INTERNET_BANKING`), keyed `groupSettlementShareKey`; sum or nothing against what the settlement collected | `GROUP_SETTLEMENT` / settlement id | `settleConfirmedChildrenAndNotify`, in the claim that flips the children PAID, under its `lock(1)` and the children's lodge keys, through `postGroupSettlementLedgerLines`; for a child settled before #3854, the back-post (§6), through the same planner and key |
| Organiser cancel's frozen mirror plan (`refundPlan`, #1236): a card plan frozen before #3653, or an Internet Banking settlement's | `CARD_REFUND` or `BANK_REFUND` (−) for the child's planned share, beside the mirror that records it, keyed `groupSettlementRefundKey` — only where this settlement's share is on the child's ledger, so a child settled before #3854 waits for the back-post to post share, refund and kept together | `GROUP_SETTLEMENT` / settlement id | the organiser cancel's per-child claim, and the plan's recovery replay (`executeGroupSettlementRefundPlan`) for a refund that failed inline, and the back-post (§6) for a mirror written before #3854 — one key, so only one posts |
| A refund out of the combined card payment (#3653: an edit's reduction, a joiner's own cancel, the organiser cancel's per-child debt) | `CARD_REFUND` (−) from the child's `PaymentRefund` row, and its reversal if Stripe later fails it — the convergence above | `PAYMENT_REFUND` | `processOrganiserChildRefundOperation` and `recordOrganiserChildRefundStatus` (the cron's read-back and the refund-failed webhook), through `syncBookingLedgerSettlements` in the transaction that writes the row |
| Hold-expiry release / stale-invoice clearing note (`INV-PAY-017`) | no settlement line — no money moved. The charge side is §5.1's cancellation row: the stay's reversals, and no fee, since nothing was kept; the Xero note is a rendering of `owed(b)` going to zero | — | — |

### 5.3 A person decides (ADJUSTMENT) and the ask

| Event today | Lines posted | Anchor | Writer |
| --- | --- | --- | --- |
| Review share completed `CHARGE_TO_MEMBER` (+) or `REFUND_TO_MEMBER` (−) (`INV-PAY-061`, `INV-PAY-069`; the only two directions today) | `AGREED_ADJUSTMENT` (± the share) with the task note as narration, naming the officer — **only as a stand-in for money the booking's charge lines do not yet carry**, decided at booking grain (the rule below); a later closure whose re-price carries it reverses it. Never a settlement line: the card refund, the account credit and the hand-back post their own through §5.2, and the ask is no line | `REVIEW_TASK` | the closure, beside the re-price |
| Review share dismissed (`INV-PAY-099`) | nothing for the share; a dismissal moves no money and can be reopened. Its closure's re-price, if any, still posts (§5.1) | — | — |
| Admin credit adjustment (`ADMIN_ADJUSTMENT`, `INV-MONEY-007`) | not a booking-ledger event unless applied to a booking, when it posts `CREDIT_APPLIED` | `MEMBER_CREDIT` | — |
| Additional-payment ask raised (`INV-PAY-062`, `INV-PAY-098`) | **no line.** `owed(b)` already states it. The ask row (`PaymentTransaction` `ADDITIONAL`, PENDING) is the *instrument* — the intent, the reminder clock, the Xero supplementary invoice — and stays a row about collection, not about money | — | — |
| Ask withdrawn (#3528, `INV-ADDPAY-040`) | no line; the debt is not written off (`INV-PAY-093`) — `owed(b)` is unchanged and a later ask can re-collect it | — | — |
| Late capture on a deleted booking (`INV-ADDPAY-036`) | `CARD_CAPTURE` (+) as any capture; the task that queues it for a person is the instrument | `PAYMENT_TRANSACTION` | the webhook |

**Which money a closure's lines record (#3582) — decided at booking grain, never per task.**
One parked edit could raise several `EDIT_FINANCIAL_REVIEW` tasks before #4317
(one per strand it moved), and every closure re-bases the WHOLE booking from its strands
(`INV-MOD-055`). So the first sibling's re-price already carries every
sibling's money, and a rule decided per task counts it twice. The rule, applied
by `planReviewClosureShareLines` after the closure's re-price rows (§5.1):

- **The re-base ran and the charge lines now come to exactly its final price**
  (Σ `GUEST_NIGHT` + `PROMOTION` = `finalPriceCents`, the confirmation's own
  identity): the charges carry the price. Every live `AGREED_ADJUSTMENT` on the
  booking is a stand-in that is now superseded, and each is reversed by its line
  id (`reversal:<lineId>`, anchored on this task) in the same batch. This share
  posts nothing.
- **Or this closure's own re-price rows recorded a movement**, even where an
  unrelated drift (a promotion line the booking no longer carries) makes the
  totals miss: the re-price re-prices every strand from the live ledger, so it
  supersedes the stand-ins just the same — each is reversed, and nothing more
  posts.
- **Otherwise** (the re-base declined, or the charges do not carry the price):
  the share posts as the stand-in for money the headline has not moved yet, at
  what the closure actually returned: on a booking cancelled first that is the
  share netted against the cancellation, and nothing posts where it netted to
  nothing (#3791, #3835, `INV-PAY-113`). A bank-transfer hand-back's
  `BANK_REFUND` line is sized the same way.
- **An agreed give-back is not a stand-in** (#3791). A review that gives back
  applied credit on a booking its credit covered has agreed a lower price than
  the strands say, by the give-back beyond its re-price. That posts as its own
  `AGREED_ADJUSTMENT`, keyed `agreed-give-back:<taskId>`, whatever the charges
  carry and in place of the share's stand-in, and no later re-price reverses
  it: the strands never come to carry it, and the invoice already took it off
  (`INV-PAY-113`). A cancellation still reverses it with the stay.

Why the re-price carries the share: where the officer typed night prices,
`checkStoredNightPriceRepair` requires them to come to the strand's stored total
plus or minus exactly the share (`settlementDeltaCents`). Where no boxes were
offered, the share settles the parked structural change the re-price also
records (a removed guest's nights).

The result, after every closure in any order: `owed(b)` equals what the
booking's own figures say — its final price less what has been paid, net of
refunds — or, while a re-base declines, that figure plus the stand-ins. What it
does not settle: a share that differs from the re-price's movement (a fee kept
back, a goodwill figure, a share on a closure that moved nothing) leaves
`owed(b)` equal to the booking's figures and not to the share, exactly as an
unparked removal with a policy-retained amount does today. A CHARGE share the
price does not carry also leaves its pending ask above `max(0, owed(b))`, so
§6's `additionalAmountCents` identity does not hold until it is captured or
withdrawn; #3583's census classifies that booking as `RETAINED_REVIEW_SHARE`,
not as a disagreement (and, once collected, counts it as `RETAINED_COLLECTED`
information). #3611 named what the club keeps for a **cancellation**
(`CANCELLATION_FEE`, §5.1). An edit's kept-back share is not a cancellation fee,
but a later cancellation does carry it: it sits in paid money above the price,
outside every tier, so the cancellation's kept line holds it, names it as more
than the policy fee, and freezes the excess (§5.1, review D1). A stand-in still
live when the booking is cancelled is reversed by the cancellation.

**The ask is the one place today's shape survives.** `additionalAmountCents`
is retired (it is `max(0, owed(b))`), but the `ADDITIONAL` transaction row
remains because it is what Stripe, Xero and the reminder cron act on. That is
a collection instrument, not a money fact, which is why it is not a line.

## 6. The projection guard

Until §7's reads switch, `Payment.amountCents`, `creditAppliedCents`,
`refundedAmountCents`, `additionalAmountCents`, `changeFeeCents` and
`Booking.finalPriceCents` are **projections** of the ledger:

```
finalPriceCents        == Σ GUEST_NIGHT + PROMOTION + GROUP_DISCOUNT + adjusted(b) − agreed give-backs   (not cancelled)
owed(b)                == 0                                                          (cancelled, once its refunds have posted)
amountCents            == Σ CARD_CAPTURE + BANK_RECEIPT + CASH_RECORDED     (gross of refunds — today's meaning)
creditAppliedCents     == Σ CREDIT_APPLIED (a give-back is a negative line; a restore is CREDIT_ISSUED and leaves it alone) — EXCEPT where the Xero allocation repair capped the mirror at the payment amount; C4 classifies that, on evidence the money adds up
refundedAmountCents    == -Σ CARD_REFUND − Σ BANK_REFUND anchored GROUP_SETTLEMENT   (an IB group plan's refund raises the column in the same transaction, #3854)
changeFeeCents         == Σ CHANGE_FEE
uncollected ask        == max(0, owed(b)) while the payment's latest, unwithdrawn ADDITIONAL row is not captured, else 0   (not cancelled)
owed(b)                == INV-PAY-047's residual + the uncollected ask + issued credit the refunded column never counted − the agreed give-backs the credit rows evidence   (not cancelled, confirmed)
```

**The six leave a gap, which the seventh closes** (#3583's review). A
`CREDIT_ISSUED` or `BANK_REFUND` line projects no column of its own, so one
could be missing or wrong with all six agreeing — a reduction credited to
account without its line read the same as with it, `owed(b)` −$50 against $0.
Every line moves `owed(b)`, so a live booking's `owed(b)` is held against what
its columns say is owed, and a missing credit line is coverage
(`UNPOSTED_CREDIT`). A settle that wrote the credit mirror as price minus
settlement can only differ from the applied rows when the money does not add
up — #1641's double charge — so that shape is `KNOWN_DEFECT_HISTORY`, which
holds the gate, not a mirror class. It is named by shape, not by date: the path
that makes it may still be live.

**The first identity as first written was wrong** (#3583's plan): it read
`finalPriceCents == charged(b) + adjusted(b)`, but `charged(b)` includes the
change fees and `finalPriceCents` never does (`INV-PAY-047`'s change-fee term).
The price is the night, promotion and group-discount lines plus the agreed
adjustments — the form §5.3's closure rule already uses. The ask's column side
is `outstandingAdditionalAskCents`, the money half of `INV-PAY-047`'s own term.

**A review line is judged by what its closure credited** (#3583 against
#3791, `booking-ledger-projection-census-review-adjustments.ts`). An agreed
give-back (§5.3) is a price below the strands', and `finalPriceCents` is
re-based from the strands, so the price identity leaves it out; the residual
counts the give-back as still owed, so `owed(b)`'s column side takes it off.
Neither figure is stored per task, so each is read from the money it is made
of, each row used once: a give-back line plus its closure's re-price (the
`PRICE_REBASE` row's `newData`) must equal one review give-back row
(`BOOKING_APPLIED` naming the booking as source and target), and a stand-in
posted after a cancellation for less than the share must be its task's own
refund to the capture plus, where that is less, one give-back row, one share
credit, or both — a task that ever refunded the capture, by a hand-back
since reversed too, never mints, so a give-back row alone (#3913). A line
nothing makes is named; where the rest are each made alone but not together,
the one line without which they are made is named, and where more than one
could be (two may be wrong together), every line drawing on a row. That
refund (#3835, #3907) is the card debt the task froze (its review recovery
key) or its `BANK_REFUND` line, the facts #3835's netting reads; it makes only
its own task's line, and a hand-back smaller than the share is borne out only
by the stand-in it makes. A stand-in whose task refunded the capture is judged
this way at the full share too. Any other stand-in is the share as typed. On a live
booking, a give-back row no line records and no re-price of a task without
one could absorb is counted on `owed(b)`'s column side, so a missing give-back
line is a disagreement. What the rows cannot say is which sibling a row
belongs to. That is harmless only while no row could be absorbed elsewhere:
a re-price drop on a review with no give-back line — a dismissed review's
included — can soak up a row, so a missing, forged or overstated give-back
line can leave every identity agreeing (#3583's delta review). So a live
booking holding a review give-back row and either such a drop, or more than
one row beside a give-back line, **fails closed** as `AMBIGUOUS_REVIEW_GIVE_BACK`:
three booking-level instances — the give-back lines, the rows and the
unmatched drops — each acknowledged to the cent, so the owner's sign-off goes
stale if any moves. The exact checks still run beside it. A cancelled
booking's `owed(b) == 0` checks only the total, so where its give-back and
share-credit rows could make its stand-ins another way at the same total,
lines swapped between siblings still agree; that booking fails closed too
(#3913), its figures the stand-ins, their own refunds and the rows. One
task's, or stand-ins the rows make only one way, stay exact. The search for
makings is bounded per booking, so many reviews and share credits cannot hold
the census's snapshot: where the bound stops it, the booking fails closed the
same way, its first figure saying so — never exact. Two limits remain.
Sibling bank hand-backs swapped together with their stand-ins also agree,
since nothing else records which task's hand-back a transfer was. And no
field of the give-back row can name its task: stamping it needs a column, so
it is left to a later change.

`pnpm run booking-ledger:census` (#3583, `INV-MONEY-037`; read-only, one
`RepeatableRead`, `READ ONLY` snapshot — the `censusBookingMoneyReconciliation`
pattern, `INV-MONEY-031`) evaluates those seven identities, and since #4627 an
eighth, `JOURNAL` (the member-money journal's charges against the lines it
links, `INV-MONEY-044`), for every booking and
reports, per identity, the count that applies, agrees, disagrees, is
classified or is a coverage gap, and per disagreeing booking both figures and
the delta — never a repair. It also reports **coverage** (bookings with money
columns and no lines at all; paid bookings not confirmed on the ledger; edits,
change fees and credit rows no line records; a captured transaction or a
recorded refund with no live `capture:` / `refund:` line of its own,
`UNPOSTED_SETTLEMENT`; on `owed(b)`, a legacy seed's refund or a V3
hand-back no line can yet record, `UNPOSTED_LEGACY_REFUND`; and a group-settled
child with no lines whose planned lines would not agree outright,
`GROUP_SETTLEMENT_UNPOSTABLE`, below), **integrity** (a reversal naming
no line or not its exact opposite, a second live night, an unknown key
namespace or one on an anchor it never posts under, a live line its source row
— or the CANCELLED event's frozen kept figure — no longer bears out) and a
verdict, `GATE_OPEN` or `GATE_CLOSED`.

**A named class explains an exact amount.** The differences this section
already expects — and the ones its children found — are classes in
`booking-ledger-projection-census-classes.ts`, each computed from the
booking's own rows — never from the delta — and matched to the delta to the
cent: `NOTHING_CAPTURED` (a booking not paid whose payment is not captured);
`CREDIT_MIRROR_XERO_CAP`; the refunded residual's `REFUND_MIRROR_HAND_BACK`,
`_CREDIT_ALLOCATION`, `_FAILED_REFUND` (only where the refund's own line was
posted and reversed) and `_LEGACY_SEED` (only what no credit or hand-back
row explains, a V3 hand-back included: an allocation onto a backfilled
transaction is counted once),
and `V3_LEGACY_HAND_BACK` (a completed late-capture hand-back on a deleted
booking's card payment, `isLateCaptureHandBackTask`: the typed kind, or a row
from before `kind` existed whose stored reason is one of the four frozen
sentences) — the last
two on the refunded column only, since on `owed(b)` they are money the ledger
is missing; `CHANGE_FEE_REVERSED_BY_CANCELLATION`;
`RETAINED_REVIEW_SHARE` (§5.3); and a cancelled booking's `IN_FLIGHT_HAND_BACK`,
`IN_FLIGHT_REFUND`, `V5_PLANNED_REFUND_SHORT`, `D2_DISMISSED_HAND_BACK` and
`REFUND_APPEAL_PAID` (#4120). That last is a refund appeal paid back after the
cancel: it returns more than the cancel kept and no charge line says so. It is
sized from each approved appeal's own outcome as the refund-requests screen
reads it (`readApprovedAppealOutcomes`, `approvedAppealRefundedCents`), by
card (its own, or the group organiser's, #3956) or by its own completed
hand-back, and never from the lines. A closed card refund counts only for what
stands behind it, so a by-hand refund that is not the appeal's stays a
disagreement (`INV-PAY-118`). An appeal's hand-back is never the
cancel's in-flight or dismissed one, nor is its card refund still retrying the
cancel's in-flight refund, because the cancel never netted either. A refund the app holds (ALP-1230,
`INV-PAY-196`) is no appeal: nothing was kept for it, so while it waits, and on
its task once approved, it is the cancel's in-flight hand-back. Answered as a second refund, it leaves
what any refund known only from its credit note leaves: no line records that
money, so the residual names no reason. A hand-back
dismissed as raised in error (#5355) may duplicate one another task or line
already accounts for, so the residual is tried with it counted and then
without; one the member declined always counts. An unpaid,
dismissed or declined appeal explains nothing, nor does one paid for a
different amount than the ledger shows. The class checks a booking's total
against its appeals' outcomes, not which ledger lines are the appeal's. An
appeal's card refund closed as paid another way counts only what was paid
back: a part close's unpaid rest is read from the close's task as not refunded
(`cardRefundClosedUnpaidCents`). Such a close counts what it paid even where a
late card refund for the same money then fails (`INV-PAY-142`). A later failure
follows any other debt back to the appeal. A short plan excludes what its
refund row never planned (`INV-PAY-118`): if $70 of $100 went back, only $70
explains PRICE. An approval before ALP-921 also counts the refunds Stripe made
as it was approved that its card refund row does not hold
(`inlineCardRefunds`). Where no record links a refund to an old approval, or
the payment's shared cap cuts an appeal's debt, that part explains nothing. A
refund is in flight while the recovery runner will still make it: pending,
processing, or failed with a retry scheduled and attempts left
(`isPaymentRecoveryOperationInFlight`, #3854 K1); an exhausted one is not, and
the money it owes back is a disagreement.
`GROUP_REFUND_DIVIDED_AFRESH` (#5631) is a joiner whose share of an old
whole-group refund changed when Stuck States divided it by current booking
value: the kept figure was posted less the share first saved, and stays as
charged. It is the saved share less the recorded one, both read from the
settlement's `refundPlan`, the saved one capped at what the payment could still
return when the group was cancelled, so an appeal paid since is left out of that
cap. An edit's card refund still owed at the cancel and made since is not. The
kept figure never netted one, so that child disagrees, by the refund or, if less,
by what its payment had left after its saved share.
`V5_PLANNED_REFUND_SHORT` is a card cancel's refund plan short of the refund
due. The plan is the cancel's own card refund rows: a member's cancel's one
row, or a capacity race's, one per intent (`isBookingCancelCardRefundRecoveryKey`,
the rule the booking page reads them by, #4147). The refund due is the
CANCELLED snapshot's settled figure, except on a capacity race: since #4125
that figure is the plan's total, so what it owes back is all it did not
retain (`paidAmountCents` less `retainedAmountCents`), but never more than the
ledger captured. A charge the payment's records never captured never reaches
`owed(b)`, so V5 does not name it; `CAPTURED` reports that gap. A capacity
race whose plan fell short of what was captured, or was empty, is named for
the rest with the detail `capacity race`, and one whose refund is dead
disagrees, like any other. Since #4154 the rest is a hand-back task to check,
raised with the cancel (`INV-PAY-135`): marked paid back, it posts the
`BANK_REFUND` line a card refund shortfall's part posts (`INV-PAY-129`), so
the booking agrees; open or dismissed, nothing is posted and V5 still names
the rest, the dismissal's note saying how it was settled.
`AMBIGUOUS_REVIEW_GIVE_BACK` is a booking whose review give-back rows
the census cannot attribute to their tasks (below the review-line paragraph).
`KNOWN_DEFECT_HISTORY` finds bookings #3791, #3792 or #1641's shape damaged,
where the ledger is right, and `GROUP_SETTLEMENT_OFF_LEDGER` a group-settled
child the back-post has not yet posted — a child with no line, no transaction,
refund or credit row of its own and no credit, refund or change-fee figure,
whose money moved only through the organiser's settlement. Owner decision 2A
exempts the class from the gate because #3854's poster posts the child, so the
census names it only where those lines would make it agree: it plans them in
memory from its one snapshot through the back-post's own planners
(`booking-ledger-group-child-plan.ts`, the confirmation and cancellation
planners) and judges the result. A child whose planned lines would leave a
disagreement, a gap, an integrity finding or a class — shares that do not add
up, a #3653 refund whose retry is exhausted or still in flight — is
`GROUP_SETTLEMENT_UNPOSTABLE`, a coverage gap no acknowledgement signs (#3854
F1). The evaluation says which (`groupSettlementUnpostable`): `REFUSED` or
`POSTS_NOT_AGREEING` — correct the history; `POSTS_WITH_CLASS` (an in-flight
refund) — run the back-post, then acknowledge the class it shows. Since #3854 a newly settled child holds lines, so the class is history
only: its `GROUP_SETTLEMENT` share is checked against the child's payment
under a settlement that captured — `REFUNDED` included, since an organiser
cancel at 100% leaves the share standing beside its refunds (K2) — and a plan
refund against the frozen plan (`booking-ledger-projection-census-group.ts`); a
child settled before #3854
that holds only a #3653 refund line is `NOT_CONFIRMED_ON_LEDGER` coverage; a
pre-#3653 plan's one group retry still in flight is the child's planned share
as `IN_FLIGHT_REFUND`; and an organiser cancel freezes no kept figure, so its
`CANCELLATION_FEE` is not drift-checked (it is the share less the plan's
refunds, which the back-post re-derives from the rows). The owner releases a finding from the gate by listing it, to the
cent, in an acknowledgement file the census reads; a figure that has moved since
is reported stale and still holds.

**This census is the cut-over gate, not a monitor** (§7, D-3532-1). Its
load-bearing run is once, over the club's whole booking history, after the
back-post: every booking ever made, every event kind that has ever occurred,
compared line-against-column. Zero disagreements and zero coverage gaps is
what permits Release 2 — precisely, zero **unclassified** disagreements, zero
coverage gaps, zero integrity findings and no booking in a class that holds
the gate, every other class acknowledged by the owner on #3583 — instance by
instance, to the cent, in the acknowledgement file, save
`GROUP_SETTLEMENT_OFF_LEDGER`, which the owner decided is listed only (and
which names only a child whose planned lines agree), and `REFUND_APPEAL_PAID`,
listed only too (owner decision on #4075) — because a
literal zero is not reachable on a live history (in-flight refunds and the
classes above are expected states). A disagreement is a poster bug, fixed and
re-run. It
then keeps running — in CI against the seeded database, and on the operator's
word against production read-only — for as long as the columns exist, which
is what makes Release 2 reversible.

The census retired `auditIbAppliedCreditStrands` (`INV-PAY-047` (3)): that
script's identity is one of the seven, and its #1620 count — applied credit on a
live internet-banking payment that no Xero note allocates — is reported beside
the credit identity as information, since it is a Xero exposure figure rather
than a ledger identity. Each booking on it is realized only where settlement
evidence proves its current invoice paid, and otherwise unverified, never
unpaid (#3632, `internet-banking-settlement-evidence.ts`). #1641's card
double-pay audit stays where it is.

**The back-post skips an edit that has already posted (#3582).** Any
`BookingModification` with a line anchored `MODIFICATION`/`<its id>` has posted,
and sum-or-nothing (§5.1) makes that all of its lines. #3583's back-post must
skip it: its stored `priceLines` fold runs across guests and nights, so they
cannot regenerate the per-night `modification:<id>:night:<guest>:<date>` keys or
the `reversal:<lineId>` targets (which depend on which line was live when the
edit posted), and a back-post from them would mint different keys that
`ON CONFLICT` cannot catch — a night charged twice. The back-post posts only
through the key functions in `booking-ledger-posting-keys.ts`.

**How the back-post posts history (#3583 PR 2, `booking-ledger-back-post.ts`,
`pnpm run booking-ledger:back-post`).** It runs the live posters over each
booking, one transaction per booking, never a second statement of a line's
shape: the settlement and credit syncs; the hand-back poster for a completed
task the resolver's route rule sends by hand; the confirmation planner over the
night rows as they stand — every strand night by night, an inexact one
included (orchestrator decision A: a strand-sized line fails
`isSingleNightLine`, so no later closure on the booking could post); the edit
planner for an old edit — its change fee alone where the confirmation it now
posts already holds its nights, or, on a booking C1 confirmed, the nights every
unposted later edit moved, re-derived from the live lines and the night rows,
anchored on the latest of them and checked against their `priceDiffCents` (a
re-price's recorded movement), with `priceLines` read only to check that
total. Which edits still await lines is ONE rule the census shares
(`postConfirmationEditsWithoutLines`): an edit with no line of its own that a
later edit with lines has passed is carried. The back-post may have folded its
nights onto that later one; a live edit posting past it never does (it refuses
unless the ledger already holds the nights it moves), so its money may still be
missing. The census therefore tries the awaiting edits alone and then the
carried ones with them, both as coverage, never a signable disagreement; the
back-post plans in the same order, and posts a carried edit's change fee
whatever its nights' state. A second run finds nothing left; and the cancellation poster, with the kept figure the CANCELLED event
froze or, on a snapshot from before #3611, that figure replayed from its frozen
retained figure and the booking's credit rows through `cancellationKeptCents`.
It takes the live posters' locks in canonical order (`lock(1)`, the lodge key,
the member credit-ledger keys, then the payment and booking rows) and re-reads
under them. **Never guessed:** the booking is then judged by this census's own
evaluation inside the same transaction, and one left disagreeing, gapped or
with an integrity finding is rolled back and listed with its reason and both
figures; so is one it cannot plan (an unpriced night, nights that do not make
the final price), and so is one whose transaction fails for any other reason
(`UNEXPECTED_ERROR`) or waits past its lock timeout (`LOCK_TIMEOUT`), without
stopping the run. A named class is not a refusal. **A group organiser's
settled child (#3854, `booking-ledger-back-post-group.ts`)** is posted through
the live group posters' planners and keys: its confirmation (the settle's own
rule, cancelled or not), its share from `planGroupSettlementShareLines` over
every child the settlement paid, each at its payment's `amountCents` — sum or
nothing, refused as `GROUP_SHARES_DO_NOT_RECONCILE` — a mirror plan's refund
from `planGroupSettlementRefundLine` only once its mirror is written (an
unmirrored one is the recovery replay's to post, under the same key), and an
organiser cancel's kept figure from `groupSettledChildKeptFrom` (the live
cancel's own), with the payment as it stood at the cancel. The census plans a
child with no lines through the same module (above). A #3653 refund posts from
its own row through the settlement sync. A later replay, retry or #3653 refund
therefore finds its key posted. A child it cannot post is listed `CANNOT POST`
with its reason like any booking, and the census holds the gate on it
(`GROUP_SETTLEMENT_UNPOSTABLE`, or `NO_LINES` for one with money of its own). The dry run is the same transaction, rolled
back. Every run has an id and window, and names each line it inserted. What it does not reconstruct, and so lists: a review give-back or stand-in
a closure before #3582 would have posted, an edit-review hand-back made by hand
before #3599, a legacy card refund or a collected extra Stripe's stored records do not prove, and a completed review that never re-priced (its id is in the refusal).

**Rows a pre-ledger payment never had (#4521, `booking-ledger-back-post-legacy.ts`).**
Before it reads the booking, the back-post seeds the payment's missing
transaction rows through the live seeding writer
(`ensurePaymentTransactionsBackfilled`), inside the same transaction and locks
(owner decision Q1, 26 Oct 2026). Only a payment that names a Stripe intent can
be seeded. Each row carries its payment's date, because an extra dated today
would be chased as if asked for today. Seeding splits the payment's total
between its charges, so a stored Stripe capture at any other figure refuses the
booking (`LEGACY_CAPTURE_UNPROVEN`). Where seeding would clear the Net Collected
warning about a collected extra (`summarizeAdditionalLedgerGap`), every seeded
charge must have a matching stored capture, and the captured rows must come to
the payment's total. A payment naming one intent as both charges is
refused too. A seeded row's refunded total says how much went back, never in how
many parts, so a card refund with no `PaymentRefund` row is recorded only from
Stripe's own stored records (`StripeBalanceTransactionEvidence`), each under its
Stripe id: in the club's currency, none of them failed later, none recorded
differently already, none more than its charge leaves unexplained, and together
exactly the figure `legacySeedCents` gives. That is asked after the credit and
hand-back lines have posted, because each of those explains its own cents of the
total first. Otherwise the booking is refused whole
(`LEGACY_REFUND_UNPROVEN`), whatever the acknowledgement file says. It is refused too (`LEGACY_REFUND_STARTS_WORK`) where
recording it would raise the Xero refund note the app asks for, an officer's
question about a voided one included, which a
first refund row can do (`resolveStripeCashRefundEvidence`; the owner's question
on #3879), where it would make the refunded total read as short
(`deriveRefundedTotalShortfall`), or where the charge is a late capture. The refund
rows are written without raising the refunded total, which already counts them.
The back-post reads the owner's acknowledgement file by this census's own
matching rule (`judgeBackPost`): an exact entry lets its disagreement stand, a
moved one refuses the booking, and one that matches nothing fails the run. It
never waives a coverage gap, an integrity finding or a journal disagreement.

**A cancelled booking leaves the price identity (#3611).** A cancellation does
not touch `finalPriceCents`, while its charge side becomes what the club kept
(§5.1). So the price identity above holds only for a booking that is not
cancelled; for a cancelled one, the census's question is whether `owed(b)` is
zero once its refunds have posted.

## 7. Cut-over order

**Owner decision D-3532-1 (23 Sep 2026): prove against history, then cut over
fast — no shadow period.** The gate between posting and reading is *evidence*,
not elapsed time, and the strongest evidence available is the club's whole
booking history rather than a few weeks of new traffic: a month of live
bookings at this volume is a couple of dozen bookings and probably no
cancellation, hand-back or late capture, while the backfill exercises every
event kind that has ever occurred, thousands of times. So the census runs once
over everything, the reads move as soon as it is clean, and the columns are
dropped when the owner says so.

Three deploys, not three months.

**Release 1 — post and prove (children C1–C4).** The table is added (expand,
`old_code_compatible = yes`, ledger row in `BLUE_GREEN_MIGRATION_SAFETY.tsv`);
every money fact in §5 posts its lines inside the transaction and claim that
records it — from its writer, or from a single point every writer of that kind
already passes through (§5.2); an operator script back-posts every existing booking; §6's census
compares the ledger against today's columns **for every booking ever made**.
Nothing reads a line. The exit condition is the census: zero disagreements and
zero coverage gaps, not a date. Anything it finds is a poster bug, fixed and
re-run — which is the whole point of doing this over history rather than over
next month's traffic.

**Release 2 — reads switch (children C5, C6).** Statement, emails, booking
history, finance reports, officer money panel and the Xero renderers read
`booking-ledger-balance.ts`. Each read moves in its own PR, with the census
green before and after; `INV-PAY-020`'s statement reconciliation becomes a
read of `owed(b)`. The columns are still written and still compared, so this
release is reversible by reverting the readers.

**Release 3 — contract (child C7), on the owner's word.** The six columns are
dropped, the fences that re-asserted them (`INV-PAY-047` (2)) are deleted, and
§9's `P` rows retire. Hours or weeks after Release 2, as the owner chooses;
the gap costs nothing but the unused columns.

Two rules survive the compression, because they are what make the speed safe:

- **No read moves before the census is clean over the whole population**
  (Release 1's exit condition). This is not a soak; it is a proof, and it is
  finished when it is finished.
- **No column is dropped in the same release as the code that stops writing
  it.** `BLUE_GREEN_MIGRATION_POLICY.md` forbids a child pairing an expand
  with its own contract, and the validator enforces it; a one-release drop is
  available only as a `windowed` row behind a maintenance window (the #2520
  precedent, an owner directive on 3 Aug 2026) and is not worth it here,
  because keeping the columns through Release 2 is what makes Release 2
  reversible.

## 8. Renderings

Every surface below is a **pure function of a ledger slice** and the
booking's identity, in one module each, none of which reads a `Payment` column
after C5:

| Surface | Slice | Module |
| --- | --- | --- |
| Member statement / booking page money panel | all lines, grouped by side, `owed(b)` | `booking-ledger-statement.ts` |
| Confirmation email (`INV-PAY-020`) | `CHARGE` + `CREDIT_APPLIED` + the settling line | `booking-confirmation-money.ts` |
| Modification email (`INV-MOD-042`) | the `MODIFICATION` anchor's lines | `booking-modification-money.ts` |
| Booking history narrative (`booking-history-modification-narrative.ts`) | lines by anchor, `narration` | existing module, reading lines |
| Xero invoice / supplementary / credit note (§7 C6) | per §7 | the existing builders, reading lines |
| Finance reports, exports (`INV-MONEY-031`'s consumers) | sums by kind and month | existing modules |

One rendering is not a projection: the **verdict** (`INV-MONEY-031`) survives
as the census's per-booking result and stays officer-only.

## 9. Invariant gap analysis

Every `INV-PAY`, `INV-MOD`, `INV-MONEY` and `INV-ADDPAY` rule, classified.
No row is "unknown". Codes:

- **C — retired by construction.** The ledger makes the violation
  unrepresentable; the rule is deleted at C7 with a pointer here.
- **L — ledger equivalent.** The rule survives restated about lines; the
  restatement is given.
- **P — projection era only.** Holds the mirror true until C7, then retires
  with the columns.
- **U — unchanged.** Not about the money mirror (provider idempotency, card
  handling, capacity, policy, membership billing); untouched by this design.

### 9.1 `INV-MONEY`

| Id | Code | Ledger reading |
| --- | --- | --- |
| 001, 003 | U | cents everywhere; the line's three integer columns and the check constraint |
| — | U | `INV-PRIV` retention applies to `guestNames` on a line (D-3532-3) exactly as to the guest row it was copied from |
| 002, 008–022 | U | membership and joining-fee billing; a different ledger (`MembershipSubscriptionCharge`), out of scope by the issue |
| 004 | L | a flat price posts per-strand `GUEST_NIGHT` lines at the rebased figure |
| 005, 023–027 | U | promo caps count `PromoRedemption`/allocation rows, which stay the promo authority; the `PROMOTION` line is their posting |
| 006 | L | "reconcile back to cent-based ledger records" becomes literal: every Stripe/Xero amount is a line's `amountCents` |
| 007 | L | an `ADJUSTMENT` line requires `postedByMemberId` and a narration; approval stays on `AdminCreditAdjustmentRequest` |
| 028 | L | a `GUEST_NIGHT` line posts one per priced night row, an inexact strand's included (#3583 decision A: a strand-sized line fails `isSingleNightLine`, so no later closure could post); provenance stays on the night row, and since #4317 an edit values every night by `INV-MOD-028`, whatever its provenance |
| 029 | L | `PROMOTION` line = the promo build-up; unknown posts nothing and the census reports the gap, never zero |
| 030 | U | reader discipline; the ledger readers follow it |
| 031 | L | the verdict becomes the census's per-booking result (§6, §8) |

### 9.2 `INV-PAY`

| Id | Code | Ledger reading |
| --- | --- | --- |
| 001, 038, 039, 040, 049 | L | mark-paid posts `CASH_RECORDED` with the officer; the provenance columns become that line's `postedByMemberId`/`postedAt`; refusals unchanged |
| 041, 042, 043 | U | invoice-mint fences, inbound PAID raise, duplicate-capture auto-refund — the refund posts a `CARD_REFUND` |
| 044 | L | a manually settled cancellation posts `BANK_REFUND` only when the hand-back completes (§5.2) |
| 045 | L | reversal permitted while no later line is anchored after the `CASH_RECORDED` line |
| 046 | C | an upward delta is `owed(b) > 0`; it cannot be absorbed or dropped because nothing stores it |
| 058 | U | the not-covered settle's intent handling |
| 047 | C | the identity *is* `owed(b)`; (1) construction and (2) the fence exist to keep a stored copy true — retired with the copy; (3) is the census |
| 048, 009, 010, 011, 012 | U | the credit election (a pre-settlement intent, not money) |
| 050 | L | a Stripe refund note renders a `CARD_REFUND` line; the "refunded-amount mirror" no longer exists to be rendered by mistake |
| 103 | P | the transaction mirror's card-refund increment (#3640); a `CARD_REFUND` line posts once per refund row by construction, so it retires with the column |
| 051, 067, 060, 068, 096, 097, 099, 100 | U | the review task's lifecycle; it anchors `ADJUSTMENT` lines and is otherwise unchanged |
| 052–054, 073–080 | U | saved-card handling |
| 055, 081–090 | L | one attempt = one `PaymentTransaction` = at most one `CARD_CAPTURE` line (anchor uniqueness per transaction id) |
| 056, 091, 092 | U | recovery terminality |
| 057, 093, 094, 095 | L | withdrawal cancels the instrument; `owed(b)` is unchanged (§5.3) — 093 "never writes off the debt" is structural |
| 061, 069 | L | a completion posts an `AGREED_ADJUSTMENT` where no closure re-price records its money (§5.3); the direction is the line's sign; the settlement path chosen at completion posts the §5.2 line |
| 062, 098 | L | one edit raises one ask for `max(0, owed(b))`; a replacement ask's "carried" figure is the same derivation, `carriedAskCents` retires |
| 101 | L | `settlementMethod` on the line is the recorded decision the document names |
| 070, 063, 071, 072 | L | the Xero leg bills the anchor's slice; a shortfall is a slice whose lines post after the invoice was sent |
| 064 | L | recovery replays close debt only when an ask row exists — unchanged in shape, `owed(b)` replaces the stored figure |
| 065 | L | a card refund caps at Σ `CARD_CAPTURE` − Σ `CARD_REFUND` for the anchor, derived |
| 066 | U | the edit fence an open review held (retired by #4344 wave C2); DB constraints unchanged |
| 002–008 | U | credit election and $0 settlement; 007's "$0 settle" posts no settlement line and `owed(b) = 0` |
| 013, 014, 015 | U | Stripe and IB paths stay distinct; the line records the method, the anchor the provider |
| 016, 017 | U | holds and hold-expiry release (§5.2: no line) |
| 018 | C | "captured" is Σ `CARD_CAPTURE` for the booking; nothing else can be rewritten to say otherwise |
| 019 | L | applied credit is conserved: its restore posts one `CREDIT_ISSUED` line for exactly what the tier restored, keyed by the restore row (unique per booking), and the `MemberCredit` row stays the credit authority |
| 020, 021, 022, 059 | L | the statement reconciliation is `owed(b)`; "pay the smaller" is a derivation over `CREDIT_APPLIED` and the charge slice |
| 023, 024 | U | how applied credit reaches Xero and Stripe (allocation, effective intent amount) |
| 167, 168 | U | how overpayment-backed credit reaches Xero (#5204): allocated at spend, removed at restore, a refusal stopping for finance; no line of its own, and the restore still posts 019's one `CREDIT_ISSUED` line |
| 169 | U | converting an overpayment into credit, and deducting backed credit (#5204): member-credit rows that name no booking, so no booking-ledger line |
| 025, 026 | U | cash evidence before crediting; a `BANK_RECEIPT` posts only on that evidence |
| 027, 028, 029, 030 | U | idempotency and provider retry; posting is inside the same idempotent claims |
| 031–037 | L | group settlement and organiser cancel (#3854): each paid child posts its share anchored `GROUP_SETTLEMENT`, and a frozen plan's refund under the same anchor; 037's "no child mirror applies twice" is C once the mirror is gone |
| 114 | L | a child's refund out of the combined card payment posts `CARD_REFUND` from its refund row, reversed if Stripe fails it (#3854) |

### 9.3 `INV-MOD`

| Id | Code | Ledger reading |
| --- | --- | --- |
| 001 | L | "never desynchronise money" — money is one table; the rest of the list (guests, Xero, beds, audit, waitlist) unchanged |
| 002 | C | traceability is the anchor column |
| 003 | U | transient intent failure recovery |
| 004, 019, 020–024, 025 | U | dates, windows and minimum stay |
| 005, 006, 026 | L | locked nights are `GUEST_NIGHT` lines that a re-post preserves (same unit, same tier); only reversed lines reprice |
| 007, 008, 009, 010, 027, 029–035 | U | rates, eligibility, snapshots |
| 011, 012 | L | a reduction posts a reversal; the refund/credit line follows the tier; "over-consumed slice" is Σ `CREDIT_APPLIED` − `charged(b)` |
| 013 | L | a modification parked before #4317 posted nothing (§5.1) |
| 014, 015, 016, 017 | U | Xero credit-note allocation mechanics (`MemberCreditNoteAllocation` stays) |
| 018 | U | lifecycle transitions |
| 028, 036, 037, 045–048, 051–054 | L | the night row stays the sold-price authority; the line posts from it; a blank posts nothing; the repair store's writes reverse-and-re-post |
| 038 | C | three consumers of a re-based strand read one line set |
| 039 | L | whole-guest vs individual-night evidence decides the grain a strand posts at (§7 C1) |
| 040, 041, 042, 043, 044 | U | since #4317 every edit door prices and posts as §5.1; parking is legacy |
| 049 | L | during an open review the pre-edit lines stand; `owed(b)` is the pre-edit figure |
| 050 | U | the placeholder link and the other-club tick |
| 055 | L | closing re-prices = reversal + re-post from strands, or declines (posts nothing) |
| 056 | U | operation-grain provenance |
| 057 | U | cancellable statuses |
| 058 | L | `priceLines` become the `MODIFICATION` anchor's lines; "every reader reads those rows" is the design's premise |

### 9.4 `INV-ADDPAY`

| Id | Code | Ledger reading |
| --- | --- | --- |
| 001 | L | "who is owed" is `owed(b) > 0` and the booking status together |
| 023 | L | a retired obligation is a reversed `AGREED_ADJUSTMENT` or a reversed charge; the intent cancel is unchanged |
| 024–029 | U | the reminder cron |
| 002–013 | U | side doors, approvals, quotes, the name lock |
| 014 | L | a reduction against an unpaid invoice renders the reversal slice as a credit note |
| 015 | C | "capped by booking worth, never the payment mirror" — there is no mirror; the cap is Σ captures for the anchor |
| 016 | L | a credit-settled reduction posts `CREDIT_ISSUED` against the capture lines it allocates |
| 017 | L | a net-positive mixed edit bills the `MODIFICATION` slice on one supplementary invoice |
| 018 | L | the `CARD_REFUND` line and the `PaymentRefund` row are written before the provider call |
| 019 | U | contact resolution |
| 020 | L | stepped refunds are stepped `CARD_REFUND` lines; the credit notes render them |
| 021 | L | for Stripe payments the line set is truth; inbound Xero raises, never posts |
| 022, 030–035 | U | soft delete |
| 036 | L | a late capture posts `CARD_CAPTURE`; the task queues the person |
| 037, 038, 039 | U | orchestrator decisions on the late-capture path; the owner has not ruled and this design does not rule for them |
| 040 | L | withdrawal retires instruments and posts nothing (§5.3) |

## 10. Child issues

Each passes the four-question test on its own: one release outcome, safe on
`main` alone, no other child needed for it to be true, no shared-file reason
to bundle.

| # | Title | Ships | Risk |
| --- | --- | --- | --- |
| [#3580](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3580) | `BookingLedgerLine`: expand migration, the write-only Prisma extension, confirmation-time charge posting | a table nothing reads | High (schema) |
| [#3581](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3581) | Settlement lines from payment rows — card capture, bank receipt, cash recorded, card refund, and their reversals — converging where the payment mirror is derived | lines nothing reads | High (money writers touched, no behaviour change) |
| [#3599](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3599) | Settlement lines from account credit (applied, issued, restored) and the hand-back — split from #3581, whose chokepoint never sees them | lines nothing reads | High |
| [#3582](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3582) | Posting from the edit, review-share, rebase and cancellation writers | lines nothing reads | High |
| [#3583](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3583) | The back-post script for every existing booking, and `pnpm run booking-ledger:census`: the seven identities (§6; `JOURNAL` joined them in #4627), coverage, the invariant entry, the CI seed run | a dry-run report and a read-only census — **the cut-over gate** | High |
| [#3854](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3854) | A group organiser's settlement: the `GROUP_SETTLEMENT` anchor (expand), each settled child's confirmation and share, the organiser cancel's plan refunds — owner decision 2A on #3583, before #3584 moves a reader that shows a group child | lines nothing reads | High (schema, money writers) |
| [#3584](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3584) | Reads switch, one surface per PR: statement, emails, history, reports, officer panel | member-visible figures from the ledger, census-proven equal | High |
| [#3585](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3585) | Xero renderers read ledger slices; `settlementMethod` names the method on every credit note | Xero documents unchanged in content | High |
| [#3586](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3586) | Contract: drop the six columns; delete the `INV-PAY-047` fences; retire §9's `P` rows | the mirror is gone | Critical |

#3580–#3582 may run as parallel lanes (distinct writers) and compose
**Release 1** with #3583, whose census must be clean over the whole history
before #3584 opens. #3584 and #3585 compose **Release 2**; #3586 is
**Release 3**, on the owner's word. Filed 23 Sep 2026.

## 11. Decisions this design takes, and the ones it leaves to the owner

Taken here, on the evidence above:

- **One table, three sides** (charge / settlement / adjustment), not three
  tables — the balance is one sum and the census one query.
- **The ask is not a line** (§5.3).
- **Account credit stays in `MemberCredit`**; the booking ledger posts the
  booking-side leg and links the row (`INV-PAY-019`).
- **Night rows stay the sold-price authority** until C7, and after it: a
  `GUEST_NIGHT` line is a posting of a night row. Since #4317 an edit values
  those rows by `INV-MOD-028` and its lines post the values (§5.1).

Owner decisions (#3532, 23 Sep 2026):

**D-3532-2 — decided 23 Sep 2026: drop the columns.** C7 removes
`Payment.amountCents`, `creditAppliedCents`, `refundedAmountCents`,
`additionalAmountCents`, `changeFeeCents` and `Booking.finalPriceCents` in the
two-step stop-writing-then-drop sequence, and deletes the fences that existed
to keep them true. A guarded copy is still a copy.

**D-3532-3 — decided 23 Sep 2026: copy the guest names onto the line.**
`guestNames String[]` on `CHARGE` lines, as `ModificationLine.guestNames`
already does, so a document rendered from a line reads the same years later.
The accepted cost is that a name in an immutable row cannot be corrected in
place; a correction is a reversal and a re-post, and `INV-PRIV`'s retention
rules apply to the column as they do to the guest row.

**D-3532-4 — decided 23 Sep 2026: bookings only.**
`MembershipSubscriptionCharge` does not join this ledger; it keeps
`INV-MONEY-008`'s immutable-snapshot rule.

**D-3532-1 — decided 23 Sep 2026: prove against history, then cut over fast.**
No shadow period. Release 1 posts and back-posts, and the census proves the
identities of §6 over every booking ever made; Release 2 moves the reads as soon
as that is clean; Release 3 drops the columns on the owner's word. §7 carries
the reasoning and the two rules that survive the compression.

## 12. Provenance

#3527 (programme), #3272 (provenance and build-up: `INV-MONEY-028`–`031`),
#3530 (stored lines: `INV-MOD-058`), #3531 (exact night prices; the
population C1 back-posts), #3528 (the withdrawable ask), #3529 (the settlement
method on refund documents: `INV-PAY-101`), #2397 (the generalised mirror:
`INV-PAY-047`), #3340 (the second-edit deletion — the bug class §1 names),
#2902 (fictitious refund notes from a mirror read).

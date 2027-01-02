# Payment And Settlement

Audience: Developer, Agent.

Prefix defined in this file: **`INV-PAY`** — how money is taken, cleared,
credited and refunded: settlement paths, account credit, Stripe and Xero
reconciliation, and group settlement.

Read this file when you are changing anything that takes, clears, credits or
refunds money.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) — every `INV-*` ID
with a one-line description of what it covers. ID scheme and allocation rules:
[`SCHEME.md`](SCHEME.md).

Every heading below whose whole text is an `INV-*` ID defines that invariant. IDs
are permanent: never renumbered, never reused. **The text under each ID is a
verbatim move from the source document and must not be reworded in place** —
only the ID heading lines, and the editorial **Related:** lines directly beneath
some of them (#2707), were added. A `Related:` line is navigation, never part of
the rule: it names sibling IDs so a change to one prompts checking the others.

## INV-PAY-001

- **Manual mark-paid provenance for BOOKING payments (cash / off-Xero bank
  transfer), B5 #2262.** A booking's payment can be settled outside both Stripe
  and Xero by an audited finance:edit action, recorded on the existing `Payment`
  row by `manuallyMarkedPaidAt` / `manuallyMarkedPaidByMemberId` /
  `manualPaymentNote` / `manuallyMarkedPaidPreviousStatus`. Deliberately NO new
  `PaymentSource` member: the row settles as an ordinary `INTERNET_BANKING`
  payment, so every two-way branch in the codebase (refund-method coercion,
  refund planning, the reconciler) lands correctly, and the provenance columns
  carry the manual-ness. The provenance predicate everywhere is
  `manuallyMarkedPaidAt IS NOT NULL` **alone** — never conjoined with "carries
  no Xero id", because two stampers outside the cash-settle loop
  (`syncLinkedPaymentInvoiceMetadata` and the zero-cash arm of
  `invoice-paid-effects`) can legitimately stamp a Xero id onto a manual row and
  that must not launder its provenance.

## INV-PAY-038

- It is a SIBLING ENTRY POINT into the one settlement body in
  `payment-reconciliation.ts`, not a second settlement path: it executes the
  same lock ordering, the same post-lock re-read, the same
  bed check (`checkBedsForPayment`, `INV-LOCKOUT-042`), the same status-fenced
  PAID claim, the same bed reconciliation and the same
  durable `MEMBER_PAID` / `NON_MEMBER_CONFIRMED` event. It composes a THIRD
  lock tier (global → per-lodge → MEMBER-CREDIT) and derives the settlement
  amount itself: no client-supplied amount is ever accepted, and the mirror
  `amountCents + creditAppliedCents` = the booking's worth (`INV-PAY-119`) is
  asserted explicitly.

## INV-PAY-039

- It NEVER calls Xero and NEVER creates or voids an invoice. Marking paid is
  refused (409) when the payment carries a Xero invoice id, a refund credit
  note, a Xero id on any of its transactions, an active `PRIMARY_INVOICE`
  object link, a completed CREATE-INVOICE outbox operation, **or one still in
  flight**, and when the booking participates in a group settlement
  (`organiserSettled`). Every condition that can be expressed as a WHERE is
  re-asserted inside the fenced `payment.updateMany`, so an invoice minted
  between read and write yields count 0 → 409, never a double-apply.

## INV-PAY-040

- A capacity failure REFUSES and records nothing (owner decision, 28 Jul).
  The Stripe path's cancel-and-refund is not mirrored: no in-system money fact
  exists yet, so refusal leaves zero debt, and the invariant holds identically
  because the same check runs at the same point under the same locks.

## INV-PAY-041

- Every outbound invoice-mint surface is fenced on THREE levels: at the
  `enqueueXeroBookingInvoiceOperation` choke point (which every enqueuer funnels
  through), at settle time (mark-paid refuses while a CREATE-INVOICE operation
  is PENDING/RUNNING/WAITING_PAYMENT), and in the handler
  `createXeroInvoiceForBooking`, which re-reads provenance at execution time and
  abandons an operation queued microseconds before the settle committed. Without
  all three a manual settlement would have a real awaiting-payment invoice raised
  AND EMAILED to the member for money already collected in cash. The
  missing-invoices sweep, the force-sync affordance and the repair classifier
  additionally treat a manual settlement as "no Xero objects expected".

## INV-PAY-042

- RECIPROCAL fence: an inbound Xero PAID landing on a manually settled booking
  raises a counter in the inbound result, an error log, a durable admin-only
  `BookingEvent` (once per payment+invoice) and a cooldown-throttled admin
  alert — never a quiet `alreadyPaid`. It fires across PAID, CANCELLED (or the
  inbound path would mint member credit for cash an OPEN hand-back task
  already owes back) and COMPLETED, and it runs BEFORE the settle loop's
  transaction update so a Xero invoice id is never stamped onto the manual
  settlement's rows.

## INV-PAY-043

- **The settlement is recorded, never guessed** (#4211, owner decision 17 Oct
  2026): the winning PAID claim (`payment-settler`) writes
  `Payment.settledByTransactionId` (a bank receipt's PRIMARY row only when
  exactly one holds money); the manual reversal clears it.
- **The recorded settler is never refunded.** Its redelivery is
  `already_paid` whatever else holds money, COMPLETED too (#4285).
- **Every other card capture arriving on a PAID or COMPLETED booking is
  refunded** while the settler still holds net cash nothing else owns: a third
  capture, or a stray on a cash- or Xero-settled booking (#2262). Its alert
  and refund history name the settlement when a card settles it.
- **What the superseded machinery holds** (an unsucceeded operation, or a
  succeeded refund failed later that open rows owe back in full, #4227) is
  never the settlement and, unless a dead cancel's, never refunded on top
  (#4283) or named as another payment. Nor is one a duplicate-capture refund
  owns named, unless its refund failed later and open rows owe back less than
  all it holds.
- **No record, no automatic refund.** Paid before this release or by the
  old colour while another capture holds money, or a recorded settler no
  longer holding money, regardless: the arriving capture is kept
  (`duplicate_capture_kept`, no second confirmation or invoice); an
  unmuteable alert asks for a check, daily per capture. An owned duplicate
  re-sends its refund.
- **Limit:** PAID transitions no transaction settles (zero cash, full credit,
  $0 auto-pay, group settlement) never write it; a lone capture is
  kept and alerted unless a replay, retried until delivered or moot (#4285).
  Unsettled saved-card captures: new money; alerted if paid (bar silent
  keeps), else logged at day 7 (#5240).
- **One home**: `duplicate-capture-guard.ts`, sharing the Xero conflict's
  readings (#4283).
- Decided under `lock(1)`, enqueued before Stripe, one operation per
  (booking, intent).
- Proven by `issue-1992-duplicate-capture-refund`; on PostgreSQL,
  `third-duplicate-capture`, `completed-redelivery`.

## INV-PAY-138

**Related: `INV-PAY-043`** (what the superseded machinery holds) **and #1765**
(refund history).

- **A card capture on an intent an edit superseded never settles its
  booking** (#4300). The superseded machinery sends it back or, on a
  cancelled booking with the club's hold on, holds it for the treasurer.
- **One reading** (`superseded-capture-ownership.ts`), shared with the
  duplicate-capture guard; here any capture open rows owe back ANY part of
  counts too.
- **The settle refuses it under `lock(1)`**, beside the #1765 refusal:
  outcome `superseded_capture`, never a throw. Nothing confirmed or invoiced;
  the capture is handed off and the unmuteable
  `admin-superseded-capture-refused` alert sent, worded by booking status.
  The saved-card doors release their claim; the next attempt charges once the
  refund is in flight and owes back in full, and refuses until then (a dead
  refund: a person must act); the refusing door hands off every capture
  whose refund has not started.
- **The doors ask first** (`queueSupersededPaymentIntentRefundRecovery`, given
  the intent; a lost claim asks the reading again): the webhook,
  `confirm-payment` and the `/pay` link (its `paidPaymentIntentId`) also for
  a captured intent of the booking its pointer moved past, and the reconcile
  arms. `confirm-payment` answers 409
  `SUPERSEDED_CARD_PAYMENT_REFUNDING`; the pay step and link mint a repay
  intent (`_repay_<intent>_<amount>_<currency>`) and return
  `previousPaymentRefunding`, shown by one notice on both pages.
- **Never handed out again** (`supersededIntentReuseRefusal`): one
  `processing` answers `PAYMENT_PROCESSING` in its own words.
- **Retired** (`isCardIntentRetired`, through the doors' check) once the
  machinery owns it.
- **Every card surface asks the server what a redirect return or an in-page
  `processing` did** (#4955), never showing the pay buttons meanwhile;
  unsettled `processing` reads "being processed".
- Proven on PostgreSQL by `superseded-intent-card-doors.realdb.test.ts`, and
  by `superseded-capture-ownership.test.ts`, `payment-recovery.test.ts`,
  `issue-1992-duplicate-capture-refund.test.ts` and the door suites.

## INV-PAY-102

- **Card first, then bank: a booking is never collected by two instruments
  silently** (#3638).
- **The Internet Banking switch refuses unless the card intent is retired**
  (`isCardIntentRetired`): Stripe confirmed the cancel, the intent was already
  `canceled`, or it succeeded and the ledger shows it refunded (#1765). A
  live capture, or a cancel that throws, is a 409 writing no payment or
  invoice. Under lock(1) it refuses a payment now on a different intent.
- **Every card door attaches through `attachMintedCardIntent`** —
  `create-payment-intent` and `/pay/<token>` — under lock(1), re-reading the
  payment's source and the booking's status and refusing an Internet Banking or
  no-longer-payable one. Neither order leaves a live card intent beside an
  invoice, and no card row flips a switched payment back to STRIPE.
- **Inbound, a second instrument is raised, never skipped.** Under the settle
  loop's lock(1), a PRIMARY capture of another source is a conflict on a PAID or
  COMPLETED booking while it holds net cash, and on a CANCELLED one while the
  bank cash is new. The bank receipt is recorded and nothing else moves. One
  admin-only marker per invoice is written IN that transaction, committing
  with the receipt; the unmuteable alert follows the commit, and the marker
  records it sent, so a crash in between re-sends it once. Not
  second instruments: an ADDITIONAL card row, a capture the #1992 refund owns
  (`INV-PAY-043`), and — on a settled booking — #1765 refund history, a card
  row refunded before the switch, a capture a superseded-intent refund or
  in-flight cancel holds for the member (#4177), or one with a superseded
  refund that open rows owe back in full after failed-later refunds (#4221).
- **A replay on a settled booking changes nothing.** COMPLETED takes the
  already-paid arm like PAID.
- Pinned by `switch-to-internet-banking-route.test.ts`,
  `payment-intent-routes.test.ts`, `payment-link.test.ts` and
  `issue-3638-second-instrument-conflict.test.ts`.

## INV-PAY-044

- CANCELLATION yields a durable `ManualRefundTask`, created atomically with the
  CANCELLED claim — never a Stripe refund plan, never a Xero credit note, never
  minted member credit, and never a "your refund is on its way to your card"
  email. The refund allocation is written only when the task is COMPLETED, so
  the ledger never claims money was returned before it was; the refund-appeal
  queue refuses to approve a manual-provenance payment. The policy math uses
  the bank-transfer/credit tier (owner decision, 28 Jul), so preview and
  execution agree.
- One exception, for an imported booking only (#5005 child D, owner decision
  O1, 11 Nov 2026): credit may be created only by an officer completing that
  task as credit, in the transaction that completes it (`INV-PAY-165`). Every
  other cash booking's task is paid back by hand, as before.
- An organisation's bank transfer comes this way too (ALP-1161): it has no
  account to credit (#3369), so whatever method was asked for it is owed back by
  hand on the credit tier. Its card payment goes back to that card on the card
  tier, never as credit, unless it is disputed (`INV-PAY-154`).

## INV-PAY-045

- REVERSAL (finance:edit) is permitted only while nothing has happened that it
  could not undo: booking PAID, provenance present, no refund, no
  `PaymentRefund` rows, no settled Stripe transaction, no OPEN
  `ManualRefundTask`, and no Xero link or queued mint acquired since. It
  restores `manuallyMarkedPaidPreviousStatus` (a stored `DRAFT` restores as
  `PAYMENT_PENDING`, because the PAID claim cleared `draftExpiresAt`), clears
  the provenance, marks the manual transaction FAILED rather than deleting it,
  and clears a restored CONFIRMED internet-banking hold deadline (else the
  expiry cron cancels the booking).
- Its intent hygiene is derived, never remembered (#4320). On the restored
  booking it re-applies the supersede rules: a primary intent not at the
  amount owed (a saved-card charge attempt: not at the booking's worth, what
  the cron charges and capture accepts), and an additional intent that is not
  the live ask (a nulled pointer with the extra restored: the newest
  unwithdrawn open card ask at that figure), stay or become queued for
  cancellation. So does one the settle found queued
  (`adoptedCancelPaymentIntentIds`; none before #4320): a superseded intent is
  never reissued (`INV-PAY-138`). Any such row the runner will not
  finish (exhausted, or PROCESSING on its last attempt) is re-armed. Every
  other live (not SUCCEEDED) `CANCEL_PAYMENT_INTENT` /
  `REFUND_SUPERSEDED_PAYMENT` row on a live card intent is DELETED, since
  webhook-side liveness keys on `status != SUCCEEDED`. With the extra back on a
  live ask not left cancelled, the reversed cash ADDITIONAL row is stamped `withdrawnAt` and
  the pointer restored to that ask (#4355). The audit row records each step.
- The superseded hand-off re-claims its row, marks the capture SUCCEEDED and
  rebuilds in one transaction under the `Payment` row, which the reversal holds
  from its settled-transaction check to its commit, so a member-owed superseded
  refund is never deleted. A worker's Stripe cancel may land after commit,
  moving no money. Proven by `manual-reversal-retrying-cancel.realdb.test.ts`.

## INV-PAY-046

- An OUTSTANDING upward-modification delta on the booking is never silently
  absorbed or silently left behind (#2397). `additionalAmountCents` /
  `additionalPaymentStatus` used to be written only by the CARD flow, so a price
  increase settled in cash still read as owing everywhere, including the
  automatic chase (#2350). The mark-paid dialog therefore ASKS (owner decision,
  31 Jul 2026) whenever the booking carries one, showing the amount before the
  change, the extra, and the total being recorded; the answer is a REQUIRED,
  defaultless part of the settle's contract, re-checked under the locks: an
  extra without an answer, an answer without an extra, and a figure that moved
  since the dialog rendered are each a 409 — the same law as
  `expectedAmountCents`.
  Said covered, the extra is settled through the columns every consumer reads
  (`additionalPaymentStatus = "SUCCEEDED"`, re-asserted in the fenced write) AND
  as a durable INTERNET_BANKING ADDITIONAL `PaymentTransaction` with reason
  `manual_mark_paid_additional`, because `reconcilePaymentAggregates` re-derives
  those columns from the latest ADDITIONAL transaction. **No money is created:** an upward modification raises `Booking.finalPriceCents` by the same delta it records as the extra, and this settle collects `finalPriceCents - credit` in one go, so the cash is SPLIT (the ADDITIONAL
  row carries the delta, the PRIMARY row the rest), so `Payment.amountCents` is
  the money the club took. An extra LARGER than the whole amount owing is
  refused on BOTH answers.
  Said NOT covered, the extra stays outstanding **and is subtracted from the
  settled figure** (owner decision, 31 Jul 2026): the settlement records
  `finalPriceCents - credit - outstandingAdditionalCents`. The PRIMARY figure is
  identical under both answers; the answer only decides whether an ADDITIONAL
  row sits beside it. A "not covered" answer whose extra IS the whole amount
  owing is refused: a $0 settlement must never flip a booking to PAID. What each
  answer does to the addition's Stripe intent, and what the admin and the member
  are each told, is `INV-PAY-058`.

## INV-PAY-058

- **A "not covered" settle leaves a WAY TO COLLECT the extra** (#2397). The
  settlement's blanket Stripe-intent cancellation SPARES exactly one intent — the
  payment's current `additionalPaymentIntentId`, only on "not covered" — because
  it is the member's only self-service door to the extra
  (`/api/bookings/[id]/additional-payment-secret`).
  Capturing it is ledger-correct: `reconcilePaymentAggregates` sums the captured
  rows, so `Payment.amountCents` becomes cash + addition = `finalPriceCents`.
  Superseded addition intents are still cancelled, and "covered" cancels the
  addition's intent too, because there a live intent would be a door to a SECOND
  payment. The admin's receipt and the member's confirmation both state which
  situation applies, and **the member's confirmation must agree with the admin's
  receipt**: a "not covered" settle sends the ordinary booking-confirmed message
  with the balance stated — Booking Total / Paid / Still Owing — and says whether
  the balance can be paid from the booking page or the club will be in touch.
- **A payment that has already taken money is refused at READ time**, not only
  at the fenced write. The settle-from statuses are PENDING / PROCESSING /
  FAILED; SUCCEEDED and the refunded variants are refused with a message that
  says so, and the admin booking page's advisory state applies the same rule so
  the action is not offered at all. The three payment-level refusals are checked
  in the SAME ORDER on both surfaces — refund history, then already-captured,
  then Xero evidence. Refund history leads because it is the most specific truth (a fully REFUNDED payment is a captured one too, and only the refund message names the remedy); Xero trails because the cheap in-memory refusals should settle it without the extra lookups `assertNoXeroInvoiceEvidence` costs inside the locked transaction.
- **Reachability, stated plainly.** With the read-time refusal in place, no
  production path is known that presents the coverage question on a settle that
  can COMPLETE other than the reverse-then-re-settle loop and legacy pre-ledger
  rows. Every writer of `additionalAmountCents` requires the payment to be captured at the moment the delta is recorded (`applyPaymentAdjustments` arm (a) needs `hasCapturedPayment`; arm (b) needs an issued Xero invoice, which this settle refuses outright and which nothing ever clears), and a captured payment is not a legal settle-from. Re-check this if the settle-from status set or the delta writers
  change.

## INV-PAY-047

- **The ledger mirror, generalised (#2397).**
  `amountCents + creditAppliedCents = finalPriceCents` is only the special case
  where nothing is left owing. What holds in every case is
  `amountCents + creditAppliedCents + (uncollected addition) = finalPriceCents`:
  every cent of the price is collected, paid with credit, or still owed
  (a deposit's balance is still owed [INV-ADDPAY-053]).
  This is NOT enforced by a runtime assertion inside the settle, and cannot be:
  the settled figure is *defined* as `finalPriceCents - credit - uncollected`,
  so any in-transaction check reduces to `finalPrice === finalPrice`. What
  enforces it is (1) CONSTRUCTION — the PRIMARY and ADDITIONAL rows are a split
  of one figure, which is what `Payment.amountCents` is set to; (2) THE FENCE —
  the fenced `payment.updateMany` re-asserts the outstanding delta (on BOTH
  answers), the settle-from status, the zero refund history and the absence of
  Xero evidence as WHERE clauses, so a concurrent writer yields count 0 → 409;
  and (3) AFTER THE FACT — the booking-ledger census (`INV-MONEY-037`) checks
  every booking's `amountCents`, `creditAppliedCents` and uncollected
  addition against its ledger lines over committed data. **(3) is not a safety
  net for this settle**: it runs nightly (`INV-PAY-166`), after the fact;
  repair stays operator-run.
  Either answer is recorded on the mark-paid audit row BOTH ways — with the
  settled figure written, the amount owing, and what was deliberately left
  uncollected. A covered extra also writes
  `booking-payment.manual-payment.additional-settled`, and the REVERSAL gives
  back exactly what its settle took: the reversed amount is the figure that was
  written, and a covered extra goes back to owing (ADDITIONAL row → FAILED,
  column restored by a guarded claim matching exactly what the settle wrote).

  **The mirror is net of refunds, carries the change fee, and is what SIZES an
  ask (#3340).** Three things #2397 left implicit, each a live defect:

  - **Net, never gross.** `paidAmountCents = amountCents - refundedAmountCents`.
    The manual-settle path was made net-correct in July 2026; the edit path and
    payments board were not. `/admin/payments` rendered gross beside a
    "Partially refunded" chip, so a $130 capture with $65 refunded read as "paid
    $130" and a booking officer sized the balance at `430 - 130 = 300` when the
    true figure was `430 - 65 = 365`.
  - **`Payment.changeFeeCents` is a term.** A change fee is charged through an
    ask but is never added to `Booking.finalPriceCents`, so the mirror holds only
    as `finalPrice + changeFee = net paid + credit + uncollected ask`.
  - **An ask is sized so the mirror still holds after it.** Minting a replacement
    ADDITIONAL PaymentIntent RETIRES every other outstanding ask on the payment
    (`queueSupersededAdditionalIntentCancellationRows`), so an ask sized on one
    edit's own delta deletes the unpaid balance of the ask it replaces. Two
    consecutive +$70 edits on a $130 paid booking asked $70 and lost $70,
    permanently and silently. The ask is therefore the edit's own net PLUS the
    unpaid balance of the ask it supersedes, which is `sizeAdditionalAsk` in
    `src/lib/additional-payment-ask.ts` — the one home for this arithmetic,
    from which the census guard and operator SQL are folded.
  - **A booking paid wholly with credit is asked too (#3502).** Its
    `{ amountCents: 0, SUCCEEDED }` row fails `hasCapturedPayment`, so three
    edit doors sent its increase to a Xero supplementary invoice that, with Xero
    off or the primary invoice not yet raised, did not exist: an `unasked`
    residual. Every door now asks `canAskCardForIncrease`
    (`booking-payment-state.ts`) and asks the card, fee recorded; a review
    charge asks the wider `canAskCardForReviewCharge`, no fee ([INV-PAY-069]).
    Reductions still read `hasCapturedPayment`. No further credit is drawn
    ([INV-PAY-002]). Rows grown earlier are reported by the census, never
    back-billed.

  **WHY THE ASK IS NOT READ STRAIGHT OFF THE PRICE.** `finalPriceCents - net paid
  - creditAppliedCents` is the same figure wherever the ledger is clean (the
  tests assert it). It differs exactly where the club legitimately holds money
  that is NOT the booking's price, and there it gives that money back: after a
  policy-tiered reduction the retained slice ([INV-MOD-011]) is a CHARGE, not a
  prepayment, and after a reduction settled as account credit `amountCents` is
  untouched while the member holds `MemberCredit` — so a price-derived ask would
  discount the member's next increase by the retention. It would also fold any
  pre-existing under-collection into the next ask, which is the retro-correction
  the owner ruled out (#3340, 8 Sep 2026); the affected members were invoiced by
  hand instead.

  **THE PROJECTION STAYS A PROJECTION (#3340 scope item 2, decided).**
  `reconcilePaymentAggregates` goes on writing
  `additionalAmountCents: latestAdditional?.amountCents ?? 0` — the latest
  ADDITIONAL transaction's amount — and is NOT changed to recompute an
  outstanding from `Booking.finalPriceCents`.
  It is a pure ledger projection: every other column it writes derives from the
  `PaymentTransaction` rows, and giving one column a second, disagreeing source
  of truth is the defect this whole entry is about. It would collide with the
  manual-settle path, which deliberately RE-ASSERTS these columns behind a fence
  and would find them rewritten underneath it. And post-#3267/#3268 the function
  has already learned to preserve the Payment's own intent pointer and card
  column rather than always following the latest transaction
  ([INV-PAY-054], [INV-PAY-055]). The cost of leaving it is that a
  future mis-size would still be permanent; the compensating control is the
  census below, which makes one visible instead of silent.

  **THE CENSUS IS A REPORT, NOT A REPAIR.** `bookingLedgerCensusSql` lists every
  live booking with a captured payment whose residual is not zero, and
  `pnpm run payments:audit-booking-ledger` runs it read-only. A POSITIVE residual
  is money the price says is owed that no ask is collecting; a NEGATIVE one is
  the club holding more than the price, which is the expected shape after a
  policy-retained or credit-settled reduction. Nothing repairs either
  automatically (owner, 8 Sep 2026).

  **An Internet Banking increase is billed in Xero, not asked by a term**: its
  invoice raises no ADDITIONAL `PaymentTransaction`, and invoicing it by hand
  bills the member twice. The identity reads no outbox; the verdict does
  (#5288). A positive residual on an Internet Banking payment whose primary
  invoice is linked, whose primary or supplementary invoice link is active, or
  whose such create is PENDING or RUNNING is `billedInXero`, listed apart
  (`bookingBilledInXero`, one list, both forms). FAILED or
  no evidence stays `unasked`; [INV-PAY-163] asks an unlinked one.
  [`MAINTENANCE.md`](../MAINTENANCE.md) tells the operator.

  **WHAT THE CI HALF GUARDS, EXACTLY** (`src/lib/__tests__/booking-ledger-census.test.ts`).
  It is two guards, and conflating them overstates both. The ARITHMETIC guard
  replays booking edits through the production sizing function and fails on any
  positive residual, naming this id — it proves the sizing RULE, reads no fixture
  and no seed data, and is blind by construction to any door that never calls
  that function. One such door was open when it was written. The CALL-SITE census
  is the half that can see a door: it scans the source tree for every file that
  mints an ADDITIONAL PaymentIntent, pins the module that sizes each one, and
  fails on a new door or on an exemption that has quietly stopped being true.
  Neither reads production data; "fails CI if any booking's arithmetic does not
  balance" would be a claim about rows, and rows are what the OPERATOR census
  above is for.

## INV-PAY-048

- A stored, unconsumed credit election (#2265) on the booking is never
  silently stranded or ignored (door 3 of the #2319 invariant below): the
  settle clears it with the shared guarded claim, records the cleared cents
  on the mark-paid audit row, and reports it post-commit through
  `reportUnappliedCreditElection` (source `manual-mark-paid`) — the member's
  booking history says their credit was not used and is still available, and
  an operator is alerted to decide whether to refund the difference. The
  reversal does not resurrect a cleared election, so reversal-then-re-mark
  clears and reports exactly once.

## INV-PAY-049

- Both directions are audited with the acting admin and the previous status;
  marking paid also records the #2260 email decision BOTH ways.

## INV-PAY-050

- A Xero Stripe refund credit note (and its Stripe-bank refund payment)
  documents PROVIDER-BACKED CASH only, never account credit. The amount those
  documents may cover is `resolveStripeCashRefundEvidence`
  (`src/lib/stripe-cash-refund-evidence.ts`): the payment's `PaymentRefund`
  cents excluding only `failed` and `canceled` rows when any ledger rows exist,
  else the pre-ledger fallback of `refundedAmountCents` minus its
  account-credit disposition —
  never the raw `refundedAmountCents` mirror, which deliberately tracks both
  dispositions (#1031) and stays authoritative for settlement and
  conservation maths. Bound at every surface that can mint or size a refund
  note: health detection (`getRefundsMissingXeroCreditNotes`), the daily
  self-heal enqueue amount, the STRIPE enqueue cap, the execution-time delta
  recompute in `createXeroCreditNote` (which also completes a queued
  fictitious operation without billing Xero), and the #2901 link-repair
  coverage target. An account-credit cancellation therefore keeps exactly its
  `ACCOUNT_CREDIT_NOTE` and never grows a refund note (#2902).
- The exclusion list is deliberately the SAME as the `refundedAmountCents`
  mirror's (`EXCLUDED_LEDGER_REFUND_STATUSES`), so a refund Stripe has accepted
  but not yet settled keeps counting as cash exactly as it did before #2902
  (owner decision, 21 Aug 2026). Counting only `succeeded` would fix the
  account-credit defect while introducing the opposite reporting error — a
  still-settling refund resolving to zero cash, so the note UNDER-states what
  went back until somebody re-runs the report. The accepted cost is the one
  non-fail-safe limit in this module: a refund that is accepted and later
  `failed` counts as cash between those two events, bounded by the
  `refundedAmountCents` clamp and corrected by the next run.

## INV-PAY-103

- **A card refund ADDS to a transaction's `refundedAmountCents` exactly the
  money it newly recorded, through one writer** (#3640). The mirror also counts
  account-credit settlements, which leave no `PaymentRefund` row, so a
  `max(stored, card refunds)` formula loses a card refund made after a credit
  and lets a later cancel pay it out again. `recordStripeRefundsAgainstTransaction`
  (`src/lib/payment-transactions.ts`) is the only card-refund writer of that
  column — the inline refund, the `charge.refunded` sync and the
  superseded-payment recovery. It adds a refund only when its own
  `ON CONFLICT DO NOTHING` insert recorded it, in a counted status, made no
  earlier than the second the ledger-writers migration finished on this install
  (an older one is already in the mirror); it subtracts a counted refund it sees
  move to failed or cancelled, never below the payment's floor
  ([`INV-PAY-141`](#inv-pay-141); a refund the old formula never added, failing
  later, takes nothing). Rows, mirror and aggregate commit in one transaction.
- **Every later write of that column is one compare-and-set**, re-read and
  retried: the writer above, #1491's fold, `applyLocalRefundAllocation`, which
  refuses only when headroom is gone, and a capacity race's guarded correction,
  which only lowers a total to its refund rows (`INV-PAY-135`). All take the `Payment` row first
  (`lockPaymentForRefundedTotal`), then refund rows, then transaction rows; so
  does every ledger-row writer that waits while holding a row, and the rebuild (#4217).
- Two writers set an organiser-settled child's mirror directly, because the
  child has no transaction rows: the pre-#3653 group-settlement path
  (`INV-PAY-031`–`037`) and the organiser child refund executor
  (`organiser-child-refund-executor.ts`, [`INV-PAY-114`](#inv-pay-114)), which
  records each Stripe refund's row first.
- Pinned by `payment-transactions-refunds.test.ts` and
  `card-refund-mirror-races.realdb.test.ts`. Totals the old formula left short
  are listed by `pnpm run payments:audit-refunded-total`, never repaired by code.

## INV-PAY-141

**Related: `INV-PAY-103`** (the card-refund writer), **`INV-PAY-122`**,
**`INV-PAY-129`** and **`INV-PAY-135`** (the records it counts).

- **A card refund's reversal never takes a payment's refunded total below the
  bank cash its card refund's bank records hold** (#4280, #4488; owner, 22 and
  26 Oct and 11 Nov 2026): a "Paid another way" close or a completed card
  refund shortfall, a cancel's or a capacity race's.
  The floor on a counted refund moving to failed or cancelled is the captured
  amount, or less: counted card refunds, account credit and that cash
  (`expectedRefundedFloorCents`), less what the payment's other charges hold. A late refund the cap kept out takes none of it.
- **The cash** is each record's `amountCents`: for a part close, what was paid.
  An open or dismissed shortfall moved no money. One definition
  (`CARD_REFUND_BANK_RECORD_TASK_WHERE`), one reader
  (`readCardRefundBankCashByPayment`), under the Payment row the writer holds,
  which a close and a completion take before their record.
- **Why it stands.** A completion puts its amount on the payment in one
  transaction, and nothing undoes a record: #4162 never takes one
  (`isCardRefundBankRecordTask`); only a dismissed task reopens.
- **Ordinary bank hand-backs are excluded**: #4162 can undo one whose task
  reads completed.
- The floor only bounds a subtraction: it never raises a total or writes a
  row. No new lock (`INV-LOCK-001`).
- **Limits.** A charge's floor nets the other charges' mirrors in full, so an
  ordinary hand-back on another charge still lets it drop, unseen by the
  audit: A $200 closed, a $100 hand-back on B, A's capped late refund failing
  takes A to $100. Overstated account credit (pre-#1636 restores) can
  hold a total too high: the fail-safe direction.
- **History is reported, never rewritten** by the refunded-total audit.
- Pinned by `card-refund-reversal-bank-cash-floor.realdb.test.ts`,
  `card-refund-reversal-shortfall-floor.realdb.test.ts`,
  `bank-refund-void-follow-up.realdb.test.ts`,
  `payment-transactions-refunds.test.ts` and
  `refunded-total-shortfall-audit.test.ts`.

## INV-PAY-142

**Related: `INV-PAY-128`** (a refund Stripe fails later) and **`INV-PAY-122`**
(closing a dead card refund).

- **A card refund Stripe fails later is never re-sent automatically once a
  row that may have made it was closed "Paid another way"** (#4210; owner,
  #4361 decision 4): the close's bank transfer may already have paid it.
- **Which close.** A completed close record
  (`cardRefundPaidAnotherWayClosesWhere`) on any row whose runner metadata the
  refund carries, or whose slice it fills before the failure, or on a row
  raised for that debt's earlier failure (#5535). Another row's close holds
  nothing.
- **Held, not decided.** The failure's own row is raised as `INV-PAY-128`
  raises it, attempts spent: never claimed, listed under "Card refunds Stripe
  gave up on", counted in "Refunds owed" as every dead row is. Officers are
  alerted once: settle anything owed with "Paid another way", never a new
  Stripe dashboard refund (decision 7).
- **Read on the writer's client, under its Payment row lock**; a close takes
  that row after `lock(1)`, before its record. No new lock (`INV-LOCK-001`). A
  duplicate delivery writes and alerts nothing.
- **Unchanged**: the open row that counted the refund is re-planned (no close
  can be on it); with no close, the row is live. If the refund fails first,
  that dead row's bank close is refused (`INV-PAY-122`); a close that commits
  first still holds the re-send.
- **Limits.** After a part close the figure can include what that close
  recorded as no longer owed: check its record before paying. After a full
  close the held row owes nothing the payment holds, so no close is offered;
  it keeps the health check's payment recovery red until stage 3 of #4361.
- Pinned by `card-refund-failed-later.test.ts`,
  `card-refund-failed-later-after-paid-another-way.realdb.test.ts`,
  `card-refund-reversal-bank-cash-floor.realdb.test.ts` and, for a group
  joiner's debt, `organiser-child-refund.realdb.test.ts`.

## INV-PAY-002

- Account credit is consumed only by a booking that is actually reaching
  `PAYMENT_PENDING`, never by one that is still provisional. A booking saved as
  a draft therefore stores the member's ELECTION on
  `Booking.creditElectionCents` (nullable integer cents, #2265) and consumes
  nothing: NULL means no election is outstanding, `0` means the member
  explicitly chose to use none, and a positive value is what they asked to
  apply. A draft that is abandoned, deleted or expires leaves the balance
  untouched, so no release path exists or is needed. The election is
  single-consumption — the pay path clears it to NULL in the same transaction
  that writes the `BOOKING_APPLIED` ledger row — and it is NEVER a record of
  credit already applied: the authoritative applied total is always the
  MemberCredit ledger (`deriveBookingAppliedCreditCents`). ANY booking held for
  admin review keeps its election until an admin releases it to
  `PAYMENT_PENDING` — a saved draft that landed in `AWAITING_REVIEW` and a
  booking the confirmed-create path parked there via `blockForReview` alike.
  Holding for review suppresses the SPEND, never the member's request.

## INV-PAY-003

- The EDIT path may write the election too (#2266), and only onto the statuses
  whose election a consumer will later honour: `DRAFT`, `AWAITING_REVIEW`, and
  `PAYMENT_PENDING` (`resolveCreditElectionUpdate`, evaluated against the
  POST-lifecycle status of the edit, except that an unpaid approved request
  counts as `PENDING` even when parked: `INV-MOD-013` releases it there).
  `PENDING` is deliberately refused even
  though members can edit PENDING bookings — `charge-saved-method` requires
  `PENDING` and consumes no election, so "no election-bearing booking is ever
  in PENDING" must stay true; the hold release lands the booking in
  `PAYMENT_PENDING`, where the member can elect. A positive election is also
  refused once money is captured or when the booking is organiser-settled; an
  explicit `0` clears; an edit that settles the booking at $0 drops the
  now-moot request silently (the confirm-draft posture). The edit stores the
  RAW requested cents exactly as draft-create does — clamping stays at the
  consumer. A modification that carries ONLY a credit election is
  price-preserving by construction: it takes the identity-only echo (no pricing
  engine, no capacity check) so a season-rate change can never reprice an
  untouched booking, and it sends no change-notification email.

## INV-PAY-004

- Members may edit their OWN drafts (#2266) — that is what the dashboard's
  Resume button has always implied. A draft edit moves no money and claims no
  capacity: no change fee (`calculateModificationChangeFee` returns 0 for
  `DRAFT`), no `nonMemberHoldUntil` stamp (`applyLifecycleTransitions` skips
  the hold rail for `DRAFT`), no settlement — the pay step / $0 confirm-draft
  enforce capacity and holds when the draft becomes real. `DRAFT` therefore
  joins `MEMBER_FUTURE_EDIT_STATUSES` but stays OUT of the (now frozen)
  active-edit-lifecycle set, so admin draft edits keep skipping lifecycle
  rules byte-for-byte as before. A member draft edit still gets the wizard's
  over-capacity CHECK (#1767 parity) at quote and apply.

## INV-PAY-005

- The election is consumed by a guarded CLAIM, not a read-then-write (#2265):
  the column is moved from the exact amount that was read to NULL with an
  `updateMany` matching the booking id, `PAYMENT_PENDING` and that amount, in
  the same transaction as the ledger write. Two concurrent consumers therefore
  cannot both debit the member; the loser applies nothing and reports nothing,
  because a phantom outcome would produce a second confirmation email, a second
  Xero invoice and a second `MEMBER_PAID` event. There are exactly two
  consumers — the card pay step and the Internet Banking switch — and both take
  the per-member credit-ledger lock before the claim and refuse (leaving the
  election intact) before consuming when capacity is gone. An
  organiser-settled booking can never consume one, so group settlement clears
  the column instead.

## INV-PAY-006

- A stored credit election is CLAMPED at confirmation, never refused, and never
  applied short in silence (#2265). Between the election and the confirmation
  the balance may have been spent elsewhere and the booking may have been
  repriced, so the amount applied is
  `min(election, live balance, price not already covered by credit)` — the same
  posture `clampAppliedCreditToBookingPrice` (#1887) takes when a modification
  reprices a booking below its applied credit, and for the same reason: throwing
  would leave the member unable to pay their own booking. The requested amount,
  the applied amount, the shortfall and its cause are returned by the pay route
  so the shortfall is always surfaced; the card pay step renders it on every
  response that carries `creditElection` (fresh, reused, already-paid, and the
  processing, superseded and below-minimum 409s) through
  `credit-election-outcome-copy.ts` (#4943). A failure after the election is
  consumed (customer lookup, intent create) returns no `creditElection` yet.
  `calculateBookingCreditApplication` keeps
  its throw-on-over-request contract at booking-create, where the wizard
  validated the balance in the same request and an over-request is a bug. The
  reported reason names the bound that ACTUALLY bound — the lower of the two —
  and reads `balance_and_price` only when the balance and the uncovered price
  are equal and both below the request; a bound that sits under the request but
  above the other decided nothing and is not reported.

## INV-PAY-007

- A booking with nothing left to pay settles at $0 inside the pay transaction
  rather than dead-ending at the card-intent effective-price guard (#2265):
  status `PAID` plus one $0 `SUCCEEDED` Payment mirroring the applied credit,
  the same zero-dollar shape booking-create and the modification engine use,
  keeping `amountCents + creditAppliedCents = finalPriceCents`. This covers a
  fully-covering election, a booking already covered by credit applied
  elsewhere, and a draft repriced to $0 between the member rendering the pay
  step and clicking it — the last of which previously committed
  `DRAFT -> PAYMENT_PENDING` and only then refused, stranding a booking that
  had left `DRAFT` and could never be paid. The settlement clears the Payment's
  card-intent pointers but keeps `stripePaymentMethodId`, which a split
  parent's deferred non-member guest charge falls back to.

## INV-PAY-008

- **A $0 waitlist confirm always ends in a state the member or a worker can
  move** (#2623). `POST /api/bookings/[id]/waitlist-confirm` is two-phase:
  phase one commits `WAITLIST_OFFERED -> PAYMENT_PENDING` and, in doing so,
  **consumes the offer** (`waitlistOfferedAt`, `waitlistOfferExpiresAt` and
  `waitlistPosition` are all nulled). A $0 booking sitting in `PAYMENT_PENDING`
  therefore holds no capacity, has no payment path and has no offer to replay,
  so every way phase two (the `PAYMENT_PENDING -> PAID` claim) can fail must
  either return the booking to `WAITLISTED` for the ordinary offer worker or say
  plainly that it could not. There are exactly four end states, and each one is a
  distinct coded response carrying `offerRevoked: true`
  (`src/lib/waitlist-confirm-recovery-contract.ts`):
  - capacity was lost under the locks — restored to `WAITLISTED` inside the same
    transaction, `WAITLIST_OFFER_RELEASED_CAPACITY` (409);
  - the booking moved under another writer — nothing written,
    `WAITLIST_CONFIRM_STATUS_MOVED` (409) with `bookingStatusUnconfirmed`, never
    a "capacity is gone" claim it cannot support;
  - phase two threw and the compensating release succeeded — the participant
    fence's frozen 409 (or `WAITLIST_CONFIRM_RELEASED_UNAVAILABLE`, 503 for
    contention) with `waitlistPlaceRestored: true`;
  - the compensating release itself failed — `WAITLIST_CONFIRM_AWAITING_OPERATOR`
    (503 for contention, else 500) with `awaitingOperatorRecovery: true`, plus a
    `critical` audit row (`waitlist.confirm_offer_release_failed`) so the
    operator-only state is searchable rather than silent.
  `WaitlistOfferCard` keys on `offerRevoked` — **not** on the error code, because
  a *phase-one* refusal shares `HOSTING_COVERAGE_PARTICIPANT_RETRY` with a
  phase-two one while leaving the offer intact — and withdraws the CTA in favour
  of "Reload booking status" whenever the flag is present. Money stays in integer
  cents throughout: the $0 `SUCCEEDED` Payment row is written only after the
  `PAID` claim succeeds, because a lost claim `return`s (and therefore commits),
  and `Payment.bookingId` is unique, so a row written before the claim would read
  as paid and block the booking's real payment row forever.

## INV-PAY-009

- No SETTLED booking carries a stored credit election (#2265, #2319). Once the
  money has been taken for the amount the intent or the invoice was raised at,
  "applying" the election would debit the member's balance for cash they have
  already handed over. So every settlement CLEARS the column, with the same
  guarded claim on the exact amount read (`clearStaleCreditElection`) that the
  consumers use, so a consumer racing the settle is never clobbered:
  - `markBookingPaymentSucceeded` — the single door the Stripe webhook, the
    session confirm, the public payment link, the saved-card charge and the
    auto-confirm cron all funnel through — clears on its `PAID` claim.
  - The Internet Banking inbound reconcile clears on its `PAID` flip, and on the
    late-capacity-failure `CANCELLED` flip in the same writer.
  - The repriced-to-$0 auto-pay arms of both modification services clear, as
    `confirm-draft`'s $0 confirm and group settlement already did.
  - The manual mark-paid settlement (#2262) clears on its `PAID` claim: the
    admin collected the full amount owing OUTSIDE the app, so the member's credit
    was NOT spent. The cleared cents are recorded on the mark-paid audit row
    (`clearedCreditElectionCents`). The reversal RESTORES exactly what
    that settle cleared, writing it to `Booking.creditElectionCents` under a
    guard matching `null`. Restoration is required:
    nothing outside booking-create can set that column, so a reversal that left
    it null would strand a member holding credit they had elected. Both figures
    are recorded on the mark-unpaid audit row (`restoredCreditElectionCents`,
    `settleClearedCreditElectionCents`).
  Clearing is the answer ONLY once the money is taken. While a booking is still
  payable the election remains honourable and must be consumed or left alone —
  never discarded to make a charge simpler. A reprice that leaves a booking
  payable keeps its election, and the public payment link REFUSES a booking that
  carries one (below) rather than clearing it.

## INV-PAY-010

- Whether the clear is reported depends on whether the member lost anything. A
  clear on a $0 settlement is silent: nothing was owed, so the election was moot
  rather than unhonoured. A clear on a settlement that took real money is
  reported through `reportUnappliedCreditElection` — an audit row under
  `booking.credit_election.unapplied`, which the member's own booking history
  renders as a plain-English note ("your credit was not used for this booking and
  your balance was not reduced"), plus an operator alert so someone can decide
  whether to refund anything. A cleared column is invisible, and without the note
  a member who chose to spend credit and then paid full price could not tell
  whether their balance had been debited. It never is: a clear moves no money.

## INV-PAY-011

- Neither report may quote the ELECTED figure as if it were still available. The
  election records a choice made when the booking was created, which can be
  months and several bookings ago, so a member who elected $450 and has since
  spent down to $50 still carries a $450 election. The shared reporter therefore
  reads the member's LIVE balance once (`getMemberCreditBalance`) and records it
  on the audit row as `availableCreditCents`, with
  `refundableCents = min(election, balance)`. The member's history note quotes the
  live balance; the operator alert's headline Amount is the refundable figure, it
  says plainly when the balance has moved since, and it says "there is nothing to
  refund" rather than "refund at most $0.00" when the balance is gone. If the
  balance read fails the copy omits every availability figure rather than falling
  back to the overstating one. This binds all three doors — Stripe capture, Xero
  invoice-paid and the manual mark-paid — because it lives in the one reporter.

## INV-PAY-012

- The public payment link never spends, and never ignores, a member's credit
  election (#2319). `createPaymentIntentForPaymentLink` refuses (409) a booking
  carrying one instead of minting an intent at the pre-credit price. The reason
  is authorisation, not convenience: the election is a member's request to spend
  their own account-credit balance, and that route is authenticated by a bearer
  token routinely held by someone else (a booking requester, a group joiner, a
  non-member guest), carries no member session, and has no surface on which to
  report a clamped outcome. Nothing is lost by refusing — the member's own pay
  step honours the election — and no mint path attaches a link to a booking that
  can carry one, so the guard asserts that invariant rather than serving routine
  traffic, and alerts an operator if it ever fires.

## INV-PAY-013

- Stripe and Internet Banking/Xero settlement paths must remain distinct.

## INV-PAY-014

- Stripe paths own PaymentIntents, SetupIntents, Stripe refunds, Stripe
  webhooks, and durable PaymentRecoveryOperation rows.

## INV-PAY-015

- Internet Banking bookings issue Xero-backed invoices and reconcile settlement
  through Xero invoice/payment state.

## INV-PAY-016

- Internet Banking defaults are non-holding and no-cutoff. If bed holding is
  enabled, the hold expiry is snapshotted on the Payment and must be released
  idempotently by cron if unpaid.
- Never once the stay has started (#3663): check-in on or before the club's
  today (`bookingStayHasStarted`) is skipped before any Xero read, counted
  `skippedStarted` and alerted to finance once, for reconciliation by hand,
  under the same claim rule as `INV-PAY-109` (`sendAdminAlertOnceEver`). An
  Internet Banking organiser-pays group with an invoice, past its deadline,
  follows it too, whatever Xero shows of it ([INV-PAY-105]).
- An organiser-pays group with a REFUNDED settlement, or beds claimed with none
  recorded, follows it from the day AFTER check-in
  (`bookingCheckInDayHasPassed`, ALP-1126): neither released nor expired, counted
  `heldForStartedStay`, and alerted once per group. The organiser may have paid
  the club directly, which cannot be recorded on their joiners. Not on check-in
  day itself: the deadline is clamped to it, so a group refunded in its last two
  days would never be released. PENDING and FAILED card groups are still released.
- Pinned by `internet-banking-payment-cron.test.ts` and
  `cron-group-settlement-reaper.test.ts`.

## INV-PAY-017

- The hold-expiry release and its invoice-clearing credit-note outbox row
  commit in ONE transaction (#1357): the release marks the hold consumed, so a
  post-commit enqueue would ride a crash window with no self-heal. The enqueue
  is a local insert; the Xero call stays in the outbox worker.
- **The note clears the booking's invoicing; it is not a refund** (#3535). It
  is the booking-anchored modification credit note the never-captured cancel
  path and the repair tool's cancelled-open-invoice arm also raise
  (`clearsUnpaidInvoice`): no credit-note payment, worded *Invoice cleared -
  booking not paid* (homed with the refund wordings, [INV-PAY-101]). The
  builder allocates it across the primary and any supplementary invoice, each
  up to what Xero says it owes, and creates nothing when they owe less
  (`xero-clearing-allocations.ts`). A FAILED note is retried, and a PARTIAL one
  re-allocated, from what its row recorded.
- **One size**, `unpaidInvoiceClearingAmountCents`: `max(0, finalPrice +
  changeFee − Xero-allocated applied credit)`, never the credit-reduced payment
  amount (#1597). Only credit allocated to the invoice in Xero is subtracted,
  through one loader: credit notes, and the overpayment cents still held
  ([INV-PAY-167]), never those returning. Gated on an ISSUED invoice.
- **Only an unpaid hold is released**: one with any payment against its
  invoices is kept ([INV-PAY-107]).
- One note per booking: the enqueue stands down on the booking's active
  clearing-note link or a live operation with its key; the repair arm while a
  clearing operation is live or failed, proposes none once late cash retired
  one, and never auto-retries a shortfall or a note over a recorded part
  payment ([INV-PAY-107]). The cron never re-selects a released
  hold, including one released before #3535 with a refund note; the repair tool
  still can (#3639).
  `scripts/audit-ib-hold-clearing.ts` counts only allocated clearing
  (read-only).
- Pinned by `internet-banking-payment-cron.test.ts`,
  `invoice-clearing-amount.test.ts`, `xero-refund-method-documents.test.ts`
  and `xero-operation-retry.test.ts`.

## INV-PAY-107

- **An expired internet-banking hold with any payment against its invoices is
  kept, not released** (#3643; owner option A, 26 September 2026).
  Xero is read live before any transaction (primary and supplementary
  invoices; cash by `classifyXeroInvoiceCashEvidence`). A clean read wins; the
  inbound sync's `PAYMENT` links (`isRecordedBookingInvoicePayment`, one rule
  with the #3535 audit) count only when Xero cannot answer, and, for links newer
  than the read, in the release's re-check, narrowing, not closing, the race;
  the builder's shortfall refusal backs it.
- **An unreadable invoice is kept up to seven days past the deadline**
  (`UNREADABLE_INVOICE_HOLD_BOUND_MS`, shared with [INV-PAY-105]), then
  released (a 404 counts); a started stay never is ([INV-PAY-016]). Its
  clearing note waits for the builder to read what the invoices owe.
- **One admin alert per hold per reason**, claim-guarded: a send that threw is
  given back, one nobody received retried daily (owed once the hold is gone),
  and a release's audit row is written regardless. Live reads: 20 a run, 400
  holds a day.
- **The cancel path recognises the part payment**: the claim
  re-checks for payments recorded since its read, records Xero's exact cash as
  captured, so the policy tiers it as credit, and queues a note for
  the unpaid rest (*Unpaid balance cleared - booking cancelled*, [INV-PAY-101]).
  Money it cannot credit (an organisation's, or unsizable) is an officer's
  unpaid cancel with no note and an alert (DECISION 2); the claim raises one
  amountless, dismiss-only hand-back task per payment (owner decision, 28
  September 2026). The preview shares the reader, cached a minute.
- The repair tool raises manual review, never a queued or retried full
  clearing note, over a recorded part payment, until that task is closed; a
  recognised one bypasses [INV-PAY-106]'s skips until its rest note resolves.
- Pinned by `internet-banking-payment-cron.test.ts`,
  `internet-banking-hold-payment-evidence.test.ts`, `booking-cancel.test.ts`
  and `xero-booking-repair.test.ts`.

## INV-PAY-108

- **A part payment under review is never handed back twice** (#3643,
  orchestrator decision 3 within the owner's 28 September 2026 decision).
  While the review task [INV-PAY-107]'s cancel raises exists, open or
  dismissed, a PAID event for its invoice makes the inbound sync's late-cash
  arms (an organisation's hand-back, a member's account credit) size and mint
  nothing. They find the task by its marker, never by `paymentId`.
- Instead, in the same transaction, the sync writes onto the task when it
  learned the invoice was paid and the invoice's cash in cents, and reopens a
  dismissed task; the queue card shows it. Once per cash total: a replay adds
  nothing, and a full reading notes and reopens again when the total is higher
  (ALP-1117) or it lists a Xero payment not noted before (ALP-1136; with none
  noted, when the total differs). A lower total with no new payment says
  nothing. An email is attempted too, but it is best-effort: the note is the
  record (`part-payment-review-cover.ts`).
- **A dismissal never closes over cash the officer has not seen** (ALP-1117).
  It takes `lock(1)` first, as the sync does, and is refused with a 409 when
  the task's note differs from the one the officer's screen showed.
- An OPEN task counts as a recorded payment for the Xero repair tool, with or
  without a local `PAYMENT` link, so it never offers the full clearing note.
- Pinned by `xero-inbound-reconciliation.test.ts`, `booking-cancel.test.ts`,
  `xero-booking-repair.test.ts`, `manual-refund-task-constraints.test.ts`,
  `part-payment-review-cover.test.ts` and
  `later-cash-after-cancel.realdb.test.ts`.

## INV-PAY-018

- Cancelling a booking never rewrites captured-payment truth (#1473). "Captured"
  is decided on LEDGER evidence — a payment transaction row in a captured status
  (SUCCEEDED / (PARTIALLY_)REFUNDED), or, for STRIPE rows with no ledger rows,
  the refund mirror — never on the aggregate mirror alone, which the inbound
  reconcile folds refund-worded modification credit notes into on
  never-captured IB payments ([INV-PAY-126]). A never-captured payment flips to FAILED at cancel
  and its open invoice gets the finalPrice+changeFee invoice-clearing credit note
  (the #1015 outstanding-balance rule). A genuinely captured PARTIALLY_REFUNDED
  payment takes the PAID cancellation path (#1491, owner decision): the member
  receives the cancellation-policy tier of the REMAINING captured value
  (`refundableBase = min(amountCents − refundedAmountCents, finalPrice +
  changeFee) − changeFee`; change fees stay non-refundable), with the same
  claim-first single-flight, frozen card-refund plan, and credit-path ledger
  writes as a SUCCEEDED cancel. Paid-path eligibility is LEDGER-ONLY
  (`paymentEligibleForPaidCancelPath`, shared with the cancel-preview route so
  preview and cancel can never disagree); mirror-only legacy rows stay in the
  preserve branch. Two paid-path rules keep money truth intact: a captured
  INTERNET_BANKING payment's refund method is coerced to "credit" before the tier
  is computed, and any folded (mirror-only) refund is materialized into the
  capture ledger inside the claim transaction before new refunds execute. A
  captured payment that stays out of the paid path (fully REFUNDED, or a
  flattened legacy mirror) keeps its status and refund history, its captured
  Stripe intent is not sent a cancel, and no clearing note is enqueued. The
  repair pass's late-capture finding fires only when a cancelled booking retains
  captured value with NO recorded cancellation-refund decision for that
  capture (`INV-PAY-178`; no CANCELLED
  policy snapshot, no cancellation credit, no LIVE booking-cancel refund recovery
  operation) and is never auto-applied: an operator executes it with
  `--apply --apply-action <key>` (#1491). Rows flattened by the old defect are
  not backfilled. Uninvoiced at cancel: `INV-PAY-194`.

## INV-PAY-106

- **Nothing later re-decides what a cancellation settled** (#3639). One rule,
  `classifyCaptureOnCancelledBooking`; a capacity race's decision covers its own
  capture (`INV-PAY-178`).
  A decision is a paid-path policy snapshot (by shape, so unpaid
  auto-cancel and hold-expiry snapshots and #2262 markers are not), a
  cancellation credit or a live cancel-refund recovery.
- **Both late-capture handlers** acknowledge a success notice on a `CANCELLED`
  booking — no refund, Xero note or status write — when the capture is not
  known to have landed after the cancel and the cancel recorded a decision, or
  when any of it was already refunded (`captureRefundState`, reading the
  refunded total). "Landed after" is the primary handler's
  `cancelled_booking_late_capture` write or a `CANCEL_PAYMENT_INTENT` recovery
  for the intent. Each writes `booking.payment.late_notice_acknowledged`, unless
  a late-capture refund lost its record (by Stripe's metadata): the replay or
  self-heal writes it (#4149).
  The paid-path `CANCELLED` event commits inside the claim.
- **A genuine late capture follows the club's setting** (owner decision 26 Sep
  2026, [#3639](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3639#issuecomment-5845224249)),
  including a change payment the superseded-intent hand-off catches: refunded
  automatically (default) or held as one #2700-kind task per intent, marked by
  `lateCaptureApprovalIntentId`. Approval is the automatic refund, same Stripe
  keys, and both refund only the capture's own charge, capped at what it
  holds (#4131, `lateCaptureOwnChargeSlice`); a task of any status owns its capture, and the
  repair tool offers no refund behind it. A #2700 hand-back is refused once its
  capture was refunded.
  Kept money in Xero: `INV-PAY-110`.
- **The repair tool's cancelled-open-invoice arm** asks "was money captured?"
  of every source and skips a payment already carrying a refund or
  account-credit note, or such an operation queued or failed.
- Pinned by `cancellation-settled-money.test.ts`, `stripe-webhook-alerts.test.ts`,
  `payment-recovery.test.ts`, `manual-refund-task.test.ts`,
  `xero-booking-repair.test.ts` and the `late-capture-own-charge-refund`,
  `late-capture-record-recovery`, `late-capture-approval-refund-race` and
  `late-capture-hand-back-race` realdb tests.

## INV-PAY-110

**Related: `INV-PAY-106`** (who decides), **`INV-PAY-104`**
(the change's waiting invoice), **`INV-PAY-179` and `INV-PAY-194`**.

- **A kept late capture is recorded as a card receipt** (owner and
  orchestrator decisions 29 Sep 2026, [#3635](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3635)):
  an invoice for the GROSS capture, paid from `stripeBankAccount`, both dated
  the club day of the Stripe charge (`stripe-capture-date.ts`), stored on the
  row before the send. Keeping dismisses the #3639 task; one pure
  `decideLateCapture` (`late-capture-kept-xero-rules.ts`) answers everywhere.
- **Which document**: a change payment on an invoiced booking goes by its
  change's evidence (`INV-PAY-144`); anything else (#4380: cleared-invoice
  released credit too) gets a `KEPT_LATE_CAPTURE_INVOICE` anchored on
  the task, touching neither the booking's invoice nor its clearing note.
- **Refunds** are the ordinary refund note, owed only once the APP recorded
  the capture's receipt (`readLateCaptureXeroReceipt`, the sweep's from
  #4380's cut-over too), never because `payment.xeroInvoiceId` exists, and
  capped at what it recorded. An approved refund closed paid another way owes
  the receipt (`INV-PAY-122`). Noted per capture (`noteLateCaptureRefunds`),
  naming it, dated the refund's day. Refunds without one, above it, or (#4322)
  of a capture the invoice never received (`findCapturesXeroNeverReceived`)
  are outside the note-eligible cash; the self-heal raises none.
- **The task row is the lock**: the enqueue and the worker's send-time check
  take it `FOR UPDATE`. A raised invoice's payment is retried whatever the
  task's status, by the repair tool too. An approval withdraws an unsent row;
  one past its check still sends, and its worker notes the refund.
- **The repair tool** queues a missing one (`KEPT_LATE_CAPTURE_WITHOUT_XERO_INVOICE`).
  Its late-capture refund records as the webhook does, then notes per
  capture (#3635).
- **Resolved in Xero** (`INV-INT-025`): never re-sent; unless its invoice
  link stays active, the app notes no refund of it and
  `KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND` asks an officer to (#4039).
- Pinned by `xero-kept-late-capture-ledger`, `xero-kept-late-capture-invoice`,
  `refund-note-eligible-cash`, `credit-release-refund-note.realdb` and
  `unreceived-capture-refund-note.realdb`.

## INV-PAY-179

**Related: `INV-PAY-110`** (the late capture's refunds), `INV-INT-025` and
`INV-INT-028` (a refund note resolved by hand).

- **A late capture's card note counts once in what Xero holds** (#4051). An
  officer's retry runs a FAILED note again on a new row, which names its
  original (`retryOfOperationId`), else shares its key; the two are one retry
  group (`refundNoteRetryGroups`). The card-note reader
  (`readLateCaptureCardNotesInXero`) and the payment's resolved coverage
  (`readResolvedRefundCreditNoteCoverage`), which the refund-note caps read,
  count a group by its credit note where a row holds one, else by one row
  resolved by hand. Since #4424 resolving the original is refused; this
  covers rows resolved before it. A group whose note Xero voided counts its
  row resolved by hand, in both readers alike.
- **A note Xero voided counts nothing** (#4051): a row naming a note recorded
  VOIDED or DELETED that no live link holds (`refundNoteIdSets(...).voided`)
  is not in Xero, whether or not the nightly cleanup has switched its link
  off. Another note naming no capture may stand in its place, so once no app
  note can land it is `mayBeInXeroCents`: check Xero, never record it unchecked.
- **The late-capture writer never asks for a voided one again** (owner
  decision, 24 Dec 2026,
  [#6010](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/6010)):
  it still counts as asked, as does a FAILED original whose retry's note was
  voided. Nor does any other door: on a card payment it waits for an officer's
  answer (`INV-ADDPAY-069`), and on a bank transfer Stuck States asks one
  (`INV-ADDPAY-042`). An answer and the note it leads to count that refund once.
- Pinned by `paid-another-way-receipt-state`,
  `xero-resolved-refund-note-coverage`, `late-capture-note-room`,
  `late-capture-voided-note-answers`, `refund-note-retry-group` and
  `late-capture-retried-note-counted-once.realdb`.

## INV-PAY-019

- Applied account credit is conserved across cancellation (#1547): EVERY
  `cancelBooking` branch — and the automatic cancels (Internet-Banking
  hold-expiry release, `internet-banking-payment-cron.ts`, and both capacity
  cancels, #3792) — reverses the negative `BOOKING_APPLIED` ledger rows. The
  never-captured / no-refund, `PENDING` / no-payment and automatic cancels
  restore at **100%**; the paid path restores the applied slice at the
  cancellation tier (#1164 / D7). Restore idempotency is STRUCTURAL, not
  lock-dependent (#1636): a nullable-unique `restoredFromBookingId` allows one
  marked restore row per booking; a duplicate insert is a `skipDuplicates`
  no-op. Limit: the key cannot see an unmarked pre-8-Jul-2026 restore; status
  guards and the orphan backfill's filter prevent a second. The key is NOT a unique over
  `(sourceBookingId, type=CANCELLATION_REFUND)`, because three legitimate paths
  (`restoreCreditFromBooking`, `createCancellationCredit`'s held-as-credit
  refund, and the Xero inbound late-cash credit) all write that shape for one
  booking. Each branch's atomic status flip remains the primary single-flight (never-captured and `PENDING` claim first under the booking advisory lock), but the key means moving a credit-restoring path off the shared `lock(1)` cannot double a restore. The inbound
  credit-note sync leaves settled credit alone (#3792; alerts: `INV-PAY-194`).
  A CANCELLED booking may legitimately hold consumed credit with NO restore row
  only when its payment captured money (0%-tier paid cancels write no restore
  row; held-as-credit refunds keep the applied rows) or settled without cash
  (the fully-credit-covered $0 SUCCEEDED payment takes the paid path). The daily
  credit-reconciliation cron alerts (no auto-heal) on any CANCELLED
  booking still holding orphaned applied credit, and
  `scripts/backfill-orphaned-applied-credits.ts` heals pre-fix orphans. The
  cancelled-booking delete guard mirrors this: fully-reversed applied credit
  (net-zero, only `BOOKING_APPLIED`/`CANCELLATION_REFUND` rows, no Xero
  credit-note id) no longer blocks deletion, and the coincident
  `payment.creditAppliedCents` mirror is waived with it, while any
  `ADMIN_ADJUSTMENT`/`BOOKING_MODIFICATION_REFUND` row, net-non-zero ledger,
  Xero-linked note, or independently captured/refunded payment still blocks
  (owner decision 2026-07-07, FINAL).

## INV-PAY-020

- A booking confirmation must RECONCILE against the member's own statement when
  account credit paid part of the stay (#2328). Every confirmation carries the
  applied-credit pair beneath the total — `Account credit applied: -$120.00` then
  `Paid by <method>: $180.00` — so `total − credit = settled` is checkable on the
  page. The method is named only where money really changed hands: a stay fully
  covered by credit reads `Nothing more to pay: $0.00`, because the $0
  settlement's Payment row has no source and any method word would be a claim
  the records cannot support; the LINE still renders. "Total Paid" deliberately
  remains the FULL price (the same convention the #2397 rows follow). The figure
  is READ, never re-derived: `loadBookingAppliedCredit` sums the booking's
  `BOOKING_APPLIED` ledger rows — the same `deriveBookingAppliedCreditCents`
  authority the effective-price guards and the #1887 clamp use — and takes the
  settlement wording from the booking's own Payment row, so a bank transfer or a
  manually-recorded cash settlement is never described as a card charge.
  `sendBookingConfirmedEmail` performs the read itself rather than each of its
  send sites threading the figure in, so no site can omit it. Empty-case
  contract: no credit means no rows at all (byte-for-byte unchanged), and a send
  that reports money as NOT yet taken (`paymentDue`) renders no pair. The
  hand-built HTML and the admin-editable `{{creditNote}}` token are built from
  ONE shared row builder (`appliedCreditSummaryRows`), so the two paths cannot
  tell different stories. Money is integer cents throughout.

## INV-PAY-021

- An UNPAID confirmation defers to the INVOICE, and promises nothing about it
  (#2444). The `paymentDue` branch states the booking's own price as `Total Due`
  and asks for an internet-banking transfer, but the document the member pays
  against is the club's invoice, which an admin can adjust by hand. The
  paragraph therefore closes with a CONDITIONAL sentence — "If the invoice asks
  for a different amount — for example because the club has put account credit
  you hold towards it — please transfer the amount the invoice shows". It names
  NO second figure and makes NO Xero read: a transactional confirmation must not
  carry a provider round-trip in its send path. This is the shape sent whenever
  no applicable credit can be stated, and #2483 leaves it unchanged to the byte.
  **The sentence must not promise that credit WILL be applied.** The one send
  site (member whole-lodge approval) has two shapes. Its LEGACY receivable
  (either module off) writes no `MemberCredit` row, so its
  `enqueueXeroAppliedCreditAllocationOperation` call short-circuits and the
  Xero invoice stays at the full price. Its member-choice shape (both modules
  on) mints no receivable and passes `payOnline`: credit the member asked for
  IS applied at approval via `applyCreditToBooking`, so that note nets locally
  (INV-PAY-022), naming no reference and no invoice; the Internet Banking
  switch route raises both, netted, if chosen. The
  sentence is composed by `bookingPaymentDueNote` and rendered from that ONE
  composer by both the hand-built HTML and the `{{paymentDueNote}}` token
  (carried inside `{{paymentOutcome}}`); it rides on an EXISTING token, so an
  override a club saved before #2444 keeps rendering it. Every other money
  outcome is byte-for-byte unchanged.

## INV-PAY-022

- An UNPAID confirmation that DOES carry applied credit states the netting, from
  the club's OWN ledger (#2483; owner decision 2 Aug 2026). Where the booking
  carries `BOOKING_APPLIED` rows the Xero invoice is reduced by exactly that
  credit (allocate-existing, below), so the full price would make the member
  OVERPAY. The `paymentDue` branch renders the reconciling trio — `Booking
  Total`, `Account credit applied`, `Total Due` — from `unpaidMoneySummaryRows`,
  the shared builder both renderers use, and `bookingPaymentDueNote` names the
  netted figure and states the arithmetic in words. `{{totalDue}}` carries the
  NETTED figure; no token was added.
  **The figure is LOCAL by decision, not a guess at Xero.**
  `deriveBookingAppliedCreditCents` is the club's OWN amount-owing law — the same
  figure `prepareManualSettlement` derives an effective price from, the same one
  the card-capture amount guard accepts, and the same `desiredAppliedCents` the
  deallocation engine converges an invoice to.
  **It never asks for a figure the ledger contradicts.**
  `resolveUnpaidCreditNetting` has four outcomes. No credit (or a non-positive
  price) renders the #2444 paragraph unchanged. Credit smaller than the price
  states the trio and asks for the difference. Credit EQUAL to the price states
  `Total Due: $0.00` and asks for nothing (the documented steady state of the
  #1887 reprice clamp). Only credit LARGER than the price refuses, stating no
  figure: `{{totalDue}}` is EMPTY so no saved override can print one, no payment
  reference is quoted, the member is asked to wait, and the sender logs it. A
  failed ledger read fails open to the #2444 paragraph. How that figure relates
  to the allocation gate, which way the closing instruction leans, and the
  admin's whole-lodge invoice email are `INV-PAY-059`.

## INV-PAY-059

- **The netted figure is NOT the predicate the allocation gate reads** (#2483
  review, 2 Aug 2026). `enqueueXeroAppliedCreditAllocationOperation` aggregates
  only the `xeroCreditNoteId: null` UNALLOCATED subset, so the two agree only
  while a stamped row really means the credit is off the LIVE invoice. A hand
  edit in Xero, a FAILED or unprocessed allocation op, and a stamp that outlived
  a re-raised invoice all break that and are #2501's to surface: its checker must
  compare Σ STAMPED `BOOKING_APPLIED` against the live invoice's own allocations,
  not merely club credits against Xero credits.
- **The closing instruction inverts in ONE direction.** #2444 tells the member to
  transfer what the invoice shows; once the email has netted, the netted figure
  stands against an invoice asking for MORE (the invoice may not have been
  reduced yet) but NOT against one asking for LESS, the shape a hand edit in Xero
  produces. Pay the smaller of the two; route the disagreement to the club either
  way.
- **One number, every message on the send site.** With the Xero module OFF, or
  its setting unreadable at approval (ALP-1143), there is no invoice object and no allocation op, so
  `sendAdminWholeLodgeManualInvoiceEmail` takes the same ledger read and quotes
  the same figure (`wholeLodgeManualInvoiceAmountCents`). The PENDING receivable
  the conversion writes is the booking's price, which equals that figure only
  while the path applies no credit — and the LEGACY branch (either module off or unreadable)
  still applies none, which the #2328 module guard now pins by position: the
  module's one `applyCreditToBooking` call sits inside the member-choice branch,
  before the legacy mint. The member-choice branch (#4019) mints no receivable
  at approval; the switch route mints it later at the effective price
  ([`INV-PAY-143`](#inv-pay-143)).


## INV-PAY-143

**Related: `INV-PAY-059`, `INV-MOD-012`, `INV-LOCK-002`.**

- **An unpaid approved member whole-lodge booking reprices like a
  PAYMENT_PENDING one** (#4019), including after card entry was opened and
  abandoned. `isUnpaidConfirmedWholeLodge` (`booking-payment-flow.ts`) admits
  absent payment or proven uncaptured card attempts: known pending/processing/
  failed Stripe PRIMARY-only evidence, no captured transaction history, no refund,
  invoice, manual settlement or recorded settler. Missing evidence fails closed.
  The runtime and Prisma queue forms derive from the same qualifying facts
  (`INV-SSOT-001`). Every edit door that asks re-reads the booking under its
  locks through the shared `EDIT_DOOR_BOOKING_INCLUDE`, whose derived type
  carries the transactions the predicate requires (#4925); negotiated-price and primary-invoice fences remain authoritative. Approved
  requests reprice through sanctioned placeholder links or rate elections;
  structural date edits stay refused. The
  `INV-MOD-012` clamp preserves credit up to worth including recorded fees,
  returns excess, and settles a covered booking PAID through the existing $0
  path while retiring stale intents. The finished-stay collection queue includes
  the same unpaid card attempts, including bookings with no applied credit.
- **A credit-covered or $0 approval settles PAID and still queues the Xero
  revenue invoice and the applied-credit allocation**, as every route to PAID
  does; Xero then has the invoice to allocate the credit note against. Approval
  and new whole-lodge zero-cash edits post the final stored charge through the
  cash settlement's shared confirmation poster after PAID, once per booking
  (`INV-PAY-047`); unpaid approvals post no confirmation charge.
- **The approval takes the member-credit lock before its hosting reconcile**
  (`INV-LOCK-002`: member-credit precedes Member rows and the coverage keys).
- Pinned by `booking-payment-flow.test.ts`, `booking-modify-credit-clamp.test.ts`,
  `unpaid-finished-stays.test.ts`, `school-booking-request.test.ts`,
  `lifecycle-door-payment-transactions-census.test.ts` and
  `whole-lodge-payment-review.realdb.test.ts`. The census pins the door set,
  each door's use of the shared include and the confirmation post, including
  the guest-acceptance door, unreachable today for an officer-priced whole-lodge
  booking.

## INV-PAY-023

- Applied credit reduces the Internet-Banking invoice by ALLOCATING the member's
  EXISTING floating credit notes (#1620, "allocate-existing"; owner decision
  2026-07-08). A member's credit is already represented in Xero as floating
  ACCRECCREDIT notes back-linked to the positive `MemberCredit` row's
  `xeroCreditNoteId`. When credit is applied to an IB booking (create-time or
  switch-to-IB), the raise-path engine (`xero-applied-credit-allocation.ts`, an
  outbox op enqueued after the invoice op) allocates those notes oldest-first
  ([INV-PAY-127]) against the new invoice, up to the applied amount; only the noteless remainder
  is freshly minted. Per-note
  remaining balances live in `MemberCreditNoteAllocation`. The `payment` mirror holds
  `amountCents + creditAppliedCents = finalPriceCents` (net of
  `refundedAmountCents` once a #1765 repay generation exists; the switch path
  derives the applied amount from the `BOOKING_APPLIED` ledger). The engine
  STAMPS the booking's `BOOKING_APPLIED` rows with a representative allocated
  note id LAST — only once the full applied amount is covered — so the #1597
  clearing term is exact. Stated limit, the partial-window residual: a
  concurrent CANCEL treats the credit as unallocated and Xero rejects the excess
  LOUDLY; a concurrent HOLD-EXPIRY settles its clearing note by bank payment and
  over-credits Xero by the already-allocated slice — bookkeeping-only (the 100%
  restore conserves LOCAL money either way), reconciled in Xero. The op's
  idempotent retry (`@@unique(memberCreditId, appliedToBookingId)` + per-row
  completion links) finishes the allocations then stamps; its re-plan reads each
  lot's remaining balance EXCLUDING this booking's own committed rows. A FAILED
  op has no auto FAILED→PENDING reaper; recovery runs through
  `xero-operation-retry.ts`. Cancellation is
  UNCHANGED and conserves: the 100% restore + `finalPrice − allocated`
  clearing note void the invoice while returning the credit LOCALLY. After a
  cancel of an allocated-credit booking the restored credit is local-only (the
  cancelled invoice consumed its funding note); the local ledger is authoritative
  and Xero catches up on next use, via the mint-fresh branch. A new
  goodwill grant's queued note is allocated, as is own money's overpayment
  ([INV-PAY-174]). Only a noteless legacy `ADMIN_ADJUSTMENT` is still minted, to
  `goodwillWriteOffs` (falling back to `hutFeeRefunds` while unset, `INV-INT-021`).
  Opening credit mints to `openingCredits` (`INV-PAY-162`); other shares stay
  on `hutFeeRefunds`.

## INV-PAY-127

**Related: `INV-PAY-023`** (the engine), **`INV-PAY-198`** (inbound sync).

- **A member's credit lots are used in one order: oldest first, and between two
  lots stamped with the same instant, the lower `id` first** (#4013, owner
  decision 14 Oct 2026). `createdAt` alone is not an order. Lots written in one
  transaction, or under the frozen test clock, carry the same instant, and
  PostgreSQL returns tied rows in whatever order its plan meets them. Which lot
  comes first decides whether the allocation engine allocates an existing
  floating note or mints a remainder, so a tie left to the database made the
  same ledger allocate on one run and mint on the next.
- The order has one home, `CREDIT_LOT_USE_ORDER` in
  `xero-applied-credit-plan.ts`, and every read that hands lots to the planner
  orders by it and by nothing else. Today that is the engine's lot loader alone.
  `credit-lot-use-order-census.test.ts` fails a `memberCredit` read ordered by
  `createdAt` without it, unless it is declared as a read that uses no lot
  (a history listing, a refuse-if-two read), with the reason.
- The tie-break changes no lot's eligibility, no amount, no transaction and no
  lock. It reorders only lots whose `createdAt` is exactly equal, and among
  those the engine's total is unchanged: conservation never depended on lot
  order (`INV-PAY-023`). What it fixes is which of two equal lots goes first,
  and so whether a note is allocated or minted, the same way every time.
- A retry keeps the slices its earlier attempt committed. One whose plan no
  longer matches them (another order across the deploy, a hand-back in
  between) is refused before any write (`assertPlanKeepsCommittedSlices`):
  the operation fails visibly, never allocating a second lot beside it.
- Noteless officer deductions write down lots with neither note nor document,
  oldest first (`freeCreditLots`, #5204): a deducted lot is never drawn.

## INV-PAY-024

- Applied credit reduces the CARD (Stripe) charge the same way (#1641, owner
  decision 2026-07-08, extending the #1620 engine). The Stripe PaymentIntent is
  minted at the EFFECTIVE amount (`finalPriceCents − Σ BOOKING_APPLIED`, via
  `deriveBookingAppliedCreditCents`; a fully credit-covered booking is confirmed
  at $0 by the create-time zero-dollar path, so the intent route guards
  `effective > 0`). The `Payment` mirror carries `amountCents = effective`,
  `creditAppliedCents = applied`; once a repay generation exists (#1765) the
  mirror aggregates gross captures and the invariant is NET-based:
  `(amountCents − refundedAmountCents) + creditAppliedCents = finalPriceCents`
  at repay settlement. Every capture/reconciliation guard accepts ONLY the
  effective price or the full `finalPriceCents`
  (create-payment-intent reuse, `stripe-webhook-service`,
  `payment-reconciliation`, `confirm-payment`). A full-price capture gives the
  applied credit back (`giveBackAppliedCredit`) and mirrors
  `creditAppliedCents = 0` (#3864). A stored election is spent only once the
  booking's earlier intent is retired (`retireCardIntentBeforeElection`); a live
  capture leaves it unspent. Because a card invoice is raised-and-paid at capture
  (`queueXeroInvoiceForPaidBooking` → `createXeroInvoiceForBooking`), the #1620
  fire-after-invoice outbox op is unused on card; `createXeroInvoiceForBooking`
  records the NET captured Stripe cash — gross captures − refunds, capped at the
  invoice's amount due (#1765: settlement evidence is captured-status + positive
  net cash, never `status === "SUCCEEDED"` alone, which misreads a repay-settled PARTIALLY_REFUNDED aggregate; every skip logs a populated reason) — and then SYNCHRONOUSLY
  re-drives the same allocation engine (gated the same way, plus
  `creditAppliedCents > 0`) so the invoice settles to PAID via effective cash +
  credit-note allocation. Allocation failure means FAILED, or PARTIAL if payment
  also failed. Retry repeats allocation, then records the cash before the
  row closes. A LEGACY full-price card
  capture (`creditAppliedCents = 0`) is settled in full by cash and does NOT
  allocate; an operator-reviewed LOCAL credit restore, enumerated read-only by
  `auditCardAppliedCreditDoublePays`, repairs its historical double-pay.
  A payment that captured nothing, credit covering it all (#3836), allocates
  whatever its status; the repair pass (`UNALLOCATED_APPLIED_CREDIT`) queues
  the allocation for invoices raised before it.

## INV-PAY-025

- A payment landing on an already-CANCELLED booking's stale open invoice must
  never settle silently (#1357). Minting requires positive CASH evidence on the invoice
  (`amountPaid`, falling back to actual payment records), a payment that never
  settled (PENDING/FAILED), and no credit already minted by this pipeline (matched by its own credit descriptions, never by amount). Both
  credit-minting arms (already-cancelled and late-capacity-failure) size the mint
  by the invoice's QUANTIFIED cash (#1459), clamped per payment to its
  receipt's figure ([INV-PAY-125]) — `amountPaid` plus overpayment/prepayment allocations, falling back
  to the invoice's non-DELETED payment records only when `amountPaid` is unusable.
  Partially quantifiable evidence floors the mint at the verified cash and the
  alert says the figures are unverified; only evidence that quantifies NOTHING
  falls back to the payment amount less the invoice's corrections
  (`lateCashCents`, ALP-1117). The mint is also capped PER INVOICE
  (#1505): each arm caps at the invoice's quantified cash MINUS the cash already
  minted for the OTHER Internet Banking payments matched to the same invoice.
  That figure is read INSIDE each payment's reconcile
  transaction, under the shared advisory lock and excluding the payment's own
  booking, so the cap is idempotent under retry; an apportioned or exhausted mint raises the partial mint's admin alert. When it mints, it
  creates the member credit and enqueues the offsetting
  account-credit note, both at the minted amount, and retires the
  still-PENDING invoice-clearing refund note, all in ONE
  transaction, alerting once.
- **Cash arriving AFTER a mint, or after an organisation's hand-back, never
  credits automatically, and is owed once** (ALP-1117,
  `oweLaterCashAfterCancel`). Once its cash reads in full, what it
  holds beyond other bookings' credits and what this cancellation already
  credited or handed back ([INV-PAY-184] when neither, [INV-PAY-188] once
  closed, [INV-PAY-192] noted) raises one hand-back task,
  keyed on the payment and that cash total, and a further PRIMARY receipt. Never sized from the payment's own amount
  (`later-cash-after-cancel.realdb.test.ts`).
- Cash-classified evidence that quantifies to zero on a never-settled payment
  alerts as a payload anomaly rather than settling without a credit. A PAID invoice event never
  overwrites a (PARTIALLY_)REFUNDED payment or transaction status to
  SUCCEEDED.

## INV-PAY-184

**Related: `INV-PAY-025`** (what a later transfer raises), **`INV-PAY-107`**,
**`INV-PAY-108`**, **`INV-PAY-125`**, **`INV-PAY-188`**, **`INV-PAY-192`**.

- **Money that reaches a cancelled booking's invoice after a cancel that settled
  an earlier transfer is owed back once** (ALP-1131). With no late credit or
  hand-back on record, the payment's captured receipts are what was dealt with,
  never what the policy gave back: a replay, or money the club kept, owes nothing.
- **Only where the receipts prove it** (`provenReceivedCents`,
  `invoiceProvesReceipts`): each is a bank-transfer PRIMARY sized from cash, none
  captured by this delivery; no other payment shares the invoice, and the payment
  is on no other nor was (retired links count); a part payment recognised at the
  cancel had no supplementary invoice; the settle did not itself cancel for want
  of beds; and no notice below is on record.
- **Otherwise it owes nothing and says so once.** Cash beyond the bank receipts
  writes a marker (`ib_late_cash_unproved`) in the settle's transaction, one per
  payment, invoice and rising cash total. Finance editors get an unmuteable
  email after the commit, asking only for cash above the highest total already
  told of (`lateCashNewMoneyCents`). A lost send is tried three times, then shows
  on Stuck states. A payment told of is never proved again.
- **The app's own credit is not cash.** Its allocations are read before the
  invoice and after it, the larger counting: a return finishing between owes
  nothing.
- An incomplete reading decides nothing; a part-payment review answers first
  ([INV-PAY-108]).
- **Limits.** The notice is silent where receipts overstate this invoice's cash:
  a stored figure, a shared invoice's corrections, another (or supplementary)
  invoice's receipt. Cash paid before the cancel that no receipt took is owed too. A want-of-beds
  event lost after the commit is not seen.
- Pinned by `late-cash-paid-before-cancel.realdb.test.ts`,
  `later-cash-hand-back.test.ts`, `late-cash-notice.test.ts` and
  `xero-cash-credit-allocation.realdb.test.ts`.

## INV-PAY-188

**Related: `INV-PAY-184`**, **`INV-PAY-175`**, **`INV-PAY-025`**, **`INV-PAY-108`**, **`INV-PAY-192`**.

- **A closed late-transfer task stands only for its own Xero payments**
  (`late-cash-closed-tasks.ts`). It keeps their ids (full readings only) and its
  receipt's, or "not recorded".
- **"The money never arrived"** closes one raised by a Xero mistake. In one
  transaction, after the claim: debt withdrawn, receipt 0 (kept captured),
  payment and journal recounted, re-read stored if ids kept. No ids, or part
  read: officer told to sync. Failed: retried; if part read, finance
  emailed once. Refused on other tasks, or a receipt part repaid or unknown.
- **The next full reading** takes the task's cents, or its receipt's if more, off
  the cash while its payments are all listed. Then all is owed, the key gaining
  `:after:` and the task closed last, or that key's holder if never arrived too;
  `:changed:` and the holder if it, or a later such close, has a payment
  gone. If only another went, it is owed again.
- **"Raised in error" stays dealt with for ever**: credit may be by hand.
  Payments changed or unrecorded: finance editors told once
  (`ib_late_cash_unproved`); again only for an untold payment or, unlisted,
  higher total.
- **Reopening** restores the receipt before reading free cash; refused when
  another task may hold its money (`mayHoldMoneyOf`). For less: a refund
  request's part stays dealt with (`requestTook`), even if closed unpaid: the
  rest needs another refund appeal.
- **Older servers**: `late-cash-older-server.ts`,
  `BLUE_GREEN_MIGRATION_SAFETY.tsv`.
- **Limits.** No backfill. Lowered cents no request took are owed again beside a
  stored figure. A retired clearing note stays unsent. Changed overpayments
  keep their id. Without ids, a reading owes a listed mistake again or hides a
  LATER payment. A receipt above its task leaves a real payment beside the
  mistake short until it goes.
- Pinned by `late-cash-*.test.ts`, `listed-cash-ids.test.ts`,
  `xero-inbound-reconcile-operation.test.ts`.

## INV-PAY-026

- The same cash-evidence rule gates Internet Banking SETTLEMENT itself, not
  just credit minting (#1435), on BOTH inbound settlement surfaces: the
  per-payment loop and the combined group-settlement flip. Settlement runs
  only when the PAID invoice carries positive cash evidence: `amountPaid`
  when present (an explicit 0 is authoritative), falling back to actual
  non-DELETED payment records. Operator-applied OVERPAYMENT and PREPAYMENT
  allocations also count as cash — they are real member money on the Xero
  contact, and the app's own bookkeeping only ever produces credit-note
  allocations, so they can never be the clearing-note echo the gate exists
  to stop. Mixed cash+credit invoices settle (`amountPaid` is the cash
  portion; credit allocations accrue to `amountCredited`). A credit-note-
  cleared invoice settles nothing — no PaymentTransaction or Payment
  SUCCEEDED flip, no booking PAID flip, no member credit, no group-child
  flips; the skip only stamps MISSING invoice identifiers (linkage, never
  status) so a later real-cash event for the same invoice still matches its
  payments, and it alerts the admins when the affected booking is still live
  (an operator cleared the invoice Xero-side while the app still awaits
  payment — nothing else would ever settle or expire that booking). A
  payload with NEITHER cash field, or an unreadable `amountPaid` and no
  payment left to count (ALP-1287), fails the inbound event instead of
  settling blind or skipping terminally (owner-approved default): the
  FAILED-retry sweep re-fetches the invoice fresh, so transient payload
  degradation self-heals and persistent degradation stays loud and
  operator-replayable. An overpayment or prepayment listed beside neither
  field still counts as cash, but the reading is incomplete (ALP-1224); with
  no readable amount, [INV-PAY-025] sizes the credit. One that comes to $0
  counts only when everything was read. The rule covers a group invoice its
  settlement stopped using, or a card settled. Canonical identifier backfill
  remains with `syncLinkedPaymentInvoiceMetadata`, before the loop.

## INV-PAY-027

**Related: `INV-PAY-030`**, which puts the same obligation on EXTERNAL provider
side effects — email and Xero as much as money. The two are facets, not
duplicates (#2707, owner decision 9 Aug 2026): this one is about our own money
operations, and neither covers the other's ground. Change one, check the other.

- Payment, refund, and credit operations must be idempotent across retries,
  webhook replays, cron reruns, and partial failure recovery.

## INV-PAY-028

- The Stripe webhook dedup claim (`ProcessedWebhookEvent`) is a processing
  LEASE, not a bare "seen" marker (F16, #1887). The claim carries `status`
  (`PROCESSING`/`COMPLETED`) and `processingStartedAt`. A redelivery hitting an
  existing claim ACKs 200 only when the claim is `COMPLETED`; a `PROCESSING`
  claim still inside the lease window (15 minutes) forces a provider retry
  (HTTP 500) rather than a false-duplicate ACK, and an expired lease (a crashed
  prior attempt) is taken over atomically and reprocessed. A handler failure
  still releases the claim (delete) so the retry re-claims fresh. This closes
  two lost-event windows: a crash between claim-insert and completion, and a
  concurrent redelivery ACKed while the in-flight attempt later fails. Handlers
  stay idempotent, so a lease takeover reprocessing after a crash is safe.

## INV-PAY-029

- A FAILED Stripe payment does not immediately reap the `WAITING_PAYMENT` Xero
  outbox op linked to its intent (F19, #1887). A failed PaymentIntent can be
  retried and SUCCEED on the same intent id, so the reap requires the
  transaction to have stayed FAILED past a 24h grace window
  (`FAILED_TRANSACTION_REAP_GRACE_HOURS`) before cancelling — otherwise a not
  yet-retried failure could be cancelled out from under a same-intent retry that
  is about to succeed, capturing money with no Xero invoice. A retry that
  already succeeded flips the same row to SUCCEEDED and is excluded by the status
  filter; the grace only guards the narrow FAILED→about-to-SUCCEED race. The
  grace is measured on the transaction's `updatedAt`, which is NOT immutable in
  the FAILED state: a redelivered `payment_intent.payment_failed` re-writes
  status=FAILED unconditionally, so `@updatedAt` bumps and the grace restarts.
  This can only DELAY a reap, never trigger one early, and the 14-day
  `createdAt` arm bounds it. Past the grace, whether the op is retired at all is
  `INV-PAY-104`'s question: a decline is not abandonment.

## INV-PAY-104

**Related: `INV-PAY-029`** (when a failed ask is looked at) **and `INV-PAY-140`**
(a superseded ask's invoice moves to the request carrying its balance, #3403).

- **A waiting supplementary invoice is retired only when the pay door is
  closed** (#3641). One door, `resolveAdditionalPaymentDoor`
  (`additional-payment-chase.ts`): `closed` when the booking no longer names
  the intent, the intent SUCCEEDED, the booking is deleted or not payable, or
  Stripe says `canceled` or missing; `captured-at-provider` when Stripe has
  the money; else `payable`. The secret route serves only `payable` (404, 409;
  a `processing` intent answers `PAYMENT_PROCESSING`, not paid, #3635); the
  page card asks its booking half. The reaper
  (`xero-waiting-invoice-reaper.ts`) retires only on `closed` (an invoice
  whose ask a later request carries is moved there instead), reading Stripe
  only for a FAILED ask (10s, 25 reads a run); a capture Stripe holds but our
  rows never recorded alerts once after three days (`sendAdminAlertOnceEver`,
  so an alert nobody received is retried, #3635).
- **Only a kept capture is invoiced.** `lateCaptureRefundState` answers from
  the #3639 task owning the capture (OPEN undecided, COMPLETED refunded,
  DISMISSED kept, recorded gross: `INV-PAY-110`), else from the booking
  (CANCELLED or a supersede recovery refunds). The reaper and
  `releaseXeroSupplementaryInvoiceForCapturedPaymentIntent` both ask it:
  refunded retires, undecided stays waiting, kept is released or re-queued. An invoice the capture does not cover
  is not issued, and an officer is told. A retired row is re-queued from
  **that row** by the release and by a keep inside its claim, the largest ask per change, under
  `lockSupplementaryInvoiceAnchor`, once - unpaid where the capture's own
  receipt records it (`INV-PAY-139`); it alerts once where another invoice
  is linked or queued. One for the same request (its sent payload keeps
  `paymentIntentId`) covers it, stamped `STALE_WAITING_PAYMENT_COVERED`.
- Pinned by `xero-operation-outbox.test.ts`, `additional-payment-chase.test.ts`,
  `fix-mod-payment.test.ts`, `additional-payment-card-gate.test.ts`,
  `xero-supplementary-invoices.test.ts` and
  `edit-financial-review-races.realdb.test.ts`.

## INV-PAY-030

**Related: `INV-PAY-027`**, which puts the same obligation on OUR OWN payment,
refund and credit operations. The two are facets, not duplicates (#2707, owner
decision 9 Aug 2026): this one is wider than money and reaches every provider
call, so reading it as the money rule twice over drops that coverage. Change
one, check the other.

- External provider side effects require clear retry and idempotency behavior.

## INV-PAY-128

**Related: `INV-PAY-114`** (an organiser child's refund) and
**`INV-PAY-122`** (closing a dead card refund).

- **A card refund Stripe answers `failed` or `canceled` on an edit,
  cancellation or refund request, or accepts (`pending`) and fails later, is
  still owed** (#4083, #4096, #4102, #4104).
  - **Whoever reads a refusal moves that slice to a fresh key**
    (`refundSliceStripeIdempotencyKey`): Stripe replays a key's refusal for 24
    hours. A slice never read refused keeps its key.
  - **Edit doors** queue their whole read plan (`INV-PAY-146`, #4117); **a
    cancellation or refund request** re-plans its unclaimed row.
  - **The runner never closes a row on a refusal**: it re-plans on the attempt
    it holds and fails it.
  - **A slice made beside a refusal or failure stays, marked**
    (`madeRefundId`), never re-sent.
  - **Failed later**: the refund-row writer sees it once, under the Payment
    row. The open row that counted it moves that slice (`failedRefundIds`) - a
    marked slice, or one it fills carrying exactly that row's runner metadata;
    else one row per Stripe refund owes it. A retry failing too, a refund no
    open row owes that Stripe created before the cutoff migration, or one whose
    row closed "Paid another way" (`INV-PAY-142`) is raised dead; one naming no
    booking only alerts and is audited. Exceptions: `INV-PAY-185`,
    `INV-PAY-190`.
  - **Paid another way** queues a Stripe reversal for the cents a card note
    still covers, and a bank note for the whole close (`INV-PAY-151`).
  - **Inbound recount**: `INV-PAY-155`.
  - **Neither counts as cover a pre-#4383 over-note**
    (`readLateCapturePreCapOverNoteCents`) **or pre-#4322
    unreceived-capture note** (`INV-PAY-110`).
  - **Officers hear once per refused slice or failed-later decision**,
    again once retries run out.
  - **Deploy window**: an older release closes a refused row as paid and drops
    `refund.failed`; the read-back finds a dropped one pending.
  - **Every other door**: `INV-PAY-130` (#4103).
  - Proven by `refused-card-refund-retry`, `payment-recovery`,
    `own-card-refund-outcome`, `booking-cancel`,
    `pre-persisted-refund-settle`, `refunds-and-credits-owed`,
    `card-refund-failed-later`, `card-refund-paid-another-way-xero` and both
    `.realdb` twins.

## INV-PAY-129

**Related: `INV-PAY-101`** (a hand-back's wording and Xero note),
**`INV-PAY-122`** and **`INV-PAY-131`**.

- **What an own-card cancel's card refund plan cannot carry is recorded, split
  by what can hold it** (#4097). The plan covers what the captured Stripe
  charges can still refund; the policy's refund comes from the payment record.
  - **On the card branch only, the claim raises up to two
    `CANCELLED_BOOKING_HAND_BACK`s**, under its locks, inserted on no conflict
    (a replay finds the same OPEN row and amount, or the claim throws):
    `bank`, up to what the captured non-card charges hold, and `check`, the
    rest - already refunded on the records, owed to another open card refund
    or held by nothing.
  - **While OPEN both are owed** ("Refunds owed", Net Collected, the queue).
    Admins are emailed once, after commit.
  - **The member is promised a bank transfer only for `bank`**; for `check`,
    that the club will be in touch. The cancel confirmation says the same,
    from the one wording home's card and bank clauses.
  - **The card's records are what the card refund carries**: its REFUNDED
    event and Xero note say so.
  - **Marked paid back**, a part settles on the non-card charges first, never
    while the card refund recovery is unsettled (409 under the `Payment` row
    lock, naming the next step by its state), never on cash another open card
    refund owes (409, ALP-1033), and `check` only after `bank`.
    Its `BANK_REFUND` posts on the card payment (`INV-MONEY-035`) and it takes
    ONE Xero note, keyed on the task. With nothing to allocate,
    `check` is told to dismiss, `bank` to stay open (#4516).
  - **The booking and payment-link pages name each part and where it stands**,
    from the CANCELLED snapshot and live status.
  - Proven by `booking-cancel.test.ts`, `cancel-card-refund-shortfall.test.ts`,
    `booking-cancelled-card-shortfall-email.test.ts`,
    `manual-refund-task.test.ts`, `stripe-cash-refund-evidence.test.ts`,
    `booking-narrative-card-shortfall.test.ts` and
    `cancel-card-refund-shortfall.realdb.test.ts`.

## INV-PAY-130

**Related: `INV-PAY-128`** (#4103).

- **No card refund door closes a row, or says "refunded", on a refusal**
  (`failed` or `canceled`).
  - **A door whose row predates its attempt** - the cancellation, an
    edit's own-card refund (#4992), edit review, approved late capture,
    duplicate capture, capacity race and approved refund appeal (ALP-921) -
    re-plans that row through `keepRefusedPrePersistedRefundOwed`: refused
    slices on their next key,
    made ones marked, a slice after a throw on its own key; only while
    `PENDING` with no attempt, else the worker holding it does; once per
    refusal (compare-and-set). No close,
    REFUNDED event or refund id. A door with its own failure alert raises it
    only when its write moved the row (`RefusedCardRefundError.replanned`).
    Its happy-path close takes only an open row on the plan it sent
    (`closePrePersistedRefundRow`; the late capture's, an untouched one;
    #4144). Each settles through
    `settlePrePersistedCardRefundRow`, marking each slice.
  - **A late-capture refusal always waits for approval**: the webhooks hold
    it for a treasurer whatever the setting
    (`holdLateCaptureRefusedByStripe`); the task is the record; its
    approval asks on the key its recorded refusals count to
    (`sliceAfterRecordedRefusals`).
  - **The superseded-payment runner** asks under its row's own key first; a
    refusal moves it to a one-slice plan on its next key.
  - **The Xero repair pass** records only what Stripe made and fails; each
    slice's key generation is the count of refusals recorded for it
    (`sliceAfterRecordedRefusals`); a lost answer's replay keeps its key.
  - **The legacy group settlement refund** (inline and replay; plans frozen
    before #3653) and **the superseded group intent's webhook refund** fail on
    a refusal as on a throw; a retry's key moves past each refusal Stripe
    holds on the intent for that refund (`keyAfterStripeRefusals`).
  - Proven by `pre-persisted-card-refund-refusal.test.ts`,
    `refused-card-refund-retry.test.ts`, `pre-persisted-refund-close.test.ts`,
    the duplicate-capture, reconciliation, webhook, hold, recovery,
    group-cancel and repair suites, `pre-persisted-door-close-census`, realdb
    `refused-card-refund-retry` and `door-card-refund-attribution(-more)`.

## INV-PAY-131

**Related: `INV-PAY-129`** (what the cancel records when its card refund plan is
short).

- **The cancel preview quotes the card only what the cancel's card refund plan
  will carry** (#4119). Where the plan is short, the dialog names the card's
  part, the bank-transfer part and the part the club will be in touch about,
  in the one wording home's sentence, said before anything is asked of the card.
  - **Sized by the cancel's own steps, in its order**: the claim's mirror fold
    (one walk, `foldMirrorRefundIntoLedger`, over rows read in one order,
    `LEDGER_ROWS_OLDEST_FIRST`, `INV-PAY-133`), a pre-ledger payment's
    charges as its backfill would write them (`legacyBackfillRows`), the
    claim's planner (`planCardRefundFromLedger`) under the claim's hold-back
    (`readCardPlanHeldBackAsAdvice`, `INV-PAY-150`: a live superseded capture and, from
    ALP-1033, the cash open card refund rows owe), and the split
    (`sizeCancelCardShortfall`). Asked only behind the cancel's own gate
    (`cancelRaisesCardShortfall`): the card branch, not forced to account
    credit or to the organiser's card.
  - **The refund quoted is the cancel's** (ALP-1048): sized past the same
    hold-back reading (`cancelCashHeldBackCents`) the card line is planned on,
    read once (`readCancelPreviewCardPlan`) with the larger refunded figure,
    so a card refund in flight from another door is never quoted.
  - **The preview writes nothing.** A GET that backfilled ledger rows could
    collide with the cancel's own backfill on the unique intent id. Its reads
    are one read-only `RepeatableRead` snapshot, with no lock and no provider
    call.
  - Advisory, like the rest of the preview: the cancel re-plans under its
    locks, so the two differ only if the payment's records move in between.
  - Proven by `cancel-card-refund-shortfall-preview.test.ts`, the route's
    `card-refund-shortfall.test.ts`, `cancel-booking-button.test.tsx`,
    `cancel-card-refund-shortfall.realdb.test.ts` and
    `door-card-refund-attribution-more.realdb.test.ts`.

## INV-PAY-132

- **No write of a Stripe intent's ledger row lowers a captured status** (#4081).
  A webhook can mark the row captured (`CAPTURED_TRANSACTION_STATUS_LIST`)
  before a door's, a recovery's or a card attach's PENDING or PROCESSING write
  lands, and a refund can move it on before a late SUCCEEDED write. Each such
  write (`upsertPaymentIntentTransaction`, through
  `writePaymentIntentTransaction`) keeps a captured row's status and writes the
  rest; the refund writers own a captured row's moves. A row not captured,
  FAILED included, takes the write's status as before: a declined intent stays
  payable, and a card attach retries it.
  - **Atomic, with no lock**: two guarded `updateMany`s split on the row's
    status, so a capture committing while the first waits on the row's lock
    fails its re-checked WHERE and lands in the second; else an insert with
    `skipDuplicates`, then the update again. An edit's write also lands only on
    its own or an unattributed row (`INV-MOD-060`).
  - **The other writer of these rows** is the saved-card attempt's settle
    (`forwardOnlyStatusGuard`, `saved-card-charge-settle.ts`, #3267). It
    records Stripe's answer for its own attempt row: an answer the row has
    moved past is refused whole and read back, and FAILED counts as resolved.
    This write must still land a row's attribution and provenance, and FAILED
    stays payable, so only the status is held back. Different rules, so no
    shared predicate.
  - **Deploy window**: until the old image drains, old code can still lower a
    captured row, and the new code does not repair one already lowered.
  - Proven by `payment-intent-ledger-row-write.test.ts` and, on PostgreSQL,
    `additional-ask-reduction.realdb.test.ts` ("#4081").

## INV-PAY-133

**Related: `INV-PAY-127`** (the same rule for credit lots).

- **A payment's ledger rows have one order: `createdAt`, then `insertionSeq`**
  (#4132, owner decision 15 Oct 2026). `createdAt` alone is not an order. Rows
  written in one transaction share it, and PostgreSQL returns a tie in heap
  order, which an update of an indexed column changes. Nor is a cuid `id`.
  - **The column**: `PaymentTransaction.insertionSeq`, an `INTEGER` from its
    own sequence. The database assigns it; code never writes it.
    The migration numbered each stored tie retired rows first (FAILED,
    withdrawn, or an ask queued for cancellation), live rows last, then
    physical order. A stored tie can change order at that
    release; the owner counts the ties before deploying.
  - **One home**: `LEDGER_ROWS_OLDEST_FIRST` and `LEDGER_ROWS_NEWEST_FIRST`,
    with their comparators, in `payment-ledger-order.ts`. Every money read uses
    them: loader, cancel fold, ask chain, refund slices and replay, census
    store, repair passes.
  - **"The latest" row of a kind, on a tie, is the one inserted last**
    (`latestTransactionOfKind`). The mirror, a reduction's ask and the census
    take it.
  - **Newest-first refund slices** take a tie's last-inserted row first. A
    refund recovery with no frozen `allocationPlan` derives its slices at
    replay, so on a tied payment its Stripe keys can change at this release;
    check for open ones after the old colour drains.
  - **The settling capture: the recorded one, else the oldest-inserted
    qualifying one** (#4177, `INV-PAY-043`). Xero's conflict (#4163) and the
    guard both skip duplicate-refund-owned captures at any status and ones
    open rows owe back in full (#4221, #4227). When paid, Xero's also skips
    #1765 history (ranked last when cancelled) and what else `INV-PAY-102`
    says the machinery holds.
  - Policed by `ledger-row-order-census.test.ts`; proven on PostgreSQL by
    `ledger-insertion-seq.realdb.test.ts`, `settled-capture-order.realdb.test.ts`
    and the migration's fixture; the settling capture by
    `issue-3638-second-instrument-conflict.test.ts` and
    `issue-1992-duplicate-capture-refund.test.ts`.

## INV-PAY-134

**Related: `INV-PAY-130`** (no door says "refunded" on a refusal).

- **A cancel's card refund is recorded by the close that made it, once**
  (#4125, #4145). Member and capacity-race cancels write REFUNDED only with
  the close moving their pre-persisted recovery row to `SUCCEEDED`, in its
  transaction (`closeRefundRowRecordingEvent`).
  - **Never on a failure**: an inline refund that threw, was refused or was
    part-made writes none; the page reads the row (`readCancelledCardRefund`).
  - **Dated by that close, for the frozen plan's total**; a failed insert
    rolls it back.
  - **Paid another way records only what reached the card**: the slices
    recorded refunds filled, dated by Stripe's latest, never before the
    cancel, marked as that close's (`isMadeBeforePaidAnotherWayEvent`). The
    page tells each part from its source: card refunds by their events (every
    capacity-race row), or undated by the close's rule
    (`cardRefundMadeForOperation`); the record's paid-back amount; a
    still-owed rest by its row; and only
    `paidAnotherWayUnpaidCents` as closed. A capped part is unsaid; a
    capacity race, capped at its rows' plans, follows it up.
  - **One per cancel**: a pre-#4145 cancel's up-front event means a later
    close records none; the page prefers an open or paid-another-way row to it.
  - **Stated limits, history only.** While both colours serve, an old cancel
    can write its up-front event after a new close recorded one, and an old
    runner close a new cancel's row with none. An old worker re-planning a
    failed-later row drops `madeByOperationId`; the page matches by amount.
  - **A refund failing later is told by the row owing it** (#4166).
  - **The cancel's own event is its settlement** (`isCancelCardRefundEvent`),
    never an edit review's or hand-back's that landed first.
  - Proven by `booking-cancel.test.ts`, `payment-recovery.test.ts`,
    `card-refund-paid-another-way.test.ts`,
    `booking-narrative-own-card-refund.test.ts`,
    `booking-narrative-card-shortfall.test.ts`,
    `booking-narrative-failed-later-refund.test.ts`,
    `cancelled-card-refund-failed-later.test.ts`,
    `capacity-race-refund-event.realdb.test.ts`,
    `cancel-card-refund-event.realdb.test.ts` and
    `cancel-card-refund-failed-later.realdb.test.ts`.

## INV-PAY-135

**Related: `INV-PAY-129`** (the task it reuses) and **`INV-PAY-103`** (the
refunded total it corrects).

- **What a capacity race's card refund plan does not carry is a task to
  check** (#4154): ONE `CANCELLED_BOOKING_HAND_BACK`, `INV-PAY-129`'s `check`
  part, raised in the void's claim, keyed on the booking and race intent.
  - **Marked paid back** (marked first, paid after), it lands only on the race
    intent's captured charge, never on cash another card refund owes
    (ALP-1047), refused while the race's card refund is unsettled, or while
    Stripe, read first, shows more of that charge refunded than its refund
    rows, or cannot be read.
  - **Where that charge holds too little, it is first corrected** (owner,
    15 Oct 2026, "Guarded recalculation"): under the `Payment` row lock, its
    refunded total is LOWERED to its recorded refund rows, never raised, and
    audited. Only when the charge and its refund rows postdate the refund
    ledger, the booking gave back no account credit, the booking and payment
    have no other refund task, and the corrected charge holds the task. Xero
    note coverage beyond the payment's refund rows is taken as the self-heal's
    card note only while every other charge postdates the ledger: up to the
    task's amount it is kept on the task, so its own note bills the rest;
    otherwise refused. A refusal names the blocker, and never asks for a note
    by hand where one may cover the money.
  - **The remaining window**: a refund made in Stripe after that read and
    recorded after the commit can still pay twice. The refund sync's cap then
    alerts the officers, after its own commit.
  - **The member's page follows it**: open, paid back or dismissed.
  - Proven by `capacity-race-refund-shortfall.test.ts`,
    `capacity-race-refunded-total-correction.test.ts`,
    `card-refund-cap-overflow.test.ts`, `manual-refund-task.test.ts`,
    `payment-transactions-refunds.test.ts`, `booking-narrative.test.ts`,
    `booking-ledger-projection-census.test.ts` and
    `capacity-race-refund-shortfall-task.realdb.test.ts`.

## INV-PAY-136

**Related: `INV-PAY-119`** (worth), **`INV-PAY-183`** (its retry).

- **An edit racing the primary invoice create is refused, or measured and
  billed or handed on** (#3980; owner, 21 Oct 2026).
- **Who claims.** A worth-changing writer that read no link makes one guarded
  `Payment` write (`writeEditOnPayment`, `updateMany where
  {id, xeroInvoiceId: null}`, carrying its fee) or is refused, 409: the date,
  batch, guest-removal and acceptance doors (`applyPaymentAdjustments`), the
  guests route, the review re-base (against the closure's own read) and school
  naming. Doors mark their history row.
- **Measured.** The create reads booking and marked edits in one
  REPEATABLE READ snapshot. Its link save, guarded on no link, stores in one
  transaction what Xero billed, the worth and lines built from, and the worth
  after. Gap: worth moved since the build plus built less billed.
- **Shortfall.** One signed supplementary invoice anchored on the newest marked
  edit outside the snapshot (on a replay, after the first create) that moved
  money, with no review, paid from cash the primary left, else unpaid.
  Otherwise, or for an overcharge, one Xero Operations task, as where an edit's
  other invoice went or may go (ALP-1125); never an automatic credit note.
- **ALP-1257.** A refused gap invoice keeps its gap until marked; one
  withdrawn or ended empty queues afresh. While its task is open the app
  sends a shortfall when it can, closing the task; once a person resolves it,
  never (owner, #4480).
- **Limits.** `INV-PAY-139` records card captures of the anchor's ask. Other
  link writers store no figures: an edit just before one is unmeasured; a
  create finding one hands any gap to the treasurer. No payment row, no claim.
- **An unlinked Internet Banking increase** queues the primary
  invoice after commit; the claim keeps its fee there once (`INV-PAY-163`).
- Pinned by `primary-invoice-edit-race.realdb.test.ts`,
  `primary-invoice-claim-call-sites.test.ts`,
  `xero-primary-invoice-fee-gap.test.ts`,
  `booking-primary-invoice-claim.test.ts`.

## INV-PAY-139

**Related: `INV-PAY-136`, `INV-PAY-104`, `INV-PAY-191`**.

- **A change's otherwise unrecorded card capture gets one recorder, on its
  billing invoice** (#3953).
- **One recorder.** The primary's create stores the captures its cash covers;
  every other gets an `ADDITIONAL_CAPTURE_RECEIPT` row, at link save or
  late-success release. The gap invoice pays only from unclaimed cash, never
  the sweep's share (`INV-ADDPAY-046`), naming what it took. A receipt stands
  down where the primary or a paying supplementary invoice (naming or
  covering it, or the change's own) records it (`readCaptureRecorder`).
- **No stamp.** A review charge's change is read from its reason
  (`captureChangeId`). One with neither decides under the booking's key, which
  a paying invoice there naming no capture takes first, and refuses beside one.
- **Once.** Queued per capture under the per-anchor lock; never on an
  internet-banking or cancelled booking, save a kept capture (`INV-PAY-144`).
- **Where.** Each dollar once (#4434): unpaid invoices naming it, oldest
  first, then the change's gap, its own unpaid invoice, the primary less
  unallocated credit, then the gap of another change, each to
  its room; the rest to an officer, never overpaying. A paying namer's billed
  cents count as recorded.
- **Never twice.** One receipt plans per booking at once, never during a
  live create, storing its ordered invoices, pending too, under the
  change's lock before Xero. A leg adopts only a payment with its
  reference, cents and no active `CREDIT_RELEASE_PAYMENT` link (#4435),
  else sends on its key; a retry sends unlinked legs.
- **Refused, never guessed.** Xero unreadable, nothing due, uncertain
  recorder, changed figures: FAILED `ADDITIONAL_CAPTURE_RECEIPT_REFUSED`,
  an officer told. Carried money: `INV-PAY-191`.
- **Refunds and repair.** A Stripe refund names leg 0's invoice. Repair
  queues missing receipts and flags unlinked legs; a missing or revived
  invoice a receipt records goes unpaid.
- Pinned by `additional-capture-*`, `xero-booking-repair`.

## INV-PAY-191

**Related: `INV-PAY-139`** (the order), **`INV-PAY-136`** (the gap),
**`INV-PAY-140`** (invoices follow the money), **`INV-PAY-098`** (carried
balance).

- **Carried money reaches the first invoice or its gap, whichever request
  collected it** (ALP-1328, ALP-1370; `gapShareOfCapture`).
- **Share.** On a live booking the gap may take all of its own changes'
  captures. After the primary it may take, of another change's, at most
  `carriedAskCents`; of an unnamed one, all. Never over its room.
- **Never another's money.** What other changes' invoices bill (naming the
  capture, taken back from it, or unpaid and linked to no payment that pays
  them) and the credit-release sweep's part come out first. One still to follow
  the money (`INV-PAY-140`) is waited for or moved first. One unlinked leaves
  an unnamed payment none; one unreadable leaves none. An officer is told.
- **Cancelled:** nothing of another change's.
- **Beside a paying invoice** billing less than a carrying capture, a receipt
  records the rest: the primary, for at most the carry, then the gap, both out
  of one share. With no gap, invoices still waiting (not retired) that bill the
  whole carry keep it. The plan names the paying invoice (`payingOperationIds`), whose
  Retry still pays. A row finished as `recorded-by-supplementary-invoice`,
  unlinked, is no receipt.
- **Held whole** where gap money would be left over while the app may still
  bill the gap or send its missing invoice. One voided or answered by hand
  holds nothing: a Retry records what fits, or is refused.
- **Back to PENDING**, under the gap changes' keys: when the app queues that
  invoice, or a send or Retry puts it in Xero. Never with a stored plan or
  officer's mark, nor for an invoice an officer answered.
- **Limits.** A crash between send and return leaves the refusal for Retry;
  between release and receipt, a repair finding.
- Pinned by `additional-capture-*` and `primary-invoice-edit-race.realdb`.

## INV-PAY-183

**Related: `INV-PAY-136`, `INV-PAY-139`**.

- **One change, one invoice on its way** (ALP-1125). Every enqueue,
  Retry and send reads each billed change's attempts (retries, combined
  invoices) and links under their keys (`readSupplementaryInvoiceAttempts`).
- **A share or re-issued ask settling meanwhile** is recorded unless covered.
- **A Retry** bills the queued row sharing its anchor and key, replanned
  and claimed under the keys.
- **A mark or resolve** writes under those keys (ALP-1179), refused beside a
  Retry going or run since its route's read; a resolve, beside any live attempt.
- **Marked money is the officer's** (ALP-1225), in no later total, new
  or retried (ALP-1258). A share goes alone where billed plus marked is the total
  less it; else recorded.
- **By hand:** mark every failure, check Xero, bill the shortfall, resolve.
- **The send gate** stops any send where the claim ended (asked each try),
  a linked invoice or mark stands, or another is sending or may be in
  Xero, else stamps `createSending`; one that raised nothing restores it. An
  unsent PENDING row keeps no send or body.
- **May be in Xero:** any unanswered send. Xero forgets keys 6 minutes from
  first use, so it may repeat for 5 (`XERO_KEY_REPLAY_MINUTES`), 30 seconds each.
  A share settling then repeats a body stored as sent, once, on a row naming it,
  billed only if change, link, amount, payment, contact and status match.
  Nothing else goes for that change, even resolved.
- **A Retry is refused** where any change, a share's too, was billed by hand,
  its key reached Xero, it was withdrawn, a larger one stands, or amounts are
  lost. Rebuilt only with a matching key, no queued row.
- **Limits.** A finished repeat names no share. A try sent may land late. A gap
  invoice naming no changes is seen on its anchor only, an unmarked hand-made one
  never.
- Tests: `xero-supplementary-invoice-*`.

## INV-PAY-140

**Related: `INV-PAY-098`** (the carried balance),
**`INV-PAY-104`** (late-success release), **`INV-PAY-139`** (one recorder).

- **A superseded card change's waiting invoice follows the money** (#3403;
  owner, 26 Oct 2026). A change's supplementary invoice waits
  `WAITING_PAYMENT` on its own ask; when a later request carries that
  balance, it is re-pointed at the absorbing request: the
  first later row still payable or captured that no superseded-intent
  operation names (`supersededAskCarriers`); a superseded row captured late
  (refunded) is carried on.
- **Each for its own amount.** The carrier's capture releases every invoice
  naming it, never folded together; an unpaid carrier invoices nothing. Bank
  transfer queues each unpaid when priced: nothing moves.
- **Who moves it.** The supersede's cancel step (failed or captured), every
  superseding minter, repair or edit parking on a failed ask, and the
  reaper before retiring - never while the ask's cancel runs (#4665); its
  last step moves it.
- **Refused, left as it was:** an ended booking, a linked or second queued
  invoice, or a carrier that would bill more than its amount, or more than it
  carried for other changes. Decided under the change's and carrier's
  supplementary-invoice keys, booking first; writes guarded on status, intent
  and correlation key. A captured carrier releases at once, unpaid where a
  receipt for its capture is active or records it.
- **Checked together:** a capture against every invoice naming it, summed.
- **A capture of the carried ask.** A declined ask is cancelled too (#4422);
  a capture racing that cancel is refunded or held, invoices staying. A kept
  capture no cancel row owns returns the invoices first parked on it
  (`parkedFromPaymentIntentId`), paid unless its receipt records it; a change
  invoice naming another capture never records it. Both kept: an officer is
  told once.
- Pinned by `superseded-ask-invoice-carry.test.ts`,
  `superseded-ask-invoice-return.test.ts`,
  `superseded-ask-invoice-carry.realdb.test.ts`,
  `additional-capture-recorder.test.ts` and
  `xero-operation-outbox.test.ts`.

## INV-PAY-145

**Related: `INV-PAY-103`** (the one refund writer), **`INV-PAY-128`**
(refused and failed-later debts), **`INV-PAY-147`** (slice evidence),
**`INV-PAY-186`**.

- Before an ordinary charge-backed recovery re-sends an unmarked slice, it
  reads Stripe's refunds for that slice's intent outside every transaction:
  one request per intent, 100 results, ten-second timeout, no network
  retries. More results, or a read or recording failure, permits no send;
  normal recovery backoff applies.
- Captured-charge refunds are recorded through
  `recordStripeRefundsAgainstTransaction`, including ones the app never saw,
  via the `charge.refunded` note router. The superseded-payment refund is
  sized on the ledger after this recording (#4699; cancellations,
  `INV-PAY-150`); a stored plan is sent as written (#4103).
- A counted refund made outside the app (`cardRefundDoorOf`), on that charge
  at or after the recovery debt's creation second, holds the entire row before
  any slice is sent, whatever its amount. Counted status comes from
  `isRecordedRefundStatus`; a stored refusal overrides a stale counted
  listing. Timestamps compare in whole seconds.
- #4858: a plan-less superseded-payment refund left owing also holds while
  the owed figure credits it with a refund its own request did not make
  (`foreignRefundsSizingSupersededRow`). Until that refund is card-paid, the held
  row's bank close is refused (`INV-PAY-122`), not sent to a developer.
- A hold uses the guarded terminal failure: `FAILED`, attempts at the
  ceiling, no retry. Only a winning claim alerts officers and audits the
  payment. It neither closes the debt nor adopts the refund. Officers
  settle with **Paid another way**, never a dashboard refund.
- Stripe keys stay unchanged; slice evidence is adopted under `INV-PAY-147`.
  Organiser-child and legacy group-settlement executors are outside this
  rule. A refund made after the provider read can still race the send; this
  read is not a Stripe-side lock.
- Proven by `card-refund-resend-preflight.test.ts`, `payment-recovery.test.ts`,
  `stripe.test.ts`, `recorded-card-refund-notes.test.ts`,
  `superseded-refund-notice-once.realdb.test.ts`,
  `superseded-refund-another-door-hold.realdb.test.ts` and the webhook
  contracts.

## INV-PAY-146

**Related: `INV-PAY-128`** (refused slices), **`INV-PAY-145`** (preflight),
and **`INV-PAY-147`** (slice evidence).

- A booking edit's own-card refund freezes its allocation with
  `planStripeRefundAllocation` inside the edit's own transaction, rejects a
  shortfall with the existing exceeds-captured error, and writes its recovery
  row there with that plan (`reserveModificationRefundDebts`, #3984, #4992). The
  freeze takes the Payment row and reads the superseded-capture hold-back
  (#4872, `INV-PAY-150`). A process that dies after the edit commits leaves the
  refund owed. After commit the edit sends exactly those slices through
  `refundPaymentTransactions`.
- The edit door is pre-persisted (`INV-PAY-130`): a refund made closes its row
  on the sent plan, each slice marked; a refusal re-plans it
  (`keepRefusedPrePersistedRefundOwed`); a throw marks the slices made before
  it (`markPrePersistedRefundAttempt`), records its error, and leaves the rest on their keys for
  the runner, which replays them under the edit's own prefix and reason
  (`INV-MOD-061`). Nothing is queued after commit. Within Stripe's 24-hour
  idempotency window, a recording failure after Stripe succeeds
  replays the same refund even if `charge.refunded` records it first. Beyond
  that window, `INV-PAY-147` closes this gap for refunds carrying slice evidence.
  Ledger progress must not change the request's amount or Stripe key.
- Limit: on a multi-charge payment, a concurrent refund on the same charge can
  leave a frozen slice larger than its headroom; the row then dies owed and
  alerts, and never over-refunds.
- A planning failure that is not a database error writes the whole debt with
  no plan; the edit still commits and reports `own_card_pending`, as does any
  incomplete refund. A payment with no Stripe intent is promised no card
  refund (`INV-PAY-160`). Officers hear of a refusal when it moves the row.
- Date edits, batch edits, guest removals and guest-acceptance reprice share this
  door.
- Proven by `modification-refund-replay-reason.test.ts`, `payment-recovery.test.ts`,
  `booking-modification-refund.test.ts`,
  `modification-refund-prepersist.realdb.test.ts` and
  `refused-card-refund-retry.realdb.test.ts`.

## INV-PAY-147

**Related: `INV-PAY-130`** (refusal generations), **`INV-PAY-145`** (preflight),
**`INV-PAY-146`** (frozen edit allocation), **`INV-PAY-186`**.

- Every slice sent by `refundPaymentTransactions` with `idempotencyKeyPrefix`
  carries Stripe metadata `refundSliceKey`, exactly
  `refundSliceStripeIdempotencyKey`'s key. Its constant and stamp live in
  `src/lib/refund-slice-evidence.ts`. Other metadata and idempotency keys
  stay. A value over Stripe's 500 characters is refused, never cut.
  An unkeyed send adds no slice evidence.
- Before recovery sends again, its preflight marks an unmarked stored-plan
  slice `madeRefundId` only when a listed refund's slice key equals that
  slice's key under this row's own prefix. Status must count
  (`isRecordedRefundStatus`); the ledger's stored refusal overrides a stale
  listing. Amount, charge, time and edit metadata are never evidence.
- **Held, never taken** (#5535), as another debt may have used it: a match
  another row used (`refundSpentOnAnotherRow`); and
  (`earlierKeyRefundsToHold`) an earlier generation of this row's key, any of a
  row its debt came from, its own keyless refund, or, the move
  unproved, an equal one no row explains.
- "Nothing left owed" (`INV-PAY-149`) marks a slice one refund of its cents
  fills, bar one re-sending a failure (#4312).
- One Payment-row-locked transaction reads the rows and writes the mark, an
  `onPlanWhere` compare-and-set on the stored plan as read and the runner's
  claim, read again before any send. A lost one sends nothing. Only unmarked
  slices are sent; a wholly marked row completes.
- No advisory lock (`INV-LOCK-001` through `INV-LOCK-003`); provider reads
  stay outside transactions.
- A keyed send Stripe refuses with `idempotency_error` is resent once under
  that key with the caller's metadata alone, the pre-evidence body, which
  returns any refund made then. A second refusal moves no money.
- Limit: a legacy refund without slice evidence cannot be matched; past
  Stripe's 24-hour expiry it can be made again.
- Proven by `card-refund-earlier-key.realdb.test.ts`,
  `card-refund-resend-preflight.test.ts`,
  `payment-transactions-refunds.test.ts`, `payment-recovery.test.ts` and
  `stripe.test.ts`.

## INV-PAY-144

**Related: `INV-PAY-110`** (kept late captures) **and `INV-PAY-139`**.

- **A kept change capture on a cancelled, invoiced booking is recorded by the
  document the evidence names** (#4324, amending one `INV-PAY-110` case),
  so no income counts twice.
- **One decision** (`keptChangeCaptureRoute`, read by `readKeptCaptureRecord`),
  under the task row then the change's anchor, after finding the capture's
  receipt or kept invoice:
  - a change invoice naming the capture: the late-success release
    (`INV-PAY-104`); a `STALE_WAITING_PAYMENT` row re-queued in the keep,
    with its receipt if unpaid, or stamped captured if refused (#5220);
  - a #3980 gap invoice, the primary (settled against it, or no
    supplementary invoice, and not raced: `primaryInvoiceMissedChange`), or
    a live supplementary invoice billing this capture: its receipt, capped
    at the AmountDue;
  - otherwise: the kept-capture invoice, less what another writer records
    (`readCaptureRecorder`);
  - no change readable: nothing; the repair tool names it (owner, Q1).
- **One recorder.** `readCaptureRecorder` and `anchorCaptureHasReceipt` count
  a kept-capture invoice; a replayed release finds the receipt. No gap
  invoice on a cancelled booking (a refused one raises UNDERBILLED), nor
  supplementary invoice for a change a kept-capture invoice bills.
- **Reopen and close.** The worker re-reads under the anchor whether the
  receipt is owed (`lateCaptureReceiptOwed`), else closes its row; an
  approval withdraws an undecided receipt. A
  paid-another-way close takes this split (#4381, `INV-PAY-122`). Where
  another writer records the whole capture, the close's note credits the one
  invoice in Xero that does (`readLateCaptureRecordedElsewhere`), never
  above it; the sweep's stays `after-receipt` until it records it, as
  captured (#4380, lane choice 7 Dec 2026); otherwise `none` (owner,
  28 Nov 2026).
- **Repair.** `KEPT_LATE_CAPTURE_NOT_RECORDED_IN_XERO`: a dry run of the
  cents `--apply` records; "cannot tell yet" without the primary's id. A
  close with no note raised or queued:
  `PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND`; one the sweep holds:
  `PAID_ANOTHER_WAY_REFUND_NOTE_AWAITS_CREDIT_RELEASE`.
- Pinned by `late-capture-kept-xero.test.ts`,
  `late-capture-recorded-elsewhere.test.ts`,
  `card-refund-paid-another-way-xero.test.ts`,
  `kept-change-capture-record.realdb.test.ts` and `xero-booking-repair.test.ts`.

## INV-PAY-031

- An organiser-pays group settlement applies only when the payment matches the
  sum of the settleable children **at apply time**, re-verified under the lock
  — a child booking edited while the combined intent/invoice was open must not
  auto-settle at the stale total. Mismatches go to operator review: Stripe
  captures are auto-refunded with an admin alert; paid Internet Banking
  invoices stay PENDING with an admin alert.
- The webhook asks the apply again just before that refund, and refunds nothing
  if the group settles or has settled (ALP-1126). A group paid during the Stripe
  call itself is alerted once per payment, by whichever delivery finds it: marked
  paid, but refunded. If that refund failed and the group is already paid, staff
  are not told to make it; otherwise they are told to check first. Pinned by
  `stripe-webhook-alerts.test.ts` and
  `group-settlement-invoice-binding-races.realdb.test.ts`.

## INV-PAY-032

- Committing organiser-pays group children to CONFIRMED before payment has an
  expiry path: the `group-settlement-reaper` cron releases the beds when the
  group stays unpaid past its window (never past check-in, bar the waits
  below), voids the open intent, and notifies the organiser and joiners,
  idempotently. A payment landing first always wins. So does one just recorded, or
  a bed claimed in the last two hours: both asked again under the lock (ALP-1126).
- **A press given back the outstanding card payment never restarts that window**
  (ALP-1144): the release waits two hours from the press, never more than two
  past the deadline.
- **Unpaid covers every way beds are held for no money** (ALP-1126): a PENDING or
  FAILED settlement; a REFUNDED one on a live group, which stays REFUNDED so the
  refunded payment can never settle it; and beds claimed with no settlement,
  timed from the latest claim ([INV-PAY-033] says when that moves). $0.00 joiners
  stay. The last two are kept once check-in day has passed ([INV-PAY-016]).
- **A settle that starts no payment, card or bank transfer, gives back the joiners
  it claimed**, in its own `lock(1)` step, unless the group is cancelled, paid, on
  a payment the claim did not see, or, for this total, on an outstanding payment or
  an invoice nobody has started on. An invoice started or raised since the claim
  that names joiners keeps them; the rest go back. Its worker names them first, and
  bills nobody else (ALP-1144).
- Stuck States counts the groups this clean-up still has work for.
- The organiser's email gives the released places' total and never says no
  money was taken: a payment can be taken and not yet recorded.
- Pinned by `cron-group-settlement-reaper.test.ts`,
  `group-settlement-clean-up.test.ts`, `group-settlement-release.test.ts`,
  `stuck-state-group-settlements.test.ts` and
  `group-settlement-invoice-binding-races.realdb.test.ts`.

## INV-PAY-033

- The reverted children have a terminal path (#1094): a joiner cannot pay an
  organiser-settled booking, so if the FAILED settlement sits unretried through a
  second full window the cron cancels the PAYMENT_PENDING children, once, and tells
  them. A settlement retry (PENDING again, clock reset) keeps them: both are
  re-checked under the lock.
- **Each joiner has a full window of their own first** (ALP-1144): the row keeps its
  old clock, so a new joiner would be cancelled at the next run. It runs from when
  they joined, were last given back or were
  released from review by an approval, or, while they wait for payment, from an
  approval, an edit that closes their open review, or an officer's capacity hold.
  Releasing a hold starts no window.
- **Nor while their own review waits for an officer** (ALP-1350), until their own
  check-in day is over or, in a REFUNDED group, the group's if sooner
  (`group-clean-up-open-review.realdb.test.ts`). Their bed still goes back.
- A hold or a review saved between the clean-up's read and its write keeps the place
  (ALP-1190; `group-clean-up-capacity-hold-race.realdb.test.ts`).
- **A save that does not move them on restarts no wait** (ALP-1164), a dearer edit
  included: the organiser pays. An edit that first charges for a free place does;
  behind an expired settlement a held bed then has only a new claim's two hours.
- A REFUNDED settlement's joiners expire the same way (ALP-1126), but only those
  who joined before its clock last started: the row stays REFUNDED. Not
  once check-in day has passed ([INV-PAY-016]).
- A retry that starts no payment and gives its joiners back restarts the clock.
- `Booking.groupPlaceSince` holds that time, and a claim's ([INV-PAY-032]). Only a
  database trigger writes it. A joiner not saved since it was added has none: their
  booking's last change stands in.

## INV-PAY-034

**Related: `INV-PAY-114`**, which supersedes this for a card settlement cancelled after #3653.

- An organiser-cancel group cleanup must be re-drivable after a crash (#1236).
  Cancelling the organiser booking is single-flight, so a re-invoked cancel
  409s and cannot re-enter the joiner cleanup; the `group-settlement-reaper`
  resumes it (an ORGANISER_PAYS group still not CANCELLED under a CANCELLED
  organiser booking, older than a short grace). The per-child refund plan
  (`{childId: cents}`) persisted on the settlement is the **record of record**
  for the organiser-settled per-child `refundedAmountCents` mirror: a re-drive
  **reconstructs it verbatim and never recomputes** — a >24h re-drive can land
  in a different cancellation tier, so recomputing the mirror amount would be
  unsafe. The plan is written before the Stripe refund and before the
  settlement flips, so the refund fires at most once across re-drives. Only a
  bank close of a dead old refund may replace it (`INV-PAY-197`).

## INV-PAY-035

- Organiser cancellation is a durable settlement fence (#1881). It writes the
  group `CANCELLED` under global `lock(1)` before any provider call or child
  cleanup. Settlement apply re-reads that fence under the same lock and cannot
  promote children afterward. If settlement won first, cancellation observes
  the paid state and arms/refunds the frozen plan; if cancellation won first, a
  late Stripe capture is auto-refunded as superseded and a late paid Xero invoice
  is left unapplied with an operator alert. Child cancellation is status-guarded.
  The resume cron finds fenced groups by remaining active organiser-settled
  children, not by requiring the group status to remain open.
  Settlement initiation checks the fence both at entry and again under global
  `lock(1)` before child-lodge locks; neither Stripe nor Internet Banking may
  create fresh provider work for a cancelled group. Internet Banking settlement
  creation commits its settlement row and Xero outbox row atomically. The Xero
  worker also shares `lock(1)`: it skips provider work when cancellation was
  already fenced, and if cancellation commits while `createInvoices` is outside
  the transaction, it durably records the returned invoice identity, voids that
  invoice with a stable idempotency key, suppresses invoice email, and leaves a
  failed outbox operation retryable when compensation fails.

## INV-PAY-036

**Related: `INV-PAY-114`**, which supersedes this for a card settlement cancelled after #3653.

- The group-cancel refund credit-note enqueue is **durable** (#1257/#1377).
  Each child's Xero refund credit-note outbox row (integer cents) is enqueued
  **inside the same transaction** as that child's cancel + `refundedAmountCents`
  mirror — the enqueue is a DB outbox insert, not a provider call, so it may
  join the tx. A crash can therefore never leave a `CANCELLED` child with its
  refund mirror written but no credit-note operation queued: either both commit
  or neither does (the reaper then re-drives the still-`ACTIVE` child). This
  closes the window for **every** payment source, including Internet-Banking
  children the #1354 daily reconcile self-heal cannot recover because they carry
  no per-child `xeroInvoiceId`; that daily self-heal remains a Stripe-only
  backstop. Only the outbox worker *kick* stays best-effort and post-commit.

## INV-PAY-037

**Related: `INV-PAY-114`**, which supersedes this for a card settlement cancelled after #3653.

- A failed settlement refund must stay durably owed (#1351): the frozen plan
  is never nulled, a payment-recovery operation persisted before the inline
  Stripe call retries the refund under the same
  `group_cancel_refund_<settlementId>` key, and no interleaving of the inline
  run, the recovery replay, and the reaper resume may apply a per-child
  refund mirror twice — the replay only ever writes a mirror to an
  already-CANCELLED plan child whose `refundedAmountCents` is still zero,
  via a conditional update. Alerts fire on retry exhaustion only.

## INV-PAY-114

**Related: `INV-PAY-034`, `INV-PAY-036`, `INV-PAY-037`** (the legacy and
Internet Banking path) and **`INV-PAY-103`** (the one card-refund writer).

- **A child the organiser paid for by card is refunded out of the group's
  combined payment, one Stripe refund per child, and nothing is called
  refunded until Stripe answered** (#3653). An Internet Banking child is
  `INV-PAY-137`'s.
  - **The debt is written first**, under `lock(1)`: one
    `PaymentRecoveryOperation` per refund, keyed `organiser_child_refund_*`,
    amount frozen, counted against the child's payment and the combined
    capture. An edit over it is refused; a cancellation
    clamps.
  - **One disposition, the organiser's card**: no account credit for an edit,
    a joiner's own cancel or a consent lapse. Every edit door, quote and
    review charge refuses a price increase.
  - **The record waits for Stripe.** The `PaymentRefund` (no transaction),
    mirror, Xero refund note, settlement status and close commit in one
    `lock(1)` transaction; the edit door raises no modification note. Every
    attempt first finds Stripe's refund by key, on its own payment
    (`INV-PAY-195`).
  - **What has gone back** is the larger of the mirror and the child's
    refund rows (`organiserChildRefundedCents`). Any cancellation
    tiers what remains less refunds owed through `cancelRefundableBaseCents`
    ([INV-PAY-018]); the organiser's freezes `{ perChildRefunds }`. A joiner's
    cancel after a reduction takes the paid path; behind the group's it (and
    its preview) refunds nothing more; its frozen figures follow the final amount. A
    pre-#3653 `{childId: cents}` plan and an Internet Banking settlement keep
    `INV-PAY-034`-`037`.
  - **Only Stripe evidence raises a child's mirror**: the Xero
    credit-note repair never takes it past the child's recorded refunds.
    Except by `INV-PAY-153`.
  - **A later refusal** reverses a recorded refund once (webhook; cron while
    pending). Keyed debts reopen once, after Stripe's key window; then
    dead ([INV-PAY-056]). Refused before its row: written refused.
  - Home: `organiser-child-refund.ts`, its executor; journal:
    `INV-MONEY-058`; proven by `organiser-child-refund.realdb.test.ts`.

## INV-PAY-123

**Related: `INV-PAY-114`** (the combined-payment refund) and
**`INV-PAY-118`** (the appeal approval it extends).

- **An approved refund appeal on a booking the group organiser paid for by
  card is refunded out of the organiser's combined payment, to the
  organiser's card** (#3956; owner decision 13 Oct 2026).
  - **One cap** (`organiserCardAppealCap`): the room a child refund debt may
    take, less open hand-backs and late-cash credit
    (`refundAppealHandedBackParts`); the room already nets the child's own
    refund debts (#4124). Zero while the group cancel's own combined refund
    is unmade. The approval reads it under `lock(1)` and the Payment row;
    screens read it as advice (`organiserCardAppealCeilingFor`).
  - **An earlier payment's joiner** is sized from it ([INV-PAY-195]).
  - **Refused past it, never clamped**: a 409 naming what can still be
    refunded, or saying to decline, before the request is claimed.
  - **The debt is written in the approval's transaction**, after the claim:
    keyed `organiser_card_appeal_refund_<request>` (a prefix older workers
    fail safe on), amount frozen. A taken key refuses; the claim rolls back.
  - **Then `INV-PAY-114`'s executor runs it** after commit; a failure leaves
    it owed for the recovery runner. The route plans no card refund and
    queues no Xero note: the executor queues one once Stripe answers. No
    booking event is written.
  - **Both are emailed**, under the one notify choice: the joiner that the
    refund went, or is on its way, to the organiser's card; the organiser
    (`group-organiser-joiner-refund`) that it is being refunded to theirs,
    unless the organiser is the joiner.
  - **The ledger's kept figure stays the cancel's**: the group child planner
    takes these debts back out of the child's refunds
    (`organiserCardAppealRefundsFromRows`).
  - **Read as the request's own refund row** (`readApprovedAppealOutcomes`,
    #4120), still owed until it succeeds: by the refund-requests screen's
    "Refunded" figure and the census's `REFUND_APPEAL_PAID`.
  - Proven by `admin-refund-request-organiser-card.test.ts`,
    `organiser-card-appeal-refund-key.test.ts` and
    `organiser-child-refund.realdb.test.ts`.

## INV-PAY-105

**Related: `INV-PAY-031`** (children total at apply) and **`INV-PAY-035`**
(the cancellation VOID).

- An organiser-pays group settlement is **bound** to its combined Internet
  Banking invoice while it waits for it (`isGroupSettlementBoundToInvoice`)
  (#3642) until it is paid, replaced, cancelled or lapses. It is never
  switched to card.
- **A change to the group replaces the invoice** (orchestrator decision under
  the issue's item 1, which allowed refuse-or-replace). The invoice is read in
  Xero first: with no payment or credit it is retired and a new one raised at
  the new total; with any money on it nothing changes and the operators are
  alerted. A claim for a moved invoice rolls back under `lock(1)`. Asking
  again unchanged returns the same invoice and keeps the reaper's clock.
- An invoice is bound only to the current attempt at the settlement's total;
  anything else is abandoned on arrival: VOID queued, pointer cleared, link
  kept inactive.
- **Money on an invoice is never walked away from.** An invoice with any
  payment or credit is not voided, not released (the group keeps
  its beds, the owner's #3643 rule) and not replaced; each alerts once per
  kind. One Xero cannot show is held, with an alert, up to seven days past the
  deadline; one Xero does not have is never voided. A started stay with an
  invoice is never released, whatever Xero shows ([INV-PAY-016]). Joiner
  prices that cannot make the invoice release the binding and alert. A paid
  invoice settles the group only for the settlement's total read under
  `lock(1)` while it is still the settlement's invoice; a card capture only
  while the settlement is still on that intent (otherwise refunded,
  `INV-MONEY-058`).
- Pinned by `group-settlement.test.ts`, `cron-group-settlement-reaper.test.ts`,
  `xero-group-settlement-invoices.test.ts`,
  `xero-group-settlement-invoice-outbox.test.ts`,
  `xero-group-settlement-invoice-lines.test.ts`,
  `group-settlement-paid-invoice.test.ts`,
  `organiser-group-booking-card.test.tsx` and
  `group-settlement-invoice-binding-races.realdb.test.ts`.

## INV-PAY-181

**Related: `INV-PAY-105`** (the invoice binding) and **`INV-PAY-102`** (one
booking).

- **A group's card payment is never replaced, by invoice or by card, until
  Stripe has been asked about it** (ALP-1108, ALP-1113). Both settle paths read
  its intent first, outside any transaction
  (`group-settlement-card-payment.ts`):
  - `processing`: a `PAYMENT_PROCESSING` 409;
  - `succeeded`: reconciled through the card apply, which settles the bill it
    paid or leaves it to the webhook's refund;
  - unreadable: nothing is charged or invoiced. One Stripe says this account
    does not hold is replaced; an unnamed wrong-account key reads the same;
  - refunded in full, here or in Stripe: replaced, never re-read (#1883);
  - anything else: replaced, then cancelled after commit.
- **The webhook's apply asks too**: a capture refunded in full marks the
  settlement REFUNDED, and the delivery that marks it alerts the admins. A
  failed read throws, so Stripe redelivers; a permission refusal also alerts,
  once per payment.
- **Each write re-checks under `lock(1)`.** A payment applied since: "already
  settled", nothing written. One this attempt did not read, or its own since
  refunded: a 409. The card's child commit refuses only once it has claimed a
  joiner; that claim rolls back. A card payment not attached is cancelled.
- **Each re-totals the group.** A changed total is a 409 with no client secret;
  the card row is written, so the next key differs. A payment is handed back
  only while the row is PENDING on it for that total.
  The attach replaces PENDING, FAILED and REFUNDED rows, never SUCCEEDED or
  PARTIALLY_REFUNDED.
- **Every new attempt has its own idempotency key** (`settlementAttempt`: the
  row's intent and `updatedAt`). Two presses of one attempt share it.
- **Left to the webhook's refund:** a payment processing or captured after the
  read, once the settlement has left it or its total changed.
- Pinned by `group-settlement.test.ts` and
  `group-settlement-invoice-binding-races.realdb.test.ts`.

## INV-PAY-109

**Related: `INV-PAY-105`** (the bound invoice) and **`INV-PAY-031`** (children
total at apply).

- **While an organiser-pays group's settlement is paid, the organiser is not
  billed for anyone else, and nobody is left unsettleable** (#3672, owner
  option B). A later joiner gets an ordinary member-pays booking. The payer is decided by `organiserPaysForNewJoiner`
  (`src/lib/group-late-joiner.ts`) and re-decided under `lock(1)` when the
  booking is written.
- "Paid" is SUCCEEDED or PARTIALLY_REFUNDED, defined once in
  `src/lib/group-organiser-paid.ts` for the server and the organiser's card.
  A live group can be PARTIALLY_REFUNDED after a joiner's refund. REFUNDED
  is unpaid again (`INV-PAY-195`); existing member-pays bookings stay that way.
- **Every live, unpaid organiser-settled joiner the paid bill missed is
  switched to member-pays**, started stay or not, in the transaction that
  marks the settlement paid. Each switch writes a payer-switch booking event
  there. The group-settlement reaper applies the same switch to any paid
  group still holding one, under `lock(1)`.
- Who is told: a `PAYMENT_PENDING` joiner whose stay has not started
  (`bookingStayHasStarted`, the club's today) is emailed to pay, at most
  once; under an open review, its approval asks (`INV-MOD-013`). A started
  stay is not emailed; the treasurer is alerted once per group, linking each
  joiner's booking. The claim (`sendAdminAlertOnceEver`)
  is kept once an admin has it or the email retry cron holds a copy, held a
  day when no admin can receive it, and given back when the send throws
  first or the claim write throws, under its exact stamp (#4696), or by the
  sweep if no email followed (`INV-INT-042`). The
  reaper retries it from the events of stays not yet ended.
- Pinned by `group-late-joiner.test.ts`, `group-late-joiner-heal.test.ts`,
  `group-late-joiner-alert-outage.test.ts`, `alert-cooldown.test.ts`,
  `booking-split.test.ts`, `group-settlement.test.ts`,
  `group-bookings-route.test.ts`, `organiser-group-booking-card.test.tsx` and
  `member-group-join-panel.test.tsx`.

## INV-PAY-051

- **Legacy: settles tasks raised before #4317; no edit raises one since
  (`INV-MOD-041`).** **An unpriceable booking edit held the money as an explicit
  typed review, and one occurrence is one task** (#3030, owner decisions D1-D3).
  When a valid structural edit's exact adjustment could not be read from the
  booking's own stored sold-price evidence, the stay change completed and the
  money became an OPEN `ManualRefundTask` of kind `EDIT_FINANCIAL_REVIEW`.
  `amountCents` NULL means the amount is genuinely unknown and `0` may never be
  used to mean it; `paymentId` records the booking's captured money AT RAISE
  TIME; since #3194 the completion re-reads the booking's own payment and routes
  on that. Identity is the `occurrenceKey`, minted only by
  `editFinancialReviewOccurrenceKey`, never a `reason` sentence, so a replay of
  one edit raises one task ([INV-PAY-067]). Completion carries the
  admin's confirmed POSITIVE integer cents plus a note, written inside the same
  status-guarded claim as the status so it cannot apply twice; a figure differing
  from one the task already held is the audited amendment D2 permits on this
  kind alone, `raisedAmountCents` preserving what it was raised with.
  DISMISSED means reviewed and this system moved no money, and writes no amount;
  its REQUIRED note says whether nothing was owed or the club settled it outside
  the task. Nothing moves at Stripe, in the ledger, in Xero or as account credit
  until an admin confirms. The rest of the state machine: strands
  `INV-PAY-067`; occurrence lifecycle `INV-PAY-060` and `INV-PAY-068`;
  settlement routing `INV-PAY-061` and `INV-PAY-069`; the charging direction
  `INV-PAY-062`, `INV-PAY-070`, `INV-PAY-063`, `INV-PAY-071`, `INV-PAY-064` and
  `INV-PAY-072`; the refund legs and the anchor `INV-PAY-065`; the retired
  fence and constraints `INV-PAY-066`; reopening, `INV-PAY-099`.
- **Late cash on an ORGANISATION-owned booking, already cancelled or cancelled by
  that settle for want of beds, raises one hand-back task and an alert,
  never account credit** (#3369, ALP-1111, `handBackOrganisationLateCash`).
  Later cash: `INV-PAY-025`.

## INV-PAY-067

- **Legacy: settles tasks raised before #4317.** **One task per parked EDIT,
  carrying every strand it records, and the DEPARTING strand is always one of
  them** (#3032; the grain moved from the strand to the edit in #3498, owner
  decision D1). The occurrence key is minted
  over the whole edit — the lead strand's identity material plus every other
  recorded strand's, sorted so the planner's read order cannot change it — so a
  replay re-derives the same key and creates nothing, while a genuinely different
  edit that happens to present the same lead strand does not collide with it.
  WHICH strands are recorded is unchanged: a remaining strand is recorded when
  its own rows cannot be read, and the strand actually leaving is recorded on
  every parked removal, whether or not its own rows read cleanly, because the
  delete destroys the guest's night rows. Where that strand's rows ARE exact its
  cause is `COUNTERPART_STRAND_UNREADABLE`, its stored evidence carries the real
  per-night prices, and no `amountCents` is written, because the money that goes
  back also depends on the cancellation tier and the promo recalculation a parked
  removal skips. **No stored figure may be lost when the grain moves**: every
  field a per-strand record carried is still recorded, on the lead strand or in
  the occurrence's strand list, and
  `edit-financial-review-strand-census.test.ts` fails by name when one is
  dropped. The item LEADS with the strand whose night set the edit moves —
  unreadable before readable, and a guest id as the tie-break so the choice is a
  pure function of the strand set — because that is the strand the money hangs
  on, and a card that led with any of the others is the near-miss #3498 was filed
  for. **A parked edit never destroyed a number
  the system could have known.**

## INV-PAY-100

- **Legacy: settles tasks raised before #4317.** **One work item holds one
  amount, so the GRAIN follows how many strands' nights the edit moved** (#3498; owner decision 17 September 2026). At most one mover,
  one item for the whole edit; two or more, one item per recorded strand, each
  single-strand and carrying no `otherStrands`.
  `editFinancialReviewStrandMovesNights` is the one definition of "moved", and
  the same one that picks the lead. No evidence is lost either way: the set of
  items records every strand exactly once, and two items of one edit hash to two
  keys because the lead material differs.
- **The settled amount moves AT MOST ONE strand's stored worth: the strand the
  item LEADS with, and only where the edit moved that strand's nights.**
  `RepairableStrand.absorbsSettlement` is that answer, derived once on the server
  and applied by the settle screen and the completion alike. Every other strand
  must come to its own stored total exactly. **FALSE FOR EVERY STRAND is an
  ordinary answer**: on a parked removal the departing guest leads and offers no
  blanks, so the refund moves nothing, and treating "the first strand with boxes"
  as the answer would move a stranger's stay by somebody else's money. A pure
  guest add moves no existing strand, so its lead absorbs nothing either.
  Spreading an amount across strands is an allocation nobody stated, which
  `INV-MOD-028` forbids.
- Why the fan-out rather than an allocation screen, and what it costs, is argued
  on #3498; `parkedEditWorkItems` stated the mechanism until #4317. Pinned by
  `stored-night-price-repair-multi-strand.test.ts` and
  `edit-financial-review-strand-census.test.ts`.

## INV-PAY-101

- **A Xero refund or credit document names how the money went back, from the
  settlement decision — never inferred from the payment's source** (#3529;
  owner wording, 20 September 2026). Three refund wordings head the line
  description and reference: *Refund against original credit card*, *Refund
  requested via internet banking*, *Account Credit*; a fourth, [INV-PAY-017]'s
  unpaid-invoice clearing, names no refund. Home:
  `src/lib/xero-refund-method.ts`, censused over `src/lib`.
- **The method travels with the decision.** The cancel path's `refundMethod`,
  the edit-review route (`refundMethodForEditReviewRoute`: card → card,
  hand-settled → internet banking, credit → account credit) and the hand-back
  completion carry it into the outbox payload; the builder records it on the
  operation, so a retry or repair settles the same way. Only a row carrying
  none reads the source (`defaultRefundMethodForPaymentSource`); the
  unapplied-note builder is account credit by construction.
- **Xero records a settling payment only where the money verifiably moved**
  (owner decision, 20 September 2026). A card refund's credit-note payment
  posts to `stripeBankAccount`, capped by cash evidence (`INV-PAY-050`). A
  recorded bank-transfer refund posts to
  `bankTransferRefundAccount` (an `INV-INT-021` key whose while-unset answer
  is a behaviour, not a fallback key) once chosen, and is otherwise left
  UNSETTLED, visibly outstanding for the bank-feed match; a method nobody
  recorded stays unsettled whatever is configured. Never the Stripe account
  for a transfer: a wrong-account payment hides the note as paid.
  `resolveRefundSettlement` is the one reading, shared by the inline and
  repair legs; a note skipped by design (`refundPaymentSkipped`) is never
  re-repaired.
- **On a cancelled booking a completed `CANCELLED_BOOKING_HAND_BACK`
  (`INV-PAY-175`'s "paid another way" too) and a review's netted refund raise
  a refund note** (`INV-ADDPAY-043`) against the invoice's id,
  never `hasIssuedPrimaryXeroInvoice` (false here); a cash settlement
  (#2262) has none. Cancellation policy is untouched (D2,
  #3527). Cash words: [INV-PAY-116]. Pinned by
  `xero-refund-method-documents.test.ts`, `manual-refund-task.test.ts`,
  `xero-operation-retry.test.ts`,
  `edit-financial-review-cancelled-refund-xero.realdb.test.ts`.


## INV-PAY-116

**Related: `INV-PAY-101`** (the settlement decision).

- **Two booking-edit credit notes carry wordings of their own, as words only**
  (#3536; owner decisions, 2 and 3 October 2026). A change that lowers
  an UNPAID pay-on-account invoice raises a note that refunds nothing, worded
  *Invoice correction — nothing refunded*. An edit-review refund paid back by
  hand (the `local-allocation` route) is worded *Refunded in cash* only when
  the officer resolving it says so: its modification note, or on a
  since-cancelled booking its refund note (#3935). So are a cancellation's own
  hand-back and a card shortfall's bank part (#5739). The app never infers cash
  from "marked paid by hand", which covers bank transfers recorded outside
  Xero; unanswered, the note keeps the bank-transfer wording. The settle
  screen asks only where that route applies; the completion re-chooses it under
  its lock. The applied-credit remainder and membership
  cancellation notes keep their own wordings.
- **Neither is a refund method, and neither moves a settlement.** A
  modification note is allocated against the original invoice; a refund note
  keeps the internet-banking method, settling account and reference.
- **The wording travels with the decision.** It rides as `noteWording` beside
  the method in the outbox payload, read by `readModificationNoteWording` (a
  refund note: `readRefundNoteWording`, cash only beside internet banking, so a
  card note never stores it). An operator retry or requeue keeps it; the repair
  tool's `QUEUE_REFUND_CREDIT_NOTE` for a lost row carries neither method nor
  wording. A row without the field keeps its old wording. A caller's own
  method, a Stripe refund, or a paid or unstated payment status is never an
  invoice correction.
- Home: `src/lib/xero-refund-method.ts`, censused over `src/lib`. Pinned by
  `xero-booking-edit-settlement.test.ts`,
  `xero-refund-method-documents.test.ts`, `manual-refund-task.test.ts`,
  `xero-operation-retry.test.ts`, `xero-booking-repair.test.ts`,
  `xero-operation-outbox.test.ts`, `xero-operation-outbox-payload.test.ts`,
  `booking-payment-state.test.ts`,
  `manual-refund-task-queue-financial-review.test.tsx` and
  `resolve-route.test.ts`.

## INV-PAY-060

_Legacy: settles tasks raised before #4317._

- **A SETTLED occurrence does not suppress the next one of the same identity**
  (#3166). A replay collapses into an OPEN task and only an OPEN task; a
  COMPLETED or DISMISSED row at the same key means a person already answered
  that question, so the raise walks past it onto a `#n` recurrence key and writes
  a new OPEN task. The RAISE never reopens, amends or re-keys a settled row;
  reopening is an officer's own audited act and only from DISMISSED
  ([INV-PAY-099]). A
  replay cannot see a terminal row: the raise runs inside the caller's
  transaction, and a new edit reached the raise only after the pending-review
  fence (retired by #4344 wave C2) had confirmed nothing on the booking was
  OPEN. Pinned by `edit-financial-review.test.ts` and
  `edit-financial-review-races.realdb.test.ts`.
- **A stored night price is not proof of a sold price, which is why a human
  prices this.** Two backfill migrations (`20260704150000`, #1098;
  `20260810010000`) populated `BookingGuestNight.priceCents` by dividing a stored
  guest total by the night count, and nothing in the schema tells such a row
  apart from a genuinely-sold one. The evidence captured in `reviewContext`
  records what the database HELD and claims no more. Separating derived rows from
  sold ones is #3031's.
- **An OPEN task may carry an amount.** The raise may write a figure to both
  `amountCents` and `raisedAmountCents`; `priced-but-still-OPEN` means *the edit
  could prove a figure and a human has not yet confirmed it*. Money moves only on
  a COMPLETED transition, whatever the row already holds.

## INV-PAY-068

_Legacy: settles tasks raised before #4317._

- **A completion at zero is refused, and the refusal names the way out.** `0`
  means the club handed nothing back, so COMPLETED at `0` would assert a refund
  that did not happen, and `booking-narrative.ts` selects a cancelled booking's
  settlement event by TYPE without filtering on amount. "Reviewed, nothing is
  due" is DISMISSED. The owner re-decided this on 31 Aug 2026 (#3195 question 1)
  and kept it; **a bare refusal is not compliant** — the sentence must name the
  action in the officer's own screen's words ("no adjustment" on a financial
  review, "dismiss" on a legacy hand-back). `zeroCompletionRefusal` is the one
  home for both sentences; the admin route's schema no longer rejects a zero
  because it cannot know which control to name, and the settle screen reads the
  same refusal.

- The rest of this rule, in order: the withheld-share dismiss-only rule `INV-PAY-096`; its idempotency, its deploy sequencing, and the credit-only completion `INV-PAY-097`.

## INV-PAY-096

_Split from `INV-PAY-068` (#3213, PR #3309)._

_Legacy: settles tasks raised before #4317._

- **A share the edit's invoice was mid-send for becomes a DISMISS-ONLY queue
  item, and nothing bills it** (#3213, owner decision 4 Sep 2026). When a
  settled share cannot be added to its edit's Xero invoice because that invoice
  has been picked up for sending, no second invoice is raised: a claimed job
  can still return to the queue and go out at the full amount, so raising one
  now could bill the member twice. The share becomes a
  `UNCOLLECTED_EDIT_REVIEW_SHARE` task an officer closes deliberately, and
  closing it is DISMISSED - the completion door refuses `COMPLETED` on this
  kind outright, because `settlementDirection` NULL reads as `REFUND_TO_MEMBER`
  on every kind older than `EDIT_FINANCIAL_REVIEW` and a completion would
  therefore assert a refund the club never made and reach the allocation path.
  `amountCents` NULL is legal here and means the missing amount is genuinely
  unknowable - the payment-recovery replay holds the edit's combined total and
  cannot say which part the sent invoice carried - so `0` may no more be used
  for it than on a review, and the settled TOTAL may not be substituted, which
  would tell an officer to bill money already asked for.

## INV-PAY-097

_Split from `INV-PAY-068` (#3213, PR #3309). "The kind" below is
`UNCOLLECTED_EDIT_REVIEW_SHARE`, defined in `INV-PAY-096`._

_Legacy: settles tasks raised before #4317._

- **One withheld share
  is one item**: the kind mints an `occurrenceKey` and
  `ManualRefundTask_edit_review_occurrence_key_present` refuses a row of this
  kind without one, because the unique index exempts NULL and a writer that
  omitted the key would raise a fresh item on every replay - the officer would
  be told twice to check one booking and could bill it twice. The accepted
  trade is that the item is *visible and actionable*, never self-resolving:
  closing it is a person's act. **Registered in one release and written in the next**
  (migration `20260910010000`), because the previously deployed colour cannot
  deserialize the label and the finance queue selects `kind` over every OPEN
  row; `uncollected-edit-review-share-expand.test.ts` holds that line.

- **A credit-only completion records no refund.** Where the booking has no
  captured money, `Payment.refundedAmountCents` is untouched and no `REFUNDED`
  booking event is written — that log is member-facing. Since #3032 such a
  completion does ISSUE account credit and records `CREDITED` after the commit;
  since #3194 that branch is reached by asking the BOOKING at completion rather
  than reading the frozen `ManualRefundTask.paymentId`.

## INV-PAY-061

_Legacy: settles tasks raised before #4317._

- **A confirmed amount is settled through the settlement path that already
  exists, never a fourth one** (#3032). The booking's payment decides which: a
  canonical Stripe refund for a card capture, made AFTER the commit; the local
  ledger allocation for an internet-banking hand-back; or
  `createBookingModificationCredit` where nothing was captured, whose
  exactly-once key is the `BookingModification` id; there a share is first
  applied credit given back (`INV-PAY-113`). **Which one is a question
  about the booking, asked at completion** (#3194): a task carrying no payment id
  re-reads the booking's own payment through `editReviewSettlementPayment`, the
  single derivation the raise sites also used until #4317 retired them. A
  task that DOES carry a payment id is still routed by that id, because the
  stored id reaches routes the live row no longer would (a reversed manual
  settlement, a booking that has left the settled statuses) where the amount is
  capped and an over-cap is REFUSED with the task left OPEN. The re-read writes
  nothing, so a replayed capture or webhook cannot produce a second refund. A
  matching Xero modification credit note is queued on the same anchor through
  `queueXeroBookingEditSettlement`, the choke point the three booking-edit
  services use. The route is chosen and every refusal raised BEFORE the status
  claim, so a refused completion leaves the task OPEN; the Stripe route writes
  no allocation of its own, because `refundPaymentTransactions` writes it. The
  completion holds no advisory lock across the Stripe call (since #3582 its
  `lock(1)` is taken and released inside the transaction;
  `docs/CONCURRENCY_AND_LOCKING.md`), so the status claim is the whole
  single-flight guarantee across it.

## INV-PAY-113

_Legacy: settles tasks raised before #4317._

- **A review share on a booking with nothing captured is that booking's applied
  credit coming back, once** (#3791, owner decisions of 2 October 2026).
  - **One give-back.** `giveBackAppliedCredit` (`member-credit.ts`) is the
    clamp's mechanism, the share's and, since #3809, a credit-paid booking's
    price reduction's (`INV-MOD-011`): the credit-ledger lock, the
    deallocation fence, a positive `BOOKING_APPLIED` row (a review's names the
    booking in `sourceBookingId`) and the deallocation of an invoice's excess
    allocated credit (bank transfer or card, #3809). The share lowers the mirror a cancellation tiers.
  - **Xero agrees with the app**, for an issued invoice: invoice less its
    reduction notes is the booking's price, Xero's due is the app's owed, and
    the member's Xero credit, counting noteless rows minted when spent, is the
    app's. So an invoice-ALLOCATED note takes off the whole reduction
    (`reviewInvoiceReductionCents`); minted credit takes the unallocated note;
    a cancelled booking is left alone except for that minted note. Notes are
    scoped to the review task and wait for the deallocation, failing for an
    operator retry when it FAILED. A captured payment's share keeps the
    document rule.
  - **The ledger posts what was returned**, none at zero; on a covered booking
    the give-back beyond the re-price is an agreed reduction no re-price
    reverses (`agreedGiveBackKey`).
  - **Unpaid** - credit short of the price beyond earlier review give-backs:
    no more given back than the booking's review re-prices removed.
  - **Cancelled first**, every route (#3835): netted cumulatively against
    the cancellation, by what its CANCELLED event froze (tier method, bases,
    `INV-PAY-115`'s cap, earlier reviews); refused, task OPEN, where the tier
    does not reproduce it. Untiered money goes first; the capture gets only
    its part. $200, $50 share: $200, $105, $50 back at 100%, 50% less $20, 0%.
  - Home: `edit-financial-review-account-credit.ts`,
    `edit-financial-review-cancel-netting.ts`; proven by
    `edit-financial-review-{races,captured-cancel}.realdb.test.ts`.


## INV-PAY-115

- **A cancellation tiers applied credit capped at what the booking is now worth,
  money paid first - for a booking reduced through #3809's settlement** (owner
  decision A: credit-paid members are treated the same as card-paid ones). The
  card slice's base caps money paid at price plus change fee
  (`cancelRefundableBaseCents`); the credit slice is what the same cap leaves of
  the applied credit (`cancelAppliedCreditBaseCents`), tiered by
  `calculateAppliedCreditRestore`. $200 credit-paid, $5 back on a $50 reduction
  at 50% less $20, then a cancel at the same tier restores $55: $60 in all, the
  card-paid figure.
  - **Only new reductions** (owner decision, 4 Oct 2026, "Cap new reductions
    only"): the cap applies where an edit's history row records the settlement
    of applied credit (`bookingReducedThroughCreditGiveBack`,
    `BookingModification.newData`). A booking reduced before that release tiers
    all the credit still applied, as before: never short, and up to about $20
    more than an all-card member at partial tiers. No data change.
  - **A captured payment the cancel cannot refund** - a reduction refunded the
    card whole - has its credit tiered the same way, with no card slice, not
    restored whole (`refundedPaymentCreditRestore`), on a booking reduced
    through that settlement. Before it, or never captured, it is restored
    whole, as on main.
  - The executed cancel, the member's preview and the review's netting
    (`INV-PAY-113`) use one base; the CANCELLED event freezes it
    (`appliedCreditBaseCents`), capped or not. Credit kept above the cap counts
    as kept beyond the policy (design §5.1).

## INV-PAY-069

_Legacy: settles tasks raised before #4317._

- **A completion states WHICH WAY the money goes, and the row records it**
  (#3170, owner decision 30 Aug 2026). `ManualRefundTaskDirection` is written
  into `settlementDirection` inside the same status-guarded claim as the amount,
  and the amount stays a POSITIVE magnitude on both directions — the sign of a
  money value is never overloaded to mean a direction. An `EDIT_FINANCIAL_REVIEW`
  completion that states no direction is refused before the claim; silence on a
  legacy kind means `REFUND_TO_MEMBER` (`settlementRefundedMember`), and
  `CHARGE_TO_MEMBER` on one is refused outright. A dismissal records no
  direction.
- **The charging direction is the additional-payment path, not a new mechanism.**
  A `CHARGE_TO_MEMBER` completion re-enters
  `createModificationAdditionalPaymentIntent`, as every ordinary edit increase
  does, so the PENDING `ADDITIONAL` row, chase, pay link and Xero
  wait-for-payment are the existing ones. NOTHING IS TAKEN FROM THE CARD BY THE
  COMPLETION: the member pays. A booking with neither a card to ask
  (`canAskCardForReviewCharge`) nor an issued Xero invoice is REFUSED before the
  claim, with the task left OPEN. The Xero leg bills the same supplementary
  invoice a POSITIVE amount: the only place direction becomes a sign.
- **Which instrument a charge uses** (#3947; owner, 15 and 22 Oct 2026). A
  CANCELLED or BUMPED booking is refused first (#4272): its ask is unpayable
  ([INV-ADDPAY-023]). Else the card when
  `canAskCardForReviewCharge` says so: the edit doors' `canAskCardForIncrease`,
  so a settled credit-paid booking too, Xero or not, plus captured card money
  on an unsettled, uncancelled booking. Otherwise the issued invoice.
  ONE INSTRUMENT PER EDIT: a share whose edit has no card request but an
  invoice queued, sending, retried, or failed and unresolved joins it; one
  issued, or resolved by hand in Xero, refuses it. The invoice route queues its
  invoice inside the completion's transaction, and "coming" is read before
  "issued", so no later share misses it.

## INV-PAY-062

_Legacy: settles tasks raised before #4317._

- **ONE BOOKING EDIT RAISES ONE CHARGE REQUEST, for the total of its shares**
  (#3170, owner decision 30 Aug 2026). One edit raises one review task per guest
  strand whose history could not be read, and an officer may settle both as
  money owed; two separate requests LOSE MONEY, because minting an additional
  PaymentIntent queues every OTHER outstanding `ADDITIONAL` transaction for
  cancellation and `reconcilePaymentAggregates` carries a single
  `additionalAmountCents`. So:
  - **The REQUEST is anchored to the `BookingModification`** — one intent, one
    `ADDITIONAL` row, one figure on the member's pay link — and BOTH the Stripe
    idempotency key and the recovery operation are scoped to it. The Stripe key
    also names the AMOUNT (#3371): the figure is re-derived each attempt, and
    Stripe refuses a key reused with different parameters. A later share RAISES
    that intent's amount rather than minting a second. (The REFUND keys stay
    TASK-scoped: two refunds of one edit are two movements that must never
    converge.)
  - **The SHARE stays anchored to the task** — its `amountCents`,
    `settlementDirection` and audit entry — so the combined figure remains
    explainable.
  - **The total is DERIVED from the settled shares, never incremented.** Each
    task contributes exactly once, from the row its own status-fenced claim
    wrote; whichever completion commits LAST derives the true total, and
    **neither leg may LOWER what is recorded**. On the Stripe leg two runs are
    ordered by a claim, not a lock ([INV-PAY-112]).
    A balance CARRIED IN from another edit ([INV-PAY-098]) is stored apart, so
    the sum stays monotone and the refusal stays correct.
  - **A share may not be added to a request the member has already paid, or to
    one whose supplementary invoice has already been issued.** Both are REFUSED
    before the claim with the task left OPEN. The Xero leg is `INV-PAY-070`.

## INV-PAY-099

- **A DISMISSED money task may be put back on the queue; a COMPLETED one may
  not** (#3498, owner decision D2). A dismissal is a DECISION — reviewed, and
  this system moved no money for that occurrence — and a decision can be wrong;
  before this it was terminal, the queue read only `status: "OPEN"`, and the
  unique `occurrenceKey` meant the occurrence was never raised again, so a wrong
  dismissal was silent, permanent and invisible to every later reader. A
  completion is a MOVEMENT, settled against an anchor that enforces exactly-once
  ([INV-PAY-065]), so reopening one would invite a second pricing the database
  then refuses — it is refused by status, before anything is claimed. A
  dismissal with no `completedByMemberId` is refused as well: those are the
  Stripe webhook's own records of a capture it had already refunded
  ([INV-ADDPAY-037]), and putting one in the hand-settle queue would invite a
  second refund of money that has gone back. The transition is the same
  status-fenced conditional update the closure uses in the other direction, it
  moves no money and calls no provider, and it clears `completedAt` and
  `completedByMemberId` while leaving the dismissal's own `note` as the officer
  wrote it. The reopen is audited as
  `booking-payment.manual-refund-task.reopen` with a REQUIRED note, carrying who
  dismissed the row, when, and what they said — the claim clears all three from
  the row, so that entry is the only place they survive. Reopening re-arms
  everything the OPEN status governs, undoing a `dismissalOutcome`'s posting
  (`INV-PAY-175`). An `EDIT_FINANCIAL_REVIEW` is
  the exception (#4343): refused before the claim, whether an officer or the
  machine dismissed it, and the finance queue does not offer it. Still-OPEN
  rows of that kind are closed by `bookings:edit-review-cleanup`. Home:
  `src/lib/manual-refund-task-reopen.ts`; pinned by
  `manual-refund-task-reopen.test.ts`.

## INV-PAY-098

- **A REPLACEMENT ASK CARRIES THE UNPAID BALANCE OF THE ONE IT RETIRES, AND
  RECORDS WHAT IT CARRIED** (#3371, owner decision 13 Sep 2026). Minting an
  ADDITIONAL PaymentIntent cancels every other live one on the payment
  ([INV-ADDPAY-023]). [INV-PAY-047] sizes an ordinary edit's ask accordingly; a
  settled review's charge is the SAME rule over its own figure, that edit's
  settled shares ([INV-PAY-062]).
  - **The carried amount is its own stored fact**,
    `PaymentTransaction.carriedAskCents`, and is a PART of `amountCents`, never
    an addition: once the retired row is cancelled nothing can derive it.
  - **It never joins the derived share total.** [INV-PAY-062]'s refuse-to-lower
    rule is safe only because that sum never decreases, and that monotonicity is
    why this path can refuse a stale lowering with no lock across a provider
    call ([`CONCURRENCY_AND_LOCKING.md`](../CONCURRENCY_AND_LOCKING.md)). Two
    concurrent raises are ordered by [INV-PAY-112]'s claim, not by it.
  - **A later share reads it off the row, never the payment**, which mirrors
    this request by then.
  - **The accounting leg never sees it.** [INV-PAY-070] bills one invoice per
    edit, so every figure handed to that leg has the carried part taken out.
  - **The obligation is structural.** `AdditionalAsk`
    (`src/lib/additional-payment-ask.ts`) is a module-private class holding the
    carried part in a `#private` field, so it can be neither built nor spread
    apart elsewhere; every constructor of a positive ask takes the payment being
    retired or the row being raised; and the minter accepts nothing else. No type
    refuses a deliberate assertion, so the call-site census refuses it.
  - **A FAILED mint carries nothing**: it retired nothing, so the earlier ask is
    still live for the replay to read.
  - **Re-checked before it is written** (#4442): its queue re-reads the carried
    live balance under the global key, then the `Payment` row, and refuses any
    change (`assertAdditionalAskSizingCurrent`;
    `superseded-ask-invoice-carry.realdb.test.ts`).

## INV-PAY-112

_Legacy: settles tasks raised before #4317._

- **ONE EDIT'S CHARGE REQUEST IS RAISED BY ONE RUN AT A TIME** (#3402). Refusing
  to lower ([INV-PAY-062]) orders nothing between two runs that each derive more
  than is stored: the LAST to land won even when it was smaller.
  - **Claim before the provider call.** A run must win the edit's
    `EditReviewChargeRaiseClaim` lease and record its intended amount under that
    exact token before ANY Stripe call. A loser calls nothing, arms the edit's
    recovery row and reports `deferred`, which never closes a replay.
  - **Release, then look again**, raising for a share that committed meanwhile.
    After `already-paid` the holder looks again only if the recovery row is
    dead, so each uncollected total is audited ONCE, and a paid request covering
    every share not at all. A lease lost after a provider call reports
    `deferred`, never `raised`.
  - **The backstop runs.** Arming reopens a SUCCEEDED recovery row; the replay's
    close and hand-back are fenced on its retry time and exact attempt. A
    terminal FAILED row is not reopened (`INV-PAY-057`).
  - **The raise writes amounts, never status**, onto a live, uncaptured
    ADDITIONAL row only: a webhook landing mid-raise stands, and a declined
    request KEEPS FAILED (still owed, still payable).
  - **A lease, never a lock**: nothing is held across Stripe; no advisory key
    is taken; an expired token is taken over, safe because the derived total
    only grows and a raise is absolute.
  - **One card question** (#3947): chooser and mint both ask
    `canAskCardForReviewCharge` ([INV-PAY-069]), so a card route is always
    minted for. A booking ended since the commit is asked nothing (#4272);
    its shortfall, net of refunds, is recorded once. One ending mid-mint is
    retired ([INV-ADDPAY-044]).
  - **Stated limits**, ordering and interleavings:
    [`CONCURRENCY_AND_LOCKING.md`](../CONCURRENCY_AND_LOCKING.md).
  - Home: `edit-financial-review-charge-raise-claim.ts`,
    `edit-financial-review-charge-sync.ts` and
    `edit-financial-review-charge-recovery.ts`; proven against PostgreSQL by
    `edit-financial-review-charge-raise-claim.realdb.test.ts`.

## INV-PAY-117

- **A price reduction the club returns by hand raises ONE officer refund
  task** (#3827; owner decision D-3813-6, #3492). When a batch modify, date
  change, guest removal or acceptance re-price lowers a booking paid outside
  Stripe (internet banking, cash, `INV-PAY-160`'s card) and the reduction goes
  back as money, the edit raises a `ManualRefundTask` under its locks,
  no provider call. `raiseEditRefundHandBackIfOwed` is the
  one writer and
  `editRefundGoesBackByHand` the one test. A guest add raises none.
  - **One task per edit**: occurrence key
    `edit-refund-hand-back:<BookingModification id>`, unique,
    `ON CONFLICT DO NOTHING`: replays neither duplicate it nor abort the
    edit.
  - **Kind `CANCELLED_BOOKING_HAND_BACK`, marked by that key**, reused for
    older versions' hand-back readers.
    `isEditRefundHandBackTask` and `NOT_NON_CANCELLATION_HAND_BACK_WHERE`
    (`manual-refund-task-settlement-rules.ts`) are the one spelling; kind-based
    cancellation hand-back readers spread the exclusion (`edit-refund-hand-back-readers-census.test.ts`).
  - **The amount is the edit's refund, fixed at raise.** Completing writes
    the refund allocation, bank-refund ledger line and `REFUNDED` event
    marked `edit_refund_hand_back_completed`, never read as a cancellation's.
    It queues NO Xero document: the edit's credit note stands.
  - **Promised cash is not refundable twice.** Until it closes, later edits,
    acceptances and paid cancels size refunds off captured cash less open
    tasks, `INV-PAY-118`'s too (`refundableCashNetOfOpenHandBacks`), and `INV-PAY-196`'s hold; edits
    (ALP-1035) and paid cancels (ALP-1048) less card refunds owed, or reserved
    without a row (`cardPlanHeldBackCents`, ALP-1054), an organiser-card joiner's
    only the superseded hold-back. By-hand reviews, reopened edits and
    `bank-refund-void:` hand-backs are refused past `editHandBackCashCeiling`
    under the Payment row (ALP-1004; cancelled: `INV-PAY-118`'s).
    Completing one, or approving an appeal, takes `lock(1)`. Once cancelled
    it is only paid (`INV-PAY-175`): the cancel counted it, unless dismissed
    after it (#5197, `INV-ADDPAY-042`).
  - **The member is told the club WILL refund by bank transfer**, never that a
    refund "has been processed" (`bookingModifiedRefundSentence`).
  - **Owed, not kept** (#3372): Net Collected subtracts an open one;
    "Refunds owed" counts it until paid (`openTaskOwedCents`).

## INV-PAY-118

- **An approved refund appeal's non-card part raises ONE officer refund task**
  (#3827; owner decision D-3813-7, #3492). Approval plans the Stripe refund
  in one `lock(1)` transaction; on internet banking, its shortfall
  raises a `ManualRefundTask`
  (`raiseRefundRequestHandBack`), netted under that lock. A short card plan
  is logged drift, never a task. Unraisable tasks refuse approval.
  - Unique `refund-request-hand-back:<RefundRequest id>`, `ON CONFLICT DO NOTHING`.
  - As for edits: `isNonCancellationHandBackTask`, `NOT_NON_CANCELLATION_HAND_BACK_WHERE`.
    Completion records the refund (`INV-ADDPAY-021`), bank-refund ledger line
    and `REFUNDED` event `refund_request_hand_back_completed`, outside the narrative's settlement.
  - **Its Xero note is queued on payout, one live note per request**
    (D-3813-8; voided, `INV-ADDPAY-042`): the approval notes the
    card part; completion atomically queues the request's note for the amount
    paid (`enqueueXeroRefundRequestCreditNoteOperation`), keyed by request,
    linked as `REFUND_REQUEST_CREDIT_NOTE`, outside
    `INV-ADDPAY-020`'s one note and refund-note coverage (#4265).
  - **An appeal's ceiling nets everything handed back**
    (`refundAppealHandedBackParts`; screens `refundAppealCeilingParts`): every
    OPEN hand-back, any kind, late-cash credit, owed card
    refunds (`openCardRefundOwedCents`, #4124; an appeal's from its claim's
    commit, ALP-921; each door's refund marked to its own row, ALP-1012) bar
    what `INV-PAY-150` holds (ALP-1036), under `lock(1)` and the Payment row.
    None moves `refundedAmountCents`. `INV-PAY-117`'s edit cap shares only the card part
    (ALP-1004; edit sizing nets the hold-back, `INV-PAY-150`). Edits and
    cancels exclude the cancellation's task, whose reopen, and a cancelled
    edit's (ALP-1062), it caps (less `#4872`'s hold-back).
  - **Dismissal asks why** (`INV-PAY-175`); declining withdraws its
    concession (#5740).
  - **Refunded** (`readApprovedAppealOutcomes`): members, too
    (`readMemberAppealOutcomes`). One shared cap per payment, newest first.
    Follow failures, carries. Exclude parts no record shows refunded,
    closed rows' too (limits: `backingOfCardRefundRows`), and a void's.
  - **A cash-settled payment is refused** (not `INV-PAY-196`'s): a dismissed
    hand-back reads refundable, so appeals could re-promise it.
  - **Its card plan skips cash open card refunds owe, plan-less too**
    (ALP-1024; `INV-PAY-150`).
  - **The member is told the club WILL refund by bank transfer**
    (`refundRequestApprovedRefundSentence`).

## INV-PAY-137

**Related: `INV-PAY-117`, `INV-PAY-118`** (the tasks it completes) and
**`INV-PAY-124`** (the organiser's own Internet Banking hand-back).

- **A refund on a joiner the organiser paid for by Internet Banking goes back
  to the organiser, onto the child's mirror** (#3949; owner decisions, 15-22 Oct
  2026), on the card tier, never as the joiner's credit: an edit's reduction
  (`returnsToOrganiser`, `paidByOrganiser`), an approved appeal, a
  refund-direction review, and the joiner's own cancel
  (`cancelRefundDisposition`, shared with its preview), each by a hand-back.
  `paidByOrganiserInternetBanking` is the one test. The mirror has no
  `PaymentTransaction`, so `applyLocalRefundAllocation` cannot carry it.
  - **Completing it** (`group-settlement-mirror-hand-back.ts`) takes `lock(1)`,
    then the `Payment` row; caps at the payment's remainder less every OTHER
    open edit or appeal hand-back (`INV-PAY-117`, `INV-PAY-118` net a
    cancellation's); raises `refundedAmountCents`, posts `BANK_REFUND` and
    `REFUNDED`. The `GroupBookingSettlement` is untouched. A payment a
    transaction backs keeps the ledger route.
    Journal: `INV-MONEY-058`.
  - **Not while the organiser's group cancel is part-way through**
    (`groupCancelInProgress`): no hand-back is completed or raised, and no
    edit, guest-add included, changes the price or charges a change
    fee; the quote shows that.
  - **No Xero note yet** (#4292): admins credit the group's invoice by hand.
  - **The mirror is capture evidence** (`paymentShowsCaptureEvidence`, Net
    Collected's included): never read as unpaid or flipped FAILED.
  - **Refused:** a review on a cancelled child, and a charge-direction review
    on any, each in its own words. Dismissal and reopening answers, cash
    caps included, name the organiser.
  - **The group cancel's plan and replay** subtract every paid-back mirror
    write (`mirrorPlanShareWritten`), and plan nothing for an unclaimed child.
  - **The task's reason, dialog and alert, and the member's emails, name the
    organiser.**
- Proven by `group-settlement-mirror-hand-back.test.ts`,
  `manual-refund-task.test.ts`, `manual-refund-task-reopen.test.ts`,
  `organiser-child-refund-edit.test.ts`, `group-cancel.test.ts`,
  `booking-ledger-projection-census-group.test.ts`, `booking-cancel.test.ts`,
  `organiser-by-hand-tiers.test.ts`, `cancel-refund-method.test.ts`,
  `member-guest-consent-service.test.ts` and
  `ib-group-child-hand-back.realdb.test.ts`.

## INV-PAY-120

- **A price reduction is first set against the member's unpaid card ask**
  (#3954), at every card-paid or credit-paid reduction door: cancelled when covered, else re-issued smaller; only
  the rest is refunded, credited or given back by `INV-MOD-011`'s tier, and the
  offset is untiered. Each door reads the ask once
  (`readReductionAgainstUnpaidAsk`).
- **Retired in the edit's transaction** (`retireUnpaidAskChain`): waiting
  recoveries closed first, then unpaid rows FAILED and `withdrawnAt` behind an
  unpaid fence; cancellations queued; parked invoices CANCELLED. A capture or
  deadlock between rolls the edit back (409); one after commit is
  refunded in full, announced once (#4690). It writes the re-issue's recovery
  and billed-offset note.
  An orphaned Stripe intent is cancelled best-effort once no row,
  recovery or live claim owns it (#4052, #4631, #4652, #4676). The
  runner's close is claim-fenced (#4675). One uncancellable is logged.
- **A declined card stays live** (#4052).
- **Asks awaiting a failed mint's retry** count, sized as the replay would
  (none if one's frozen). Only its own row settles one, bar a frozen one's
  replay (#4015). Replays await 3DS for an hour (#4755). A claim under two
  minutes refuses the edit; older ones close. A later increase folds a waiting
  re-issue or increase retry into its own ask (#4744), recorded for replay;
  that retry's deferred invoice follows the new ask (`INV-PAY-140`).
  Both re-issue minters send one request (`planReissuedAskMint`).
- **Only the member's price asks.** An officer's review charge is never set
  against. Financial-review settled refunds stay as the officer decided; the
  ledger census reports bookings whose member pays the ask.
- **Xero** (`splitUnpaidAskOffsetForXero`). The smaller ask gets its own
  supplementary invoice for what the retired asks' invoices left after the
  offset. The remaining offset, where evidence establishes primary billing
  (`unpaidAskBillingEvidence`), takes a scoped invoice-correction
  note, raised after the edit's own note; otherwise the repair pass reports it
  for a person.

## INV-PAY-121

- **A card refund not yet paid is owed until Stripe pays it or the treasurer
  closes it as paid another way** (#3372, owner 7 Oct 2026: "count in both",
  then "Count + add close action"). An unclosed card refund recovery row counts
  in "Refunds owed" and comes off Net Collected at its unsent plan slices, dead
  ones included (`openCardRefundOwedCents`).
  - **A recorded refund fills a slice only if it is that slice's own**: on the
    slice's transaction, exactly its amount (exceptions: INV-PAY-190),
    inside the row's window - recorded after it was raised and, for a closed row, not after its `succeededAt` -
    and not taken by a later row. A refund recorded before a row was raised is
    never its own: a writer raising one after a partial send carries only the
    remainder (an edit's), and a pre-persisted door marks a slice made with
    its refund (an appeal's too, via `PartialRefundError`). A superseded intent's row takes any later refund on
    its transaction. A group settlement row (pre-#3653) is never owed on its
    anchor payment.
  - **A tie has one order** (#4284): rows raised, or refunds recorded, at the
    same instant are taken by `id` and by `stripeRefundId`, never in the order
    PostgreSQL returns them (`compareCardRefundOperations`,
    `compareRecordedCardRefunds` in `card-refund-tie-order.ts`; their reads ask
    for the same order). Limit: the same every read, not "the
    one written first", since a cuid is not an insertion order (#4129); exact
    answers are INV-PAY-176.
  - **"Refunds owed" is Net Collected's own per-payment figure**
    (`refundsOwedOfCashParts`), so the two agree for every payment. Two parts
    have no booking figure to agree with: a hand-back on a payment that shows
    no capture counts at its amount, and the unsent remainder of the pre-#3653
    group settlement refunds counts as one club-wide amount (owner, 8 Oct 2026:
    "Separate club-wide line"; `legacyGroupSettlementRefundOwedCents`).

## INV-PAY-122

- **"Paid another way" records the close as a hand-back and ends the
  refund** (#3372, owner 7 Oct 2026). `closeCardRefundPaidAnotherWay`
  (finance:edit) takes `lock(1)`, then the payment row, refuses (409) a
  moved owed figure, and claims a dead row to
  `SUCCEEDED`, status-guarded; records the amount on unsent slices'
  charges (`applyLocalRefundAllocation`), writes a COMPLETED
  hand-back task under `card-refund-paid-another-way:<row>`, its `BANK_REFUND`
  line (`INV-MONEY-035`) and R14, and audits under `payment`. No Stripe call.
  - **Full or part, chosen** (8 Oct): "full" is what is owed,
    "partial" less, above nil; else 400.
  - **Its rest, chosen** (#4516, 2 Nov), no default; else 400. "Club keeps
    it": owed nowhere; reviews net the full raised amount; the journal keeps
    it. "Still owed": the task records the paid part; a dead row
    (`card_refund_still_owed_<task>`) owes the rest.
  - **Xero** (8 Oct): with no card-note cover, a bank-transfer note keyed on
    the task, sized by it less its notes, dated the close's day, where an
    invoice exists; else none (`:no-xero-note`). Covered: `INV-PAY-151`.
    A late capture's note names its receipt by invoice, never intent;
    an invoice recording it whole is one (`INV-PAY-144`).
    None in Xero: queue it as a keep would, requeue one unsent, or await
    one in flight; then note once under the approval row
    (`:note-after-receipt`). Cash evidence counts it once noted.
  - A superseded intent's row closes whole, only while its charge holds exactly
    that. Group organiser rows: `INV-PAY-153`.
  - **Refused** (#4492, `paidAnotherWayRefusal`, list and close; 409, no writes,
    stays listed): a failed-later sibling, unless closed
    beside a row its payment can't send (`stoppedOnlyToAsk`, `toldToPayByBank`); a plan-less superseded row until its
    sizing refund is card-paid; a dead failed-later row a superseded send
    over-filled, or its unreadable charge.
  - A refund inside a closed row's window, recorded later, lists as paid
    twice; an audited task note resolves it, moving no money (9 Oct).

## INV-PAY-070

_Legacy: settles tasks raised before #4317._

- **The Xero leg bills the TOTAL, on ONE invoice per edit, enforced rather than
  assumed** (#3170). A share arriving while this edit's supplementary invoice
  operation is still PENDING or WAITING_PAYMENT RAISES that operation's amount
  rather than queueing a second invoice. The enqueue decides link-check →
  queued-check → write inside ONE transaction (its own, or an invoice-route
  review charge's completion, #3947) holding
  `pg_advisory_xact_lock(hashtext("xero-supplementary-invoice"),
  hashtext(<anchor>))`, and finds an outstanding invoice by ANCHOR, not the
  amount-derived correlation key: the link exists only once the FIRST invoice
  does.
- **A restate that WRITES is a restate that goes out.**
  `processQueuedXeroOutboxOperations` re-reads `requestPayload` after its claim
  commits; RUNNING is outside the restatable set, so a restate either lands and
  is sent or matches nothing and reports zero, with no third outcome; it names
  each settled share as a line (`INV-MOD-058`).
- **What the accounting leg does NOT guarantee.** A restate can arrive too
  late to land AT ALL — once the worker has claimed the operation it is
  RUNNING, and once the invoice has been sent the anchor carries an active
  `SUPPLEMENTARY_INVOICE` link. The enqueue then refuses a second
  invoice behind the first and RECORDS the shortfall:
  `outcome: "short-sent"` when the invoice exists, `"short-in-flight"` when the
  worker has merely claimed the row. What happens next is `INV-PAY-063`.
- A superseded change's waiting invoice is no longer orphaned (#3371's gap):
  it follows the money, `INV-PAY-140`.

## INV-PAY-063

_Legacy: settles tasks raised before #4317._

- **A recorded shortfall is BILLED, ON A SECOND SEPARATE INVOICE — not collected
  by hand** (#3193, owner decision 31 Aug 2026). **No invoice already in a
  member's hands is altered or voided.** This NARROWS "one booking edit, one ask"
  (`INV-PAY-062`) without overturning it: while the change's invoice is still in
  the queue a later share RAISES it and the member is asked once; only once the
  invoice has been SENT does the difference become its own ask. The cost — two
  requests for one change — was accepted.
- **ONLY A SENT INVOICE, OR ONE AN OFFICER MARKED (`INV-PAY-183`), BUYS A SECOND
  ASK.** `short-sent` is durable evidence: an
  active `SUPPLEMENTARY_INVOICE` link means an invoice exists and what it bills
  can never change. `short-in-flight` is NOT evidence: a claimed row can return
  to PENDING un-attempted (by exactly one route, a process-global Xero cooldown
  refusal), the NEXT settlement then raises that row to the COMBINED total, and
  the change-anchored restate cannot see a second ask anchored elsewhere. So
  `short-in-flight` raises nothing and takes the recorded-shortfall path.
- **It bills the SHARE, never the total.** `short-sent` is reached only after a
  restate found nothing restatable and nothing already covering, so the settled
  share is provably absent from the invoice that went out. The app bills a share
  at most once; beside a mark it may be recorded instead (`INV-PAY-183`).
- **It is anchored and idempotent like the first, through the SAME locked
  decision.** `enqueueXeroSecondSupplementaryInvoiceOperation` is a NAMED path
  over `enqueueXeroSupplementaryInvoiceOperation`, anchored to the
  `ManualRefundTask` whose share it bills: one invoice per share, safe to run
  twice, and invisible to every read that decides whether the booking change
  already has an invoice going out. It attaches to no PaymentIntent and is
  queued PENDING rather than WAITING_PAYMENT. Both endings are recorded:
  `INV-PAY-071`.

## INV-PAY-071

_Legacy: settles tasks raised before #4317._

- **Both endings of a shortfall are recorded, with opposite instructions**
  (#3193). A raised second ask writes
  `booking.editFinancialReview.chargeShareReinvoiced` (`payment`, `info`,
  `success`), because a member about to receive two invoices for one change will
  ask why. `booking.editFinancialReview.chargeShareUncollected` fires only when
  the second invoice was NOT raised, and its prose says why: `failed` means raise
  one by hand for the difference only; `withheld` means the change's own invoice
  had not gone out yet, so check this booking against Xero before billing
  anything; `unavailable` means the difference cannot be worked out
  automatically, so do NOT raise one and run the booking-vs-Xero repair instead
  (the recovery replay is the one caller there — it holds the edit's combined
  total and no single share); `nothing-to-bill` means no positive difference;
  `officer-marked` means an officer marked an earlier part (ALP-1225), so look in
  Xero for what was billed by hand before raising anything.
- A share billed beside a marked part writes `chargeShareReinvoiced` with
  `officerMarked`.
- **The booking-vs-Xero repair tool reads the expected supplementary-invoice
  total from the settled review shares** rather than from the
  `BookingModification` row, which a parked edit left at zero (#3187) — so a
  missing invoice is queued for the settled total and one that went out short is
  reported as `XERO_AMOUNT_MISMATCH` for a person to correct. Since #3193 it is
  the instrument for the `withheld` case that #3193 deliberately does NOT bill:
  a share withheld while the change's invoice was in flight.

## INV-PAY-064

- **A durable retry closes the debt only when the ask EXISTS afterwards.** The
  recovery replay re-derives the total through the same sync the inline
  completion uses, which reports which of four things happened (`nothing-owed`,
  `raised`, `already-paid`, `not-raised`); on `not-raised` the replay leaves its
  operation open so the existing back-off, retry and admin-alert machinery
  carries the debt, because the mint SWALLOWS a provider failure by design and
  the re-enqueued row's upsert does not reset `status`.
- **A recovered ask raises the accounting invoice the inline attempt deferred**
  (#3181). The inline settlement SKIPS the supplementary invoice while an
  additional Stripe payment is required and no intent exists yet; the replay
  completes the deferral by re-entering the same settlement dispatcher with the
  intent set, on BOTH forks (an ordinary edit bills the `BookingModification`'s
  signed components, a review charge bills the combined total). It queues no
  second invoice because the anchor-scoped, advisory-locked decision is the only
  one. A failed queue is not retried: the replay has written this edit's
  `ADDITIONAL` row, and a retry would read it as a supersession, so every
  later `await` is bound and the signed components are read BEFORE the mint.
  The repair offers `QUEUE_SUPPLEMENTARY_INVOICE` from those components, and a
  Stripe payment only when that edit's card request was captured or waits
  (#4413).
- **The replay bills the EDIT's answer to "was there an invoice to supplement",
  never the answer that is true when the cron arrives** (#3181). A primary
  invoice minted after the edit already bills the edit itself, so the edit-time
  value is frozen on the recovery row
  (`PaymentRecoveryOperation.hadIssuedXeroInvoice`) and read back; NULL means
  "not recorded" and raises nothing, because a missing invoice is surfaced by the
  repair pass and a duplicate one by nobody. The repair pass's own answer, and
  the records a replay leaves, are `INV-PAY-072`.

## INV-PAY-072

- **The booking-vs-Xero repair pass asks the same question from the operation
  history** (#3199), for historical bookings with no `hadIssuedXeroInvoice`: the
  primary invoice counts as raised before an edit only when a SUCCEEDED or
  PARTIAL `INVOICE`/`CREATE` operation carrying that invoice's `xeroObjectId`
  has an EARLIEST `completedAt` strictly before `BookingModification.createdAt`;
  anything else is `unknown`, and reports at `manual_review` with no action rather than billing; `--apply` skips it and nothing is dropped silently. The check engages on an edit whose modification row nets positive OR that added a guest, never on the expected ask (`resolvePrimaryInvoiceEditTiming` in
  `xero-booking-repair-analysis.ts`, pinned by `xero-booking-repair.test.ts`).
- **A replay raises no invoice against an ask that was already paid** (#3181):
  its webhook cannot fire again, so a WAITING_PAYMENT invoice would never be
  released and would read as `BLOCKED_BY_XERO_OPERATION` instead of the critical
  one-click `MISSING_SUPPLEMENTARY_INVOICE`.
- **The review fork's failure to raise leaves its own durable record** (#3181):
  `booking.editFinancialReview.chargeShareUncollected` on the `xero-invoice` leg
  with cause `ask-not-raised`, distinct from `ask-closed` (an invoice exists and
  bills too little) and `ask-owed-unknown` (a recovery row predating
  `hadIssuedXeroInvoice`, which names the repair pass and says not to raise one
  by hand, because the primary invoice may already bill the charge).
- **Every path that settles a share without producing a request leaves a durable
  trace** — an audit row with a `leg` of `payment-request` or `xero-invoice`,
  never only a `logger.warn`. Since #3193 the `xero-invoice` leg reaches that row
  only when the second invoice could not be raised; when it was raised the trace
  is `chargeShareReinvoiced`, so "no row" never has to be read as "probably fine".

## INV-PAY-065

_Legacy: settles tasks raised before #4317._

- **The card route is capped before it claims, and keyed to the TASK.** The cap
  is measured off the booking's captured `PaymentTransaction` rows, not off
  `Payment.source`. Both the cap and the frozen
  per-transaction allocation are answered before the claim, because
  `refundPaymentTransactions` refuses after the commit, where a refusal would
  leave a permanently COMPLETED task with nothing moved. The Stripe idempotency
  key prefix and the recovery operation are keyed to the TASK rather than the
  `BookingModification`: one edit can raise TWO review tasks, so a
  modification-scoped key would let two same-amount refunds share one Stripe key
  and let two tasks upsert one recovery row.
- **The refund debt is persisted inside the completion transaction, before any
  provider call**. This path holds no
  advisory lock, so its claim commits before Stripe is called; the cron replays
  the frozen slices under the stored task-scoped prefix, Stripe answers a repeat
  with the original refund, and the ledger dedupes on refund id.
- **`applyLocalRefundAllocation` compare-and-sets** on the `refundedAmountCents`
  it read (#3032), so two writers on one row cannot OVERSTATE the headroom; a
  review completion allocates against a LIVE booking with no lock. It retries
  against the fresh total and refuses only when the headroom is gone;
  the completion turns that into a 409, rolled back, its task still OPEN.
- **The settlement anchor is the ORIGINAL edit's `BookingModification`** (owner
  decision D-3032-1), carried on `reviewContext.bookingModificationId` and
  NOT part of the occurrence identity. `MemberCredit.sourceBookingModificationId`
  is unique, so an anchor that already carries a credit is refused with a typed
  409 — ANY pre-existing credit, including one whose amount matches, because a
  matching amount is indistinguishable from a coincidence. The refusal tells the
  operator to settle the amount another way and dismiss with a note, an honest
  terminal state under the DISMISSED definition.

## INV-PAY-066

- **No edit is gated on an open review** (#4344 wave C2). #3032's
  pending-review fence refused a money-affecting edit while a review on the
  booking was OPEN, at all four money-affecting doors. Wave C2 removed the fence
  and its 409. That rests on no review being OPEN: #4343's clean-up settles
  them, and the owner confirms its census reads zero before the release serves.
- **Three database constraints, because prose is not enforcement** (migration
  `20260903010000`). An `EDIT_FINANCIAL_REVIEW` row must carry its
  `occurrenceKey` (`ManualRefundTask_edit_review_occurrence_key_present`) —
  PostgreSQL exempts NULL from a unique index. Every OTHER kind must carry an
  amount (`ManualRefundTask_non_edit_review_amount_present`). A non-null
  `raisedAmountCents` requires a non-null `amountCents`
  (`ManualRefundTask_raised_amount_requires_amount`). That `raisedAmountCents` is
  never amended is a property of an UPDATE and is NOT enforced by the database;
  it holds because the column has one writer and every completion audits the
  previous and raised figures.
- **An OPEN review can block reversal of a manual settlement**, accepted as
  correct (owner decision D-3032-2). It falls out of `INV-PAY-045`. MEASURED
  SCOPE: that guard reads `{ paymentId, status: OPEN }`, so it is scoped to the
  PAYMENT, not the booking — a review raised against a captured payment blocks a
  reversal of that payment's manual settlement; the ordinary credit-only review
  (`paymentId` NULL) blocks nothing.
- **What #3030 enforces versus what #3032 wired.** #3030 shipped the state, the
  single occurrence-key mint, the raise, the DB constraints and the audited
  completion; #3032 the settlement routing, the anchor, the Xero leg and the
  fence. Since #4317 no edit raises a review (`INV-MOD-041`).

## INV-PAY-052

- **A replacement SetupIntent retires the previous card, and a retired card is
  never re-adopted from a stale SetupIntent** (#3266, epic #3270). A PENDING
  booking with non-member guests is charged later from the card its
  `Payment.stripePaymentMethodId` names, by the cron and by both admin charge
  routes, and none of them asks Stripe first. So the row's card column must
  mean "a card that may be charged", and these rules keep it meaning that:

- The rest of this rule, in order: minting and the succeeded-SetupIntent proxy
  `INV-PAY-073`; the card-stamp guard and the cancel path `INV-PAY-074`; the
  member-facing form and this rule's own test pins `INV-PAY-075`.

## INV-PAY-073

_Split from `INV-PAY-052` (#3266, epic #3270)._

- **Minting a replacement clears the card.** When `create-setup-intent` mints
  a new SetupIntent for a row that already has one, its upsert sets
  `stripePaymentMethodId` to NULL alongside the new intent id. Only
  `markBookingSetupIntentSucceeded` — the `setup_intent.succeeded` webhook, or
  the route's own re-adopt arm — puts a card back, and it puts back the card
  that intent saved. This is the same convention `booking-modify-settlement.ts`
  follows when it invalidates a card; the one deliberate exception
  (`booking-credit-election.ts` keeping a settled split parent's card for the
  child's deferred charge) is a settled row this route never reaches.

- **A succeeded SetupIntent is not, by itself, proof of a chargeable card, and
  the route and the webhook apply ONE rule.** `classifySucceededSetupIntentCard`
  (`setup-intent-card.ts`) is the single verdict that both
  `create-setup-intent`'s `alreadySaved` arm and the `setup_intent.succeeded`
  handler call, so the two cannot drift (`INV-SSOT-001`). Its only fast path
  is a row that ALREADY carries this intent's own card. A row carrying no card,
  or a different card, is answered by the PROVIDER (`setupIntentCardStillAttached`):
  the intent's payment method is adopted only if Stripe still reports it
  attached to the customer the row charges with. A row
  carrying a DIFFERENT card is not evidence about this one either: the intent's
  card may be exactly the one a charge path retired. Detached, attached to
  someone else, or `resource_missing` means the card is gone: the route mints
  a fresh SetupIntent under the chained idempotency key, and the webhook writes
  nothing. Any OTHER Stripe failure is not a verdict — the route fails (500)
  rather than guess, and the webhook rethrows so its processed-event claim is
  released and Stripe retries — because re-adopting risks charging a dead card
  and minting afresh would strip a live one.

## INV-PAY-074

_Split from `INV-PAY-052` (#3266, epic #3270)._

- **The card stamp is guarded on the row still naming the intent.** Stripe
  redelivers a failed `setup_intent.succeeded` for up to three days, and the
  processed-event dedupe knows only events already handled, so an event can
  arrive for the FIRST time after the member has re-saved onto a replacement
  intent. `handleSetupIntentSucceeded` reads the row first and does nothing
  when its `stripeSetupIntentId` is not this intent; `markBookingSetupIntentSucceeded`
  re-checks under the write — an `updateMany` keyed on `bookingId` AND
  `stripeSetupIntentId` — writes only the card column, and never writes the
  intent id: `create-setup-intent`'s upsert is the only writer of
  `stripeSetupIntentId`. A stamp that matches no row is a logged no-op
  (`stamped: false`). The route's re-adopt arm satisfies the guard by
  construction, because it stamps the intent's own card onto the row that
  named that intent.

- **`setup_intent.canceled` leaves the row alone.** The handler used to null
  `stripeSetupIntentId`. The next mint then fell back to
  `seti_<bookingId>_initial` — the ORIGINAL intent's idempotency key — which
  inside Stripe's 24-hour window replays the original creation, handing the
  member the canceled intent as if it were new. The row keeps the canceled id:
  the route reads the intent's live status, mints afresh when it is canceled,
  and chains the new key from that id. The card column is untouched too — a
  cancel says nothing about the card on file. A cancelled BOOKING clears its own
  intent id inside its locked claim (`booking-cancel.ts`), so nothing relied on
  the webhook to do it.

## INV-PAY-075

_Split from `INV-PAY-052` (#3266, epic #3270)._

- **The member can always get back to the form, and the form shows exactly
  when the cron would find nothing to charge.** The booking page's "Save
  Payment Method" card keys on `savedPaymentMethodForBooking` (`INV-PAY-053`:
  own row, then split parent's, each needing customer, card AND SetupIntent)
  returning `null` — one named const the admin button's will-charge wording
  also reads — not on "no SetupIntent yet" and not on the card column alone.
  So an abandoned replacement, a retired card, and a legacy split child
  carrying a copied card that was never saved through a SetupIntent all show
  the form again rather than a dead end, while a child whose parent holds a
  reusable card is not asked for one the cron will not need. Pinned by
  `saved-card-provenance-contract.test.ts`.

- Pinned by `payment-intent-routes.test.ts` (cases (a)-(g) and (b2)),
  `setup-intent-card.test.ts`, `payment-reconciliation.test.ts`
  (`markBookingSetupIntentSucceeded`), `stripe-webhook-alerts.test.ts`
  ("SetupIntent webhooks") and `saved-card-provenance-contract.test.ts`.

## INV-PAY-053

- **A saved card is charged off-session only with SetupIntent provenance, and
  that is decided in one place** (#3269, epic #3270). A `Payment` row that
  carries a `stripePaymentMethodId` is not, by itself, a card this application
  may charge again. Two writers stamp that column: `markBookingSetupIntentSucceeded`
  (the `setup_intent.succeeded` webhook and the setup-intent route's already-saved
  arm) writes the payment method together with `stripeSetupIntentId`, and a
  SetupIntent is the only path that attaches a card to the customer for reuse —
  nothing sets `setup_future_usage` on the Payment Element. `markBookingPaymentSucceeded`
  writes the payment method a one-off PaymentIntent used, which Stripe refuses to
  charge a second time. So the question "may this booking's saved card be charged
  off-session?" is answered by `savedPaymentMethodForBooking` in
  `src/lib/saved-payment-method.ts` and nowhere else: a row offers a card only
  when `stripeCustomerId`, `stripePaymentMethodId` AND `stripeSetupIntentId` are
  all set on that same row, the booking's own row is asked first and its split
  parent's (#738) second, and the answer says which row supplied the card. Every
  reader of that question — the settlement cron, the admin
  confirm-pending-guests route (which loads the parent's payment row so a child
  can still be confirmed on the parent's genuinely saved card), the member
  booking page (its "Save Payment Method" form and the admin button's "will
  charge" wording, from one const), `charge-saved-method` (own row only: it
  records the capture on the row it read and creates none) and the payment-link
  `not_payable` gate — imports it. A parent that paid its own place by one-off
  card checkout therefore leaves the child with NO card, and the child takes the
  same payment-link path as a child of an Internet-Banking parent
  (`INV-CAP-005`), instead of a charge that cannot succeed.

- The rest of this rule: the write-time guard `INV-PAY-076`; what the SetupIntent proxy does not prove `INV-PAY-077`.

## INV-PAY-076

_Split from `INV-PAY-053` (#3269, epic #3270)._

- **No charge CLAIM writes the card column.** The claim's upsert
  (`savedPaymentMethodRowStamp`, spread by the settlement cron and the admin
  confirm-pending-guests route) writes the `stripeCustomerId` the booking is
  charged under and nothing else, whichever row supplied the card. Not the
  parent's payment method: copying it is what turned a one-off checkout
  artefact into a "saved card" the admin button and both charge routes then
  trusted — in production the parent and child rows carried the identical
  payment method. And not the booking's own payment method either, even
  though writing it back looks like a no-op: the claim races the setup-intent
  route's replacement mint, which clears the payment method beside a fresh
  `stripeSetupIntentId`, and a write-back of the value the claim read would
  leave the old card next to the new id — a card mid-replacement that passes
  this very check. A claim that writes only the customer can resurrect nothing.

- **A captured charge records the card that paid, as on every paid row, and
  that copy never reads as reusable.** The claim is not the only writer. After
  a charge attempt, `upsertPaymentIntentTransaction` →
  `reconcilePaymentAggregates` mirrors the latest primary attempt's payment
  method onto the row whether it succeeded, failed or is still pending, and
  `markBookingPaymentSucceeded` writes the payment method that paid. So a PAID
  child charged on its parent's card carries that card, and a PENDING child
  whose borrowed charge failed or is pending carries it too — both without a
  `stripeSetupIntentId`, so `reusableSavedPaymentMethodOnRow` offers neither
  for a second charge. The predicate is what makes the copy harmless, not the
  absence of the copy. A legacy row of the laundered shape — customer and
  payment method, no `stripeSetupIntentId` — reads as "no card" for the same
  reason, which repairs it without a migration.

## INV-PAY-077

_Split from `INV-PAY-053` (#3269, epic #3270)._

- **What the proxy does not prove, stated so nobody widens it by accident.**
  On a legacy row, `stripeSetupIntentId` does not prove the payment method
  beside it is the SetupIntent's card: before `INV-PAY-054`'s derivation rule
  a later Payment Element capture on a row still carrying an old SetupIntent
  id overwrote the payment method with a one-off one, which passed this
  check. Since that rule the only writers of the card column are the guarded
  SetupIntent stamp, the ledger reconcile — which leaves a row carrying a
  SetupIntent alone — and the null-writers, so a row carrying a SetupIntent
  written after it shipped holds that intent's card or nothing and the proxy
  is exact for it; the hazard survives only in rows the old reconcile wrote,
  and #3268's terminal handling of a Stripe refusal is the backstop there.
  Nor does it prove the SetupIntent succeeded: the
  setup-intent route stamps a freshly minted id, and a row holding a stale
  payment method beside a replacement id is #3266's repair. The rule here is
  the gate, not the whole defence.

## INV-PAY-054

**Related: `INV-PAY-027`, `INV-PAY-030`, `INV-INT-001`, `INV-INT-003`.**

- **An unusable saved card is terminal for automation: retired at the provider,
  cleared from every row carrying it, escalated once** (#3268, epic #3270). When
  the confirm-pending cron's off-session charge THROWS, the error is classified
  before anything is retried (`src/lib/saved-card-charge-failure.ts`). Three
  shapes are terminal — Stripe rejecting the payment method itself
  (`invalid_request_error` naming the pm by `param`, by a `payment_method_*` /
  `resource_missing` code, or, as a commented last resort, by the documented
  incident wording); a `card_error` whose code or `decline_code` Stripe documents
  as "do not retry", including `authentication_required`, which no off-session
  retry can satisfy, and `advice_code: do_not_try_again`, Stripe's own
  do-not-retry signal; and a soft decline still declining once the charge is two
  days past due (the second ~2-day window from the moment it first became due).
  Everything else —
  a soft decline inside that window, an `api_error`, a rate limit, an
  idempotency error, a plain `Error` — keeps the pre-#3268 release-alert-retry
  behaviour, so the classifier can only narrow the retry loop, never widen it.

- The rest of this rule: the detach-and-clear mechanics `INV-PAY-078`; what the ledger derivation leaves alone `INV-PAY-079`; the single escalation `INV-PAY-080`.

## INV-PAY-078

_Split from `INV-PAY-054` (#3268, epic #3270); its lead bullet continues in
`INV-PAY-079`._

- **Terminal means the card leaves every row, not just this booking's.** The
  capacity claim is released first, exactly as before. Then the pm is detached
  at Stripe — a plain provider call outside any transaction (`INV-INT-003`)
  that GATES the clears: a detach Stripe refuses with `invalid_request_error`
  (already detached, never attached, no longer exists) is swallowed because the
  pm is unusable either way, but any other detach failure — an `api_error`, a
  rate limit, a connection error — is rethrown before a single row is written
  and the run falls back to the ordinary retry alert, so **a cleared card is
  always a detached card** and the setup-intent route can never find it still
  attached and re-adopt it. Then it is cleared from every
  `Payment.stripePaymentMethodId` equal to it — the child's row AND the parent
  row a split child borrowed it from, which is what stops the next run
  re-borrowing it — and nulled on every `PaymentTransaction.paymentMethodId`
  equal to it. The ledger clear is hygiene, not a charge-loop guard. Under
  the derivation rule below a split child's `Payment` row (no
  `stripeSetupIntentId` — its pm was borrowed, not saved) would have a stale
  PROCESSING or `legacy_primary_backfill` ledger row's retired pm copied back
  onto it by the next reconcile, but that copy is refused for charging by
  `reusableSavedPaymentMethodOnRow` (`INV-PAY-053`), and the parent row it
  borrowed from always carries a SetupIntent, so the derivation never touches
  the parent's card column and no later parent reconcile can restore the card
  for the child to re-borrow.

## INV-PAY-079

_Split from `INV-PAY-054` (#3268, epic #3270); continuing `INV-PAY-078`'s
"Terminal means the card leaves every row" bullet._

- The ledger rows are nulled anyway so that no row
  anywhere names a retired card — a `paymentMethodId` on a captured row is
  informational (the reconcile derivation is its only production reader;
  refunds and recovery key on the intent id, never on the pm). That costs
  provenance — a captured historical row no longer records which card paid —
  and is accepted.
  `stripeSetupIntentId` and `stripeCustomerId` are left in place: the
  setup-intent route's idempotency chain depends on the previous id staying
  put (#3266), and provider-side detachment is what makes "may not be
  re-adopted anywhere" true.

- **The ledger never moves a saved card.** `reconcilePaymentAggregates` derives
  `Payment.stripePaymentMethodId` from the latest PRIMARY ledger row only
  within this rule: when the latest PRIMARY is a Stripe row and the `Payment`
  carries a `stripeSetupIntentId`, the column is left exactly as it is — the
  SetupIntent writers (the setup-intent route, the `setup_intent.succeeded`
  webhook) and this retire path own it, and a ledger row says nothing about
  which card is CURRENTLY saved; when the `Payment` carries no SetupIntent the
  ledger row's pm is followed, but a Stripe row that recorded no pm (a
  pre-charge attempt row, a row this path nulled) never nulls a card that is
  set; a non-Stripe (Internet Banking) latest PRIMARY still yields null,
  because #1967 depends on the IB switch dropping the card. The failure this
  forbids: retire, then the member re-saves a new card, then a late
  `payment_intent.canceled` for the OLD intent reconciles while the old,
  nulled row is still the latest PRIMARY — and the new card is wiped. Pinned
  in `payment-transactions-refunds.test.ts` ("#3268").

## INV-PAY-080

_Split from `INV-PAY-054` (#3268, epic #3270)._

- **Escalated once, by construction rather than by counter.** One member email
  (`saved-card-charge-failed`, booking-scoped so the "No emails" switch applies)
  and one admin alert through the existing payment-failure template, its body
  saying in plain English that the card was found unusable, has been removed,
  that the member is emailed separately to save a new one, and quoting Stripe.
  After this run the pm is gone from every row, so the next run never reaches
  the charge arm for it: a split child takes the #1967 payment-link path with
  its capped cadence, a plain booking takes `missing_payment_method`, which only
  logs. No later run of this branch re-sends them, so both are owed notices
  (#5433 PR 4): recorded in the clears' own transaction, sent after its commit,
  and swept by a later run if a stop came between.
  The soft-decline window is a pure function of time from the claim's own hold
  deadline (clamped to creation), which `releaseChargeClaim` writes back
  unchanged, so a rerun in the same window reaches the same answer
  (`INV-INT-001`). Nothing in the PROCESSING / `requires_action` branch changes:
  an intent that RETURNED is not a thrown failure.

## INV-PAY-055

**Related: `INV-PAY-027`, `INV-PAY-030`, `INV-PAY-043`, `INV-PAY-053`,
`INV-PAY-054`, `INV-INT-001`, `INV-INT-003`, `INV-LOCK-002`.**

- **A saved-card charge attempt is one durable ledger row with its own Stripe
  key; an unresolved attempt is replayed, a definite failure ends it, and the
  never-double-charge guard lives on the ledger under the claim's locks**
  (#3267, epic #3270; owner decision, option b). Three paths charge a saved card
  off-session — the settlement cron, the admin confirm-pending-guests route and
  `charge-saved-method` — and until #3267 all three sent one Stripe idempotency
  key, `pending_charge_<bookingId>`, relying on it as the guard against two
  paths charging one booking twice. The contract now lives in two modules split at the
  provider call — `src/lib/saved-card-charge-attempt.ts` (what an attempt is,
  beginning one, asking Stripe) and `src/lib/saved-card-charge-settle.ts`
  (recording the answer) — and every path uses all of it:

- The remaining sub-rules of this attempt ledger: `INV-PAY-081` through `INV-PAY-090`.

- Pinned by `saved-card-charge-attempt.test.ts` (both modules, against a
  ledger that applies the status guards), `cron-confirm-pending.test.ts`
  ("#3267" and the "#3268" ordering pin),
  `admin-confirm-pending-guests-route.test.ts`,
  `charge-saved-method-route.test.ts` (the claim it gained),
  `payment-transactions-refunds.test.ts` (the intent pointer an attempt row
  must not null), `stripe-webhook-alerts.test.ts` (adoption by the event's
  idempotency key or, #4646, the metadata's attempt id),
  `saved-card-async-capture-adopt.realdb.test.ts` (#4646, real PostgreSQL) and
  `advisory-lock-guard.test.ts` (the two new `charge-saved-method` sites).

## INV-PAY-081

_Split from `INV-PAY-055` (#3267, epic #3270)._

- **One attempt = one PRIMARY Stripe `PaymentTransaction`, created BEFORE
  Stripe is asked, whose own id is in the key.** `beginSavedCardChargeAttempt`
  runs INSIDE the caller's claim transaction — global `pg_advisory_xact_lock(1)`
  then the lodge capacity lock, after the status-guarded PENDING -> CONFIRMED
  claim — and creates the row (PENDING, the card about to be charged, the
  path's `reason`), then stamps its `reference` with the key
  `mintedSavedCardChargeKey` builds: `pending_charge_<bookingId>_<rowId>_v2`
  (#4682; #4646). A row is an attempt row when its `reference` is that key or
  the original key without `_v2`, built from ITS OWN id
  (`savedCardChargeKeyShape`). Both shapes are still read: an original-key row
  from an earlier release is re-sent under its stored key. Because every path
  writes its row under the same two locks, two paths can never both hold an
  open attempt for one payment: the second to take the locks reads the first's
  row. That is the guard the shared key used to provide by accident, and it now
  covers
  `charge-saved-method`, which gained the same claim (it had none) so that its
  row is written under the same locks — a route writing its attempt unlocked
  would re-open the race the ledger closes.

- **Metadata converges on one builder, a function of the key.**
  `buildSavedCardChargeMetadata` returns `{ bookingId, memberId }` for every
  path, plus `savedCardAttemptId` only under a `_v2` key; a row is re-sent
  under its stored key with its first body, so Stripe sees no parameter
  mismatch. Which path minted an attempt is on the
  row's `reason` (`SAVED_CARD_CHARGE_REASON`, a closed union). The one charge
  call is `chargeSavedCardAttempt`; nothing else calls `chargePaymentMethod`
  for a saved card.

## INV-PAY-082

_Split from `INV-PAY-055` (#3267, epic #3270); "definite failure" defined in
`INV-PAY-083`._

- **An unresolved attempt on the same card is REPLAYED, and a replay asks
  about THAT attempt.** A PENDING/PROCESSING attempt row whose
  `paymentMethodId` is the card about to be charged — or is null with no
  intent, the shape `INV-PAY-054`'s retire leaves on a row whose first POST
  never answered — is returned as the attempt instead of a new row. When it
  already names its intent the charge step RETRIEVES the intent
  (`getPaymentIntent`), because Stripe's idempotency layer replays the
  ORIGINAL response body for ever (a first answer of `requires_action` never
  changes, however the challenge ended) and after the 24-hour window a re-sent
  key EXECUTES A NEW CHARGE; the recorded key is re-sent only for a row whose
  first POST never answered at all, where the key is the one thing that
  identifies the attempt at Stripe, and Stripe then answers with the stored
  result or executes exactly once. Either way exactly one instrument exists
  per attempt.

- **The Payment's intent pointer is not nulled by an attempt row.** An attempt
  row is a Stripe PRIMARY row born with NO intent id, and it stays so after a
  definite failure. `reconcilePaymentAggregates` derives
  `Payment.stripePaymentIntentId` from the latest PRIMARY row, so while an
  attempt row is the latest, any reconcile (the #1992 sweep's
  `payment_intent.canceled` webhook, a failed webhook) would null the pointer;
  `/pay` and `create-payment-intent` read that pointer to decide whether to
  mint, and a nulled pointer sends them back to the `_initial` key, which
  Stripe answers with the CANCELLED first intent — a dead client secret. So a
  Stripe latest PRIMARY without an intent keeps the pointer the Payment already
  holds, the same rule `INV-PAY-054` applies to the card column. A non-Stripe
  (Internet Banking) latest PRIMARY still yields null, unchanged.

## INV-PAY-083

_Split from `INV-PAY-055` (#3267, epic #3270)._

- **A definite failure ENDS the attempt; an ambiguous one keeps it.** A thrown
  failure is partitioned by the API error type read through
  `readStripeErrorFields` (`INV-SSOT-001` — the same reader `INV-PAY-054`'s
  classifier uses; the two partitions differ on purpose, an `idempotency_error`
  being definite here and `retry` there). `card_error`,
  `invalid_request_error`, `idempotency_error` and `authentication_error` mean
  Stripe answered and no charge is pending: the row is marked FAILED
  (status-guarded, PENDING/PROCESSING -> FAILED) BEFORE the original error is
  rethrown, so the next attempt mints a fresh key — the admin button works
  the moment the cron has failed, not a day later. `api_error`,
  `rate_limit_error`, a connection error and any non-Stripe error leave it
  uncertain whether the charge happened: the row stays PENDING and the next
  attempt replays it, so Stripe resolves whether the first call executed. That
  partition is for the POST. A replay that RETRIEVES its intent is a GET, where
  only `resource_missing` says anything about the attempt (the intent is gone,
  so the attempt is over): an `authentication_error` or an
  `invalid_request_error` on a read says nothing about an intent that may be
  `processing` right now, so every other read failure is ambiguous and the row
  is left for the next attempt to ask again. The
  Payment aggregate is not re-derived on a definite failure — before #3267 a
  thrown charge left no row and the Payment stayed at the claim's PENDING,
  which is what a pending booking whose charge failed should read as.

## INV-PAY-084

_Split from `INV-PAY-055` (#3267, epic #3270)._

- **A charge minted under the old shared key is recognised by its reason and
  taken over, so nothing charges beside a live legacy intent.** This is the
  deploy cutover, and it is the one place a row that is NOT an attempt row is
  ended. A PENDING/PROCESSING PRIMARY Stripe row with no `reference`, naming an
  intent and carrying one of the `SAVED_CARD_CHARGE_REASON` values, was minted
  by a saved-card charge path before #3267 under the shared key
  `pending_charge_<bookingId>`; on the card about to be charged it is replayed
  by retrieve like any other in-flight row, and **on any other card it is
  ended and its intent cancelled or waited on**, exactly as a superseded
  attempt row is. Before #3267 the shared key itself stopped a second charge
  beside such a row and the cron's #1992 sweep excluded it by those same two
  `reason` literals; the sweep now excludes attempt rows by the key prefix,
  which a reference-less row does not carry, so without this the first
  post-deploy run would sweep a legacy `processing` intent with the cancel-only
  call, find it uncancellable, log "likely already succeeded" and charge the
  new card beside live money — with only `INV-PAY-043` between that and the
  member on the cron, and nothing at all on the two routes, which run no sweep.
  Recognising the row in the claim fixes all three paths at once and needs no
  new lock. It requires an intent id, so a legacy row can never be replayed by
  re-sending a key nothing ever sent; every pre-#3267 PRIMARY Stripe row was
  written from a Stripe answer, so that shape does not arise. The rule
  self-expires: nothing mints a reference-less saved-card row any more.

## INV-PAY-085

_Split from `INV-PAY-055` (#3267, epic #3270)._

- **An unresolved attempt on a card that has since been replaced is ended and
  its intent cancelled.** A PENDING/PROCESSING attempt row on a DIFFERENT card
  (`INV-PAY-052`'s replacement, `INV-PAY-054`'s retirement), or whose card was
  nulled while its intent still exists, is marked FAILED with its `reason`
  suffixed `:superseded_by_new_card` inside the claim, and its intent is
  cancelled best-effort by `chargeSavedCardAttempt` AFTER commit and BEFORE the
  charge — a plain provider call, never inside the transaction
  (`INV-INT-003`). Marking FAILED before Stripe confirms the cancel is
  deliberate and repaired three times over if wrong. A superseded intent the
  cancel finds already `succeeded` IS the capture — it is returned as the
  answer, nothing is charged, and `settleSavedCardChargeAttempt` moves that row
  to SUCCEEDED and removes the fresh attempt row. One it finds still
  `processing` is LIVE and may capture any second — Stripe refuses to cancel a
  card payment in that state, and that refusal must never read as "not
  cancellable, nothing to do", which was a second charge with only #1992
  between it and the member — so its row is put BACK to PROCESSING and the
  intent is returned as the answer: this run waits on it, and the next run ends
  and asks about it again until it captures or dies. Every stale intent is
  visited before an answer is returned, so one that CAN be cancelled still is;
  a capture outranks a live intent when both are found. And a
  `payment_intent.succeeded`
  webhook for it moves the row to SUCCEEDED too. A superseded intent that
  captures after this attempt has also captured is the second capture the
  #1992 duplicate-capture auto-refund hands back (`INV-PAY-043`).

## INV-PAY-086

_Split from `INV-PAY-055` (#3267, epic #3270)._

- **Captured money refuses a new attempt.** A PRIMARY Stripe row still holding
  net captured cash (`isCapturedTransactionStatus`, minus a fully refunded row) on a still-PENDING booking THROWS
  `SavedCardChargeRefusedError` from inside the claim, so the whole claim rolls
  back — nothing claimed, nothing charged — and the caller logs at error level
  on every attempt until a person, or a redelivered webhook that finds the row
  by intent id, settles it.
  Every PRIMARY Stripe row
  counts here, attempt row or not; the rows that are neither attempt rows nor
  legacy shared-key rows (an in-flight /pay link intent on another card, or on
  no card yet) are otherwise left to the mechanisms that own them.

- **Ordering with `INV-PAY-054`, load-bearing and invisible from either side
  alone.** The retire path nulls `PaymentTransaction.paymentMethodId` on every
  row carrying the retired card, attempt rows included. That is safe ONLY
  because a definite failure marks the attempt FAILED before the rethrow
  reaches the cron's terminal branch: were the row still PENDING with its card
  nulled, the next attempt would read "unresolved, no card, no intent" and
  replay a key whose stored body names the retired card — an
  `idempotency_error` on the new card, one wasted run. The one shape that can
  still reach that replay — two split children borrowing one parent card, one
  failing ambiguously and the other terminally — resolves itself within a run
  (Stripe executes the replay once, or answers `idempotency_error`, which is
  definite), and is a duplicate only if the first POST also captured under a
  lost webhook, where `INV-PAY-043` is the backstop.

## INV-PAY-087

_Split from `INV-PAY-055` (#3267, epic #3270); continuing `INV-PAY-086`'s
refusal bullet — "the admin ALERT" and "the refusal" are defined there._

- The admin ALERT is capped: the cron sends it on the
  #1993 extension cadence (windows 1, 2, 3, then every 7th, once each), rather
  than eight times a day for ever; the two routes alert once per request, which
  is normally an admin's own click — `charge-saved-method` also accepts an
  `x-cron-secret` caller, so "per request" rather than "per person" is the
  honest description of the cap there. The cron's cadence is anchored on when
  the refusal became OBSERVABLE to the cron — the later of the witnessing
  ledger row's timestamp and the booking's charge due date — not on when the
  refused state began. The charge arm does not reach a booking until its hold
  expires, so a capture recorded days earlier would otherwise have its first
  observation land mid-window and skip that window's only alert: the traced
  case was a capture at T, a hold expiring at T+5 days, and no alert at all
  until T+12 days. The row's own timestamp also moves for reasons unrelated to
  the refusal (`INV-PAY-054`'s retire nulls the card by pm id across rows),
  which would restart the cadence at window 1.

- **A consequence of `INV-PAY-053` to expect, not to fix.** The attempt row
  carries the borrowed card on a split child's payment, and no claim writes the
  card column; but a reconcile of that PENDING child — a `Payment` row with no
  `stripeSetupIntentId` — mirrors the latest PRIMARY row's card onto it. The
  copy is expected and harmless because `reusableSavedPaymentMethodOnRow`
  refuses a card on a row without a SetupIntent; the predicate is what makes
  the copy harmless, not the absence of the copy.

## INV-PAY-088

_Split from `INV-PAY-055` (#3267, epic #3270)._

- **Stripe's answer is recorded on the attempt row, forward only.**
  `settleSavedCardChargeAttempt` stamps the intent id, the mapped status
  (`succeeded` -> SUCCEEDED; `canceled` and `requires_payment_method` -> FAILED,
  so a dead intent is not asked about for ever; every other status ->
  PROCESSING for the webhook or the next attempt to resolve), the amount and
  the card, then `reconcilePaymentAggregates`. If a row already exists for the
  intent, the attempt row is deleted and the existing row kept, its status
  moved FORWARD only — a captured answer over anything but refund history, a
  non-captured answer over an unresolved row only — and the `P2002` race on the
  unique intent id takes the same branch. No webhook creates such a row today;
  the branch is defensive and stated. Forward-only applies to the attempt's OWN
  row as much as to a kept one, and it is what makes the release safe: the
  retrieve says `processing`, the `succeeded` webhook lands and settles the
  booking PAID before the release takes its locks, and an unguarded write would
  put PROCESSING over SUCCEEDED, `reconcilePaymentAggregates` would derive
  `Payment.status = PROCESSING`, and the release's status-guarded
  CONFIRMED -> PENDING would match nothing and throw nothing — a PAID booking
  whose ledger shows no captured money. When the guard refuses the write the
  row's current status is read back and returned instead, nothing is
  reconciled, and the caller branches on that LEDGER status rather than on the
  intent's. All three paths then record inside their locked release
  transaction and, still under those locks, re-read the booking: one no longer
  CONFIRMED is not released at all — the webhook has settled it, and saying so
  in the log beats releasing into the dark.

## INV-PAY-089

_Split from `INV-PAY-055` (#3267, epic #3270)._

- **A key may only be RE-SENT inside Stripe's window, and a lost response is
  recovered by an exact link.** Stripe keeps an idempotency key for 24 hours;
  the same key sent after that is a new request and executes a NEW charge, with
  nothing local able to tell it apart from the first. So an attempt row that is
  PENDING with no intent and older than
  `SAVED_CARD_CHARGE_KEY_RESEND_WINDOW_MS` (23 hours, an hour of margin,
  measured from a `createdAt` stamped before the POST so the margin errs
  towards refusing) is NOT re-sent: `beginSavedCardChargeAttempt` throws
  `SavedCardChargeRefusedError` (`attempt_key_expired`) and a person checks
  Stripe. That state is rare because the normal recovery is quicker: a
  `payment_intent.succeeded` or `.payment_failed` webhook for an intent the
  ledger does not know adopts the PENDING no-intent attempt row and settles it,
  forward only, before the handler proceeds as usual
  (`adoptSavedCardChargeAttemptForIntent`). The link is the event's
  `request.idempotency_key`, which the row stores on `reference`, or, when the
  event carries no saved-card key, the `savedCardAttemptId` in the intent's
  metadata (#4646): `Event.request` is null on an asynchronous capture and on
  every redelivery of it. Either way the row's key is its own, in either shape,
  and its payment that booking's; by metadata its key must also be the `_v2`
  shape whose sends carry the id. Nothing adopts by booking and amount. The row
  write is claimed on "still no intent" under the Payment lock, so a lost
  adoption writes nothing. Without adoption a lost response's capture was
  invisible even to `INV-PAY-043`, and the re-send after 24 hours was a second
  charge. An original-key row, the shape minted before #4682, sends no id, so
  its asynchronous capture stays unmatched and ends at `attempt_key_expired`,
  alerted once (`INV-INT-033`). That is the old shape, not this mint.

## INV-PAY-090

_Split from `INV-PAY-055` (#3267, epic #3270)._

- **The #1992 pre-charge sweep excludes attempt rows by the key prefix, and
  the sweep and the mint share the constant** (`SAVED_CARD_CHARGE_KEY_PREFIX`,
  `INV-SSOT-002`). A still-unresolved attempt row on this card is this run's
  attempt, so cancelling its intent would cancel this run's own charge. The
  exclusion used to match two `reason` literals, which never covered the admin
  route's rows at all. The sweep also excludes, BY ID, the row this run's claim
  chose to replay, because a row that is NOT an attempt row can still be this
  run's attempt: an unresolved PRIMARY Stripe row that names an intent and
  carries the very card about to be charged — a legacy row minted under the
  shared key before #3267 (reason set, no `reference`), or a /pay link intent
  the member is paying with that same saved card — is this booking's money in
  flight on this card, so the claim replays it by retrieve rather than charging
  beside it. Without that, at the deploy a legacy `processing` intent would be
  swept, found uncancellable, and charged beside — the very double charge this
  invariant exists to prevent. A legacy row on ANOTHER card needs no exclusion
  clause of its own: the claim has already ended it, so it is FAILED before the
  sweep's query runs and the status filter drops it, and its intent belongs to
  `chargeSavedCardAttempt`, which retrieves rather than cancels blind.

## INV-PAY-056

- **A payment recovery becomes terminally failed in exactly one place, and that
  place owns what a dead recovery costs** (#3220). A
  `PaymentRecoveryOperation` reaching `FAILED` with no attempts left is not a
  local bookkeeping detail: it is the moment the rest of the system is told to
  stop waiting for that debt. The booking-vs-Xero repair tool stops deferring
  and raises the edit's supplementary invoice UNPAID once the row is no longer
  `PENDING` or `PROCESSING` (`OPEN_PAYMENT_RECOVERY_STATUSES` in
  `xero-booking-repair-load.ts`, the control #3202 pins). So anything that must
  happen when a recovery dies has to happen on every route to that status —
  and there were three, each with its own status write, its own `nextRetryAt`
  policy and only one of the three alerting anybody.
  `markPaymentRecoveryOperationFailed` in `payment-recovery.ts` is now the only
  one, and `payment-recovery-terminal-failure-census.test.ts` fails when a
  second appears anywhere under `src/` or when the single write leaves that
  function. **The census counts the raw spelling too**, because Prisma types
  this enum as a string-literal union and `status: "FAILED"` is how nearly every
  other status writer in the tree is written: a `"FAILED"` literal in the
  arguments of any `paymentRecoveryOperation` write, or anywhere in
  `payment-recovery.ts`, fails it. Raw-string READS stay legal — three modules
  outside this one filter on the status and have to.

- The rest of this rule: terminality and the fenced write `INV-PAY-091`; what FAILED means to two different readers `INV-PAY-092`.

## INV-PAY-091

_Split from `INV-PAY-056` (#3220)._

- **Terminality is an argument, not a re-derivation**: the worker
  knows it has just burnt an attempt, or has met a failure no retry fixes
  (`INV-PAY-092`, #4081), and the stale-worker reaper knows the row
  never came back, and a shared re-derivation from `attempts` would be a third
  opinion on a fact its callers already hold. `nextRetryAt` is forced to `null`
  when terminal rather than trusted from the caller, because a terminal row
  that keeps a retry time is re-claimable and is therefore not terminal.
  **The write is status-fenced**, like `completePaymentRecoveryOperation`
  (also claim-fenced since #4675) and for the same reason: the worker's arm
  used `update` by id, which throws `P2025` on a row a manual mark-paid
  reversal deleted mid-flight — from inside the worker loop's own `catch`, so
  the throw escaped the loop and abandoned every remaining operation in the
  batch. A fenced `updateMany` matches
  nothing instead, and the fence also stops a `SUCCEEDED` row being dragged
  back to `FAILED` by a worker holding a stale in-memory copy. **A row that
  matched nothing is still tallied as this attempt's outcome**, so a row that
  turns out to have succeeded is counted in `failed` — a count of what the pass
  attempted, which nothing downstream branches on, rather than a claim about the
  row.

- **The stale-worker sweep is bounded and oldest-first.** It runs in front of
  the main queue, and centralising the transition means each row it takes now
  costs an alert and can cost a Stripe read and cancel, where the bulk
  `updateMany` it replaced made no provider call at all. A backlog drains on its
  own — every row the sweep touches leaves `PROCESSING` for good — so the cap
  only defers work to the next run, and reading oldest-first is what stops it
  deferring the same rows for ever.

## INV-PAY-092

_Split from `INV-PAY-056` (#3220)._

- **`FAILED` is two readings of one column, and the reader has to say which.** A
  `FAILED` row with attempts left is a retry waiting its turn; a `FAILED` row
  with none is dead. What separates them is the `attempts < MAX` filter beside
  the query, never the status alone — so that filter belongs to each query and
  the status sets themselves are named once
  (`CLAIMABLE_PAYMENT_RECOVERY_STATUSES`,
  `NON_TERMINAL_PAYMENT_RECOVERY_STATUSES`) rather than spelled inline at each
  reader. **That distinction is `payment-recovery.ts`'s own, and no other
  module's.** `OPEN_PAYMENT_RECOVERY_STATUSES` carries no `attempts` filter, so
  the repair tool stops deferring at the first failure rather than at death.
  Anyone reading the two-readings rule into that query will predict a deferral
  that is not there; `INV-PAY-057` states what follows from the gap.
- **A terminal row is always at the attempt ceiling**, so "attempts spent" stays
  exact for every reader, the stuck-state page, health check and finance
  diagnostics included; a row stopped at once also shows the ceiling. A
  failure no retry can fix ends the recovery on its first attempt (#4081,
  `unretryableRecoveryCause`): today, an edit's ask write refused because its
  intent is another edit's (`INV-MOD-060`). The cause goes on `lastError` and in
  the officers' one alert; the debt stays on the row.

## INV-PAY-057

- **A dead additional-payment recovery withdraws the ask it left standing**
  (#3220). A `CREATE_ADDITIONAL_PAYMENT_INTENT` recovery exists because a
  booking edit raised money the member has not been asked for yet. While it is
  `PENDING` or `PROCESSING` the booking-vs-Xero repair tool DEFERS the edit's
  supplementary invoice; once it leaves those statuses that deferral stops and
  the repair raises the invoice
  **unpaid** (`INV-PAY-056`, and the control #3202 pins). So a live
  PaymentIntent still standing at that transition is a **second instrument for
  one debt** — pay it and the club holds a payment and an unpaid invoice for the
  same money, which #3187 accepted as *visible but not fixed*. The terminal
  transition now cancels it, in `cancelStrandedAdditionalIntentForDeadRecovery`.

- The rest of this rule, in order: timing and what the withdrawal is not `INV-PAY-093`; when a duplicate genuinely exists `INV-PAY-094`; the cancel's safety and its stated reason `INV-PAY-095`.

## INV-PAY-093

_Split from `INV-PAY-057` (#3220)._

- **The withdrawal fires at the LAST failure; the deferral stops at the FIRST.**
  A retrying `FAILED` row is already outside `OPEN_PAYMENT_RECOVERY_STATUSES`, so
  it can meet an unpaid invoice while its ask is still live — the same
  two-instrument shape, but transient and self-healing: the retry either raises
  ask and invoice together or runs out and reaches this withdrawal. Cancelling on
  a non-terminal failure would be wrong, because the replay still intends to
  collect against that very ask. **This is a stated limit, not an oversight** —
  closing it means widening the repair tool's deferral to non-terminal `FAILED`
  rows, which is a change to #3202's counterpart and needs its own decision.

- **This removes the duplicate instrument. It does not write off the debt.** The
  unpaid invoice still stands and is collected the ordinary way; what goes away
  is the second way to pay it. Nobody may read the cancel as a forgiveness.

## INV-PAY-094

_Split from `INV-PAY-057` (#3220)._

- **It withdraws the ask only when there IS a duplicate, and one shape means
  there is not.** The replay attaches this change's supplementary invoice
  operation to the intent it mints, parked `WAITING_PAYMENT`, and can then throw
  while raising the deferred invoice — so a dead recovery can arrive here with a
  live ask AND a live outbox row pointing at it. That row is released by a
  confirmed payment on that intent and by nothing else, and while it stands the
  repair pass reports `BLOCKED_BY_XERO_OPERATION` and raises **no** invoice. So
  there is no second instrument to remove, and cancelling would take away the
  only live route to the money while stranding the row until the fourteen-day
  reaper retires it — the same harm the review-charge replay refuses to create on
  its already-paid branch, read from the other end. The withdrawal therefore
  checks for a `WAITING_PAYMENT` supplementary operation **on that exact intent**
  first and leaves the ask alone when it finds one, logging why. **What is left
  standing in that case is stated, not guaranteed away**: the member may still
  pay the ask, which is the clean ending; if they never do, the fourteen-day
  reaper retires the outbox row and the repair pass then raises the invoice the
  ordinary way.

- **Idempotent by construction, not by care.**
  `cancelPaymentIntentIfCancellableWithResult` reads the intent before it acts
  and makes **no provider call at all** unless the status is one it can cancel,
  so a replay finds `canceled` and does nothing, and an intent the member paid
  in the meantime is left strictly alone. The ledger's own captured-status check
  is a second lock on that same door rather than the only one.

## INV-PAY-095

_Split from `INV-PAY-057` (#3220)._

- **A refusal leaves the recovery exactly as not trying would.** The cancel runs
  **after** the status write and **never throws**: a provider outage must not be
  able to hold a recovery out of `FAILED`, which would re-block the repair tool
  for ever and break the #3202 control, and a throw from inside the worker
  loop's own `catch` abandons every remaining operation in the batch. Stripe
  routinely refuses to cancel a `processing` intent, so the refusal branch is
  live rather than theoretical; it is written to the **audit log**, because it
  asks an officer to reconcile by hand and a `logger.error` is not a record
  anybody can find.

- **The cancellation reason states the real cause.**
  `cancelPaymentIntentIfCancellableWithResult` takes it as a parameter rather
  than having gained a twin, and this path passes `abandoned`. The member never
  declined the ask; the club ran out of attempts to raise it, and
  `requested_by_customer` in the club's own Stripe record would misstate a money
  decision.

## INV-PAY-111

**Related: `INV-PAY-101`** (the settlement decision) **and `INV-INT-025`**
(resolved in Xero).

- **The operation that raised a refund credit note never completes SUCCEEDED
  without its settling payment or `refundPaymentSkipped`** (orchestrator
  decision on [#3548](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3548)).
  The moment Xero returns the note, one transaction records its id on the
  payment, its covering link (amount, watermark, capture) and its id on the
  row. A process that dies after that leaves a FAILED row naming its note:
  coverage counts the note, so nothing re-mints it, and the retry finishes it.
  That record never lands over a note a resolve by hand recorded (#4426,
  `INV-INT-028`).
- **One read-back-then-settle** (`finishRefundCreditNoteSettlement`) serves the
  builder's own row, the retry and repair leg, and the repair tool. It reads the
  note back and records what Xero shows (paid, allocated, or part-paid with
  `refundPaymentRemainingCents`) without a second payment. It skips a note
  whose own operation was resolved by hand; an unreadable resolved row refuses,
  unless its note is voided or deleted (#4250).
  Otherwise it pays under the one note-keyed key, dated the note's day. A failed
  payment re-reads the note, else completes PARTIAL.
- **What this does not cover, and why.** A replay that a recorded note already
  covers raised nothing, so it closes SUCCEEDED marked `coveredByExistingNote`,
  naming the note whose own row carries the outcome. Any failure between Xero
  committing the note and that transaction (a crash, a lost or timed-out
  response, a failed save) leaves nothing naming it, so only Xero's key replay
  (24 hours, `INV-INT-014`) stops a second one. Rows written before #3548
  are listed by the reconciliation report and the repair tool
  (`REFUND_CREDIT_NOTE_UNSETTLED`) and settled only by an operator.
- Home: `src/lib/xero-refund-note-settlement.ts`. Pinned by
  `xero-refund-note-crash-window.test.ts` and `xero-operation-outbox.test.ts`.

## INV-PAY-119

- **What a booking owes has one home: its worth less applied credit** (#3750).
  Worth is `finalPriceCents` plus the payment's recorded change fee
  (`bookingWorthCents`, `recordedChangeFeeCents`). Every pay step reads
  `bookingAmountOwedCents` or worth: saved-card charge, internet-banking
  switch, confirm-payment and webhook checks, settle, officer's manual
  payment, a stored credit election's cap, a review share's covered test and
  invoice reduction, and each joiner's group share and invoice; confirmation
  emails quote worth. Both card intents, pay-link and booking pages (nothing
  due at or below zero), the dashboard's Payment Owed card and pay-link emails
  read `readBookingAmountOwed` (#4058, #3991, #4944; approval email:
  `INV-PAY-159`).
  An edit's credit clamp, zero-dollar decision and stale-intent comparison
  read worth; a guest's acceptance nets credit to the price, its return route
  admitting only credit and cash summing to it.
- A booking worth $0 has nothing to charge: the cron and confirm-pending-guests
  confirm it, writing its $0 payment in the claim's transaction
  (`writeZeroWorthConfirmPayment`); charge-saved-method refuses it (#4399).
- A finished-stay retention with nothing captured is recorded once on the
  payment (opened if missing) and posts its `CHANGE_FEE` line under its
  modification's key at the settle. An unpaid edit records no late-notice fee
  (owner decision, 10 Nov 2026).
- **The primary invoice bills worth as the create read it**; an edit racing
  its create is refused or measured (`INV-PAY-136`). The link's transaction
  stores what was billed and Stripe cash (capped so ledger credit fits); a
  shortfall's supplementary invoice is paid from leftover cash, else unpaid.
  Retries re-check stored figures; PARTIAL repairs record the attempted
  payment (#4010).
- Limits: a capture is not re-checked against a later fee; an invoice linked
  without stored figures is unchecked.
- Pinned by `amount-owed-one-home.test.ts` (each saved-card door charges
  `savedCardChargeCents`, #4357), `saved-card-charge-worth.realdb.test.ts`,
  `booking-detail-history-amount-owed.test.ts`,
  `booking-change-request-execution.realdb.test.ts`,
  `xero-primary-invoice-fee-gap.test.ts`,
  `primary-invoice-edit-race.realdb.test.ts`,
  `unpaid-edit-change-fee-owed.realdb.test.ts`.

## INV-PAY-124

- **An organiser's cancel of a group paid by Internet Banking keeps ONE
  officer task to repay the organiser, holding every joiner refund the ledger
  proves** (#4042). The cancel books each joiner's refund in the app's ledger
  (the payment mirror, a `BANK_REFUND` line) but no Stripe refund backs it.
  Each per-child claim that books a share, after its `lock(1)`, calls
  `recordGroupOrganiserHandBackShare` (`src/lib/group-organiser-hand-back.ts`),
  which DERIVES the total: every planned joiner with this settlement's refund
  line (`groupSettlementRefundKey`; no `deletedAt` filter, the line is the
  proof), every joiner a group task records, and its own; less closed group
  tasks. The first claim creates a `CANCELLED_BOOKING_HAND_BACK` on the
  organiser's booking, keyed `group-organiser-hand-back:<settlement id>`;
  later ones set it while OPEN, by a status-guarded update. After it closes, a
  supplementary task keyed per joiner carries only what no task covers. The
  shares are data on the row.
  - Its alert goes at least once; a crash between sending and recording can
    repeat it. A lease claimed under `lock(1)` lets one run send at a time;
    the reaper retries unsent ones, stopping after three that reach nobody.
  - A cancel straddling the release folds in joiners old code refunded on the
    ledger; a cancel made entirely before it raises no task.
  - **No `paymentId`, so completion moves nothing** but the journal
    (`INV-MONEY-058`): no allocation, ledger line, Xero note or `REFUNDED` event. It closes under `lock(1)` and must
    name the total its screen showed; a missing or grown total is refused.
    **Never dismissed**: not repaying is the treasurer's correction.
  - `isGroupOrganiserHandBackTask` marks it. Refunds owed counts it at its own
    amount; no Net Collected and no ledger census counts it as the organiser
    booking's own.
- Pinned by `group-organiser-hand-back.test.ts`, `group-cancel.test.ts`,
  `manual-refund-task.test.ts`, `refunds-and-credits-owed.test.ts` and
  `booking-ledger-group-settlement.realdb.test.ts`.

## INV-PAY-125

**Related: `INV-PAY-119`** (what is owed), **`INV-PAY-126`** (corrections),
**`INV-PAY-180`** (a note that stops counting).

- **A bank transfer settles at the cash its invoice collected** (#3979; owner
  decision 13 Oct 2026,
  [#3979](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3979#issuecomment-6140655880)).
  When Xero reports a booking's PRIMARY invoice paid, the inbound settle writes
  the invoice's quantified cash (`quantifyXeroInvoiceCashCents`) to the PRIMARY
  receipt, marked `IB_RECEIPT_FROM_CASH_REASON`, and the payment's figure,
  refunded total and status as `reconcilePaymentAggregates` projects them from
  the same rows, in its locked transaction after the [INV-PAY-042] and
  [INV-PAY-102] fences. Never the amount owed: a later rise sits on a
  supplementary invoice ([INV-PAY-047]).
- **Only at the transition, only when the cash is this payment's alone**
  (`planInternetBankingCashSettlement`): no captured Internet Banking PRIMARY
  row yet, complete positive cash, one matched payment, no refund-worded
  modification note applied to the invoice, no folded refund the invoice's
  no-cash notes do not exactly explain (one they do is cleared), one uncaptured
  PRIMARY row, no second instrument. A replay decides nothing.
- **Never silent.** A kept figure, or cash disagreeing with
  `bookingAmountOwedCents` beyond what supplementary invoices bill, writes an
  admin-only marker in the settle's transaction (`SETTLEMENT_MARKERS`) and sends
  an unmuteable alert after commit, recorded once sent. The marker retries a
  send nobody received; the email retry cron, one recipient's lost copy
  (#4446, #4669). The cancel arms alert
  themselves: their credit's face is the receipt, and a mixed invoice is
  measured against its total less the member's own applied credit and any
  applied correction or no-cash note, which moved no cash (#4095).
- `pnpm run payments:audit-ib-settled-cash` lists invoices whose receipts
  together differ from the recorded cash, refunded totals beyond the rows, and
  organisations' late cash once reported as credited (ALP-1111).
- Pinned by `settle-from-cash.test.ts`, `xero-inbound-reconciliation.test.ts`,
  `ib-settled-cash-audit.test.ts`, `caller-retried-alert-replay.test.ts` and
  `ib-settle-from-cash.realdb.test.ts`.

## INV-PAY-126

**Related: `INV-PAY-116`**, **`INV-PAY-125`**, **`INV-PAY-196`**.

- **An invoice correction is not a refund** (#3979, owner decision 13 Oct
  2026). A modification note worded *Invoice correction* ([INV-PAY-116]) moved
  no cash (`noCashModificationNoteIds`). The edit words it by whether a bank
  receipt was captured, never the aggregate status (#1765).
- **Except against a receipt recorded at the stored figure**
  (`receiptCountsInvoiceCorrections`): settled before #3979, or kept, by an
  allowlist of birth reasons. Any other receipt, a part payment recognised at
  cancel included, is cash-sized; a later transfer's decides nothing. That receipt
  still includes the corrected amount, so the correction counts and the net
  stays the cash. A shared note counts on its edit's payment; cents it no longer holds count on the invoice paid, never an older one (#5466).
  A card total never exceeds Stripe's refunds (owner). A keep sets the
  refunded total its links record under the `Payment` row
  (floored, `decideLinkedRefundedTotalCents`), never an increment; every
  allocation writer (#5251) locks the payment the settle's rule finds first
  and decides it, so links and total commit together (#4449,
  #5289); the edit's payment is decided later,
  [unlocked](../xero/ARCHITECTURE.md#shared-credit-notes). Recounts are
  a retried backstop (#4095).
- **A recount of the rows keeps that correction** (ALP-1068,
  `readRecountedRefundedTotal`): a paid transfer's total is its rows'
  refunds plus corrections, capped at its amount; once CANCELLED, the folded rows,
  or the links' total where higher.
- **The refunded-total repair claims the row it read** (status, totals,
  `updatedAt`), re-running once when lost. A total reaching nothing becomes
  SUCCEEDED only on capture proof (`unrefundedStatus`): a captured row, or
  a child's organiser settlement paid under `lock(1)` (#3911). Uncaptured
  PRIMARY rows give their status; else it stays, alerting officers.
- The Xero repair tool leaves notes that moved no cash out of its known
  modification refunds.
- Pinned by the [Xero guide](../xero/ARCHITECTURE.md#card-recount-stripe-cap)'s
  suites.

## INV-PAY-148

An organiser-paid internet-banking group's place bills each positive edit net
(price plus recorded late-change fee) to the organiser on one supplementary
invoice anchored on its `BookingModification` (#4299);
`resolveOrganiserBilling` resolves payer and combined invoice.
The joiner is asked for nothing; emails, responses and quote say the
organiser is invoiced (`billedToOrganiserCents`). Only an increase with no
combined invoice is refused; an outage leaves the queued invoice retryable. The
place never has a primary invoice: no Xero payment or primary update is queued;
its enqueue and `createXeroInvoiceForBooking` refuse one. The
organiser's notice follows the organiser booking's "No emails" switch, not the
admin's notify-member choice, and names only what reserved waivers leave owed.

Reductions take unpaid extras first, fee included, at no percentage. A
never-attempted queued invoice waived whole is never raised (enqueue and create
refuse it); a `FAILED` one keeps the reserved waiver. A
fully released invoice with no payment or credit
(`classifyGroupSettlementInvoiceState`) is voided, else credited. Cash pays the
fee first; only paid price joins the refundable share at the policy percentage.
Cash paid while waivers queue refunds as if paid before the oldest plan:
oldest waiver first against the unpaid, the rest at its plan's tier (a
cancel's capped at paid price), fixed fee once per plan, any run order. Cancels, group
cancels included, release every unpaid extra, exclude paid fees and record
refunds on the payment's rows. Refund notes (combined invoice for the share,
extra invoice for extra cash) wait for their bound bank-transfer hand-back. Xero
cash is imported idempotently; reversed refunded cash raises a treasurer review.

Historical repair needs reviewed dry-run keys, shows later reductions and
refunds, bills each recorded positive net (B1's accepted over-billing), skips
billed or queued changes and joins the place's other findings. Legacy review charges stay refused. Tests:
the `organiser-extra-*` suites and `xero-booking-repair-organiser-billing.test.ts`.

## INV-PAY-149

**Related: `INV-PAY-122`**, **`INV-PAY-128`**, **`INV-PAY-145`**.

- **A dead card refund is settled on Stuck States, never by a new Stripe
  dashboard refund** (owner decisions 5 and 7 on #4361; #4368). Two settlements
  beside "Paid another way" record no money; finance:edit, as it.
- **Nothing left owed.** A dead row owing nothing, nothing of its own unsent, is
  listed while refunds attributed to it exist, and closes to `SUCCEEDED` naming
  them; it moves no money and makes no Stripe or Xero call. A $0 off the
  payment's cap alone is `INV-PAY-169`'s. Re-checked under the locks against what
  the treasurer saw.
- **Try the card again** re-arms it (`rearmedPaymentRecoveryOperationData`); the
  runner's preflight reads Stripe first. Outside Stripe's key window, unless a
  re-send is shown safe it refuses (409): nothing owed; a row raised for a
  person; a may-have-refunded failure; the payment holding less than its unsent
  slices; unmarked plan slices not adding up to them (a plan-less superseded
  one: what its charge holds, while every refund attributed to it is its own);
  any failed-later row on the payment, open or paid (#4492); a counted,
  unstamped, unmarked refund Stripe lists from this booking's same door
  (unreadable refuses); or a moved owed figure or plan. Where that close is
  refused, #4492 says so; only the charge-fill rule needs `INV-PAY-169`.
- **One row, one winner.** All, with `INV-PAY-153`, share `lockDeadCardRefundRow`
  (`lock(1)`, row, Payment row) and its claim: dead, on the plan read. A closed
  row is never re-armed, nor a re-armed one closed until given up again. Each is
  audited (`payment`).
- Limit: another door's unmatched refund of the same money, failing later, is
  owed beside the row (#4104, #4492); one its charge takes after a re-arm holds
  the runner (#4858).
- Proven by `card-refund-dead-row-actions.test.ts`,
  `card-refund-dead-row-actions.realdb.test.ts`, `dead-row-actions-route.test.ts`
  and `dead-card-refunds-panel.test.tsx`.

## INV-PAY-150

**Related: `INV-PAY-145`**, **`INV-PAY-117`**, **`INV-PAY-131`**.

- **Refund doors leave a live superseded capture to its own refund**
  (#4866, #4872, #4879).
- **Owned per charge** (`supersededCaptureHeldBack`,
  `readSupersededCaptureOwnership`): what a `REFUND_SUPERSEDED_PAYMENT` not yet
  `SUCCEEDED` would send (`reArmWouldSendCents`), held or dead included; while a
  `CANCEL_PAYMENT_INTENT` is in flight, all its captured charge; and what open
  rows owe again after a later Stripe failure. Capped at the charge.
- **Read under the Payment row** with the plan or allocation, and off any paid
  figure with the open hand-backs. No card plan, credit, mirror fold or hand-back
  takes it. An empty reading changes nothing. A stored plan
  is never rewritten. A missing plan the hold-back or a bank charge would shrink,
  against recorded refunds alone, keeps the debt.
- **Card plans, edits' and cancels' sizing, and `lock(1)` credit and hand-backs
  skip cash open refunds owe** (ALP-1033, ALP-1035, ALP-1047,
  ALP-1048, ALP-1056, ALP-1061, ALP-1063, `readCardPlanHeldBack`), bar a
  duplicate capture's (#5955). Debt beside a set-aside refund (`INV-PAY-176`)
  spills where its bank close lands (`chargesForDebtPaidAnotherWay`). Caps keep the superseded figure; short edit-review
  and late-capture plans refuse.
- **Doors:** cancellation, its preview; an edit's own-card plan, an edit
  review's; a refund request and its ceilings; a
  capacity race's plan, on its own capture (shortfall: a task);
  booking-change credit; a recovery row's first plan; manual
  hand-backs; "Paid another way" on another dead
  refund (closing the superseded refund uses its charge); primary
  handler's late-capture refund (`INV-PAY-178`).
- **Group cancellation sizes children past it under `lock(1)`**
  (ALP-1060); its mirror writes bank receipts; the webhook refunds its late capture.
- **The race.** The hand-off flips the charge captured under the Payment row,
  then writes the refund row before closing its cancel row: a queued claim sees
  one live (`INV-LOCK-001`–`INV-LOCK-003`).
- Proven by `superseded-capture-hold-back`,
  `cancel-card-refund-shortfall-preview` and `clipped-mirror-open-hand-back`
  (`.test.ts`), and `superseded-refund-*-hold-back`,
  `door-card-refund-attribution-more`, `edit-credit-card-plan-hold-back` and
  `*-hand-back-card-plan-hold-back` (`.realdb.test.ts`).

## INV-PAY-151

**Related: `INV-PAY-122`**, **`INV-PAY-128`**, **`INV-INT-054`**.

- **A Paid another way close of a failed-later card refund whose card note
  covers some of it queues two Xero documents** (#4369, 10 Nov 2026). An
  ACCREC invoice for the covered cents records that money back in the Stripe
  account. A bank-transfer refund credit note for the whole close records what
  was paid. A close with no cover queues only the bank note.
- The invoice is coded like the note it undoes (`hutFeeRefunds`, GST
  inclusive), paid in full into the Stripe bank account, never emailed, allocated or
  stored on `Payment.xeroInvoiceId`. It is dated the club
  day of the close. A lock on or after that day dates the invoice and its
  payment the next open day and keeps the close day in the reference. The app
  never re-raises a voided or deleted one.
- Coverage, and the inbound recount (`INV-PAY-155`), subtract a reversal only
  once its invoice link is active and not voided or deleted. Paying back less than the card note leaves the
  over-coverage the reconciliation report already lists. While the reversal is linked and the bank note is only queued, the
  gap is the close's own uncovered cents, and card-note sizing raises no
  Stripe note for it.
- A later close's cover counts earlier closes' unlinked bank notes and
  live unlinked reversals as posted, so worker order never changes it.
- The close does not store `paidAnotherWayCardNoteCover`. A capacity-race
  shortfall still does. Reopened joiner refunds count whole (#5267).
- Both rows go in the close's transaction, after the record and the money
  line, under the locks already held. Either enqueue refusing throws, so
  neither commits. No new advisory lock. Xero is called after commit.
- Proven by `card-refund-paid-another-way-xero.test.ts`,
  `card-refund-paid-another-way.test.ts`,
  `xero-card-refund-reversal-invoice.test.ts`,
  `card-refund-reversal-coverage.test.ts`,
  `card-refund-reversal-readers.test.ts` and both `.realdb` suites
  (`card-refund-paid-another-way`, `xero-deleted-payment-links`).

## INV-PAY-155

**Related: `INV-PAY-128`** (a refund Stripe fails later), **`INV-PAY-151`**
(its reversal) and **`INV-ADDPAY-021`** (the bank floor).

- **The inbound credit-note recount takes every card refund Stripe failed
  later off once** (#4370; owner decision 11 Nov 2026, option (a)). Its note
  stays in Xero, so later credit-note events counted it again.
- **Reversed**: through its live reversal, at the cents #4369's net coverage
  takes off (`readCardRefundReversalCentsByPayment`). A voided or deleted
  reversal takes off nothing.
- **Never reversed**: through the failure record (`INV-PAY-128`'s
  `failedRefundIds`, or a row of their own), at the refunds' amounts, less
  the reversal ever raised for each close, voided included, one made again
  counted once (ALP-1160), so none comes off twice. Never more
  than the payment's refund notes cover above the cash still standing
  (`readRefundNoteCoverageAboveCashCents`, the reader a close's card cover
  shares), with none of the close's adjustments for queued documents: the
  recount follows what Xero holds. A failure never noted, or paid back under a
  later refund's own note, takes nothing off; one whose cover cannot be read
  comes off whole.
- **Before the clamp and every floor**, so a lower total on a card payment is
  still kept off and alerted (#1353). The bank floor and the organiser cap
  (`INV-PAY-114`) are unchanged. A payment with no failed refund recounts
  exactly as before.
- Reads only, after the payment rows, in one read-only snapshot: no Xero call,
  no new lock. The claim on the row as read (#3979) cannot see a reversal or
  note linked mid-read, so the notes counted share that snapshot. A
  bank-transfer payment is corrected at its next credit-note event.
- Limits: a failed refund naming no booking raises no row, so it is not taken
  off; a card total already overstated stays, alerted, under the raise-only
  floor.
- Proven by `xero-credit-note-repairs.test.ts` and
  `xero-recount-failed-later-refund.realdb.test.ts`.

## INV-PAY-152

A cancellation's CREDITED event commits or rolls back with the credit it describes
(#4913). `createCancellationCredit` requires the caller's transaction client and
writes the event directly on it without swallowing failures. Its amount equals
the credit's amount; its reason remains "Cancellation refund held as account
credit." A failed event insert aborts the cancellation, like the paid-path
CANCELLED decision (`INV-PAY-106`). A rolled-back attempt leaves neither credit
nor event, so a later retry or manual hand-back cannot claim credit never given.
Proven by `cancellation-credit-event.realdb.test.ts` and `member-credit.test.ts`;
`booking-narrative.test.ts` shows the outcome. Historical stray events are not repaired.

## INV-PAY-153

**Related: `INV-PAY-114`**, **`INV-PAY-034`**-`037`, **`INV-PAY-122`**,
**`INV-PAY-149`**.

- **A dead refund out of the group organiser's card is settled on Stuck States,
  never by a dashboard refund** (#4851; owner decision 10 Nov 2026). Both kinds
  are listed whole: per-joiner (`organiser_child_refund_*`,
  `organiser_card_appeal_refund_*`) and pre-#3653 whole-group
  (`group_settlement_refund_recovery_*`). No Nothing left owed, no part close.
- **Paid another way** (`closeGroupCardRefundPaidAnotherWay`; finance:edit, a
  note) reads the organiser's PaymentIntent before locking. Unreadable,
  or a moved intent or settlement under the lock: 409, no writes. Per-joiner,
  paid, part refunded and refunded match. Its payment: `INV-PAY-195`.
  - Per-joiner: a live refund under the row's key is recorded by the
    executor's record step; nobody is paid again. A live unkeyed refund of the
    same amount: 409. Else the bank payment: the child's mirror, a COMPLETED
    hand-back, its `BANK_REFUND` line, `REFUNDED` (not on an appeal), no
    `PaymentRefund`; updates settlement status (`INV-PAY-195`). Refused during cancellation.
  - Whole-group: its one unkeyed refund: flip, mirrors with card
    notes. Already refunded: finish mirrors. No refund: flip, mirrors
    without card notes under `legacyGroupRefundPaidByBank`'s note (plan
    lines `BANK_REFUND`), and a lineless record per joiner
    (`:child:<booking>`). Another live refund: 409.
    Stale split: `INV-PAY-197`.
  - **Xero** (#5267, 20 Nov): each record takes `INV-PAY-122`'s bank note on
    its joiner's invoice, in-transaction; notes total the bank refund; no
    email. All outcomes audited.
- **Try the card again** (`tryOrganiserChildCardRefundAgain`) re-arms only a
  per-joiner row, marked `rearmedAt` (audited recovery), sending nothing. It refuses (409) an unreadable intent, a
  live refund under its key, an unkeyed one of its amount, or a moved amount;
  after a refused key it waits out Stripe's window (`organiserChildRearmAt`).
- **One row, one winner**: `lockDeadCardRefundRow` (`accept`) and
  `deadRowClaimWhere`. No new lock key.
- Limit: Stripe can still refund after the bank payment. Group refunds miss
  the paid-back-twice list.
- Proven by `card-refund-group-settle.test.ts`, its `.realdb` suite and
  `dead-card-refunds-panel.test.tsx`.

## INV-PAY-169

**Related: `INV-PAY-149`**, **`INV-PAY-153`**, **`INV-PAY-122`**,
**`INV-PAY-166`**, **`INV-PAY-145`** (Stripe read first).

- **A dead card refund no Stuck States button settles gets one written,
  tested developer repair that moves no money and writes nothing to Xero**
  (#5268): `repairDeadCardRefund` (`pnpm run card-refund:dead-row-repair`).
  It repairs the record so a button settles it, or closes a row owing
  nothing. Each developer pointer names its procedure.
- **The journal moves with the row.** Where the row's refund debt is live,
  the cents the row stops owing leave it (part withdrawal, no cash), so the
  nightly money check agrees. Refused on a reservation or prior disagreement.
- **A, owed lowered.** A superseded refund whose charge holds less than it
  owes (payment not below charge), with no plan or one unsent slice there, drops
  to what the charge holds; `supersededCloseShortfall` routes the close, the
  hint and A. Only where Stripe's refunds on the charge are the app's and
  total its refunded figure, no failed-later refund is unpaid, and "Paid
  another way" would accept it. A gap refund another row owns needs
  `--acknowledge-other-refunds <cents>` equal to that share.
- **B, closed.** A row owing nothing, with no Stripe refund matched, closes
  to `SUCCEEDED` only where Stripe and the app agree on every charge and the
  Xero dry run finds nothing above information.
- **C reports**, never writes: organiser-card rows (#4361 stage 3), a legacy
  whole-group plan (`INV-PAY-197`), a payment short of both row and charge (#5656),
  a row on another booking (unreachable).
- **Dry run unless `--apply`**, which needs a note and a member as actor,
  both audited. Stripe and Xero are read outside the transaction; the write
  takes `lockDeadCardRefundRow` and `deadRowClaimWhere` (A also on
  the amount read). No new lock key. Re-applying writes nothing.
- Proven by `card-refund-dead-row-repair.realdb.test.ts`, its unit test and
  `card-refund-developer-census.test.ts`. Procedures:
  [`MAINTENANCE.md`](../MAINTENANCE.md#repair-a-card-refund-stuck-states-cannot-settle-5268).

## INV-PAY-154

**Related: `INV-PAY-128`** (a refusal never loops), **`INV-INT-032`** (an
alert nobody received answers 500).

- **A disputed capture is never refunded, nor credited by a cancel or an
  edit** (#4911, #5061). While its dispute is OPEN or LOST, no
  card refund issues, no paid cancel or price-lowering edit credits the
  account. One WON, or closed with no funds taken, holds nothing.
- **One read**, `disputedCaptureCents` (`stripe-dispute-hold.ts`):
  `processRefund` before every Stripe call, a refund before reserving, a paid
  cancel in its claim, an edit in `applyPaymentAdjustments`.
- **Handed to the treasurer.** A paid cancel, or an edit's whole reduction,
  raises one `CANCELLED_BOOKING_HAND_BACK` task naming the dispute, and tells
  the member. An officer review refuses credit.
- **A refused refund stops**: its recovery row goes to the treasurer at once
  (`unretryableRecoveryCause`); a late capture's is held, never redelivered.
- **One record per dispute**, merged under its row lock: replays change
  nothing, older events never overwrite newer, closed never reopens.
- **Finance alerts**, unmuteable, once ever: open, close, and LOST
  then WON (reverse the Xero loss; the hand-backs it touched).
- **No money moves**: no refund, credit, own `Payment` total or Xero posting
  (by hand: `DEPLOYMENT.md`). A booking sharing its credit note is recounted
  (`INV-PAY-126`). One journal effect, a hand-back's R05: withdrawn when
  an officer dismisses or reduces it for a LOST dispute, posted again when an
  officer, or the app on a late WIN, reopens it (#5197; a reduction is only
  named).
- Limits: a dispute recorded after a cancel's or edit's read is unseen; a
  joiner's reduction owed to the organiser's card is refused only at
  `processRefund`; a task raised before a win stays with the treasurer.
- Proven by `stripe-dispute.test.ts`, `admin-stripe-dispute-alert.test.ts`,
  `cancel-refund-method.test.ts`, `manual-refund-task.test.ts`,
  `stripe-dispute-cancel.realdb.test.ts`, `stripe-dispute-edit.realdb.test.ts`,
  `stripe-dispute-late-win.realdb.test.ts` and
  `xero-booking-edit-settlement.test.ts`.

## INV-PAY-156

**Related: `INV-PAY-149`** (the dead card refund list), **`INV-SSOT-004`**
(one instrument per figure).

- **A Stuck States signal names the records behind its count** (#4959). The
  cancelled bookings with an unrecorded refund, the three recovery-operation
  signals, the two stale group settlements, the undelivered bank transfer
  amount alerts and the bookings with unnamed guests each carry named rows: the
  booking reference and owner (`bookingDetailRow`), a short summary and a link
  to the booking. The hosting-cover rows use the same row shape.
- **The rows are read with the count's own filter.** Each signal's `where` is
  one named builder (`cancelledRefundUnrecordedWhere`,
  `staleProcessingRecoveryWhere`, `overduePendingRecoveryWhere`,
  `PAYMENT_RECOVERY_EXHAUSTED_WHERE`, the exhausted alert marker filter, the
  unnamed-guest filter), so the list and the count cannot disagree. At most
  `STUCK_STATE_DETAIL_ROW_CAP` (50) rows show, and the page says how many more.
- **The gates fail closed.** Payment rows show names and money, so
  `getStuckStateDashboard` reads them only when the caller passes both
  `viewerCanViewMembership` and `viewerCanViewFinance`; unnamed-guest rows need
  the first. Either flag left out means no rows and no row read; the count,
  severity and **Open** link stay for every Support viewer (#2823).
- **Open goes where the records are:** the signal's rows on the page (an anchor
  the hub registry mints), or Background Jobs for operations still retrying. A
  row Card refunds Stripe gave up on also lists says to settle it there.
- Read-only: no count, severity, Refunds owed, Net Collected, health check,
  lock or transaction changes.
- Proven by `stuck-state-dashboard.test.ts`, `named-rows.test.tsx`,
  `admin-hubs-registry.test.ts` and
  `stuck-state-cancelled-unrecorded.realdb.test.ts`.

## INV-PAY-157

**Related: `INV-PAY-154`** (the treasurer task a dispute raises),
**`INV-LOCK-001`** (the global tier).

- **A disputed card payment's hand-back closes by its lost disputes** (#4516,
  owner decisions of 15 and 18 Nov 2026). The rule covers a cancellation's own
  hand-back and a dispute-held edit's alike (`isDisputeLossHandBack`).
- **Lost cents are applied once per payment, oldest refund first.** The
  payment's LOST dispute cents, less what its dispute-loss hand-backs already
  applied (a dismissed task all it was raised for, any other its reductions),
  go to its OPEN tasks oldest first; a task gets what is left after every
  older open task's whole still-owed amount. One function answers
  (`disputeLossAvailableToTask`), so the sum written off never exceeds what
  was lost.
- **What the share allows.** It covers what is still owed: Dismiss. It covers
  part: Reduce by exactly that share, the rest still owed. Either withdraws
  the hand-back's R05 by exactly those cents. Mark paid is refused while the
  task has a share. An OPEN dispute on the payment refuses Dismiss and Reduce;
  a WON one leaves the task payable. A lost dispute lets an edit's hand-back be
  dismissed after its booking was cancelled.
- **Serialised, order-independent.** Dismiss and Reduce take `lock(1)`, the
  booking row, the Payment row, then re-read; Mark paid reads under `lock(1)`,
  and a dispute's move to WON takes it first (#5197). Applying x to an older
  task leaves every other share; one task's second officer meets the claim.
- Limit: a dispute-loss task dismissed for another reason (by older code) still
  counts all it was raised for. A $50 edit refund dismissed while the dispute
  was open, then a $150 cancel refund with $150 lost: the cancel is reduced by
  only $100 (`DEPLOYMENT.md`).
- Proven by `manual-refund-task-dispute-loss.test.ts`,
  `manual-refund-task.test.ts`, `manual-refund-task-dispute-reduction.test.ts`,
  `edit-refund-hand-back.test.ts` and `dispute-loss-hand-backs.realdb.test.ts`.

## INV-PAY-158

**Related: `INV-PAY-055`** (the attempt ledger), **`INV-PAY-089`** (replay
window), **`INV-LOCK-001`** to **`INV-LOCK-003`**.

- **A saved-card claim is durable and recovered** (#4993). Every saved-card
  PENDING -> CONFIRMED claim stamps `Booking.savedCardClaimAt` in its guarded
  write; every release and every PAID promotion
  (`settleBookingPaymentInTransaction`) clears it in the same write. A claim
  whose process stopped mid-charge, or whose release failed, keeps its marker.
- **Recovery** (`recoverStaleSavedCardClaims`) runs first in each
  `confirmPendingBookings`. Under global `lock(1)` then the lodge key it
  re-reads, and hands back to PENDING only a booking still CONFIRMED whose
  marker is older than 30 minutes, with a Stripe payment that moved no money
  (PENDING, or FAILED once a decline's `payment_failed` webhook reconciled it;
  never PROCESSING) and no captured row. The hold becomes the marker time (the
  original hold is not stored), so the ordinary pass treats it as an elapsed
  hold, bump included. Beds are reconciled, the
  marker is cleared by a marker-guarded write. It calls no provider and writes
  no attempt row: the ordinary pass replays the attempt by its own key, or
  begins a fresh one after a definite failure. An unmarked CONFIRMED booking is
  never touched.
- **Releases share one helper** (`runSavedCardClaimRelease`): explicit 5 s / 10
  s budget, one retry on P2028/P2034, outcome returned as data. A final
  failure writes an awaited critical `booking.saved_card_claim_release_failed`
  audit row; a recovery writes `booking.saved_card_claim_recovered`.
- Proven by `saved-card-charge-claim.test.ts`, `cron-confirm-pending.test.ts`
  ("#4993"), `saved-card-claim-marker-census.test.ts`, both route suites and
  `saved-card-claim-recovery.realdb.test.ts`.

## INV-PAY-159

**Related: `INV-PAY-119`**, **`INV-PAY-150`**, **`INV-PAY-154`**,
**`INV-MONEY-037`**.

- **Cover is decided from a booking's cash records, by one reader**
  (#4069). Status is lifecycle, never proof of payment: CONFIRMED can owe it
  all, and PAID with a part-refunded payment can be covered.
  `readBookingCashCover` answers `covered`, `owes`, `organiser_pays` or
  `unknown`.
- **Owed** is `bookingAmountOwedCents`, credit read once. **Held** is Net
  Collected's cash half (`getNetCollectedCashParts`): captured cash less
  recorded refunds, open hand-backs, unpaid card refunds and late captures,
  each capped. A refund comes off once, owed or paid. A superseded capture
  being returned is never cover: until its refund row exists its in-flight
  cancel row owns it (`supersededCaptureHeldBack`).
- **Evidence.** The payment counts only where its captured
  `PaymentTransaction` rows agree with it, never a PENDING or PROCESSING face
  amount. Back-filled history, a stored-figure bank receipt, unproven
  refunds, an open or lost dispute (the organiser's combined capture
  included), a booking not live and an organiser share the frozen settlement
  cannot prove answer `unknown`, which no caller turns into paid, unpaid, zero
  due or a personal demand.
- **A refund the price does not reflect** (ALP-1058): a dashboard refund
  no app row sent, or an edit review's, leaves a shortfall `unknown`.
- **Group children.** An organiser-settled child counts only the share
  `planGroupChildLines` proves, never the parent's cash. A joiner the
  organiser pays for, and a bank-paid child's later rise, are
  `organiser_pays`: the member is never asked.
- It writes nothing, locks nothing, calls no provider and reads through the
  caller's client, in one `withReadOnlySnapshot` with its neighbours,
  never the ledger balance or `readBookingAmountOwed`. Ledger M11 (#4523)
  extends this reader; nothing adds a second.
- Callers: `INV-EXCEPT-031`'s email, the narrative (`INV-PAY-177`).
  Status-deciding surfaces:
  [`paid-from-cash.md`](../design/paid-from-cash.md).
- Proven by `booking-cash-evidence.test.ts`, its `.realdb` twin,
  `booking-exception-approved-interleaving.test.ts` and
  `amount-owed-one-home.test.ts`; each `PAID` writer's Payment row, per
  function, by `booking-sale-status-writer-census.test.ts`.

## INV-PAY-160

**Related: `INV-PAY-117`** (the edit's by-hand refund), **`INV-PAY-146`** (the
edit's card refund debt).

- **An edit refunds a card only where Stripe holds a record to refund
  against** (#5212, owner decision of 18 Nov 2026). When a date change, batch
  edit, guest removal or acceptance re-price lowers a card-paid booking whose
  payment names no Stripe intent, on itself or on a captured charge, the
  reduction goes back as an Internet Banking payment's does. The edit raises
  `INV-PAY-117`'s officer refund task and the member is told the club will
  refund them by bank transfer. No card refund is promised: the journal's only
  refund payable (R05) is the task's own, no recovery row is written and
  Stripe is not asked. Xero records a refund not made through Stripe.
- **One rule decides it.** `bookingHasCardToRefund`
  (`src/lib/refundable-card-intent.ts`) answers the settlement
  (`editReductionRefundsToCard`, in `applyPaymentAdjustments` under the
  door's locks, and the quote's `refundByBankTransfer` label). The debt's
  writer (`enqueueLedgerRefundRecovery`) reads the intent that rule is built
  on (`readRefundableCardIntentId`), so they cannot disagree about a payment
  none has changed.
- **A reserve that cannot write its debt rolls the edit back.**
  `reserveBookingModificationCardRefund` lets no edit stand on
  `NoRefundPaymentIntentError`: a refund payable is posted only with its
  recovery row behind it.
- **Unchanged.** A joiner the group organiser paid for by card is refunded from
  the organiser's combined payment, which holds the intent (`INV-PAY-114`). A
  reduction taken as account credit is still credit. A price increase is not
  read.
- Entries posted before this rule are not rewritten.
- Marking that task paid back: `INV-PAY-171`.
- No new lock, key or order (`INV-LOCK-001` through `INV-LOCK-003`).
- Proven by `edit-refund-no-stripe-record.test.ts`,
  `organiser-child-refund-edit.test.ts`,
  `guest-acceptance-reprice-settlement.test.ts`,
  `booking-modification-refund.test.ts` and
  `modification-refund-prepersist.realdb.test.ts`.

## INV-PAY-161

**Related: `INV-PAY-001`** (manual provenance), **`INV-PAY-038`** (one
settlement body), **`INV-PAY-040`** (the manual capacity refusal),
**`INV-CAP-040`** (the import's beds).

- **An imported paid booking is settled outside the app, once, in the
  transaction that creates it** (#5005). A future stay a club sold and was paid
  for before it moved in is written by the booking import
  (`src/lib/booking-import/`) at the amount the club received, which is also its
  stored price, and settled through `settleImportedBookingInTransaction`: a
  sibling entry point that runs the one settlement body
  (`settleAndPostBookingReceipts`) inside the import's transaction, with the
  imported total as the expected amount. The body still derives the amount
  under its locks. No copy of the body exists.
- **It is a cash settlement.** The payment carries source `INTERNET_BANKING`
  and the manual provenance columns, with a note naming the batch and the
  Booking Ref; the ledger posts `CASH_RECORDED` and the journal its receipt. No
  new payment source, line kind or journal account.
- **A free stay is not settled.** A booking whose amounts total $0.00 takes the
  zero-price confirmation a $0 create takes: the shared
  `createZeroPriceConfirmationPayment` row, PAID, then
  `postStoredBookingConfirmationLedgerLines`. A blank amount is a missing
  amount, never zero.
- **The import produces no Xero document, Stripe object or email**, and writes
  no recovery row. The hosting drain still runs after commit (`INV-HOST-039`).
- **Afterwards the booking is a cash booking**: cancelling raises the by-hand
  refund task of `INV-PAY-044`, and the invoice choke point refuses it on its
  manual provenance.
- Limit: part-paid rows are refused ("part-paid bookings cannot be imported
  yet") until #5008. Reversing a batch is `INV-PAY-164`; giving a cancelled
  imported booking's refund as account credit is `INV-PAY-165`.
- Proven by `booking-import-parse.test.ts`, `booking-import-plan.test.ts`,
  `booking-import-plan-decisions.test.ts`, `booking-import-write.test.ts`,
  `zero-price-payment-call-sites.test.ts` and `booking-import.realdb.test.ts`.

## INV-PAY-164

**Related: `INV-PAY-045`** (manual reversal), **`INV-PAY-161`** (the import).

- **A batch reversal takes back only the imported bookings nobody has
  touched** (#5005). Untouched: still `PAID`, the stay not started, no
  `BookingModification` and the imported price, no refund, no refund task of
  any status, no card transaction or intent, no Xero invoice or operation, and
  the payment as imported. `importedBookingTouches` is the one reader, for the
  preview and the writer. A touched booking is kept and named.
- **Two existing writers, no copy.** A paid stay goes through
  `reverseManualBookingPayment`, whose `beforeReverse` hook re-checks under its
  locks and claims the import row `REVERSED` with a status-guarded update, so
  row and money move together. A free stay claims its row under lock(1) and the
  lodge key. `cancelBooking` then cancels with no email. Before it runs, the
  booking is re-checked as step 1 left it (stage `reversed`); its `refuseRefund`
  option refuses under its own locks if there is money to give back.
- **Resumable, safe twice, never stalled.** The batch is claimed `REVERSED`
  once. A `REVERSED` row whose booking is not cancelled is finished next run. A
  bounded call returns a cursor (`nextAfterLineNumber`) past the rows it tried,
  so kept rows never block the rest. A reversed batch's file cannot be
  confirmed again; a reversed row frees its Booking Ref.
- **Both censuses stay clean**; nothing goes to Xero, Stripe or any inbox.
- Proven by `booking-import.realdb.test.ts` and `booking-import-routes.test.ts`.

## INV-PAY-165

**Related: `INV-PAY-044`** (the by-hand task, amended here),
**`INV-PAY-161`** (the import), **`INV-PAY-099`** (no reopen once completed),
**`INV-LOCK-002`** (the order).

- **A cancelled imported booking's refund may be given as account credit**
  (#5005 child D, owner decision O1, 11 Nov 2026). Cancelling still raises the
  by-hand task of `INV-PAY-044`; on Money to settle the officer then picks
  "Mark paid back" or "Give as account credit", at the same amount.
- **Only that task.** The cancellation's own hand-back, on the payment the
  import recorded, of a member-owned booking whose import row is `IMPORTED`
  (`importedRefundCreditRefusal`, the one rule the writer and the queue's
  offer ask). Every other cash booking keeps `INV-PAY-044` unamended.
- **One transaction, the completion's locks**: `lock(1)`, the booking row,
  the member's credit ledger, the Payment row. The task is claimed `OPEN` ->
  `COMPLETED` on its status and the amount shown, so it is settled one way
  only; a lost claim writes nothing. Then the refund is allocated against the
  payment, the credit written by `createCancellationCredit` (its ledger line and
  `CREDITED` event), the task's `settledAsCreditId` set, and the journal's
  refund debt withdrawn exactly: no bank refund is owed, and the credit's
  own R09 posts with it, or waits for M9 where that door skips it.
- **The Xero account-credit note** every account credit carries is queued in
  the same transaction when the Xero module is on, and not otherwise. After
  commit the member is emailed (`imported-refund-credited`).
- **Both censuses stay clean.** The hand-back census reads a task with
  `settledAsCreditId` as paid by credit, so it expects no bank payment (R14).
- Proven by `booking-import.realdb.test.ts`,
  `member-money-hand-back-census.test.ts`,
  `admin-manual-refund-task-account-credit-route.test.ts` and
  `manual-refund-task-queue-imported-credit.test.tsx`.

## INV-PAY-162

**Related:** **`INV-MONEY-035`** (credit rows are insert-only),
**`INV-LOCK-002`** (sorted member keys), **`INV-PAY-023`** (a lot with no
Xero note mints one when spent), **`INV-CONFIG-008`** (the Exempt line).

- **Opening credit posts once, from one approval** (#4988): a moving-in
  club's balances, in one CSV. Preview writes nothing: it matches each row to
  one current member, refuses a member named twice or the posting admin
  (two-person control), totals the cents, and offers a batch key only when no
  row is in error. A member holding credit from an unreversed batch is in
  error, rechecked under the locks, so a corrected file never credits twice.
- **The key is the claim.** It hashes what the file posts (member, cents,
  description, sorted). Confirm re-previews and refuses unless key and total
  still match; the `OpeningCreditBatch` row's unique key then claims it: a
  second confirm posts nothing.
- **One transaction**: the batch row, one `ADMIN_ADJUSTMENT` credit per member
  under that member's `lockMemberCreditLedger` (sorted ids), and one `payment`
  audit row with the total. No email, Xero document or Stripe call.
- **When spent in Xero** (owner, 16-17 Nov 2026), the minted line is coded to
  the optional `openingCredits` liability mapping as an Exempt line
  (`INV-CONFIG-008`), never merged into an income line. Unmapped, it is coded
  and taxed as `hutFeeRefunds` verbatim (`INV-INT-021`), the note
  byte-identical; never goodwill.
- **Reversal is whole-batch**, only while every credit is wholly free: its lot
  untouched, the balance covering it, its members' negative-row count
  unchanged since posting (counted under the locks, not timestamps), and no
  Xero-noted credit consumed. It claims the batch with a `reversedAt`-guarded
  `updateMany`, then posts one negative row per credit. One spent credit
  refuses it, writing nothing. A reversed batch's credits are no longer lots
  (`creditLotWhere`).
- Proven by `opening-credit-csv.test.ts`, `opening-credit-batch.test.ts`,
  `opening-credit-routes.test.ts`, `goodwill-write-off-account.test.ts` and
  `opening-credit-batch.realdb.test.ts`.

## INV-PAY-163

**Related:** **`INV-PAY-047`** (the census verdict), **`INV-PAY-119`** (worth,
and what the primary invoice bills), **`INV-PAY-136`** (the edit's claim),
**`INV-MOD-042`** (the fee).

- **An unlinked Internet Banking increase is asked for and billed on the
  primary invoice** (#5288; owner, 20 and 28 Nov 2026): a paid Internet
  Banking booking that credit paid in full, no primary invoice linked.
- **Doors.** Every edit door reads `xeroBilledIncrease` (guest
  add: #5529).
- **Who.** `mayBillIncreaseOnNewPrimaryInvoice`
  (`primary-invoice-bills-increase.ts`): an increase, no card ask, settled
  status, captured payment status, Internet Banking source, no invoice link,
  no bank cash recorded, not settled outside the app, not an organiser's
  place. Bank cash stays `unasked`, for the treasurer: the invoice would
  re-bill it.
- **The ask.** `primaryInvoiceDueCents`: what that invoice will show as due,
  price plus every recorded fee less the applied credit the engine allocates
  (`unallocatedAppliedCents`), never one edit's increase. Nothing
  due: no ask, no invoice. "Booking Modified" names it as the amount now due
  (`internetBankingAskNote`), with the reference; unsent,
  `sendSilentEditPaymentRequest` asks instead, at once
  (`INV-LOCKOUT-073`). A linked edit keeps "additional" (`INV-PAY-170`).
  Nothing is minted.
- **The bill.** The edit queues the primary invoice unemailed
  (`XERO_INVOICE_EMAIL_ASKED_BY_EDIT`: Xero's email precedes the allocation,
  showing the gross; an earlier `PENDING`/`RUNNING`/`FAILED` create takes it,
  unless resolved by hand, #5603), then, behind it only, the
  applied-credit allocation. Never a supplementary invoice without a link. Xero
  off: nothing queued/marked, F20's $0 invoice too; the email goes
  (`INV-INT-040`).
- **Once.** The edit's claim on the unlinked row (`INV-PAY-136`) puts its fee
  on that invoice or, where its create read the booking first, on the create's
  one gap invoice. A later, linked edit gets a supplementary invoice.
- **Locks.** None new: the credit read follows the edit's locks; enqueues
  follow commit.
- Pinned by `ib-unlinked-fee-ask.realdb.test.ts`,
  `ib-unlinked-guest-add-ask.realdb.test.ts`,
  `booking-primary-invoice-claim.test.ts`,
  `xero-booking-edit-settlement.test.ts` and `booking-ledger-census.test.ts`.

## INV-PAY-166

**Related:** **`INV-MONEY-037`**, **`INV-MONEY-031`** (the censuses),
**`INV-PAY-047`** point (3), **`INV-LOCK-001`**.

- **Both booking money censuses run nightly, read-only** (#4910). The
  `booking-money-census` job (05:30 club time) calls
  `censusBookingLedgerProjection` and `censusBookingMoneyReconciliation` as
  they are. It reads the zone and `journalInactive` outside the snapshots,
  takes no lock, repairs nothing, writes only its `CronJobRun` row
  (verdict, counts, up to 20 booking ids per class), alert claims in
  `AlertCooldown`, and email rows.
- **Only drift is emailed, once** (owner decision, 28 Nov 2026). A finding
  is a census class on a booking, or one refund debt below zero or unbalanced
  between members (`REFUND_PAYABLE_UNBALANCED`, #5668), keyed by the debt and
  marked repairable or not; one admin email names each new drift finding, never
  again. One instance at a time runs the alert step; another skips it. Known
  classes are never emailed. A send that reached nobody is retried; its run
  warns on Background Jobs.
- **No acknowledgements on the server.** Drift
  (disagreements, coverage gaps, integrity findings, any other closed-gate
  reason) is a critical Stuck States item; known-class instances are an
  info item outside the sidebar's count; `NOTHING_CAPTURED` and
  `REFUND_MIRROR_CREDIT_ALLOCATION` are not listed (#6181).
- **A check that stopped never reads as clean.** A failed or stale latest
  run (the cron-health classifier's answer) shows "Money check did not run",
  beside the last good run's findings, without the error text.
- **The credit faults are on Stuck States too.** Negative member credit
  balances and cancelled bookings still holding applied credit are each an
  item, read as the credit reconciliation reads them; that job still reports
  both to Sentry, healing nothing.
- **Still operator-run:** the full report and the owner's `--acknowledged`
  file (`pnpm run booking-ledger:census`), `--fail-on-gap`, and every repair.
- Named rows need membership and finance view (`INV-PAY-156`).
- Proven by `cron-booking-money-census.test.ts`,
  `stuck-state-money-signals.test.ts`, `stuck-state-dashboard.test.ts` and
  `cron-booking-money-census.realdb.test.ts`.

## INV-PAY-167

**Related:** **`INV-PAY-017`**, **`INV-PAY-019`**, **`INV-PAY-168`**.

- **Credit backed by a Xero overpayment or prepayment is spent as an
  allocation of that document and handed back when the booking's credit is
  restored** (#5204; owner, 17 and 18 Nov 2026). It never mints a credit note.
- **The slice.** One `MemberCreditCashAllocation` per backed lot
  (`MemberCredit.xeroCashCreditId`) and booking. `heldCents` covers the
  invoice. `returningCents` is neither cover nor free credit until Xero
  confirms the removal. `generation` rises on each confirmed change and keys
  every allocation request (`cashSliceIdempotencyKey`).
- **The spend**, in the applied-credit allocation or a card booking's
  invoice operation: read the document, allocate, record it.
- **The hand-back.** `restoreCreditFromBooking` and the give-back call
  `markCashSlicesReturning` in the restoring transaction. Held cents move to
  returning, oldest slice first, up to the cents restored; each is attributed
  to its restoration row (`MemberCreditCashReturn`) and counted once
  (`cashCentsDrawnByLot`); one `APPLIED_CREDIT_CASH_RETURN` operation is
  queued, keyed by that row. Cents the club keeps stay allocated. A zero
  restore returns nothing; a repeat cancel adds nothing. A captured cancel
  before the first plan is handed back by that plan.
- **The return** deletes the allocation in Xero, reads back, clears the
  returning cents, then re-allocates kept cents under the raised generation.
  Every step resumes after a crash.
- **Nothing overtakes it.** While a return on the payment is unfinished, no
  modification credit note on the booking is built, and no allocation plans a draw only
  returning cents could fund. A return waits for a running allocation,
  deallocation, return or card invoice operation on its payment.
- A return queues a note clearing its cents unless the restore's caller
  raises one (`callerClearsInvoice`).
- **Locks.** No new key. Slices are written under `lockMemberCreditLedger`,
  except the spend's guarded stamp; Xero calls run outside transactions.
- Pinned by `xero-cash-credit-allocation.test.ts`, `member-credit.test.ts`,
  `xero-cash-credit-allocation.realdb.test.ts` and
  `xero-cash-credit-spend-race.realdb.test.ts`.

## INV-PAY-168

**Related:** **`INV-PAY-167`** (the spend and the return), **`INV-PAY-017`**
(the clearing note), **`INV-INT-025`** (retry authority).

- **An overpayment spend or return Xero would refuse stops for finance and is
  never worked around** (#5204; owner, 17 and 18 Nov 2026). No credit note is
  minted in its place, and no clearing note passes a return that has not
  succeeded.
- **The refusals**, each a named `lastErrorCode` on a FAILED operation
  (`xero-cash-credit-refusal.ts`). A spend whose document is on another
  contact than the invoice (`CASH_CREDIT_CONTACT_MISMATCH`) or no longer holds
  the cents (`CASH_CREDIT_EXHAUSTED`): both are found by reading the document
  first, so nothing is pushed. A spend Xero itself refuses
  (`CASH_CREDIT_SPEND_REFUSED`). A return Xero refuses for a locked or closed
  period (`CASH_CREDIT_RETURN_PERIOD_LOCKED`) or for any other stated reason
  (`CASH_CREDIT_RETURN_REFUSED`).
- **The words.** A locked or closed period reads exactly: "Xero could not
  return this credit because the accounting period is locked or closed.
  Finance needs to resolve this in Xero, then retry. The invoice has not been
  cleared." Any other refusal shows Xero's own reason.
- **One judgement, two readers.** `cashCreditProblemsForBooking`
  (`xero-cash-credit-problems.ts`) reads the app's records, never Xero: a
  return that failed; cents returning with no return left to run; a spend
  that failed; a document whose later reading is short of the held cents; an
  allocation still recorded on a returned slice. The finance queue lists each
  under **Needs attention** and keeps a flagged document listed at a zero
  balance. The repair check reports `CASH_CREDIT_RETURN_FAILED`,
  `CASH_CREDIT_SPEND_UNCONFIRMED` and
  `CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED`.
- **Retry is an officer's.** The repair check offers the retry of an
  operation carrying one of these codes but never auto-applies it
  (`buildRetryAction`), and proposes no clearing note while a return is
  unfinished or a slice has returning cents.
- Pinned by `xero-cash-credit-problems.test.ts`,
  `xero-cash-credit-allocation.test.ts`, `xero-booking-repair.test.ts`,
  `xero-cash-credits-read.test.ts` and
  `xero-cash-credit-allocation.realdb.test.ts`.

## INV-PAY-170

**Related:** **`INV-PAY-163`** (the unlinked increase), **`INV-PAY-148`** (the
organiser's extra invoice), **`INV-LOCKOUT-073`** (the notify choice).

- **A linked Internet Banking increase's invoice is said to follow, and its
  number is sent** (#5528; owner, 27 Nov 2026, "invoice to follow"). It is
  billed on a supplementary invoice the outbox raises after commit.
- **The edit's email** asks for the addition with the booking's reference and
  says a separate invoice will follow (`internetBankingAskNote`, HTML and
  editable body), naming no number; `{{xeroInvoiceNumber}}` is empty. With
  Xero switched off it is not promised; if still connected, its notice follows.
- **The number.** Once Xero has the invoice, `createXeroSupplementaryInvoice`
  queues `booking-change-invoice` to the owner: number (`xeroInvoiceDisplayName`),
  amount, reference, and that an early payer need not pay again. Keyed on the
  Xero invoice id and queued before the row completes, so a replay sends
  nothing more and a failure's retry sends it.
- **Who.** An invoice raised unpaid on an Internet Banking booking, not an
  organiser's place, for a change never asked of a card
  (`changeCardAsksWhere`: an unstamped card ask since the change counts, a
  released-credit request does not). Not a gap invoice the #4494 overlap
  downgraded, nor one on a booking cancelled while queued.
- **Always sent**, as a payment instruction, outside the notify choice; the
  "No emails" switch still withholds it.
- **The booking page's** Internet Banking card names each change invoice with
  its amount, billed apart from "Amount due" (`readBookingChangeInvoices`), or
  says one will follow while Xero is on (`CHANGE_INVOICE_FOLLOWS_SENTENCE`).
- **Unchanged:** the unlinked increase (`INV-PAY-163`).
- Pinned by `ib-unlinked-fee-ask.realdb.test.ts`,
  `booking-change-invoice-email.test.ts`, `xero-supplementary-invoices.test.ts`,
  `booking-modified-email-money.test.ts`, `booking-ib-change-invoice-card.test.tsx`
  and `booking-supplementary-invoice-identities.test.ts`.

## INV-PAY-171

**Related: `INV-PAY-160`** (the hand-back it closes), **`INV-PAY-117`** (the
edit's by-hand refund).

- **A by-hand refund on a card payment with no card to refund closes by Mark
  paid back, and shows once in each record** (#5290, owner decision of 22 Nov
  2026): an edit's or cancellation's hand-back, and a guest removal's, date
  change's or batch edit's account credit. `bookingHasCardToRefund` alone
  decides there is no card.
- **The payment.** `seedUnevidencedCardCapture`, the one writer, records a
  succeeded card payment with no captured rows as one captured intentless row,
  under the Payment lock. An edit hand-back's raise calls it, so a later
  card capture counts beside it; the close takes the refund off non-card rows
  first. An allocation given a journal context (every hand-back close passes
  one) calls it for older tasks, an edit's account credit and a cancellation's
  part to check, whose dismissal records no money; otherwise it refuses.
- **The journal.** Its receipt posts with it, keyed by the row, in Stripe
  clearing for matching, once the charge is journalled. Its first poster
  collects what the charge still owes; R14 is funded from the rest. An
  allocation catches receipts up only on a payment whose intentless row
  predates it.
- **The booking ledger.** The completion posts one `BANK_REFUND` line where
  the raise recorded no card (`readNoCardRefundAtRaise`), whatever was
  captured since. A dispute-held hand-back recorded a card: none. Older tasks
  read the live rule.
- **Limits.** The receipt is dated when the row is written. A card captured
  before a hand-back's raise, or a rowless task's close (older, part to
  check), drops it from the recount (#5665). Account
  credit refuses there for a cancellation (#5661) or edit review.
- No new lock, key or order (`INV-LOCK-001` through `INV-LOCK-003`).
- Proven by `edit-hand-back-no-stripe-record.test.ts`,
  `member-money-receipts.test.ts`, `member-money-capture-writer-census.test.ts`,
  `modification-refund-prepersist.realdb.test.ts` and
  `dispute-loss-hand-backs.realdb.test.ts`.

## INV-PAY-172

**Related:** **`INV-ADDPAY-041`** (a void is terminal; `judgeRefundNoteWrite`),
**`INV-LOCK-002`** (Payment, then the link), **`INV-INT-003`** (no provider
call in a transaction), **`INV-PAY-196`**.

- **Only an operator retires a refund-note link whose note Xero cannot find**
  (#5233, owner decision 18 Nov 2026), never a sync or report. **Sync from
  Xero now** lists such a note (either role on the booking's payment); Finance
  edit retires it after a fresh sign-in (`retireRefundNoteXeroCannotFind`).
- **The operator confirms the organisation**: confirm stays off until they
  tick that the named, connected organisation is the club's. The retirement
  refuses unless the tenant still equals the one confirmed and one live read
  there answers not found. Finish recount after a reconnect may confirm
  another tenant, on the same read.
- **It is recorded as a void, by the void's code.** `creditNoteReadingLinks`
  and the shared second pass (`refundLinksForUncoveredPayments`) pick the
  links, not #4347's account-credit ones; `writeCreditNoteLinks` writes them
  DELETED; then `recountAfterCreditNoteReading`. Each carries
  `retiredNotFoundInXero`. Every #4162 sentence about such a note says it was
  retired because Xero does not hold it, never voided
  (`bankRefundVoidNoteEnded`). No new lock key.
- **Only an explicit Undo lifts it** (`INV-PAY-189`, owner decision #5678):
  a later live reading leaves a marked link retired. Sync offers Undo retirement,
  or Finish recount when owed; the closing recount cannot restore a cleared marker.
- Each attempt reaching the retirement writes an important `xero` audit row: ids, role, counted cents,
  both tenants on a Finish recount after a reconnect, and the totals and cover
  before and after of the operator's payment and each other payment whose
  figures moved or that only the recount reached (no earlier figures).
- Proven by `xero-refund-note-not-found.realdb.test.ts` (against the void
  twin), `xero-refund-note-not-found-route.test.ts`, `xero-sync-now.test.ts`,
  `bank-refund-void-follow-up.test.ts`, `bank-refund-void-answer.test.ts`,
  `xero-resolve-refund-note.test.ts` and `bank-refund-void-list-intros.test.tsx`.

## INV-PAY-173

**Related:** **`INV-PAY-167`** (spending backed credit), **`INV-PAY-168`**
(what finance sees), **`INV-INT-045`** (an officer's deduction).

- **A Xero overpayment or prepayment becomes member credit only through the
  two-person adjustment, capped, with no credit note** (#5204; owner, 17 Nov
  2026).
- **The request** names the document (`xeroCashCreditId`), no grant account.
  Finance edit; the document's contact must be the member's, its currency
  the club's.
- **Approval** by another admin reads Xero first; a failed read or
  outdated saved contact, date or total changes nothing. Under the member's credit key,
  then the document's (`lockXeroCashCreditDocument`), it refuses more than
  `conversionRoom`: Xero's balance, less converted credit Xero still holds,
  less earlier own-money grants; none while credit is returning. It writes one
  backed lot, queuing nothing.
- **Earlier grants** (`xero-cash-credit-earlier-grants.ts`): every approved or
  pending own-money grant (receipt and legacy account-less included) to the
  contact's member on or after the document's date counts net of deductions of
  its own credit ([INV-PAY-187]). Legacy own-money requests cannot
  be approved. The app's own receipts are [INV-PAY-174]'s: never
  converted, and nothing on the contact converts while one is unrecorded.
- **A deduction may take backed credit** (owner decision 3): last, or only the
  document it names ([INV-PAY-187]), as a document-stamped row; nothing goes to
  Xero. Returning cents are not
  deductible; no request both corrects a note and takes backed credit.
- **Out of step is shown, never fixed** (`xero-cash-credit-mismatches.ts`,
  from `conversionRoom`): app less than Xero after a deduction beyond a
  grant's excess; Xero less, zero included; credit on another
  contact after a merge; an earlier grant, in hold-back and possible-duplicate
  parts, pending first as duplicate, worded apart.
- **No expiry, no pay-out**: backed credit leaves only by spend, deduction or
  merge.
- Pinned by `member-credit.test.ts`, `admin-credit-deduction-plan.test.ts`,
  `xero-cash-credit-mismatches.test.ts`,
  `xero-cash-credit-backing.test.ts`,
  `xero-cash-credit-conversion-race.realdb.test.ts`,
  `xero-cash-credit-holder-merge-race.realdb.test.ts`,
  `xero-cash-credit-own-money-grant.realdb.test.ts`.

## INV-PAY-174

**Related:** **`INV-PAY-173`** (converting), **`INV-PAY-167`** (spending
backed credit), **`INV-PAY-168`** (what finance sees).

- **A credit of a member's own money is one receive overpayment the app
  creates in Xero, never a credit note** (#5527; owner decisions F1 and F2).
  Goodwill grants keep their note.
- **The request** names where the money arrived: the bank
  (`memberOwnMoneyReceiptAccount`, no default) or Stripe
  (`stripeBankAccount`). Both require explicit mapping. Identical pending requests are refused.
- **Approval**, under the member's credit key after the PENDING -> APPROVED
  claim, writes the lot and one `OWN_MONEY_OVERPAYMENT` operation keyed on the
  lot, cents and code, freezing account code, contact and club date. Open or
  converted documents require a current, audited different-money confirmation.
- **The member can spend immediately.** Until stamped, Xero allocation waits;
  no note is minted or deduction allowed. A stuck receipt leaves the booking
  invoice short until finance acts.
- **The worker** searches Xero by reference (`App credit <lot>`) before
  writing and adopts one exact live match. Several, only removed ones, or a
  mismatch (a posted one on another contact included) end PARTIAL for
  finance; nothing is created to clear doubt.
- **The stamp** writes the snapshot row with the lot and bank transaction
  first, then, under the owner's credit key then the document's, re-reads and
  stamps null -> id with the completion, all or nothing.
- **Spent like converted credit** ([INV-PAY-167]); no income at the grant.
  Never converted, even after a deduction; finance resolves that in Xero.
- **Flagged, not fixed**: a receipt unreconciled 30 days after its date; a
  like overpayment on its contact or its member's, same total, within 14 days,
  held back.
- Pinned by `xero-own-money-receipt.realdb.test.ts`,
  `xero-cash-credit-own-money-grant.realdb.test.ts`,
  `own-money-overpayment-payload.test.ts`, `member-credit.test.ts` and
  `xero-cash-credit-mismatches.test.ts`.

## INV-PAY-175

**Related:** **`INV-PAY-157`**, **`INV-PAY-117`**, **`INV-PAY-118`**,
**`INV-MONEY-049`**.

- **Dismissing a real bank or cash hand-back asks why, and records each answer**
  (#5355; owner decisions, 14 and 15 Nov 2026, on #4516).
  `handBackDismissReasons` is the one rule; a card shortfall's part to check
  and a disputed card payment's hand-back keep their own Dismiss. Every answer
  needs a note; none calls Stripe.
  - **Already paid another way**: Mark paid's completion and Xero note,
    unchanged.
  - **Member declined, the club keeps it**: DISMISSED as `CLUB_KEEPS`, then a
    close-out to booking revenue at the booking's tax (Q4), refused if the open
    debt differs. With R01 but no R05 it debits the receivable, unapplied;
    without R01 nothing posts. A second keep repeats the first's tax split. Not
    offered on an edit's (Q3). An appeal's reverses goodwill and debt (#5740).
    The member reads that they declined (Q1).
  - **Raised in error** (never "never owed", Q2): `RAISED_IN_ERROR`, the R05
    withdrawn exactly; the member reads it checked and closed.
  - **Never arrived** (late transfers only): `INV-PAY-188`.
  - **Not now**: only `setAside*`; it stays OPEN and owed.
- **Order**: `lock(1)`, booking row, Payment row, claim, then post; a lost
  claim writes nothing. "Not now" takes no lock.
- **Reopen** reverses a close-out or restores a withdrawn debt, clearing the
  outcome and set-aside; every closure claim clears the set-aside, a
  completion the outcome. An edit's (`INV-PAY-117`) or appeal's
  (`INV-PAY-118`) reopens only within the free cash; past it a cancellation's
  own reopens for that cash, task, debt and audit reduced, refused at none or
  by a late win. Uncapped: a cancellation's own with no capture, and a card
  shortfall's two parts. An older server's reopen (OPEN, outcome set) is
  finished by the next closure door before its claim.
- **Netting** reads OPEN tasks: "not now" still counts.
- Pinned by `hand-back-dismiss-reasons.test.ts`,
  `manual-refund-task-set-aside.test.ts` and
  `hand-back-dismiss-reasons.realdb.test.ts`.

## INV-PAY-176

Officers see, and can undo, automatic answers (#5535).

- One live `CardRefundDashboardAnswer` (`undoneAt` null) a refund.
- Automatic only with one candidate, no other unanswered outside-app
  refund's: an unmarked slice of its amount on this charge, its debt raised
  by the refund's whole second. Never off-charge or for an empty plan.
  Else a question; older than all debts, only a hold asks (`INV-PAY-186`).
- A refund marked anywhere, or closed debts used up, gets no other.
- A PROCESSING debt, or one re-sending a failed refund, stays a
  question. The runner holds on a live answer its plan lacks; INV-PAY-145's
  hold clears once adopted.
- An officer names the debt or "pays none", settling rows held
  (INV-PAY-190). An answered slice is never sent (INV-MONEY-048).
- **Owed:** one that "pays none", or was undone, fills a slice only by mark
  (`refundsPlacedByMarkOnly`).
- **Undo** (refused while PROCESSING) sends nothing, leaves a question. An
  open row's mark is cleared, or replaced by another that paid it.
  Refused if a paid debt then reads owed (`marksAnotherDebtOwed`), or, like
  "pays none", an open row leaves the list (`openDebtLeavesTheList`). A
  closed row stays so, its debt on a dead row
  (`card_refund_still_owed_answer-<answer>`), dated by
  `owedSince`; refused unless exactly the slice more is owed and INV-PAY-122
  could close it.
- A moved debt is owed once: the old row's late refund marks the new, even
  bank-closed; failed: `whereMovedDebtIs`. Refunded twice: `INV-PAY-185`,
  `INV-PAY-186`.
- **Told:** an automatic match stores its alert in-transaction
  (INV-INT-042), withdrawn if undone first.
- A later failure undoes the answer: an open debt re-plans, a closed one is
  owed on its own row (INV-PAY-142), whatever its metadata. A canceled one's
  mark clears unless owed elsewhere.
- `refund-answer:<id>` journals it through the slice's reservation; Undo
  reverses both once.
- Both lock the Payment row; an officer's, `lock(1)` first.
- Pinned by `card-refund-dashboard-answer.test.ts` and siblings.

## INV-PAY-177

**Related: `INV-PAY-159`**, **`INV-PAY-119`**.

- **The booking narrative says the money is in only where the cash cover
  says so** (#4069 stage 2). The booking page's headline and the public pay
  link's (`resolveBookingNarrative`) word a live or finished stay from
  `readBookingCashCover`'s answer. `covered` is paid on `PAID` or
  `COMPLETED`, and on `CONFIRMED` where a payment was taken (a capture before
  its `PAID` flip); otherwise nothing to pay. `owes` equal to the pay step's
  figure (nothing held: both are `bookingAmountOwedCents` in one snapshot) is
  payable on an unpaid status; any other `owes` is a balance quoting the
  cover's cents, never the price again. `organiser_pays` asks the member for
  nothing and never says confirmed. `unknown`, or no answer, names no amount
  and never "paid".
- **One snapshot.** Each loader reads the events, `readBookingAmountOwed`
  (`INV-PAY-119`) and the cover through `readBookingNarrativeMoneyFacts`
  inside one `withReadOnlySnapshot`, with the cancelled-only reads beside them. No lock, no write. The pay link's
  burn (cohort G2) stays on status.
- **Not a second paid reader.** `bookingPaymentTaken` (ALP-941) asks whether
  money was taken, gross; a cancelled booking's cover is `unknown`. Both build
  on `netCollectedPaymentTookMoney`. Live, it picks wording only. No
  payment event is told with none taken, before a mark-paid's reversal, or,
  if hand-recorded, once `manuallyMarkedPaidAt` is cleared (ALP-948).
- **A linked guest is told no money state.** On the booking page they see
  "Booking confirmed" only where the state says so: `paid`, `balance_owing` or
  `payment_unconfirmed` on a `CONFIRMED`, `PAID` or `COMPLETED` stay
  (`narrativeStayConfirmed`). `NARRATIVE_BANNER_AUDIENCE` holds every state's
  audience.
- **One tone per state** on both surfaces: `bookingNarrativeTone`
  (`booking-narrative-tone-one-home.test.ts`).
- **No pay card beside `organiser_pays`** (`resolveBookingDetailPayment`):
  every pay door refuses an organiser-settled booking. The card's other gates
  stay on status until stage 3.
- Pinned by `booking-narrative-cash-cover.test.ts`, its `.realdb` twin,
  `booking-status-banners-cash-cover.test.tsx`,
  `booking-detail-history-amount-owed.test.ts`, `payment-link.test.ts` and
  `amount-owed-one-home.test.ts`.

## INV-PAY-178

**Related: `INV-PAY-106`**, **`INV-PAY-135`**, **`INV-PAY-150`**.

- **A capacity race's cancel decides its own capture only** (ALP-1051).
  Its snapshot names the refunded intent (`paymentIntentId`);
  `isCaptureDecidedByCancellation` reads it for that capture alone, for the
  webhook and the Xero repair's late-capture finding (ALP-1053). Any other
  capture, such as a saved-card charge, is undecided by it. A pre-ALP-1051
  snapshot names no intent and decides the whole booking.
- **A late capture's automatic refund leaves cash another refund owes.**
  Before either webhook handler sends it (`refundLateCaptureFromOwnCharge`),
  `lateCaptureSliceFitsFreeCash` plans the slice on its own charge past what
  other open card refund rows and live superseded refunds owe there
  (`readCardPlanHeldBack`). If it does not fit, nothing is sent and the
  capture is held for a treasurer whatever the club's setting
  (`owedToAnotherRefundAutomaticRefund`).
- **So does the Xero repair's** (ALP-1052), each slice before any is sent,
  failing the action;
  a legacy plan-less one is refused, unlocked, while a card refund row owes on
  the payment (`readOpenCardRefundDebt`).
- The slice read takes `lock(1)`, then the Payment row; read-only, no new key,
  no Stripe call inside.
- **A redelivery finishes its first send.** Where the slice's Stripe key holds
  an open reservation (`isRefundReservationOpen`), it re-sends under that key
  unread. Limit: an unreserved slice redelivered after a
  lost Stripe answer is held for a treasurer once another row owes on the
  charge.
- **Its reservation holds its charge** for every door but its own sender
  (ALP-1054). Limit: versus a door planning there before it reserves (a
  repair's later slice: across earlier sends) or during an unreserved send,
  the second to reserve waits for a person (the door's owed row,
  `INV-PAY-145`, or the capture); never paid twice.
- Pinned by `door-card-refund-attribution-more.realdb.test.ts`,
  `late-capture-held-back-doors.realdb.test.ts`,
  `late-capture-in-flight-hold-back.realdb.test.ts`,
  `cancellation-settled-money.test.ts`, `xero-booking-repair.test.ts`,
  `late-capture-free-cash.test.ts`,
  `late-capture-refund-hold.test.ts` and
  `late-capture-own-charge-refund-dispute.test.ts`.

## INV-PAY-180

**Related: `INV-PAY-125`**, **`INV-PAY-126`**, **`INV-ADDPAY-042`**.

- **An invoice correction voided, unapplied or cut, leaving a bank transfer
  above its booking, goes to an officer** (#5561).
- **It moves nothing**: the app cannot tell if the member paid or had it back.
- **Asked about** (`recordUncountedNoteExcess`): what the payment keeps beyond
  the amount owed (`INV-PAY-119`) and open hand-backs, capped at what the change
  uncovered. Extra payments still asked for and supplementary invoices come off
  the amount owed: neither is on this receipt.
- **A paid cancel** (`recordCancelKeptNoteExcess`) cuts unsent asks to what it
  keeps above the price, then asks about unreported cents. Its own ask
  carries that total (`keptAboveCents`): policy-kept money comes off it, not
  the ask.
- **A later cancel may return some or all of it**: its cap, price plus change
  fee, ignores extra payments, supplementary invoices and applied credit. Record
  a refund made outside the app first
  ([how](../MAINTENANCE.md#record-a-refund-made-outside-the-app-on-a-bank-transfer-5561)).
- **The ask** is `INV-PAY-125`'s marker and alert, under the `Payment` row
  (`INV-LOCK-001`). The cron rechecks under it, capped at what a named note
  leaves (a split one: uncapped), then sends or closes.
- **Not asked:** the payment's own refund or account-credit note
  (`INV-ADDPAY-042`), no proof of capture (`INV-PAY-126` alerts), an
  organiser-settled joiner.
- **Limits.** A card request in recovery reads as paid. A supplementary void
  bills until a sync stamps its link (always, if made by hand). It
  can err if requests folded, the primary invoice took in the rise, or a
  combined one (`INV-PAY-136`) predates its gap mark. A cancel reads a correction
  split over two bookings' invoices on its own only, and can close its waiting
  ask. Money kept under the cap is never asked about, whatever credit was
  applied.
- Pinned by `uncounted-note-excess.test.ts`,
  `supplementary-billed-gap-invoice.test.ts`, `uncounted-note-cancel.test.ts`,
  `cash-settlement-alert-retry.test.ts` and
  `kept-settle-queued-cancel.realdb.test.ts`.

## INV-PAY-182

**Related: `INV-PAY-125`**, **`INV-LOCK-001`**, **`INV-LOCK-005`**.

- **One press of a create button makes at most one booking** (ALP-1093). The
  booking wizard and the booking desk send a random key with every Confirm,
  waitlist and draft press; a repeat answers with the first booking's id, status,
  amount owed and Group Trip flag, never its row.
- **`BookingCreateRequest`** holds the key, scoped to whoever pressed, and is
  written in the booking's transaction. Its unique pair is the last guard.
  Never pruned, it outlives a deleted draft. A split's child gets no row.
- **One lookup, `lookUpAttempt`**, runs before refusals, under the lodge
  lock, and before a refusal or fault leaves.
- **The same key with another ask is refused** (`BOOKING_ATTEMPT_DIFFERENT`),
  never merged. The ask, stored as a keyed digest, is the whole request plus the
  price and credit choice shown, without the credit amount or the officer's
  warning answers. A first booking
  since cancelled, bumped, removed or changed is `BOOKING_ATTEMPT_ENDED`. Either
  tells only an officer whose booking it was.
- **The page keeps one key until the server has answered for it**
  (`replySettlesKey`): a saved booking, a replay or either refusal. A changed
  request, any other refusal, a 503, a lost reply, a wizard reload and a reply
  landing after the member left keep it.
- **While another press's reply is missing, no message says nothing was saved.**
- **It is not a duplicate-booking rule**: two keys make two bookings.
- **Limits.** A request with no key (an older page, a plain-HTTP page, an AI
  app's draft) is not deduplicated. A closed tab, signing out, "Start again", an
  officer request sent, or a desk or `?replaceRequest=` visit left or reloaded
  has a new key. An overlap can leave an extra audit row.
- Pinned by `booking-create-same-press.realdb.test.ts`,
  `booking-create-attempt.test.ts`, `use-booking-attempt-key.test.ts`,
  `use-booking-wizard-same-press.test.tsx` and `desk-same-press.test.tsx`.

## INV-PAY-185

**Related: `INV-PAY-128`**, **`INV-PAY-176`**, **`INV-PAY-186`**.

- **A card debt refunded twice is owed at most once** (#5535): by the app,
  its reply lost, and in the Stripe dashboard. It is owed again only once both
  fail.
- **While the refund that closed the debt counts, or a row already owes it, the
  other's failure raises nothing**, only an audit row. When the one that closed it
  fails first, a row is raised, and the runner finds the app's own and holds
  (`INV-PAY-147`).
- **Whoever was told to wait on a refund is told when it fails**
  (`tellOfHeldRows`): the held row's words change and officers are emailed; it is
  never re-armed. The message about one that is not the club's names
  an open row that may owe the same money.
- **Which debt a refund was made for** is read from its runner metadata, slice key,
  `madeRefundId` and the owed figure's own attribution
  (`failedRefundDebtStillPaid`), by no second rule.
- **Nothing is decided over a row that may be sending it** (`rowSendingRefund`): it
  must not close on a failed refund.
- **What is not certain is held**: a row raised dead (`raised-may-be-paid`), never
  sent, officers told once, where
  - only an amount says another refund paid it, or two debts could have made it;
  - the booking changed or was refunded while both counted, or may be
    changing now (`moneySizedSince`);
  - an equal refund counts and pays nothing known (`equalRefundPaysNothingKnown`);
  - the slice freed on an open row would read as paid by a refund that may be
    spent. The slice is marked, and the failure's own row owes it.
- **"Paid another way" comes first**: `INV-PAY-142`.
- Refunds failed in one delivery are decided together.
- **Limit:** a held row reads as owed even once the member is paid.
- Pinned by `card-refund-debt-still-paid.test.ts`,
  `card-refund-failed-later.test.ts`, `card-refund-failed-later-held.test.ts` and
  `card-refund-earlier-key.realdb.test.ts`.

## INV-PAY-186

**Related: `INV-PAY-145`**, **`INV-PAY-147`**, **`INV-PAY-185`**.

- **Before sending a card refund, the runner asks if the payment's debts
  together are covered** (ALP-1129, `refundsBeyondDebtsOn`).
- **A refund counts for a debt only on its charge and for its exact
  amount**, or on an officer's word (INV-PAY-190).
- **A hand-made one fitting no debt holds the next card refund, whole, until an
  officer says what it was for** (ALP-1242; owner, 27-28 Dec 2026); the hold's
  commit opens the question (`askAboutHandMadeRefunds`). Never one made before the
  marker migration (`cardRefundUnexplainedCutoffSeconds`), nor, for a
  cancellation's refund, one recorded before it, nor one already off a
  replaced payment's refund, which owes `leftOnItsCharge`.
- **Cover** is one Stripe lists that counts, not answered "paid none", and
  marked or placed on nothing, this row, one bank-closed before it
  was recorded, or one being sent.
- **It pays first any debt it could have been for still owed**
  (`debtEnds`). One counted by a cancellation that kept nothing covers none.
- **This hold puts no cent of a refund on two rows**: a held row keeps what it
  owes, or once closed what the close omitted. `INV-PAY-147`'s may too.
- **If any refund fails, a row held as covered and still owed says so;
  officers are told**.
- The preflight first records its other charges. One unlisted
  sends nothing; a missing one stops the row.
- One commit decides and holds, under the Payment row (`INV-LOCK-001` to
  `INV-LOCK-003`).
- **Limits:**
  - Unasked: refunds their own action sends, or from an organiser's card.
  - A door can close a held row.
  - Commits before Stripe's reply go unseen.
  - A second payment marked Resolved, or one unanswered when its row was closed
    by bank, holds later debts.
  - A cancellation counts a held row whole (ALP-1400).
  - A held row can misread as owed.
- Pinned by `card-refund-debts-covered.test.ts`,
  `card-refund-debts-covered.realdb.test.ts` and
  `card-refund-resend-preflight.test.ts`.

## INV-PAY-187

**Related:** **`INV-PAY-173`**, **`INV-INT-045`**.

- **Advice to deduct a duplicated grant ends when it is deducted, or when two
  officers say it was sorted in Xero** (#5682; owner, 26 Dec 2026).
- **An earlier grant counts net of standing deductions of its own credit**
  (`xero-cash-credit-grant-deductions.ts`), in hold-back and advice.
  Spent, voided or shared-note cents count. A queued correction ends the
  advice but frees no room; one undone does neither.
- **A mark and a named deduction** each name an approved grant, document and
  amount, need two officers, cap at a fresh settled reading, and end advice for
  those cents of that grant everywhere. Neither passes while another request
  may answer the duplicate.
- **Cents leaving Xero answer one of them** (`duplicateAdvice`): no named
  deduction while Xero still holds marked cents; beside one, a mark covers only
  cents that left beyond it. Refusals say what to do.
- **A named deduction** is final, and takes only the document's converted
  credit: at most the member's free credit and the advice less a booking's
  unrecorded use.
- **A mark writes only its audit row**. Neither frees room on its document.
  Alone, a mark caps at the grant's cents that may have left Xero outside the
  app, together at least the advice. One officer withdraws it, with a reason.
- **Limits.** An ordinary deduction for another reason frees room too; one
  off other credit leaves the advice. After a grant is answered, deducting it
  can raise a second grant's advice. A noteless grant's deductions can move
  with other credit or a mixed one redone. Returned outside spending
  counts against a note's deductions; an undo offset by unmirrored spending is
  missed. Held cents settled before converting the rest lose that room.
- Pinned by `xero-cash-credit-duplicate-warnings.realdb.test.ts`,
  `xero-cash-credit-duplicate-model.test.ts`,
  `xero-cash-credit-mismatches.test.ts`, `xero-cash-credit-backing.test.ts`,
  `member-credit.test.ts`, `admin-member-credit-routes.test.ts`.

## INV-PAY-189

**Related:** **`INV-PAY-172`**, **`INV-ADDPAY-042`**, **`INV-PAY-192`**, **`INV-PAY-196`**.

- **Finance can undo a mistaken retirement** (#5678, owner decision 26 Dec
  2026), without a second officer: Finance edit, fresh sign-in, a
  reason, organisation confirmed.
- **Read Xero first, outside transactions**, pinned to that organisation: a
  live AUTHORISED or PAID sales credit note matching the recorded contact,
  currency, amount and invoices.
- **Refuse** a retirement not standing (`isStandingRetirement`), replacement
  cover, notes naming one hand-back that exceed what it paid, a create that
  could still mint, a dismissed follow-up, or another note's follow-up that may
  be the same refund when the records cannot hold both, or passing what was
  paid. A note naming its paid hand-back stands beside an older unnamed note
  unless possibly its copy.
- **Open bank hand-backs** refuse when refunds and promises pass what was
  paid, naming the last queued (raised, put back), or when one, not an edit's,
  was queued since and the records cannot hold the refund (always for a refund
  request's note). A later transfer's alone never does.
- **Restore through existing writers** (`undoRefundNoteRetirement`), never
  move money or create a note. `resolveManualRefundTask` completes the open
  follow-ups in id order (`retirement-undone`), another note's included when
  both name one hand-back for one amount, or one refund request, each whole. The last pick restores a shared note
  (`reopenRetiredNoteForPicks`). An own key becomes `#undone:<taskId>`.
- **Claim under `lock(1)`, sorted Payment rows, then links** (`INV-LOCK-001`
  to `INV-LOCK-003`), checks repeated. A lost claim writes nothing. A bank
  payment's total is decided there (`decideBankTransferRefundedTotal`).
  Finish recount never re-retires it.
- **Audit in the lifting transaction** (`xero.refund_note.retirement_undone`):
  actor, reason, organisation, note, retirements, one row a booking.
- **Recount after commit** (`reconcileHandMadeNoteAfterRecording`); a late
  void still applies. `retirementUndone.recountOwed` lets a retry finish.
  Card cash never changes; account-credit
  notes excluded.
- Pinned by `xero-refund-note-undo-retirement.test.ts`,
  `xero-refund-note-undo-retirement.realdb.test.ts` and
  `xero-refund-note-undo-retirement-route.test.ts`.

## INV-PAY-190

**Related: `INV-PAY-145`**, **`INV-PAY-149`**, **`INV-PAY-176`**, **`INV-PAY-186`**.

- **An officer's answer about a hand-made Stripe refund settles every card refund
  held on it** (owner, 27-28 Dec 2026): the named debt, then others once, oldest
  first (`planAnswer`).
- **None fall (goodwill):** sent whole, old key, even beside a failed refund if
  `stoppedOnlyToAsk`. **All:** closed. **Part:** the slice is cut (`cutFrom`),
  the rest sent, keyed by its cents.
- **It waits** for other answers. No bank close while a repayment awaits marking or
  answering pays more; else it warns once per cent; "kept" cents are
  marked with it first (`leaveToWarnedRefunds`).
- **A bank close** names the refund counted on each unmarked slice
  (`countedAtClose`). Others fill only what its known refunds leave
  unpaid (`slicesClosedToOthers`).
- **A debt raised after the refund** is named only while held on it, or after
  an Undo.
- **A refund closed debts used up** can't be named for one owing.
- **One refund of all a raised row owes** pays every debt.
- **Only an answer queues a rest.** A part "Paid another way" leaves one
  unsent (`INV-PAY-149`).
- **A rest waits** 30 minutes from the last try; none if the whole went.
- **Stripe is read first.** Unreadable, no sending answer.
  A row past retrying stays held; none closes with its rest unsent.
- **The rest** is in totals, history, email, Xero.
- **Undo** restores the slice unless its rest may have gone. A bank-closed row
  keeps its mark, but for the app's own match.
- **Failing later:** a counted one is owed again once, by debt on one row, less
  other answered refunds' spare. So is what closed rows then lack
  (`shortSinceBankClose`, `shortOfClosedRows`).
- `lock(1)`, Payment row, then status-guarded writes (`INV-LOCK-001` to
  `INV-LOCK-003`).
- **Limits:** a late whole refund is told, not stopped; not organisers' cards.
- Pinned by `card-refund-answer-plan.test.ts`,
  `card-refund-part-repaid.realdb.test.ts`,
  `card-refund-failed-after-bank-close.realdb.test.ts`,
  `dead-card-refunds-panel.test.tsx`.

## INV-PAY-192

**Related: `INV-PAY-025`**, **`INV-PAY-184`**, **`INV-PAY-188`**, **`INV-PAY-189`**, **`INV-PAY-196`**.

- **Count refunds recorded only by Xero notes once** when sizing late transfers
  on cancelled bookings (ALP-1245), by `readNoteOnlyRefunds` (`INV-SSOT-001`).
- **What counts:** the payment's live `REFUND_CREDIT_NOTE` notes, and those
  resolved by hand, that name no hand-back (`namesNoHandBack`). Never a
  correction, account credit or a card refund's note.
- **The first late transfer** is credited or owed less those cents, never below
  zero; its alert gives the sum. Other
  bookings there leave those cents out too (`cashOfOtherBookings`).
- **A later one** adds them to what was dealt with. With no late credit or task
  on record the receipts hold them, so only cents above come off.
- **Not proved, never guessed** (`doubt`): a released hold's old clearing note, a
  hand-back no note names (completed, or open when the note was made; never an
  edit's), a card refund beside it, a retired, voided or set-aside note, no readable amount, an
  edit's own refund note, a dismissed task that with the note exceeds the
  receipts (counted once). A later transfer
  then raises at most unreceipted cash.
- **Officers are told of what is left out**, once per payment, reason and cents,
  by `ib_late_cash_unproved`'s third reason (`noteRefund`), never
  [INV-PAY-184]'s; else the alert, or [INV-PAY-184]'s notice, names the doubt. No
  task is zero or negative.
- **No re-sizing:** raised tasks stand; the next transfer raises what they leave.
- Reads only, under the settle's locks (`INV-LOCK-001` to `INV-LOCK-003`).
- **Limits.** With no amount read, a first transfer beside an old clearing note
  still loses its cents. A doubted note beside a readable first transfer takes
  nothing off; another booking's is ignored. An older server misreads the third
  reason.
- Pinned by `later-cash-note-only-refund.realdb.test.ts`,
  `note-only-refunds.test.ts`, `later-cash-hand-back.test.ts`.

## INV-PAY-193

**Related: `INV-PAY-135`**, **`INV-PAY-117`**, **`INV-INT-004`**, **`INV-LOCKOUT-042`**.

- **A payment that arrives when the lodge is full, for a booking holding no
  beds, cancels it and owes two notices** (ALP-1376): one email to its owner
  (`booking-lodge-full-cancelled`) and one notice to the officers
  (`admin-lodge-full-booking-cancelled`).
- **Recorded in the cancelling transaction**, as its last write
  (`recordLodgeFullNoticesOwed`): the shared card settle, or the inbound bank
  settle. The first door to land records them; no later door can.
- **Once.** The owner's email is keyed `<bookingId>:<cancelledAtMs>`. "No emails"
  withholds it, never the officers' notice.
- **The figures are what the cancel decided**, in cents: the card charge, the
  part no refund carries, the credit or hand-back, credit restored. The bank's
  face amount is never named for money not credited.
- **A card refund is never called made.** It is "on its way" only while Stripe
  has it or the retry job still owes it, read as each notice is sent. What an
  officer has since paid back another way says so; the rest is to check.
- **Never told they have no place when they do.** The guests' half of a split
  booking (never a group joiner's) says only that half went, and that the
  member's own stands only while it does (`lodgeFullCancelledPlace`).
- **A failed copy of the member's email** is retired, not replayed, once it no
  longer says what is so of the refund or their place; officers are alerted.
  Theirs is replayed: retiring it could leave them told nothing.
- **A door that refuses before money moves** owes nothing.
- The officers' "Payment Failed" alert goes for a bank transfer only when there
  is something to check.
- One insert under the locks held (`INV-LOCK-001` to `INV-LOCK-003`).
- **Limit:** an officers' notice can repeat after a stop between its send and
  its clear.
- Pinned by `lodge-full-cancellation-notices.realdb.test.ts`,
  `lodge-full-cancellation-notices.test.ts`.

## INV-PAY-194

**Related: `INV-PAY-018`** (what a cancel owes), **`INV-PAY-106`**,
**`INV-PAY-110`** (late captures) **and `INV-INT-058`** (one invoice).

A booking cancelled before invoicing (ALP-1294):

- **The cancel settled no captured money: no invoice**, a change fee included.
  Asked before the contact and the send, never of a row that names its invoice.
  One maybe in Xero is looked for first (`INV-INT-058`).
- **"Settled" is the cancel's recorded decision** (`INV-PAY-106`), not "was
  money captured": a capture kept after the cancel has its own invoice. A group
  organiser's records none, so a joiner's captured payment counts.
- **Credit only:** all returned, no invoice. Otherwise the treasurer allocates
  kept credit from the member's notes, raising only the missing amount
  (`INV-PAY-024`).
- **Inbound sync moves no cancelled booking's credit**, alerting only on cuts or
  rises above the kept total. The daily check quiets once told.
- **Otherwise it is raised, never emailed.** Its card payment is the net capture plus each refund a note of its own takes back out
  (`cardMoneyForCancelledBooking`). A refund no note will answer and a late
  capture stay off.
- **Link or Retry queues missing notes.** Refusals go to the treasurer.
- **A cancel during the create is seen at the link**: both take `lock(1)`. No
  difference is billed. What is due is the treasurer's task, as is card
  money the invoice cannot hold.
- **A cancel after the link**: a shortfall (`INV-PAY-136`) with no invoice yet
  is not billed. Card money for it with no receipt is the treasurer's task.
- **Limits:** an officer-named invoice keeps the net card figure (ALP-1375); a
  card refunded in full first gets no invoice, though credit may be kept
  (ALP-1380); a refused shortfall invoice retried stays unpaid (ALP-1392); an
  earlier price cut's refund is still noted (ALP-1379).
- Tests: `cancelled-booking-invoice.realdb.test.ts`, `xero-inbound-applied-credit-repair.test.ts`,
  `xero-cancelled-booking-credit.test.ts`, `xero-cancelled-credit-told.test.ts`,
  `primary-invoice-edit-race.realdb.test.ts`.

## INV-PAY-195

**Related: `INV-PAY-114`**, **`INV-PAY-153`**, **`INV-MONEY-058`**.

- **A joiner's refund uses the payment its debt names**, even if Stripe fails
  it after another payment replaces that one (ALP-1424).
- **One proof that the payment settled the group**
  (`findGroupCardPaymentOfChild`), for the send, its record and the bank close,
  on the first that holds:
  1. the settlement is on it now;
  2. one of the settlement's receipts names it on its own cash leg;
  3. Stripe's copy succeeded, carries this group's id, and the journal does not
     hold it as settling nothing. For a payment older than its receipts.
- Otherwise the refund is refused. Stripe is read before any transaction, only
  when 1 and 2 fail; unreadable, nothing is written. The proof is repeated under
  `lock(1)` on the same read.
- **Before sending** (`assertGroupCardPaymentCoversDebts`), refuse reservation
  and send for a closed debt or if card refunds, debts and full bank closes
  exceed capture. The debt stays owed if over. Recording checks card refunds
  alone; the send cap never blocks a bank close.
- **Only the current payment sets status** (`settleGroupCardPaymentStatus`).
  Count card refunds plus each joiner's bank closes up to their share
  (`joinerShareCents`) still held after card refunds, never below zero. Only a
  full return lets the organiser pay again. A late double return stays recorded
  (ALP-1454).
- **One rule for which payment paid for a joiner** (`paidByEarlierGroupPayment`,
  #4521): an earlier one if their oldest refund debt names a card payment the
  settlement has left. Extras paid later are no part of their share.
- **An earlier joiner's appeal, cancel and edit refunds come out of it too**
  (`findEarlierCardPaymentOfChild`). Unproven by 1 or 2, nothing is refunded;
  Stripe is not asked.
- Proven by `organiser-child-refund-source.test.ts`, `organiser-card-appeal-ceiling.test.ts`,
  `card-refund-group-settle.test.ts`, `member-money-group-refunds.realdb.test.ts`.

## INV-PAY-196

**Related: `INV-PAY-117`**, **`INV-PAY-118`**, **`INV-PAY-126`**, **`INV-PAY-172`**, **`INV-PAY-189`**, **`INV-PAY-192`**.

- **A live bank transfer's refunded total adds the refunds only its notes
  record to those on its rows** (ALP-1230), never the larger
  (`readNoteOnlyBesideRows`, in `decideXeroRefundedColumns`).
- **Proved:** a live note naming no hand-back, recorded before any refund on
  the rows or still on the refund list was raised, or its cents above those.
- **Unclear:** one recorded since, up to those refunds; every note, where rows
  are unexplained or [INV-PAY-192] doubts all. Added only once answered second.
- **A failed card refund's note** is neither if app-raised; any other of its
  cents is held.
- **Held, not paid**
  ([owner, 31 Dec 2026](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8243774427)):
  a cancel or edit files one PENDING `RefundRequest` for exactly what the policy
  would have paid; later ones add. Owed: no fee, no goodwill.
- **Answered per note**, for the amount shown or 409. Approve: the same refund,
  paid as `INV-PAY-118`, by bank. Decline: a second refund, counted once
  (`countSecondRefund`).
- **An officer's own task** (organisation, organiser; a cash-settled or disputed
  cancel) carries the check. Paid is the same refund; only "Raised in error" says
  a second, any rest a new task; reopening uncounts notes.
- **Every other refund leaves alone** unanswered notes and uncounted cents
  (`readUncountedNoteRefundCents`).
- **Officers get one unmuteable email**; **members hear it is on hold**
  (`heldRefundSentence`), never kept or an appeal.
- The cancel and its preview recount first, up or down, where a live note counts
  (`countNotesBeforeCancel`).
- Approve what's left, even $0 (`heldRefundPayableCents`).
- `lock(1)`, booking, Payment (`INV-LOCK-001` to `INV-LOCK-003`).
- **Limits.** No answer is undone; old cancellations are not re-sized. A
  cancel holding nothing, and a group cancel, ask nothing. A note set aside,
  or hand-resolved unlinked, counts nowhere.
- Pinned by `bank-refund-beside-its-note.realdb.test.ts`,
  `note-only-beside-rows.test.ts`, `unproved-note-refund.test.ts`,
  `refunded-total-beside-its-note.test.ts`, `held-refund-money.test.ts`.

## INV-PAY-197

**Related: `INV-PAY-153`** (the close), **`INV-PAY-169`** (procedure C), **`INV-MONEY-003`**.

- **An old whole-group card refund paid back by bank, whose saved split no
  longer fits its bookings, is divided between its joiners in proportion to
  each joiner's current booking value, with no officer choice** (#5631; owner
  decision, 30 Nov 2026). One planner, `planLegacyGroupRefundSplit`, for the
  close, the Stuck States list and procedure C's report.
- **The saved split stands** while every joiner's payment has room for its share.
- **Value** is `groupSettlementChildWorthCents` (price plus change fee).
  **Shares add up to the refund exactly** (`allocateByLargestRemainder`); a tie
  goes to the lower booking id.
- **Left out:** a booking gone, not cancelled, with no payment, worth nothing
  now, or cancelled by its own member with no refund made, owed or recorded.
- **Refused, 409, nothing written; never clamped or shared out again:** no
  joiner left; a share above what its payment holds less refunds made or owed
  and open hand-backs; this payment's refund line already on a joiner's ledger;
  a group still cancelling; or a joiner who cancelled their own booking and has
  money already back, owed (an open hand-back with no key too) or recorded on
  that cancellation (`settledAmountCents`), which may be that saved share.
- **The divided split replaces the stored plan**, in the settlement's guarded
  flip, with the saved one kept beside it (`dividedFrom`), so every plan reader
  agrees with each joiner's record, ledger line and Xero note. The audit row
  holds both, each value and what was left out.
- **The kept figure stays as charged**; the census names the difference
  `GROUP_REFUND_DIVIDED_AFRESH`, to the cent, for acknowledgement.
- Proven by `legacy-group-refund-split.test.ts`, `card-refund-group-settle.test.ts`,
  its `.realdb` suite and `booking-ledger-projection-census-group.test.ts`.

## INV-PAY-198

**Related: `INV-PAY-127`** (lot order), **`INV-MOD-017`** (the slice record),
**`INV-PAY-194`** (cancelled bookings).

How the inbound Xero sync shares a credit note's allocation over a member's
credits (ALP-1430, `shareNoteTarget`):

- **The note's own slices on the booking say which credits it came from.** Credits
  the app makes a note from never carry its id.
- **The same total moves nothing. A cut comes off the newest slice first**, as
  the app's own give-back does (`releaseNewestSlicesFirst`). **A rise fills the
  oldest credit first**, up to its free cents.
- **A rise of a note the app made** draws only credit with no note and no
  overpayment: never a `BOOKING_APPLIED` row, the row that gave this booking's
  credit back, or a credit another note already draws here. Any other note draws
  its own.
- **A rise is refused whole**, naming the amount, where free cents fall short or
  the balance would end below zero, counting the reading's later live bookings.
- **One record per note and invoice**: an anchor on the Payment where the app
  made the note, equal to its slices' sum; otherwise a link on each slice. A
  change ends it and writes its successor.
- **One note on two invoices of one payment is one total**, on the payment's own
  invoice. The app's own give-back is refused until only one is left.
- **The sync fails busy** while the app's own allocation is unfinished, or where a
  removal's record is newer than the question to Xero or changed under the key.
- **A note the app made, put on a live booking after a synced removal, stays
  failed**, and no credit moves (ALP-1409).
- **Limits:** a cut leaves the note's unused part open in Xero. A move between two
  bookings commits twice: a cancel between can leave the balance below zero.
- Tests: `xero-applied-credit-note-share.test.ts`,
  `xero-minted-credit-note-sync.realdb.test.ts`.

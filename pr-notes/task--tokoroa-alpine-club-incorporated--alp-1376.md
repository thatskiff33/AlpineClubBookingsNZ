<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1376`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new lock site, key or order (`INV-LOCK-001` to `INV-LOCK-003`). Two existing settles, the card one (`settleAndPostBookingReceipts`) and the inbound bank one (`syncInternetBankingPaymentsForPaidInvoice`, its late-capacity arm), each gain one insert as their last write: two `OwedNotice` rows on primary keys, under the global `pg_advisory_xact_lock(1)`, lodge and member credit keys they already hold, in that order. Delivery runs after the commit with no advisory key.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The insert reads nothing; its figures are values the same transaction has just worked out. After the commit the booking and the card refund's recovery row are read afresh, unlocked, as each notice is sent.
- Status-guarded claim and proof that a lost claim runs no side effect: The insert follows the guarded void (`updateMany` on the payable statuses; count 0 throws and rolls back), so a payment that finds the booking `CANCELLED` records nothing. Each delivery is behind the marker's own claim. `lodge-full-cancellation-notices.realdb.test.ts` runs the webhook and the pay page in both orders and at once: one email each time.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten on `payment-reconciliation.ts`: #6228, #6202, #6155, #6026, #5968, #5953, #5927, #5918, #5905, #5858. Last ten on `invoice-paid-effects.ts`: #6224, #6228, #6162, #6131, #6112, #6100, #6091, #6079, #6065, #6053. #6224 (ALP-1245, bank refunds only Xero records) and #6228 (ALP-1288, which booking keeps its beds) are merged in and their suites pass; #6224's no-beds credit title is untouched. Open: #6223 lands after this change and renumbers its invariant, as this one is `INV-PAY-193`; #6230 touches `email-render-pins.txt` and three docs. No schema or migration. While a deploy runs both versions, an old server's cancellation records no marker and sends what it sent before; a marker this version wrote waits for a server that knows its kind.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Mutation evidence (ALP-1376), each change reverted once and the named test seen red. Cases are in `lodge-full-cancellation-notices.realdb.test.ts` unless another file is named.

- Card settle does not record: "webhook only" and "STOPPED AFTER THE COMMIT: card". Bank settle does not record: "a $300 bank transfer reported twice" and "STOPPED AFTER THE COMMIT: bank transfer".
- Event key different on each attempt: "webhook only" and "STALE COPY".
- The email not tied to its booking: both "NO EMAILS" cases. The entry in `booking-email-suppression.ts` removed: `email-message-token-contract.test.ts` "classifies exactly the live registered booking-scoped inventory".
- The card refund's standing not read: "RETRIES USED UP". A stale failed copy replayed anyway: "STALE COPY".
- "Moved on" not asked: "a cancel put right before the sweep reaches it sends nothing".
- Restored credit left out: "$200 by card and $100 of account credit". Shortfall left out: "$240 of a $300 card charge refundable".
- A split booking not recognised: "SPLIT: only". The member's own half assumed to stand: "OWN HALF GONE SINCE". A group joiner treated as a split: "JOINER".
- Paid back another way not read: "PAID ANOTHER WAY".
- Bank transfer, each of `cashUnverified`, `noteRefund` and `doubt` left out: its own "TO CHECK" case in `xero-inbound-reconciliation.test.ts`.
- Notices sent before the failed-refund alert: `payment-reconciliation.test.ts` "ALERT FIRST". That alert not waited for: `capacity-race-refund-failure-alert.test.ts` "returns only once".
- Sweep: "moved on" not asked, the cut-off ignored, the delivery key varied: `lodge-full-cancellation-notices.test.ts` "cleared unsent", "past the end" and "sent once after".
- A failed copy not compared with what would be said now (the default wording and a club's own), all in `lodge-full-cancellation-notices.test.ts`: of the refund, "a part has failed since" and "the club has since repaid"; of the member's place, "their own half was cancelled since".
- The figures, in the same file: the part still owed not counted as on its way, "the rest being sent again"; later failures not taken off the made amount, "part of what was made failed later".
- `cancelledPlaceNote` not required in the body, or `cancelledHeading` in the subject, of either template: the same file, "as a club may save it".

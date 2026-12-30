<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1352`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The writers of a payment's refunded total from Xero: the inbound credit-note recount, the kept settle, the allocation write, removal and note status write, the outbound allocation completion, and `reconcilePaymentAggregates` for a paid bank transfer with a live note link (`recounted-refunded-total.ts`), inside its caller's transaction. No key, lock or order is added, moved or changed (`INV-LOCK-001` to `INV-LOCK-003`), and no lock participant is registered. What changes is a figure they read: how much of a booking edit's credit note, used on another booking's invoice, counts on that other booking when the first was paid by card. A cancellation reads the stored total, as before.
  New callers of the existing lock-free recount (`recountAfterCardReturn`), each after its own commit and with no transaction or lock open: every recorded Stripe refund (`recordStripeRefundsAgainstTransaction`, root client only), a group joiner's refund made or failed later, each joiner once a group cancel has cancelled it, an old whole-group refund's joiners, a hand-back paid, dismissed or reopened, a card refund closed as paid another way, a refund request approved, and a card refund debt closed, lowered or owed again with no refund made (nothing left owed, a dashboard refund matched, answered or undone, the developer's repair). It recounts the bookings the notes pay, never the card payment itself. `shared-note-recount-callers.test.ts` pins each call.
  The figure now also reads the first booking's card refund rows, price, status, applied credit, CANCELLED event, and the hand-backs and card refunds it still owes on the caller's own client. They are plain reads: the first booking's `Payment` row is not locked, as before.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The second booking's `Payment` row is locked and re-read by the writers that locked it before. The first booking's rows are read lock-free. A change committed between two of those reads can leave the second booking at an older figure when the later recount found nothing to write and the older one then wrote; the window is a few reads wide and the next recount corrects it. The lock-free design is from #5647, and ALP-969 plans the locks that close it.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The recount still claims each payment on its status, totals and `updatedAt`, re-runs once when the claim is lost, and reports what did not settle.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merges that touched `linked-refunded-total.ts`, `shared-note-owner.ts` or the report (all there are): #5926, #5714, #5647, #5532, #5363, #5231. The last ten on `src/lib/xero-inbound` and `booking-cancel.ts`: #6203, #6198, #6200, #6197, #6173, #6162, #6161, #6143, #6121, #6131.
  #5647 built the shared-note rule and its lock-free recount of the second booking after the first; both stay, and only the card arithmetic changes. #5714 sends one floor alert per payment per recount; its tests pass unchanged. #5363 capped a card's refunded total at Stripe's refunds; the cap stays and still decides the first booking's own total. #5231 decides the kept settle through the same function, so it takes the new figure with no change of its own.
  ALP-969 plans locks on these same writers. None of it is built here.
  Open pull requests were not checked: the build environment has no GitHub access.
  Old and new code can run side by side: no schema or stored shape changes. During a deploy an old process can still write the old figure on the second booking, or record a card refund and recount nothing; the next recount by new code writes the right one.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

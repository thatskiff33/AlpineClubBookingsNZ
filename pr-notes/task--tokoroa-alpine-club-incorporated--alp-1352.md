<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1352`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The writers of a payment's refunded total from Xero: the inbound credit-note recount, the kept settle, the allocation write, removal and note status write, the outbound allocation completion, and `reconcilePaymentAggregates` for a paid bank transfer with a live note link (`recounted-refunded-total.ts`), inside its caller's transaction. No writer, key, lock or order is added, moved or changed (`INV-LOCK-001` to `INV-LOCK-003`), and no participant is registered. What changes is a figure they read: how much of a booking edit's credit note, used on another booking's invoice, counts on that other booking when the first was paid by card. A cancellation reads the stored total, as before.
  The figure now also reads the first booking's card refund rows, on the caller's own client, through `organiserChildRefundedCents`, which the card cap in the same decision already read. It is a plain read: the first booking's `Payment` row is not locked, as before.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The second booking's `Payment` row is locked and re-read by the writers that locked it before. The first booking's amount, stored refunded total and refund rows are read lock-free, so a card refund recorded on it after that read reaches the second booking at the first one's next recount, which recounts the second after its own commit.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The recount still claims each payment on its status, totals and `updatedAt`, re-runs once when the claim is lost, and reports what did not settle.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merges that touched `linked-refunded-total.ts`, `shared-note-owner.ts` or the report (all there are): #5926, #5714, #5647, #5532, #5363, #5231. The last ten on `src/lib/xero-inbound` and `booking-cancel.ts`: #6203, #6198, #6200, #6197, #6173, #6162, #6161, #6143, #6121, #6131.
  #5647 built the shared-note rule and its lock-free recount of the second booking after the first; both stay, and only the card arithmetic changes. #5714 sends one floor alert per payment per recount; its tests pass unchanged. #5363 capped a card's refunded total at Stripe's refunds; the cap stays and still decides the first booking's own total. #5231 decides the kept settle through the same function, so it takes the new figure with no change of its own.
  ALP-969 plans locks on these same writers. None of it is built here.
  Open pull requests were not checked: the build environment has no GitHub access.
  Old and new code can run side by side: no schema or stored shape changes. During a deploy an old process can still write the old figure on the second booking; the next recount by new code writes the new one.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

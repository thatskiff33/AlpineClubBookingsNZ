<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-883`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock or transaction changes. Guest and child reads gain an `orderBy` only (guests `createdAt` asc, then `id` asc; combined-invoice children `id` asc). No advisory lock, so there is no key and no acquisition order.
  An invoice already in Xero is not a money change. `updateXeroBookingInvoiceForBooking` copies the line items Xero already holds — order, amounts and tax. It overwrites a guest line's description with the description for that stay run when each line is still the same guest: the name and tier before the night count match, in order. A guest billed as two runs then keeps each run's own dates, including when a longer stay changes the amount. When the lines are not those guests in that order — an invoice created in another guest order, or a line whose name has changed — each line keeps the guest name Xero already has and the stay dates are rewritten to the booking's nights and range, so one guest's name is not written onto another's amount and the invoice does not keep the old dates. It does not reorder lines or recompute GST. A booking that has no invoice yet is created in this order, so a remainder GST cent can sit on a different line than heap order would have chosen, and the invoice total stays the same. That is a new document. A create that reached Xero before this deploy and is retried after it sends guests in the new order. Xero answers with the original invoice, whose line tax is no longer in that sequence, so the manifest records a `TAX_CENTS` conflict and covers nothing. The earlier-attempts rule sees that the first attempt stored other line tax and does not compare the reply, so the GST safeguard does not pause. A combined group invoice that already has a Xero id is not rebuilt. The modify quote, the batch door and the booking page already used this guest order; naming the constant does not change what they send.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. No new lock. `readBookingForPrimaryInvoice` stays its existing repeatable-read snapshot of database reads, and the guest `orderBy` is inside that read.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. This diff adds no claim and no status transition, so a lost claim still runs no side effect.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open on 8 Dec 2026, none of which change these files: #5782, #5781, #5780, #5778, #5777, #5775, #5770, #5769, #5651. Last 10 merged that do: #5746, #5747, #5737, #5713, #5641 and #5622 (`xero-booking-invoices.ts`; #5713 also `xero-modification-line-items.ts`), #5744 (`xero-group-settlement-invoice-lines.ts`), #5650, #5637 and #5634 (`booking-batch-modification-service.ts`; #5634 also the modify-quote route). None of them changes guest read order. The order is censused by `booking-guest-document-order-census.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

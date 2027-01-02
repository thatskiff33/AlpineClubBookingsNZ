<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-979`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One new writer, a club setting: `saveClubGstNumber` reads the one `ClubGstNumberSettings` row, writes it and adds its audit row in one Serializable transaction. It takes no advisory key and no row lock (`INV-LOCK-001`), so there is no order to keep (`INV-LOCK-002`) and no lock site to register (`INV-LOCK-003`). It changes no booking, capacity, payment, credit or journal state.
- Immutable pre-lock key source and mutable under-lock re-read: No lock. The row's id is the constant `default`, and its value is read inside the transaction that writes it.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim. When two saves meet, the database refuses one, its audit row goes with it, and the route answers 503 to try again. Nothing is emailed or sent to a provider.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The ten latest merges on the journal read, its charge components and its doors: #6282, #6272, #6261, #6255, #6256, #6245, #6232, #6208, #6152, #6027. On the invoice offer and document: #5786, #5780, #5776, #5066, #5201. On the GST page and schedule: #6020, #5886, #5834, #5792, #5775, #5746, #5153. The tax invoice only reads the journal, outside any transaction, through the charge legs and the match the Xero invoice already uses (`readBookingChargeLegs`, `coverBookingInvoiceLines`), both unchanged, so no journal writer gains a counterpart. A booking edited between the booking read and the journal read gives the ask-the-club line, not a wrong figure. The old release never names the new table. Unmerged branches that touch the same shared lists or documents, by branch: alp-1421, alp-974 and alp-1505. #6287 and #6288 merged after this branch last took in `main`; they merge with it cleanly and share only `docs/xero/ARCHITECTURE.md`, in another section. None touches the invoice, the GST page or the reader, and alp-1505's migration sorts after this one.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

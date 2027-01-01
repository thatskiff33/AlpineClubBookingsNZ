<!-- ALP-1419: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: one new operator command, the member-money trial run (`postBookingHistory`), which always rolls back. Every lock comes from the existing `lockBookingForBackPost`: global key 1, the booking's lodge key, its members' keys sorted, then the Payment and Booking rows. No new key (`INV-LOCK-001`), no new order (`INV-LOCK-002`); the site is registered in `docs/CONCURRENCY_AND_LOCKING.md` (`INV-LOCK-003`). One transaction a booking on `LOCK1_HOLDER_TRANSACTION_BUDGET`, with 250 ms between bookings. It holds the global key as long as a real post would, so the guide and the script's help say: a restored copy only. The existing live doors it calls keep their locks; their new options are passed by this command alone.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged from the old back-post. The booking's lodge and member ids pick the keys; the booking, payment, refund and credit rows are all read again after the locks are held.
- Status-guarded claim and proof that a lost claim runs no side effect: it claims nothing and has no side effect. Its one transaction helper always throws its rollback. The seed gate compares a hash of every table before and after, and the PostgreSQL suite also checks that no Stripe, Xero, email or outbox row is left.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on the changed `src/lib` files are #6256, #6247, #6246, #6245, #6244, #6232, #6210, #6209, #6208 and #6152. #6246 (ALP-596) and #6244 (ALP-1367) are this work's first parts; this change alters no key or order from any of the ten. Open pull requests could not be listed: the build sandbox has no GitHub login. Counterparts are the live card refund and the live cancel, each raced against the trial in `member-money-back-post.realdb.test.ts`. The old `booking-ledger:back-post` was compared with `main` over the seeded history (dry run, apply, apply again, and the rows): no difference. Compared again after the review's fixes, with three bookings made to be refused: the same output, exit status and rows.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

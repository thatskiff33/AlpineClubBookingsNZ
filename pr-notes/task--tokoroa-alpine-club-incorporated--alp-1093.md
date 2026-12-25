<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1093`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The three existing booking creates in `src/lib/booking-create.ts`, with the keys and order they already had (`INV-LOCK-001`, `INV-LOCK-002`). `createDraftBooking` and `createConfirmedBooking` take `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock`, then the member keys. `createWaitlistedBooking` takes the lodge key, then the member keys, without `lock(1)`.
  Each now also reads `BookingCreateRequest` straight after the lodge key (`stopRepeatPress`) and inserts one row after
  its booking and its promo row locks (`recordAttempt`). There is no new advisory key, tier, order or row-lock statement, so no
  site to register (`INV-LOCK-003`); `advisory-lock-guard.test.ts` is unchanged and passes. The insert's foreign keys
  share-lock the member and booking rows the booking insert has just touched. The one new wait is on the unique pair
  (`requestedById`, `requestKey`): two presses with one key for different lodges, at least one of them a waitlist press
  (which does not take `lock(1)`), hold different lodge keys, so the second waits at its insert for the first to commit,
  holding its lodge key, member-night keys, promo rows and, for a draft or confirm, `lock(1)`. It then fails with P2002 and rolls back,
  and the route answers from the first booking. All three creates take promo rows, then the pair, so that wait cannot
  close a cycle: a confirm and a waitlist press sharing one code are raced on PostgreSQL, and the earlier order
  deadlocked there. A caller that passes its own `tx` cannot carry a press; the type refuses it.
- Immutable pre-lock key source and mutable under-lock re-read: The lodge id is resolved before the transaction as before. The press is the signed-in member's id and the page's key, and neither changes. The row and its booking are read again with `tx` under the lodge key, which sees a first press that has just committed (`INV-LOCK-004`, `INV-LOCK-005`).
  The look before the transaction and the look after a refusal take no lock. The first only saves work; the last only
  replaces a refusal with an answer about a booking that is already committed.
- Status-guarded claim and proof that a lost claim runs no side effect: The claim is the row under the unique pair, written in the booking's own transaction, so both commit or neither does. A repeat found under the lock throws `BookingCreateReplayError` before any capacity, price, credit or booking write, and the transaction rolls back.
  Nothing after the commit runs for a repeat: no email, alert, credit, invoice or waitlist work. Proved on real
  PostgreSQL through the real `POST` by `booking-create-same-press.realdb.test.ts`, which holds `lock(1)` or the lodge
  key while both presses queue, then counts bookings, payment steps, credit, redemptions, key rows and sender calls.
  Taking the look out of any one of the three creates turns its own case red.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs on these files: #6051, #6043, #6034, #5927, #5794, #5788, #5555, #5547, #5447, #5428, #5424, #5322, #5167, #5140; newest on the base: #6068, #6067, #6066, #6064, #6063 and #6053, whose locks and transactions none of these creates share.
  #5140 gave the creates their contended 503, and #6043 the sentence for a fault that can follow a commit; both keep
  their meaning here, and a 503 on a key whose earlier reply was lost no longer says "nothing was saved". #5167 (the
  import) and #5424 (the waitlist position, a read with no lock) keep their own transactions and carry no press.
  #5788 moved the credit writers inside these transactions onto the ledger engine; the look runs before them.
  Counterpart writers that cancel, edit, bump or delete a booking are unchanged: a repeat reads what they
  committed and is refused. A member merge now also moves the source's key rows inside its own transaction, under the
  locks it already takes, and drops one only where both members hold the same key. It does so straight after its other
  moves, so it locks a booking before the press that made it, as deleting a draft does (`SET NULL`); resolving presses
  first deadlocked with that deletion on PostgreSQL, and the race is now a test. The two foreign keys to `Booking` and
  `Member` are in two migrations, because one that locks both tables deadlocks with a running merge in either order. The
  first makes the table and its key to `Booking`, while nobody else can see the table. The second locks `Member` first,
  while it holds nothing, so a merge or a member hard-delete in progress is only waited for. No path of the old release
  deletes a booking and then writes `Member`. The old release never reads or writes the new table, and `ON DELETE SET NULL` and
  `CASCADE` keep its deletes working. Guide: `docs/CONCURRENCY_AND_LOCKING.md`, "A repeated press is answered under
  this key".
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

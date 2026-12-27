<!-- ALP-1202: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1202`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock, key or order changes. `INV-LOCK-001`: the inbound bank transfer settle (`src/lib/xero-inbound/invoice-paid-effects.ts`) stays a settlement-money writer in the global cohort. `INV-LOCK-002`: its order is unchanged: `lock(1)`, the lodge key, the owner's credit key, then the `Payment` row. `INV-LOCK-003`: no lock site is added or moved. The settle works out the invoice's cash once, a few lines earlier than before and still outside its transaction, and adds one true or false to its result. In `src/lib/late-cash-reread.ts` only `rereadInvoiceOfNeverArrivedTask` changes: it runs after the close has committed and holds no lock. `queueNeverArrivedReread`, which stores the inbound event inside the close's transaction, is unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The one new read is of the stored answer of the finished inbound event (`XeroSyncOperation`, found by the event's own correlation key). It is read after the commit, outside every lock, and only words the officer's message. No money decision reads it.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The door and the inbound job still claim the stored event first, so one runs it. The answer is asked of the event, not of the run, so the officer is told the same when the inbound job finished it before the door looked. `late-cash-never-arrived.realdb.test.ts` proves both on real PostgreSQL.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Settle: #6112, #6100, #6091, #6079, #6065, #6053, #5855, #5788, #5609, #5532. Reading the invoice again: #6112. Stored inbound answers (`reconcile-operation.ts`): #5176, #5080. Officer wording: #6112, #6114, #6109, #5738. #6112 (ALP-1136) built the reading this completes, and its rules are kept. Open pull requests read on 28 Dec 2026 (NZ time): #6130 (ALP-1200) and #6121 (ALP-1167) share only documents with this; #6128 (ALP-1211) shares no file found, and neither does #6129 (ALP-1195), merged since. While a deploy runs both versions, an answer stored by a server on the release before lacks the new field, so it counts as not read in full and the officer is asked to sync: one press too many at worst. A close handled by that older server still says nothing about an incomplete answer, as before.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. No provider call is added anywhere.

<!-- ALP-1224: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1224`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock, key or order changes. `INV-LOCK-001`: the inbound bank transfer settle (`src/lib/xero-inbound/invoice-paid-effects.ts`), the group settle it calls and the organiser extra receipt (`src/lib/organiser-extra-receipt.ts`) stay settlement-money writers in the global cohort. `INV-LOCK-002`: the settle's order is unchanged: `lock(1)`, the lodge key, the owner's credit key, then the `Payment` row. `INV-LOCK-003`: no lock site is added or moved. The two functions that read an invoice's cash are pure: they read only Xero's answer and the app's own allocations, and each caller still runs them where it did. One more damaged answer, a paid total that cannot be read with no payment left to count (ALP-1287), now gets the existing refusal. In the group settle, the existing refusal of an answer that shows no cash either way now comes before two early returns; it is outside any transaction and holds no lock.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. What changes is what is read from Xero's answer before the lock, not what is re-read under it.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The settle's claims on the transaction and the booking, and the review's guarded note, keep their conditions. A refused answer throws before any claim is made for that settlement, so the event is marked FAILED and read again; the unit tests assert no credit, settle or receipt was written.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the cash reader, the settle, the organiser extra receipt and the later reading: #6131, #6112, #6100, #6091, #6079, #6065, #6053, #5855, #5788 and #5696. #6131 (ALP-1202) built the officer's message this makes reachable, and #6112 (ALP-1136) the rule that an incomplete reading decides nothing; both are kept. The open pull requests, read on 29 Dec 2026 (NZ time), are #6152, #6153, #6155, #6161 and #6163. None changes how an invoice's cash is read, or the settle, and each merges with this without conflict. #6155 (ALP-1198) changes one caller, the hold payment check: it finds the invoice of a payment that names none, then reads its cash by the same path. #6161 (ALP-1223) reads the stored "not read in full" answer. #6152 and #6153 share only documents with this, and #6163 shares nothing. #6154, #6159, #6160 and #6164 have merged and are in this branch; none of them changes that reading or the settle. No stored value changes shape, so two versions can run side by side during a deploy; the older one reads such an answer as before.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. No provider call is added anywhere.

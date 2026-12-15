<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-893`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None. Built to Sekreton ALP-893's approved plan, the single-source-of-truth follow-up #5798's notes queued from #4997 PR 1: the five older exact-value Xero lookups build their filter with `xeroWhereEquals`, and the own-money receipt reads Xero through `xero-bank-transactions.ts`. No table, column, money path, provider call or invariant is added. Recorded for review, not owner decisions: the resolve route (`src/app/api/admin/xero/operations/[id]/resolve/route.ts`) now treats a number of only spaces as no number (`offeredHandMadeNoteNumber`, shared with the refund list's answer schema), because its schema no longer trims, and refuses a padded number with the same space message before telling an officer which note an already-resolved row recorded; the refund list's answer schema still refuses a number of only spaces, as it did before; the operator guides and `docs/xero/ARCHITECTURE.md` say the number is looked up as typed; the cash-credit refresh's reconciliation read (`readBankTransactionReconciled` in `xero-cash-credits.ts`) still reads a bank transaction itself, named as the one exception in `xero-bank-transactions.ts`, because moving it would change its 404 and breaker behaviour and the brief names only the own-money reader. `.sekreton/config.toml` is left exactly as main has it (the sandbox setup lands separately in #5827).

Review round (independent Opus high money and provider review of `6fa1e941cc`, READY with five findings; the lane added F6):


F1 (Low), FIXED in `aa54fb48b4`: the own-money receipt and the entrance fee invoice now check their reference with `assertXeroWhereValue` (the shared rule in `xero-where.ts`, which `xeroWhereEquals` now calls) before finding or creating a Xero contact, writing an operation row or deactivating a link; the entrance fee checks its legacy reference too. Unit cases in `xero-own-money-overpayment.test.ts` and `entrance-fee-dedup.test.ts` prove no contact call, no Xero read and no link change; removing either check fails them. Retry: `failXeroSyncOperation` records a `XeroWhereValueError` as FAILED with no error code (it has no HTTP status and is not a named error). Nothing retries a FAILED row on its own: it waits for an officer's Retry, which fails the same way, and the repeated-failure alert counts it as any other failure. Retry policy is unchanged.

F2 (Low, `INV-SSOT-001`), FIXED in `71c6917896`: `offeredHandMadeNoteNumber` and `HAND_MADE_NOTE_NUMBER_EDGE_SPACE_MESSAGE` live in the client-safe `bank-refund-void-follow-up-copy.ts`, used by the refund answer schema, the resolve route, both screens and both repair-script checks.

F3 (Low), FIXED in `7ac3eca375`: the changelog no longer states what Xero does with an unsafe filter (marked to be confirmed), and the fragment is `changelog.d/5822-xero-exact-lookups.md`.

F4 (Nit), FIXED in `f9caaea272`: the hand-made note's number is matched exactly as Xero returns it, without trimming; a test proves a padded number from Xero does not match, and putting the trim back fails it.

F5 (Nit), FIXED in `7ac3eca375` (helper comment in `71c6917896`): the booking repair script's `--credit-note-number` is named as the third place a padded number is refused, in the changelog, `docs/guides/xero.md` and the helper's comment.

F6, FIXED in `6f1ae2456f`: `.sekreton/config.toml` restored to main's copy.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer changes what it writes or when. No amount, lock, claim, settlement or idempotency key changes. INV-LOCK-001: no tier is added or left. INV-LOCK-002: no key and no order changes; the own-money receipt still takes `lockMemberCreditLedger(memberId)` then `lockXeroCashCreditDocument` for its stamp, and no advisory key is added. INV-LOCK-003: no new lock site to register. What moves is where a Xero read is built and decoded: each lookup's `where` filter is built before its provider call, and the own-money receipt's two reads (`findReceiptsInXero`, `readReceiptInXero`) go through `findXeroBankTransactionsByReference` and `readXeroBankTransactionById`. In the test transport (`src/test/providers/xero-transport.ts`) an invoice or credit-note create now checks its line tax before it writes to the fake; that is test code, not inside a production transaction.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. A reference that cannot be searched for exactly now throws before Xero is asked: the own-money receipt fails its operation before the contact step, any link change, anything created or anything stamped; the entrance-fee invoice throws before the contact step or an operation row; and the subscription invoice create throws before any adopt, conflict or create step.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged; no claim is added or moved. `xero-own-money-overpayment.test.ts` proves an unsafe reference runs no search, no create and no stamp; `entrance-fee-dedup.test.ts` and `xero-subscription-invoices.test.ts` prove no lookup and no create; `xero-own-money-receipt.realdb.test.ts` re-run on a disposable PostgreSQL.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5798 (added `xero-where.ts` and `xero-bank-transactions.ts`; this PR is its queued follow-up and keeps `findXeroSpendReceiveByReference`'s result and its exact-reference and type filtering unchanged for #4997 PR 2); #5781, #5772, #5746, #5737, #5722, #5713, #5648, #5609, #5547 last touched these Xero modules or the fake's transport and none changes a lock, claim or outbox behaviour this PR relies on. #5527 (the own-money receipt): its lock order, claim and stamp are untouched and its suites re-run. Open PRs could not be listed from the sandbox (no forge access); none is known to write these files.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

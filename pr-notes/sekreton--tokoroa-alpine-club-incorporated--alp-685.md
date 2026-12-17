## Plan Deviation

Draft pending owner confirmation on #4518: credit each child's receivable directly (Shape A), leave historical cash for M9 rather than running a catch-up, and skip missing or inconsistent source facts rather than refusing the existing settlement. These are lane choices, not owner decisions. M6b refunds and hand-backs are not part of this PR.

Later-invoice cash now posts under `organiser-extra-receipt:<row>`. When an existing hand-back allocates that row, it funds the refund from that receipt (or its live M4b receipt on older rows). This preserves existing funding; it does not add M6b group cancellation or combined-share funding. A delayed reversal can leave its replacement row without a receipt until a later sync. The census reports the gap; replaying unchanged cash does not back-post it.

A later-invoice receipt can sit under its current key or its older M4b key. One module, `internal/extra-receipt-identity.ts`, reads both for the door, the hand-back funding read and the census. Booking receipts no longer cover these rows, so the receipt catch-up's `--execute` keeps one repair it made before: it moves a balance a member merge left on the former owner, for a receipt already posted and its reversal. It still posts no group or later-invoice receipt. A row already recorded under either key is not recorded again, and a failed row recorded under both has both receipts reversed.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Group settlement retains global `lock(1)`, then lodge locks and the existing payment updates. Extra invoice cash retains global then the child's Payment row. No new advisory key.
- Immutable pre-lock key source and mutable under-lock re-read: Posting context before locking; read child shares, debtor and charge under the settle's locks, extra receipts and reversal funding under the payment lock.
- Status-guarded claim and proof that a lost claim runs no side effect: The existing CONFIRMED-to-PAID child claim must succeed; the extra invoice uses its locked cash delta. No change to either claim. Receipt event keys prevent replay and a transaction failure rolls all postings back.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The #3854 settle, #4299 invoice cash sync, #4627 child charge and #4517 credit hooks retain their order. The #4901 refund senders are untouched. Group-settlement and organiser-extra realdb tests exercise the same transactions.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

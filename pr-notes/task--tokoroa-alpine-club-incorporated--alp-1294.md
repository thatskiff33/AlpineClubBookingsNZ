<!-- ALP-1294: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: one existing writer widened (`INV-LOCK-001`), the save of a booking invoice's link (`savePrimaryInvoiceLink#1`, before `persistPrimaryInvoiceLink#1`): `lock(1)`, then the Payment row, then the booking and the operation rows (`INV-LOCK-002`). It took `lock(1)` only for an invoice an officer named; now every save does. No new key. The site keeps its registration under its new name in `advisory-lock-guard` and in `docs/audits/lock1-transaction-budgets.md` (`INV-LOCK-003`). The write of a made invoice's id (`nameMadeInvoiceOnRow`) is one guarded update that takes no advisory key.
- Immutable pre-lock key source and mutable under-lock re-read: the payment id and the invoice id never change. Under the lock the save re-reads the payment's link and change fee, the booking's status and price, the credit still applied and any card money captured since the create read the booking.
- Status-guarded claim and proof that a lost claim runs no side effect: the link is written where the payment has none; a second save of the same invoice stores no figures. The invoice's id is written only on a row that is not finished, not resolved by hand and names no other invoice, guarded on `updatedAt`; where it cannot be written the run stops before the payment and the email. The two cancelled-booking fences close the operation through the run's own claim. A save that loses its wait wrote nothing and is tried again, three times in all.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on these files are #6213, #6205, #6153, #6155, #6149, #6138, #6096, #6072, #6077 and #6033. #6155 (ALP-1198) added `lock(1)` to this save for a named invoice, and this change widens that rule rather than adding one. #6205 (ALP-1300) keeps a failed card payment's row PARTIAL, unchanged. #6153 (ALP-1257) owns the shortfall's task; its check that a cancelled booking's shortfall is not billed, asked under the changes' keys as before, now holds where there is no task too. #6213 (ALP-1328) is merged in: it changes which invoice a card receipt pays, takes no key this save takes, and no receipt exists before the first invoice is linked, so the cancelled booking's card figure is unchanged. Counterparts: the unpaid cancel (`booking-cancel.ts`) and the Internet Banking hold's expiry read the payment's invoice under `lock(1)`. Both orders are run in `primary-invoice-edit-race.realdb.test.ts`; an older release's create saves its link without the key, as before.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

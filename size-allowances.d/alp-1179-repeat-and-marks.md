# File-size allowances for ALP-1179 (repeating an unanswered extra invoice)

file: src/lib/redact-sensitive-json.ts
lines: 1336
reason: `holdsRedactionMark` lists the marks this module writes, each of them a
  private constant here. In a module of its own it would need them all exported,
  and a new mark could be added without it.

file: src/lib/xero-operation-retry.ts
lines: 2089
reason: the retry of an extra invoice now hands back the row it ran on and passes
  `repeatOnly` through to its claim. Both cross the existing dispatcher; the
  rule itself is in `xero-supplementary-invoice-share-repeat.ts` and
  `xero-supplementary-invoice-retry-claim.ts`.

function: src/lib/xero-operation-retry.ts#retryXeroSyncOperation
lines: 744
reason: one refusal for a released late-capture row and two comment lines on the
  new option. The option is read inside branches this dispatcher already has, so
  a split would have to move those branches out first.

function: src/lib/xero-supplementary-invoices.ts#createXeroSupplementaryInvoice
lines: 571
reason: a stored request goes again in place of the one built here, so each step
  that would look something up or build a line has to choose between the two
  where it stands. Finding and checking the stored request is already outside,
  in `xero-supplementary-invoice-attempts.ts` and the send gate.

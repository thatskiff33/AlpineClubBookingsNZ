# Removed passage, `INV-ADDPAY-036` partial-refund follow-up (#4990)

The one old sentence of `docs/invariants/additional-payment-chasing.md` that left in this PR, for the lane to post on #2700 before the PR leaves draft (nothing here has been posted yet). It goes to #2700 because it cites no issue and #2700 is the entry's deciding issue. The item quotes the whole old sentence verbatim from `main` at f46249c363 (line breaks joined) and says whether the whole sentence left (**moved**) or only part of it (**trimmed**). The PR description maps each of its clauses to where the entry still states it.

Suggested comment opening: "Removed from `INV-ADDPAY-036` while stating its partial-refund rule under #4990. The rule is in `docs/invariants/additional-payment-chasing.md`; this sentence is its rationale, kept here verbatim."

## #2700

### From INV-ADDPAY-036

- (moved) On the common path where webhooks are healthy, the member is refunded automatically and the task is a record rather than a decision.
  - What left, and why: the frequency observation 'on the common path where webhooks are healthy'; the rest is stated in the entry and in `INV-ADDPAY-037` (map in the PR description).

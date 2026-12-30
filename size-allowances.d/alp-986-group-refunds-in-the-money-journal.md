# Size allowances for ALP-986 (#4518 PR 2, group refunds in the money journal)

The new rules live in their own modules (`superseded-group-refund-journal.ts`,
`member-money/internal/superseded-group-capture.ts`,
`organiser-child-refund-obligation.ts`, `organiser-child-refund-send.ts`). What
is left below is the line or call each existing sender needs at the point where
it already decides the refund: a debt, a reservation or a refund has to post in
the same transaction as the row it describes, so it cannot move away from it.

file: src/lib/payment-transactions.ts
lines: 1956
reason: two lines on the shared reservation step, so a group refund with no
  payment row of its own can use it instead of a copy.

file: src/lib/stripe-webhook-service.ts
lines: 1666
reason: the calls into `superseded-group-refund-journal.ts` and the answers they
  give (paid after all, refused, already refunded, could not be reserved), and
  when each refund is recorded, inside the one function that decides whether a
  late group payment goes back.

file: src/lib/group-cancel.ts
lines: 1153
reason: the reservation before each of the two combined-refund sends, with the
  one description of that refund they share, and the hand-back's debt in the
  joiner's own transaction.

function: src/lib/group-cancel.ts#settleGroupBookingOnOrganiserCancel
lines: 635
reason: the same calls, at the send and in the joiner's transaction. Splitting
  the cancellation loop is a refactor of its own.

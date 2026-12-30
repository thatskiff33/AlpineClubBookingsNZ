- **The booking-ledger census now checks every member's account credit against
  the member-money journal (#4517).** `pnpm run booking-ledger:census` adds up
  each member's credit rows, sets aside the older ones the journal has not
  recorded yet, and lists any amount left unexplained, any row recorded at a
  different amount and any credit held under the wrong member. It only reads,
  and it does not change the census's verdict or exit status. Older credit is
  copied into the journal with the rest of the history in a later release.

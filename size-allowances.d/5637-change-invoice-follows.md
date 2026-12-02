# File-size allowances for #5637 (#5528)

file: src/lib/email/booking.ts
lines: 1850
reason: the "Booking Modified" email decides here, beside the settlement note it
  feeds, whether a linked Internet Banking addition may say its own invoice will
  follow (only while the club has Xero switched on). It is one condition of
  that note; moving it to another module would split the email's wording from
  the rule that chooses it, and the earlier attempt to stay under the ratchet
  by joining lines made the code harder to read.

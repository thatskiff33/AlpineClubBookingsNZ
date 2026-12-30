# Size allowances for ALP-1363

The rule for a member's consent at another lodge lives in
`member-guest-consent-replace.ts`, and the paid-up-adult question in
`waitlist-other-lodge-pricing.ts`. What grows here is only the calls to them.

file: src/lib/waitlist-cross-lodge.ts
lines: 1015
reason: the accept loads the setting, passes the planned consent to the create,
  closes the replaced requests in its two cancelling transactions, and sends
  the notices after the commit. Each sits at the step it belongs to.

file: src/lib/waitlist.ts
lines: 1151
reason: the offer pass skips an entry the accept would refuse, inside the loop
  that already skips one it cannot price, and passes the setting to the offer.

file: src/lib/booking-create.ts
lines: 2049
reason: the import and the one call named below.

function: src/lib/waitlist-cross-lodge.ts#confirmCrossLodgeWaitlistOffer
lines: 706
reason: the calls above, each inside the transaction or phase it guards, and the
  two answers when the club has switched member guests off since the offer.

function: src/lib/booking-create.ts#createConfirmedBooking
lines: 1108
reason: one call that must run inside this transaction, after its locks, so a
  switch-off cannot fall between the question and the booking.

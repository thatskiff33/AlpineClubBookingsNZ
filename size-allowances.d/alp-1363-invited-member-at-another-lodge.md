# Size allowances for ALP-1363

The rule for a member's consent at another lodge lives in
`member-guest-consent-replace.ts`, and the paid-up-adult question in
`waitlist-other-lodge-pricing.ts`. What grows here is only the calls to them.

file: src/lib/waitlist-cross-lodge.ts
lines: 993
reason: the accept loads the setting, passes the planned consent to the create,
  closes the replaced requests in its two cancelling transactions, and sends
  the notices after the commit. Each sits at the step it belongs to.

file: src/lib/waitlist.ts
lines: 1151
reason: the offer pass skips an entry the accept would refuse, inside the loop
  that already skips one it cannot price, and passes the setting to the offer.

function: src/lib/waitlist-cross-lodge.ts#confirmCrossLodgeWaitlistOffer
lines: 692
reason: the five calls above, each inside the transaction or phase it guards.

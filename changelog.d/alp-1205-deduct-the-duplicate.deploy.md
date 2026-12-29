## Who

officer

## What to do

Before or during the deploy, and until the old version has stopped, do not ask for
or approve a **Deduct the duplicate** request on Finance → Xero → Unallocated Payments. v0.15.0 does not
know these requests. It lists one as a plain deduction, with no grant and no
overpayment or prepayment named. It can approve it as an ordinary deduction, or
refuse it while the member has unspent credit on a Xero credit note. If it
approves one, the member's balance is right, but the amount may come off other
credit, and nobody is told to resolve it in Xero.

Before going back to the old version, reject every **Deduct the duplicate**
request that is still waiting for approval.

In v0.15.0 that page only lists what Xero holds and refreshes it. It does not say
what was already deducted this way, and such an amount still shows there as not
yet applied. Finance resolves that amount in Xero. So after going back, do not
add it to the member as credit again, and do not deduct it again. A build made
after v0.15.0 but before this change may ask for that amount to be deducted
again: do not.

## How to check it worked

An entry that asks for a deduction shows **Deduct the duplicate** beside **Mark
as sorted in Xero**, or a reason why one of them cannot be used now. If the
member has none of that credit left to deduct, the entry says so instead.

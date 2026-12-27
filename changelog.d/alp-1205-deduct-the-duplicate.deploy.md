## Who

officer

## What to do

Until the old version has stopped, do not ask for or approve a **Deduct the
duplicate** request on Finance → Xero → Unallocated Payments. v0.15.0 does not
know these requests. It lists one as a plain deduction, with no grant and no
overpayment or prepayment named, and can approve it as an ordinary one. The
member's balance is then right, but the amount may come off other credit, and
nobody is told to resolve it in Xero.

Before going back to the old version, reject every **Deduct the duplicate**
request that is still waiting for approval.

After going back to the old version, it does not know what was already deducted
this way. Finance resolves that amount in Xero, so for such a duplicate:

- Do not deduct it again, even if the page asks for it.
- Do not convert it, or add it as credit, again, even if the page still lists
  it as the member's money.

## How to check it worked

An entry that asks for a deduction shows **Deduct the duplicate** beside **Mark
as sorted in Xero**, or a reason why one of them cannot be used now. If the
member has none of that credit left to deduct, the entry says so instead.

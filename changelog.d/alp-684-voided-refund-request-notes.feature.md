- **A refund request's credit note voided in Xero now puts the refund back on the treasurer's list (#4391).**
  When an approved refund request is paid back by bank transfer, Xero gets a credit note for it. Until
  now, if someone voided that note, nothing happened: the app went on saying the money had gone back.
  Now, each night, the app takes that refund out of the payment's records and puts it on **Money to
  settle** with one question: has the money gone to the member?

  The treasurer can have the app raise a fresh credit note, give the number of one already made in Xero,
  or say the club keeps the money. A fresh note, and its refund payment in Xero, carry the same date as
  the voided one. If Xero has locked that period, the job fails and says to raise the note by hand; it is
  never dated another day. Nothing is emailed or sent to Xero until the treasurer answers. Meanwhile the
  request and the member's booking page show the amount as still to be refunded.

  **What you will notice after upgrading:** the first nightly run, at 02:25 club time, does this for every
  refund-request note already voided in Xero, or retired because Xero does not hold it, however long ago,
  so several questions may appear at once.
  Any the app cannot match to a refund go to **Stuck States**. **Before answering, look in Xero for a
  replacement credit note someone already made by hand:** earlier versions told officers to make one, and
  the app does not know about it. If there is one, give its number instead of asking for a fresh note.

  There is no switch and no count beforehand.
  `XERO_ENABLE_BANK_REFUND_VOID_WRITES` does not hold it back: it still governs a payment's own refund
  notes only. What to expect if you go back to the previous release is in
  [the upgrade guide](../docs/UPGRADING.md#voided-refund-request-credit-notes-are-undone-from-the-first-night-4391).

  Two smaller fixes come with it. Undoing the retirement of a refund request's note now puts it back as
  that request's own. A request's voided note whose refund the payment's records no longer hold can be answered
  on Stuck States instead of staying there for good.

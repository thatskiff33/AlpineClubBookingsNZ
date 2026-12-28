- **When a refund made by hand in Stripe stops one of the app's card refunds, an officer says what it was for, and the app sends only what is still owed (ALP-1203).**
  Before, recording what a hand-made Stripe refund had paid sent nothing, and one that repaid only part of a debt could not be recorded at all. Now, on **Admin → Help & system → Stuck States**, **Record the Stripe refund** asks which card refund it repaid, or whether it paid none of them. The window says what the app will send to the card, and when, before you confirm.

  Say a member is owed $80.00. If the hand-made refund was $25.00 of goodwill, the app sends the $80.00. If it repaid $50.00 of the debt, the app sends the other $30.00. If it repaid all of it, the app closes the card refund and sends nothing. One answer settles every card refund waiting on that Stripe refund.

  **Your answer can now send money.** The rest of a part-repaid card refund may wait up to 30 minutes first, and is listed under **Waiting to be sent after an answer** until it goes. You can undo the answer until then. The member's email, the booking's history, the refunded total and Xero all show the $30.00 the app sent, not the $80.00.

  **What does not change yet.** The app still does not stop a later card refund because of a hand-made refund it could not match to anything, so a member refunded by hand can still be paid too much by the next refund. That is a later change (ALP-1242). A card refund you paid partly by bank transfer is still never finished by the app.

  Steps: [Say what a Stripe refund was for](../docs/guides/stuck-states.md#say-what-a-stripe-refund-was-for).

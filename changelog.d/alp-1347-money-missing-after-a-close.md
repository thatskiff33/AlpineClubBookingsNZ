- **When a Stripe refund made by hand fails, any money it leaves unpaid is now listed, once (ALP-1347).** Some of it could end up on no list. For example: a card refund owed $80.00, and Stuck States warned that a hand-made $50.00 refund may already have paid part of it. The officer paid the other $30.00 by bank and chose **The club keeps the rest**, as the row said to. If Stripe then failed the $50.00, the member was $50.00 short and the app did not list it.

  Now the $50.00 is recorded as paid by that Stripe refund, not as kept by the club. If the refund fails, the $50.00 is listed on Stuck States under **Card refunds Stripe gave up on**, for an officer to pay by bank. The app never sends it. Money an officer lets the club keep with no such warning stays kept.

  The same now happens where the payment had too little left for the bank to be asked for the whole card refund, where a replaced payment's refund was closed with **Nothing left owed**, and where two hand-made refunds were counted on one card refund and recorded for another.

  The app also no longer matches a hand-made refund to a second card refund by itself once a closed one has used all of it. It asks an officer instead. This covers refunds that fail from now on. One case is not covered: a card refund closed before this release with **The club keeps the rest**, because a Stripe refund had paid that rest. If that refund fails, the officers' email still says to pay the member the rest.

  When two Stripe refunds fail at the same time, what each leaves unpaid is listed. If you recorded a Stripe refund for the wrong card refund, you can still undo that after it was also counted on another one you have closed. The closed one stays closed. And the app no longer lets a Stripe refund be recorded for a part-paid card refund when a closed one has already used it all.

  When the app lists such an amount again, the other card refunds on that booking keep **Try the card again** and **Paid another way**. A goodwill refund that fails lists nothing where the member has already been paid in full.

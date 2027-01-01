## Who

officer

## What to do

Before anyone presses **Retry** or **Retry Active Failed** on the Xero operations screen, check every invoice and credit note that failed under the old version with an error on Xero's side or a dropped connection. Xero may have made it all the same, and a retry would make a second one. The new version holds such a document when it fails, but one that failed before the deploy keeps its old label. **Retry Active Failed** leaves out the ones the app can recognise, which is not all of them. **Retry** on a single row does not check.

**Find the rows.** Open **Admin → Xero operations**. Choose **Failed** as the status, then **All failures** under Failure. Do not use **Active only** here: a Retry that failed for another reason hides the row before it. Look at rows for an invoice or a credit note that failed before the deploy.

**Was it retried before the deploy?** Then look in Xero first, whatever error it shows now. The Retry's error can replace the one that mattered. To see what was retried, choose **All statuses** and type `REQUEUE` in the Operation box.

**It was not retried.** Open the technical details of each. Check the row if they show any of these:

- an error number from 500 to 599, such as `503`, or `408`;
- `"statusCode":0`, `ECONNRESET` or `socket hang up`, which mean the connection dropped;
- "timed out".

Leave out a row that was never retried and shows `400` or `429`, or `ECONNREFUSED` or `ENOTFOUND`: Xero did not make that one.

**Settle these by Retry, never by Resolve.** The app refuses **Resolve** on them where the technical details show one of those errors, and says what to do. Where a later error has replaced it, the app accepts **Resolve**: do not use it.

- **A joining fee's or a subscription's invoice, or an age-group change's credit** (its row says `MemberSubscriptionAgeUpAdjustment`): press **Retry in background**. The app looks in Xero first, finishes with the document that is there, and makes one only if there is none. **Resolve** would leave a member's age-group credit unfinished for good.
- **A group's combined invoice:** look in Xero. If the invoice is there, void it; if it carries a payment, move that payment first. Then press **Retry in background**, whether it was there or not. The app makes the invoice the group needs now and links it.

**Settle every other one like this.** Look in Xero for the document, by the member, the amount and the booking's reference.

- **It is there:** choose **Resolve (fixed in Xero)**, with its number if the box asks for one.
- **It is there, and it is a booking's own invoice:** the box does not ask for its number on these older rows, so **Resolve** would leave the booking without its invoice. If nothing has been paid on it, void it in Xero, then press **Retry in background**: the app makes a new one and links it. If it carries a payment, press neither and ask your system administrator.
- **It is not there:** press **Retry in background** on that row.

A credit note can have several rows, because each Retry sends it on a new one. If the note is in Xero, resolve the newest row that shows one of the errors above, even where a later row shows `400` or `429`. If it is not, press **Retry in background** on the newest row. That settles the others too. For a refund of money, another row can stay listed. Leave it: the refund has its note, and a **Retry** of that row makes no second.

**One case to stop at.** A credit to a member's account from a booking change, retried twice or more before the deploy: the `REQUEUE` list above shows two or more rows for it. The old version could send the later copy as a note on the booking's invoice instead, and the app does not know the two are the same credit. Press neither **Retry** nor **Resolve** on any of its rows, and do not use **Retry Active Failed** until they are settled. Ask your system administrator to look in Xero for both notes first. This is rare: it needs the booking's invoice to have been unpaid at the time.

## How to check it worked

With **All failures** under Failure, every invoice and credit note that failed before the deploy, and either was retried or shows one of those errors, has been looked for in Xero and settled. Rows you have settled can stay in that list. For each one, Xero holds one document, not two.

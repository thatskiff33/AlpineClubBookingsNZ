## Who

officer

## What to do

Before anyone presses **Retry** or **Retry Active Failed** on the Xero operations screen, check every invoice and credit note that failed under the old version with an error on Xero's side or a dropped connection. Xero may have made it all the same, and a retry would make a second one. The new version holds such a document when it fails, but one that failed before the deploy keeps its old label. **Retry Active Failed** leaves out the ones the app can recognise. **Retry** on a single row does not check.

**Find the rows.** Open **Admin → Xero operations** and choose **Failed** as the status and **Active only** under Failure. Look at rows for an invoice or a credit note that failed before the deploy, and open the technical details of each. Check the row if they show any of these:

- an error number from 500 to 599, such as `503`, or `408`;
- `"statusCode":0`, `ECONNRESET` or `socket hang up`, which mean the connection dropped;
- "timed out".

Leave out rows that show `400` or `429`, or `ECONNREFUSED` or `ENOTFOUND`: Xero did not make those.

**Settle these by Retry, never by Resolve.** The app refuses **Resolve** on them where the technical details show one of those errors, and says what to do.

- **A joining fee's or a subscription's invoice:** press **Retry in background**. The app looks in Xero first, links the invoice if it is there, and makes one only if it is not.
- **A group's combined invoice:** look in Xero. If the invoice is there, void it; if it carries a payment, move that payment first. Then press **Retry in background**, whether it was there or not. The app makes the invoice the group needs now and links it.

**Settle every other one like this.** Look in Xero for the document, by the member, the amount and the booking's reference.

- **It is there:** choose **Resolve (fixed in Xero)**, with its number if the box asks for one.
- **It is there, and it is a booking's own invoice:** the box does not ask for its number on these older rows, so **Resolve** would leave the booking without its invoice. If nothing has been paid on it, void it in Xero, then press **Retry in background**: the app makes a new one and links it. If it carries a payment, press neither and ask your system administrator.
- **It is not there:** press **Retry in background** on that row.

A credit note can have several rows, because each Retry sends it on a new one. Settle the newest row that shows one of the errors above. That settles the older ones too: the app refuses a **Retry** of them. For a refund of money, the older one stays listed. Leave it: the refund has its note, and a **Retry** of the older one makes no second.

## How to check it worked

The **Active only** list has no invoice or credit note from before the deploy whose technical details show one of those errors, apart from an older row of a refund you have settled. For each one you retried, Xero holds one document, not two.

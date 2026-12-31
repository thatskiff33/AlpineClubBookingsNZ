## Who

officer

## What to do

Before anyone presses **Retry** or **Retry Active Failed** on the Xero operations screen, check every invoice and credit note that failed under the old version with an error on Xero's side or a dropped connection. Xero may have made it all the same, and a retry would make a second one. The new version holds such a document when it fails, but one that failed before the deploy keeps its old label. **Retry Active Failed** leaves out the ones the app can recognise. **Retry** on a single row does not check.

**Find the rows.** Open **Admin → Xero operations** and choose **Failed** as the status and **Active only** under Failure. Look at rows for an invoice or a credit note that failed before the deploy, and open the technical details of each. Check the row if they show any of these:

- an error number from 500 to 599, such as `503`, or `408`;
- `"statusCode":0`, `ECONNRESET` or `socket hang up`, which mean the connection dropped;
- "timed out".

Leave out rows that show `400` or `429`, or `ECONNREFUSED` or `ENOTFOUND`: Xero did not make those.

**Settle each one.** Look in Xero for the document, by the member, the amount and the booking's reference.

- **It is there:** choose **Resolve (fixed in Xero)**, with its number if the box asks for one.
- **It is there, and it is a booking's own invoice:** the box does not ask for its number on these older rows, so **Resolve** would leave the booking without its invoice. If nothing has been paid on it, void it in Xero, then press **Retry in background**: the app makes a new one and links it. If it carries a payment, press neither and ask your system administrator.
- **It is not there:** press **Retry in background** on that row.

## How to check it worked

The failed list has no invoice or credit note from before the deploy whose technical details show one of those errors. For each one you retried, Xero holds one document, not two.

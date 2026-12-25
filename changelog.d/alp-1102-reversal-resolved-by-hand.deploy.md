## Who

operator

## What to do

Open **Admin → Finance → Xero Sync → Operations** and set the status filter to **FAILED**, then to **PARTIAL**. For each job marked **Needs an answer**, look in Xero on the member's contact for the invoice, then press **Say if it was made**: give its number, or say no invoice was made. These are the reversal invoices of failed card refunds that were resolved by hand before this release. If none is marked, there is nothing to do. If you find one invoice made for two failed refunds, its amount matches neither job: void it in Xero, make one invoice for each, and give each job its own number.

Then open **Stuck States** and answer any card refund under the voided or retired credit notes that has come back for a larger amount.

## How to check it worked

No job under **Admin → Finance → Xero Sync → Operations** is marked **Needs an answer**.

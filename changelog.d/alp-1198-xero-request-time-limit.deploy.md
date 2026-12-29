## Who

operator

## What to do

Going forward, nothing. This step is only for putting the earlier release back once this one has run. The earlier release does not know that a document may already be in Xero: it would send a group's replacement invoice that this release holds back, and its **Retry all** would send every unanswered document again. It would also send a booking's invoice again where an officer has given its number and the app has not linked it yet. So before going back, open Admin → Xero operations and settle every failed operation, and every part-finished (**PARTIAL**) one, that says Xero did not answer in time: check Xero, then retry the operation, or resolve it, as its own text says. Where you gave a booking invoice's number, wait until the operation shows **SUCCEEDED**, and retry it if it failed again. Then check that no group's combined invoice is still waiting for an earlier one.

## How to check it worked

Admin → Xero operations lists no failed or part-finished operation that says Xero did not answer in time, and no group invoice waiting for an earlier one, and no failed booking invoice whose number an officer gave. The code behind the first is `XERO_WRITE_UNANSWERED`.

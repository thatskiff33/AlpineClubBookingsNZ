- **A member is now told when their payment arrives too late and the lodge is already full (ALP-1376).**
  If a member paid for a booking that held no beds and the lodge filled first, the app cancelled
  the booking and gave the money back. A member who paid by card and had closed the page was not
  told, so they could travel to a lodge with no place for them. They now get one email saying
  the lodge was full, the booking is cancelled, and what goes back to their card or account credit.
  If only their guests' part of the booking was cancelled, it says so, and whether their own place
  still stands.
  A member who paid by bank transfer gets the same email in place of the general cancellation one,
  which gave no reason.

  **What changes for officers:** you get one new notice for each of these cancellations, with the
  same amounts. Each club can switch it off under
  [Delivery Rules](../docs/guides/notification-rules.md). For a bank transfer it replaces the
  "Payment Failed" alert, which now comes only when there is something to check, so a club that switches the notice off is
  not told of the rest. A booking's
  "No emails" switch holds back the member's email, not yours. If the email cannot reach the member,
  you get "Booking email not sent".

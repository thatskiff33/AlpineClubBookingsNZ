# File-size allowances for the review approval's payment link (ALP-1281)

The new behaviour is in its own modules, and the review emails' trigger text
moved out of `email-message-registry.ts`, which ends shorter than it was. What is
left is the lines that join them to three modules already over budget.

file: src/lib/email/booking.ts
lines: 1855
reason: the approval email's sender gains the sentence and button it is told to
  use, and returns whether it was sent. Those are its own parameters, so there
  is nothing here to split out.

file: src/lib/email-message-token-contract.ts
lines: 740
reason: one entry for the new template in the map of tokens an edited email may
  leave out. Keeping one template's entry elsewhere would hide it from the
  reader of that map.

function: src/components/admin/booking-requests/booking-approvals-panel.tsx#BookingApprovalsPanel
lines: 560
reason: one property that passes the email's outcome to `bookingReviewNotice`,
  which already holds the messages outside this component.

# Size allowances for ALP-1283

The bed check for a new draft and the officer's note each have a module of their
own (`booking-draft-placement.ts`, `no-beds-held-note.tsx`).

function: src/app/(authenticated)/bookings/[id]/_components/booking-payment-cards.tsx#BookingPaymentCards
lines: 327
reason: one value both draft cards already in this function read, so a draft
  waiting for an officer offers neither. Splitting would move it off the cards.

function: src/components/admin/booking-requests/booking-approvals-panel.tsx#BookingApprovalsPanel
lines: 562
reason: the one line that places the note on the card, beside the card's other
  notes.

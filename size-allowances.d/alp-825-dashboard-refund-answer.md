# File-size allowance for the dashboard-refund answer

file: src/lib/stripe-webhook-service.ts
lines: 1629
reason: charge.refunded has to record which dashboard refund paid a stuck
  card refund before it queues the Xero note, or the note credits that refund
  again in full. The decision lives in card-refund-dashboard-answer-store.ts;
  what stays here is the one call after the charge sync and before the note.

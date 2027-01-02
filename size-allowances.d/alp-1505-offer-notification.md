The offer pass records the offer's notification entry (#5467, `INV-CAP-048`).

file: src/lib/waitlist.ts
lines: 1152
reason: the import and the one call, which must run in the offer's own transaction;
  the writer, the reconcile and the prune are in `member-notifications.ts`.

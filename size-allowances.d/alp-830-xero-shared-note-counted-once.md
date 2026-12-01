# File-size allowances for #5466

file: src/lib/xero-inbound/credit-note-repairs.ts
lines: 975
reason: the recount's note being synced asks the one shared-note rule
  (`shared-note-owner.ts`) which payment counts it, directly or by allocation,
  beside the recount's existing count-once rule (#4444), and reads the same
  closures over that recount's rows. The rule itself, and the test of a
  counting row, live in `shared-note-owner.ts`; what stays here is the call.

file: src/lib/xero-refund-note-link-repair.ts
lines: 919
reason: the Stripe refund-note link repair switches a payment's direct rows on
  and off, so after its commit it names the notes it changed and calls the one
  recount helper (`recountPaymentsSharingNote`) for each. Four lines in the
  apply loop that owns the commit; the helper lives in its own module.

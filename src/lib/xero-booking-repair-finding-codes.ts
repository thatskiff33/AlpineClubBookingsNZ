// The finding codes of the booking-vs-Xero repair check. Split from
// xero-booking-repair-types.ts so that leaf stays within its size budget (#5204).
export const XERO_BOOKING_REPAIR_FINDING_CODES = [
  "MISSING_PRIMARY_INVOICE",
  "STALE_PRIMARY_INVOICE_DETAILS",
  "CANCELLED_BOOKING_OPEN_INVOICE",
  "MISSING_SUPPLEMENTARY_INVOICE",
  "MISSING_MODIFICATION_CREDIT_NOTE",
  "MISSING_CREDIT_NOTE_ALLOCATION",
  "MISSING_ACCOUNT_CREDIT_NOTE",
  "CANCELLED_IN_FLIGHT_PAYMENT",
  "LATE_CAPTURE_AFTER_CANCELLATION",
  // #3635: a late capture a treasurer kept on a cancelled booking, whose
  // booking payment Xero has no invoice for.
  "KEPT_LATE_CAPTURE_WITHOUT_XERO_INVOICE",
  // #3953 (`INV-PAY-139`): a change's card capture no Xero invoice records.
  "ADDITIONAL_CAPTURE_NOT_RECORDED_IN_XERO",
  // #4324 (`INV-PAY-144`): a kept late capture for a booking change on a
  // cancelled, invoiced booking that Xero does not record.
  "KEPT_LATE_CAPTURE_NOT_RECORDED_IN_XERO",
  // #3635 round-3 R5: a kept capture an officer recorded by hand in Xero was
  // refunded; the app raises no note for it, so an officer records the refund
  // by hand too. Report-only, never actionable.
  "KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND",
  // #3924 round 7 (money M2, `INV-PAY-122`): a late capture whose approved
  // refund was closed as paid another way, and whose Xero receipt - which the
  // close's bank-transfer note waits for - failed or was never queued.
  "PAID_ANOTHER_WAY_LATE_CAPTURE_WITHOUT_XERO_RECEIPT",
  // #3924 round 8 (owner, 8 Oct 2026: "Raise a refund note for all"): that
  // close's receipt is in Xero - a change's invoice sent after the close, or
  // a receipt row that failed after its link - and its note was never queued.
  "PAID_ANOTHER_WAY_REFUND_NOTE_NOT_QUEUED",
  // #3924 round 9: that close's receipt - the change invoice or the late
  // charge's own receipt - was resolved by hand in Xero after the close, so
  // the app raises no note for it; an officer records by hand the share of
  // the close's bank-transfer refund its own notes do not cover. Report-only;
  // not raised once any note row of the close exists (round 10).
  "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND",
  "PAID_ANOTHER_WAY_REFUND_NOTE_AWAITS_CREDIT_RELEASE", // #4381: the sweep holds it; its note follows once the sweep records it, never by hand
  // #3924 round 12: a late capture's card refunds that no note will answer -
  // its receipt is the app's invoice in Xero, but its row was resolved by
  // hand, so every card-refund path reads it so - and that no record-by-hand
  // finding above names. Report-only.
  "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND",
  "BLOCKED_BY_XERO_OPERATION",
  "XERO_LINK_MISMATCH",
  "XERO_AMOUNT_MISMATCH",
  "MANUAL_REVIEW_REQUIRED",
  // B5 (#2262): informational, never actionable. A cash / off-Xero settlement
  // is PAID with no Xero objects BY DESIGN, so it must not classify as the
  // MISSING_PRIMARY_INVOICE critical finding with its QUEUE_PRIMARY_INVOICE
  // action — that action would mint (and email) an awaiting-payment invoice for
  // money the club already holds.
  "MANUALLY_SETTLED_NO_XERO_EXPECTED",
  // #4299 B1: the same shape for a place the group organiser paid by internet
  // banking - settled on the organiser's combined invoice, so it has no
  // invoice of its own and none may be queued for the joiner.
  "ORGANISER_SETTLED_ON_COMBINED_INVOICE",
  // #3635 (orchestrator decision 2): informational, never actionable. An
  // officer resolved the operation in Xero and the club's records hold no
  // document for it: done, never re-run, but still seen.
  "RESOLVED_IN_XERO_BY_OFFICER",
  // #3548: a completed refund-note row whose note has neither its settling
  // payment nor a skip on record, or is part-settled. Never auto-applied.
  "REFUND_CREDIT_NOTE_UNSETTLED",
  // #3836: a credit-only card booking's invoice with its applied credit never
  // allocated (raised before #3836). Queues the one allocation engine.
  "UNALLOCATED_APPLIED_CREDIT",
  // #4231 (`INV-PAY-118`): a refund request paid back before the booking had
  // an invoice, whose own note was therefore never queued. Queues it.
  "REFUND_REQUEST_NOTE_NOT_QUEUED",
  // #4220: a credit note this booking still has to draw on was spent in Xero outside
  // the app, so Xero will refuse the allocation. Report-only: no action, no Xero call.
  "APPLIED_CREDIT_NOTE_CONSUMED_EXTERNALLY",
  // #5204 (`INV-PAY-168`): overpayment- or prepayment-backed credit Xero does not
  // hold the way the app records it. A failed return (the stored message); held
  // cents Xero never confirmed; a returned slice that may still be allocated.
  // Retry is the only action, never auto-applied after a refusal.
  "CASH_CREDIT_RETURN_FAILED",
  "CASH_CREDIT_SPEND_UNCONFIRMED",
  "CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED",
  // #5269 (`INV-ADDPAY-047`): a card refund on a bank transfer made before the
  // app raised a note for each one. Report only when another note may already
  // cover the payment, or a refund note can still be sent or retried; otherwise
  // an officer records a note they raised by hand.
  "HISTORICAL_CARD_REFUND_MAYBE_COVERED",
  "HISTORICAL_CARD_REFUND_MISSING_NOTE",
] as const;

export type XeroBookingRepairFindingCode =
  (typeof XERO_BOOKING_REPAIR_FINDING_CODES)[number];

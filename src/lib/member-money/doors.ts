import "server-only";

/**
 * THE BOOKING DOORS' ENTRY INTO THE JOURNAL (#4627, Ledger M3b). Server-only,
 * because the context resolver reads the club's settings through the server's
 * Prisma client; `./index` stays importable by a plain-Node operator command.
 *
 * A door resolves its context before its transaction opens, then, inside it,
 * posts the same lines its legacy writer just wrote. Only the callers listed as
 * DOORS in `member-money-journal-writer-census.test.ts` call these.
 */
export type { BookingChargeEvent } from "./internal/booking-charges";
export { isBookingJournalInactive, type BookingJournalContext } from "./internal/journal-activity";
// One statement, kept outside the boundary (`../booking-row-lock`) so a lock-only caller names no journal module (#4845).
export { lockBookingRowForOwnerRead } from "../booking-row-lock";
export { postBookingLedgerJournal, postMemberMergeTransfer, postPendingBookingJournal } from "./internal/booking-posting";
// #4517 (M5b): the app's credit writers. M5c adds officer deductions, outside spend, write-down reversals and the merge's credit transfer.
export {
  postMemberCreditApplication,
  postMemberCreditGiveBack,
  postMemberCreditGrant,
  postMemberCreditGrantReversal,
  postMemberCreditRestore,
  postUnjournaledBookingCreditApplications,
  lockUnjournaledCreditApplicationMembers,
} from "./internal/credit-posting";
// #4521 (M9): an old credit row's history, for the trial run that never saves. A live door passes none of it.
export { CREDIT_ROW_SELECT, creditRowsInUseOrder, lotFacts as readCreditLots, pairReversedGrants, type CreditHistory } from "./internal/credit-posting";
export { deductionLotWhere as creditDeductionLotWhere } from "./internal/credit-posting";
export { creditRowClass, type CreditRowClass } from "./internal/credit-row-class";
export type { CreditSkipReason, LotFact as CreditLot } from "./internal/credit-skip-rules";
export { postedCreditCents as readJournalCreditCents, signedCredit } from "./internal/credit-caps";
export {
  postMemberCreditDeduction,
  postMemberCreditMergeTransfer,
  postMemberCreditOutsideSpend,
  postMemberCreditOutsideSpendUndo,
  postMemberCreditWriteDownReversal,
  type CreditDeductionLots,
  type CreditWriteDowns,
} from "./internal/credit-write-downs";
// #4628 (M3c): a bank-transfer booking's charge before settlement, planned by the legacy side.
export type { StandingChargeLine } from "./internal/booking-pending-charges";
export { resolveBookingDoorClock, resolveBookingMoneyPostingContext, resolveSubscriptionMoneyPostingContext } from "./internal/door-context";

export { journalOnDay, postBookingReceipts, type BookingReceiptDecision } from "./internal/booking-receipts";
// #4521 (M9): what the journal holds of one booking, its deferred checks run early, for the whole-history trial.
export { eventPosted } from "./internal/booking-journal-read";
export { journalEventStands, readBookingCredit, readBookingJournalPosition, readChargeCutSinceCollectedCents, readBookingUnpostedCredit, readBridgedLineIds, runDeferredJournalChecks, type BookingJournalPosition } from "./internal/booking-history-read";
export { collectGroupReceipt, postGroupSettlementReceipt } from "./internal/group-receipt";
export { postOrganiserExtraReceiptHistory, postOrganiserExtraReceipts } from "./internal/organiser-extra-receipt";

// #4516 (M4c): card refunds. R05 at the doors, the sender's reservation step, R12/R13 in the one cash writer,
// a "Paid another way" close's R14, and which debt a recovery row pays.
export { closeKeptCaptureReturn, postRefundObligation, withdrawRefundObligation, type RefundObligationDoor } from "./internal/refund-obligations";
// #4516 (M4d): bank and cash hand-backs, and a late capture the treasurer keeps.
export { postHandBackCloseOut, postHandBackObligation, postHandBackPayment, postKeptCapture, reverseHandBackCloseOut, reverseKeptCapture } from "./internal/hand-backs";
// #5197, #5480: a journal hand-back reopened by an officer (or a dispute-loss one after a late win) owes its debt again.
export { lowerReopenedHandBackObligation, restoreHandBackObligation } from "./internal/hand-backs";
export { stripeKeyOfReservation } from "./internal/refund-family";
export { recoveryRowSlices, reserveCardRefundSlice, type CardRefundObligationRef, type CardRefundReservationOutcome, type CardRefundSliceReservation } from "./internal/refund-reservations";
// #4518 (M6b): one joiner's share of a group organiser's hand-back.
export { groupHandBackShareId } from "./internal/keys";
// #4518 (M6b): a group card payment that settled nothing, and its refund, on the organiser's booking.
export {
  groupCardReceiptCents,
  groupReceiptNamesPayment,
  postHandMadeSupersededGroupRefund,
  postSupersededGroupCapture,
  postSupersededGroupRefund,
  reverseSupersededGroupRefund,
  supersededGroupRefundRecordedRefused,
  supersededGroupCaptureOwedBack,
  supersededGroupCaptureStands,
  unansweredSupersededGroupRefund,
} from "./internal/superseded-group-capture";
export { postCardRefundCash } from "./internal/refund-cash";
export { postPaidAnotherWayClose, type PaidAnotherWayJournalClose, type PaidAnotherWayRest } from "./internal/refund-closes";
// #5268 review: a dead card refund row's debt lowered with the row by the developer's repair (`INV-PAY-169`).
export { planDeadCardRefundDebtLowering, type CardRefundRepairDebtLowering } from "./internal/card-refund-repair-debt";
export { cardRefundObligationOfRecoveryKey, resolveCardRefundObligation, resolveCardRefundSliceObligations, type CardRefundRecoveryRow } from "./internal/refund-obligation-map";
export { MemberMoneyReservationRefused } from "./internal/store";

// #4525 (M13): the primary booking invoice's export manifest, planned beside the sender's lines and recorded after its link.
export { planPrimaryInvoiceManifest, recordPrimaryInvoiceManifest, recordPrimaryInvoiceUpdateManifest } from "./internal/primary-invoice-manifest";
// #4525 (ALP-436): a supplementary invoice's manifest, recorded after its operation completes.
export { planSupplementaryInvoiceLines, recordSupplementaryInvoiceManifest } from "./internal/supplementary-invoice-manifest";
// #4525 (ALP-753): an edit's credit note's manifest, recorded after its operation completes.
export { planModificationCreditNoteLines, recordModificationCreditNoteManifest } from "./internal/modification-credit-note-manifest";
// #4525 (M13): a refund credit note's and its payment's export manifests, recorded after each send.
export { recordRefundNoteManifest, recordRefundNotePaymentManifest, type RefundNoteDoor } from "./internal/refund-note-manifest";
// #4525 (M13): a capture receipt's export manifest, recorded by each capture sender after it stores a Xero payment id.
export { recordCaptureReceiptManifest, type CaptureReceiptManifestInput } from "./internal/capture-receipt-manifest";
// #5721: the Xero payment a capture receipt recorded, for a replay whose row lost it. A read.
export { readCaptureReceiptManifestPayment } from "./internal/capture-receipt-manifest";
// #4525 (M13): a failed-later refund's reversal invoice's export manifest, recorded after its operation completes.
export { recordFailedLaterRefundReversalManifest } from "./internal/refund-note-manifest";
// #4525 (ALP-437): the organiser's combined group invoice's manifest, recorded once the invoice is kept, and released when it is void or gone.
export { recordCombinedGroupInvoiceManifest, releaseCombinedGroupInvoiceManifest } from "./internal/combined-group-invoice-manifest";
// #4525 review: the payments cycle's sweep that releases a combined invoice's cover once its VOID has ended it.
export { sweepVoidedCombinedGroupInvoiceCover, type CombinedCoverSweepResult } from "./internal/combined-group-invoice-manifest";

// #5291: the GST recorded on a booking's charge, for the app's own tax invoice. A read.
export { readBookingInvoiceGst } from "./internal/booking-invoice-gst";

// #4520 (M8 PR 2): Stripe fees (R16) and payouts (R17) from the balance evidence, each fact in its own short transaction.
export { readStripeProviderFactCandidates, postStripeProviderFact, type StripeProviderFact } from "./internal/provider-facts";
export { resolveStripeProviderFactClock } from "./internal/door-context";

// #4519 (M7): subscription charges (R18), exemptions, joining fees (R19), their receipts (R07, R08), a close, and what is let off (R20).
export {
  clearCoveredVoidedCharge,
  closeSubscriptionCharge,
  lockJoiningFeeCharges,
  lockSubscriptionCharges,
  lockSubscriptionChargesOfMembers,
  postHeldSubscriptionManualReceipt,
  postJoiningFee,
  postJoiningFeeXeroReceipt,
  postSubscriptionCharge,
  postSubscriptionExemption,
  postSubscriptionManualReceipt,
  postSubscriptionXeroReceipt,
  restoreClearedVoidedCharge,
  reverseJoiningFeeXeroReceipt,
  reverseJoiningFeeXeroReceiptsOfVoid,
  reverseSubscriptionManualReceipt,
  reverseSubscriptionXeroReceipt,
  reverseSubscriptionXeroReceiptsOfVoid,
  topUpSubscriptionManualReceipt,
  waiveSubscriptionCharge,
  withdrawReplacedVoidedCharges,
} from "./internal/subscription-posting";
// ALP-1396: whether a voided charge is owed or was taken out, and whether a payment stands on it. A read.
export { voidedChargeBooks, type VoidedChargeBooks } from "./internal/charge-standing";

// M1 exposes evidence and account identities only.
export { MEMBER_MONEY_ACCOUNTS } from "./internal/accounts";
export { verifyMemberMoneyJournal } from "./internal/verify";
// M2 (#4514): read-only references a deletion path must respect (D1, #4482).
export { bookingIdsNamedByExportManifest, bookingIdsNamedByJournal, journalRowsNamingDebtor } from "./internal/references";
// M3a (#4626): the one posting command, its plan types, keys and tax split.
// The booking doors reach it only through M3b's adapter in `./doors`
// (`member-money-journal-writer-census.test.ts` admits exactly those callers).
export { eventKeyPrefixOf, memberMoneyEventKeys } from "./internal/keys";
export {
  MemberMoneyPlanError,
  type MemberMoneyDebtor,
  type MemberMoneyPlan,
  type MemberMoneyPostingContext,
  type MemberMoneySource,
} from "./internal/plan";
export { postMemberMoneyEvent, resolveMemberMoneyPostingContext, reverseMemberMoneyJournal } from "./internal/post";
export { MemberMoneyPostingConflictError } from "./internal/store";
export { allocateTaxAcrossLines, splitTaxInclusiveGross } from "./internal/tax";
// #5208: whether a new primary invoice carries the journal's GST on each line.
export type { XeroTaxOverrides } from "./internal/primary-invoice-plan";
// M3b (#4627): the rule mapping a legacy booking line to its journal component,
// shared by the doors' adapter and the comparison census. The doors' own entry,
// which reads settings through the server's client, is `./doors` (server-only),
// so a plain-Node operator command can still import this index.
export { bookingChargeIdentity, journalComponentOfLegacyLine, keptCapturePaymentIntentOfIdentity, refundCloseOutRecordOfIdentity } from "./internal/booking-charges";
export {
  countBookingJournalEvents,
  isJournalEraBooking,
  readBookingJournalCharges,
  readJournalSince,
  type BookingJournalCharges,
} from "./internal/booking-journal-read";
export { bookingJournalInactiveReason } from "./internal/journal-activity";
// #4517 (M5b): the census lists credit rows the app doors left unjournaled. It posts nothing.
export { listUnjournaledCreditRows, type UnjournaledCreditFinding } from "./internal/credit-posting";
// #4517 section 5: the credit conservation report, run by the same command in the same snapshot.
export { readCreditBalanceCensus, type CreditBalanceCensus, type CreditBalanceDifference } from "./internal/credit-balance-census";

// M4a primitives: production doors reach them only through M4c's `./doors` entry.
export { memberMoneyApplicationKeys, memberMoneyChainKey } from "./internal/keys";
export { reserveMemberMoneyRefund, MemberMoneyReservationRefused } from "./internal/store";
export { releaseMemberMoneyRefundReservation } from "./internal/post";

// M4b operator commands use the same adapter and read-only census as the receipt doors.
export { postBookingReceipts } from "./internal/booking-receipts";
export { receiptPopulationPaymentIds, readBookingReceiptCensus } from "./internal/receipt-census";
// M6a: independent, read-only organiser receipt comparison; historical gaps remain M9's to post.
export { groupSettlementPopulationIds, readGroupSettlementCensus, type GroupSettlementCensusClass, type GroupSettlementCensusFinding } from "./internal/group-receipt-census";

// M4c operator command: the refund census, the exact reconciliation of stranded reservations and the OPERATOR release.
export { isRefundReservationOpen, readOpenRefundReservationsOnCharges, readBookingRefundCensus, reconcileMadeRefundReservations, releaseReservationByOperator, type RefundCensusFinding } from "./internal/refund-census";
// #5438: the unbalanced refund families a whole withdrawal after a merge left, and their owner-run repair.
export { repairBookingRefundFamilies } from "./internal/refund-census";
export type { RefundFamilyClose } from "./internal/refund-family";
// #5668: the same families for a page of bookings, for the nightly booking money check.
export { readUnbalancedRefundFindings, type UnbalancedRefundFinding } from "./internal/refund-census";
// M4d (#5185): the hand-back classes, defined once, and their read for the booking-ledger census and its report v3.
export { HAND_BACK_CENSUS_CLASSES, type HandBackCensusClass } from "./internal/refund-census";
export { classifyHandBacks, heldCaptureReturnOwedCents, heldHandBackOwedCents, readBookingHandBackJournal, type BookingHandBackJournal } from "./internal/hand-back-census";
// M4c: the one test for a refused card refund reservation, for the senders' callers (runner, webhook holds).
export { isCardRefundReservationRefusal } from "./internal/refund-refusal";
// M8 PR 1b (#5069): every Stripe clearing leg with its event, for the read-only clearing report.
export { countStripeFeeInputGstDatedBetween, journalHoldsInputGstLegs, journalKeysOfStripeClearingLegs, readStripeClearingLegs, readStripeFeeInputGstCents, readStripeGroupReceiptKeys, type StripeClearingLeg } from "./internal/stripe-clearing-read";
// #4519 (M7): cash a subscription charge received that pays nothing (a read), and the pure plans M9 (#4521) back-posts history through.
export { readJoiningFeesToCheck, readSubscriptionHeldCents } from "./internal/subscription-receipt-read";
// ALP-1394: a joining fee an earlier release charged, from the one record it kept.
export { listJoiningFeesWithoutRow, readPostedJoiningFees } from "./internal/joining-fee-read";
export { readJoiningFeePosition } from "./internal/joining-fee-census";
export { planJoiningFee, planSubscriptionCharge, planSubscriptionReceipt, planSubscriptionReduction, type SubscriptionChargeFacts } from "./internal/subscription-charges";
// #4519 (M7): the owner-run, read-only comparison of every subscription charge with its journal.
export { countChargeJournals, readChargePositions, readSubscriptionCensus, type ChargePosition, type SubscriptionCensus, type SubscriptionCensusFault, type SubscriptionCensusNote } from "./internal/subscription-census";
/** ALP-1230: the hand-backs recorded as paid in cash, for the officer comparing refunds with the bank (read-only). */
export { readHandBacksPaidInCash } from "./internal/hand-backs";

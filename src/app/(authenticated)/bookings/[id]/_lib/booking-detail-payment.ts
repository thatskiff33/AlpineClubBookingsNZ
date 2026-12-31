import type { FeatureFlags } from "@/config/schema";
import {
  getCancellationSettlementBreakdown,
  getPaymentDisplayStatus,
  noPaymentCancellationWording,
} from "@/lib/payment-status-display";
import {
  type BookingAmountOwed,
  bookingWorthCents,
  recordedChangeFeeCents,
} from "@/lib/booking-payment-state";
import { refundAppealCeilingParts } from "@/lib/manual-refund-task-settlement-rules";
import { NO_SUPERSEDED_HELD_BACK } from "@/lib/open-card-refund-owed-by-charge";
import type { SupersededCaptureHeldBackReading } from "@/lib/superseded-capture-hold-back";
import { keptAppliedCreditCents as keptAppliedCreditCentsOf } from "@/lib/member-credit-booking-rows";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { isOwnAmountDueNow, isSwitchableToInternetBanking, requiresSavedPaymentMethod } from "@/lib/booking-payment-flow";
import {
  bookingPaymentTaken,
  getNetCollectedCashParts,
} from "@/lib/payment-net-collected";
import { heldRefundSummary, latestRefundAppealSummary } from "@/lib/refund-appeal-summary";
import { savedPaymentMethodForBooking } from "@/lib/saved-payment-method";
import type { BookingNarrativeState } from "@/lib/booking-narrative";
import type { BookingDetailRecord } from "./load-booking-detail";
import { bookingOwner } from "@/lib/booking-owner";
import type { HeldRefundRecipient } from "@/lib/booking-modified-email-copy";
import type { BookingDetailViewer } from "./booking-detail-viewer";
import type { BookingDetailEditAccess } from "./booking-detail-edit-access";
import type { BookingDetailLinkedParty } from "./booking-detail-linked-party";

/**
 * WHERE THE MONEY STANDS (#2958): the payment projection every payment card
 * and the cancellation outcome read — the settlement breakdown, the display
 * status, the internet-banking record, the switch-at-pay gate, the refundable
 * remainder, the applied credit and the amount due, and which of the member's
 * pay doors is open. Pure: every figure is derived from the loaded payment row
 * by the canonical helpers; nothing here settles, captures or refunds. The
 * server routes behind each card re-derive their own conditions.
 *
 * Moved verbatim from `page.tsx`, comments included.
 */
export function resolveBookingDetailPayment({
  booking,
  modules,
  viewer,
  access,
  party,
  amountOwed,
  narrativeState,
  supersededHeldBack = NO_SUPERSEDED_HELD_BACK,
  uncountedNoteCents = 0,
}: {
  booking: BookingDetailRecord;
  modules: FeatureFlags;
  viewer: BookingDetailViewer;
  access: BookingDetailEditAccess;
  party: BookingDetailLinkedParty;
  /** #3991: the page's one read of what is owed (`readBookingAmountOwed`, via the history loader). */
  amountOwed: BookingAmountOwed;
  /**
   * #4069 stage 2 (`INV-PAY-177`): the narrative's state, from the same
   * snapshot as `amountOwed` (the history loader). REQUIRED: the pay card is
   * left out where the narrative says the group organiser pays.
   */
  narrativeState: BookingNarrativeState;
  /** #4872: the payment's live superseded-capture hold-back (`loadSupersededHeldBack`); none by default. */
  supersededHeldBack?: SupersededCaptureHeldBackReading;
  /** ALP-1230: refunds its credit notes show beyond the stored total (`loadUncountedNoteCents`), which the appeal route nets too. */
  uncountedNoteCents?: number;
}) {
  const { canManageBooking, isBookingOwner, nonOwnerAdminViewer, canSeeOwnerCredit } = viewer;
  const { isDeleted } = access;
  const { hasProvisionalChildren, isProvisionalChild, isFlaggedProvisional } =
    party;
  const settlementBreakdown = getCancellationSettlementBreakdown(
    booking.payment?.refundedAmountCents ?? 0,
    booking.creditsFromCancellation
  );
  const cancellationSettlement = booking.payment ? settlementBreakdown : null;
  // ALP-1001: worked out with or without a payment row. Credit applied when
  // the booking was made is restored by its cancellation even when no payment
  // was ever taken, or no payment row exists yet (`restoreCreditFromBooking`).
  const restoredAppliedCreditCents = settlementBreakdown.restoredAppliedCreditCents;
  // ALP-1010: what the cancellation did not return of that applied credit, by
  // the rule Net Collected counts it by (`keptAppliedCreditCents`), from the
  // ledger figure the page read once and the restored figure above.
  const keptAppliedCreditCents = keptAppliedCreditCentsOf({
    bookingStatus: booking.status,
    appliedCreditCents: amountOwed.appliedCreditCents,
    restoredCreditCents: restoredAppliedCreditCents,
  });
  // The outcome card's sentence when there is no payment row, so no badge:
  // the badge's own sentence for no payment taken (`INV-SSOT`).
  // ALP-1001: told what was applied (the ledger figure the page read once) and
  // what came back, so it never says "nothing needed to be returned" of credit
  // the cancellation kept.
  const noPaymentRowDetail = noPaymentCancellationWording({
    appliedCreditCents: amountOwed.appliedCreditCents,
    restoredCreditCents: restoredAppliedCreditCents,
    ownerCreditHidden: !canSeeOwnerCredit,
  }).detail;
  // #3924: a payment of money (`hasCapturedPayment`) that Net Collected's
  // capture rule also says took it (`netCollectedPaymentTookMoney`), the rule
  // the retained line below reads - not the status alone. A never-paid
  // Internet Banking payment a Xero credit note folded to PARTIALLY_REFUNDED
  // has no captured ledger row and took no money. #3949: the rule is told
  // whose payment it is, for an organiser's settle mirror. ALP-941: both
  // halves are `bookingPaymentTaken`, the answer the headline and the
  // timeline are handed too, and the status badge below.
  const originalPaymentCaptured = bookingPaymentTaken(booking) !== null;
  const paymentDisplay = booking.payment
    ? getPaymentDisplayStatus({
        bookingStatus: booking.status,
        paymentStatus: booking.payment.status,
        refundedAmountCents: booking.payment.refundedAmountCents,
        credits: booking.creditsFromCancellation,
        // #3991: no "Credit Issued" badge for a viewer kept from the owner's credit.
        ownerCreditHidden: !canSeeOwnerCredit,
        paymentTaken: originalPaymentCaptured,
        appliedCreditCents: amountOwed.appliedCreditCents,
        // ALP-1009: only a card payment's refund reads "to Card".
        paymentSource: booking.payment.source,
      })
    : null;
  const internetBankingPayment =
    booking.payment?.source === "INTERNET_BANKING" ? booking.payment : null;
  // ALP-1276 (`INV-MOD-013`): while an officer's review keeps the booking from
  // being paid, no control or notice below asks for a card or a payment. The
  // review notice says why (`bookingReviewNoticesFor`).
  const reviewBlocksPayment = openReviewBlocksNewPayment(booking);
  // Switch-at-pay: a card PAYMENT_PENDING booking can move to Internet Banking
  // when the module is on (an organiser-settled or already-IB booking cannot).
  //
  // #4019: an approved member whole-lodge booking is the one
  // CONFIRMED booking that can still owe its whole price with no receivable
  // minted — the approval leaves the payment method to the member when both
  // modules are on — so it gets the same switch. It is already capacity-holding
  // through its hold, so the switch route sets no bed-hold clock on it. The
  // predicate is the same one the switch route applies
  // (`isSwitchableToInternetBanking`, booking-payment-flow.ts).
  const canSwitchToInternetBanking =
    modules.xeroIntegration &&
    modules.internetBankingPayments &&
    !isDeleted &&
    canManageBooking &&
    !internetBankingPayment &&
    isSwitchableToInternetBanking(booking) &&
    !booking.organiserSettled &&
    // #4357 (`INV-PAY-119`): a $0 booking still owing a recorded change fee
    // can switch too.
    bookingWorthCents({ finalPriceCents: booking.finalPriceCents, changeFeeCents: booking.payment?.changeFeeCents ?? null }) > 0;
  // #3811: what the club kept of what was paid is this booking's cash part of
  // Net Collected (`getNetCollectedCashParts`), so it can never read higher
  // than Net Collected counts: an open hand-back refund is taken off straight
  // away (owner decision on #3372, 3 Oct 2026), and shown beside the line.
  const retainedCash = booking.payment
    ? getNetCollectedCashParts({ ...booking.payment, booking })
    : null;
  // ALP-1230 (`INV-PAY-195`): a refund on hold is neither refunded nor retained until an officer answers.
  const heldRefund = heldRefundSummary(booking.refundRequests);
  const refundOnHoldCents = heldRefund?.status === "PENDING" ? heldRefund.cents : 0;
  /** An officer reading someone else's booking is never told the money is theirs. */
  const refundOnHoldTo: HeldRefundRecipient = isBookingOwner ? "you" : bookingOwner(booking).memberId ? "the member" : "the organisation";
  const retainedAfterCancellationCents = Math.max(0, (retainedCash?.heldCashCents ?? 0) - refundOnHoldCents);
  const handBackOwedAfterCancellationCents = retainedCash?.handBackOwedCents ?? 0;
  // #3924: the note that a refund is still being paid back by hand is for the
  // booker and officers, not a linked guest viewing the booking. #3991: that
  // audience is the page's one `canSeeOwnerCredit`, which also gates the
  // cancellation's account-credit lines — credit held for the owner and their
  // previously applied credit restored are the owner's money.
  const showHandBackOwedNote = handBackOwedAfterCancellationCents > 0 && canSeeOwnerCredit;
  const showCancellationCreditLines = canSeeOwnerCredit;
  // ALP-1239: the card is shown to a linked guest too, so it is handed no free text.
  const latestRefundAppeal = latestRefundAppealSummary(booking.refundRequests);
  // #3827 (`INV-PAY-118`): net of every hand-back still promised back by bank
  // transfer, of the credit minted from late cash and (#4124) of the card
  // refunds still owed - the figure the appeal route caps at.
  const appealCeiling = refundAppealCeilingParts(booking.payment, booking.creditsFromCancellation, supersededHeldBack, uncountedNoteCents);
  const maxRefundableCents = appealCeiling.ceilingCents;
  // #4124: the card refund still owed that lowered it, for the appeal form's
  // "still being refunded to your card" line. Owner-only: the line is
  // second-person, about the owner's card.
  const appealCardRefundOwedCents = isBookingOwner ? appealCeiling.cardRefundOwedCents : 0;
  // #1967: once the member's own place is settled by Internet Banking there is
  // no card on file for the later guest charge, so keep the guest-payment-link
  // affordance visible AFTER the switch too (the pre-switch warning below only
  // renders while the switch button is still available). Owner-only: the copy
  // is second-person and the emailed link goes to the member.
  const showGuestPaymentLinkStandalone =
    !isDeleted &&
    isBookingOwner &&
    hasProvisionalChildren &&
    Boolean(internetBankingPayment) &&
    booking.status !== "CANCELLED";

  // Issue #777: a provisional/on-hold PENDING booking shows no pay control,
  // which left testers unsure whether one should exist. The "Save Payment
  // Method" card below already explains the save-card flow, so the on-hold
  // explanation is only needed when that card is not showing.
  // Member self-service "Save Payment Method" card (#1303): gated positively on
  // the booking owner so a non-owner admin never sees it. An admin entering
  // their own card on a member's booking is a footgun with no legitimate use,
  // and the owner-positive gate is robust to read-only admin viewers (#1289).
  // Shown exactly when the auto-charge cron would find nothing to charge
  // (#3266, #3269, epic #3270): `savedPaymentMethodForBooking` is the ONE answer
  // to "may this booking be charged off-session?" — the booking's own row first,
  // then its split parent's, each needing customer, card AND SetupIntent
  // (`INV-PAY-053`). Keyed on that rather than on "no SetupIntent yet" or on the
  // card column alone: an abandoned replacement or a card retired after a
  // Stripe refusal (#3268) leaves an intent id behind with nothing chargeable,
  // and a legacy split child can carry a copied card that was never saved
  // through a SetupIntent — both must show the form. The same const is returned
  // for the admin "Confirm pending guests" button's will-charge wording
  // (rendered by `_components/booking-admin-tools-section.tsx`), so the page can
  // never promise a charge while asking for a card, or the reverse.
  const savedCard = savedPaymentMethodForBooking({
    payment: booking.payment,
    parentBooking: booking.parentBooking,
  });
  // ALP-1385: only while a non-member is still on it (`requiresSavedPaymentMethod`,
  // the rule `create-setup-intent` refuses by); after that it is paid below.
  const waitsOnNonMembers = requiresSavedPaymentMethod(booking);
  const showSavePaymentMethodCard =
    isBookingOwner &&
    !isDeleted &&
    !internetBankingPayment &&
    waitsOnNonMembers &&
    !reviewBlocksPayment &&
    savedCard === null;
  // Suppress when a more specific provisional banner already explains the
  // on-hold/no-charge state (the split-booking child and the bumped-guest
  // flagged-provisional notices both render near the top of the page). Also
  // suppress for any non-owner admin-type viewer: the notice is owner-second-
  // person ("your place/your guests/your stay"), so a Full Admin, Booking
  // Officer, or read-only admin viewing someone else's booking never sees it
  // (#1303/#1289). nonOwnerAdminViewer subsumes the earlier actingAsAdmin case.
  const showPaymentOnHoldNotice =
    !isDeleted &&
    !nonOwnerAdminViewer &&
    waitsOnNonMembers &&
    !reviewBlocksPayment &&
    !showSavePaymentMethodCard &&
    !isProvisionalChild &&
    !isFlaggedProvisional;

  // The Stripe payment card and the payment-required banner render under the
  // same condition so the banner can never point at a missing card. Member
  // self-service "Complete Payment" (#1303): gated positively on the booking
  // owner so a non-owner admin never sees the member pay/banner controls.
  // #4069 stage 2: never beside "Your group organiser pays". The card could
  // not pay there anyway: every pay door refuses an organiser-settled booking
  // (`create-payment-intent`, the Internet Banking switch, the manual settle),
  // and a joiner who must pay for themselves is moved off it first
  // (`releaseUnpaidJoinersToMemberPaysInTx`), after which the cash cover
  // answers `owes` and the card is back. Every other state keeps the card: a
  // member who owes must still be able to pay (the status gate is stage 3's).
  // ALP-1385 (`INV-HOST-058`): a hold with no non-members left is paid here too,
  // while it has something to pay.
  const ownAmountDueNow = isOwnAmountDueNow(booking, amountOwed.dueCents);
  const showCompletePaymentCard =
    isBookingOwner &&
    !isDeleted &&
    !internetBankingPayment &&
    ownAmountDueNow &&
    !reviewBlocksPayment &&
    narrativeState !== "organiser_pays";

  // Issue #778: surface auto-applied member credit (display only). #3991: the
  // LEDGER credit the intent is minted against, from the page's one read — not
  // the payment row's mirror column — so the card, the `{amountDue}` token and
  // the narrative quote one figure.
  const creditAppliedCents = amountOwed.appliedCreditCents;
  const showCreditApplied =
    canManageBooking &&
    creditAppliedCents > 0 &&
    ownAmountDueNow;
  // #3750: through the one home, so a change fee recorded on the payment is
  // part of what the page says is due.
  const amountDueAfterCreditCents = amountOwed.dueCents; // floored at zero
  // #3955 review F8: a change fee recorded on an unpaid booking's payment is
  // owed with the price, so the card shows it as its own row and the
  // breakdown adds up to the amount due.
  const changeFeeOwedCents = ownAmountDueNow
    ? recordedChangeFeeCents(booking.payment)
    : 0;
  const showAmountBreakdown = showCreditApplied || changeFeeOwedCents > 0;
  // What the pay card charges: net of credit only where the card says so.
  const cardAmountDueCents = showCreditApplied
    ? amountDueAfterCreditCents
    : bookingWorthCents({
        finalPriceCents: booking.finalPriceCents,
        changeFeeCents: booking.payment?.changeFeeCents ?? null,
      });

  return {
    cancellationSettlement,
    restoredAppliedCreditCents,
    keptAppliedCreditCents,
    noPaymentRowDetail,
    paymentDisplay,
    internetBankingPayment,
    canSwitchToInternetBanking,
    originalPaymentCaptured,
    retainedAfterCancellationCents,
    refundOnHoldCents,
    refundOnHoldTo,
    handBackOwedAfterCancellationCents,
    showHandBackOwedNote,
    showCancellationCreditLines,
    latestRefundAppeal,
    maxRefundableCents,
    appealCardRefundOwedCents,
    showGuestPaymentLinkStandalone,
    savedCard,
    showSavePaymentMethodCard,
    showPaymentOnHoldNotice,
    showCompletePaymentCard,
    creditAppliedCents,
    showCreditApplied,
    changeFeeOwedCents,
    showAmountBreakdown,
    amountDueAfterCreditCents,
    cardAmountDueCents,
  };
}

export type BookingDetailPayment = ReturnType<typeof resolveBookingDetailPayment>;

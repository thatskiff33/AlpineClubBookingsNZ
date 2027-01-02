// The batch edit's transaction result, moved verbatim from
// `booking-batch-modification-service.ts` to keep that file under its size
// ceiling (#5145). Types, and (#5149, #5238) the spreads that read off them, so
// that file adds no line for the facts they carry. `ModifiedBooking` has one home for
// both edit services, `booking-modification-modified-booking.ts` (#4516 merge,
// `INV-SSOT`); it is re-exported here so each service keeps one import line.
import type { BookingGuest, PaymentSource, PaymentStatus } from "@prisma/client";

import type { NewlyBlockedBooking, OpenedOtherHalf } from "@/lib/adult-supervision-party";
import type { FreedBookingNights } from "@/lib/booking-edit-freed-nights";
import type { ModifiedBooking } from "@/lib/booking-modification-modified-booking";
import type { FreeHoldOutcome } from "@/lib/free-hold-settle";
import type { EditQuotedFigures } from "@/lib/edit-quoted-figures";
import type { BookingModificationPaymentContext } from "@/lib/booking-modification-settlement";
import type { BookingModificationSettlementMethod, ResolvedGuestNameUpdate } from "@/lib/booking-modify";
import type { FinishedStayChangeFeeRule, FinishedStayCorrection } from "@/lib/booking-finished-stay-correction";
import type { OfficerWorkPartyCorrection } from "@/lib/booking-batch-work-party-correction";
import type { MemberGuestAddNotificationRow } from "@/lib/member-guest-add-policy";
import type { PromoCoverageNotice } from "@/lib/promo-cap-coverage";
import type { PromoChangeNotAppliedNotice } from "@/lib/promo-change-not-applied";

export type { ModifiedBooking };

export type BatchModificationTransactionResult =
  BookingModificationPaymentContext & {
    /** #3954: the reduction cancelled the unpaid ask outright, for the member's email. */
    unpaidAskCancelled: boolean;
    /** #3954 (#5149): how much of the reduction the unpaid ask took instead of coming back. */
    unpaidAskOffsetCents: number;
    /**
     * The plain figure the emails, the response body and the Xero leg read.
     * Inherited from `BookingModificationPaymentContext` until #3371 replaced
     * that field with `additionalAsk`; it is restated here because those
     * consumers want a number and the minter must not be handed one.
     */
    additionalAmountCents: number;
    billedToOrganiserCents: number; // #4299: invoiced to the group organiser, not asked of this member
    booking: ModifiedBooking;
    /** #5238 (`INV-MOD-062`): the figures the save compared with its caller's. */
    quotedFigures: EditQuotedFigures;
    /** ALP-1431: what became of a hold this edit left free; `finishFreeHold` runs its after-commit half. */
    freeHold: FreeHoldOutcome;
    /** #3232: the deferred hosting reconciliation, when the caller asked for it. */
    pendingHostingReconcile?: () => Promise<void>;
    priceDiffCents: number;
    changeFeeCents: number;
    /**
     * #3232 D2: this booking's change fee was WAIVED, not absent.
     *
     * Without it a waived fee is an unmarked zero, and "no fee was due" and "we
     * waived it because our own supervision rule compelled this move" are the
     * same 0 in the modification row, the audit trail and the Xero leg. A
     * treasurer reconciling change-fee income against the club setting has
     * nothing to reconcile against, and the dependent's history reads as an
     * ordinary member-initiated edit to a booking the member never asked to
     * move.
     */
    changeFeeWaived: boolean;
    /**
     * #3232 (fix round): this edit's settlement genuinely needs a card-or-credit
     * choice, whichever way it was priced.
     *
     * `calculateModificationSettlementOptions` answers this as
     * `cardRefundAmountCents > 0 || creditRefundAmountCents > 0` — an OR over BOTH
     * options — and the two are computed from separate policy tiers, so one can
     * resolve to zero while the other does not. A caller that inferred the need
     * from the RESOLVED amounts of a quote priced one way therefore disagreed with
     * the write's own refusal, and the disagreement deadlocked the member: see
     * `combineLinkedMoveQuote`.
     */
    requiresSettlementMethod: boolean;
    refundAmountCents: number;
    accountCreditAmountCents: number;
    promoRemoved: boolean;
    promoChanged: boolean;
    // #2390: set only when a usage cap stopped the promotion reaching somebody
    // on the repriced booking; null means everyone it applies to is covered.
    promoCoverage: PromoCoverageNotice | null;
    // #3179: set only when this edit carried a promo-code change it could not
    // honour and dropped. Null means nothing the member asked for was left
    // undone — never "there was no promo code".
    promoChangeNotApplied: PromoChangeNotAppliedNotice | null;
    choreWarnings: string[];
    datesChanged: boolean;
    adminOverride: boolean;
    /**
     * #3750: set only on a finished-stay correction — the change request it
     * executed and which half of the owner's fee rule priced it — so the audit
     * row says why a finished booking moved.
     */
    finishedStayCorrection:
      | (FinishedStayCorrection & {
          changeFeeRule: FinishedStayChangeFeeRule;
          confirmOverCapacity: boolean;
        })
      | null;
    /** Fork triyder/AlpineClubBookingsNZ#119: set only on an officer's work-party correction, for the audit. */
    officerWorkPartyCorrection: OfficerWorkPartyCorrection | null;
    notifyMember: boolean;
    capacityOverridden: boolean;
    oldCheckIn: Date;
    oldCheckOut: Date;
    oldGuestCount: number;
    addedGuests: BookingGuest[]; // #4030: the rows this edit created, named in its change email
    hasIssuedXeroInvoice: boolean;
    paymentStatus: PaymentStatus | null;
    paymentSource: PaymentSource | null;
    paymentReference: string | null;
    zeroDollarAutoPaid: boolean;
    primaryInvoiceBillsIncrease: boolean; // #5288: the Xero leg raises the primary invoice, which bills it
    supersededPrimaryPaymentIntents: { length: number };
    xeroAdditionalAmountCents: number;
    xeroRefundAmountCents: number;
    appliedCreditGivenBackCents: number;
    heldForCheckCents: number; refundCheckRaised: boolean; // ALP-1230
    refundedExcessCreditCents: number; // F20 (#1887): an unpaid booking's applied credit the lower price freed
    settlementMethod: BookingModificationSettlementMethod | null;
    policyRetainedAmountCents: number;
    guestNameUpdates: ResolvedGuestNameUpdate[];
    guestIdentityChanged: boolean;
    identityOnlyModification: boolean;
    // #2266: this edit changed ONLY the stored credit election (#2265) — no
    // member email, exactly like an identity-only edit.
    creditElectionOnlyModification: boolean;
    // #2266: the election as stored after this edit, and whether it moved.
    creditElectionCents: number | null;
    creditElectionChanged: boolean;
    // #1372: this edit newly dropped a paid (capacity-holding) booking into the
    // blocked minors-only review state, so the post-tx step alerts admins.
    minorsOnlyReviewNewlyFlagged: boolean;
    /** The same for the other half of a split booking (`INV-HOST-055`). */
    otherHalvesBlocked: NewlyBlockedBooking[];
    otherHalfNotice: string | null; // what the reply says of it
    otherHalvesOpened: OpenedOtherHalf[]; // the same as facts, for a linked move's offer
    openedNights: string[]; // this booking's own nights the edit left a child with no adult on
    // MG2 #2307: cross-family member guests added by this edit, to be told after
    // the commit. Empty on every family-scope modification.
    memberGuestNotificationRows: MemberGuestAddNotificationRow[];
    /** The rows created and the placeholders linked, for the family notice (`INV-LIFE-074`). */
    guestsPutOnBooking: Array<{ id: string; memberId: string | null }>;
    // MG4 #2309: cross-family member guests this edit took OFF the booking, to
    // be told after the commit. Empty on every family-scope modification.
    withdrawnMemberGuests: Array<{
      targetMemberId: string;
      context: "REQUEST_CANCELLED" | "TAKEN_OFF";
    }>;
    // ALP-1219: the nights a bed came free, for the waitlist pass after commit.
    freedNights: FreedBookingNights | null;
  };

/**
 * #5149 (maintainers' review, 18 Nov 2026): what the edit's settlement did with
 * a reduction, surfaced on the response beside `policyRetainedAmountCents` for
 * a caller that must say where the money went rather than re-derive it
 * (`INV-SSOT-001`): how much an unpaid ask took (#3954, `INV-PAY-120`),
 * whether a dispute holds the refund for the treasurer (`INV-PAY-154`), and
 * whether a reduction's refund goes back to the card rather than by bank
 * transfer: the settlement's own `hasSucceededPayment`, which on a reduction
 * is `editReductionRefundsToCard` (`INV-PAY-160`).
 */
export type BatchModificationSettlementFacts = {
  unpaidAskOffsetCents: number;
  refundHeldForDispute: boolean;
  reductionRefundsToCard: boolean;
};

/** The response's settlement facts, read off the transaction result in one spread. */
function batchModificationSettlementFacts(
  result: Pick<BatchModificationTransactionResult, "policyRetainedAmountCents" | "unpaidAskOffsetCents" | "refundHeldForDispute" | "hasSucceededPayment">,
): BatchModificationSettlementFacts & { policyRetainedAmountCents: number } {
  return {
    policyRetainedAmountCents: result.policyRetainedAmountCents,
    unpaidAskOffsetCents: result.unpaidAskOffsetCents,
    refundHeldForDispute: result.refundHeldForDispute,
    reductionRefundsToCard: result.hasSucceededPayment,
  };
}

/**
 * The response fields both of the batch edit's returns read straight off the
 * transaction result, in one spread (#5238): the caller-owned-commit return a
 * linked move compares figures from and the self-committed one carry the same.
 */
export function batchModificationResultFacts(result: BatchModificationTransactionResult) {
  return {
    booking: result.booking,
    quotedFigures: result.quotedFigures,
    bookingModificationId: result.bookingModificationId,
    priceDiffCents: result.priceDiffCents,
    changeFeeCents: result.changeFeeCents,
    refundAmountCents: result.refundAmountCents,
    accountCreditAmountCents: result.accountCreditAmountCents,
    appliedCreditGivenBackCents: result.appliedCreditGivenBackCents,
    heldForCheckCents: result.heldForCheckCents,
    refundedExcessCreditCents: result.refundedExcessCreditCents,
    additionalAmountCents: result.additionalAmountCents,
    billedToOrganiserCents: result.billedToOrganiserCents,
    settlementMethod: result.settlementMethod,
    requiresSettlementMethod: result.requiresSettlementMethod,
    promoRemoved: result.promoRemoved,
    promoChanged: result.promoChanged,
    promoCoverage: result.promoCoverage,
    promoChangeNotApplied: result.promoChangeNotApplied,
    choreWarnings: result.choreWarnings,
    creditElectionCents: result.creditElectionCents,
    ...batchModificationSettlementFacts(result),
    capacityOverridden: result.capacityOverridden,
    otherHalfNotice: result.otherHalfNotice,
    otherHalvesOpened: result.otherHalvesOpened,
    openedNights: result.openedNights,
  };
}

/** What the reduction did to the unpaid ask (#3954), as the transaction result records it. */
export function unpaidAskResultFacts(settled: { unpaidAskCancelled: boolean; unpaidAskOffsetCents: number }) {
  return { unpaidAskCancelled: settled.unpaidAskCancelled, unpaidAskOffsetCents: settled.unpaidAskOffsetCents };
}

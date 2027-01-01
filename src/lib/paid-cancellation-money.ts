/**
 * WHAT A PAID CANCELLATION RETURNS AND WHAT IT KEEPS, IN ONE CALL (#3611).
 *
 * The paid cancel path used to assemble these one figure at a time beside the
 * claim; the CANCELLED event froze one "retained" figure and the booking
 * ledger was about to post another (review of #3611, SSOT B1/B2). Both now come
 * from here, and the relationship between them is stated once, in design
 * `docs/design/booking-ledger.md` §5.1.
 *
 * NOTHING HERE CHANGES WHAT A CANCELLATION REFUNDS OR RESTORES. The refund is
 * `calculateRefundAmount` on `cancelRefundableBaseCents`, and the restore is
 * `calculateAppliedCreditRestore` tiered off the payment's applied-credit
 * mirror, exactly as the cancel path computed them before. What this adds is
 * the ledger's kept figure, which reads the credit ACTUALLY applied (the
 * booking's applied rows) wherever the mirror disagrees with it.
 *
 * Pure, bar `cancelNotOwnedCents`: the caller reads the rows and the policy.
 */
import { cancelAppliedCreditBaseCents, cancelRefundableBaseCents } from "@/lib/booking-payment-state";
import {
  calculateAppliedCreditRestore,
  calculateRefundAmount,
  type CancellationRule,
} from "@/lib/cancellation";
import { cancellationKeptCents } from "@/lib/cancellation-kept";
import type { CancelRefundMethod } from "@/lib/cancel-refund-method";
import { cardPlanHeldBackCents, type CardPlanHeldBack } from "@/lib/card-plan-held-back";
import { openNonCancellationHandBackCents, type OpenNonCancellationHandBackDb } from "@/lib/open-non-cancellation-hand-backs";
import { splitHeldRefund } from "@/lib/held-refund-request";

// The kept formula lives in a Prisma-free module (#3854) so the census can use
// it; re-exported here for readers already holding this module.
export { cancellationKeptCents };

/**
 * ALP-1048 (`INV-PAY-117`, `INV-PAY-150`): the payment's cash a paid cancellation counts as not its own, beside the
 * open edit hand-backs: what its card plan leaves alone (`cardPlanHeldBackCents`), a live superseded capture's (#4866),
 * the card refunds open recovery rows from another door still owe, and (ALP-1054) refunds with no row have reserved.
 * None of it has moved `refundedAmountCents`, yet none of it is the cancellation's to refund, by card, credit or
 * hand-back. The claim and its preview both net it from the one reading (`readCardPlanHeldBack`,
 * `readCardPlanHeldBackAsAdvice`), each cent once.
 *
 * A joiner's booking the organiser paid by card (`organiserCard`) nets the superseded hold-back alone: its base already
 * counts every child refund owed as handed back (`organiserChildCommittedRefundCents`), so its owed cash would count
 * twice. Pure.
 */
export function cancelCashHeldBackCents(heldBack: CardPlanHeldBack, { organiserCard }: { organiserCard: boolean }): number {
  return organiserCard ? heldBack.superseded.totalCents : cardPlanHeldBackCents(heldBack);
}

/** The same cash by the charge it is owed on, by transaction id (`readCardAnchorHeldCents` sets a lost dispute against its own charge's). Pure. */
export function cancelCashHeldBackByCharge(heldBack: CardPlanHeldBack, { organiserCard }: { organiserCard: boolean }): ReadonlyMap<string, number> {
  return organiserCard ? heldBack.superseded.byTransaction : heldBack.byTransaction;
}

/**
 * ALP-1060 (`INV-SSOT`): everything a cancellation counts as not its own, the one sum its base nets
 * (`openNonCancellationHandBackCents`): the open edit hand-backs, read here, plus the hold-back above. Read under the
 * caller's `lock(1)`, as the hold-back was.
 */
export async function cancelNotOwnedCents(
  db: OpenNonCancellationHandBackDb,
  paymentId: string,
  heldBack: CardPlanHeldBack,
  { organiserCard }: { organiserCard: boolean },
): Promise<number> {
  return (await openNonCancellationHandBackCents(db, paymentId)) + cancelCashHeldBackCents(heldBack, { organiserCard });
}

export type PaidCancellationMoney = {
  /**
   * Money taken for the booking, net of earlier refunds, of edit refunds
   * already promised back by hand and (ALP-1048) of the cash the card plan
   * leaves alone (`amountCents - refundedAmountCents -
   * openNonCancellationHandBackCents`, `INV-PAY-117`).
   */
  paidAmountCents: number;
  /** The slice the tier applies to: paid, capped at price plus change fee, less the change fee. */
  refundableBaseCents: number;
  /** What the policy returns from that slice — by card, as credit or by hand. */
  refundAmountCents: number;
  refundPercentage: number;
  /**
   * The applied-credit slice the tier applies to: the mirror, capped with the
   * money paid at what the booking is now worth where the booking was reduced
   * through #3809's settlement, else the whole mirror (`cancelAppliedCreditBaseCents`).
   */
  appliedCreditBaseCents: number;
  /** What the policy restores of that slice, by the card tier. */
  creditToRestoreCents: number;
  /**
   * What `restoreCreditFromBooking` will restore: the policy's figure capped at
   * the credit actually applied, and nothing where there is no member ledger.
   */
  creditRestoredCents: number;
  /** The CANCELLED event's figure: paid money not refunded (`INV-PAY-106`'s snapshot). */
  retainedAmountCents: number;
  /** The booking ledger's figure: retained, plus applied credit not restored (§5.1). */
  ledgerKeptCents: number;
  /**
   * What the policy ALONE keeps (review D1): the tiered slice less its refund,
   * the change fee, and the mirror's applied credit less the restore. Equal to
   * `ledgerKeptCents` unless the ledger figure also absorbs money the policy
   * never tiered — the components below say which.
   */
  policyKeptCents: number;
  /** Paid money above price plus change fee, which the refundable base leaves out. */
  paidAboveRefundableCents: number;
  /** Applied credit the booking's rows hold beyond (or, negative, short of) the mirror. */
  appliedCreditBeyondMirrorCents: number;
  /** The mirror's applied credit above what the booking is now worth, which no tier restores (#3809). */
  appliedCreditAboveRefundableCents: number;
};

export function paidCancellationMoney({
  payment,
  openNonCancellationHandBackCents,
  finalPriceCents,
  appliedCreditCents,
  restoresToMemberLedger,
  days,
  policy,
  refundMethod,
  capAppliedCredit,
}: {
  payment: {
    amountCents: number;
    refundedAmountCents: number;
    changeFeeCents: number;
    creditAppliedCents: number;
  };
  /**
   * The payment's open edit refund hand-backs (`openNonCancellationHandBackCents`,
   * #3827 `INV-PAY-117`), read under the cancel's locks: cash promised back on an
   * earlier edit that this cancellation must not refund or credit a second time;
   * at the claim and its preview also `cancelCashHeldBackCents` (ALP-1048).
   */
  openNonCancellationHandBackCents: number;
  finalPriceCents: number;
  /** The credit the booking's applied rows actually hold (`deriveBookingAppliedCreditCents`). */
  appliedCreditCents: number;
  /** False for an organisation-owned booking: no member ledger to restore to (#3369). */
  restoresToMemberLedger: boolean;
  days: number;
  policy: CancellationRule[];
  refundMethod: CancelRefundMethod;
  /** `bookingReducedThroughCreditGiveBack`: whether the credit base is capped (`INV-PAY-115`). */
  capAppliedCredit: boolean;
}): PaidCancellationMoney {
  const paidAmountCents =
    payment.amountCents - payment.refundedAmountCents - openNonCancellationHandBackCents;
  const refundableBaseCents = cancelRefundableBaseCents({
    ...payment,
    openNonCancellationHandBackCents,
    finalPriceCents,
  });
  const appliedCreditBaseCents = cancelAppliedCreditBaseCents({
    ...payment,
    openNonCancellationHandBackCents,
    finalPriceCents,
    capAtWorth: capAppliedCredit,
  });
  const creditToRestoreCents =
    payment.creditAppliedCents > 0
      ? calculateAppliedCreditRestore(appliedCreditBaseCents, refundableBaseCents, days, policy)
          .creditRestoredCents
      : 0;
  const creditRestoredCents =
    restoresToMemberLedger && payment.creditAppliedCents > 0
      ? Math.max(0, Math.min(creditToRestoreCents, appliedCreditCents))
      : 0;
  const { refundAmountCents, refundPercentage } = calculateRefundAmount(
    refundableBaseCents,
    days,
    policy,
    refundMethod,
  );
  const retainedAmountCents = Math.max(paidAmountCents - refundAmountCents, 0);
  const priceWithChangeFeeCents = finalPriceCents + payment.changeFeeCents;
  return {
    paidAmountCents,
    refundableBaseCents,
    refundAmountCents,
    refundPercentage,
    appliedCreditBaseCents,
    creditToRestoreCents,
    creditRestoredCents,
    retainedAmountCents,
    ledgerKeptCents: cancellationKeptCents({ retainedAmountCents, appliedCreditCents, creditRestoredCents }),
    policyKeptCents:
      refundableBaseCents - refundAmountCents + payment.changeFeeCents + appliedCreditBaseCents - creditRestoredCents,
    paidAboveRefundableCents: Math.max(0, paidAmountCents - priceWithChangeFeeCents),
    appliedCreditBeyondMirrorCents: appliedCreditCents - payment.creditAppliedCents,
    appliedCreditAboveRefundableCents: payment.creditAppliedCents - appliedCreditBaseCents,
  };
}

/**
 * ALP-1230 (`INV-PAY-196`): THE SAME MONEY WITH PART OF ITS REFUND ON HOLD.
 * `sizeLeavingAlone` is the caller's own sizing with that much of the cash left
 * alone, and the split is `splitHeldRefund`'s. Everything else - the fee, the applied-credit slice, the
 * base - is the first answer's: what is held is still this refund's, so it must
 * neither charge the fee twice nor free applied credit in its place.
 *
 * What is held is not kept: no kept figure and no cancellation fee includes it,
 * so no income or GST is posted for money the policy owes. The member's account
 * and the booking ledger show it still owed until an officer answers, as they do
 * an edit's; the CANCELLED event says how much is on hold.
 */
export function moneyWithHeldRefund(
  held: { spokenForCents: number; heldCents: number; leftAloneIfSecondCents: number } | null,
  sizeLeavingAlone: (cents: number) => PaidCancellationMoney,
): { money: PaidCancellationMoney; newlyHeldCents: number; owedIfSecondCents: number } {
  const whole = sizeLeavingAlone(held?.spokenForCents ?? 0);
  const { owedIfSecondCents, newlyHeldCents } = splitHeldRefund(held, (cents) => sizeLeavingAlone(cents).refundAmountCents);
  return {
    money: { ...whole, refundAmountCents: whole.refundAmountCents - newlyHeldCents },
    newlyHeldCents,
    owedIfSecondCents,
  };
}

import { Role, type Prisma } from "@prisma/client";

import { queueEditAskFollowUps } from "@/lib/unpaid-ask-billed-offset-note";
import { readReductionAgainstUnpaidAsk, type RetiredAdditionalAsk } from "@/lib/additional-ask-reduction";
import { NO_ADDITIONAL_ASK, type AdditionalAsk } from "@/lib/additional-payment-ask";
import { logAudit } from "@/lib/audit";
import { getBookingEditPolicy } from "@/lib/booking-edit-policy";
import { bookingFinalPriceCents } from "@/lib/booking-final-price";
import { postModificationLedgerLines } from "@/lib/booking-ledger-modification-sync";
import { postStoredBookingConfirmationLedgerLines } from "@/lib/booking-ledger-confirmation-sync";
import {
  loadModificationLinesAuditFields,
  pricingSideFromStoredGuests,
  type ModificationLine,
} from "@/lib/booking-modification-lines";
import { computeModificationPricing } from "@/lib/booking-modification-pricing";
import { additionalAskEmailTerms } from "@/lib/additional-ask-email-terms";
import {
  createModificationAdditionalPaymentIntent,
  drainSupersededPrimaryIntents,
  executeBookingModificationRefund,
  reserveModificationRefundDebts,
  type BookingModificationPaymentContext,
} from "@/lib/booking-modification-settlement";
import { applyLifecycleTransitions, applyPaymentAdjustments, isQuotePricedBooking } from "@/lib/booking-modify";
// Imported directly, not through the barrel: route tests mock the barrel whole.
import { EDIT_DOOR_BOOKING_INCLUDE } from "@/lib/booking-modify-validation";
import { bookingOwner } from "@/lib/booking-owner";
import { bookedAtZero, finishFreeHold, leftFreeBy, settleFreeHoldAfterEdit, type FreeHoldOutcome } from "@/lib/free-hold-settle";
import { isUnpaidConfirmedWholeLodge } from "@/lib/booking-payment-flow";
import {
  canAskCardForIncrease,
  hasCapturedPayment,
  hasIssuedPrimaryXeroInvoice,
} from "@/lib/booking-payment-state";
import { bookingPromoCodeLabel, bookingPromoRedemptions } from "@/lib/booking-promo-redemptions";
import {
  persistRepricedPromotions,
  priceStoredBookingPromotions,
  promoArrivalDate,
} from "@/lib/booking-promotions";
import { isPaidLikeBookingStatus } from "@/lib/booking-status";
import { valuedStrandNightPrices } from "@/lib/edit-night-valuation";
import { dateOnlyInstantOf, type CalendarDate } from "@/lib/club-time";
import type { ClubFormat } from "@/lib/club-format";
import { sendBookingModifiedEmail } from "@/lib/email/booking";
import { editRefundBankTransferPayee, raiseEditRefundHandBackIfOwed } from "@/lib/edit-refund-hand-back";
import { tellOfficersOfHeldEditRefund } from "@/lib/held-edit-refund";
import { fullReductionReturnRoute } from "@/lib/booking-guest-acceptance-return-route";
import { getDefaultLodgeId } from "@/lib/lodges";
import { queueOrganiserExtraForChange } from "@/lib/organiser-extra-invoice-queue";
import logger from "@/lib/logger";
import { clampAppliedCreditToBookingPrice, lockBookingOwnerCreditLedger } from "@/lib/member-credit";
import { recordBookingNightAdjustments } from "@/lib/night-adjustment-write";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { queueXeroBookingEditSettlement } from "@/lib/xero-booking-edit-settlement";
import { unpaidAskOffsetHistory } from "@/lib/unpaid-ask-offset-marker";
import { primaryInvoiceSettlementHistory } from "@/lib/booking-primary-invoice-claim";

/**
 * #3827 (D-3813-4): A GUEST'S ACCEPTANCE RE-PRICES THE BOOKING'S CODES.
 *
 * A cross-family guest awaiting acceptance is shown to no promo code, so their
 * nights carry none (INV-MONEY-038). When they accept, the owner's decision is
 * that the booking is re-priced "under the ordinary edit rules": every code
 * the booking already carries runs again — in its stored order, over the
 * nights now present — exactly as a guest edit would run it. Nothing is
 * applied that the booker did not choose (no code is added here), and a decline
 * consumed nothing, so it needs no counterpart.
 *
 * THE MONEY GOES BACK IN FULL, THE WAY IT WAS PAID (D-3813-5). An acceptance
 * re-price is not a cancellation, so no cancellation-policy tier applies and
 * nobody is asked to choose:
 * - captured cash goes back first, up to what is still refundable, through the
 *   ordinary edit's "money back" arm (`applyPaymentAdjustments` with
 *   `calculateFullReductionSettlementOptions`): a Stripe refund after commit for
 *   a card, and for internet banking (or cash) an officer refund task in the
 *   money-to-settle queue (D-3813-6, `INV-PAY-117`) beside the Xero credit note;
 * - whatever the cash cannot cover went on account credit and goes back as
 *   account credit, the way an edit returns over-applied credit
 *   (`clampAppliedCreditToBookingPrice`, INV-MOD-012) — the whole reduction for
 *   a booking paid wholly with credit, the remainder for a split payment;
 * - a booking whose payment has not been captured simply costs less. In
 *   PENDING or PAYMENT_PENDING `applyLifecycleTransitions` also nets any
 *   over-applied credit down and settles a $0 booking, as an edit does; a
 *   CONFIRMED booking (its invoice issued, nothing yet paid) has the invoice
 *   corrected for the whole reduction and its applied credit left as it was,
 *   exactly as an ordinary edit of a CONFIRMED booking leaves it.
 * The ledger posting, the history row, the Xero correction (queued after commit
 * by `settleGuestAcceptanceRepriceAfterCommit`), the member's email and the
 * audit row are the ordinary edit's own; an organiser's extra invoice (#4299)
 * is queued with the history row.
 *
 * FREE NIGHTS ARE USED ONLY FOR WHAT IS RETURNED. The re-price is decided under
 * the locks and WRITTEN only once the settlement above is known to return the
 * whole reduction; where it cannot — the refundable cash and the credit applied
 * do not add up to the price (a slice an earlier edit kept, or a payment only
 * part made) — the re-price is not written at all, so no code's allocation
 * moves.
 *
 * WHEN IT DOES NOT RE-PRICE, and the booking keeps the figures it had, to be
 * re-priced by its next ordinary edit:
 * - the booking carries no code (by far the common case: nothing to do);
 * - a member could not edit it for a stay yet to start (`getBookingEditPolicy`
 *   in "future" mode: DRAFT, PENDING, PAYMENT_PENDING, CONFIRMED or PAID, check-in
 *   after today — so never AWAITING_REVIEW, `INV-MOD-013`, a waitlist status or
 *   a stay under way), or it is quote-priced;
 * - the re-price would RAISE the price of a booking whose price is settled in
 *   any form — captured cash, paid with credit or at $0, or invoiced: collecting
 *   more needs an ask only the payer can answer, which an acceptance has no door
 *   for. Any combination of codes can raise it (a code's guest cap reshuffling
 *   who it covers, as well as a `SET_PRICE` code);
 * - the reduction cannot be returned in full (above).
 *
 * Runs inside the consent transaction, which holds `pg_advisory_xact_lock(1)`
 * and the per-lodge capacity key; the promo rows are locked after both, in
 * sorted-id order (INV-MONEY-023).
 */

export type GuestAcceptanceRepriceSkip =
  | "NO_PROMOTION"
  | "BOOKING_STATUS"
  | "QUOTE_PRICED"
  | "INCREASE_NEEDS_COLLECTION"
  | "REDUCTION_NOT_FULLY_RETURNABLE";

export type GuestAcceptanceReprice =
  | { repriced: false; reason: GuestAcceptanceRepriceSkip }
  | {
      repriced: true;
      /** Null when the codes were re-decided but the booking's price did not move. */
      bookingModificationId: string | null;
      priceDiffCents: number;
      refundAmountCents: number;
      /** The Stripe slice of `refundAmountCents`, refunded after commit. */
      pendingRefundAmountCents: number;
      /** #4992: the own-card debt this transaction reserved, with its frozen plan; null when none was written. */
      ownCardRefund: BookingModificationPaymentContext["ownCardRefund"];
      /**
       * #3653 (composed by #3829): non-null when that slice goes back to the
       * group organiser's card out of the combined payment; its debt is reserved
       * in this transaction under the modification's key.
       */
      organiserChildRefund: { amountCents: number } | null;
      accountCreditAmountCents: number;
      /** ALP-1230 (`INV-PAY-196`): on hold while an officer checks a credit note. */
      heldForCheckCents: number;
      refundCheckRaised: boolean;
      xeroRefundAmountCents: number;
      xeroAdditionalAmountCents: number;
      settlementMethod: "card" | "credit" | null;
      /**
       * The reduction went back as the account credit the booking was paid
       * with (its applied credit netted down), not as a refund — the Xero
       * correction is then worded as account credit, never as a bank refund.
       */
      creditReturnedAsApplied: boolean;
      hasIssuedXeroInvoice: boolean;
      hasSucceededPayment: boolean;
      /** #5061 follow-up: see `PaymentAdjustmentResult` (`INV-PAY-154`). */
      refundHeldForDispute: boolean;
      bankTransferRefundPayee: ReturnType<typeof editRefundBankTransferPayee>; // #3949: member, group organiser, or null
      paymentStatus: string | null;
      paymentId: string | null;
      zeroDollarAutoPaid: boolean;
      /** ALP-1431: what became of a hold this acceptance left free. */
      freeHold: FreeHoldOutcome;
      /** #5288: see `PaymentAdjustmentResult`; the Xero leg raises the primary invoice. */
      primaryInvoiceBillsIncrease: boolean;
      /** Primary intents a zero-dollar auto-pay superseded, to cancel after commit. */
      supersededPrimaryPaymentIntentCount: number;
      /** #3954: the asks retired (cancelled after commit), cancelled outright, and the smaller one re-issued. */
      retiredAdditionalAsks: RetiredAdditionalAsk[];
      unpaidAskCancelled: boolean;
      additionalAsk: AdditionalAsk;
      paymentCustomerId: string | null;
      /** What the member's email and the audit row read, as an ordinary edit carries them. */
      oldFinalPriceCents: number;
      newFinalPriceCents: number;
      checkIn: Date;
      checkOut: Date;
      guestCount: number;
      lodgeId: string | null;
      promoCoverageNote: string | null;
      priceLines: ModificationLine[] | null;
      owner: { memberId: string | null; email: string; firstName: string };
    };

/** Whether the re-price wrote a change, and so ran the settle step and owes its after-commit half (ALP-1442). */
export const repriceSettledStay = (reprice: GuestAcceptanceReprice): reprice is Extract<GuestAcceptanceReprice, { repriced: true }> =>
  reprice.repriced && reprice.bookingModificationId !== null;

export async function repriceBookingAfterGuestAcceptance(
  tx: Prisma.TransactionClient,
  params: {
    bookingId: string;
    acceptedGuestId: string;
    /** The member who accepted (the guest, or their delegate) — the history row's actor. */
    actorMemberId: string;
    /** The club's day and (#4627) the journal's context, resolved before the transaction opened (`INV-LOCK-004`). */
    todayAtClub: CalendarDate; journal: Parameters<typeof postModificationLedgerLines>[0]["journal"];
    format: ClubFormat;
  },
): Promise<GuestAcceptanceReprice> {
  const { bookingId, todayAtClub, format, journal } = params;
  const booking = await tx.booking.findUnique({
    where: { id: bookingId },
    include: EDIT_DOOR_BOOKING_INCLUDE,
  });
  if (!booking) return { repriced: false, reason: "BOOKING_STATUS" };
  const redemptions = bookingPromoRedemptions(booking).filter((redemption) => redemption.promoCode);
  if (redemptions.length === 0) return { repriced: false, reason: "NO_PROMOTION" };
  // The member edit door for a stay yet to start (A4, #3827): the statuses a
  // member may edit (`INV-MOD-013` keeps AWAITING_REVIEW out) and check-in
  // after the club's today.
  const editPolicy = getBookingEditPolicy({
    status: booking.status,
    role: Role.USER,
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    today: dateOnlyInstantOf(todayAtClub),
  });
  if (booking.deletedAt || editPolicy.mode !== "future") {
    return { repriced: false, reason: "BOOKING_STATUS" };
  }
  if (await isQuotePricedBooking(tx, bookingId)) return { repriced: false, reason: "QUOTE_PRICED" };
  // #4317 (`INV-MOD-028`): every guest's nights are valued from what is
  // stored, so the promotion is re-decided over figures that add up to each
  // guest's stored total. No booking is skipped for want of exact rows.
  const strands = valuedStrandNightPrices(booking.guests, booking);

  // ALP-1442: a cancel for a full lodge gives credit back, and the owner's credit key comes
  // before the promo rows locked below (`INV-LOCK-002`).
  await lockBookingOwnerCreditLedger(bookingOwner(booking).memberId, tx);
  const lodgeId = booking.lodgeId ?? (await getDefaultLodgeId(tx));
  const decided = await priceStoredBookingPromotions(tx, {
    bookingId,
    redemptions,
    memberId: bookingOwner(booking).memberId,
    bookingCheckIn: promoArrivalDate(booking),
    totalPriceCents: booking.totalPriceCents,
    guests: strands.map((strand) => ({ ...strand, firstNight: booking.checkIn })),
    lodgeId,
    todayAtClub,
  });
  const newPromoAdjustmentCents = decided.priced.priceAdjustmentCents;
  const newFinalPriceCents = bookingFinalPriceCents({
    totalPriceCents: booking.totalPriceCents,
    promoAdjustmentCents: newPromoAdjustmentCents,
  });
  const priceDiffCents = newFinalPriceCents - booking.finalPriceCents;
  // #3502: a credit-paid ($0) booking too - this path never mints a card ask.
  const priceSettled =
    hasCapturedPayment(booking.payment) ||
    canAskCardForIncrease(booking) ||
    isPaidLikeBookingStatus(booking.status) ||
    hasIssuedPrimaryXeroInvoice(booking);
  if (priceDiffCents > 0 && priceSettled) {
    logger.warn(
      { bookingId, priceDiffCents },
      "A guest's acceptance would raise a settled booking's price; its codes keep their figures until the next edit (#3827)",
    );
    return { repriced: false, reason: "INCREASE_NEEDS_COLLECTION" };
  }

  // D-3813-5: how the whole reduction goes back, decided BEFORE anything is
  // written, so a reduction that cannot be returned in full moves no code.
  // #3954: the unpaid ask, read ONCE, for the return route and the save.
  const reduction = await readReductionAgainstUnpaidAsk(tx, booking, priceDiffCents);
  const returnRoute = await fullReductionReturnRoute(tx, booking, priceDiffCents, reduction, todayAtClub);
  if (returnRoute === null) {
    logger.warn(
      { bookingId, priceDiffCents },
      "A guest's acceptance would lower a paid booking by more than can be returned the way it was paid; its codes keep their figures until the next edit (#3827)",
    );
    return { repriced: false, reason: "REDUCTION_NOT_FULLY_RETURNABLE" };
  }

  const promo = await persistRepricedPromotions(tx, decided);
  // INV-MONEY-029: the engine re-decided every code over the stored nights, so
  // the build-up is rewritten from its figures — after the redemption writes.
  await recordBookingNightAdjustments(tx, {
    format,
    bookingId,
    guestIds: strands.map((strand) => strand.bookingGuestId),
    targets: promo.adjustmentTargets,
    writer: "guest acceptance",
  });
  const owner = bookingOwner(booking);
  const unmoved = {
    oldFinalPriceCents: booking.finalPriceCents,
    newFinalPriceCents,
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    guestCount: booking.guests.length,
    lodgeId: booking.lodgeId,
    promoCoverageNote: promo.promoCoverage?.message ?? null,
    owner: { memberId: owner.memberId, email: owner.member.email, firstName: owner.member.firstName },
  };

  if (priceDiffCents === 0) {
    // The codes were re-decided and the price did not move; the discount half
    // of the headline may still have (a raise and a cut cancelling).
    await tx.booking.update({
      where: { id: bookingId },
      data: {
        totalPriceCents: booking.totalPriceCents,
        discountCents: promo.newDiscountCents,
        promoAdjustmentCents: promo.newPromoAdjustmentCents,
        finalPriceCents: bookingFinalPriceCents({
          totalPriceCents: booking.totalPriceCents,
          promoAdjustmentCents: promo.newPromoAdjustmentCents,
        }),
      },
    });
    return {
      repriced: true,
      bookingModificationId: null,
      priceDiffCents: 0,
      refundAmountCents: 0,
      ownCardRefund: null,
      pendingRefundAmountCents: 0,
      organiserChildRefund: null,
      accountCreditAmountCents: 0,
      heldForCheckCents: 0,
      refundCheckRaised: false,
      xeroRefundAmountCents: 0,
      xeroAdditionalAmountCents: 0,
      settlementMethod: null,
      creditReturnedAsApplied: false,
      hasIssuedXeroInvoice: hasIssuedPrimaryXeroInvoice(booking),
      hasSucceededPayment: false, refundHeldForDispute: false, bankTransferRefundPayee: null,
      paymentStatus: booking.payment?.status ?? null,
      paymentId: booking.payment?.id ?? null,
      zeroDollarAutoPaid: false,
      freeHold: { outcome: "not-free" },
      primaryInvoiceBillsIncrease: false,
      supersededPrimaryPaymentIntentCount: 0,
      retiredAdditionalAsks: [],
      unpaidAskCancelled: false,
      additionalAsk: NO_ADDITIONAL_ASK,
      paymentCustomerId: booking.payment?.stripeCustomerId ?? null,
      priceLines: null,
      ...unmoved,
    };
  }

  // The ordinary edit machinery from here (see the module docblock).
  const adjusted = await applyPaymentAdjustments(tx, {
    booking,
    priceDiffCents,
    changeFeeCents: 0,
    reduction,
    ...(returnRoute.kind === "money-back"
      ? { settlementOptions: returnRoute.settlementOptions, settlementMethod: "card" as const }
      : {}),
    todayAtClub,
    format,
    // D-3813-5: the credit share goes back below, in full, by the clamp - so
    // #3809's tiered give-back for an ordinary edit does not run as well.
    appliedCreditReturnedByCaller: true, journal,
  });
  // What the cash arm above could not return went on account credit, and goes
  // back the way an edit returns over-applied credit (INV-MOD-012): the applied
  // credit is netted down to the new price, the member's balance regains it,
  // and an Internet-Banking invoice's credit allocation is reduced to match. A
  // booking paid wholly with credit captured no cash, so the arm above returns
  // nothing and corrects an issued invoice for the full reduction, as it does
  // for any booking with no captured payment; a split payment's cash went back
  // first, so this nets the credit down by exactly the remainder.
  let paymentImpact: typeof adjusted = adjusted;
  const creditReturn = returnRoute.kind === "account-credit" ? returnRoute : returnRoute.kind === "money-back" ? returnRoute.creditRemainder : null;
  if (creditReturn) {
    const clamp = await clampAppliedCreditToBookingPrice(
      {
        memberId: creditReturn.memberId,
        bookingId,
        // The PRICE, not the worth (#3955 round 3): the return route admitted
        // this booking only because its applied credit and returnable cash sum
        // to the price, so no credit here pays a recorded change fee — a fee
        // the card already paid, or one still owed beside the price. Counting
        // that fee would keep back credit the reduction returns, and the check
        // below would fail the guest's acceptance (`INV-PAY-119`).
        newWorthCents: newFinalPriceCents,
        format, journal,
      },
      tx,
    );
    if (clamp.refundedExcessCents !== creditReturn.amountCents) {
      throw new Error(
        `INV-MONEY-038 (D-3813-5): a guest's acceptance would return ${formatCents(clamp.refundedExcessCents, format)} of credit for ${formatCents(creditReturn.amountCents, format)} of a reduction paid with credit on booking ${bookingId} (#3827).`,
      );
    }
    if (booking.payment) {
      // The mirror beside the ledger: cash net of refunds plus credit applied is
      // the price again (INV-PAY-024).
      await tx.payment.update({
        where: { id: booking.payment.id },
        data: { creditAppliedCents: clamp.appliedCreditCents },
      });
    }
    paymentImpact = { ...adjusted, accountCreditAmountCents: clamp.refundedExcessCents };
  }
  const lifecycle = await applyLifecycleTransitions(tx, {
    booking,
    bookingId,
    newCheckIn: booking.checkIn,
    newFinalPriceCents,
    // Records no change fee (`INV-PAY-119`).
    feeRecordedByThisEditCents: 0,
    format, journal,
    guestsForPricing: booking.guests,
    skipBookingLifecycleRules: false,
  });
  const updatedBooking = await tx.booking.update({
    where: { id: bookingId },
    data: {
      totalPriceCents: booking.totalPriceCents,
      discountCents: promo.newDiscountCents,
      promoAdjustmentCents: promo.newPromoAdjustmentCents,
      finalPriceCents: bookingFinalPriceCents({
        totalPriceCents: booking.totalPriceCents,
        promoAdjustmentCents: promo.newPromoAdjustmentCents,
      }),
      hasNonMembers: lifecycle.hasNonMembers,
      nonMemberHoldUntil: lifecycle.newNonMemberHoldUntil,
      status: lifecycle.newStatus,
      ...(lifecycle.clearDraftExpiresAt ? { draftExpiresAt: null } : {}),
    },
    include: { guests: true, payment: true },
  });

  const promoCodeBefore = bookingPromoCodeLabel(booking);
  const { priceLines, sides } = await computeModificationPricing(
    { bookingId, site: "guest-acceptance", promoCodes: { store: tx, before: booking } },
    () => ({
      before: pricingSideFromStoredGuests(booking.guests, {
        promoAdjustmentCents: booking.promoAdjustmentCents,
        promoCode: promoCodeBefore,
      }),
      after: pricingSideFromStoredGuests(booking.guests, {
        promoAdjustmentCents: newPromoAdjustmentCents,
        promoCode: promo.remainingPromoCodeLabel,
      }),
    }),
    priceDiffCents,
    logger,
  );
  const bookingModification = await tx.bookingModification.create({
    data: {
      bookingId,
      memberId: params.actorMemberId,
      modificationType: "PROMO_REPRICE",
      previousData: {
        acceptedGuestId: params.acceptedGuestId,
        totalPriceCents: booking.totalPriceCents,
        discountCents: booking.discountCents,
        promoAdjustmentCents: booking.promoAdjustmentCents,
        finalPriceCents: booking.finalPriceCents,
        promoCode: promoCodeBefore,
      },
      newData: {
        totalPriceCents: booking.totalPriceCents,
        discountCents: promo.newDiscountCents,
        promoAdjustmentCents: newPromoAdjustmentCents,
        finalPriceCents: newFinalPriceCents,
        promoCode: promo.remainingPromoCodeLabel,
        promoRemoved: promo.promoRemoved,
        settlementMethod: paymentImpact.settlementMethod,
        refundAmountCents: paymentImpact.refundAmountCents,
        accountCreditAmountCents: paymentImpact.accountCreditAmountCents,
        policyRetainedAmountCents: paymentImpact.policyRetainedAmountCents,
        // #3954: what an unpaid ask took of this reduction, for the Xero repair pass.
        ...unpaidAskOffsetHistory(adjusted),
        ...primaryInvoiceSettlementHistory(adjusted), // #3980: the gap's anchor
        ...(promo.promoCoverage ? { promoCoverageNote: promo.promoCoverage.message } : {}),
      },
      priceDiffCents,
      changeFeeCents: 0,
      ...(priceLines ? { priceLines } : {}),
    },
  });
  await queueOrganiserExtraForChange(tx, booking, bookingModification);
  await postModificationLedgerLines({
    store: tx, journal,
    bookingId,
    lodgeId,
    bookingModification,
    sides,
    site: "guest-acceptance", cardRefundCents: adjusted.organiserChildRefund ? 0 : paymentImpact.pendingRefundAmountCents, // #4516: its R05
  });
  // #4019: a whole-lodge PAID at $0 bypasses the settle; post as the other edit doors do.
  if (lifecycle.zeroDollarAutoPaid && isUnpaidConfirmedWholeLodge(booking)) {
    await postStoredBookingConfirmationLedgerLines(tx, bookingId, journal);
  }
  // D-3813-6 (`INV-PAY-117`): the cash share of a reduction on a booking paid
  // by internet banking or by hand is the treasurer's to send back.
  await raiseEditRefundHandBackIfOwed(tx, {
    bookingId, journal, actorMemberId: params.actorMemberId, // #4516 (M4d): the hand-back's R05 posts with the task, naming the edit's actor
    paymentId: booking.payment?.id ?? null,
    bookingModificationId: bookingModification.id,
    adjusted: paymentImpact,
    editLabel: "guest's acceptance re-price", booking, // #3949: booking names the payee (a group organiser who paid by bank transfer)
  });
  // #3954: a smaller re-issued ask, and a billed offset's note, are durable from this commit.
  await queueEditAskFollowUps(tx, { bookingId, paymentId: booking.payment?.id ?? null, bookingModificationId: bookingModification.id, door: "guestAcceptanceReprice", settled: paymentImpact });
  // #3653 (composed by #3829), #4992: the card refund this re-price owes (an
  // organiser's, or the member's own with its frozen plan), before it commits.
  const ownCardRefund = await reserveModificationRefundDebts(tx, {
    door: "guestAcceptanceReprice",
    pendingRefundAmountCents: paymentImpact.pendingRefundAmountCents,
    plan: adjusted.organiserChildRefund,
    bookingId,
    payment: booking.payment,
    bookingModificationId: bookingModification.id, journal, actorMemberId: params.actorMemberId,
  });

  const { freeHold } = await settleFreeHoldAfterEdit(tx, updatedBooking, {
    format, journal, today: dateOnlyInstantOf(todayAtClub), actorMemberId: params.actorMemberId, notifyMember: true, refuseWithoutBeds: false, leftFree: leftFreeBy(lifecycle, null),
  });

  return {
    repriced: true,
    bookingModificationId: bookingModification.id,
    priceDiffCents,
    refundAmountCents: paymentImpact.refundAmountCents,
    ownCardRefund,
    pendingRefundAmountCents: paymentImpact.pendingRefundAmountCents,
    organiserChildRefund: adjusted.organiserChildRefund
      ? { amountCents: adjusted.organiserChildRefund.amountCents }
      : null,
    accountCreditAmountCents: paymentImpact.accountCreditAmountCents,
    heldForCheckCents: paymentImpact.heldForCheckCents,
    refundCheckRaised: paymentImpact.refundCheck !== null,
    xeroRefundAmountCents: paymentImpact.xeroRefundAmountCents,
    xeroAdditionalAmountCents: paymentImpact.xeroAdditionalAmountCents,
    settlementMethod: paymentImpact.settlementMethod,
    creditReturnedAsApplied: returnRoute.kind === "account-credit",
    hasIssuedXeroInvoice: paymentImpact.hasIssuedXeroInvoice,
    hasSucceededPayment: paymentImpact.hasSucceededPayment,
    refundHeldForDispute: paymentImpact.refundHeldForDispute,
    bankTransferRefundPayee: editRefundBankTransferPayee(paymentImpact, booking),
    paymentStatus: booking.payment?.status ?? null,
    paymentId: booking.payment?.id ?? null,
    zeroDollarAutoPaid: lifecycle.zeroDollarAutoPaid,
    freeHold,
    primaryInvoiceBillsIncrease: adjusted.primaryInvoiceBillsIncrease,
    supersededPrimaryPaymentIntentCount: lifecycle.supersededPrimaryPaymentIntents.length,
    retiredAdditionalAsks: adjusted.retiredAdditionalAsks,
    unpaidAskCancelled: adjusted.unpaidAskCancelled,
    additionalAsk: adjusted.additionalAsk,
    paymentCustomerId: booking.payment?.stripeCustomerId ?? null,
    priceLines: priceLines ?? null,
    ...unmoved,
  };
}

/**
 * The after-commit half of a guest-acceptance re-price (#3827), as the guest
 * routes run theirs: cancel any primary intent a zero-dollar auto-pay
 * superseded, refund a card's share through Stripe, queue the Xero correction,
 * then tell the booking's owner and write the audit row an edit writes.
 * Best-effort for the reason every such drain is: the booking is committed,
 * and the recovery sweep and the Xero outbox are the authority on completion.
 */
export async function settleGuestAcceptanceRepriceAfterCommit(params: {
  bookingId: string;
  actorMemberId: string | null;
  reprice: Extract<GuestAcceptanceReprice, { repriced: true }>;
  format: ClubFormat;
}): Promise<void> {
  const { bookingId, reprice, format } = params;
  if (reprice.bookingModificationId === null) return;
  const bookingModificationId = reprice.bookingModificationId;
  await drainSupersededPrimaryIntents({
    bookingId,
    supersededPrimaryPaymentIntents: { length: reprice.supersededPrimaryPaymentIntentCount },
  });
  await finishFreeHold(bookingId, reprice.freeHold, { format, job: "guestAcceptanceReprice", actorMemberId: params.actorMemberId });
  // The card's share, through the edit's own refund helper: a key scoped to
  // this modification and durable recovery on failure (#818).
  const { pendingRefundAmountCents, organiserChildRefund, paymentId, additionalAsk, retiredAdditionalAsks, hasSucceededPayment, refundHeldForDispute, hasIssuedXeroInvoice, paymentCustomerId, priceLines } = reprice;
  const paymentContext = {
    ownCardRefund: reprice.ownCardRefund,
    pendingRefundAmountCents, organiserChildRefund, paymentId, additionalAsk, retiredAdditionalAsks,
    hasSucceededPayment, refundHeldForDispute, hasIssuedXeroInvoice, paymentCustomerId, priceLines, bookingModificationId,
    memberEmail: reprice.owner.email,
    memberName: reprice.owner.firstName,
    memberFirstName: reprice.owner.firstName,
    memberId: reprice.owner.memberId,
  };
  const refund = await executeBookingModificationRefund({
    format,
    bookingId,
    result: paymentContext,
    door: "guestAcceptanceReprice",
    failureMessage: "Stripe refund failed after a guest-acceptance re-price; the pre-persisted debt stays owed",
  });
  // #3954: the retired asks die at Stripe and the smaller one is minted - the
  // only ask a re-price can mint, since it never raises a settled price.
  const additionalMint = await createModificationAdditionalPaymentIntent({
    format, bookingId, result: paymentContext, door: "guestAcceptanceReprice",
    failureMessage: "Failed to re-issue an unpaid additional PaymentIntent after a guest-acceptance re-price",
  });
  try {
    await queueXeroBookingEditSettlement({
      bookingId,
      bookingModificationId,
      ...(params.actorMemberId ? { createdByMemberId: params.actorMemberId } : {}),
      hasIssuedXeroInvoice: reprice.hasIssuedXeroInvoice,
      originalPaymentStatus: reprice.paymentStatus,
      priceDiffCents: reprice.priceDiffCents,
      changeFeeCents: 0,
      datesChanged: false,
      settlementAmountCents: reprice.xeroRefundAmountCents,
      settlementMethod: reprice.settlementMethod,
      refundedThroughStripe: reprice.hasSucceededPayment && !reprice.refundHeldForDispute, paymentId, // #5061 follow-up (`INV-PAY-154`)
      refundHeldForDispute: reprice.refundHeldForDispute,
      ...(reprice.creditReturnedAsApplied ? { refundMethod: "account-credit" as const } : {}),
      // An acceptance never raises a settled booking's price (see
      // `repriceBookingAfterGuestAcceptance`), so there is no Stripe ask to wait on.
      requiresAdditionalStripePayment: false,
      additionalPaymentIntentId: additionalMint.additionalPaymentIntentId ?? null, // #3980 r2 F3: the ask it minted, as every minting door passes
      createPrimaryInvoiceWhenMissing: reprice.zeroDollarAutoPaid && !reprice.hasIssuedXeroInvoice,
      primaryInvoiceBillsIncrease: reprice.primaryInvoiceBillsIncrease, // #5288
      // #3653: the organiser's refund raises its own note once Stripe has made it.
      organiserChildRefundOwnsCreditNote: reprice.organiserChildRefund !== null,
    });
  } catch (err) {
    logger.error(
      { err, bookingId },
      "Failed to queue the Xero settlement for a guest-acceptance re-price",
    );
  }

  const audited = {
    acceptedPromoReprice: true,
    priceDiffCents: reprice.priceDiffCents,
    refundAmountCents: reprice.refundAmountCents,
    accountCreditAmountCents: reprice.accountCreditAmountCents,
    settlementMethod: reprice.settlementMethod,
    zeroDollarAutoPaid: bookedAtZero(reprice),
    stripeRefundId: refund.stripeRefundId ?? null,
    ...(await loadModificationLinesAuditFields(prisma, reprice.priceLines, logger, format)),
  };
  logAudit({
    action: "booking.modify.promo_reprice",
    ...(params.actorMemberId ? { actorMemberId: params.actorMemberId, memberId: params.actorMemberId } : {}),
    targetId: bookingId,
    subjectMemberId: reprice.owner.memberId,
    entityType: "BookingModification",
    entityId: bookingModificationId,
    category: "booking",
    outcome: "success",
    summary: "Booking re-priced after a guest accepted their place",
    details: JSON.stringify(audited),
    metadata: { bookingId, ...audited },
  });

  await tellOfficersOfHeldEditRefund(reprice, format); // ALP-1230
  // ALP-1442: cancelled for a full lodge, so the owner has the email about that instead (`finishFreeHold`).
  if (reprice.freeHold.outcome === "cancelled") return;
  // The ordinary edit's email, to the booking's owner (or an organisation's
  // contact), with the same old/new price, refund or credit and coverage note.
  await sendBookingModifiedEmail(
    {
      bookingId,
      recipientMemberId: reprice.owner.memberId,
      email: reprice.owner.email,
      firstName: reprice.owner.firstName,
      modificationType: "PROMO_REPRICE", addedGuests: [], // #4030: an acceptance re-price adds nobody
      oldCheckIn: reprice.checkIn,
      oldCheckOut: reprice.checkOut,
      newCheckIn: reprice.checkIn,
      newCheckOut: reprice.checkOut,
      oldGuestCount: reprice.guestCount,
      newGuestCount: reprice.guestCount,
      oldFinalPriceCents: reprice.oldFinalPriceCents,
      newFinalPriceCents: reprice.newFinalPriceCents,
      changeFeeCents: 0,
      refundAmountCents: reprice.refundAmountCents,
      accountCreditAmountCents: reprice.accountCreditAmountCents,
      // The credit share is returned in full by the clamp and reported as
      // account credit above (D-3813-5); #3809's give-back never runs here.
      appliedCreditGivenBackCents: 0,
      heldForCheckCents: reprice.heldForCheckCents,
      promoCoverageNote: reprice.promoCoverageNote,
      // D-3813-6: an internet-banking refund is the club's to send.
      refundByBankTransfer: reprice.bankTransferRefundPayee, // #3949: the member, or the group organiser
      refundDestination: refund.refundDestination,
      lodgeId: reprice.lodgeId,
      // #4052: a re-price's only ask is a card re-issue, named with its method; never a retired one (#3954).
      ...additionalAskEmailTerms({ ...reprice, additionalAmountCents: reprice.additionalAsk.amountCents, paymentSource: null }, additionalMint),
      unpaidAskCancelled: reprice.unpaidAskCancelled,
    },
    format,
  ).catch((err) =>
    logger.error({ err, bookingId }, "Failed to send the booking-modified email for a guest-acceptance re-price"),
  );
}

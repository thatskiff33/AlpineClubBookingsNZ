// Split out of src/lib/booking-modify-settlement.ts (#3829, composing epic
// #3813 with main): what a booking reduction may return and how - the
// policy-tiered options, the untiered full-reduction options (D-3813-5) and
// the one basis both read. Code moved verbatim; import via
// "@/lib/booking-modify" or "@/lib/booking-modify-settlement".

import { PaymentSource, type Prisma } from "@prisma/client";
import {
  assertReductionReadForNet,
  type ReductionAgainstUnpaidAsk,
} from "@/lib/additional-ask-reduction";
import type { CalendarDate } from "@/lib/club-time";
import {
  calculateDualRefundAmounts,
  daysUntilDate,
  getRefundTier,
  loadCancellationPolicy,
  type CancellationPolicyDb,
} from "@/lib/cancellation";
import { hasCapturedPayment, isSettledBookingStatus, type BookingPaymentState } from "@/lib/booking-payment-state";
import {
  type BookingModificationSettlementMethod,
  type LoadedBookingForModify,
} from "@/lib/booking-modify-validation";
import { ApiError } from "@/lib/api-error";
import { effectiveOrganiserPaidChangeFeeCents } from "@/lib/organiser-extra-state";
import { BookingModificationSettlementMethodRequiredError } from "@/lib/booking-modify-settlement-required";
import { refundableCashNetOfOpenHandBacks } from "@/lib/edit-refund-hand-back";
import type { OpenNonCancellationHandBackDb } from "@/lib/open-non-cancellation-hand-backs";
import { cardPlanHeldBackCents, readCardPlanHeldBack, readCardPlanHeldBackAsAdvice, readRefundedAfterCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { paidByOrganiser, paidByOrganiserInternetBanking } from "@/lib/group-organiser-paid";
import { bookingHasCardToRefund } from "@/lib/refundable-card-intent";
import { paymentDisputedCaptureCents, type CaptureDisputeHold } from "@/lib/stripe-dispute-hold";
import { heldAfterRecount, type HeldBankRefund, readHeldBankRefund } from "@/lib/xero-inbound/unproved-note-refund";
import { heldForDisputeSettlementCents } from "@/lib/edit-dispute-held-settlement";

export type BookingModificationSettlementOptions = {
  basisAmountCents: number;
  cardRefundAmountCents: number;
  cardRefundPercentage: number;
  accountCreditAmountCents: number;
  accountCreditPercentage: number;
  daysUntilCheckIn: number;
  requiresSettlementMethod: boolean;
  /**
   * #3653, #3949 (review round 5): the booking was paid for by its group
   * organiser (`paidByOrganiser`), so the reduction goes back to the organiser,
   * on the card tier, and there is no choice to make - the joiner paid nothing
   * and is never handed account credit for it.
   */
  returnsToOrganiser: boolean;
  /**
   * #3949: and the organiser paid by Internet Banking, so it goes back to them by
   * bank transfer - the edit's hand-back (`raiseEditRefundHandBackIfOwed`) -
   * never to a card. Always false where `returnsToOrganiser` is false; where it
   * is true, false means the organiser's card.
   */
  organiserRefundByBankTransfer: boolean;
  /**
   * #5303: the member's own refund (the card arm) is a bank transfer the
   * treasurer sends - an Internet Banking payment, or (#5212, `INV-PAY-160`) a
   * card payment Stripe holds no record of - so the quote never promises the
   * card. The settlement's own answer (`editReductionRefundsToCard`) read for
   * the quote. Always false where `returnsToOrganiser` is true, which has its
   * own flag above.
   */
  refundByBankTransfer: boolean;
  /**
   * #5061 follow-up (`INV-PAY-154`): an OPEN or LOST Stripe dispute holds the
   * member's card payment (`editReductionDisputeHold`), so the reduction is
   * handed to the treasurer: no choice is offered, no card refund is made and
   * no account credit is minted (`heldForDisputeSettlementCents`).
   */
  refundHeldForDispute: boolean;
};

/**
 * The quote and the save both read this. A quote is advisory; the save rechecks under its locks. ALP-1035: it reads
 * the card plan's hold-back (`readCardPlanHeldBack`), and at a door whether `lock(1)` is held.
 */
export type ModificationRefundCashDb = OpenNonCancellationHandBackDb &
  Parameters<typeof readCardPlanHeldBack>[0] &
  Parameters<typeof readHeldBankRefund>[0];

/** ALP-1035: how the edit's cash basis reads: at a door under its `lock(1)` (asserted), or lock-free for the quote. */
export type ModificationRefundCashRead = {
  /** The modify-quote route's advisory read, which holds no lock; the door that saves re-reads under its own. */
  advice?: boolean;
};

/** What `editReductionDisputeHold` reads: the dispute rows and the payment's ledger captures. */
export type EditDisputeHoldDb = Pick<Prisma.TransactionClient, "stripeDispute" | "paymentTransaction">;

const NO_DISPUTE_HOLD: CaptureDisputeHold = { cents: 0, disputes: [] };

/**
 * #5061 follow-up (`INV-PAY-154`): the Stripe dispute hold on the money a
 * reduction would return - the member's own captured card payment. A booking
 * the group organiser paid for is outside it: an organiser-card joiner's refund
 * is stopped by the refund chokepoint instead (`processRefund`), and an
 * organiser's bank payment has no card. Every edit door reads it under its
 * locks, through `applyPaymentAdjustments` and the settlement options; the
 * quote reads it with none, as advice.
 */
export async function editReductionDisputeHold(
  db: EditDisputeHoldDb,
  booking: Pick<LoadedBookingForModify, "status" | "payment" | "organiserSettled" | "parentBookingId">,
): Promise<CaptureDisputeHold> {
  const payment = booking.payment;
  if (!payment || payment.source !== PaymentSource.STRIPE || paidByOrganiser(booking)) return NO_DISPUTE_HOLD;
  if (!isSettledBookingStatus(booking.status) || !hasCapturedPayment(payment)) return NO_DISPUTE_HOLD;
  return paymentDisputedCaptureCents(db, payment);
}

/**
 * What `calculateFullReductionSettlementOptions` takes from its caller, read
 * under the caller's locks: the dispute hold (#5061 follow-up, `INV-PAY-154`)
 * and whether the refund has a card to go back to (#5303, `INV-PAY-160`).
 */
export async function fullReductionLockedReads(
  db: EditDisputeHoldDb & Pick<Prisma.TransactionClient, "payment">,
  booking: Pick<LoadedBookingForModify, "status" | "payment" | "organiserSettled" | "parentBookingId">,
): Promise<{ refundHeldForDispute: boolean; hasCardToReturnTo: boolean }> {
  return {
    refundHeldForDispute: (await editReductionDisputeHold(db, booking)).cents > 0,
    hasCardToReturnTo: await editReductionRefundsToCard(db, booking),
  };
}

/** Paid by card: a settled booking holding captured Stripe money. `applyPaymentAdjustments` reads it for an
 * increase; a reduction also needs a card to return to (`editReductionRefundsToCard`). */
export function hasSettledCardPayment(booking: { status: string; payment: (BookingPaymentState & { source: string }) | null | undefined }): boolean {
  const { status, payment } = booking;
  return isSettledBookingStatus(status) && hasCapturedPayment(payment) && payment?.source === PaymentSource.STRIPE;
}

/**
 * #5212 (`INV-PAY-160`): does a REDUCTION on this booking go back to its card?
 * Paid by card (`hasSettledCardPayment`) with a card to return to
 * (`bookingHasCardToRefund`); otherwise a refund is the bank-transfer
 * hand-back. The one answer `applyPaymentAdjustments` settles a reduction by,
 * read under the door's locks; the batch result carries it as
 * `reductionRefundsToCard`, which "Add to work party" names its refund by (#5149).
 */
export async function editReductionRefundsToCard(
  db: Pick<Prisma.TransactionClient, "payment">,
  booking: Pick<LoadedBookingForModify, "status" | "payment" | "organiserSettled" | "parentBookingId">,
): Promise<boolean> {
  return hasSettledCardPayment(booking) && (await bookingHasCardToRefund(db, booking));
}

/**
 * One cash cap for the quote and save, after unpaid asks have been netted: the refundable cash less the open
 * non-cancellation hand-backs (`INV-PAY-117`), the organiser's paid change fee and the card plan's merged hold-back.
 *
 * ALP-1035 (`INV-PAY-117`, `INV-PAY-150`): that hold-back is the cash the edit's own card plan leaves alone
 * (`readCardPlanHeldBack`): a live superseded capture's (#4872), what open card refund rows still owe (a plan-less
 * row where the runner will plan it) and what a refund with no row has reserved. None of it has moved
 * `refundedAmountCents`, yet none of it is the edit's to return, by card, credit or hand-back. One reading, so a
 * superseded capture's own refund row is held once. The figure is the same before and after Stripe makes an owed
 * refund, and the card plan the save freezes past the same hold-back is never short of what was offered.
 *
 * Every door holds `lock(1)` (asserted here) and its lodge key, as each edit door already orders them, but not yet
 * the Payment row, which its freeze takes later (`INV-LOCK-002`). No new lock. A writer holding only the Payment row
 * (the recovery runner, a refund webhook) can record an owed refund mid-read, moving its cash from owed to
 * `refundedAmountCents`. So `refundedAmountCents` is re-read after the hold-back (never below the door's figure):
 * a refund recorded in between is then counted twice, never missed, and the one cash figure every arm (card,
 * credit, hand-back) is sized on can only err low. The quote reads it lock-free (`advice`).
 *
 * ALP-1230 (`INV-PAY-196`): nor the bank transfer money held while an officer says which refund a credit note is for.
 * The edit files that part as a request where it settles (`holdEditRefund`, `applyPaymentAdjustments`).
 */
export async function refundableCashForModification(
  db: ModificationRefundCashDb,
  payment: LoadedBookingForModify["payment"],
  reduction: ReductionAgainstUnpaidAsk,
  read: ModificationRefundCashRead = {},
): Promise<number> {
  const { cashCents, held } = await refundableCashBesideHeld(db, payment, reduction, read);
  return Math.max(0, cashCents - (held?.heldCents ?? 0));
}

const heldOfEdit = new WeakMap<ReductionAgainstUnpaidAsk, Promise<HeldBankRefund | null>>();

/**
 * What is held, read ONCE per edit. The options, the settlement and the request it files each ask, and a note's first
 * link commits under no lock the edit holds: a note landing between two of those reads would have the edit pay a refund
 * and hold it as well, or do neither. The key is the edit's one `reduction` read, which every door makes for itself and
 * hands to each of them, so a retried transaction, the next edit and the next preview all read it afresh.
 */
function heldBankRefundOfEdit(db: ModificationRefundCashDb, payment: NonNullable<LoadedBookingForModify["payment"]>, reduction: ReductionAgainstUnpaidAsk): Promise<HeldBankRefund | null> {
  const held = heldOfEdit.get(reduction) ?? readHeldBankRefund(db, payment);
  heldOfEdit.set(reduction, held);
  return held;
}

/** The same cash before the money held for an officer's check comes off, and that money (`holdEditRefund` sizes its request on both). */
export async function refundableCashBesideHeld(
  db: ModificationRefundCashDb,
  payment: LoadedBookingForModify["payment"],
  reduction: ReductionAgainstUnpaidAsk,
  { advice = false }: ModificationRefundCashRead = {},
): Promise<{ cashCents: number; held: HeldBankRefund | null }> {
  let cashCents = await refundableCashNetOfOpenHandBacks(db, payment);
  // With no refundable cash there is nothing to hold back, so no read.
  let heldBackCents = 0;
  let held: HeldBankRefund | null = null;
  if (payment && cashCents > 0) {
    held = await heldBankRefundOfEdit(db, payment, reduction);
    const heldBack = await (advice ? readCardPlanHeldBackAsAdvice(db, payment.id) : readCardPlanHeldBack(db, payment.id));
    heldBackCents = cardPlanHeldBackCents(heldBack);
    // Refunded re-read AFTER owed, so a refund recorded in between is held twice, never missed.
    const refundedAmountCents = await readRefundedAfterCardPlanHeldBack(db, payment.id);
    if (held && refundedAmountCents !== null) held = await heldAfterRecount(db, held, refundedAmountCents);
    if (refundedAmountCents !== null && refundedAmountCents > (payment.refundedAmountCents ?? 0)) {
      cashCents = await refundableCashNetOfOpenHandBacks(db, { ...payment, refundedAmountCents });
    }
  }
  const paidFeeCents = reduction.organiserExtras && payment
    ? effectiveOrganiserPaidChangeFeeCents(payment.changeFeeCents, reduction.organiserExtras)
    : 0;
  return { cashCents: Math.max(0, cashCents - paidFeeCents - heldBackCents), held };
}

/**
 * #4299 S2 (`INV-PAY-148`): the card tier an edit nets organiser extras at,
 * from the same policy and day `calculateModificationSettlementOptions` reads,
 * and read even where those options are null: a reduction sized wholly against
 * an unpaid extra leaves no cash basis, yet cash that races its waiver is
 * refunded at this tier. 100%, no fee, only for an untiered re-price.
 */
export async function modificationCardRefundTier(
  db: CancellationPolicyDb,
  booking: Pick<LoadedBookingForModify, "checkIn" | "lodgeId">,
  todayAtClub: CalendarDate,
  untiered: boolean,
): Promise<{ refundPercentage: number; fixedFeeCents: number }> {
  if (untiered) return { refundPercentage: 100, fixedFeeCents: 0 };
  const tier = getRefundTier(daysUntilDate(booking.checkIn, todayAtClub), await loadCancellationPolicy(booking.checkIn, booking.lodgeId, db));
  return { refundPercentage: tier.refundPercentage, fixedFeeCents: tier.fixedFeeCents };
}

/**
 * `db` is REQUIRED and reads the cancellation policy set: this module is
 * transaction-scoped and imports no module-level client, so a default would hide
 * a second pooled connection under the caller's locks. `INV-LOCK-004`; see
 * `CancellationPolicyDb` in `cancellation.ts`.
 *
 * `todayAtClub` is REQUIRED for the SAME reason and is the other half of the
 * same rule (#3123). `INV-LOCK-004` names the club timezone as one of only two
 * reads that cannot take a transaction client, so the club's day is resolved by
 * whichever caller opened the transaction, BEFORE it opened it, and arrives here
 * as a value. All four production callers hold the global cohort key and the
 * per-lodge capacity key when they reach this line.
 */
export async function calculateModificationSettlementOptions({
  booking,
  netChargeCents,
  reduction,
  db,
  todayAtClub,
  advice = false,
}: {
  booking: Pick<
    LoadedBookingForModify,
    "id" | "checkIn" | "status" | "payment" | "lodgeId" | "organiserSettled" | "parentBookingId"
  >;
  netChargeCents: number;
  /**
   * #3954: this edit's net set against the booking's unpaid ask, READ ONCE by
   * the caller (`readReductionAgainstUnpaidAsk`) and handed to
   * `applyPaymentAdjustments` too, so the options are sized on exactly what the
   * save retires - a capture between two reads can no longer split them.
   */
  reduction: ReductionAgainstUnpaidAsk;
  /**
   * Also reads the payment's OPEN edit refund hand-backs (#3827,
   * `INV-PAY-117`) and (ALP-1035) the card refunds it still owes, so a
   * reduction is sized off cash not already promised back.
   */
  db: CancellationPolicyDb & ModificationRefundCashDb & EditDisputeHoldDb;
  /**
   * The club's own calendar day (`INV-CONFIG-002`), resolved outside this
   * transaction. It feeds `daysUntilDate` below, which is the refund-tier
   * boundary: a day early tiers a member's reduction refund one step down from
   * the club's published policy.
   */
  todayAtClub: CalendarDate;
  /** ALP-1035: the modify-quote route's lock-free read (`ModificationRefundCashRead`); every door omits it. */
  advice?: boolean;
}): Promise<BookingModificationSettlementOptions | null> {
  assertReductionReadForNet(reduction, netChargeCents, booking.id);
  const basisAmountCents = settlementBasisCents(
    booking,
    reduction.netChargeLeftCents,
    await refundableCashForModification(db, booking.payment, reduction, { advice }),
  );
  if (basisAmountCents === null) return null;

  const policy = await loadCancellationPolicy(booking.checkIn, booking.lodgeId, db);
  const daysUntilCheckIn = daysUntilDate(booking.checkIn, todayAtClub);
  const {
    cardRefundAmountCents,
    cardRefundPercentage,
    creditRefundAmountCents,
    creditRefundPercentage,
  } = calculateDualRefundAmounts(basisAmountCents, daysUntilCheckIn, policy);

  if (paidByOrganiser(booking)) {
    // #3653: one disposition, the organiser's, so nothing to choose. #3949
    // (review round 5; owner decisions of 15-22 Oct 2026): so is a child the
    // organiser settled by Internet Banking - its reduction goes back to the
    // organiser by a bank-transfer hand-back on the card tier, as the joiner's
    // own cancel does, never as the joiner's account credit.
    return {
      basisAmountCents,
      cardRefundAmountCents,
      cardRefundPercentage,
      accountCreditAmountCents: 0,
      accountCreditPercentage: 0,
      daysUntilCheckIn,
      requiresSettlementMethod: false,
      returnsToOrganiser: true,
      organiserRefundByBankTransfer: paidByOrganiserInternetBanking(booking),
      refundByBankTransfer: false,
      refundHeldForDispute: false,
    };
  }
  // #5061 follow-up (`INV-PAY-154`): a disputed payment offers no choice; the treasurer has the reduction.
  const refundHeldForDispute = (await editReductionDisputeHold(db, booking)).cents > 0;
  return {
    basisAmountCents,
    cardRefundAmountCents,
    cardRefundPercentage,
    accountCreditAmountCents: creditRefundAmountCents,
    accountCreditPercentage: creditRefundPercentage,
    daysUntilCheckIn,
    requiresSettlementMethod:
      !refundHeldForDispute && (cardRefundAmountCents > 0 || creditRefundAmountCents > 0),
    returnsToOrganiser: false,
    organiserRefundByBankTransfer: false,
    refundByBankTransfer: !(await editReductionRefundsToCard(db, booking)),
    refundHeldForDispute,
  };
}

/**
 * What a reduction can return from the captured payment: the reduction, capped
 * at what is still refundable — or null when the booking holds no captured
 * payment in a settled status, or there is nothing to return. ONE basis for the
 * policy-tiered options above and the untiered ones below.
 *
 * `refundableCashCents` is REQUIRED and is
 * `refundableCashForModification` (#3827, `INV-PAY-117`): the captured
 * cash not yet refunded AND not already promised back by an open edit refund
 * hand-back, nor (ALP-1035) held back by the card plan.
 */
export function settlementBasisCents(
  booking: Pick<LoadedBookingForModify, "status" | "payment">,
  netChargeCents: number,
  refundableCashCents: number,
): number | null {
  const basisAmountCents = Math.min(Math.max(0, -netChargeCents), refundableCashCents);
  const hasSettledPayment =
    isSettledBookingStatus(booking.status) && hasCapturedPayment(booking.payment);
  return basisAmountCents > 0 && hasSettledPayment ? basisAmountCents : null;
}

/**
 * #5516 review (`INV-SSOT`, `INV-MOD-064`): the card basis a paid reduction's
 * applied-credit give-back leaves to the cash arm (#3809) - the basis the
 * options were sized on, 0 with none. The quote's bound give-back
 * (`readEditQuotedFigures`) and the settled one (`applyPaymentAdjustments`)
 * both read it here, so they cannot drift into a permanent refusal. Only a
 * direct caller that passes no options at all (none in production) is sized
 * from `unsized`, by the options' own basis rule.
 */
export function reductionCardBasisCents(
  options: Pick<BookingModificationSettlementOptions, "basisAmountCents"> | null | undefined,
  unsized?: { booking: Pick<LoadedBookingForModify, "status" | "payment">; netChargeCents: number; refundableCashCents: number },
): number {
  if (options === undefined && unsized) {
    return settlementBasisCents(unsized.booking, unsized.netChargeCents, unsized.refundableCashCents) ?? 0;
  }
  return options?.basisAmountCents ?? 0;
}

/**
 * The settlement options for a reduction that is NOT a cancellation, so no
 * cancellation-policy tier applies: the whole basis comes back, by either arm
 * (#3827, owner decision D-3813-5 — a guest's acceptance re-pricing the
 * booking's promo codes). The same basis and shape as
 * {@link calculateModificationSettlementOptions}, at 100%, so the ordinary
 * `applyPaymentAdjustments` settles it unchanged. Pure: no policy is read.
 */
export function calculateFullReductionSettlementOptions({
  booking,
  netChargeCents,
  refundableCashCents,
  todayAtClub,
  refundHeldForDispute,
  hasCardToReturnTo,
}: {
  booking: Pick<
    LoadedBookingForModify,
    "checkIn" | "status" | "payment" | "organiserSettled" | "parentBookingId"
  >;
  netChargeCents: number;
  /** The edit's cash basis (`refundableCashForModification`), read by the caller. */
  refundableCashCents: number;
  todayAtClub: CalendarDate;
  /** #5061 follow-up: `editReductionDisputeHold` above zero (`INV-PAY-154`); see `fullReductionLockedReads`. */
  refundHeldForDispute: boolean;
  /** #5303: `editReductionRefundsToCard`, else the refund is a bank transfer; see `fullReductionLockedReads`. */
  hasCardToReturnTo: boolean;
}): BookingModificationSettlementOptions | null {
  const basisAmountCents = settlementBasisCents(booking, netChargeCents, refundableCashCents);
  if (basisAmountCents === null) return null;
  const daysUntilCheckIn = daysUntilDate(booking.checkIn, todayAtClub);
  if (paidByOrganiser(booking)) {
    // #3653, composed by #3829: the booking was paid by the group organiser, so
    // "the same way it was paid" (D-3813-5) is back to the organiser - their
    // card, or (#3949) a bank transfer - one disposition, nothing to choose,
    // exactly as the tiered options above.
    return {
      basisAmountCents,
      cardRefundAmountCents: basisAmountCents,
      cardRefundPercentage: 100,
      accountCreditAmountCents: 0,
      accountCreditPercentage: 0,
      daysUntilCheckIn,
      requiresSettlementMethod: false,
      returnsToOrganiser: true,
      organiserRefundByBankTransfer: paidByOrganiserInternetBanking(booking),
      refundByBankTransfer: false,
      refundHeldForDispute: false,
    };
  }
  return {
    basisAmountCents,
    cardRefundAmountCents: basisAmountCents,
    cardRefundPercentage: 100,
    accountCreditAmountCents: basisAmountCents,
    accountCreditPercentage: 100,
    daysUntilCheckIn,
    requiresSettlementMethod: !refundHeldForDispute,
    returnsToOrganiser: false,
    organiserRefundByBankTransfer: false,
    refundByBankTransfer: !hasCardToReturnTo,
    refundHeldForDispute,
  };
}

/**
 * The refund or credit an edit's chosen settlement takes of its options. Moved
 * verbatim from `booking-modify-settlement.ts` (#3980, its size budget); its one
 * caller is `applyPaymentAdjustments`.
 */
export function resolveSelectedSettlementAmount({
  settlementOptions,
  settlementMethod,
}: {
  settlementOptions: BookingModificationSettlementOptions | null | undefined;
  settlementMethod: BookingModificationSettlementMethod | undefined;
}) {
  if (!settlementOptions) {
    return {
      settlementMethod: null,
      amountCents: 0,
      policyRetainedAmountCents: 0,
    };
  }

  if (settlementOptions.returnsToOrganiser) {
    if (settlementMethod === "credit") {
      throw new ApiError(
        "This booking was paid for by the group organiser, so a reduction goes back to the organiser and cannot be held as account credit.",
        400,
      );
    }
    const amountCents = settlementOptions.cardRefundAmountCents;
    return {
      settlementMethod: amountCents > 0 ? ("card" as const) : null,
      amountCents,
      policyRetainedAmountCents: Math.max(0, settlementOptions.basisAmountCents - amountCents),
    };
  }

  if (settlementOptions.refundHeldForDispute) {
    // #5061 follow-up (`INV-PAY-154`): money back, by the treasurer's hand - never account credit.
    const amountCents = heldForDisputeSettlementCents(settlementOptions);
    return {
      settlementMethod: amountCents > 0 ? ("card" as const) : null,
      amountCents,
      policyRetainedAmountCents: Math.max(0, settlementOptions.basisAmountCents - amountCents),
    };
  }

  if (settlementOptions.requiresSettlementMethod && !settlementMethod) {
    throw new BookingModificationSettlementMethodRequiredError();
  }

  if (!settlementOptions.requiresSettlementMethod) {
    return {
      settlementMethod: null,
      amountCents: 0,
      policyRetainedAmountCents: settlementOptions.basisAmountCents,
    };
  }

  const resolvedMethod = settlementMethod ?? "card";
  const amountCents =
    resolvedMethod === "credit"
      ? settlementOptions.accountCreditAmountCents
      : settlementOptions.cardRefundAmountCents;

  return {
    settlementMethod: resolvedMethod,
    amountCents,
    policyRetainedAmountCents: Math.max(
      0,
      settlementOptions.basisAmountCents - amountCents,
    ),
  };
}

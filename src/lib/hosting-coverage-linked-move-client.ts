/**
 * Browser-side half of #3232's linked-move offer.
 *
 * Keep this module free of Prisma, Node crypto and server-only imports, exactly
 * as its `hosting-coverage-override-client.ts` sibling is. The server owns both
 * digests; the browser only validates the typed 409 and returns the opaque
 * versioned correlator belonging to the arm the member chose.
 *
 * FAIL CLOSED, and here that means "show no offer" rather than "show a partial
 * one". A half-read prompt would put a price in front of a member that the server
 * never quoted, or a Move-both button whose state key is missing — which the
 * server would reject as stale, leaving them clicking a button that cannot work.
 * Every field the offer needs is therefore required, and anything short of the
 * complete body reads as no offer at all, which falls back to the plain refusal
 * sentence the panel already renders.
 *
 * AND IT OWNS THE SENTENCES BOTH SIDES SAY. The server's 409 message and this
 * component's radio labels were two independently-worded copies of the same
 * refund/payable/waiver/settlement decision tree, rendered in the same box at the
 * same moment, and they had already drifted — one waiver sentence ended "so that
 * total carries one change fee only" and the other stopped at "by the club". They
 * are composed here now, once (`INV-SSOT-001`).
 */

import { formatCents } from "@/lib/utils";
import {
  EDIT_PRICE_CHANGED_CODE,
  editQuotedFiguresSchema,
  type EditQuotedFigures,
  type LinkedQuotedFigures,
} from "@/lib/edit-quoted-figures";
import { EDIT_REFUND_ROUTES, editRefundDestinationPhrase, type EditRefundRoute } from "@/lib/edit-refund-route";
import { HOSTING_COVERAGE_STATE_KEY_PATTERN } from "@/lib/hosting-coverage-override-client";
import { describeSupervisionNights } from "@/lib/adult-supervision";
import { isCalendarDate } from "@/lib/club-time";
import type { ClubFormat } from "@/lib/club-format";
import { compareOrdinal } from "@/lib/ordinal-order";

/**
 * One booking the offer would move alongside the one the member asked about.
 *
 * THE ONE DEFINITION OF THIS WIRE ROW. The server used to restate the same ten
 * fields as its own `LinkedMoveBooking`; it now aliases this type instead
 * (`INV-SSOT-001`), because `import type` is erased at compile time so the server
 * takes on no browser dependency by naming it, and two hand-kept copies of a wire
 * shape are two things that can disagree about what the server sends.
 */
export interface HostingCoverageLinkedMoveBooking extends LinkedMoveReview {
  /**
   * #5238 (`INV-MOD-062`): this booking's figures as the offer priced them,
   * echoed on `MOVE_BOTH` so its save refuses rather than settle another amount.
   * Absent when the move is not available, or from a server older than #5238.
   */
  quotedFigures?: EditQuotedFigures;
  bookingId: string;
  /** The short handle the member sees, never the raw cuid alone. */
  reference: string;
  lodgeName: string;
  /** The nights the rule finds uncovered on this booking if it stays put. */
  uncoveredNights: string[];
  /** Where this booking is today (stored lodge nights, `YYYY-MM-DD`). */
  currentCheckIn: string;
  currentCheckOut: string;
  /**
   * Where the linked move would put it.
   *
   * NOT NECESSARILY "the same nights as the other booking", and the offer says the
   * real dates rather than that phrase for exactly that reason. The two bookings
   * can be different lengths, so the honest general rule is that this booking
   * shifts by the same number of days as the one the member moved — which IS "the
   * same nights" whenever the two windows matched, and is a statement the member
   * can check against a calendar whenever they did not.
   */
  proposedCheckIn: string;
  proposedCheckOut: string;
  /** Integer cents. Positive = this booking costs more on the new nights. */
  priceDiffCents: number;
  /** Integer cents. The late-notice change fee this booking's own move attracts. */
  changeFeeCents: number;
}

/**
 * What moving a booking leaves for an officer (`INV-HOST-057`). The offer's message
 * says it (`linkedMoveReviewSentences`), so the browser does not read these fields.
 */
export interface LinkedMoveReview {
  /** A child's nights with no adult who has agreed to come, which an officer must approve. */
  reviewNights?: string[];
  /** Nobody on the booking can check in until then; false when it is unpaid and waits to be paid instead. */
  cannotCheckIn?: boolean;
  /** The same on the other half of a split booking, when that half stays where it is. */
  otherPart?: { nights: string[]; cannotCheckIn: boolean } | null;
}

/** Those that name a night, in one order, as the accept key binds them. */
export function linkedMoveReviews(
  bookings: ReadonlyArray<LinkedMoveReview & { bookingId: string }>,
): Array<Required<LinkedMoveReview> & { bookingId: string }> {
  return bookings
    .flatMap(({ bookingId, reviewNights = [], cannotCheckIn = false, otherPart = null }) =>
      reviewNights.length > 0 || otherPart ? [{ bookingId, reviewNights, cannotCheckIn, otherPart }] : [],
    )
    .sort((a, b) => compareOrdinal(a.bookingId, b.bookingId));
}

/** What the offer tells the member of that before they accept. */
export function linkedMoveReviewSentences(
  { reference, reviewNights = [], cannotCheckIn = false, otherPart }: Pick<HostingCoverageLinkedMoveBooking, "reference"> & LinkedMoveReview,
  format: ClubFormat,
): string[] {
  const say = (where: string, nights: readonly string[], blocksCheckIn: boolean) =>
    `On ${where}, a child would stay with no adult who has agreed to come on ` +
    `${describeSupervisionNights(nights, format)}. An officer must approve that, and ` +
    `${blocksCheckIn ? "nobody on it can check in" : "it cannot be paid"} until then.`;
  return [
    ...(reviewNights.length > 0 ? [say(`booking ${reference}`, reviewNights, cannotCheckIn)] : []),
    ...(otherPart ? [say(`the other part of booking ${reference}, which stays where it is`, otherPart.nights, otherPart.cannotCheckIn)] : []),
  ];
}

export interface HostingCoverageLinkedMovePromptData {
  /** #5238: the primary booking's figures as the offer priced them. */
  quotedFigures?: EditQuotedFigures;
  message: string;
  /** The key `MOVE_BOTH` must return; bound to the moves AND the money. */
  acceptStateKey: string;
  /** The key `LEAVE_UNCOVERED` must return; bound to the stranded set alone. */
  declineStateKey: string;
  /** False when there are not beds for both — the owner's "cannot" arm. */
  linkedMoveAvailable: boolean;
  /** #3949: WHY it is unavailable, so the panel says the true reason (beds, or a group cancel part-way through). */
  unavailableBecauseGroupCancelInProgress: boolean;
  linkedBookings: HostingCoverageLinkedMoveBooking[];
  combinedAmountDueCents: number;
  combinedRefundCents: number;
  /** the 18 Nov 2026 money review on #5149: the freed applied credit inside `combinedRefundCents`, for the wording only. */
  combinedFreedCreditCents: number;
  combinedChangeFeeCents: number;
  combinedPolicyRetainedCents: number;
  combinedOrganiserRefundCents: number;
  combinedOrganiserBankTransferRefundCents: number;
  settlementMethodRequired: boolean;
  /** #5303: where the one choice's refund goes; an older server omits it, read as the card. */
  refundRoute: EditRefundRoute;
  settlementMethodChosen: boolean;
  bothChangeFeesCharged: boolean;
}

/**
 * The money the offer moves, as any surface rendering it needs to read it.
 *
 * `linkedCount` IS A FIELD RATHER THAN AN ASSUMPTION. Every sentence below used to
 * be written for exactly one other booking — "both bookings", "the second
 * booking", "the booking above" — while `SAME_OWNER_COVERAGE_DEPENDENT_LIMIT` is
 * 25 and a member with one adult and two parties of guests is an ordinary family
 * shape. A member in that shape was told "2 other bookings ... is relying" and,
 * on the arm the design relies on for informed consent, that "the booking above"
 * would be left uncovered while the list showed three.
 */
export interface LinkedMoveMoneyFacts {
  combinedAmountDueCents: number;
  /** Every cent coming back to the member, freed applied credit included (`combineLinkedMoveQuote`, the 18 Nov 2026 money review on #5149). */
  combinedRefundCents: number;
  /**
   * The part of `combinedRefundCents` that is an unpaid booking's applied credit
   * freed by a lower price (the 18 Nov 2026 money review on #5149). It always returns to account credit, so it is
   * never part of the card-or-credit choice; the sentences below say so. Copy only:
   * the one total the member consents to stays `combinedRefundCents`.
   */
  combinedFreedCreditCents: number;
  combinedChangeFeeCents: number;
  /**
   * What the club's cancellation policy KEEPS of the reductions, in cents.
   *
   * It is the gap between how far the price fell and how much comes back, and
   * saying it is the whole reason `policyRetainedAmountCents` exists at all: a
   * member consenting ONCE to a combined figure should not have to work out for
   * themselves why a $500 reduction returned $250.
   */
  combinedPolicyRetainedCents: number;
  /**
   * #3949: what goes back to a group organiser who paid for a booking in the move -
   * never to the member, and outside the one card-or-credit choice - and the part of
   * it by bank transfer (the rest goes to the organiser's card).
   */
  combinedOrganiserRefundCents: number;
  combinedOrganiserBankTransferRefundCents: number;
  settlementMethodRequired: boolean;
  /** #5303: where that choice's refund goes (`LinkedMoveQuote.refundRoute`). */
  refundRoute: EditRefundRoute;
  /**
   * True when the request that produced this quote ALREADY carried a card-or-credit
   * choice, so nobody is going to be asked anything.
   */
  settlementMethodChosen: boolean;
  bothChangeFeesCharged: boolean;
  /** How many OTHER bookings the offer would move. At least one. */
  linkedCount: number;
}

/** The combined money every linked-move offer carries: the facts above bar the count. */
type LinkedMoveCombinedMoney = Omit<LinkedMoveMoneyFacts, "linkedCount">;

/**
 * Those facts picked off a quote, the 409 body or the prompt, in ONE place, so
 * the offer's sentence, the body the client parses and the prompt it draws
 * cannot drift apart over which facts they carry (`INV-SSOT-001`).
 */
export function linkedMoveCombinedMoney(source: LinkedMoveCombinedMoney): LinkedMoveCombinedMoney {
  return {
    combinedAmountDueCents: source.combinedAmountDueCents,
    combinedRefundCents: source.combinedRefundCents,
    combinedFreedCreditCents: source.combinedFreedCreditCents,
    combinedChangeFeeCents: source.combinedChangeFeeCents,
    combinedPolicyRetainedCents: source.combinedPolicyRetainedCents,
    combinedOrganiserRefundCents: source.combinedOrganiserRefundCents,
    combinedOrganiserBankTransferRefundCents: source.combinedOrganiserBankTransferRefundCents,
    settlementMethodRequired: source.settlementMethodRequired,
    refundRoute: source.refundRoute,
    settlementMethodChosen: source.settlementMethodChosen,
    bothChangeFeesCharged: source.bothChangeFeesCharged,
  };
}

/** "both bookings" / "all 3 bookings" — the primary plus its dependents. */
export function linkedMoveAllBookingsPhrase(linkedCount: number): string {
  return linkedCount === 1 ? "both bookings" : `all ${linkedCount + 1} bookings`;
}

/** "the other booking" / "the other 2 bookings". */
export function linkedMoveOtherBookingsPhrase(linkedCount: number): string {
  return linkedCount === 1
    ? "the other booking"
    : `the other ${linkedCount} bookings`;
}

/**
 * Which change fees the combined figure carries, and whose answer that is.
 *
 * D2 made the second fee a club setting because clubs disagree about whether it is
 * fair when the club's own supervision rule is what compelled the move, so the
 * sentence has to say which answer THIS club gave rather than leave the member to
 * assume they paid one fee for moving two bookings.
 */
function linkedMoveChangeFeeSentence(facts: LinkedMoveMoneyFacts, format: ClubFormat): string {
  // NO FEE AT ALL IS ITS OWN ANSWER, and both sentences below assert a figure. A
  // move outside every fee band, an unchanged check-in or a draft attracts nothing,
  // and the two branches were saying "($0.00 in all)" and "carries one change fee
  // only" over a total that carried none.
  if (facts.combinedChangeFeeCents <= 0) {
    return "No change fee applies to this move.";
  }
  if (facts.bothChangeFeesCharged) {
    // NOT "that total includes", which was written when there was one figure and
    // stopped being true the moment there were two. A payable figure has the fee
    // ADDED to it and a refund figure has it TAKEN OFF, so "includes" told a member
    // reading a refund the opposite of what happened — the fee made the money
    // coming back smaller. "Already take it into account" is true of both
    // directions, which is what a sentence sitting under both of them has to be.
    return (
      `A change fee applies to ${linkedMoveAllBookingsPhrase(facts.linkedCount)} ` +
      `— ${formatCents(facts.combinedChangeFeeCents, format)} in all — and the figures ` +
      `above already take it into account.`
    );
  }
  return (
    `The change fee on ${linkedMoveOtherBookingsPhrase(facts.linkedCount)} ` +
    `has been waived by the club, so the figures above carry one change fee ` +
    `only (${formatCents(facts.combinedChangeFeeCents, format)}).`
  );
}

/**
 * What the linked move costs, in plain words — AND IN BOTH DIRECTIONS AT ONCE
 * WHEN THAT IS WHAT IS HAPPENING (#3232).
 *
 * THE THREE-WAY EXCLUSIVE TERNARY THIS REPLACES WAS A WAY TO CHARGE A MEMBER
 * MONEY NO SCREEN NAMED. Refund, else payable, else nothing is a sound reading of
 * ONE booking, where exactly one of the two can be non-zero. Across two bookings
 * it is not: `combineLinkedMoveQuote` sums each independently, so one booking
 * netting up while the other nets down leaves BOTH totals positive and the refund
 * branch won. Concretely — booking A shifts into peak (+$120 of price, +$50 of
 * fee, so $170 due) and booking B's window shifts off an event surcharge (-$300,
 * +$50, so $250 back) — the member read "$250.00 would come back to you", accepted,
 * and was charged $170 nothing had shown them. `linkedMoveStateKey` covers both
 * figures, so the server accepted the acceptance: the key proves they were shown
 * A quote, not a complete one.
 *
 * AND THE TWO ARE STATED AS NOT NETTING OFF, which is the same fact
 * `LinkedMoveQuote` gives as the reason there are two fields rather than one
 * signed number. A booking whose price fell refunds through its own payment or
 * credit note and a booking whose price rose takes a fresh charge on its own
 * payment intent; Stripe and Internet Banking/Xero settlement stay distinct per
 * booking. A member told only the net figure would be waiting for a smaller
 * refund that never arrives instead of paying a charge that does.
 */
export function formatLinkedMoveMoneySentence(
  facts: LinkedMoveMoneyFacts,
  format: ClubFormat,
): string {
  const all = linkedMoveAllBookingsPhrase(facts.linkedCount);
  const parts: string[] = [];
  // the 18 Nov 2026 money review on #5149: the settlement's share (`editMoneyBackCents`) is what the card-or-credit
  // choice covers; freed applied credit goes back to account credit regardless.
  const settlementShareCents = facts.combinedRefundCents - facts.combinedFreedCreditCents;
  const freed =
    facts.combinedFreedCreditCents > 0
      ? `, of which ${formatCents(facts.combinedFreedCreditCents, format)} is returned to your account credit`
      : "";
  if (facts.combinedRefundCents > 0 && facts.combinedAmountDueCents > 0) {
    parts.push(
      `${formatCents(facts.combinedAmountDueCents, format)} would be payable and ` +
        `${formatCents(facts.combinedRefundCents, format)} would come back to you${freed}, ` +
        `across ${all}. Those two do not cancel each other out: each booking ` +
        `settles on its own, so the amount payable is paid on its own booking ` +
        `page and what comes back is returned separately.`,
    );
  } else if (facts.combinedRefundCents > 0) {
    parts.push(
      `${formatCents(facts.combinedRefundCents, format)} would come back to you across ` +
        `${all}${freed}.`,
    );
  } else if (facts.combinedAmountDueCents > 0) {
    // "ACROSS", AND THEN WHERE. The combined figure is not one payment: each
    // booking's increase is collected on that booking's own page, and nothing on
    // this screen said so — a member reading one total reasonably expects one card
    // prompt, and there is none, because the linked move commits both bookings and
    // hands neither a payment secret. Saying it here is the fix; the money itself
    // was never at risk.
    parts.push(
      `${formatCents(facts.combinedAmountDueCents, format)} would be payable across ` +
        `${all}, and each booking is paid on its own booking page.`,
    );
  } else {
    parts.push(
      facts.combinedOrganiserRefundCents > 0
        ? "There is nothing more to pay and nothing to come back to you."
        : "There is nothing more to pay and nothing to come back.",
    );
  }
  // WHAT THE POLICY KEPT, beside the figure it made smaller. A booking whose price
  // falls by $500 under a 50% tier returns $250, and without this sentence the
  // other $250 is stated nowhere — on a screen whose whole job is to obtain ONE
  // informed consent to a combined figure.
  if (facts.combinedPolicyRetainedCents > 0) {
    parts.push(
      `The club's cancellation policy keeps ` +
        `${formatCents(facts.combinedPolicyRetainedCents, format)} of the reduction, so ` +
        `what comes back is less than the drop in price.`,
    );
  }
  // #3949: A GROUP ORGANISER'S MONEY GOES BACK TO THEM, never to the member, so it
  // is not in "comes back to you" above - but the member consenting to the move is
  // told where it goes, by the way the organiser paid.
  const organiserBankCents = facts.combinedOrganiserBankTransferRefundCents;
  const organiserCardCents = facts.combinedOrganiserRefundCents - organiserBankCents;
  if (facts.combinedOrganiserRefundCents > 0) {
    const ways = [
      ...(organiserBankCents > 0 ? [`${formatCents(organiserBankCents, format)} by bank transfer`] : []),
      ...(organiserCardCents > 0 ? [`${formatCents(organiserCardCents, format)} to their card`] : []),
    ];
    parts.push(
      `A group organiser paid for a booking in this move, so ${ways.join(" and ")} ` +
        `goes back to the group organiser rather than to you.`,
    );
  }
  parts.push(linkedMoveChangeFeeSentence(facts, format));
  // ONLY WHERE SOMEBODY IS REALLY GOING TO BE ASKED. A request that already carried
  // the choice is re-quoted with it, and promising a question nobody will put is
  // how a member waits for a control that never appears.
  if (facts.settlementMethodRequired && !facts.settlementMethodChosen) {
    // Neutral about WHERE the control is, because this same sentence is read on
    // the panel (where the Return-method radios sit above the offer) and in the
    // bare 409 message a surface without them falls back to. After a total
    // that includes freed credit, which never goes to a card, the choice is
    // over "the rest" (#5149 N2).
    const settledShare = facts.combinedFreedCreditCents > 0 ? "the rest" : "that";
    parts.push(
      settlementShareCents > 0
        ? `You will be asked once whether ${settledShare} comes back ${editRefundDestinationPhrase(facts.refundRoute)} or as ` +
            `account credit; the one choice covers ` +
            // #3949: never a booking the group organiser paid for, whose refund is the organiser's.
            `${facts.combinedOrganiserRefundCents > 0 ? "every booking you paid for" : all}.`
        : // AND THE ZERO ABOVE IS NOT "nothing comes back". This quote is priced as
          // a card refund, and the club's policy can return nothing that way while
          // returning real money as account credit — two tiers, two percentages,
          // two fixed fees. Saying only "there is nothing to come back" over a
          // control asking where it should go is what made the offer unanswerable.
          `Money does come back on this move, but priced as a card refund the ` +
          `club's policy returns none of it — so you will be asked once whether ` +
          `to take it as account credit instead, and the figures are confirmed ` +
          `for the choice you make.`,
    );
  }
  return parts.join(" ");
}

/** The heading over the list of bookings the change would strand. */
export function linkedMoveHeading(linkedCount: number): string {
  return linkedCount === 1
    ? "Another of your bookings needs an adult on the nights below"
    : `${linkedCount} of your bookings need an adult on the nights below`;
}

/**
 * What declining costs, beside the arm that costs it.
 *
 * THE COUNT MATTERS MOST HERE. This is the sentence the design relies on for
 * informed consent, and "The booking above will be left without adult
 * supervision" understates the consequence for every member with more than one
 * dependent — the list shows three and the sentence admits to one.
 */
export function linkedMoveDeclineConsequence(linkedCount: number): string {
  const which =
    linkedCount === 1
      ? "The booking listed above"
      : `The ${linkedCount} bookings listed above`;
  return (
    `${which} will be left without adult supervision on those nights. A ` +
    `Booking Officer will be told and will be in touch if anything needs to ` +
    `change.`
  );
}

export type HostingCoverageLinkedMoveChoice = "MOVE_BOTH" | "LEAVE_UNCOVERED";

function isLodgeNight(value: unknown): value is string {
  return typeof value === "string" && isCalendarDate(value);
}

/**
 * Integer cents, and nothing else.
 *
 * A non-integer amount here would be a server defect, but rendering one would put
 * a fractional cent in front of a member, so it fails the whole read instead.
 */
function isCents(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function readBooking(value: unknown): HostingCoverageLinkedMoveBooking | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.bookingId !== "string" ||
    row.bookingId.length === 0 ||
    typeof row.reference !== "string" ||
    row.reference.trim().length === 0 ||
    typeof row.lodgeName !== "string" ||
    row.lodgeName.trim().length === 0 ||
    !Array.isArray(row.uncoveredNights) ||
    row.uncoveredNights.length === 0 ||
    !row.uncoveredNights.every(isLodgeNight) ||
    !isLodgeNight(row.currentCheckIn) ||
    !isLodgeNight(row.currentCheckOut) ||
    !isLodgeNight(row.proposedCheckIn) ||
    !isLodgeNight(row.proposedCheckOut) ||
    !isCents(row.priceDiffCents) ||
    !isCents(row.changeFeeCents)
  ) {
    return null;
  }
  const figures = editQuotedFiguresSchema.optional().safeParse(row.quotedFigures);
  if (!figures.success) return null;
  return {
    ...(figures.data ? { quotedFigures: figures.data } : {}),
    bookingId: row.bookingId,
    reference: row.reference,
    lodgeName: row.lodgeName,
    uncoveredNights: row.uncoveredNights as string[],
    currentCheckIn: row.currentCheckIn,
    currentCheckOut: row.currentCheckOut,
    proposedCheckIn: row.proposedCheckIn,
    proposedCheckOut: row.proposedCheckOut,
    priceDiffCents: row.priceDiffCents,
    changeFeeCents: row.changeFeeCents,
  };
}

/** Fail closed unless the complete typed 409 body is present. */
export function readHostingCoverageLinkedMovePrompt(
  value: unknown,
): HostingCoverageLinkedMovePromptData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    record.code !== "SAME_OWNER_COVERAGE_LINKED_MOVE_REQUIRED" ||
    record.requiresLinkedMoveChoice !== true ||
    typeof record.error !== "string" ||
    record.error.trim().length === 0 ||
    typeof record.acceptStateKey !== "string" ||
    !HOSTING_COVERAGE_STATE_KEY_PATTERN.test(record.acceptStateKey) ||
    typeof record.declineStateKey !== "string" ||
    !HOSTING_COVERAGE_STATE_KEY_PATTERN.test(record.declineStateKey) ||
    typeof record.linkedMoveAvailable !== "boolean" ||
    typeof record.settlementMethodRequired !== "boolean" ||
    typeof record.settlementMethodChosen !== "boolean" ||
    typeof record.bothChangeFeesCharged !== "boolean" ||
    !isCents(record.combinedAmountDueCents) ||
    !isCents(record.combinedRefundCents) ||
    !isCents(record.combinedFreedCreditCents ?? 0) ||
    !isCents(record.combinedChangeFeeCents) ||
    !isCents(record.combinedPolicyRetainedCents) ||
    !isCents(record.combinedOrganiserRefundCents ?? 0) ||
    !isCents(record.combinedOrganiserBankTransferRefundCents ?? 0) ||
    !(record.refundRoute === undefined || EDIT_REFUND_ROUTES.includes(record.refundRoute as EditRefundRoute)) ||
    !Array.isArray(record.linkedBookings) ||
    record.linkedBookings.length === 0
  ) {
    return null;
  }

  const linkedBookings: HostingCoverageLinkedMoveBooking[] = [];
  for (const candidate of record.linkedBookings) {
    const row = readBooking(candidate);
    if (!row) return null;
    linkedBookings.push(row);
  }

  const primary = record.primary as { quotedFigures?: unknown } | undefined;
  const figures = editQuotedFiguresSchema.optional().safeParse(primary?.quotedFigures);
  if (!figures.success) return null;
  return {
    ...(figures.data ? { quotedFigures: figures.data } : {}),
    message: record.error,
    acceptStateKey: record.acceptStateKey,
    declineStateKey: record.declineStateKey,
    linkedMoveAvailable: record.linkedMoveAvailable,
    unavailableBecauseGroupCancelInProgress: record.feasibility === "GROUP_CANCEL_IN_PROGRESS",
    linkedBookings,
    combinedAmountDueCents: record.combinedAmountDueCents,
    combinedRefundCents: record.combinedRefundCents,
    combinedFreedCreditCents: (record.combinedFreedCreditCents as number | undefined) ?? 0,
    combinedChangeFeeCents: record.combinedChangeFeeCents,
    combinedPolicyRetainedCents: record.combinedPolicyRetainedCents,
    combinedOrganiserRefundCents: (record.combinedOrganiserRefundCents as number | undefined) ?? 0,
    combinedOrganiserBankTransferRefundCents: (record.combinedOrganiserBankTransferRefundCents as number | undefined) ?? 0,
    settlementMethodRequired: record.settlementMethodRequired,
    // #5303: a blue-green cutover's older server omits it; the card, as before.
    refundRoute: (record.refundRoute as EditRefundRoute | undefined) ?? "CARD",
    settlementMethodChosen: record.settlementMethodChosen,
    bothChangeFeesCharged: record.bothChangeFeesCharged,
  };
}

/**
 * The answer to put on the retry, for the arm the member chose.
 *
 * THE ARM DECIDES WHICH KEY TRAVELS, and getting that wrong is not a cosmetic
 * error: the server checks the key against a different derivation per arm, so the
 * other arm's key simply does not match and the member is re-prompted. One
 * function so no surface has to remember which is which.
 *
 * Returns `null` for `MOVE_BOTH` when the offer is not available, because there is
 * no such answer to give — a client that sent one anyway would be answering an
 * offer the server did not make.
 */
export function hostingCoverageLinkedMoveAnswer(
  prompt: HostingCoverageLinkedMovePromptData,
  choice: HostingCoverageLinkedMoveChoice,
): { choice: HostingCoverageLinkedMoveChoice; acknowledged: true; stateKey: string } | null {
  if (choice === "MOVE_BOTH") {
    if (!prompt.linkedMoveAvailable) return null;
    return { choice, acknowledged: true, stateKey: prompt.acceptStateKey };
  }
  return { choice, acknowledged: true, stateKey: prompt.declineStateKey };
}

/**
 * #5238 (`INV-MOD-062`): the figures a `MOVE_BOTH` acceptance sends back, the
 * primary's and every other booking's exactly as the offer priced them. Null
 * when the offer came from a server older than #5238 and carried none: the
 * save then sends no linked figures and the server asks for a reload rather
 * than settle a figure the panel cannot vouch for.
 */
function acceptedFigures(
  prompt: HostingCoverageLinkedMovePromptData,
): { quotedFigures: EditQuotedFigures; linkedQuotedFigures: LinkedQuotedFigures } | null {
  const linkedQuotedFigures: LinkedQuotedFigures = [];
  for (const row of prompt.linkedBookings) {
    if (!row.quotedFigures) return null;
    linkedQuotedFigures.push({ bookingId: row.bookingId, figures: row.quotedFigures });
  }
  if (!prompt.quotedFigures) return null;
  return { quotedFigures: prompt.quotedFigures, linkedQuotedFigures };
}

/**
 * What the retry adds to the save body for the arm the member chose: the answer
 * (`hostingCoverageLinkedMoveAnswer`) and, on `MOVE_BOTH`, every booking's
 * figures from the offer (#5238), which replace the primary's own preview
 * figures because the offer is what the member accepted. Nothing when the arm
 * has no answer to give.
 */
export function hostingCoverageLinkedMoveAnswerFields(
  prompt: HostingCoverageLinkedMovePromptData,
  choice: HostingCoverageLinkedMoveChoice,
): Record<string, unknown> {
  const answer = hostingCoverageLinkedMoveAnswer(prompt, choice);
  if (!answer) return {};
  return { hostingCoverageLinkedMove: answer, ...(choice === "MOVE_BOTH" ? acceptedFigures(prompt) : null) };
}

/**
 * The linked-move offer a refused save carries, with what to tell the member:
 * the first offer (#3232), or a fresh one after an acceptance refused because a
 * booking's price moved (#5238, 409 `EDIT_PRICE_CHANGED` with `linkedMove`),
 * when nothing was saved for either booking. Null for any other refusal.
 */
export function readLinkedMoveRefusal(
  data: unknown,
): { prompt: HostingCoverageLinkedMovePromptData; priceChanged: boolean; message: string } | null {
  const record = data && typeof data === "object" ? (data as { code?: unknown; linkedMove?: unknown }) : null;
  const priceChanged = record?.code === EDIT_PRICE_CHANGED_CODE;
  const prompt = readHostingCoverageLinkedMovePrompt(priceChanged ? record?.linkedMove : data);
  if (!prompt) return null;
  return {
    prompt,
    priceChanged,
    message: priceChanged
      ? "The price of moving both bookings changed since you accepted it, so nothing was saved. Check the new figures and choose again."
      : "Choose whether to move both bookings or only this one, then save again.",
  };
}

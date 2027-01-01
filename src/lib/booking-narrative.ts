/**
 * One narrative resolver shared by the public payment-link page
 * (`/pay/[token]`) and the admin/member booking-history view so guests and
 * admins read identical wording (#740), bar a review note a caller leaves out.
 *
 * Given a booking and its durable BookingEvents (plus, on the payment-link
 * page, the link's own expiry/used/revoked state), it returns a state and a
 * rich, plain-language sentence with real amounts and club-time dates, and a
 * concrete self-service next step — never a generic "contact the booking
 * officer" fallback.
 *
 * This module is pure: it reads only the facts handed to it (no database, no
 * `now()` it cannot override, and no timezone it reads for itself) so it is
 * trivially testable and produces the same wording wherever it runs. That
 * purity is load-bearing rather than stylistic: caller
 * `payment-link-context.ts` sat inside `payment-link.ts` until #2956 split it
 * out, and that is reachable from `src/instrumentation.node.ts` — so the
 * `server-only` that reading the persisted zone here would drag in would have
 * killed it at import. Which client reads the club's zone is an
 * `INV-CONFIG-002` decision, not a refactor, so this module stays pure.
 *
 * ## Two kinds of date, in the same sentence (#3123)
 *
 * Money is formatted with `formatCents`. Dates come in two kinds and the file
 * treats them differently on purpose:
 *
 * - A **lodge night** (`checkIn` / `checkOut`) is a stored `@db.Date` calendar
 *   day. 1 August 2026 is 1 August everywhere on earth, so it takes **no zone
 *   at all** — `storedNight` decodes the encoding and renders it zone-free, and
 *   `dateRange` therefore has no `club` argument. That absence is the point.
 * - An **event stamp** (`BookingEvent.occurredAt`) is a real moment with no
 *   calendar day of its own, so it is projected through the club's persisted
 *   zone via `club.instantDate`. It used to go through `formatNZDate`, which
 *   read the container's `APP_TIME_ZONE`: for a club behind Greenwich that told
 *   a member the wrong day about their own payment.
 *
 * The binding arrives as data on the input (`club`), supplied by the caller.
 */
import { BookingEventType } from "@prisma/client";
import { formatCents } from "@/lib/utils";
import {
  requireStoredCalendarDay,
  type BoundClubTime,
  formatStayDate,
} from "@/lib/club-time";
import type { BumpEventSnapshot } from "@/lib/booking-events";
import { isRefundOutsideBookingSettlement } from "@/lib/refund-event-outside-settlement";
import { isHandRecordedPaymentEvent, isManualSettlementMarkerEvent, isManualSettlementReversalEvent } from "@/lib/manual-settlement-reversal-event";
import type { ClubFormat } from "@/lib/club-format";
import { nothingToPayNarrative } from "@/lib/booking-narrative-nothing-to-pay";
import { cancelledPaymentOnRecordNarrative, paymentOnRecordSentence, whatHappenedToItSentence } from "@/lib/booking-narrative-cancelled-payment-on-record";
import type { BookingAmountOwed } from "@/lib/booking-payment-state";
import { noPaymentCancellationWording } from "@/lib/payment-status-display";
import { buildCancelledPostPaymentNarrative, capacityRacePaidEvent, REBOOK_NEXT_STEP, type FailedLaterCardRefund, type PaidAnotherWayClose } from "@/lib/booking-narrative-cancelled-post-payment";
import type { CardRefundState, CardShortfallTaskStatuses } from "@/lib/manual-refund-task-settlement-rules";
import type { BookingCashCover } from "@/lib/booking-cash-evidence";
import { isPaidLikeBookingStatus, isRealStayBookingStatus } from "@/lib/booking-status";
import { balanceOwingNarrative, narrativeStayConfirmed, organiserPaysNarrative, paymentUnconfirmedNarrative } from "@/lib/booking-narrative-cash-cover";

export type BookingNarrativeState =
  | "payable"
  | "expired_payable"
  | "paid"
  | "bumped"
  | "cancelled_pre_payment"
  | "cancelled_post_payment"
  | "declined"
  | "under_review"
  | "nothing_to_pay" // #3955: the booking owes nothing (at or below zero)
  // #4069 stage 2 (`INV-PAY-159`): what the cash cover says and a status cannot.
  | "balance_owing"
  | "organiser_pays"
  | "payment_unconfirmed"
  | "unknown";

export interface BookingNarrative {
  state: BookingNarrativeState;
  /** Short title for the card/banner heading. */
  headline: string;
  /** The rich, plain-language sentence(s) describing what happened. */
  message: string;
  /** A concrete self-service next step. */
  nextStep: string;
}

export interface NarrativeEvent {
  type: BookingEventType;
  occurredAt: Date;
  amountCents: number | null;
  reason: string | null;
  snapshot: unknown;
}

export interface NarrativeBooking {
  status: string;
  finalPriceCents: number;
  /** `INV-PAY-119` (#3955, #3991, #4058): `readBookingAmountOwed`'s reading — `owedCents` decides whether anything is owed, `dueCents` is quoted. Required: no bare-price fallback. */
  amountOwed: BookingAmountOwed;
  checkIn: Date;
  checkOut: Date;
  firstName: string;
  adminReviewStatus: string | null;
  adminReviewNotes: string | null;
  adminReviewReason: string | null;
}

interface NarrativeLinkState {
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}

/**
 * The payment a narrative is told was taken: `bookingPaymentTaken`'s amount,
 * and the payment's own hand-recorded stamp (ALP-948), which says whether a
 * hand-recorded payment event still stands. The stamp is REQUIRED: left out, a
 * payment an officer recorded would lose its amount and date unnoticed.
 */
export interface NarrativePaymentTaken {
  amountCents: number;
  manuallyMarkedPaidAt: Date | null;
}

/** Both callers' `paymentTaken`: the rule's answer with the stamp of the payment it was asked about. */
export function narrativePaymentTaken(
  taken: { amountCents: number } | null,
  payment: { manuallyMarkedPaidAt: Date | null } | null,
): NarrativePaymentTaken | null {
  return taken && { amountCents: taken.amountCents, manuallyMarkedPaidAt: payment?.manuallyMarkedPaidAt ?? null };
}

export interface ResolveBookingNarrativeInput {
  booking: NarrativeBooking;
  events: NarrativeEvent[];
  /**
   * The club's persisted timezone, bound. Supplied by the caller because this
   * module is pure — see the file header. Every real instant this resolver
   * renders (payment, cancellation, settlement, release stamps) is read in it;
   * the lodge nights are calendar days and are not.
   */
  club: BoundClubTime;
  /** The payment link's own state, when resolving for `/pay/[token]`. */
  link?: NarrativeLinkState | null;
  now?: Date;
  /**
   * #3991: the viewer cannot see the booking OWNER's account credit (the
   * booking page's `canSeeOwnerCredit` is false — a linked guest). The
   * narrative then names no credit: a credit-covered booking says only that
   * nothing is left to pay, and a cancellation settled as credit drops the
   * "added to your account credit" figure. Amounts the viewer already sees
   * stay. Defaults to false: the payment-link page's reader is the payer.
   */
  ownerCreditHidden?: boolean;
  /** #4097 (`INV-PAY-129`): a card cancel's shortfall tasks, by part, read by the caller. Absent reads as still owed. */
  cardShortfallStatuses?: CardShortfallTaskStatuses;
  /** #4047: positive, pending or incomplete extra collection evidence on this surface. */
  additionalCollectionPending?: boolean;
  /** #4125: where a card cancel's refund stands on its recovery row, read by the caller. Absent reads as on its way. */
  cardRefundState?: CardRefundState;
  /** #4145: closed "Paid another way", what its record says was paid back, left unpaid, and owed. */
  cardRefundClose?: PaidAnotherWayClose;
  /** #4145: a capacity race's rows' plans together - its card refund's most, where the snapshot froze the full charge. */
  cardRefundPlanCents?: number;
  /** #4166: the cancel's card refunds an event recorded that Stripe failed later, each by its own row. */
  cardRefundFailedLater?: readonly FailedLaterCardRefund[];
  /**
   * ALP-941: whether a payment was taken for this booking, and its amount -
   * `bookingPaymentTaken`'s answer, asked by the caller. REQUIRED, with no
   * default: a cancelled booking says "No payment had been taken" only when
   * this is `null`, so a caller that has not asked cannot say it by omission.
   * Built by `narrativePaymentTaken`.
   */
  paymentTaken: NarrativePaymentTaken | null;
  /**
   * ALP-941: the reader has the booking's cancellation details beside this
   * sentence (the booking page). False on the payment-link page. REQUIRED.
   */
  cancellationDetailsShown: boolean;
  /**
   * ALP-1001: the account credit the cancellation's restore rows gave back, in
   * cents (`getCancellationSettlementBreakdown`'s `restoredAppliedCreditCents`),
   * read by the caller. REQUIRED: with the applied credit on `amountOwed`, a
   * cancelled booking that took no payment says what became of its credit in
   * the badge's words (`noPaymentCancellationWording`), never "nothing to
   * refund" of credit that came back or did not.
   */
  cancellationRestoredCreditCents: number;
  /**
   * #4069 stage 2 (`INV-PAY-159`): `readBookingCashCover`'s answer, read by the
   * caller in the same snapshot as everything else here. It alone decides
   * whether a live booking's money is in; its status never does. REQUIRED, with
   * no default: `null` (no answer could be read) words as `unknown` does.
   */
  cashCover: BookingCashCover | null;
}

/** The events that record a booking paid: a guest's booking records its payment as the second (`payment-reconciliation.ts`). */
export const PAID_EVENT_TYPES: BookingEventType[] = [
  BookingEventType.MEMBER_PAID,
  BookingEventType.NON_MEMBER_CONFIRMED,
];

/**
 * ALP-948: the payment events still standing: those after the latest reversal
 * of a hand-recorded payment (`isManualSettlementReversalEvent`). A reversal
 * un-records the settlement, so what came before it is not this booking's
 * payment, and a later one is. Until ALP-948 the marker could be lost, so the
 * payment's own stamp is read too: a hand-recorded event stands only while the
 * stamp does, and only the last one (`isHandRecordedPaymentEvent`). Events
 * oldest first.
 */
export function standingPaymentEvents(
  events: readonly NarrativeEvent[],
  paymentTaken: NarrativePaymentTaken,
): readonly NarrativeEvent[] {
  const latestReversal = events.map(isManualSettlementReversalEvent).lastIndexOf(true);
  const paid = events.slice(latestReversal + 1).filter((e) => PAID_EVENT_TYPES.includes(e.type));
  const standingByHand = paymentTaken.manuallyMarkedPaidAt ? paid.filter(isHandRecordedPaymentEvent).at(-1) : undefined;
  return paid.filter((e) => !isHandRecordedPaymentEvent(e) || e === standingByHand);
}

/**
 * The first standing payment event that names an amount: the paid fact a
 * narrative quotes. An event says when and how much; whether a payment was
 * taken is `paymentTaken`'s to say, so with none taken there is no event to
 * tell (ALP-948).
 */
function findAmountPaidEvent(
  events: readonly NarrativeEvent[],
  paymentTaken: ResolveBookingNarrativeInput["paymentTaken"],
): NarrativeEvent | undefined {
  return paymentTaken ? standingPaymentEvents(events, paymentTaken).find((e) => (e.amountCents ?? 0) > 0) : undefined;
}

/**
 * The cancellation itself. #2262 — the admin-only settlement markers (a
 * mark-paid REVERSAL, the reciprocal fence firing on an inbound Xero PAID, and
 * #3638's second-instrument conflict) are stored as CANCELLED events, because
 * there is no neutral event type for "the settlement was un-recorded" / "these
 * two records disagree". NONE cancels the booking. Excluding them here means a
 * booking that hits one and is LATER genuinely cancelled shows the member the
 * REAL cancellation's date, not the marker's.
 */
function findCancelEvent(events: readonly NarrativeEvent[]): NarrativeEvent | undefined {
  return events.find((e) => e.type === BookingEventType.CANCELLED && !isManualSettlementMarkerEvent(e));
}

/**
 * The paid fact a cancelled booking's headline opens with: the payment event
 * that names an amount, else (#4125) a capacity race's cancellation, whose
 * settle records no MEMBER_PAID. One finder for the headline and for
 * `paymentEventTime`, so the two cannot pick different events.
 */
function findCancelledPaidFact(
  events: readonly NarrativeEvent[],
  cancelEvent: NarrativeEvent | undefined,
  paymentTaken: ResolveBookingNarrativeInput["paymentTaken"],
): NarrativeEvent | undefined {
  return findAmountPaidEvent(events, paymentTaken) ?? capacityRacePaidEvent(cancelEvent);
}

/**
 * ALP-941: when this booking's payment was taken, by the only stored evidence
 * of it - the time of the paid fact the narratives open with, else of a
 * payment event that names no amount (an organiser-paid joiner's settle). A
 * zero-amount event is a free confirmation, not a payment. `null` when no
 * event records one. The booking page dates its timeline's payment row by
 * this, so the row and the headline never name different days. Events oldest
 * first.
 */
export function paymentEventTime(
  events: readonly NarrativeEvent[],
  paymentTaken: NarrativePaymentTaken,
): Date | null {
  return findPaymentTakenEvent(events, paymentTaken)?.occurredAt ?? null;
}

/** The event `paymentEventTime` reads the day from: the one rule, which the member-money trial dates a receipt by too (#4521). */
export function findPaymentTakenEvent(events: readonly NarrativeEvent[], paymentTaken: NarrativePaymentTaken): NarrativeEvent | undefined {
  return findCancelledPaidFact(events, findCancelEvent(events), paymentTaken)
    ?? standingPaymentEvents(events, paymentTaken).find((event) => event.amountCents === null);
}

function sortedByOccurredAt(events: NarrativeEvent[]): NarrativeEvent[] {
  return [...events].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()
  );
}

/**
 * One lodge night, rendered from its stored `@db.Date` encoding — **zone-free**.
 *
 * `requireStoredCalendarDay` is what makes a mis-wired real timestamp throw here
 * instead of rendering a plausible wrong night: for a club east of Greenwich a
 * `createdAt` flooded through this path would be silently right for most of the
 * day and silently wrong for the rest, which is the hardest kind of wrong to
 * notice. Same composition as `emailCalendarDay`, deliberately.
 */
function storedNight(value: Date, format: ClubFormat): string {
  return formatStayDate(
    requireStoredCalendarDay(value, {
      subject: "A booking narrative's lodge night",
      instead:
        "A real timestamp rendered as a bare day is a projection: use club.instantDate, " +
        "which reads it in the club's persisted zone.",
    }),
    format,
  );
}

/** The stay window. No `club` binding (a calendar day has no zone), but a format (#3566). */
function dateRange(booking: NarrativeBooking, format: ClubFormat): string {
  return `${storedNight(booking.checkIn, format)} to ${storedNight(booking.checkOut, format)}`;
}

function asBumpSnapshot(value: unknown): BumpEventSnapshot | null {
  if (value && typeof value === "object") {
    return value as BumpEventSnapshot;
  }
  return null;
}

/** What a paid or confirmed booking is told to do next: nothing. One sentence for both paid headlines. */
const PAID_NEXT_STEP =
  "Nothing more to do. We'll see you at the lodge. You can view the full booking details any time from your bookings page.";

function buildPaidNarrative(
  booking: NarrativeBooking,
  events: NarrativeEvent[],
  club: BoundClubTime, format: ClubFormat,
  paymentTaken: ResolveBookingNarrativeInput["paymentTaken"],
  additionalCollectionPending = false,
): BookingNarrative {
  const paidEvent = findAmountPaidEvent(events, paymentTaken);
  const amountCents = paidEvent?.amountCents ?? 0;
  const range = dateRange(booking, format);

  if (amountCents > 0 && paidEvent) {
    return {
      state: "paid",
      headline: "Payment received",
      message: `Thanks ${booking.firstName}, we've received your payment of ${formatCents(amountCents, format)} on ${club.instantDate(paidEvent.occurredAt)}. Your stay from ${range} is confirmed.`,
      nextStep: additionalCollectionPending ? "See the additional-payment information below." : PAID_NEXT_STEP,
    };
  }

  // ALP-941: no payment event names an amount. "No payment was required" is
  // true only when the rule says none was taken; a booking paid before events
  // were stored, or a joiner the organiser paid for, has a payment on record.
  const paymentSentence = paymentTaken
    ? ` ${paymentOnRecordSentence(formatCents(paymentTaken.amountCents, format), "is")}`
    : additionalCollectionPending ? "" : " No payment was required.";
  return {
    state: "paid",
    headline: "Booking confirmed",
    message: `Thanks ${booking.firstName}, your stay from ${range} is confirmed.${paymentSentence}`,
    nextStep: additionalCollectionPending ? "See the additional-payment information below." : PAID_NEXT_STEP,
  };
}

function buildCancelledNarrative(
  booking: NarrativeBooking,
  events: NarrativeEvent[],
  club: BoundClubTime, format: ClubFormat, ownerCreditHidden: boolean,
  paymentTaken: ResolveBookingNarrativeInput["paymentTaken"], cancellationDetailsShown: boolean,
  cardShortfallStatuses: CardShortfallTaskStatuses = {},
  cardRefundState?: CardRefundState,
  cardRefundClose?: PaidAnotherWayClose,
  cardRefundPlanCents?: number,
  cardRefundFailedLater?: readonly FailedLaterCardRefund[],
  cancellationRestoredCreditCents = 0,
): BookingNarrative {
  // A booking held for admin review that was rejected is cancelled via the
  // shared cancel flow; surface it as "declined" with the admin's reason.
  if (booking.adminReviewStatus === "REJECTED") {
    const reason = (booking.adminReviewNotes ?? booking.adminReviewReason)?.trim();
    return {
      state: "declined",
      headline: "Booking request declined",
      message: reason
        ? `This booking request was declined: ${reason}`
        : "This booking request was declined.",
      nextStep:
        "You can adjust the booking — for example, include an adult guest in a youth-only party — and submit it again from the bookings page.",
    };
  }

  const cancelEvent = findCancelEvent(events);

  // A provisional booking whose dates filled up before its guests were
  // confirmed is released (status BUMPED, or CANCELLED carrying a BUMPED event)
  // rather than member-cancelled: no fault, and as a rule no payment.
  const bumpEvent = events.find((e) => e.type === BookingEventType.BUMPED);
  if (booking.status === "BUMPED" || bumpEvent) {
    const bump = asBumpSnapshot(bumpEvent?.snapshot);
    const releasedAt = bumpEvent?.occurredAt ?? cancelEvent?.occurredAt;
    const releasedClause = releasedAt
      ? ` on ${club.instantDate(releasedAt)}`
      : "";
    // ALP-941: "No payment was taken" only when the rule says so. A booking
    // released, brought back, paid and then cancelled has a payment on record;
    // only a CANCELLED booking's page shows cancellation details to point at.
    const payment = paymentTaken
      ? `${paymentOnRecordSentence(formatCents(paymentTaken.amountCents, format), "had been")} ${whatHappenedToItSentence(cancellationDetailsShown && booking.status === "CANCELLED")}`
      : "No payment was taken.";
    const message = bump?.freeHold
      ? `The lodge filled up before this booking was confirmed, so it was cancelled${releasedClause}. ${payment}`
      : bump?.flagged
      ? `These dates filled up before your guests could be confirmed. Because you asked us to only hold the booking if your whole party could come, it was released${releasedClause}. ${payment}`
      : `These dates filled up before your guests were confirmed, so this booking was released${releasedClause}. ${payment}`;
    return {
      state: "bumped",
      headline: "These dates filled up",
      message,
      nextStep:
        "You're welcome to try again — check current availability and book these dates again.",
    };
  }

  const paidEvent = findCancelledPaidFact(events, cancelEvent, paymentTaken);

  if (paidEvent) {
    // #2008 / #3340 / #3827: a refund that settles something OTHER than the
    // booking (a duplicate capture, a superseded intent, an edit's refund sent
    // back by hand while the booking was live) must NEVER be picked up as this
    // cancellation's settlement clause, which would falsely claim the member
    // was refunded. `isRefundOutsideBookingSettlement` is the one list.
    const settlementEvents = events.filter(
      (e) =>
        (e.type === BookingEventType.REFUNDED ||
          e.type === BookingEventType.CREDITED) &&
        !isRefundOutsideBookingSettlement(e)
    );
    return buildCancelledPostPaymentNarrative(
      paidEvent,
      cancelEvent, settlementEvents, club, format, ownerCreditHidden, cardShortfallStatuses, cardRefundState, cardRefundClose, cardRefundPlanCents, cardRefundFailedLater,
    );
  }

  const cancelOn = cancelEvent
    ? club.instantDate(cancelEvent.occurredAt)
    : null;
  // ALP-941: no payment event names an amount, but a payment WAS taken (a
  // booking paid before events were stored, or a joiner the organiser paid
  // for). Say so, from the payment record alone.
  if (paymentTaken) {
    return cancelledPaymentOnRecordNarrative({
      range: dateRange(booking, format),
      cancelledOn: cancelOn,
      amount: formatCents(paymentTaken.amountCents, format),
      cancellationDetailsShown,
      nextStep: REBOOK_NEXT_STEP,
    });
  }
  // ALP-1001: credit paid for the booking came back, in part, or not at all.
  // Said in the badge's words; the two cases that name no credit keep this
  // page's own sentence.
  const creditWording = noPaymentCancellationWording({
    appliedCreditCents: booking.amountOwed.appliedCreditCents,
    restoredCreditCents: cancellationRestoredCreditCents,
    ownerCreditHidden,
  });
  const outcome =
    creditWording.kind === "nothingApplied" || creditWording.kind === "ownerCreditHidden"
      ? "No payment had been taken, so there is nothing to refund."
      : creditWording.detail;
  return {
    state: "cancelled_pre_payment",
    headline: "Booking cancelled",
    message: cancelOn
      ? `This booking for ${dateRange(booking, format)} was cancelled on ${cancelOn}. ${outcome}`
      : `This booking for ${dateRange(booking, format)} was cancelled. ${outcome}`,
    nextStep: REBOOK_NEXT_STEP,
  };
}

function buildPayableNarrative(
  booking: NarrativeBooking,
  link: NarrativeLinkState | null | undefined,
  now: Date, format: ClubFormat, ownerCreditHidden: boolean, additionalCollectionPending = false,
  /** #4069 stage 2: the cash cover says nothing is owed, whatever the owed reader quotes. */
  covered = false,
): BookingNarrative {
  const range = dateRange(booking, format);
  if (covered || booking.amountOwed.owedCents <= 0) {
    if (additionalCollectionPending) return {
      state: "nothing_to_pay", headline: "Primary booking amount covered",
      message: `The primary amount for your booking from ${range} has nothing left to pay. See the separate additional-payment information below.`,
      nextStep: "See the additional-payment information below.",
    };
    // Credit is named only when it alone covers the booking, not cash beside it.
    return nothingToPayNarrative(range, !ownerCreditHidden && booking.amountOwed.appliedCreditCents > 0 && booking.amountOwed.owedCents <= 0);
  }
  const amountDue = formatCents(booking.amountOwed.dueCents, format);

  const linkUnusable =
    link != null &&
    (link.revokedAt != null ||
      link.usedAt != null ||
      link.expiresAt.getTime() < now.getTime());

  if (linkUnusable) {
    return {
      state: "expired_payable",
      headline: "Payment link expired",
      message: `This payment link has expired, but your booking for ${range} can still be paid — ${amountDue} is due.`,
      nextStep:
        "Request a fresh payment link below and we'll email you a new one straight away.",
    };
  }

  return {
    state: "payable",
    headline: "Complete your payment",
    message: `Your booking for ${range} is ready to pay — ${amountDue} is due.`,
    nextStep:
      "Pay by card or internet banking below to confirm your booking.",
  };
}

/**
 * Resolve the human narrative for a booking from its durable events. Shared by
 * the public payment-link page and the admin/member booking-history view.
 */
export function resolveBookingNarrative({
  booking,
  events,
  club,
  link,
  now = new Date(),
  ownerCreditHidden = false,
  cardShortfallStatuses = {},
  additionalCollectionPending = false,
  cardRefundState,
  cardRefundClose,
  cardRefundPlanCents,
  cardRefundFailedLater,
  paymentTaken,
  cancellationDetailsShown,
  cancellationRestoredCreditCents,
  cashCover,
}: ResolveBookingNarrativeInput, format: ClubFormat): BookingNarrative {
  const ordered = sortedByOccurredAt(events);
  const status = booking.status;

  if (status === "CANCELLED" || status === "BUMPED") {
    return buildCancelledNarrative(booking, ordered, club, format, ownerCreditHidden, paymentTaken, cancellationDetailsShown, cardShortfallStatuses, cardRefundState, cardRefundClose, cardRefundPlanCents, cardRefundFailedLater, cancellationRestoredCreditCents);
  }

  if (status === "AWAITING_REVIEW") {
    if (booking.adminReviewStatus === "REJECTED") {
      return buildCancelledNarrative(booking, ordered, club, format, ownerCreditHidden, paymentTaken, cancellationDetailsShown, cardShortfallStatuses, cardRefundState, cardRefundClose, cardRefundPlanCents, cardRefundFailedLater, cancellationRestoredCreditCents);
    }
    return {
      state: "under_review",
      headline: "Awaiting review",
      message: `Your booking for ${dateRange(booking, format)} is waiting for an admin to review it before any payment is taken.`,
      nextStep:
        "No action is needed right now — we'll email you as soon as it's approved.",
    };
  }

  // #4069 stage 2: a live or finished stay (the statuses the cash cover answers
  // for; AWAITING_REVIEW is handled above) is worded from that answer: only the
  // cover says whether the money is in. The status picks among the answer's
  // wordings (`INV-PAY-177`); `narrativeStayConfirmed` says whether the stay is
  // confirmed.
  if (isRealStayBookingStatus(status)) {
    const stayConfirmed = narrativeStayConfirmed(status);
    const range = dateRange(booking, format);
    const onPayLink = link != null;
    switch (cashCover?.kind) {
      case "covered":
        // A CONFIRMED booking a capture has covered before its status catches up
        // is paid (blueprint section 5); one covered by credit alone is not.
        return isPaidLikeBookingStatus(status) || (status === "CONFIRMED" && paymentTaken)
          ? buildPaidNarrative(booking, ordered, club, format, paymentTaken, additionalCollectionPending)
          : buildPayableNarrative(booking, link, now, format, ownerCreditHidden, additionalCollectionPending, true);
      case "owes":
        // The whole amount owed, on an unpaid booking: the pay step's own figure.
        // Equal exactly when no cash is held: both are `bookingAmountOwedCents`
        // with the ledger's credit, read in this one snapshot (`INV-PAY-177`).
        return cashCover.cents === booking.amountOwed.owedCents && !isPaidLikeBookingStatus(status)
          ? buildPayableNarrative(booking, link, now, format, ownerCreditHidden, additionalCollectionPending)
          : balanceOwingNarrative({ range, amount: formatCents(cashCover.cents, format), stayConfirmed, additionalCollectionPending, onPayLink });
      case "organiser_pays":
        return organiserPaysNarrative({ range });
      case "unknown":
      case undefined:
        return paymentUnconfirmedNarrative({ range, stayConfirmed, onPayLink });
    }
  }

  // DRAFT / WAITLISTED / WAITLIST_OFFERED and any unexpected state: a clear,
  // specific fallback rather than a generic error.
  return {
    state: "unknown",
    headline: "Booking link",
    message: `We couldn't find a payment due for your booking for ${dateRange(booking, format)} right now.`,
    nextStep:
      "Check the booking on your bookings page, or contact the club if something looks wrong.",
  };
}

import { describe, expect, it } from "vitest";
import { BookingEventType, BookingStatus } from "@prisma/client";
import {
  narrativePaymentTaken,
  paymentEventTime,
  resolveBookingNarrative,
  type NarrativeBooking,
  type NarrativeEvent,
  type NarrativePaymentTaken,
  type ResolveBookingNarrativeInput,
} from "@/lib/booking-narrative";
import { CAPACITY_RACE_REFUND_EVENT_REASON } from "@/lib/cancel-card-refund-event-reason";
import { DUPLICATE_CAPTURE_REFUND_EVENT_KIND } from "@/lib/duplicate-capture-refund-event";
import { MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND, SETTLEMENT_MARKERS } from "@/lib/manual-settlement-reversal-event";
import { editRefundHandBackCompletedSnapshot } from "@/lib/manual-refund-task-settlement-rules";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

/**
 * The club's binding, supplied the way both real callers supply it (#3123). It
 * governs the real instants this resolver renders and nothing else: the stay
 * dates below are `@db.Date` lodge nights and take no zone.
 * `club-time-authority.test.ts` beside this file is where the two are pulled
 * apart under a club zone the environment does not hold.
 */
const CLUB = bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST);

const CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-03T00:00:00.000Z");

function booking(overrides: Partial<NarrativeBooking> = {}): NarrativeBooking {
  return {
    status: "PENDING",
    finalPriceCents: 12000,
    amountOwed: { owedCents: 12000, dueCents: 12000, appliedCreditCents: 0 },
    checkIn: CHECK_IN,
    checkOut: CHECK_OUT,
    firstName: "Sam",
    adminReviewStatus: null,
    adminReviewNotes: null,
    adminReviewReason: null,
    ...overrides,
  };
}

/** `bookingPaymentTaken`'s answer for a booking whose payment took $120.00. */
const TAKEN = { amountCents: 12000, manuallyMarkedPaidAt: null };

function event(
  type: BookingEventType,
  occurredAt: string,
  extra: Partial<NarrativeEvent> = {}
): NarrativeEvent {
  return {
    type,
    occurredAt: new Date(occurredAt),
    amountCents: null,
    reason: null,
    snapshot: null,
    ...extra,
  };
}

describe("resolveBookingNarrative", () => {
  it("describes a payable booking with the amount and NZT dates", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: { kind: "owes", cents: 12000 },
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "PENDING" }),
      events: [event(BookingEventType.CREATED, "2026-07-01T00:00:00.000Z")],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("payable");
    expect(result.message).toContain("$120.00");
    expect(result.message).toContain("1 Aug 2026 to 3 Aug 2026");
    expect(result.nextStep).not.toMatch(/booking officer/i);
  });

  it("offers a fresh link (not an error) when the link has expired but the booking is payable", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: { kind: "owes", cents: 12000 },
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "PENDING" }),
      events: [],
      link: {
        expiresAt: new Date("2020-01-01T00:00:00.000Z"),
        usedAt: null,
        revokedAt: null,
      },
      now: new Date("2026-07-01T00:00:00.000Z"),
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("expired_payable");
    expect(result.nextStep).toMatch(/fresh payment link/i);
  });

  it("treats a revoked link on a still-payable booking as expired-but-payable", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: { kind: "owes", cents: 12000 },
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "PAYMENT_PENDING" }),
      events: [],
      link: {
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        usedAt: null,
        revokedAt: new Date("2026-07-01T00:00:00.000Z"),
      },
      now: new Date("2026-07-02T00:00:00.000Z"),
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("expired_payable");
  });

  it("confirms a paid booking with the amount paid and the NZT date", () => {
    const result = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: { kind: "covered" },
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "PAID" }),
      events: [
        event(BookingEventType.CREATED, "2026-05-01T00:00:00.000Z"),
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", {
          amountCents: 12000,
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("paid");
    expect(result.message).toContain("Thanks Sam");
    expect(result.message).toContain("$120.00");
    expect(result.message).toContain("2 May 2026");
  });

  it("treats COMPLETED like PAID", () => {
    const result = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: { kind: "covered" },
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "COMPLETED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", {
          amountCents: 12000,
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("paid");
  });

  it("confirms a $0 booking without claiming a payment was taken", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: { kind: "covered" },
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "PAID", finalPriceCents: 0 }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", {
          amountCents: 0,
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("paid");
    expect(result.message).toMatch(/no payment was required/i);
  });

  it("explains a bumped booking (released, no payment) with the release date", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.CREATED, "2026-05-01T00:00:00.000Z"),
        event(BookingEventType.BUMPED, "2026-05-04T00:00:00.000Z", {
          snapshot: { flagged: false },
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("bumped");
    expect(result.message).toContain("filled up");
    expect(result.message).toContain("released on 4 May 2026");
    expect(result.message).toMatch(/no payment was taken/i);
    expect(result.nextStep).toMatch(/book these dates again/i);
  });

  it("treats a BUMPED-status booking as bumped even without a bump event", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "BUMPED" }),
      events: [],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("bumped");
  });

  it("explains a pre-payment cancellation with nothing to refund", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.CREATED, "2026-05-01T00:00:00.000Z"),
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z"),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("cancelled_pre_payment");
    expect(result.message).toContain("cancelled on 5 May 2026");
    expect(result.message).toMatch(/nothing to refund/i);
  });

  it("reproduces the cancelled-post-payment example exactly from stored facts", () => {
    const result = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", {
          amountCents: 12000,
        }),
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
          amountCents: 12000,
          snapshot: {
            policySummary:
              "Cancelled 3 day(s) before check-in: 75% card refund under the policy in effect at the time.",
            refundMethod: "card",
            refundPercentage: 75,
            paidAmountCents: 12000,
            settledAmountCents: 9000,
            retainedAmountCents: 3000,
            changeFeeCents: 0,
          },
        }),
        event(BookingEventType.REFUNDED, "2026-05-06T00:00:00.000Z", {
          amountCents: 9000,
          // As the cancel's close writes it (`cancelCardRefundEventReason`, #4145).
          reason: "75% refunded to the original payment method.",
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("cancelled_post_payment");
    expect(result.message).toBe(
      "You cancelled this booking on 5 May 2026 after paying $120.00 on 2 May 2026. Under the cancellation policy in effect at the time, $90.00 was refunded on 6 May 2026 and $30.00 was retained. No further payment is required."
    );
  });

  it("EXCLUDES a #1992 duplicate-capture auto-refund from a later cancellation's settlement (#2008)", () => {
    // A duplicate card capture was auto-refunded (a REFUNDED event carrying the
    // duplicate_capture_refund discriminator), then the member later cancelled
    // under a no-refund policy. The cancellation narrative must describe the
    // no-refund cancellation from the CANCELLED snapshot and NEVER pick up the
    // duplicate-capture refund as this cancellation's settlement clause.
    const result = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", {
          amountCents: 12000,
        }),
        // The #1992 duplicate-capture auto-refund of a second, distinct capture.
        event(BookingEventType.REFUNDED, "2026-05-03T00:00:00.000Z", {
          amountCents: 5000,
          snapshot: {
            kind: DUPLICATE_CAPTURE_REFUND_EVENT_KIND,
            duplicatePaymentIntentId: "pi_link_dup",
            settledPaymentIntentId: "pi_auto_charge",
            refundedAmountCents: 5000,
          },
        }),
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
          amountCents: 12000,
          snapshot: {
            policySummary:
              "Cancelled inside the no-refund window under the policy in effect at the time.",
            refundMethod: "card",
            refundPercentage: 0,
            paidAmountCents: 12000,
            settledAmountCents: 0,
            retainedAmountCents: 12000,
            changeFeeCents: 0,
          },
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("cancelled_post_payment");
    expect(result.message).toBe(
      "You cancelled this booking on 5 May 2026 after paying $120.00 on 2 May 2026. Under the cancellation policy in effect at the time, no refund was due and the full $120.00 was retained. No further payment is required."
    );
    // The duplicate-capture refund amount/date never leaks into the narrative.
    expect(result.message).not.toContain("$50.00");
    expect(result.message).not.toContain("3 May 2026");
    expect(result.message).not.toContain("was refunded");
  });

  it("EXCLUDES an edit refund sent back by hand from a later cancellation's settlement (#3827, INV-PAY-117)", () => {
    // An edit lowered the live booking by $30 and the treasurer sent that back
    // by bank transfer (a REFUNDED event marked as the edit task's completion);
    // the member later cancelled under a no-refund policy. The narrative must
    // describe the cancellation from its own snapshot, never the edit's refund.
    const result = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 }),
        event(BookingEventType.REFUNDED, "2026-05-03T00:00:00.000Z", {
          amountCents: 3000,
          reason: "manual_refund_completed",
          snapshot: editRefundHandBackCompletedSnapshot("task-1"),
        }),
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
          amountCents: 9000,
          snapshot: {
            policySummary: "Cancelled inside the no-refund window under the policy in effect at the time.",
            refundMethod: "card",
            refundPercentage: 0,
            paidAmountCents: 9000,
            settledAmountCents: 0,
            retainedAmountCents: 9000,
            changeFeeCents: 0,
          },
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("cancelled_post_payment");
    expect(result.message).not.toContain("$30.00");
    expect(result.message).not.toContain("3 May 2026");
    expect(result.message).not.toContain("was refunded");
  });

  it("#5355 (Q1): a cash hand-back the member declined says they declined it and the club kept it", () => {
    const cancelled = (declinedCents: number | null) => resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 }),
        event(BookingEventType.CANCELLED, "2026-05-06T00:00:00.000Z", {
          snapshot: { policySummary: "manual hand-back", refundMethod: "manual", refundPercentage: 75,
            paidAmountCents: 12000, settledAmountCents: 9000, retainedAmountCents: 3000, changeFeeCents: 0 },
        }),
      ],
      cardShortfallStatuses: declinedCents === null ? {} : { declined: { bankPart: false, handBackCents: declinedCents } },
    }, CLUB_FORMAT_TEST).message;
    expect(cancelled(9000)).toContain("Under the cancellation policy in effect at the time, you declined the $90.00 refund, so the club has kept it and $30.00 was retained.");
    expect(cancelled(9000)).not.toContain("is being refunded");
    // MUTATION: reading no declined figure leaves the old sentence, which tells the member a refund is still coming.
    expect(cancelled(null)).toContain("$90.00 is being refunded to you by the club directly");
  });

  it("#5355 (review LOW 5): a cash hand-back dismissed as raised in error says the club checked and closed it, never that it is being refunded", () => {
    const cancelled = (statuses: Parameters<typeof resolveBookingNarrative>[0]["cardShortfallStatuses"]) => resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 }),
        event(BookingEventType.CANCELLED, "2026-05-06T00:00:00.000Z", {
          snapshot: { policySummary: "manual hand-back", refundMethod: "manual", refundPercentage: 75,
            paidAmountCents: 12000, settledAmountCents: 9000, retainedAmountCents: 3000, changeFeeCents: 0 },
        }),
      ],
      cardShortfallStatuses: statuses,
    }, CLUB_FORMAT_TEST).message;
    const closed = cancelled({ raisedInError: { bankPart: false, handBackCents: 9000 } });
    // MUTATION: reading no raised-in-error figure leaves "$90.00 is being refunded to you by the club directly".
    expect(closed).toContain("the club checked the $90.00 refund and closed it, as it was raised in error and $30.00 was retained.");
    expect(closed).not.toContain("being refunded");
    // Part kept, part raised in error, part still owed: only the owed part is "being refunded".
    expect(cancelled({ declined: { bankPart: false, handBackCents: 5000 }, raisedInError: { bankPart: false, handBackCents: 3000 } }))
      .toContain("you declined the $50.00 refund, so the club has kept it, the club checked the $30.00 refund and closed it, as it was raised in error, $10.00 is being refunded to you by the club directly");
  });

  it("describes the officer's hand-back after a rolled-back credit attempt (#4913)", () => {
    // The failed attempt leaves no CREDITED fact; only the later cancel commits.
    const result = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 }),
        event(BookingEventType.CANCELLED, "2026-05-06T00:00:00.000Z", {
          snapshot: { policySummary: "manual hand-back", refundMethod: "manual", refundPercentage: 75,
            paidAmountCents: 12000, settledAmountCents: 9000, retainedAmountCents: 3000, changeFeeCents: 0 },
        }),
      ],
    }, CLUB_FORMAT_TEST);
    expect(result.message).toContain("$90.00 is being refunded to you by the club directly");
    expect(result.message).not.toContain("added to your account credit");
  });

  it("describes a credit refund as account credit rather than a card refund", () => {
    const result = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", {
          amountCents: 12000,
        }),
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
          snapshot: {
            policySummary: "credit",
            refundMethod: "credit",
            refundPercentage: 75,
            paidAmountCents: 12000,
            settledAmountCents: 9000,
            retainedAmountCents: 3000,
            changeFeeCents: 0,
          },
        }),
        event(BookingEventType.CREDITED, "2026-05-05T00:00:00.000Z", {
          amountCents: 9000,
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("cancelled_post_payment");
    expect(result.message).toContain("$90.00 was added to your account credit");
    expect(result.message).toContain("$30.00 was retained");
  });

  it("describes a no-refund cancellation as the full amount retained", () => {
    const result = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", {
          amountCents: 12000,
        }),
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
          snapshot: {
            policySummary: "no refund",
            refundMethod: "card",
            refundPercentage: 0,
            paidAmountCents: 12000,
            settledAmountCents: 0,
            retainedAmountCents: 12000,
            changeFeeCents: 0,
          },
        }),
      ],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("cancelled_post_payment");
    expect(result.message).toContain("no refund was due and the full $120.00 was retained");
  });

  // #4125: the capacity race's CANCELLED event is written before its card
  // refund is attempted; while no REFUNDED event follows (it threw, or Stripe
  // refused it, and the recovery row is retrying), the member is told it is on
  // its way - never "refunded", never "no refund was due".
  it("a card refund not yet made reads as on its way, not refunded and not 'no refund was due' (#4125)", () => {
    const cancelled = event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
      amountCents: 12000,
      snapshot: {
        policySummary: "These dates were no longer available when payment completed, so the full amount is being refunded.",
        refundMethod: "card",
        cancelledBecause: "capacity_race",
        refundPercentage: 100,
        paidAmountCents: 12000,
        settledAmountCents: 12000,
        retainedAmountCents: 0,
      },
    });
    const paid = event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 });
    const pending = resolveBookingNarrative({ paymentTaken: TAKEN, cashCover: null, cancellationDetailsShown: true, cancellationRestoredCreditCents: 0, club: CLUB, booking: booking({ status: "CANCELLED" }), events: [paid, cancelled] }, CLUB_FORMAT_TEST);
    expect(pending.message).toContain("$120.00 is on its way to your original payment method.");
    // The system cancelled it, so the member is never told they did.
    expect(pending.message).toMatch(/^This booking was cancelled on 5 May 2026, after you paid \$120\.00 on 2 May 2026, because the dates filled up while your payment was going through\./);
    expect(pending.message).not.toContain("You cancelled");
    expect(pending.message).not.toContain("was refunded");
    expect(pending.message).not.toContain("no refund was due");

    const made = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [paid, cancelled, event(BookingEventType.REFUNDED, "2026-05-05T00:00:00.000Z", { amountCents: 12000 })],
    }, CLUB_FORMAT_TEST);
    expect(made.message).toContain("$120.00 was refunded on 5 May 2026");

    // No cancellation policy decided it: the whole charge goes back, so no policy is named.
    expect(pending.message).toBe(
      "This booking was cancelled on 5 May 2026, after you paid $120.00 on 2 May 2026, because the dates filled up while your payment was going through. $120.00 is on its way to your original payment method. No further payment is required.",
    );
    expect(made.message).toBe(
      "This booking was cancelled on 5 May 2026, after you paid $120.00 on 2 May 2026, because the dates filled up while your payment was going through. $120.00 was refunded on 5 May 2026. No further payment is required.",
    );
    expect(made.message).not.toContain("cancellation policy");
  });

  // #4125: the capacity race's settle cancels instead of recording MEMBER_PAID,
  // and its plan refunds what the payment ledger shows refundable - which can
  // be less than the charge. The paid fact comes from the CANCELLED snapshot,
  // and the part no refund covers is the club's to follow up.
  describe("a capacity-race cancel, as its settle writes it (#4125)", () => {
    function raceCancel(settledAmountCents: number) {
      return event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
        amountCents: 10000,
        snapshot: { policySummary: "x", refundMethod: "card", cancelledBecause: "capacity_race", refundPercentage: 100, paidAmountCents: 10000, settledAmountCents, retainedAmountCents: 0 },
      });
    }
    const narrate = (events: NarrativeEvent[], cardRefundState?: "on-its-way" | "stalled") =>
      resolveBookingNarrative({ paymentTaken: null, cashCover: null, cancellationDetailsShown: true, cancellationRestoredCreditCents: 0, club: CLUB, booking: booking({ status: "CANCELLED" }), events, cardRefundState }, CLUB_FORMAT_TEST).message;
    const OPENING = "This booking was cancelled on 5 May 2026, after you paid $100.00 on 5 May 2026, because the dates filled up while your payment was going through.";

    it("with no MEMBER_PAID event, opens with the payment the snapshot froze - never 'no payment had been taken'", () => {
      expect(narrate([raceCancel(10000)])).toBe(`${OPENING} $100.00 is on its way to your original payment method. No further payment is required.`);
    });

    it.each([
      ["refunded", [raceCancel(8000), event(BookingEventType.REFUNDED, "2026-05-05T00:00:00.000Z", { amountCents: 8000 })], undefined, "$80.00 was refunded on 5 May 2026; the club will be in touch about the remaining $20.00."],
      ["on its way", [raceCancel(8000)], "on-its-way", "$80.00 is on its way to your original payment method; the club will be in touch about the remaining $20.00."],
      ["stalled", [raceCancel(8000)], "stalled", "$80.00 is being refunded to you; the club will be in touch about the card refund and the remaining $20.00."],
    ] as const)("MUTATION: a refund short of the charge, %s, names the rest", (_label, events, state, clause) => {
      expect(narrate([...events], state)).toBe(`${OPENING} ${clause} No further payment is required.`);
    });

    it("shares the card clause only for the automatic refund's own events (#4178)", () => {
      const cardRefund = event(BookingEventType.REFUNDED, "2026-05-05T00:00:00.000Z", {
        amountCents: 8000, reason: CAPACITY_RACE_REFUND_EVENT_REASON,
      });
      expect(narrate([raceCancel(8000), cardRefund])).toBe(
        `${OPENING} $80.00 was refunded to your card on 5 May 2026; the club will be in touch about the remaining $20.00. No further payment is required.`,
      );
      const bankRefund = event(BookingEventType.REFUNDED, "2026-05-20T00:00:00.000Z", {
        amountCents: 2000, reason: "Capacity-race shortfall paid by bank transfer.",
      });
      const mixed = narrate([raceCancel(8000), cardRefund, bankRefund]);
      expect(mixed).toBe(`${OPENING} $100.00 was refunded on 20 May 2026. No further payment is required.`);
      expect(mixed).not.toContain("to your card");
      const bankOnly = narrate([raceCancel(0), { ...bankRefund, amountCents: 10000 }]);
      expect(bankOnly).toBe(`${OPENING} $100.00 was refunded on 20 May 2026. No further payment is required.`);
      expect(bankOnly).not.toContain("to your card");
    });

    // An empty plan refunds nothing by card: never "no refund was due", only what the club follows up.
    it.each([
      ["on its way", "on-its-way"],
      ["stalled", "stalled"],
      ["unread", undefined],
    ] as const)("MUTATION: an empty plan (%s) says the club will be in touch about the whole charge", (_label, state) => {
      const message = narrate([raceCancel(0)], state);
      expect(message).toBe(`${OPENING} The club will be in touch about the $100.00. No further payment is required.`);
      expect(message).not.toContain("no refund was due");
    });

    // The club pays the rest later: every settlement event counts, so the follow-up line goes.
    it("MUTATION: a later refund covering the rest removes the follow-up line", () => {
      const events = [
        raceCancel(8000),
        event(BookingEventType.REFUNDED, "2026-05-05T00:00:00.000Z", { amountCents: 8000 }),
        event(BookingEventType.REFUNDED, "2026-05-20T00:00:00.000Z", { amountCents: 2000 }),
      ];
      expect(narrate(events)).toBe(`${OPENING} $100.00 was refunded on 20 May 2026. No further payment is required.`);
    });

    // #4154 (`INV-PAY-135`): the rest is a task to check (#4097's `check` part), read live.
    describe("its task to check (#4154)", () => {
      const withTask = (events: NarrativeEvent[], check: "OPEN" | "COMPLETED" | "DISMISSED", cardRefundState?: "on-its-way" | "stalled") =>
        resolveBookingNarrative({ paymentTaken: null, cashCover: null, cancellationDetailsShown: true, cancellationRestoredCreditCents: 0, club: CLUB, booking: booking({ status: "CANCELLED" }), events, cardRefundState, cardShortfallStatuses: { check } }, CLUB_FORMAT_TEST).message;
      const refunded = event(BookingEventType.REFUNDED, "2026-05-05T00:00:00.000Z", { amountCents: 8000 });

      it("still OPEN: the club will be in touch about the rest", () => {
        expect(withTask([raceCancel(8000), refunded], "OPEN")).toBe(`${OPENING} $80.00 was refunded on 5 May 2026; the club will be in touch about the remaining $20.00. No further payment is required.`);
      });

      it.each([
        ["after a refund made", [raceCancel(8000), refunded], undefined, "$80.00 was refunded on 5 May 2026 and the club checked the remaining $20.00 and closed it."],
        ["with the card refund stalled", [raceCancel(8000)], "stalled", "$80.00 is being refunded to you and the club checked the remaining $20.00 and closed it; the club will be in touch about the card refund."],
        ["after an empty plan", [raceCancel(0)], undefined, "The club checked the $100.00 and closed it."],
      ] as const)("MUTATION: dismissed %s, says the club checked it and closed it - never that it will be in touch", (_label, events, state, clause) => {
        const message = withTask([...events], "DISMISSED", state);
        expect(message).toBe(`${OPENING} ${clause} No further payment is required.`);
        expect(message).not.toContain("in touch about the remaining");
      });

      it("paid back: its REFUNDED event counts, so the whole charge reads refunded", () => {
        const paidBack = event(BookingEventType.REFUNDED, "2026-05-20T00:00:00.000Z", { amountCents: 2000, reason: "manual_refund_completed" });
        expect(withTask([raceCancel(8000), refunded, paidBack], "COMPLETED")).toBe(`${OPENING} $100.00 was refunded on 20 May 2026. No further payment is required.`);
      });
    });

    it("a refund recorded twice never reads as more than was paid", () => {
      const events = [
        raceCancel(10000),
        event(BookingEventType.REFUNDED, "2026-05-05T00:00:00.000Z", { amountCents: 10000 }),
        event(BookingEventType.REFUNDED, "2026-05-06T00:00:00.000Z", { amountCents: 10000 }),
      ];
      expect(narrate(events)).toBe(`${OPENING} $100.00 was refunded on 6 May 2026. No further payment is required.`);
    });
  });

  // #4125: a card cancel's refund with no REFUNDED event says where its
  // recovery row stands (`readCancelledCardRefundState`), with what was kept.
  describe("a card refund with no REFUNDED event, by its recovery row (#4125)", () => {
    function cardCancel(retainedAmountCents: number) {
      return [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 }),
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
          snapshot: {
            policySummary: "partial",
            refundMethod: "card",
            refundPercentage: 75,
            paidAmountCents: 12000,
            settledAmountCents: 12000 - retainedAmountCents,
            retainedAmountCents,
          },
        }),
      ];
    }
    const narrate = (retained: number, cardRefundState?: "on-its-way" | "stalled" | "settled" | "paid-another-way") =>
      resolveBookingNarrative({ paymentTaken: TAKEN, cashCover: null, cancellationDetailsShown: true, cancellationRestoredCreditCents: 0, club: CLUB, booking: booking({ status: "CANCELLED" }), events: cardCancel(retained), cardRefundState }, CLUB_FORMAT_TEST).message;

    it.each([
      ["on its way (no row read)", undefined, 0, "the time, $120.00 is on its way to your original payment method. No further"],
      ["on its way, with a part retained", "on-its-way", 3000, "the time, $90.00 is on its way to your original payment method and $30.00 was retained. No further"],
      ["stalled", "stalled", 0, "the time, $120.00 is being refunded to you; the club will be in touch about the card refund. No further"],
      ["stalled, with a part retained", "stalled", 3000, "the time, $90.00 is being refunded to you and $30.00 was retained; the club will be in touch about the card refund. No further"],
      ["made by the runner before it recorded", "settled", 3000, "the time, $90.00 was refunded to your card and $30.00 was retained. No further"],
      ["closed as paid another way", "paid-another-way", 0, "the time, $120.00 could not go back to your card and was paid back to you another way. No further"],
    ] as const)("%s", (_label, state, retained, expected) => {
      const message = narrate(retained, state);
      expect(message).toContain(expected);
      expect(message).not.toContain("no refund was due");
    });

    it("a stalled refund never says it is on its way", () => {
      expect(narrate(0, "stalled")).not.toContain("on its way");
    });

    // A joiner's booking the group organiser paid for by card is refunded to the
    // ORGANISER's card. Its settle writes MEMBER_PAID with no amount
    // (`group-settlement.ts`), so it never reaches the card branch: it is never
    // told the refund goes back to "your" payment method. ALP-941 (owner
    // decision 1, 18 Dec 2026): it is told a payment was recorded for the
    // booking - never that none was taken, and never that the joiner paid.
    it("never tells an organiser-paid joiner the refund goes to their own payment method", () => {
      const narrative = resolveBookingNarrative({
        club: CLUB,
        paymentTaken: { amountCents: 4500, manuallyMarkedPaidAt: null }, cashCover: null,
        cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
        booking: booking({ status: "CANCELLED" }),
        events: [
          event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { reason: "Settled by the group organiser as part of the combined group bill" }),
          cardCancel(0)[1]!,
        ],
        cardRefundState: "on-its-way",
      }, CLUB_FORMAT_TEST);
      const { message } = narrative;
      expect(narrative.state).toBe("cancelled_post_payment");
      expect(message).toBe(
        "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled on 5 May 2026. A payment of $45.00 had been recorded for it. The booking's cancellation details show what happened to it.",
      );
      expect(message).not.toContain("No payment had been taken");
      expect(message).not.toContain("your original payment method");
      expect(message).not.toContain("your card");
      expect(message).not.toMatch(/you paid|after paying|your payment/i);
    });
  });

  it("surfaces an admin-declined review with the reason", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({
        status: "CANCELLED",
        adminReviewStatus: "REJECTED",
        adminReviewNotes: "Youth-only party needs an accompanying adult.",
      }),
      events: [event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z")],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("declined");
    expect(result.message).toContain(
      "Youth-only party needs an accompanying adult."
    );
    expect(result.nextStep).not.toMatch(/booking officer/i);
  });

  it("describes an awaiting-review booking", () => {
    const result = resolveBookingNarrative({
      paymentTaken: null, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: booking({ status: "AWAITING_REVIEW", adminReviewStatus: "PENDING" }),
      events: [event(BookingEventType.CREATED, "2026-05-01T00:00:00.000Z")],
    }, CLUB_FORMAT_TEST);

    expect(result.state).toBe("under_review");
    expect(result.message).toMatch(/review/i);
  });

  it("produces identical wording for the public link view and the admin view", () => {
    const cancelledBooking = booking({ status: "CANCELLED" });
    const events = [
      event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", {
        amountCents: 12000,
      }),
      event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
        snapshot: {
          policySummary: "card",
          refundMethod: "card",
          refundPercentage: 75,
          paidAmountCents: 12000,
          settledAmountCents: 9000,
          retainedAmountCents: 3000,
          changeFeeCents: 0,
        },
      }),
      event(BookingEventType.REFUNDED, "2026-05-06T00:00:00.000Z", {
        amountCents: 9000,
      }),
    ];

    // Public payment-link view (carries the link state) vs admin history view.
    const publicView = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: cancelledBooking,
      events,
      link: {
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        usedAt: null,
        revokedAt: null,
      },
    }, CLUB_FORMAT_TEST);
    const adminView = resolveBookingNarrative({
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
      club: CLUB,
      booking: cancelledBooking,
      events,
    }, CLUB_FORMAT_TEST);

    expect(publicView).toEqual(adminView);
  });

  it("never falls back to a generic contact-the-officer message", () => {
    const states: NarrativeBooking[] = [
      booking({ status: "PENDING" }),
      booking({ status: "PAID" }),
      booking({ status: "CANCELLED" }),
      booking({ status: "BUMPED" }),
    ];
    for (const b of states) {
      const result = resolveBookingNarrative({ paymentTaken: null, cashCover: null, cancellationDetailsShown: true, cancellationRestoredCreditCents: 0, booking: b, events: [], club: CLUB }, CLUB_FORMAT_TEST);
      expect(result.message).not.toMatch(/contact the booking officer/i);
      expect(result.nextStep).not.toMatch(/contact the booking officer/i);
    }
  });

  // Issue #822 UX review: no booking state should leave a member without
  // page-level guidance. Every BookingStatus must yield a non-empty headline,
  // message, and a concrete next step (including DRAFT / WAITLISTED /
  // WAITLIST_OFFERED, which fall through to the specific fallback narrative).
  it("gives every BookingStatus a non-empty headline, message, and concrete next step", () => {
    const missingGuidance = Object.values(BookingStatus).filter((status) => {
      const result = resolveBookingNarrative({
        paymentTaken: null, cashCover: null,
        cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
        club: CLUB,
        booking: booking({ status }),
        events: [],
      }, CLUB_FORMAT_TEST);
      return (
        !result.headline.trim() ||
        !result.message.trim() ||
        !result.nextStep.trim()
      );
    });

    expect(missingGuidance).toEqual([]);
  });
});

/*
  #3991: `ownerCreditHidden` — the viewer cannot see the booking owner's account
  credit (a linked guest on the booking page). The narrative then names no
  credit; the figures the viewer already sees (what was paid, what was retained)
  stay.
*/
describe("resolveBookingNarrative with the owner's credit hidden (#3991)", () => {
  const cancelledToCredit = (creditedCents: number) => [
    event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 }),
    event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z"),
    event(BookingEventType.CREDITED, "2026-05-06T00:00:00.000Z", { amountCents: creditedCents }),
  ];
  const resolve = (events: NarrativeEvent[], ownerCreditHidden?: boolean, b = booking({ status: "CANCELLED" })) =>
    resolveBookingNarrative({ paymentTaken: b.status === "CANCELLED" ? TAKEN : null, cashCover: b.amountOwed.owedCents <= 0 ? { kind: "covered" } : null, cancellationDetailsShown: true, cancellationRestoredCreditCents: 0, club: CLUB, booking: b, events, ownerCreditHidden }, CLUB_FORMAT_TEST);

  it("CONTROL: a cancellation settled as credit names the credit to the owner", () => {
    const result = resolve(cancelledToCredit(9000));
    expect(result.message).toContain("$90.00 was added to your account credit on 6 May 2026 and $30.00 was retained");
  });

  it("drops the credit clause and keeps what was retained", () => {
    const result = resolve(cancelledToCredit(9000), true);
    expect(result.state).toBe("cancelled_post_payment");
    expect(result.message).not.toMatch(/credit/i);
    expect(result.message).not.toContain("$90.00");
    expect(result.message).toContain("after paying $120.00");
    expect(result.message).toContain("$30.00 was retained");
  });

  it("says nothing was retained when the whole payment went to credit", () => {
    const result = resolve(cancelledToCredit(12000), true);
    expect(result.message).not.toMatch(/credit/i);
    expect(result.message).toContain("nothing was retained");
  });

  it("leaves a card refund's wording alone", () => {
    const refunded = [
      event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 }),
      event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z"),
      event(BookingEventType.REFUNDED, "2026-05-06T00:00:00.000Z", { amountCents: 9000 }),
    ];
    expect(resolve(refunded, true).message).toBe(resolve(refunded).message);
  });

  it("says a credit-covered booking has nothing to pay without naming the credit", () => {
    const covered = booking({ status: "PENDING", amountOwed: { owedCents: -3000, dueCents: 0, appliedCreditCents: 15000 } });
    expect(resolve([], false, covered).message).toMatch(/credit/);
    const hidden = resolve([], true, covered);
    expect(hidden.state).toBe("nothing_to_pay");
    expect(hidden.message).not.toMatch(/credit/i);
  });
});

// ALP-941: a cancelled booking can hold a payment that took money and still
// have no payment event - `BookingEvent` began on 14 June 2026 with no
// backfill, and an organiser-paid joiner's settle records no amount. The
// headline then said "No payment had been taken, so there is nothing to
// refund" beside a Cancellation Outcome showing the refund. `paymentTaken` is
// the one rule's answer (`bookingPaymentTaken`), handed in by both callers.
describe("a cancelled booking with a payment on record and no payment event (ALP-941)", () => {
  const TAKEN = { amountCents: 100, manuallyMarkedPaidAt: null };
  const narrate = (events: NarrativeEvent[], more: { paymentTaken?: NarrativePaymentTaken | null; cancellationDetailsShown?: boolean } = {}) =>
    resolveBookingNarrative({
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events,
      paymentTaken: more.paymentTaken === undefined ? TAKEN : more.paymentTaken, cashCover: null,
      cancellationDetailsShown: more.cancellationDetailsShown ?? true,
      cancellationRestoredCreditCents: 0,
    }, CLUB_FORMAT_TEST);

  it("says a payment was recorded, never that none was taken, when the booking has no events at all", () => {
    const result = narrate([]);

    expect(result.state).toBe("cancelled_post_payment");
    expect(result.headline).toBe("Booking cancelled");
    expect(result.message).toBe(
      "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled. A payment of $1.00 had been recorded for it. The booking's cancellation details show what happened to it.",
    );
    expect(result.message).not.toContain("No payment had been taken");
    expect(result.message).not.toMatch(/nothing to refund/i);
  });

  it("dates the cancellation from its event and names no refund figure, though a refund event exists", () => {
    const result = narrate([
      event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
        snapshot: { refundMethod: "card", refundPercentage: 90, paidAmountCents: 100, settledAmountCents: 90, retainedAmountCents: 10 },
      }),
      event(BookingEventType.REFUNDED, "2026-05-06T00:00:00.000Z", { amountCents: 90 }),
    ]);

    expect(result.message).toBe(
      "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled on 5 May 2026. A payment of $1.00 had been recorded for it. The booking's cancellation details show what happened to it.",
    );
    // The one figure is the payment. What went back, and where, is the
    // Cancellation Outcome's to say: this sentence cannot tell whose refund an
    // event records (#2008, #3340, #3827).
    expect(result.message.match(/\$\d/g)).toHaveLength(1);
    expect(result.message).not.toMatch(/refunded|retained|credit/i);
  });

  it("names no refund when the only refund event is outside the booking's settlement", () => {
    const result = narrate([
      event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z"),
      event(BookingEventType.REFUNDED, "2026-05-03T00:00:00.000Z", {
        amountCents: 5000,
        snapshot: {
          kind: DUPLICATE_CAPTURE_REFUND_EVENT_KIND,
          duplicatePaymentIntentId: "pi_link_dup",
          settledPaymentIntentId: "pi_auto_charge",
          refundedAmountCents: 5000,
        },
      }),
    ]);

    expect(result.message).not.toContain("$50.00");
    expect(result.message).not.toMatch(/refunded/i);
    expect(result.message).toContain("A payment of $1.00 had been recorded for it.");
  });

  it("never says the reader paid, or names their card: an organiser-paid joiner reads it too", () => {
    const { message } = narrate([event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z")]);
    expect(message).not.toMatch(/\byou(r)?\b/i);
    expect(message).not.toMatch(/card/i);
  });

  it("does not point at cancellation details on a page that shows none (the payment link)", () => {
    const result = narrate([event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z")], { cancellationDetailsShown: false });

    expect(result.message).toBe(
      "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled on 5 May 2026. A payment of $1.00 had been recorded for it. Ask the club if you need to know what happened to it.",
    );
    expect(result.message).not.toMatch(/cancellation details/i);
  });

  it("still says no payment had been taken when the rule says none was", () => {
    const result = narrate([event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z")], { paymentTaken: null });

    expect(result.state).toBe("cancelled_pre_payment");
    expect(result.message).toContain("No payment had been taken, so there is nothing to refund.");
  });

  it("keeps the full post-payment story when the payment event exists", () => {
    const result = narrate(
      [
        event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 }),
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z"),
        event(BookingEventType.REFUNDED, "2026-05-06T00:00:00.000Z", { amountCents: 9000 }),
      ],
      { paymentTaken: { amountCents: 12000, manuallyMarkedPaidAt: null } },
    );

    expect(result.message).toContain("after paying $120.00 on 2 May 2026");
    expect(result.message).not.toContain("had been recorded for it");
  });

  // The payment-on-record sentence is the LAST resort before "no payment had
  // been taken". A capacity race has no payment event either, and keeps its
  // own story: what was paid, and where the refund stands.
  it("keeps a capacity race's refund story, though it has no payment event", () => {
    const result = narrate(
      [
        event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
          amountCents: 12000,
          snapshot: { policySummary: "x", refundMethod: "card", cancelledBecause: "capacity_race", refundPercentage: 100, paidAmountCents: 12000, settledAmountCents: 12000, retainedAmountCents: 0 },
        }),
      ],
      { paymentTaken: { amountCents: 12000, manuallyMarkedPaidAt: null } },
    );

    expect(result.message).toContain("$120.00 is on its way to your original payment method.");
    expect(result.message).not.toContain("had been recorded for it");
  });

  describe("a released (bumped) booking", () => {
    const BUMP = event(BookingEventType.BUMPED, "2026-05-04T00:00:00.000Z", { snapshot: { flagged: false } });
    const released = (
      status: "BUMPED" | "CANCELLED",
      events: NarrativeEvent[],
      paymentTaken: NarrativePaymentTaken | null,
      cancellationDetailsShown = true,
    ) => resolveBookingNarrative({ club: CLUB, booking: booking({ status }), events, paymentTaken, cashCover: null, cancellationDetailsShown, cancellationRestoredCreditCents: 0 }, CLUB_FORMAT_TEST);

    it("leaves its wording as it was when no payment was taken", () => {
      const result = released("CANCELLED", [BUMP], null);
      expect(result.state).toBe("bumped");
      expect(result.message).toBe(
        "These dates filled up before your guests were confirmed, so this booking was released on 4 May 2026. No payment was taken.",
      );
    });

    // Released, brought back, paid, then cancelled: the outcome beside this
    // sentence shows "Original payment: $1.00".
    it("never says no payment was taken when one was: it names the payment on record", () => {
      const result = released("CANCELLED", [BUMP, event(BookingEventType.CANCELLED, "2026-05-09T00:00:00.000Z")], TAKEN);
      expect(result.state).toBe("bumped");
      expect(result.message).toBe(
        "These dates filled up before your guests were confirmed, so this booking was released on 4 May 2026. A payment of $1.00 had been recorded for it. The booking's cancellation details show what happened to it.",
      );
      expect(result.message).not.toMatch(/no payment/i);
    });

    it("says the same of a whole-party (flagged) release", () => {
      const flagged = event(BookingEventType.BUMPED, "2026-05-04T00:00:00.000Z", { snapshot: { flagged: true } });
      expect(released("CANCELLED", [flagged], null).message).toMatch(/it was released on 4 May 2026\. No payment was taken\.$/);
      const paid = released("CANCELLED", [flagged], TAKEN).message;
      expect(paid).toMatch(/it was released on 4 May 2026\. A payment of \$1\.00 had been recorded for it\./);
      expect(paid).not.toMatch(/no payment/i);
    });

    it("points at cancellation details only where the page shows them", () => {
      // A BUMPED booking's page has no Cancellation Outcome; nor has the payment link.
      for (const result of [released("BUMPED", [], TAKEN), released("CANCELLED", [BUMP], TAKEN, false)]) {
        expect(result.state).toBe("bumped");
        expect(result.message).toContain("A payment of $1.00 had been recorded for it. Ask the club if you need to know what happened to it.");
        expect(result.message).not.toContain("cancellation details");
      }
    });
  });

  it("leaves a declined request as it was", () => {
    const declined = resolveBookingNarrative({
      club: CLUB,
      booking: booking({ status: "CANCELLED", adminReviewStatus: "REJECTED" }),
      events: [],
      paymentTaken: TAKEN, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
    }, CLUB_FORMAT_TEST);
    expect(declined.state).toBe("declined");
  });
});

describe("a confirmed booking with a payment on record and no payment event that names an amount (ALP-941)", () => {
  const confirmed = (
    status: "PAID" | "COMPLETED",
    events: NarrativeEvent[],
    paymentTaken: NarrativePaymentTaken | null,
    additionalCollectionPending = false,
  ) => resolveBookingNarrative({
    club: CLUB,
    booking: booking({ status }),
    events,
    paymentTaken, cashCover: { kind: "covered" },
    cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
    additionalCollectionPending,
  }, CLUB_FORMAT_TEST);

  it.each(["PAID", "COMPLETED"] as const)("a %s booking paid before events were stored names the payment, never 'No payment was required'", (status) => {
    const result = confirmed(status, [], { amountCents: 12000, manuallyMarkedPaidAt: null });
    expect(result.state).toBe("paid");
    expect(result.headline).toBe("Booking confirmed");
    expect(result.message).toBe(
      "Thanks Sam, your stay from 1 Aug 2026 to 3 Aug 2026 is confirmed. A payment of $120.00 is recorded for it.",
    );
  });

  it("a joiner the organiser paid for is never told they paid, nor that nothing was required", () => {
    // The joiner's settle records a payment event with no amount.
    const result = confirmed("PAID", [event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z")], { amountCents: 4500, manuallyMarkedPaidAt: null });
    expect(result.message).toBe(
      "Thanks Sam, your stay from 1 Aug 2026 to 3 Aug 2026 is confirmed. A payment of $45.00 is recorded for it.",
    );
    expect(result.message).not.toMatch(/you paid|your payment|your card/i);
  });

  it("still says no payment was required when the rule says none was taken", () => {
    const free = event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 0 });
    expect(confirmed("PAID", [free], null).message).toBe(
      "Thanks Sam, your stay from 1 Aug 2026 to 3 Aug 2026 is confirmed. No payment was required.",
    );
  });

  it("names the payment on record beside a pending additional payment too", () => {
    expect(confirmed("PAID", [], null, true).message).toBe("Thanks Sam, your stay from 1 Aug 2026 to 3 Aug 2026 is confirmed.");
    expect(confirmed("PAID", [], { amountCents: 12000, manuallyMarkedPaidAt: null }, true).message).toBe(
      "Thanks Sam, your stay from 1 Aug 2026 to 3 Aug 2026 is confirmed. A payment of $120.00 is recorded for it.",
    );
  });

  it("keeps the payment event's own story when one names an amount", () => {
    const paid = event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 });
    const result = confirmed("PAID", [paid], { amountCents: 12000, manuallyMarkedPaidAt: null });
    expect(result.headline).toBe("Payment received");
    expect(result.message).toBe(
      "Thanks Sam, we've received your payment of $120.00 on 2 May 2026. Your stay from 1 Aug 2026 to 3 Aug 2026 is confirmed.",
    );
  });

  it("writes the paid headline and its next step in plain sentences, with no dash", () => {
    const paid = event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 12000 });
    const stories = [confirmed("PAID", [paid], { amountCents: 12000, manuallyMarkedPaidAt: null }), confirmed("PAID", [], { amountCents: 12000, manuallyMarkedPaidAt: null }), confirmed("PAID", [], null)];
    for (const story of stories) {
      expect(story.nextStep).toBe(
        "Nothing more to do. We'll see you at the lodge. You can view the full booking details any time from your bookings page.",
      );
      expect(`${story.headline} ${story.message} ${story.nextStep}`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe("paymentEventTime: when the payment was taken, by the paid fact the headline opens with (ALP-941)", () => {
  const CAPACITY_RACE_CANCEL = event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z", {
    amountCents: 12000,
    snapshot: { policySummary: "x", refundMethod: "card", cancelledBecause: "capacity_race", refundPercentage: 100, paidAmountCents: 12000, settledAmountCents: 12000, retainedAmountCents: 0 },
  });

  it("does not date a later cash payment by a zero-dollar confirmation", () => {
    const free = event(BookingEventType.NON_MEMBER_CONFIRMED, "2026-05-01T00:00:00.000Z", { amountCents: 0 });
    expect(paymentEventTime([free], TAKEN)).toBeNull();
    expect(paymentEventTime([free, CAPACITY_RACE_CANCEL], TAKEN)).toEqual(CAPACITY_RACE_CANCEL.occurredAt);
  });

  it("uses a positive payment event, then an amountless settlement, else unknown", () => {
    const bare = event(BookingEventType.MEMBER_PAID, "2026-05-01T00:00:00.000Z");
    const amount = event(BookingEventType.NON_MEMBER_CONFIRMED, "2026-05-02T00:00:00.000Z", { amountCents: 12000 });
    expect(paymentEventTime([bare, amount], TAKEN)).toEqual(amount.occurredAt);
    // An organiser-paid joiner's settle names no amount; its time is still real.
    expect(paymentEventTime([bare], TAKEN)).toEqual(bare.occurredAt);
    expect(paymentEventTime([event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z")], TAKEN)).toBeNull();
    expect(paymentEventTime([], TAKEN)).toBeNull();
  });

  // #4125: that settle records no MEMBER_PAID; the payment completed as the
  // booking was cancelled, and the headline dates it so. The timeline's row
  // must name the same day, not "date unknown".
  it("is a capacity race's cancellation, the day its headline says the payment was made", () => {
    expect(paymentEventTime([CAPACITY_RACE_CANCEL], TAKEN)).toEqual(CAPACITY_RACE_CANCEL.occurredAt);

    const headline = resolveBookingNarrative({
      club: CLUB,
      booking: booking({ status: "CANCELLED" }),
      events: [CAPACITY_RACE_CANCEL],
      paymentTaken: { amountCents: 12000, manuallyMarkedPaidAt: null }, cashCover: null,
      cancellationDetailsShown: true, cancellationRestoredCreditCents: 0,
    }, CLUB_FORMAT_TEST);
    expect(headline.message).toContain("after you paid $120.00 on 5 May 2026");
  });
});

// ALP-1001: a cancelled booking that took no payment but had account credit
// applied. "Nothing to refund" is untrue when the credit came back, in part,
// or was kept; the headline says which in the badge's own words
// (`noPaymentCancellationWording`). A viewer kept from the owner's credit
// reads the plain sentence whatever the credit did (#3991).
describe("a cancelled booking paid with account credit and no payment (ALP-1001)", () => {
  const narrate = (appliedCreditCents: number, restoredCents: number, ownerCreditHidden = false) =>
    resolveBookingNarrative({
      club: CLUB,
      booking: booking({ status: "CANCELLED", amountOwed: { owedCents: 12000 - appliedCreditCents, dueCents: 12000 - appliedCreditCents, appliedCreditCents } }),
      events: [event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z")],
      ownerCreditHidden,
      paymentTaken: null, cashCover: null,
      cancellationDetailsShown: true,
      cancellationRestoredCreditCents: restoredCents,
    }, CLUB_FORMAT_TEST);
  const OPENING = "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled on 5 May 2026.";
  const NOTHING = `${OPENING} No payment had been taken, so there is nothing to refund.`;

  it.each([
    [12000, 12000, "The account credit used for it was returned to the member's account."],
    [12000, 5000, "Part of the account credit used for it was returned to the member's account; the rest was not."],
    [12000, 0, "The account credit used for it was not returned to the member's account."],
  ])("MUTATION: %i applied and %i restored says what became of the credit", (applied, restored, says) => {
    const result = narrate(applied, restored);
    expect(result.state).toBe("cancelled_pre_payment");
    expect(result.message).toBe(`${OPENING} No original payment was captured for this booking. ${says}`);
    expect(result.message).not.toMatch(/nothing to refund/);
  });

  it("CONTROL: with no credit applied, there is nothing to refund", () => {
    expect(narrate(0, 0).message).toBe(NOTHING);
  });

  it("a viewer kept from the owner's credit reads the plain sentence whatever the credit did", () => {
    for (const [applied, restored] of [[12000, 12000], [12000, 5000], [12000, 0], [0, 0]]) {
      expect(narrate(applied, restored, true).message).toBe(NOTHING);
    }
  });
});

// ALP-948. A stored payment event dates a payment and names its amount; it does
// not prove the payment stands. The rule's answer (`paymentTaken`) decides
// whether any is told, and a hand-recorded payment's reversal retires every
// payment event before it. The page-level cases, each against the Cancellation
// Outcome, are in `booking-cancelled-payment-on-record.test.tsx`.
describe("a stored payment event is told only while the payment stands (ALP-948)", () => {
  const HAND_PAID = event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z", { amountCents: 100, reason: "manual_mark_paid" });
  const REVERSED = event(BookingEventType.CANCELLED, "2026-05-03T00:00:00.000Z", {
    amountCents: 100, snapshot: { kind: MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND },
  });
  const CARD_PAID = event(BookingEventType.MEMBER_PAID, "2026-05-04T00:00:00.000Z", { amountCents: 12000 });
  const CANCEL = event(BookingEventType.CANCELLED, "2026-05-05T00:00:00.000Z");
  const narrate = (status: string, events: NarrativeEvent[], paymentTaken: ResolveBookingNarrativeInput["paymentTaken"]) =>
    resolveBookingNarrative({
      club: CLUB, booking: booking({ status }), events, paymentTaken,
      cashCover: status === "CANCELLED" ? null : { kind: "covered" },
      cancellationDetailsShown: false, cancellationRestoredCreditCents: 0,
    }, CLUB_FORMAT_TEST);

  it.each([
    ["with the reversal's marker", [HAND_PAID, REVERSED, CANCEL]],
    ["with the marker lost", [HAND_PAID, CANCEL]],
  ])("MUTATION: reversed, then cancelled unpaid, %s: no payment had been taken", (_case, events) => {
    const result = narrate("CANCELLED", events, null);
    expect(result.state).toBe("cancelled_pre_payment");
    expect(result.message).toBe(
      "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled on 5 May 2026. No payment had been taken, so there is nothing to refund.",
    );
  });

  it.each([
    ["with the reversal's marker", [HAND_PAID, REVERSED]],
    ["with the marker lost", [HAND_PAID]],
  ])("MUTATION: reversed, then covered by account credit, %s: a live booking is never thanked for the payment", (_case, events) => {
    const free = event(BookingEventType.MEMBER_PAID, "2026-05-04T00:00:00.000Z", { amountCents: 0 });
    expect(narrate("PAID", [...events, free], null).message).toBe(
      "Thanks Sam, your stay from 1 Aug 2026 to 3 Aug 2026 is confirmed. No payment was required.",
    );
  });

  it("MUTATION: reversed, then paid by card, quotes the card payment on a live and a cancelled booking", () => {
    expect(narrate("PAID", [HAND_PAID, REVERSED, CARD_PAID], TAKEN).message).toContain("your payment of $120.00 on 4 May 2026");
    expect(narrate("CANCELLED", [HAND_PAID, REVERSED, CARD_PAID, CANCEL], TAKEN).message).toContain("after paying $120.00 on 4 May 2026");
    expect(paymentEventTime([HAND_PAID, REVERSED, CARD_PAID, CANCEL], TAKEN)).toEqual(CARD_PAID.occurredAt);
  });

  it("MUTATION: reversed, then paid with no event stored, tells the payment on record and no reversed amount or date", () => {
    const { message } = narrate("CANCELLED", [HAND_PAID, REVERSED, CANCEL], TAKEN);
    expect(message).toContain("A payment of $120.00 had been recorded for it.");
    expect(message).not.toContain("$1.00");
    expect(paymentEventTime([HAND_PAID, REVERSED, CANCEL], TAKEN)).toBeNull();
  });

  it("only the latest reversal counts, and only the payments before it are retired", () => {
    const again = event(BookingEventType.CANCELLED, "2026-05-04T06:00:00.000Z", { snapshot: { kind: MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND } });
    const third = event(BookingEventType.MEMBER_PAID, "2026-05-04T12:00:00.000Z", { amountCents: 9000 });
    expect(paymentEventTime([HAND_PAID, REVERSED, CARD_PAID, again, third], TAKEN)).toEqual(third.occurredAt);
  });

  it("MUTATION: a payment event with no amount is retired by a reversal too, so it dates nothing", () => {
    const noAmount = event(BookingEventType.MEMBER_PAID, "2026-05-02T00:00:00.000Z");
    expect(paymentEventTime([noAmount], TAKEN)).toEqual(noAmount.occurredAt);
    expect(paymentEventTime([noAmount, REVERSED], TAKEN)).toBeNull();
  });

  // Only the reversal clears `Payment.manuallyMarkedPaidAt`, and the officer
  // settle refuses a payment that carries it. So the column says what a lost
  // marker cannot: with it null every hand-recorded event was reversed, and with
  // it set only the last one stands. `BY_HAND` is a payment that carries it.
  const BY_HAND = { ...TAKEN, manuallyMarkedPaidAt: new Date("2026-05-02T00:00:00.000Z") };
  const IMPORTED = { ...HAND_PAID, reason: "booking_import" };

  it.each([
    ["recorded by an officer", HAND_PAID],
    ["recorded by a paid import", IMPORTED],
  ])("MUTATION: a payment %s, reversed with the marker lost, then paid by card: only the card payment is told", (_case, handPaid) => {
    expect(narrate("PAID", [handPaid, CARD_PAID], TAKEN).message).toContain("your payment of $120.00 on 4 May 2026");
    expect(narrate("CANCELLED", [handPaid, CARD_PAID, CANCEL], TAKEN).message).toContain("after paying $120.00 on 4 May 2026");
    expect(paymentEventTime([handPaid, CARD_PAID, CANCEL], TAKEN)).toEqual(CARD_PAID.occurredAt);
  });

  it("MUTATION: reversed with the marker lost, then paid with no event stored, tells the payment on record and dates nothing", () => {
    const { message } = narrate("CANCELLED", [HAND_PAID, CANCEL], { ...TAKEN, manuallyMarkedPaidAt: null });
    expect(message).toContain("A payment of $120.00 had been recorded for it.");
    expect(message).not.toContain("$1.00");
    expect(paymentEventTime([HAND_PAID, CANCEL], { ...TAKEN, manuallyMarkedPaidAt: null })).toBeNull();
  });

  it.each([
    ["recorded by an officer", HAND_PAID],
    ["recorded by a paid import", IMPORTED],
  ])("CONTROL: a payment %s that still carries its stamp is told", (_case, handPaid) => {
    expect(narrate("PAID", [handPaid], BY_HAND).message).toContain("your payment of $1.00 on 2 May 2026");
    expect(narrate("CANCELLED", [handPaid, CANCEL], BY_HAND).message).toContain("after paying $1.00 on 2 May 2026");
    expect(paymentEventTime([handPaid, CANCEL], BY_HAND)).toEqual(handPaid.occurredAt);
  });

  it.each([
    ["recorded by an officer", HAND_PAID],
    ["recorded by a paid import", IMPORTED],
  ])("MUTATION: a payment %s, reversed with the marker lost, then recorded by hand or settled by a deposit: only the second is told", (_case, first) => {
    for (const reason of ["manual_mark_paid", "deposit_settle"]) {
      const second = event(BookingEventType.MEMBER_PAID, "2026-05-04T00:00:00.000Z", { amountCents: 9000, reason });
      expect(narrate("PAID", [first, second], BY_HAND).message, reason).toContain("your payment of $90.00 on 4 May 2026");
      expect(paymentEventTime([first, second, CANCEL], BY_HAND), reason).toEqual(second.occurredAt);
    }
  });

  it("MUTATION: requires the stamp: a caller cannot leave it out and lose a hand-recorded payment's amount and date", () => {
    // @ts-expect-error `manuallyMarkedPaidAt` is required (`tsc -p tsconfig.test.json` holds this).
    const without: NonNullable<ResolveBookingNarrativeInput["paymentTaken"]> = { amountCents: 12000 };
    // What leaving it out would cost: a genuine $120.00 reads only as a payment on record.
    const paid = { ...HAND_PAID, amountCents: 12000 };
    expect(narrate("PAID", [paid], without).message).toContain("A payment of $120.00 is recorded for it.");
    expect(narrate("PAID", [paid], narrativePaymentTaken(TAKEN, BY_HAND)).message).toContain("your payment of $120.00 on 2 May 2026");
    expect(narrativePaymentTaken(null, BY_HAND)).toBeNull();
    expect(narrativePaymentTaken(TAKEN, { manuallyMarkedPaidAt: null })).toEqual(TAKEN);
  });

  it("CONTROL: another settlement marker retires no payment: those record a second payment or a check, not a reversal", () => {
    for (const { kind } of SETTLEMENT_MARKERS.filter((marker) => marker.kind !== MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND)) {
      const marker = event(BookingEventType.CANCELLED, "2026-05-04T06:00:00.000Z", { snapshot: { kind } });
      expect(narrate("CANCELLED", [CARD_PAID, marker, CANCEL], TAKEN).message, kind).toContain("after paying $120.00 on 4 May 2026");
    }
  });
});

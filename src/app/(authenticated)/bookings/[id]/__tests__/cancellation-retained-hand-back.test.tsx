// #3811 (owner review: a cancelled booking counts only money the club kept; the
// owner's decision on #3372, 3 Oct 2026: an open hand-back refund is subtracted
// straight away). The booking detail's "Non-refundable amount retained" line is
// that booking's cash part of Net Collected (`getNetCollectedCashParts`), so it
// can never read higher than what Net Collected counts for the same booking.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BookingCancellationOutcome } from "@/app/(authenticated)/bookings/[id]/_components/booking-cancellation-outcome";
import { resolveBookingDetailPayment } from "@/app/(authenticated)/bookings/[id]/_lib/booking-detail-payment";
import type { BookingDetailRecord } from "@/app/(authenticated)/bookings/[id]/_lib/load-booking-detail";
import { bindClubFormat } from "@/lib/club-format-bound";
import { summarizeCollectedCash } from "@/lib/payment-net-collected";
import type { MemberAppealOutcome } from "@/lib/refund-request-card-refund-copy";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

const money = bindClubFormat(CLUB_FORMAT_TEST);

const handBack = (status: string, amountCents: number) => ({
  status,
  kind: "CANCELLED_BOOKING_HAND_BACK",
  amountCents,
  partPaymentReviewPaymentId: null,
  occurrenceKey: null,
  reason: "Cancellation refund owed by hand", // #4848
});

// A cancelled booking marked paid by hand for $100.00 (Internet Banking, one
// captured ledger row), $10.00 of it already refunded, whose $60.00 hand-back
// refund is still an OPEN officer task.
function cancelledMarkedPaid(
  manualRefundTasks: ReturnType<typeof handBack>[],
  payment: Partial<{ status: string; refundedAmountCents: number; _count: { transactions: number } }> = {},
) {
  return {
    id: "b-cancelled",
    status: "CANCELLED",
    deletedAt: null,
    finalPriceCents: 10_000,
    organiserSettled: false,
    parentBookingId: null,
    parentBooking: null,
    refundRequests: [],
    creditsApplied: [],
    creditsFromCancellation: [],
    manualRefundTasks,
    payment: {
      status: "PARTIALLY_REFUNDED",
      source: "INTERNET_BANKING",
      amountCents: 10_000,
      refundedAmountCents: 1_000,
      creditAppliedCents: 0,
      changeFeeCents: 0,
      _count: { transactions: 1 },
      recoveryOperations: [],
      refunds: [],
      dashboardRefundAnswers: [],
      ...payment,
    },
  };
}

// #3991: `canSeeOwnerCredit` is the viewer module's one answer to who sees the
// owner's money beyond its price (`booking-detail-viewer.ts`).
const OFFICER = { canManageBooking: true, isBookingOwner: false, nonOwnerAdminViewer: true, canSeeOwnerCredit: true };
const OWNER = { canManageBooking: true, isBookingOwner: true, nonOwnerAdminViewer: false, canSeeOwnerCredit: true };
// A guest on the booking viewing it read-only (`isLinkedGuestViewer`).
const LINKED_GUEST = { canManageBooking: false, isBookingOwner: false, nonOwnerAdminViewer: false, canSeeOwnerCredit: false };

function project(booking: ReturnType<typeof cancelledMarkedPaid>, viewer = OFFICER) {
  return resolveBookingDetailPayment({
    booking: booking as unknown as BookingDetailRecord,
    modules: { xeroIntegration: false, internetBankingPayments: false } as never,
    viewer: viewer as never,
    access: { isDeleted: false } as never,
    party: { hasProvisionalChildren: false, isProvisionalChild: false, isFlaggedProvisional: false } as never,
    // #3991: the page's one read of what is owed. No credit or fee is applied
    // to these bookings, so it is the price; the retained line does not read it.
    amountOwed: { owedCents: booking.finalPriceCents, dueCents: booking.finalPriceCents, appliedCreditCents: 0 },
    narrativeState: "cancelled_post_payment",
  });
}

describe("the cancellation outcome's retained line (#3811)", () => {
  it("is paid less refunded less an open hand-back, and never above Net Collected", () => {
    const booking = cancelledMarkedPaid([handBack("OPEN", 6_000)]);
    const payment = project(booking);

    // 100 - 10 - 60 = 30.
    expect(payment.retainedAfterCancellationCents).toBe(3_000);
    expect(payment.handBackOwedAfterCancellationCents).toBe(6_000);
    expect(
      summarizeCollectedCash([{ ...booking.payment, booking }]).netCollectedCents,
    ).toBe(payment.retainedAfterCancellationCents);

    const html = renderToStaticMarkup(
      <BookingCancellationOutcome
        booking={booking as unknown as BookingDetailRecord}
        money={money}
        payment={payment}
        history={{ latestAppealOutcome: null }}
      />,
    );
    expect(html).toContain("Non-refundable amount retained:");
    expect(html).toContain("$30.00");
    expect(html).toContain("(after $60.00 still being paid back by hand)");
  });

  it("holds steady through completion: the refund lands in refundedAmountCents and the note goes", () => {
    // Completing the task raises `refundedAmountCents` by what was handed back
    // (`manual-refund-task-resolution.ts`): $10.00 + $60.00 = $70.00.
    const booking = cancelledMarkedPaid([handBack("COMPLETED", 6_000)], {
      refundedAmountCents: 7_000,
    });
    const payment = project(booking);

    expect(payment.retainedAfterCancellationCents).toBe(3_000);
    expect(payment.handBackOwedAfterCancellationCents).toBe(0);
    const html = renderToStaticMarkup(
      <BookingCancellationOutcome
        booking={booking as unknown as BookingDetailRecord}
        money={money}
        payment={payment}
        history={{ latestAppealOutcome: null }}
      />,
    );
    expect(html).toContain("$30.00");
    expect(html).not.toContain("still being paid back by hand");
  });

  it("shows the hand-back note to the booker and officers, never to a linked guest", () => {
    const booking = cancelledMarkedPaid([handBack("OPEN", 6_000)]);
    const render = (viewer: typeof OFFICER) =>
      renderToStaticMarkup(
        <BookingCancellationOutcome
          booking={booking as unknown as BookingDetailRecord}
          money={money}
          payment={project(booking, viewer)}
          history={{ latestAppealOutcome: null }}
        />,
      );
    expect(render(OWNER)).toContain("(after $60.00 still being paid back by hand)");
    expect(render(OFFICER)).toContain("(after $60.00 still being paid back by hand)");
    const guest = render(LINKED_GUEST);
    expect(guest).not.toContain("still being paid back by hand");
    // The figure itself is the same for everyone.
    expect(project(booking, LINKED_GUEST).retainedAfterCancellationCents).toBe(3_000);
  });

  it("MUTATION (ALP-1230): a refund on hold is the owner's to the owner, and the member's or the organisation's to an officer", () => {
    const held = (memberId: string | null) => ({ ...cancelledMarkedPaid([]), memberId, organisation: memberId ? null : { id: "org-1", name: "Hill School", email: "hill@example.invalid" }, refundRequests: [{ id: "held_b-cancelled_1", status: "PENDING", requestedAmountCents: 3_000, approvedAmountCents: null }] }) as unknown as ReturnType<typeof cancelledMarkedPaid>;
    const render = (booking: ReturnType<typeof held>, viewer: typeof OFFICER) =>
      renderToStaticMarkup(<BookingCancellationOutcome booking={booking as unknown as BookingDetailRecord} money={money} payment={project(booking, viewer)} history={{ latestAppealOutcome: null }} />);
    // `refundWhose` is the viewer module's one answer to whose refund this is, and the page always passes it.
    const whose = (viewer: typeof OFFICER, refundWhose: string) => ({ ...viewer, refundWhose });
    expect(render(held("member-1"), whose(OWNER, "your"))).toContain("already been refunded to you. The club will let you know.");
    expect(render(held("member-1"), whose(OFFICER, "the member's"))).toContain("already been refunded to the member. The club will let the member know.");
    expect(render(held(null), whose(OFFICER, "the organisation's"))).toContain("already been refunded to the organisation.");
  });

  // ALP-1239: a linked guest reads this card, so what it is handed names neither person's words.
  it("is handed the latest appeal without its reason or note", () => {
    const appeal = { id: "rr-1", status: "APPROVED", requestedAmountCents: 9_000, approvedAmountCents: 6_000 };
    const booking = { ...cancelledMarkedPaid([]), refundRequests: [{ ...appeal, reason: "OWNER REASON", adminNotes: "OFFICER NOTE" }] };
    expect(project(booking as unknown as ReturnType<typeof cancelledMarkedPaid>, LINKED_GUEST).latestRefundAppeal).toEqual(appeal);
  });

  // ALP-1192 (`INV-PAY-118`): the approved amount stays as approved, and what is owed, closed or declined of it is said
  // after it, in the appeal list's words.
  describe("what has become of the latest appeal", () => {
    const booking = { ...cancelledMarkedPaid([]), refundRequests: [{ id: "rr-1", status: "APPROVED", requestedAmountCents: null, approvedAmountCents: 20_000 }] };
    const linesFor = (outcome: Partial<MemberAppealOutcome> | null, viewer: typeof OFFICER = OWNER) => {
      const html = renderToStaticMarkup(
        <BookingCancellationOutcome
          booking={booking as unknown as BookingDetailRecord}
          money={money}
          payment={project(booking as unknown as ReturnType<typeof cancelledMarkedPaid>, viewer)}
          history={{
            latestAppealOutcome: outcome && { refundedAmountCents: 0, unverifiedAmountCents: 0, cardPendingAmountCents: 0, cardUntrackedAmountCents: 0, bankOrCashOwedAmountCents: 0, closedUnpaidAmountCents: 0, declinedAmountCents: 0, ...outcome },
          }}
        />,
      );
      return [...html.slice(html.indexOf("Latest refund appeal:")).matchAll(/<(?:span class="ml-2|p )[^>]*>([^<]*)<\/(?:span|p)>/g)].map((match) => match[1]);
    };
    const OWED = "$80.00 is still to be refunded by bank transfer or in cash.";
    const CLOSED = "$80.00 is not being paid under this appeal: the club checked this refund and closed it.";
    const DECLINED = "$80.00 was not refunded because the person it was owed to declined it.";

    it.each([
      ["read as refunded", { refundedAmountCents: 20_000 }, []],
      ["no record", { refundedAmountCents: 0, unverifiedAmountCents: 20_000 }, ["$200.00 of the approved amount has no refund recorded against this appeal. A refund made another way does not show here."]],
      ["failed later", { refundedAmountCents: 0, cardPendingAmountCents: 20_000 }, ["$200.00 of the card refund has not been confirmed as made yet."]],
      ["part owed", { refundedAmountCents: 12_000, bankOrCashOwedAmountCents: 8_000 }, [OWED]],
      ["part raised in error", { refundedAmountCents: 12_000, closedUnpaidAmountCents: 8_000 }, [CLOSED]],
      ["part declined", { refundedAmountCents: 12_000, declinedAmountCents: 8_000 }, [DECLINED]],
    ])("%s, to the booker and officers", (_state, outcome, lines) => {
      const expected = ["Approved $200.00", `Refunded ${money.cents(outcome.refundedAmountCents)}`, ...lines];
      expect(linesFor(outcome)).toEqual(expected);
      expect(linesFor(outcome, OFFICER)).toEqual(expected);
    });

    // #3991: money still being handed back is the owner's, as the hand-back note above. What was closed or declined is not.
    // MUTATION: moving either of those lines behind the owner-only check fails here.
    it("a linked guest is not told what is still owed, but is told what was closed or declined", () => {
      expect(linesFor({ refundedAmountCents: 12_000, bankOrCashOwedAmountCents: 8_000 }, LINKED_GUEST)).toEqual(["Approved $200.00"]);
      expect(linesFor({ refundedAmountCents: 12_000, closedUnpaidAmountCents: 8_000 }, LINKED_GUEST)).toEqual(["Approved $200.00", CLOSED]);
      expect(linesFor({ refundedAmountCents: 12_000, declinedAmountCents: 8_000 }, LINKED_GUEST)).toEqual(["Approved $200.00", DECLINED]);
    });

    it("CONTROL: with no outcome read, only what was approved", () => {
      expect(linesFor(null)).toEqual(["Approved $200.00"]);
    });
  });

  // #3991: the cancellation's account-credit lines are the owner's money — the
  // same booker-and-officers audience as the hand-back note above.
  it("shows the account-credit lines to the booker and officers, never to a linked guest", () => {
    const booking = {
      ...cancelledMarkedPaid([]),
      creditsFromCancellation: [
        {
          type: "CANCELLATION_REFUND",
          amountCents: 2_000,
          description: "Cancellation refund for booking b-cancelled",
          restoredFromBookingId: null,
        },
        {
          type: "CANCELLATION_REFUND",
          amountCents: 1_500,
          description: "Restored credit",
          restoredFromBookingId: "b-cancelled",
        },
      ],
    };
    const render = (viewer: typeof OFFICER) =>
      renderToStaticMarkup(
        <BookingCancellationOutcome
          booking={booking as unknown as BookingDetailRecord}
          money={money}
          payment={project(booking as unknown as ReturnType<typeof cancelledMarkedPaid>, viewer)}
          history={{ latestAppealOutcome: null }}
        />,
      );
    for (const viewer of [OWNER, OFFICER]) {
      const html = render(viewer);
      expect(html).toContain("Held as account credit:");
      expect(html).toContain("$20.00");
      expect(html).toContain("Previously applied credit restored");
      expect(html).toContain("$15.00");
    }
    const guest = render(LINKED_GUEST);
    expect(guest).not.toContain("Held as account credit:");
    expect(guest).not.toContain("Previously applied credit restored");
    expect(guest).not.toContain("$20.00");
    expect(guest).not.toContain("$15.00");
    // #3991: nor the "Credit Issued" badge or its sentence. ALP-1016: a
    // non-card payment's refund line reads "Refund or credit" to every viewer,
    // whatever credit the owner holds, so it says nothing of theirs.
    expect(guest).toContain("Refund or credit:</span> $0.00");
    expect(guest.replaceAll("Refund or credit:", "")).not.toMatch(/credit/i);
    expect(render(OWNER)).toMatch(/Credit/);
    // What they could already see stays: the original payment and its outcome.
    expect(guest).toContain("Original payment:");
    expect(guest).toContain("$100.00");
    expect(guest).toContain("Non-refundable amount retained:");
  });

  it("does not show a never-paid payment folded to PARTIALLY_REFUNDED as an original payment", () => {
    // An Internet Banking payment never paid: a Xero credit note folded into
    // its mirror marks it PARTIALLY_REFUNDED, but no captured ledger row exists.
    const booking = cancelledMarkedPaid([], { _count: { transactions: 0 } });
    const payment = project(booking);

    expect(payment.originalPaymentCaptured).toBe(false);
    expect(payment.retainedAfterCancellationCents).toBe(0);
    const html = renderToStaticMarkup(
      <BookingCancellationOutcome
        booking={booking as unknown as BookingDetailRecord}
        money={money}
        payment={payment}
        history={{ latestAppealOutcome: null }}
      />,
    );
    expect(html).toContain("No original payment captured");
    expect(html).not.toContain("$100.00");
    expect(html).not.toContain("Non-refundable amount retained:");

    // With its captured ledger row it is a real payment again.
    expect(project(cancelledMarkedPaid([])).originalPaymentCaptured).toBe(true);
  });
});

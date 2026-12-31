/**
 * What a member is told of a refund on hold (ALP-1230, `INV-PAY-195`): one
 * sentence on every surface, the club's answer once given, and never "retained",
 * "no refund" or an appeal the member did not make.
 */
import { BookingEventType } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { heldRefundNote, reasonWithHeldCheck } from "@/lib/bank-refund-held-note";
import { beforeSecondRefundQuestion, FIND_OUT_HOW_PAID, MARK_PAID_FIRST, NOT_BY_BANK_TRANSFER, SECOND_REFUND_QUESTION } from "@/lib/refunds-on-record-words";
import { bookingCancelledRefundSentence, type HeldRefundAnswered, heldRefundSentence } from "@/lib/booking-modified-email-copy";
import { resolveBookingNarrative, type NarrativeEvent } from "@/lib/booking-narrative";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { bookingCancelledTemplate } from "@/lib/email-templates/booking";
import { heldRefundSummary, latestRefundAppealSummary } from "@/lib/refund-appeal-summary";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const ON_HOLD = "$200.00 is on hold while the club checks whether it has already been refunded to you. The club will let you know.";

it("is the owner-approved sentence", () => expect(heldRefundSentence("$200.00")).toBe(ON_HOLD));

describe("the cancelled email", () => {
  it("MUTATION: says it alone where nothing was paid, never that no refund applied", () => {
    expect(bookingCancelledRefundSentence(0, "$0.00", "credit", undefined, "$200.00")).toBe(ON_HOLD);
    expect(bookingCancelledRefundSentence(0, "$0.00", "credit")).toContain("No refund was applicable");
  });

  it("MUTATION: says it beside what was paid, and never in the box of a refund made in full", () => {
    expect(bookingCancelledRefundSentence(10_000, "$100.00", "credit", undefined, "$200.00")).toBe(`A credit of $100.00 has been added to your account for future bookings. ${ON_HOLD}`);
    const email = (heldCents: number) => bookingCancelledTemplate("Sam", new Date("2026-08-01T00:00:00.000Z"), new Date("2026-08-03T00:00:00.000Z"), 10_000, CLUB_FORMAT_TEST, "credit", 0, "cancellation-policy", 10_000, { bankCents: 0, checkCents: 0 }, "", heldCents);
    expect(email(20_000)).toContain(ON_HOLD);
    expect(email(0)).not.toContain("on hold");
  });
});

describe("the booking page", () => {
  const event = (type: BookingEventType, day: string, extra: Partial<NarrativeEvent>): NarrativeEvent => ({ type, occurredAt: new Date(`2026-05-${day}T00:00:00.000Z`), amountCents: null, reason: null, snapshot: null, ...extra });
  const told = ({ settled = 0, retained = 20_000, answer, guest = false }: { settled?: number; retained?: number; answer?: "waiting" | HeldRefundAnswered; guest?: boolean } = {}) =>
    resolveBookingNarrative({
      club: bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST),
      cashCover: null,
      paymentTaken: { amountCents: 40_000, manuallyMarkedPaidAt: null },
      cancellationDetailsShown: false,
      cancellationRestoredCreditCents: 0,
      cardShortfallStatuses: { heldRefund: answer },
      ownerCreditHidden: guest,
      booking: { status: "CANCELLED", finalPriceCents: 20_000, amountOwed: { owedCents: 0, dueCents: 0, appliedCreditCents: 0 }, checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z"), firstName: "Sam", adminReviewStatus: null, adminReviewNotes: null, adminReviewReason: null },
      events: [
        event(BookingEventType.MEMBER_PAID, "02", { amountCents: 40_000 }),
        event(BookingEventType.CANCELLED, "05", { amountCents: 20_000, snapshot: { policySummary: "x", refundMethod: "credit", refundPercentage: 100, paidAmountCents: 20_000, settledAmountCents: settled, retainedAmountCents: retained, heldRefund: { refundRequestId: "held_b_1", cents: 20_000, notRetainedCents: 20_000 } } as never }),
        ...(settled ? [event(BookingEventType.CREDITED, "05", { amountCents: settled })] : []),
      ],
    }, CLUB_FORMAT_TEST).message;

  it("MUTATION: says it is on hold, not retained", () => {
    const message = told();
    expect(message).toContain(ON_HOLD);
    expect(message).not.toMatch(/retained|no refund|policy/);
  });

  it("still says what the policy kept and what was paid beside it", () => {
    expect(told({ settled: 5_000, retained: 25_000 })).toMatch(/\$50\.00 was added to your account credit on .* and \$50\.00 was retained\. \$200\.00 is on hold/);
  });

  it("MUTATION: says the answer once there is one, and what became of a refund still owed", () => {
    expect(told({ answer: "still_owed" })).toContain("The club has checked, and $200.00 is still owed to you. The club will refund $200.00 to you by bank transfer.");
    expect(told({ answer: "already_refunded" })).toContain("The club has checked, and the $200.00 that was on hold had already been refunded to you");
    expect(told({ answer: "paid" })).toContain("The club checked the $200.00 that was on hold, and it has been refunded to you.");
    expect(told({ answer: "declined" })).toContain("You declined it, so the club has kept it.");
    expect(told({ answer: "closed" })).toContain("closed it, so nothing more is being refunded.");
    for (const answer of ["paid", "declined", "closed"] as const) expect(told({ answer })).not.toMatch(/still owed to you\. The club will/);
  });

  it("MUTATION: a linked guest never reads what became of it", () => {
    for (const answer of ["still_owed", "paid", "declined", "closed", "already_refunded"] as const) {
      const message = told({ answer, guest: true });
      expect(message).toContain("The club has finished checking the $200.00 that was on hold.");
      expect(message).not.toMatch(/declined|owed|refunded/);
    }
  });

  it("MUTATION: names the person who booked to a linked guest, and the member to an officer", () => {
    expect(told({ guest: true })).toContain("already been refunded to the person who booked. The club will let the person who booked know.");
    expect(heldRefundSentence("$200.00", "the member")).toBe("$200.00 is on hold while the club checks whether it has already been refunded to the member. The club will let the member know.");
  });
});

it("MUTATION: is never read as the member's latest appeal", () => {
  const request = (id: string) => ({ id, status: "PENDING" as const, requestedAmountCents: 20_000, approvedAmountCents: null });
  expect(latestRefundAppealSummary([request("held_booking-1_1")])).toBeNull();
  expect(latestRefundAppealSummary([request("held_booking-1_1"), request("appeal-1")])?.id).toBe("appeal-1");
  expect(heldRefundSummary([request("appeal-1"), request("held_booking-1_1")])).toEqual({ status: "PENDING", cents: 20_000 });
});

describe("the officers' words", () => {
  const facts = { amount: "$200.00", notes: [{ number: "CN-1", amount: "$200.00", recordedOn: "3 Jul 2026" }], refundRaisedOn: "1 Jul 2026", onRecord: [{ how: "by-hand" as const, phrase: "$200.00 by bank transfer or in cash, marked paid 2 Jul 2026" }] };
  it("MUTATION: list the refunds on record, ask the one question, and say which answer does what", () => {
    const asked = `Refunds the app has on record for this payment: $200.00 by bank transfer or in cash, marked paid 2 Jul 2026. ${FIND_OUT_HOW_PAID} Check the club's bank account. Does the bank show a refund that is not in this list?`;
    const held = heldRefundNote({ ...facts, held: true });
    expect(held).toContain(asked);
    expect(held).toMatch(/If it does not, choose "Same refund".*If it does, choose "Second refund" and nothing more is paid\. Neither answer can be undone/);
    const task = heldRefundNote({ ...facts, held: false });
    expect(task).toContain(asked);
    expect(task).toMatch(/If it does not, pay it\. If it does, do not pay it: dismiss it as "Raised in error"/);
    for (const words of [held, task]) expect(words).not.toMatch(/shows? (one|a second) refund|refunded once/);
  });

  it("MUTATION: say to mark an unpaid one paid first, and that credit is no bank transfer, only where one is listed", () => {
    expect(beforeSecondRefundQuestion([{ how: "note" }, { how: "unknown" }])).toEqual([]);
    expect(beforeSecondRefundQuestion([{ how: "to-pay" }])).toEqual([MARK_PAID_FIRST]);
    for (const how of ["credit", "cash", "card"] as const) expect(beforeSecondRefundQuestion([{ how }])).toEqual([NOT_BY_BANK_TRANSFER]);
    expect(beforeSecondRefundQuestion([{ how: "by-hand" }])).toEqual([FIND_OUT_HOW_PAID]);
    expect(beforeSecondRefundQuestion([{ how: "card" }, { how: "to-pay" }])).toEqual([MARK_PAID_FIRST, NOT_BY_BANK_TRANSFER]);
  });

  it("MUTATION: keep the check on a task whatever the length of its reason", () => {
    const reason = reasonWithHeldCheck("x".repeat(600), { notes: [{ creditNoteNumber: "CN-1" }, { creditNoteNumber: "CN-2" }] }, 500);
    expect(reason).toHaveLength(500);
    expect(reason).toContain("CHECK FIRST: Xero credit note CN-1 and 1 more");
    expect(reason).toMatch(/dismiss it as "Raised in error", and the app puts back anything still owed\.$/);
    expect(reason).toContain(SECOND_REFUND_QUESTION);
    expect(reasonWithHeldCheck("short", null, 500)).toBe("short");
  });
});

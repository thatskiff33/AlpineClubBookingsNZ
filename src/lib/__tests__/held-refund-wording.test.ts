/**
 * What a member is told of a refund on hold (ALP-1230, `INV-PAY-196`): one
 * sentence on every surface, the club's answer once given, and never "retained",
 * "no refund" or an appeal the member did not make.
 */
import { BookingEventType } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { cancellationHandBackReason, disputedCancellationHandBackReason, disputedEditRefundHandBackReason } from "@/lib/manual-refund-task-copy";
import { heldRefundNote, reasonWithHeldCheck } from "@/lib/bank-refund-held-note";
import { beforeSecondRefundQuestion, FIND_OUT_HOW_PAID, HOW_TO_COMPARE, LEAVE_IT_ON_HOLD, MARK_PAID_FIRST, MATCH_HOW_IT_WENT, refundsOnRecordParagraph, SECOND_REFUND_QUESTION } from "@/lib/refunds-on-record-words";
import { bookingCancelledRefundSentence, type HeldRefundAnswered, heldRefundEditNote, heldRefundRecipientOf, heldRefundSentence } from "@/lib/booking-modified-email-copy";
import { resolveBookingNarrative, type NarrativeEvent } from "@/lib/booking-narrative";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { bookingCancelledTemplate } from "@/lib/email-templates/booking";
import { heldRefundApproved } from "@/lib/held-refund-request";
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
  const told = ({ settled = 0, retained = 0, answer, guest = false }: { settled?: number; retained?: number; answer?: "waiting" | HeldRefundAnswered; guest?: boolean } = {}) =>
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
        event(BookingEventType.CANCELLED, "05", { amountCents: 20_000, snapshot: { policySummary: "x", refundMethod: "credit", refundPercentage: 100, paidAmountCents: 20_000, settledAmountCents: settled, retainedAmountCents: retained, heldRefund: { refundRequestId: "held_b_1", cents: 20_000, newlyHeldCents: 20_000 } } as never }),
        ...(settled ? [event(BookingEventType.CREDITED, "05", { amountCents: settled })] : []),
      ],
    }, CLUB_FORMAT_TEST).message;

  it("MUTATION: says it is on hold, not retained", () => {
    const message = told();
    expect(message).toContain(ON_HOLD);
    expect(message).not.toMatch(/retained|no refund|policy/);
  });

  it("still says what the policy kept and what was paid beside it", () => {
    expect(told({ settled: 5_000, retained: 5_000 })).toMatch(/\$50\.00 was added to your account credit on .* and \$50\.00 was retained\. \$200\.00 is on hold/);
  });

  it("MUTATION: says the answer once there is one, and what became of a refund still owed", () => {
    expect(told({ answer: "still_owed" })).toContain("The club has checked, and $200.00 is still owed to you. The club will refund $200.00 to you by bank transfer.");
    expect(told({ answer: "already_refunded" })).toContain("The club has checked, and the $200.00 that was on hold had already been refunded to you");
    expect(told({ answer: "paid" })).toContain("The club checked the $200.00 that was on hold, and it has been refunded to you.");
    expect(told({ answer: "declined" })).toContain("You declined it, so the club has kept it.");
    expect(told({ answer: "nothing_left" })).toContain("The club has checked the $200.00 that was on hold. It is not being paid by bank transfer, because the rest of your payment has been refunded, or is being refunded, another way.");
    expect(told({ answer: "closed" })).toContain("closed it, so nothing more is being refunded.");
    for (const answer of ["paid", "declined", "closed", "nothing_left"] as const) expect(told({ answer })).not.toMatch(/still owed to you\. The club will/);
  });

  it("MUTATION: a linked guest never reads what became of it", () => {
    for (const answer of ["still_owed", "paid", "declined", "closed", "nothing_left", "already_refunded"] as const) {
      const message = told({ answer, guest: true });
      expect(message).toContain("The club has finished checking the $200.00 that was on hold.");
      expect(message).not.toMatch(/declined|owed|refunded/);
    }
  });

  it("MUTATION: names the person who booked to a linked guest, and the member to an officer", () => {
    expect(told({ guest: true })).toContain("already been refunded to the person who booked. The club will let the person who booked know.");
    expect((["your", "the member's", "the organisation's"] as const).map(heldRefundRecipientOf)).toEqual(["you", "the member", "the organisation"]);
    expect(heldRefundEditNote("$70.25")).toBe("$70.25 will be on hold while the club checks whether it has already been refunded. The club will let you know.");
    expect(heldRefundEditNote("$70.25", "the member")).toContain("The club will let the member know.");
    expect(heldRefundSentence("$200.00", "the member")).toBe("$200.00 is on hold while the club checks whether it has already been refunded to the member. The club will let the member know.");
  });
});

it("MUTATION: approved at $0 it is closed, never a refund on its way; any other approved amount is paid", () => {
  expect(heldRefundApproved(0)).toEqual({ title: "Held refund closed", detail: expect.stringContaining("None of it is paid from here") });
  for (const cents of [2_000, null]) expect(heldRefundApproved(cents)).toEqual({ title: "Held refund approved", detail: expect.stringContaining("refunds it by bank transfer") });
});

it("MUTATION: is never read as the member's latest appeal", () => {
  const request = (id: string) => ({ id, status: "PENDING" as const, requestedAmountCents: 20_000, approvedAmountCents: null });
  expect(latestRefundAppealSummary([request("held_booking-1_1")])).toBeNull();
  expect(latestRefundAppealSummary([request("held_booking-1_1"), request("appeal-1")])?.id).toBe("appeal-1");
  expect(heldRefundSummary([request("appeal-1"), request("held_booking-1_1")])).toEqual({ status: "PENDING", cents: 20_000 });
});

it("MUTATION: once approved for what was left of it, tells the member that amount and not what was first held", () => {
  expect(heldRefundSummary([{ id: "held_booking-1_1", status: "APPROVED", requestedAmountCents: 7_000, approvedAmountCents: 2_000 }])).toEqual({ status: "APPROVED", cents: 2_000 });
});

describe("the officers' words", () => {
  const facts = { amount: "$200.00", notes: [{ number: "CN-1", amount: "$200.00", recordedOn: "3 Jul 2026" }], refundRaisedOn: "1 Jul 2026", onRecordAsAt: "4 Jul 2026", onRecord: [{ how: "by-hand" as const, phrase: "$200.00 by bank transfer or in cash, marked paid 2 Jul 2026" }] };
  it("MUTATION: list the refunds on record, ask the one question, and say which answer does what", () => {
    const asked = `Refunds the app has on record for this payment, as at 4 Jul 2026: $200.00 by bank transfer or in cash, marked paid 2 Jul 2026. ${HOW_TO_COMPARE} ${FIND_OUT_HOW_PAID} Check the club's bank account and cash records. Has the member had a refund for this booking, by bank transfer or in cash, that is not in this list? ${LEAVE_IT_ON_HOLD}`;
    const held = heldRefundNote({ ...facts, held: true });
    expect(held).toContain(asked);
    expect(held).toMatch(/If not, choose "Same refund".*If so, choose "Second refund" and nothing more is paid\. Neither answer can be undone/);
    const task = heldRefundNote({ ...facts, held: false });
    expect(task).toContain(asked);
    expect(task).toMatch(/If not, pay it\. If so, do not pay it: dismiss it as "Raised in error"/);
    expect(refundsOnRecordParagraph([], "4 Jul 2026")).toMatch(/^As at 4 Jul 2026: The app has no other refund on record/);
    for (const words of [held, task]) expect(words).not.toMatch(/shows? (one|a second) refund|refunded once/);
  });

  it("MUTATION: say to mark an unpaid one paid first, and to match how each went, only where one is listed", () => {
    expect(beforeSecondRefundQuestion([{ how: "note" }, { how: "unknown" }])).toEqual([HOW_TO_COMPARE]);
    expect(beforeSecondRefundQuestion([{ how: "to-pay" }])).toEqual([HOW_TO_COMPARE, MARK_PAID_FIRST]);
    for (const how of ["credit", "cash", "card"] as const) expect(beforeSecondRefundQuestion([{ how }])).toEqual([HOW_TO_COMPARE, MATCH_HOW_IT_WENT]);
    expect(beforeSecondRefundQuestion([{ how: "by-hand" }])).toEqual([HOW_TO_COMPARE, FIND_OUT_HOW_PAID]);
    expect(beforeSecondRefundQuestion([{ how: "card" }, { how: "to-pay" }])).toEqual([HOW_TO_COMPARE, MARK_PAID_FIRST, MATCH_HOW_IT_WENT]);
  });

  it("MUTATION: ask about cash and this booking alone, compare amounts, and leave it on hold with no answer", () => {
    expect(SECOND_REFUND_QUESTION).toMatch(/for this booking, by bank transfer or in cash,/);
    expect(HOW_TO_COMPARE).toBe("Refunds for their other bookings don't count. One refund can be several transfers, or one transfer several refunds, so compare the amounts.");
    expect(LEAVE_IT_ON_HOLD).toMatch(/^If you can't find out, leave it on hold/);
  });

  it("MUTATION: leaves room for what the longest reasons must say: check the dispute first, and who is paid", () => {
    const [bookingId, notes] = ["cmr1b6yo0005lc7peg7aagwjp", [{ creditNoteNumber: "CN-10042" }, { creditNoteNumber: "CN-10043" }]];
    const disputes = [{ stripeDisputeId: "dp_1NhQ2eJ4kXvT9sLmB7cRzY0w", status: "OPEN" as const }];
    const taskOf = (reason: string) => reasonWithHeldCheck(reason, { notes }, 500);
    expect(taskOf(disputedCancellationHandBackReason({ bookingId, refundPercentage: 100, disputes }))).toContain("check the dispute in Stripe before refunding");
    expect(taskOf(disputedEditRefundHandBackReason({ bookingId, editLabel: "guest removal", disputes }))).toContain("check the dispute in Stripe before refunding any of the difference.");
    expect(taskOf(cancellationHandBackReason({ bookingId, refundPercentage: 100, payee: "organisation", payeeName: "Taranaki Combined Secondary Schools Outdoor Education Trust" }))).toMatch(/by bank transfer\. CHECK FIRST: /);
  });

  it("MUTATION: keep the check on a task whatever the length of its reason", () => {
    const reason = reasonWithHeldCheck("x".repeat(600), { notes: [{ creditNoteNumber: "CN-1" }, { creditNoteNumber: "CN-2" }] }, 500);
    expect(reason).toHaveLength(500);
    expect(reason).toContain("CHECK FIRST: Xero credit note CN-1 and 1 more");
    expect(reason).toMatch(/not in the app's list, do not pay this: dismiss it as "Raised in error"\.$/);
    expect(reasonWithHeldCheck("short", null, 500)).toBe("short");
  });
});

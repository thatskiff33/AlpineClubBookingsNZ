import { describe, expect, it } from "vitest";
import { approvalResultNotice, bookingReviewNotice, releasedStaySentence } from "@/components/admin/booking-requests/approval-result-notice";
import type { AdminBookingRequestApprovalAnswer } from "@/lib/connection-shapes/bookings-requests";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

type Answer<Type extends AdminBookingRequestApprovalAnswer["type"]> = Extract<
  AdminBookingRequestApprovalAnswer,
  { type: Type }
>;

const OVERLAPS = [
  { id: "b-1", memberName: "Jane Doe", checkIn: "2026-07-01", checkOut: "2026-07-03", guestCount: 2, status: "CONFIRMED" },
  { id: "b-2", memberName: "Hill School", checkIn: "2026-07-02", checkOut: "2026-07-05", guestCount: 9, status: "PAID" },
];
const OVERLAP_WORDS =
  "2 existing bookings overlap these nights and were NOT cancelled: Jane Doe (1 Jul 2026 to 3 Jul 2026) and Hill School (2 Jul 2026 to 5 Jul 2026). Sort them out with the people involved.";

const school = (over: Partial<Answer<"SCHOOL">> = {}): Answer<"SCHOOL"> => ({
  success: true,
  type: "SCHOOL",
  bookingId: "booking-1",
  memberId: null,
  priceCents: 20000,
  invoiceMode: "xero",
  manualInvoiceReason: null,
  teacherCount: 1,
  teacherHutLeaderAssignmentsCreated: true,
  alreadyConverted: false,
  adultSupervisionReviewNights: [],
  exclusiveHoldConflicts: [],
  ...over,
});

const member = (over: Partial<Answer<"MEMBER_WHOLE_LODGE">> = {}): Answer<"MEMBER_WHOLE_LODGE"> => ({
  success: true,
  type: "MEMBER_WHOLE_LODGE",
  bookingId: "booking-1",
  memberId: "member-1",
  priceCents: 20000,
  guestCount: 12,
  invoiceMode: "member",
  manualInvoiceReason: null,
  exclusiveHoldConflicts: [],
  ...over,
});

const notice = (answer: AdminBookingRequestApprovalAnswer) => approvalResultNotice(answer, CLUB_FORMAT_TEST);

/** Every way the money can be left, and the exact words for each. */
const SCHOOL_MONEY = [
  [{ invoiceMode: "xero", manualInvoiceReason: null }, "Check invoice progress and email delivery."],
  [
    { invoiceMode: "manual", manualInvoiceReason: "xero_off" },
    "The Xero module is off, so manual invoicing is required. Check email delivery.",
  ],
  [
    { invoiceMode: "manual", manualInvoiceReason: "xero_unreadable" },
    "The Xero setting could not be read, so no Xero invoice was raised. One has to be made by hand. Check email delivery.",
  ],
] as const;

const MEMBER_MONEY = [
  [
    { invoiceMode: "member", manualInvoiceReason: null },
    "The member has been emailed the amount owing and pays from their booking page — by card, with any account credit they asked for already applied, or by switching to internet banking, which raises the Xero invoice then.",
  ],
  [{ invoiceMode: "paid", manualInvoiceReason: null }, "The booking is paid and nothing is owing."],
  [
    { invoiceMode: "xero", manualInvoiceReason: null },
    "The Xero invoice has been raised and the member has been emailed the amount owing and their payment reference.",
  ],
  [
    { invoiceMode: "manual", manualInvoiceReason: "xero_off" },
    "The Xero module is off, so admins have been emailed to invoice the member manually — the member has been told an invoice is coming.",
  ],
  [
    { invoiceMode: "manual", manualInvoiceReason: "xero_unreadable" },
    "The Xero setting could not be read, so no Xero invoice was raised. One has to be made by hand, and admins have been emailed to do it. The member has been told an invoice is coming.",
  ],
  [
    { invoiceMode: null, manualInvoiceReason: null },
    "This approval was an idempotent replay, so no new invoice or email was raised.",
  ],
] as const;

describe("approvalResultNotice (ALP-1143)", () => {
  it.each(SCHOOL_MONEY)("tells the officer how a school approval was invoiced: %o", (money, words) => {
    expect(notice(school(money))).toEqual({
      tone: "success",
      message: `School booking confirmed. Teacher hut-leader assignments were created. ${words}`,
    });
    expect(notice(school({ ...money, exclusiveHoldConflicts: OVERLAPS }))).toEqual({
      tone: "warning",
      message: `School booking confirmed and the lodge is now held for this group. ${OVERLAP_WORDS} Teacher hut-leader assignments were created. ${words}`,
    });
  });

  it.each(MEMBER_MONEY)("tells the officer how a member whole-lodge approval was left: %o", (money, words) => {
    expect(notice(member(money))).toEqual({
      tone: "success",
      message: `Whole-lodge booking confirmed. The lodge is now held for this group. ${words}`,
    });
    expect(notice(member({ ...money, exclusiveHoldConflicts: OVERLAPS }))).toEqual({
      tone: "warning",
      message: `Whole-lodge booking confirmed and the lodge is now held for this group. ${OVERLAP_WORDS} ${words}`,
    });
  });

  it("warns, for both kinds, when the overlaps could not be checked", () => {
    for (const answer of [school({ exclusiveHoldConflicts: null }), member({ exclusiveHoldConflicts: null })]) {
      expect(notice(answer).tone).toBe("warning");
      expect(notice(answer).message).toContain("could not be checked. Open the booking to see any that overlap.");
    }
  });

  it("warns which nights a school child has no adult, and where an officer decides them (INV-HOST-061)", () => {
    const words = "A child has no adult on 1 Aug 2026 and 2 Aug 2026. An officer must decide this in Approvals before check-in.";
    const nights = { adultSupervisionReviewNights: ["2026-08-01", "2026-08-02"] };
    expect(notice(school(nights))).toEqual({
      tone: "warning",
      message: `School booking confirmed. ${words} Teacher hut-leader assignments were created. Check invoice progress and email delivery.`,
    });
    expect(notice(school({ ...nights, exclusiveHoldConflicts: OVERLAPS })).message).toContain(`held for this group. ${words} ${OVERLAP_WORDS}`);
  });

  it("says only that a school booking was already confirmed when the approval is a repeat", () => {
    expect(notice(school({ alreadyConverted: true, invoiceMode: "manual" }))).toEqual({
      tone: "success",
      message: "School booking was already confirmed. No new invoice or teacher PIN email was sent.",
    });
  });

  it("keeps the public request's message", () => {
    expect(
      notice({ success: true, type: "GENERAL", bookingId: "b", memberId: "m", priceCents: 1, paymentLinkExpiresAt: "2026-07-08" }),
    ).toEqual({ tone: "success", message: "Request approved. A payment link has been emailed to the requester." });
  });
});

describe("bookingReviewNotice", () => {
  const review = { decision: "APPROVED", emailed: true, noEmails: false, bedsNotGivenBack: false } as const;
  const EMAILS_OFF =
    " Emails are off for this booking, so nothing was sent — the withheld messages are listed on the booking.";

  it.each([
    [{}, "Booking approved."],
    [{ emailed: false }, "Booking approved. The member was not emailed."],
    [{ noEmails: true }, `Booking approved.${EMAILS_OFF}`],
    [{ decision: "REJECTED" }, "Booking rejected and cancelled."],
    [{ decision: "REJECTED", emailed: false }, "Booking rejected and cancelled. The review-declined email was not sent."],
    [{ decision: "REJECTED", noEmails: true }, `Booking rejected and cancelled.${EMAILS_OFF}`],
  ] as const)("reports a decision with nothing left to sort out: %o", (over, message) => {
    expect(bookingReviewNotice({ ...review, ...over })).toEqual({ tone: "success", message });
  });

  it.each([
    [{}, ""],
    [{ approvalEmail: "sent" }, ""],
    [{ approvalEmail: "not_sent" }, " The approval email could not be sent. Contact the member."],
    [{ approvalEmail: "not_known_yet" }, " It is not known yet whether the approval email was sent. The audit log shows the answer once there is one. Check with the member that they got it."],
    [{ emailed: false }, " The member was not emailed."],
    [{ noEmails: true }, EMAILS_OFF],
    [{ approvalEmail: "withheld" }, EMAILS_OFF],
    [{ noEmails: true, approvalEmail: "not_sent" }, " The approval email could not be sent. Contact the member."],
  ] as const)("warns that the booking holds no beds, and never quotes the email: %o", (over, ending) => {
    const { tone, message } = bookingReviewNotice({ ...review, ...over, bedsNotGivenBack: true });
    expect(tone).toBe("warning");
    expect(message).toContain("the lodge no longer has enough beds for it, so it holds none.");
    expect(message).not.toContain("The approval email says");
    expect(message.endsWith(`the lodge can sleep everyone.${ending}`)).toBe(true);
  });

  it.each([
    ["not_sent", "Booking approved, but the approval email could not be sent. Contact the member. If they still have to pay, tell them how."],
    ["not_known_yet", "Booking approved, but it is not known yet whether the approval email was sent. The audit log shows the answer once there is one. Check with the member that they got it."],
    ["contact_club", "Booking approved, but no payment link could be made. Contact the member to arrange payment."],
  ] as const)("warns about an approval email that left the member without a way to pay: %s", (approvalEmail, message) => {
    expect(bookingReviewNotice({ ...review, approvalEmail })).toEqual({ tone: "warning", message });
  });

  it.each(["sent", "superseded"] as const)("reports a plain approval when the email outcome is %s", (approvalEmail) => {
    expect(bookingReviewNotice({ ...review, approvalEmail })).toEqual({ tone: "success", message: "Booking approved." });
  });

  it.each(["sent", "superseded", "not_sent", "not_known_yet", "contact_club"] as const)("believes the server, not the page, once emails were turned back on: %s", (approvalEmail) => {
    expect(bookingReviewNotice({ ...review, noEmails: true, approvalEmail })).toEqual(bookingReviewNotice({ ...review, approvalEmail }));
  });

  it("says emails are off when the switch was turned on after the page loaded", () => {
    expect(bookingReviewNotice({ ...review, approvalEmail: "withheld" })).toEqual({
      tone: "success",
      message: `Booking approved.${EMAILS_OFF}`,
    });
  });
});

describe("the stay an approval released from the waitlist", () => {
  const released = { checkIn: "2026-09-02", checkOut: "2026-09-04", priceCents: 10000 };
  const STAY = " The booking is for 2 Sept 2026 to 4 Sept 2026, at $100.00.";

  it.each([
    [undefined, STAY],
    [0, STAY],
    [1, `${STAY} 1 guest whose nights have passed is no longer on this booking.`],
    [2, `${STAY} 2 guests whose nights have passed are no longer on this booking.`],
  ])("says how many guests came off: %s", (removedGuestCount, expected) => {
    expect(releasedStaySentence({ ...released, removedGuestCount }, CLUB_FORMAT_TEST)).toBe(expected);
  });

  it("says when approving booked it, and what credit went back", () => {
    const booked = " Nothing was left to pay, so it is booked now.";
    const credit = " $70.00 of account credit went back to the member.";
    const said = (over: object) => releasedStaySentence({ ...released, booked: false, creditReturnedCents: 0, ...over }, CLUB_FORMAT_TEST);
    expect(said({})).toBe(STAY);
    expect(said({ booked: true })).toBe(STAY + booked);
    expect(said({ creditReturnedCents: 7000 })).toBe(STAY + credit);
    expect(said({ booked: true, creditReturnedCents: 7000 })).toBe(STAY + booked + credit);
  });

  it("says nothing of any other decision", () => {
    expect(releasedStaySentence({ removedGuestCount: undefined }, CLUB_FORMAT_TEST)).toBe("");
    expect(releasedStaySentence(null, CLUB_FORMAT_TEST)).toBe("");
  });
});

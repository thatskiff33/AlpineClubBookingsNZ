import { BookingStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/email/booking-review-waiting", () => ({ sendAdminBookingReviewWaitingAlert: vi.fn() }));

import { DRAFT_LIFETIME_HOURS } from "@/lib/draft-lifetime";
import { REVIEW_WAITING_NOTICE_DELIVERERS } from "@/lib/booking-review-waiting-notice";
import { reviewWaitingCauseOf, reviewWaitingCopy } from "@/lib/email-message-review-waiting";

/** `INV-HOST-058`: the officers' email says "not confirmed, nothing charged", so it goes only while both are true. */
const [notice] = REVIEW_WAITING_NOTICE_DELIVERERS;
const owed = (booking: object) =>
  notice!.stillOwed({ deletedAt: null, adminReviewStatus: "PENDING", ...booking } as never, {} as never);
const WAITING: readonly BookingStatus[] = ["DRAFT", "PENDING", "PAYMENT_PENDING", "AWAITING_REVIEW"];

describe("the officers' email about a waiting booking", () => {
  it.each(Object.values(BookingStatus))("is still owed for a %s booking only if it is not confirmed yet", async (status) => {
    if (WAITING.includes(status)) expect(await owed({ status })).toBe(true);
    else expect(await owed({ status })).toBe("the booking was confirmed, paid or cancelled");
  });

  it("is not owed once the review is decided, or the booking deleted", async () => {
    expect(await owed({ status: "PENDING", adminReviewStatus: "APPROVED" })).toBe("its review was decided or cleared");
    expect(await owed({ status: "PENDING", deletedAt: new Date("2026-07-01") })).toBe("the booking was deleted");
  });

  it.each(["hold-stopped", "member-sent", "group-join", "group-join-link"] as const)("says a parked booking keeps its beds, however it came to wait (%s)", (cause) => {
    expect(reviewWaitingCopy(cause, "AWAITING_REVIEW").waitingBedsNote).toBe("It keeps its beds while it waits.");
    expect(reviewWaitingCopy(cause, "PENDING").waitingBedsNote).toMatch(/usually keeps no beds/);
  });

  it("tells an officer what each choice does for a booking there is no room for (ALP-1442)", () => {
    const { waitingNote, waitingBedsNote } = reviewWaitingCopy("free-no-room", "PAYMENT_PENDING");
    expect(waitingNote).not.toMatch(/on hold|child/);
    expect(waitingBedsNote).toMatch(/Decline it to cancel it.*free a bed and approve it, then open the booking and save a change/);
  });

  it("tells an officer that declining a group's organiser reaches the joiners too (ALP-1442)", () => {
    expect(reviewWaitingCauseOf({ cause: "free-hosts-group" })).toBe("free-hosts-group");
    const { waitingNote, waitingBedsNote } = reviewWaitingCopy("free-hosts-group", "PAYMENT_PENDING");
    expect(waitingNote).not.toMatch(/on hold|child|invoice/);
    expect(waitingBedsNote).toMatch(/closes its group, and cancels any joiner's booking.*free a bed and approve it\. If that does not confirm it, open the booking and save a change/);
  });

  it("quotes how long a draft is kept", () => {
    expect(reviewWaitingCopy("member-sent", "DRAFT").waitingBedsNote).toContain(`removed ${DRAFT_LIFETIME_HOURS} hours after`);
  });
});

describe("what is said of a group join that waits (`INV-HOST-060`)", () => {
  it("carries its own cause through the owed email, and an unknown one still reads as the hold job's", () => {
    expect(["group-join", "group-join-link", "something-new", undefined].map((cause) => reviewWaitingCauseOf({ cause }))).toEqual(["group-join", "group-join-link", "hold-stopped", "hold-stopped"]);
    expect(reviewWaitingCauseOf(null)).toBe("hold-stopped");
  });

  it("says a member sent nothing and no hold fell due", () => {
    for (const cause of ["group-join", "group-join-link"] as const) {
      const { waitingNote, waitingBedsNote } = reviewWaitingCopy(cause, "PENDING");
      expect(`${waitingNote} ${waitingBedsNote}`).not.toMatch(/A member sent|was due to be confirmed|Confirm pending guests/);
    }
    expect(reviewWaitingCopy("group-join-link", "PENDING").waitingBedsNote).toMatch(/a new payment link is emailed to them/);
  });
});

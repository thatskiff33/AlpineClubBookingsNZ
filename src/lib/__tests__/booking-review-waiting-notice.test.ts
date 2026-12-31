import { BookingStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/email/booking-review-waiting", () => ({ sendAdminBookingReviewWaitingAlert: vi.fn() }));

import { DRAFT_LIFETIME_HOURS } from "@/lib/draft-lifetime";
import { REVIEW_WAITING_NOTICE_DELIVERERS } from "@/lib/booking-review-waiting-notice";
import { reviewWaitingCopy } from "@/lib/email-message-review-waiting";

/** `INV-HOST-058`: the officers' email says "not confirmed, nothing charged", so it goes only while both are true. */
const [notice] = REVIEW_WAITING_NOTICE_DELIVERERS;
const owed = (booking: object) =>
  notice!.stillOwed({ deletedAt: null, adminReviewStatus: "PENDING", ...booking } as never, {} as never);
const WAITING: readonly BookingStatus[] = ["DRAFT", "PENDING", "AWAITING_REVIEW"];

describe("the officers' email about a waiting booking", () => {
  it.each(Object.values(BookingStatus))("is still owed for a %s booking only if it is not confirmed yet", async (status) => {
    if (WAITING.includes(status)) expect(await owed({ status })).toBe(true);
    else expect(await owed({ status })).toBe("the booking was confirmed, paid or cancelled");
  });

  it("is not owed once the review is decided, or the booking deleted", async () => {
    expect(await owed({ status: "PENDING", adminReviewStatus: "APPROVED" })).toBe("its review was decided or cleared");
    expect(await owed({ status: "PENDING", deletedAt: new Date("2026-07-01") })).toBe("the booking was deleted");
  });

  it.each(["hold-stopped", "member-sent"] as const)("says a parked booking keeps its beds, however it came to wait (%s)", (cause) => {
    expect(reviewWaitingCopy(cause, "AWAITING_REVIEW").waitingBedsNote).toBe("It keeps its beds while it waits.");
    expect(reviewWaitingCopy(cause, "PENDING").waitingBedsNote).toMatch(/usually keeps no beds/);
  });

  it("quotes how long a draft is kept", () => {
    expect(reviewWaitingCopy("member-sent", "DRAFT").waitingBedsNote).toContain(`removed ${DRAFT_LIFETIME_HOURS} hours after`);
  });
});

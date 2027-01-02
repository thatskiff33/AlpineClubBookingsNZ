/** ALP-1269 (`INV-CAP-044`): what the offer email adds about the nights, the guests and the club's approval. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email/core", () => ({ sendEmail: send }));

import { waitlistOfferWaitsForReview } from "@/lib/booking-review";
import { parseCalendarDate } from "@/lib/club-time";
import { parseDateOnly } from "@/lib/date-only";
import { sendWaitlistOfferEmail } from "@/lib/email/waitlist";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const FREE_THERE = "The club must approve this booking before it is confirmed.";

/** The email offering a child on their own 2 to 5 September, saying they wait for the club where the offer's own rule says so. */
async function offer({ priceCents, otherLodge, requestedCheckIn = null, removedGuestCount = 0, membersAskedAgain, adult = false }: {
  priceCents: number; otherLodge: boolean; requestedCheckIn?: Date | null; removedGuestCount?: number; membersAskedAgain?: boolean; adult?: boolean;
}) {
  const reviewBeforePayment = waitlistOfferWaitsForReview({
    checkIn: parseDateOnly("2026-09-02"), checkOut: parseDateOnly("2026-09-05"),
    guests: [{ ageTier: adult ? "ADULT" : "CHILD", member: null, consentStatus: null, stayStart: null, stayEnd: null, nights: null }], adminReviewStatus: null, adultSupervisionEvidence: null,
    waitlistOfferedLodgeId: otherLodge ? "other" : null,
  }, priceCents, { approvalRequired: true, pendingHoldExpiryDays: 7, membersCanAnswer: true }, "ADMIN_REVIEW_REQUIRED");
  await sendWaitlistOfferEmail(
    { bookingId: "stay", recipientMemberId: "owner", idempotencyKey: "stay:1" } as Parameters<typeof sendWaitlistOfferEmail>[0],
    "sam@example.test", "Sam", parseDateOnly("2026-09-02"), parseDateOnly("2026-09-05"), 1,
    new Date("2026-09-03T00:00:00Z"), "stay", priceCents, CLUB_FORMAT_TEST, "lodge",
    otherLodge ? { lodgeName: "River Lodge" } : null, null, requestedCheckIn,
    { today: parseCalendarDate("2026-09-02")!, reviewBeforePayment, membersAskedAgain, removedGuestCount },
  );
  return send.mock.calls[0]![0] as { html: string; templateData: { nightsPassedNote: string } };
}

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ status: "sent" });
});

describe("the offer email", () => {
  it("says a free stay at another lodge waits for the club", async () => {
    const { html, templateData } = await offer({ priceCents: 0, otherLodge: true });
    expect(html).toContain(FREE_THERE);
    expect(templateData.nightsPassedNote).toContain(FREE_THERE);
  });

  it("says nothing of approval for a free stay at the member's own lodge, which is booked at once", async () => {
    expect((await offer({ priceCents: 0, otherLodge: false })).html).not.toContain("must approve");
  });

  it("warns about approval and possible refusal when invited members are asked again", async () => {
    const asked = "The members you invited will be asked again, because this is a different lodge.";
    const { html } = await offer({ priceCents: 10000, otherLodge: true, membersAskedAgain: true });
    const warning = "The new booking may need an officer's approval. It may be refused if the lodge requires an adult member to stay.";
    expect(html).toContain(`${asked} ${warning.replaceAll("'", "&#39;")}`);
    expect(html).not.toContain("must approve");
    send.mockClear();
    const { templateData } = await offer({ priceCents: 10000, otherLodge: true, membersAskedAgain: true, adult: true });
    expect(templateData.nightsPassedNote).toContain(`${asked} ${warning}`);
  });

  it("asks for approval before payment, and counts the guests but not the nights", async () => {
    const { html } = await offer({ priceCents: 10000, otherLodge: false, requestedCheckIn: parseDateOnly("2026-09-01"), removedGuestCount: 1 });
    expect(html).toContain("The night of 1 September has passed, so this offer is for the nights left.");
    expect(html).toContain("1 guest whose nights have passed is no longer on this booking.");
    expect(html).toContain("The club must approve this booking before you can pay.");
  });
});

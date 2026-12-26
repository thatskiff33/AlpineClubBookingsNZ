// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

// #5668: the nightly money check's email says what to do about a refund debt out of balance. It says so twice, in the
// HTML and in the `details` a club's own edited template prints, and each is built by the sender. The template is real.
const h = vi.hoisted(() => ({ sendToAdmins: vi.fn() }));
vi.mock("../admin-alerts-shared", () => ({ sendToAdmins: h.sendToAdmins }));

import { bookingMoneyCensusClassAction, type BookingMoneyCensusClassSummary } from "@/lib/booking-money-census-summary";
import { sendAdminBookingMoneyCensusAlert } from "@/lib/email/admin-alerts-booking-money-census";

const unbalanced = (repairable: boolean, bookingId: string): BookingMoneyCensusClassSummary => ({
  class: "integrity:REFUND_PAYABLE_UNBALANCED", group: "integrity", repairable, count: 1, bookingIds: [bookingId],
});

/** What a reader of the HTML sees: its text without tags, entities decoded. */
const textOf = (html: string) => new DOMParser().parseFromString(html, "text/html").body.textContent!.replace(/\s+/g, " ");

describe("sendAdminBookingMoneyCensusAlert (#5668)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("MUTATION: prints what to do about each kind of refund debt in the HTML and in `details`", async () => {
    const classes = [unbalanced(true, "bk-1"), unbalanced(false, "bk-2")];
    await sendAdminBookingMoneyCensusAlert({ newFindings: 2, classes });

    expect(h.sendToAdmins).toHaveBeenCalledTimes(1);
    const { html, templateData } = h.sendToAdmins.mock.calls[0]![0] as { html: string; templateData: { details: string } };
    const [repair, person] = classes.map((entry) => bookingMoneyCensusClassAction(entry)!);
    for (const said of [textOf(html), templateData.details]) {
      expect(said).toContain(repair);
      expect(said).toContain(person);
      expect(said).toContain("to close it and every other debt the first command lists as repairable.");
      expect(said).toContain("a refund debt is below zero or does not balance between its members");
      expect(said).toContain("Do not pay or charge anyone");
    }
  });
});

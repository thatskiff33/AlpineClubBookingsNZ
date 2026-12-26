// @vitest-environment jsdom

/**
 * #4124: the appeal form's maximum nets a card refund not yet made to the
 * owner. The form says so beside the maximum, so the lower figure is not
 * a mystery; with nothing not yet made it says nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { RefundAppealButton } from "@/components/refund-appeal-button";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockResolvedValue({ json: async () => [] });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openForm(cardRefundOwedCents?: number) {
  render(<RefundAppealButton audience="member" bookingId="booking-1" maxRefundableCents={7500} cardRefundOwedCents={cardRefundOwedCents} />);
  fireEvent.click(await screen.findByRole("button", { name: "Request Refund Appeal" }));
}

// #5740 (`INV-PAY-118`): what the member declined is taken off "Refunded" and said. The words name nobody, because
// the booking page says them to its guests too, and stay the same where the card is an organiser's (`organiserCardRefund`).
describe("an approved appeal whose bank refund was declined (#5740)", () => {
  const APPROVED = { id: "rr-1", status: "APPROVED", reason: "Snow closed the road", requestedAmountCents: null, approvedAmountCents: 20_000, adminNotes: null, createdAt: "2026-06-20T00:00:00.000Z", reviewedAt: "2026-06-21T00:00:00.000Z" };
  async function refundedFor(row: object, organiserCardRefund = false) {
    fetchMock.mockResolvedValue({ json: async () => [{ ...APPROVED, ...row }] });
    render(<RefundAppealButton audience="member" bookingId="booking-1" maxRefundableCents={0} organiserCardRefund={organiserCardRefund} />);
    return (await screen.findByText(/^Refunded:/)).textContent;
  }

  it.each([[false], [true]])("in part: Refunded is what was given, and the rest is named (organiser's card %s)", async (organiser) => {
    expect(await refundedFor({ declinedAmountCents: 8_000 }, organiser)).toBe("Refunded: $120.00");
    expect(screen.getByText("$80.00 was not refunded because the person it was owed to declined it.")).toBeTruthy();
  });

  it("whole: Refunded $0.00", async () => {
    expect(await refundedFor({ approvedAmountCents: 8_000, declinedAmountCents: 8_000 })).toBe("Refunded: $0.00");
  });

  it.each([[{ declinedAmountCents: 0 }], [{}]])("CONTROL: nothing declined (%o) reads as before, with no line", async (row) => {
    expect(await refundedFor(row)).toBe("Refunded: $200.00");
    expect(screen.queryByText(/declined/)).toBeNull();
  });
});

describe("refund appeal form, a card refund not yet made (#4124)", () => {
  it("says how much is still being refunded to the card beside the maximum", async () => {
    await openForm(2500);

    expect(screen.getByText(/maximum \$75\.00/)).toBeTruthy();
    const note = screen.getByText("$25.00 is still owed back to you, so it is not part of this maximum.");
    // It describes the amount box, beside the maximum.
    const box = screen.getByRole("textbox", { name: /Requested amount/i });
    expect(box.getAttribute("aria-describedby")?.split(" ")).toContain(note.id);
  });

  it("CONTROL: says nothing when no card refund is not yet made", async () => {
    await openForm();

    expect(screen.queryByText(/still owed back/)).toBeNull();
    expect(screen.getByRole("textbox", { name: /Requested amount/i }).getAttribute("aria-describedby")).not.toContain("card-refund");
  });
});

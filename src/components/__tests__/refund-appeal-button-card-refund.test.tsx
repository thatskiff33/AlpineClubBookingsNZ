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

// ALP-1192 (`INV-PAY-118`): "Refunded" is what has gone back, never what was approved, and a line says what became of the
// rest. The words name nobody, because the booking page says them to its guests too, and stay the same where the card
// is an organiser's (`organiserCardRefund`).
describe("what has become of an approved appeal", () => {
  const APPROVED = { id: "rr-1", status: "APPROVED", reason: "Snow closed the road", requestedAmountCents: null, approvedAmountCents: 20_000, adminNotes: null, createdAt: "2026-06-20T00:00:00.000Z", reviewedAt: "2026-06-21T00:00:00.000Z" };
  async function linesFor(row: object, organiserCardRefund = false) {
    fetchMock.mockResolvedValue({ json: async () => [{ ...APPROVED, ...row }] });
    render(<RefundAppealButton audience="member" bookingId="booking-1" maxRefundableCents={0} organiserCardRefund={organiserCardRefund} />);
    const refunded = await screen.findByText(/^Refunded:/);
    return [...refunded.parentElement!.querySelectorAll("p")].slice(1).map((line) => line.textContent);
  }

  it.each([
    ["all of it still owed by bank or cash", { approvedAmountCents: 8_000, refundedAmountCents: 0, bankOrCashOwedAmountCents: 8_000 }, ["Refunded: $0.00", "$80.00 is still to be refunded by bank transfer or in cash."]],
    ["paid", { refundedAmountCents: 20_000 }, ["Refunded: $200.00"]],
    ["raised in error", { approvedAmountCents: 8_000, refundedAmountCents: 0, closedUnpaidAmountCents: 8_000 }, ["Refunded: $0.00", "$80.00 is not being paid under this appeal: the club checked this refund and closed it."]],
    ["declined in part", { refundedAmountCents: 12_000, declinedAmountCents: 8_000 }, ["Refunded: $120.00", "$80.00 was not refunded because the person it was owed to declined it."]],
    ["an old card refund no row tracks", { approvedAmountCents: 12_000, refundedAmountCents: 0, cardUntrackedAmountCents: 12_000 }, ["Refunded: $0.00", "$120.00 of the card refund has not been confirmed as made yet. A refund made another way does not show here."]],
    ["card and bank both owed", { refundedAmountCents: 0, cardPendingAmountCents: 12_000, bankOrCashOwedAmountCents: 8_000 }, ["Refunded: $0.00", "$120.00 of the card refund has not been confirmed as made yet.", "$80.00 is still to be refunded by bank transfer or in cash."]],
  ])("%s", async (_state, row, lines) => {
    expect(await linesFor(row)).toEqual(lines);
  });

  it("reads the same where the card is an organiser's", async () => {
    expect(await linesFor({ refundedAmountCents: 12_000, bankOrCashOwedAmountCents: 8_000 }, true)).toEqual(["Refunded: $120.00", "$80.00 is still to be refunded by bank transfer or in cash."]);
  });

  it("claims no refund where the answer does not say what was refunded", async () => {
    fetchMock.mockResolvedValue({ json: async () => [APPROVED] });
    render(<RefundAppealButton audience="member" bookingId="booking-1" maxRefundableCents={0} />);
    expect(await screen.findByText("Snow closed the road")).toBeTruthy();
    expect(screen.queryByText(/^Refunded:/)).toBeNull();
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

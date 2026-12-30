// @vitest-environment jsdom
/** ALP-1269 (`INV-CAP-044`): what the offer card shows once a night has passed. */
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WaitlistOfferCard } from "@/components/waitlist-offer-card";

const NIGHTS_CHANGED = {
  error: "A night has passed since this offer was shown to you.",
  code: "OFFER_NIGHTS_CHANGED",
  checkIn: "2026-09-02",
  checkOut: "2026-09-04",
  priceCents: 10000,
};

function answers(...bodies: Array<{ status: number; body: object }>) {
  const fetchMock = vi.fn();
  for (const { status, body } of bodies) {
    fetchMock.mockResolvedValueOnce({ ok: status < 400, status, json: async () => body });
  }
  global.fetch = fetchMock as unknown as typeof fetch;
  return () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
}

function card(over: Partial<Parameters<typeof WaitlistOfferCard>[0]> = {}) {
  render(
    <WaitlistOfferCard
      bookingId="booking-1"
      expiresAt="2026-09-03T00:00:00.000Z"
      checkIn="2026-09-01"
      checkOut="2026-09-04"
      requestedCheckIn={null}
      finalPriceCents={15000}
      {...over}
    />,
  );
}

const line = (label: string) => screen.getByText(label).nextElementSibling;

describe("WaitlistOfferCard nights left (ALP-1269)", () => {
  beforeEach(() => { vi.setSystemTime(new Date("2026-09-01T22:00:00Z")); });
  afterEach(() => vi.restoreAllMocks());

  it("shows the dates and price, and sends the check-in it showed", async () => {
    const sent = answers({ status: 409, body: { error: "Full" } });
    card();
    expect(line("Check-in:")).toHaveTextContent("1 Sept 2026");
    expect(line("Check-out:")).toHaveTextContent("4 Sept 2026");
    expect(line("Price:")).toHaveTextContent("$150.00");
    expect(screen.queryByText(/You asked for/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));
    await screen.findByText("Full");
    expect(sent()).toEqual([{ checkIn: "2026-09-01" }]);
  });

  it("says why the offer is for fewer nights than were asked for", () => {
    card({ checkIn: "2026-09-02", requestedCheckIn: "2026-09-01", finalPriceCents: 10000 });
    expect(
      screen.getByText(/The night of 1 September has passed, so this offer is for the nights left\./),
    ).toHaveTextContent("You keep your place in line.");
  });

  it("explains a gap, a departed guest and review before payment", async () => {
    answers({ status: 409, body: { ...NIGHTS_CHANGED, checkIn: "2026-09-03", removedGuestCount: 1, reviewBeforePayment: true } });
    card();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));
    expect(await screen.findByText(/This offer now starts on 3 September/)).toBeVisible();
    expect(screen.getByText("The club must approve this booking before you can pay.")).toBeVisible();
    expect(screen.getByText("1 guest whose nights have passed is no longer on this booking.")).toBeVisible();
    expect(screen.queryByText(/prompted to complete payment/)).toBeNull();
  });

  it("says a free stay with no adult at another lodge waits for the club", () => {
    const words = "The club must approve this booking before it is confirmed.";
    card({ reviewBeforePayment: true, finalPriceCents: 0, offeredLodgeName: "River Lodge", offeredPriceCents: 0 });
    expect(screen.getByText(words)).toBeVisible();
    expect(screen.queryByText(/prompted to complete payment/)).toBeNull();
  });

  it.each([true, false])("warns about hosting when members are asked again (review: %s)", async (reviewBeforePayment) => {
    answers({ status: 409, body: { ...NIGHTS_CHANGED, membersAskedAgain: false } });
    card({ membersAskedAgain: true, reviewBeforePayment, offeredLodgeName: "River Lodge", offeredPriceCents: 15000 });
    expect(screen.getByText(/will be asked again/)).toBeVisible();
    expect(screen.getByText(
      "The new booking may need an officer's approval. It may be refused if the lodge requires an adult member to stay.",
    )).toBeVisible();
    expect(screen.queryByText(/must approve|prompted to complete payment/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Confirm at River Lodge/ }));
    await screen.findByText("This offer has changed");
    expect(screen.queryByText(/will be asked again/)).toBeNull();
  });

  it("shows the new dates and price when a night passed, and sends the new check-in next", async () => {
    const sent = answers(
      { status: 409, body: NIGHTS_CHANGED },
      { status: 409, body: { ...NIGHTS_CHANGED, checkIn: "2026-09-03", priceCents: 5000 } },
    );
    card();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));

    const again = await screen.findByRole("button", { name: "Confirm for $100.00" });
    expect(screen.getByRole("heading", { name: "This offer has changed" })).toBeInTheDocument();
    expect(document.getElementById("waitlist-confirm-error")).toHaveTextContent(
      "The night of 1 September has passed. Nothing is booked yet. Please check the new dates and price, then confirm.",
    );
    expect(line("Check-in:")).toHaveTextContent("2 Sept 2026");
    expect(line("Price:")).toHaveTextContent("$100.00 (was $150.00)");
    expect(screen.getByText("Offer still ends:")).toBeInTheDocument();

    fireEvent.click(again);
    expect(await screen.findByRole("button", { name: "Confirm for $50.00" })).toBeEnabled();
    expect(sent()).toEqual([{ checkIn: "2026-09-01" }, { checkIn: "2026-09-02" }]);
  });

  it("keeps the new nights when the price at the other lodge changes next", async () => {
    const sent = answers(
      { status: 409, body: NIGHTS_CHANGED },
      { status: 409, body: { error: "The price has changed", code: "OFFER_PRICE_CHANGED", updatedPriceCents: 9000 } },
      { status: 409, body: { error: "Full" } },
    );
    card({ offeredLodgeName: "River Lodge", offeredPriceCents: 15000 });
    fireEvent.click(screen.getByRole("button", { name: "Confirm at River Lodge for $150.00" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm at River Lodge for $100.00" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm at River Lodge for $90.00" }));
    await screen.findByText("Full");
    expect(line("Check-in:")).toHaveTextContent("2 Sept 2026");
    expect(sent().at(-1)).toEqual({ checkIn: "2026-09-02" });
  });
});

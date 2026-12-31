// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BookingPaymentSection } from "@/components/booking-payment-section";
import { ConfirmDraftButton } from "@/components/confirm-draft-button";
import { ClubFormatProvider } from "@/components/club-format-provider";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const QUESTION = {
  error: "A child stays with no adult.",
  code: "ADULT_SUPERVISION_CONFIRM_REQUIRED",
  adultSupervision: { nights: ["2026-09-05"], children: [{ name: "Kid Example", nights: ["2026-09-05"] }] },
};
const fetchMock = vi.fn();
const show = (ui: React.ReactNode) => render(<ClubFormatProvider {...CLUB_FORMAT_TEST}>{ui}</ClubFormatProvider>);
const sent = (call: number) => [fetchMock.mock.calls[call]![0], JSON.parse(fetchMock.mock.calls[call]![1].body)];

describe("a draft with a child's night and no adult (INV-HOST-058)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValueOnce(Response.json(QUESTION, { status: 409 })).mockResolvedValue(Response.json({ success: true }));
    global.fetch = fetchMock as typeof fetch;
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  it("shows the member the nights, a way to edit, and sends their reason to an officer", async () => {
    show(<ConfirmDraftButton bookingId="b1" audience="member" />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));
    expect(await screen.findByText(/Kid Example: Sat, 5 Sept 2026|Kid Example:/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit the booking" })).toHaveAttribute("href", "#details");
    const button = screen.getByRole("button", { name: "Send to an officer" });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: " Their aunt is staying. " } });
    fireEvent.click(button);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(sent(1)).toEqual(["/api/bookings/b1/confirm-draft", { adultSupervisionReason: "Their aunt is staying.", adultSupervisionShown: [{ name: "Kid Example", nights: ["2026-09-05"] }] }]);
  });

  it("asks an officer acting for the member to record why, and confirms", async () => {
    show(<ConfirmDraftButton bookingId="b1" audience="admin" />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Reason" }), { target: { value: "Seen." } });
    fireEvent.click(screen.getByRole("button", { name: "Record the reason and confirm" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it("shows the same in place of the card form when the payment step finds the nights", async () => {
    show(<BookingPaymentSection bookingId="b1" amountCents={5000} paymentMode="payment" />);
    expect(await screen.findByRole("button", { name: "Send to an officer" })).toBeInTheDocument();
    expect(screen.queryByText(/couldn't start the card payment/)).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Their aunt is staying." } });
    fireEvent.click(screen.getByRole("button", { name: "Send to an officer" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(sent(1)[0]).toBe("/api/bookings/b1/confirm-draft");
  });

  const COVERED = { error: "Every night now has an adult.", code: "ADULT_SUPERVISION_NIGHTS_COVERED" };
  const sendTooLate = async () => {
    fetchMock.mockResolvedValueOnce(Response.json(COVERED, { status: 409 }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Their aunt is staying." } });
    fireEvent.click(screen.getByRole("button", { name: "Send to an officer" }));
    await waitFor(() => expect(screen.getByText(COVERED.error)).toHaveFocus());
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Send to an officer" })).toBeNull();
  };

  it("sent too late, a free draft goes back to Confirm and says why", async () => {
    show(<ConfirmDraftButton bookingId="b1" audience="member" />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));
    await sendTooLate();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[2]![1]).toEqual({ method: "POST" });
  });

  it("sent too late, a priced one goes back to the card payment and says why", async () => {
    show(<BookingPaymentSection bookingId="b1" amountCents={5000} paymentMode="payment" />);
    await sendTooLate();
    await waitFor(() => expect(sent(2)[0]).toBe("/api/payments/create-payment-intent"));
  });

  it("moves keyboard focus to the question that replaced a pressed button, not to one that opened with the page", async () => {
    const { unmount } = show(<ConfirmDraftButton bookingId="b1" audience="member" />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));
    await waitFor(() => expect(screen.getByRole("group", { name: "Nights with no adult" })).toHaveFocus());
    unmount();

    fetchMock.mockResolvedValueOnce(Response.json(QUESTION, { status: 409 }));
    const gated = show(<BookingPaymentSection bookingId="b1" amountCents={5000} paymentMode="payment" showOnMount={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue to Payment" }));
    await waitFor(() => expect(screen.getByRole("group", { name: "Nights with no adult" })).toHaveFocus());
    gated.unmount();

    fetchMock.mockResolvedValueOnce(Response.json(QUESTION, { status: 409 }));
    show(<BookingPaymentSection bookingId="b1" amountCents={5000} paymentMode="payment" />);
    await screen.findByRole("group", { name: "Nights with no adult" });
    expect(document.body).toHaveFocus();
  });
});

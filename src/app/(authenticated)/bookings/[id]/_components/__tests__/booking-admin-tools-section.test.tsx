// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { ComponentProps } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/admin/admin-booking-tools-card", () => ({
  AdminBookingToolsCard: ({ showConfirmPendingGuests }: { showConfirmPendingGuests: boolean }) =>
    showConfirmPendingGuests ? <button>Confirm pending guests now</button> : <p>No confirm button</p>,
}));

import { BookingAdminToolsSection } from "../booking-admin-tools-section";

type Props = ComponentProps<typeof BookingAdminToolsSection>;

const REQUEST = { originBookingRequest: { id: "request_1" } };
const CARD: Props["payment"]["savedCard"] = { stripeCustomerId: "customer", stripePaymentMethodId: "method", source: "own" };

function renderSection(booking: Record<string, unknown>, savedCard: Props["payment"]["savedCard"] = null) {
  const props = {
    booking: {
      id: "booking_1", memberId: "member_1", lodgeId: "lodge_1", status: "PENDING", hasNonMembers: true,
      checkIn: new Date("2026-09-01T00:00:00.000Z"), checkOut: new Date("2026-09-04T00:00:00.000Z"),
      nonMemberHoldUntil: new Date("2026-08-25T00:00:00.000Z"), finalPriceCents: 30_000, payment: null,
      member: { firstName: "Request", lastName: "Proof" }, organisation: null, originBookingRequest: null, promoRedemptions: [],
      ...booking,
    },
    editorData: { checkIn: "2026-09-01", checkOut: "2026-09-04", editPolicy: { today: "2026-07-01" } },
    modules: {},
    viewer: { canSeeAdminTools: true, canAdminEditBookings: true },
    access: { isDeleted: false },
    adminTools: { stripeDisputes: [], freshEmailCopyOptions: [], showReturnToWaitlist: false },
    payment: { savedCard },
  } as unknown as Props;
  render(<BookingAdminToolsSection {...props} />);
  return screen.queryByRole("button", { name: "Confirm pending guests now" });
}

describe("\"Confirm pending guests now\" on the booking page (ALP-1255)", () => {
  it("is hidden on an unpaid approved request booking with money owing and no saved card", () => {
    expect(renderSection(REQUEST)).not.toBeInTheDocument();
    expect(screen.getByText("No confirm button")).toBeInTheDocument();
  });

  it.each([
    ["any other booking with guests on hold", {}, null],
    ["a request booking with nothing owing", { ...REQUEST, finalPriceCents: 0 }, null],
    ["a request booking with a saved card to charge", REQUEST, CARD],
  ])("stays on %s", (_what, booking, savedCard) => {
    expect(renderSection(booking, savedCard)).toBeInTheDocument();
  });
});

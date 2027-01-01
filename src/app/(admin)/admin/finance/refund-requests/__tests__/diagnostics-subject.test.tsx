// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import RefundRequestsPage from "@/app/(admin)/admin/finance/refund-requests/page";

/**
 * The stethoscope on a refund appeal tells Diagnostics which record the question is
 * about (ALP-947). Its subject is shown to the officer in the panel's "Asking about"
 * chip, so it is words, not data: the appellant by name and the check-in as the club
 * formats a date, never the raw ISO string the list route returns. `req.member` is the
 * APPELLANT, so the subject says who appealed rather than whose booking it is.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/admin/finance/refund-requests",
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "admin-1" } }, status: "authenticated" }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
// The real button renders only when the Help widget says Diagnostics is available;
// what matters here is the props the page hands it.
vi.mock("@/components/help-widget/diagnostics-record-button", () => ({
  DiagnosticsRecordButton: ({ recordId, subject }: { recordId: string; subject: string }) => (
    <span data-testid="diagnostics-record" data-record-id={recordId}>
      {subject}
    </span>
  ),
}));

const appeal = (checkIn: string) => ({
  id: "refund-1",
  bookingId: "booking-1",
  memberId: "member-1",
  reason: "Snowed in",
  requestedAmountCents: 5000,
  status: "PENDING",
  adminNotes: null,
  approvedAmountCents: null,
  reviewedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  booking: {
    id: "booking-1",
    checkIn,
    checkOut: "2026-07-12",
    finalPriceCents: 10_000,
    status: "CANCELLED",
    noEmails: false,
    creditsFromCancellation: [],
    payment: {
      status: "SUCCEEDED",
      amountCents: 10_000,
      refundedAmountCents: 0,
      stripePaymentIntentId: null,
    },
    appealCeilingCents: 10_000,
    appealCardRefundOwedCents: 0,
  },
  member: { id: "member-1", firstName: "Aroha", lastName: "Ngata", email: "a@example.test" },
});

function serve(row: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/api/admin/refund-requests")
        ? Response.json({ data: [row], total: 1, page: 1, pageSize: 25 })
        : Response.json([]),
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a refund appeal's Ask diagnostics subject (ALP-947)", () => {
  it("names the appellant and the check-in as the club formats it, not as an ISO string", async () => {
    serve(appeal("2026-07-10"));
    render(<RefundRequestsPage />);

    const button = await screen.findByTestId("diagnostics-record");
    expect(button).toHaveAttribute("data-record-id", "booking-1");
    expect(button.textContent).toMatch(
      /^the booking appealed by Aroha Ngata, checking in \S/,
    );
    expect(button.textContent).not.toContain("2026-07-10");
  });

  it("MUTATION: never says a refund the app put on hold was appealed (ALP-1230)", async () => {
    serve({ ...appeal("2026-07-10"), id: "held_booking-1_1" });
    render(<RefundRequestsPage />);
    expect((await screen.findByTestId("diagnostics-record")).textContent).toMatch(/^the booking with a refund on hold for Aroha Ngata, checking in/);
  });

  it("drops the check-in clause rather than printing a value it cannot format", async () => {
    serve(appeal(""));
    render(<RefundRequestsPage />);

    const button = await screen.findByTestId("diagnostics-record");
    expect(button.textContent).toBe("the booking appealed by Aroha Ngata");
  });
});

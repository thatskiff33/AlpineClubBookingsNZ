// @vitest-environment jsdom

/**
 * A refund the app put on hold, on Refunds & Credits (ALP-1230, `INV-PAY-195`):
 * the credit note and both dates, the two answers, each confirmed first, what
 * each sends, and never the member's "appeal".
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import RefundRequestsPage from "@/app/(admin)/admin/finance/refund-requests/page";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/admin/finance/refund-requests",
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "admin-1" } }, status: "authenticated" }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({ ...((await importOriginal()) as object), useAdminAreaEditAccess: () => true }));

const held = (stillInXero = true) => ({
  id: "held_booking-1_1", bookingId: "booking-1", memberId: "member-1", reason: "Held by the app", requestedAmountCents: 20_000, status: "PENDING",
  adminNotes: null, approvedAmountCents: null, reviewedAt: null, createdAt: "2026-06-20T00:00:00.000Z",
  heldRefund: { refundRaisedAt: "2026-06-10T00:00:00.000Z", notes: [{ creditNoteId: "note-1", creditNoteNumber: "CN-0042", cents: 20_000, recordedAt: "2026-06-15T00:00:00.000Z", stillInXero }] },
  booking: {
    id: "booking-1", checkIn: "2026-07-10", checkOut: "2026-07-12", finalPriceCents: 20_000, status: "CANCELLED", noEmails: false, creditsFromCancellation: [],
    payment: { source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", amountCents: 40_000, refundedAmountCents: 20_000, stripePaymentIntentId: null }, appealCeilingCents: 20_000, appealCardRefundOwedCents: 0,
  },
  member: { id: "member-1", firstName: "Aroha", lastName: "Ngata", email: "a@example.test" },
});

let rows: ReturnType<typeof held>[];
let sent: Array<{ url: string; body: unknown }>;

beforeEach(() => {
  rows = [held()];
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({});
    }
    return Response.json(url.includes("refund-requests") ? { data: rows, page: 1, pageSize: 25, total: rows.length, totalPages: 1 } : []);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("says what to check: the credit note, when it came, and when the earlier refund was raised", async () => {
  render(<RefundRequestsPage />);
  expect(await screen.findByText(/Aroha Ngata: refund on hold/)).toBeInTheDocument();
  expect(screen.getByText(/Xero credit note CN-0042 for \$200\.00, first seen 15 Jun 2026\..*raised 10 Jun 2026.*Check the club's bank account\./)).toBeInTheDocument();
  expect(screen.queryByText(/appeal/i, { selector: "h2, h3, li, p.rounded-md" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
});

it.each([
  ["Same refund: pay $200.00", "Pay $200.00?", "Pay and email member", { status: "APPROVED", approvedAmountCents: 20_000, notifyMember: true }],
  ["Second refund: pay nothing", "Close this as a second refund?", "Close and email member", { status: "REJECTED", heldAmountCents: 20_000, notifyMember: true }],
])("MUTATION: %s asks to confirm, then sends exactly that answer", async (answer, title, confirm, body) => {
  render(<RefundRequestsPage />);
  fireEvent.click(await screen.findByRole("button", { name: answer }));
  expect(await screen.findByText(title)).toBeInTheDocument();
  expect(sent).toEqual([]);
  if (body.status === "REJECTED") expect(screen.getByText(/You can't undo this in the app/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: confirm }));
  await waitFor(() => expect(sent).toEqual([{ url: "/api/admin/refund-requests/held_booking-1_1", body }]));
});

it("says when Xero no longer holds the credit note", async () => {
  rows = [held(false)];
  render(<RefundRequestsPage />);
  expect(await screen.findByText(/No longer in Xero: Xero credit note CN-0042 for \$200\.00/)).toBeInTheDocument();
});

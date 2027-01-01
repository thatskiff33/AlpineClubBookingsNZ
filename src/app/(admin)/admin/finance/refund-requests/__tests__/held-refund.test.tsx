// @vitest-environment jsdom

/**
 * A refund the app put on hold, on Refunds & Credits (ALP-1230, `INV-PAY-196`):
 * the credit note and both dates, the two answers, each confirmed first, what
 * each sends, and never the member's "appeal".
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import RefundRequestsPage from "@/app/(admin)/admin/finance/refund-requests/page";
import { HOW_TO_COMPARE, LEAVE_IT_ON_HOLD, MARK_PAID_FIRST, MATCH_HOW_IT_WENT, SECOND_REFUND_QUESTION } from "@/lib/refunds-on-record-words";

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
  heldRefund: { refundRaisedAt: "2026-06-10T00:00:00.000Z", notes: [{ creditNoteId: "note-1", creditNoteNumber: "CN-0042", cents: 20_000, recordedAt: "2026-06-15T00:00:00.000Z", stillInXero }],
    onRecord: [{ how: "to-pay", cents: 20_000, at: "2026-06-10T00:00:00.000Z", creditNoteNumber: null }, { how: "credit", cents: 5_000, at: "2026-06-12T00:00:00.000Z", creditNoteNumber: null }] },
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
  expect(screen.getByText(/Xero credit note CN-0042 for \$200\.00, first seen 15 Jun 2026\..*raised 10 Jun 2026.*or for a second refund\./)).toBeInTheDocument();
  expect(screen.queryByText(/appeal/i, { selector: "h2, h3, li, p.rounded-md" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
});

it("MUTATION: once a failed card refund leaves only $20 of a $70 hold, says so, and $20 is what 'Same refund' pays", async () => {
  rows[0]!.requestedAmountCents = 7_000;
  rows[0]!.booking.appealCeilingCents = 2_000;
  render(<RefundRequestsPage />);
  expect(await screen.findByText(/Only \$20\.00 of the \$70\.00 on hold can be refunded now: another refund on this booking has changed/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Same refund: pay $20.00" }));
  expect(await screen.findByText("Pay $20.00?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Pay without emailing" }));
  await waitFor(() => expect(sent).toMatchObject([{ body: { status: "APPROVED", approvedAmountCents: 2_000 } }]));
});

it.each([
  ["a Stripe refund nobody has answered for decides how much is left", 2_000, true, /Only \$20\.00 of the \$70\.00.*Stuck States.*stops retrying.*whoever looks after the site/],
  ["an unanswered Stripe refund leaves nothing", 0, true, /None of the \$70\.00 on hold can be refunded now/],
])("MUTATION: offers no payment while %s", async (_why, ceilingCents, stripeRefundToAnswer, words) => {
  rows = [{ ...held(), requestedAmountCents: 7_000, stripeRefundToAnswer } as never];
  rows[0]!.booking.appealCeilingCents = ceilingCents;
  render(<RefundRequestsPage />);
  expect(await screen.findByText(words)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Same refund/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Second refund/ })).toBeInTheDocument();
});

it("MUTATION: Same refund closes a $50 hold at zero without promising a bank transfer", async () => {
  rows[0]!.requestedAmountCents = 5_000;
  rows[0]!.booking.appealCeilingCents = 0;
  render(<RefundRequestsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Same refund: pay nothing" }));
  expect(await screen.findByText("Close this as the same refund?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close without emailing" }));
  await waitFor(() => expect(sent).toMatchObject([{ body: { status: "APPROVED", approvedAmountCents: 0 } }]));
});

it("MUTATION: lists the refunds on record, what to do with one not yet paid, and asks the one question", async () => {
  render(<RefundRequestsPage />);
  expect(await screen.findByText("$200.00 on the refund list since 10 Jun 2026, not yet paid")).toBeInTheDocument();
  expect(screen.getByText("$50.00 as account credit on 12 Jun 2026")).toBeInTheDocument();
  expect(screen.getByText(MARK_PAID_FIRST)).toBeInTheDocument();
  for (const line of [MATCH_HOW_IT_WENT, HOW_TO_COMPARE, LEAVE_IT_ON_HOLD]) expect(screen.getByText(line)).toBeInTheDocument();
  expect(screen.getByText(SECOND_REFUND_QUESTION)).toBeInTheDocument();
  expect(screen.getByText(/^Yes: choose Second refund/)).toBeInTheDocument();
  expect(screen.getByText(/^No: choose Same refund/)).toBeInTheDocument();
});

it.each([
  ["Same refund: pay $200.00", "Pay $200.00?", "Pay and email member", { status: "APPROVED", approvedAmountCents: 20_000, notifyMember: true }],
  ["Second refund: pay nothing", "Close this as a second refund?", "Close and email member", { status: "REJECTED", heldAmountCents: 20_000, notifyMember: true }],
])("MUTATION: %s asks to confirm, then sends exactly that answer", async (answer, title, confirm, body) => {
  render(<RefundRequestsPage />);
  fireEvent.click(await screen.findByRole("button", { name: answer }));
  expect(await screen.findByText(title)).toBeInTheDocument();
  expect(sent).toEqual([]);
  const dialog = screen.getByText(/You can't undo this in the app/);
  expect(dialog).toHaveTextContent(`${SECOND_REFUND_QUESTION} You are answering ${body.status === "REJECTED" ? "yes" : "no"}`);
  if (body.status === "APPROVED") expect(dialog).toHaveTextContent("dismissing the refund later still leaves the credit note answered as the same refund");
  fireEvent.click(screen.getByRole("button", { name: confirm }));
  await waitFor(() => expect(sent).toEqual([{ url: "/api/admin/refund-requests/held_booking-1_1", body }]));
});

it("says when Xero no longer holds the credit note", async () => {
  rows = [held(false)];
  render(<RefundRequestsPage />);
  expect(await screen.findByText(/No longer in Xero: Xero credit note CN-0042 for \$200\.00/)).toBeInTheDocument();
});

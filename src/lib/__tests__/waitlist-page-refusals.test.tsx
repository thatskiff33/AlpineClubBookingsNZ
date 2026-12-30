// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminWaitlistPage from "@/app/(admin)/admin/booking-desk/waitlist/page";
import { WAITLIST_VIEW_FORBIDDEN } from "@/components/admin/bed-desk-refusals";
import { WHOLE_LODGE_HOLD_BLOCKED_MESSAGE } from "@/lib/whole-lodge-hold-refusal";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { adminHref } from "@/lib/admin-hubs";
import { contendedRefusalCases, loadRefusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { startAt } from "@/test/own-address";

/**
 * #5347 step 12a: the waitlist reads a refused reply the shared way. The list is
 * a read, so its bare 403 says the role cannot view the waitlist (Bookings view,
 * the route's guard). Force-confirm is a capacity write: a worded 403 keeps its
 * sentence, a bare 403 (JSON or an HTML page) shows the shared reason, a 4xx the
 * route's sentence, a 5xx the screen's own message, and the route's busy 503 is
 * kept. An unreadable 5xx, a dropped connection or a 2xx that is not the success
 * the route sends says the outcome could not be confirmed. The over-capacity 409
 * is still read by its code and asks the officer to confirm the overbook.
 *
 * MUTATION PROOF. Put `apiErrorMessageFromBody(data, "<fallback>")` back in the
 * load or the force-confirm refusal and their bare-403 and 5xx cases fail.
 */

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", async () => ({
  ...(await import("@/test/own-address")).addressNavigation,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "admin-2", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } } }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));

const entry = {
  id: "booking-1",
  memberName: "Jane Doe",
  memberEmail: "jane@example.com",
  memberId: "member-1",
  checkIn: "2026-07-01",
  checkOut: "2026-07-03",
  guestCount: 3,
  status: "WAITLIST_OFFERED",
  waitlistPosition: 2,
  waitlistOfferedAt: "2026-06-01T09:00:00.000Z",
  waitlistOfferExpiresAt: "2026-06-02T09:00:00.000Z",
  requiresAdminReview: true,
  adminReviewReason: "Booking has no adult guest",
  finalPriceCents: 12500,
  createdAt: "2026-05-01T00:00:00.000Z",
  offerEmailDelivery: null,
};

const FORCE_CONFIRM_UNCONFIRMED = unverifiedWriteMessage(
  "this booking was force-confirmed",
  "Reload the waitlist and check the booking before trying again.",
);

beforeEach(() => startAt(adminHref("waitlist")));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Answer = () => Response | Promise<Response>;
const dropped: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const json = (body: unknown, status = 200): Answer => () => Response.json(body, { status });

/** The list answers `list`; force-confirm answers `forceConfirm`. */
function serve({ list = json({ entries: [entry], page: 1, pageSize: 25, total: 1 }), forceConfirm }: { list?: Answer; forceConfirm?: Answer }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/admin/waitlist") ? list() : (forceConfirm ?? json({}))(),
    ),
  );
}
async function forceConfirm() {
  render(<AdminWaitlistPage />);
  await screen.findByText("Jane Doe");
  fireEvent.click(screen.getByRole("button", { name: "Force Confirm" }));
}

describe("loading the waitlist", () => {
  it.each(loadRefusalCases("Failed to load waitlist", WAITLIST_VIEW_FORBIDDEN))("%s", async (_n, answer, expected) => {
    serve({ list: answer });
    render(<AdminWaitlistPage />);
    expect((await screen.findAllByText(expected)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Forbidden/)).not.toBeInTheDocument();
  });
  it("names the permission the list route needs: Bookings view", () => {
    expect(WAITLIST_VIEW_FORBIDDEN).toMatch(/Bookings view access is required/);
  });
});

describe("force-confirming a waitlisted booking", () => {
  // A server fault may follow the commit, so only the busy 503's own words are
  // kept: every other one is unconfirmed, never "Failed".
  const FALLBACK = "Failed to force-confirm booking";
  const cases = contendedRefusalCases(FALLBACK).map(([name, answer, expected]) => [
    name, answer, expected === FALLBACK && answer().status >= 500 ? FORCE_CONFIRM_UNCONFIRMED : expected,
  ] as const);
  it.each(cases)("%s", async (_n, answer, expected) => {
    serve({ forceConfirm: answer });
    await forceConfirm();
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.queryByText(/Forbidden/)).not.toBeInTheDocument();
  });
  it.each([[1, "1 guest whose nights have passed is no longer on this booking."], [0, null]])("says how many guests came off: %i (ALP-1269)", async (removedGuestCount, said) => {
    serve({ forceConfirm: json({ success: true, status: "PAYMENT_PENDING", overbooked: true, overbookDates: ["2026-07-01"], auditAction: "a", unpaidFinishedStay: false, removedGuestCount }) });
    await forceConfirm();
    expect(await screen.findByText("Force-confirmed overbooked booking")).toBeInTheDocument();
    if (said) expect(screen.getByText(said)).toBeInTheDocument();
    else expect(screen.queryByText(/no longer on this booking/)).toBeNull();
  });
  it("a 403 page that is not JSON is still a refusal and shows the shared reason", async () => {
    serve({ forceConfirm: () => new Response("<html>Forbidden</html>", { status: 403, headers: { "Content-Type": "text/html" } }) });
    await forceConfirm();
    expect(await screen.findByText(ADMIN_FORBIDDEN_SAVE_REASON)).toBeInTheDocument();
  });
  it.each([500, 504])("an unreadable %i says the outcome could not be confirmed", async (status) => {
    serve({ forceConfirm: () => new Response("<html>Gateway</html>", { status, headers: { "Content-Type": "text/html" } }) });
    await forceConfirm();
    expect(await screen.findByText(FORCE_CONFIRM_UNCONFIRMED)).toBeInTheDocument();
  });
  it.each([
    ["a dropped connection", dropped],
    ["a 2xx that is not the success the route sends", json({ ok: true })],
  ])("%s says the outcome could not be confirmed", async (_n, answer) => {
    serve({ forceConfirm: answer });
    await forceConfirm();
    expect(await screen.findByText(FORCE_CONFIRM_UNCONFIRMED)).toBeInTheDocument();
    expect(screen.queryByText(/Failed to fetch|Failed to force-confirm/)).not.toBeInTheDocument();
  });
  it("words the bare whole-lodge hold code", async () => {
    serve({ forceConfirm: json({ error: "WHOLE_LODGE_HOLD_BLOCKED", code: "WHOLE_LODGE_HOLD_BLOCKED", blockedNights: ["2026-07-01"] }, 409) });
    await forceConfirm();
    expect(await screen.findByText(WHOLE_LODGE_HOLD_BLOCKED_MESSAGE)).toBeInTheDocument();
  });
  it("an over-capacity 409 still asks the officer to confirm the overbook", async () => {
    serve({ forceConfirm: json({ error: "CAPACITY_EXCEEDED", overbookDates: ["2026-07-01"] }, 409) });
    await forceConfirm();
    expect(await screen.findByText("This will overbook the lodge on the following dates:")).toBeInTheDocument();
  });
});

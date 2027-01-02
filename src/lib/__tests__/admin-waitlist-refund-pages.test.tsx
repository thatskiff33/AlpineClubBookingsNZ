// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AdminWaitlistPage from "@/app/(admin)/admin/booking-desk/waitlist/page";
import RefundRequestsPage from "@/app/(admin)/admin/finance/refund-requests/page";
import { CARD_PAYMENT_SOURCE, INTERNET_BANKING_PAYMENT_SOURCE } from "@/lib/payment-source";
import { adminHref, servedAdminPathname } from "@/lib/admin-hubs";
import { expectRecoveryAlertToHoldFocus } from "@/lib/__tests__/helpers/focus";
import { refundAppealCeilingParts } from "@/lib/manual-refund-task-settlement-rules";
import { htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";
import { ownAddressSettled, ownAddressWrites, startAt } from "@/test/own-address";

const mocks = vi.hoisted(() => ({
  // One router for every render, as Next's is (#5295); built on first use.
  router: null as null | { replace: (...args: unknown[]) => unknown; push: () => void },
  sessionUser: {
    id: "admin-2",
    role: "ADMIN",
    accessRoles: [{ role: "ADMIN" }],
  },
}));

const fetchMock = vi.fn();
const scrollIntoView = vi.fn();
const toastSuccess = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: vi.fn() } }));

// The address is jsdom's, and the navigation hooks follow the page's own
// writes to it.
vi.mock("next/navigation", async () => ({
  ...(await import("@/test/own-address")).addressNavigation,
  useRouter: () => (mocks.router ??= { replace: vi.fn(), push: vi.fn() }),
}));

let writes: ReturnType<typeof ownAddressWrites>;

/**
 * Opens the page at `search` on `pathname` (the path already shown unless
 * named), counting address writes from then on.
 */
function openAt(search: string, pathname = window.location.pathname) {
  startAt(`${pathname}?${search}`);
  writes = ownAddressWrites();
}

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: mocks.sessionUser },
  }),
}));

// The "retrying (n/max)" label must follow the shared email retry ceiling, not a
// number of its own. Raising the mocked ceiling above the real one (3) lets the
// test tell a label that reads the constant from one that prints a literal.
vi.mock("@/lib/email/retry-selection", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/retry-selection")),
  EMAIL_RETRY_MAX_ATTEMPTS: 5,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

function waitlistEntry() {
  return {
    id: "booking-1",
    memberName: "Jane Doe",
    memberEmail: "jane@example.com",
    memberId: "member-1",
    checkIn: "2026-07-01",
    checkOut: "2026-07-03",
    firstNightLeft: "2026-07-01" as string | null,
    requestedCheckIn: null as string | null,
    guestCount: 3,
    status: "WAITLIST_OFFERED",
    waitlistPosition: 2,
    waitlistPausedReason: null,
    waitlistOfferedAt: "2026-06-01T09:00:00.000Z",
    waitlistOfferExpiresAt: "2026-06-02T09:00:00.000Z",
    requiresAdminReview: true,
    adminReviewReason: "Booking has no adult guest",
    finalPriceCents: 12500,
    createdAt: "2026-05-01T00:00:00.000Z",
    offerEmailDelivery: null,
  };
}

function parseRouterPath(path: string) {
  return new URL(path, "http://localhost");
}

describe("Admin waitlist page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    openAt("", adminHref("waitlist"));
    global.fetch = fetchMock as typeof fetch;
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    mocks.sessionUser = {
      id: "admin-2",
      role: "ADMIN",
      accessRoles: [{ role: "ADMIN" }],
    };
  });

  it("loads API query params and links members and booking context with return state", async () => {
    openAt("from=2026-07-01&to=2026-07-31&page=2&pageSize=10");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [waitlistEntry()],
        page: 2,
        pageSize: 10,
        total: 30,
      }),
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Jane Doe");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/waitlist?from=2026-07-01&to=2026-07-31&page=2&pageSize=10"
    );
    expect(screen.getByText("30 total")).toBeTruthy();
    expect(screen.getByText("Showing 11–20 of 30")).toBeTruthy();
    expect(screen.getByText("Booking has no adult guest")).toBeTruthy();

    const memberLink = screen.getByRole("link", {
      name: /Jane Doe jane@example\.com/i,
    });
    const memberHref = decodeURIComponent(memberLink.getAttribute("href") ?? "");
    expect(memberHref).toContain(
      `${servedAdminPathname("/admin/members/member-1")}?returnTo=${adminHref("waitlist")}?from=2026-07-01&to=2026-07-31&page=2&pageSize=10`
    );

    const bookingLink = screen.getByRole("link", { name: /View booking/i });
    const bookingHref = decodeURIComponent(bookingLink.getAttribute("href") ?? "");
    expect(bookingHref).toContain(
      `/bookings/booking-1?returnTo=${adminHref("waitlist")}?from=2026-07-01&to=2026-07-31&page=2&pageSize=10`
    );
  });

  it("tells the officer which lodge a rule blocks, beside the unchanged position (ALP-1327)", async () => {
    const waiting = {
      ...waitlistEntry(),
      status: "WAITLISTED",
      offerBlock: { reasons: ["Lodge B: too short."], otherLodgeOpen: true },
    };
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ entries: [waiting], page: 1, pageSize: 10, total: 1 }),
    });
    render(<AdminWaitlistPage />);
    expect(await screen.findByText("Lodge B: too short.")).toBeInTheDocument();
    expect(screen.getByText("Any other lodge they are waiting for may still offer them a place.")).toBeInTheDocument();
    expect(screen.getByText(/The member keeps their place in the queue/)).toBeInTheDocument();
    expect(screen.getByText(/Position #2/)).toBeInTheDocument();
  });

  it.each([
    ["lodge_deactivated", false, /Offers paused while this lodge is deactivated/],
    ["alternates_only", false, /The member may still get offers at other open lodges they chose/],
    ["silenced", true, /Silenced . will not be offered while emails are off/],
    // The entry changed between the board's two reads: no number, no pause, and
    // never a guess at one, whatever the switch on the first read said.
    [null, false, "Waiting for capacity"],
    [null, true, "Waiting for capacity"],
  ] as const)("words an entry with no position by the reason it was sent: %s (No emails %s)", async (waitlistPausedReason, noEmails, text) => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [{
          ...waitlistEntry(),
          status: "WAITLISTED",
          waitlistPosition: null,
          waitlistPausedReason,
          noEmails,
          waitlistOfferedAt: null,
          waitlistOfferExpiresAt: null,
        }],
        page: 1,
        pageSize: 10,
        total: 1,
      }),
    });
    render(<AdminWaitlistPage />);
    expect(await screen.findByText(text)).toBeInTheDocument();
    if (waitlistPausedReason !== "lodge_deactivated") expect(screen.queryByText(/Offers paused/)).toBeNull();
    if (waitlistPausedReason !== "silenced") expect(screen.queryByText(/Silenced . will not/)).toBeNull();
  });

  // ALP-1269 (`INV-CAP-044`)
  it.each([
    [
      "the nights left beside the nights asked for",
      { checkIn: "2026-06-30", firstNightLeft: "2026-07-01", requestedCheckIn: "2026-06-30" },
      [/^Nights left: .*Jul/, /^Asked for: .*Jun/, "The night of 30 June has passed. An offer covers only the nights left."],
    ],
    [
      "that a finished stay will not be offered",
      { checkIn: "2026-06-20", checkOut: "2026-06-22", firstNightLeft: null },
      [/^Asked for: .*Jun/, "Every night of this stay has passed. It will not be offered."],
    ],
  ])("shows %s", async (_name, stay, texts) => {
    openAt("");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ entries: [{ ...waitlistEntry(), ...stay }], page: 1, pageSize: 25, total: 1 }),
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Jane Doe");
    for (const text of texts) expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("surfaces failed waitlist offer email recovery state", async () => {
    openAt("");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [
          {
            ...waitlistEntry(),
            offerEmailDelivery: {
              status: "FAILED",
              emailLogId: "email-log-1",
              attempts: 3,
              lastAttemptAt: "2026-06-01T09:30:00.000Z",
              errorMessage: "SMTP rejected recipient",
              retryState: "exhausted",
              needsOperatorAction: true,
            },
          },
        ],
        page: 1,
        pageSize: 25,
        total: 1,
      }),
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Offer email retry exhausted");
    expect(screen.getByText("SMTP rejected recipient")).toBeTruthy();
    const recoveryLink = screen.getByRole("link", {
      name: /Review email recovery/i,
    });
    expect(recoveryLink.getAttribute("href")).toBe(adminHref("email-deliverability"));
  });

  it("says an unconfirmed offer email may already have arrived, and to check before sending it again (ALP-1124)", async () => {
    openAt("");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [
          {
            ...waitlistEntry(),
            offerEmailDelivery: {
              status: "FAILED",
              emailLogId: "email-log-1",
              attempts: 3,
              lastAttemptAt: "2026-06-01T09:30:00.000Z",
              // A failed Try again leaves its own error on the row (ALP-1121).
              errorMessage: "421 try later",
              retryState: "unconfirmed",
              needsOperatorAction: true,
            },
          },
        ],
        page: 1,
        pageSize: 25,
        total: 1,
      }),
    });

    render(<AdminWaitlistPage />);

    const badge = await screen.findByText("Offer email may already have arrived");
    // A warning, not a failure: nobody knows that it failed.
    expect(badge).toHaveClass("text-warning");
    expect(screen.getByText(/Check with the recipient before you press Try again .* they would get it twice\./)).toBeTruthy();
    expect(screen.queryByText("421 try later")).toBeNull();
    expect(screen.getByRole("link", { name: "Review email recovery" }).getAttribute("href")).toBe(
      adminHref("email-deliverability"),
    );
  });

  it.each([
    ["SKIPPED_NO_EMAILS", /A second copy was not sent because "No emails" was on for this booking\./, /turning emails back on will not send the withheld offer email/],
    ["BOUNCED", /A second copy was not sent because the member's address was blocked\./, "Review email recovery"],
  ])("says why the second copy was not sent (%s), and that the first may still have arrived (ALP-1141)", async (status, why, linkName) => {
    openAt("");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [
          {
            ...waitlistEntry(),
            offerEmailDelivery: {
              status,
              emailLogId: "email-log-1",
              attempts: 2,
              lastAttemptAt: "2026-06-01T09:30:00.000Z",
              errorMessage: "the row's own reason",
              retryState: "unconfirmed",
              needsOperatorAction: true,
            },
          },
        ],
        page: 1,
        pageSize: 25,
        total: 1,
      }),
    });

    render(<AdminWaitlistPage />);

    expect(await screen.findByText("Offer email may already have arrived")).toHaveClass("text-warning");
    const detail = screen.getByText(why);
    expect(detail).toHaveTextContent("An earlier copy may already have arrived, so ask the member whether they have it");
    // Nothing is left to try again: the row holds no copy and has left the review queue.
    expect(detail).not.toHaveTextContent("Try again");
    expect(screen.queryByText(/member not told/)).toBeNull();
    expect(screen.getByRole("link", { name: linkName })).toBeTruthy();
  });

  it("prints the shared email retry ceiling in a retrying offer email label", async () => {
    openAt("");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [
          {
            ...waitlistEntry(),
            offerEmailDelivery: {
              status: "FAILED",
              emailLogId: "email-log-1",
              attempts: 2,
              lastAttemptAt: "2026-06-01T09:30:00.000Z",
              errorMessage: "SMTP timeout",
              retryState: "retrying",
              needsOperatorAction: false,
            },
          },
        ],
        page: 1,
        pageSize: 25,
        total: 1,
      }),
    });

    render(<AdminWaitlistPage />);

    // 5 is the mocked ceiling above; a hard-coded "/3" would read "(2/3)".
    await screen.findByText("Offer email retrying (2/5)");
  });

  it("sends a suppressed live offer to the real booking page (#3635)", async () => {
    openAt("");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [
          {
            ...waitlistEntry(),
            offerEmailDelivery: {
              status: "SUPPRESSED",
              emailLogId: null,
              attempts: 0,
              lastAttemptAt: null,
              errorMessage: null,
              retryState: "suppressed_live_offer",
              needsOperatorAction: true,
            },
          },
        ],
        page: 1,
        pageSize: 25,
        total: 1,
      }),
    });

    render(<AdminWaitlistPage />);

    // `/admin/bookings/<id>` does not exist; the booking page is /bookings/<id>.
    const link = await screen.findByRole("link", { name: /Open the booking/i });
    const href = decodeURIComponent(link.getAttribute("href") ?? "");
    expect(href.startsWith(`/bookings/booking-1?returnTo=${adminHref("waitlist")}`)).toBe(true);
  });

  it.each([
    ["a withheld offer email row", "SKIPPED_NO_EMAILS", /turning emails back on will not send the withheld offer email; contact the member directly or retract the offer/],
    ["no offer email row yet", "MISSING", /turning emails back on lets a still-owed offer email go; otherwise contact the member directly or retract the offer/],
  ])("gives the next step that is true for %s (#5433 round 5, F4)", async (_case, status, text) => {
    openAt("");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [
          {
            ...waitlistEntry(),
            offerEmailDelivery: {
              status,
              emailLogId: null,
              attempts: 0,
              lastAttemptAt: null,
              errorMessage: null,
              retryState: "suppressed_live_offer",
              needsOperatorAction: true,
            },
          },
        ],
        page: 1,
        pageSize: 25,
        total: 1,
      }),
    });

    render(<AdminWaitlistPage />);

    expect(await screen.findByRole("link", { name: text })).toBeTruthy();
  });

  it("reports force-confirmed overbook dates and links the critical audit record", async () => {
    openAt("");
    let waitlistLoads = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (url === "/api/admin/waitlist") {
        waitlistLoads += 1;
        return Promise.resolve({
          ok: true,
          json: async () => ({
            entries: waitlistLoads === 1 ? [waitlistEntry()] : [],
            page: 1,
            pageSize: 25,
            total: waitlistLoads === 1 ? 1 : 0,
          }),
        });
      }

      if (url === "/api/admin/bookings/booking-1/force-confirm") {
        const requestBody = JSON.parse(String(init?.body ?? "{}")) as {
          allowOverbook?: boolean;
        };

        if (requestBody.allowOverbook) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              overbooked: true,
              overbookDates: ["2026-07-01"],
              auditAction: "waitlist.force_confirmed_overbook",
              status: "PAYMENT_PENDING",
            }),
          });
        }

        return Promise.resolve({
          ok: false,
          json: async () => ({
            error: "CAPACITY_EXCEEDED",
            overbookDates: ["2026-07-01"],
          }),
        });
      }

      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Jane Doe");
    fireEvent.click(screen.getByRole("button", { name: "Force Confirm" }));
    await screen.findByText("This will overbook the lodge on the following dates:");
    fireEvent.click(screen.getByRole("button", { name: /Confirm Anyway/i }));

    await screen.findByText("Force-confirmed overbooked booking");
    expect(screen.getByText("New status: Payment Pending")).toBeTruthy();
    expect(screen.getByText("2026-07-01")).toBeTruthy();
    const auditLink = screen.getByRole("link", {
      name: /View critical audit record/i,
    });
    const auditHref = decodeURIComponent(auditLink.getAttribute("href") ?? "");
    expect(auditHref).toContain(`${adminHref("audit-log")}?`);
    expect(auditHref).toContain("eventType=waitlist.force_confirmed_overbook");
    expect(auditHref).toContain("severity=critical");
    expect(auditHref).toContain("q=booking-1");
  });

  it("focuses and scrolls the fixed participant retry without stranding Force Confirm", async () => {
    openAt("");
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/waitlist") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            entries: [waitlistEntry()],
            page: 1,
            pageSize: 25,
            total: 1,
          }),
        });
      }
      if (url === "/api/admin/bookings/booking-1/force-confirm") {
        return Promise.resolve({
          ok: false,
          json: async () => ({
            error:
              "The database update could not be completed because this booking or member changed. Reload before trying again. If a payment was involved, check its status before retrying.",
            code: "HOSTING_COVERAGE_PARTICIPANT_RETRY",
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Jane Doe");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("");
    const confirm = screen.getByRole("button", { name: "Force Confirm" });
    fireEvent.click(confirm);

    await screen.findByText(/database update could not be completed/i);
    await expectRecoveryAlertToHoldFocus(alert);
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    });
    expect(confirm).toBeEnabled();
  });

  it("restores Force Confirm after an unknown network outcome and supports retry", async () => {
    openAt("");
    let forceConfirmCalls = 0;
    let waitlistLoads = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/waitlist") {
        waitlistLoads += 1;
        return Promise.resolve({
          ok: true,
          json: async () => ({
            entries: waitlistLoads === 1 ? [waitlistEntry()] : [],
            page: 1,
            pageSize: 25,
            total: waitlistLoads === 1 ? 1 : 0,
          }),
        });
      }
      if (url === "/api/admin/bookings/booking-1/force-confirm") {
        forceConfirmCalls += 1;
        if (forceConfirmCalls === 1) {
          return Promise.reject(new Error("private network detail"));
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, status: "PAYMENT_PENDING" }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Jane Doe");
    const confirm = screen.getByRole("button", { name: "Force Confirm" });
    fireEvent.click(confirm);
    await screen.findByText(/could not verify whether this booking was force-confirmed/i);
    expect(confirm).toBeEnabled();
    await expectRecoveryAlertToHoldFocus(screen.getByRole("alert"));
    expect(screen.queryByText(/private network detail/i)).not.toBeInTheDocument();

    fireEvent.click(confirm);
    await screen.findByText("No waitlisted bookings match the current filters");
    await waitFor(() => expect(forceConfirmCalls).toBe(2));
  });

  it("handles an unreadable force-confirm response and restores the control", async () => {
    openAt("");
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/waitlist") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            entries: [waitlistEntry()],
            page: 1,
            pageSize: 25,
            total: 1,
          }),
        });
      }
      if (url === "/api/admin/bookings/booking-1/force-confirm") {
        return Promise.resolve({
          ok: false,
          json: async () => {
            throw new Error("private JSON detail");
          },
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Jane Doe");
    const confirm = screen.getByRole("button", { name: "Force Confirm" });
    fireEvent.click(confirm);

    await screen.findByText(/could not verify whether this booking was force-confirmed/i);
    expect(confirm).toBeEnabled();
    await expectRecoveryAlertToHoldFocus(screen.getByRole("alert"));
    expect(screen.queryByText(/private JSON detail/i)).not.toBeInTheDocument();
  });

  // ALP-589: the refusal is read without a bare `res.json()`. A JSON refusal
  // shows its own sentence; an HTML error page from the proxy is an unknown
  // outcome for a capacity write, never a JSON parse error.
  it.each([
    [404, () => Response.json({ error: "That record no longer exists." }, { status: 404 }), /That record no longer exists\./],
    [500, () => htmlErrorPage(500), /could not verify whether this booking was force-confirmed/i],
    [502, () => htmlErrorPage(502), /could not verify whether this booking was force-confirmed/i],
  ])("reads a %i force-confirm refusal without a parse error", async (_status, answer, shown) => {
    openAt("");
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/waitlist") {
        return Promise.resolve(
          Response.json({ entries: [waitlistEntry()], page: 1, pageSize: 25, total: 1 }),
        );
      }
      if (url === "/api/admin/bookings/booking-1/force-confirm") return Promise.resolve(answer());
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Jane Doe");
    fireEvent.click(screen.getByRole("button", { name: "Force Confirm" }));

    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(/JSON/)).not.toBeInTheDocument();
  });

  // ALP-589: the list load shows the route's sentence for a refusal it worded,
  // and the screen's own sentence for a dropped connection or an HTML page,
  // never the browser's "Failed to fetch".
  it.each([
    ["a worded refusal", () => Response.json({ error: "Waitlist is switched off." }, { status: 403 }), "Waitlist is switched off."],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch")), "Failed to load waitlist"],
    ["an HTML 502", () => htmlErrorPage(502), "Failed to load waitlist"],
  ])("shows the right sentence when the list load meets %s", async (_label, answer, shown) => {
    openAt("");
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input) === "/api/admin/waitlist") return Promise.resolve().then(answer);
      return Promise.reject(new Error(`Unexpected fetch: ${String(input)}`));
    });

    render(<AdminWaitlistPage />);

    expect(await screen.findAllByText(shown)).not.toHaveLength(0);
    expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
    expect(screen.queryByText(/JSON|Unexpected token/)).not.toBeInTheDocument();
  });

  it("retains the overbook retry context when the final confirmation fails", async () => {
    openAt("");
    let forceConfirmCalls = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/waitlist") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            entries: [waitlistEntry()],
            page: 1,
            pageSize: 25,
            total: 1,
          }),
        });
      }
      if (url === "/api/admin/bookings/booking-1/force-confirm") {
        forceConfirmCalls += 1;
        const requestBody = JSON.parse(String(init?.body ?? "{}")) as {
          allowOverbook?: boolean;
        };
        if (!requestBody.allowOverbook) {
          return Promise.resolve({
            ok: false,
            json: async () => ({
              error: "CAPACITY_EXCEEDED",
              overbookDates: ["2026-07-01"],
            }),
          });
        }
        return Promise.resolve({
          ok: false,
          json: async () => ({
            error:
              "The database update could not be completed because this booking or member changed. Reload before trying again. If a payment was involved, check its status before retrying.",
            code: "HOSTING_COVERAGE_PARTICIPANT_RETRY",
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<AdminWaitlistPage />);

    await screen.findByText("Jane Doe");
    fireEvent.click(screen.getByRole("button", { name: "Force Confirm" }));
    await screen.findByText("This will overbook the lodge on the following dates:");
    const retry = screen.getByRole("button", { name: /Confirm Anyway/i });
    fireEvent.click(retry);

    await screen.findByText(/database update could not be completed/i);
    expect(screen.getByText("This will overbook the lodge on the following dates:")).toBeInTheDocument();
    await waitFor(() => expect(retry).toBeEnabled());
    expect(forceConfirmCalls).toBe(2);
  });

  it("keeps date filters, page size, and pagination in the URL query", async () => {
    openAt("page=2&pageSize=10");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entries: [waitlistEntry()],
        page: 2,
        pageSize: 10,
        total: 30,
      }),
    });

    render(<AdminWaitlistPage />);
    await screen.findByText("Jane Doe");

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await ownAddressSettled();
    let nextPath = parseRouterPath(writes.last()!);
    expect(nextPath.pathname).toBe(adminHref("waitlist"));
    expect(nextPath.searchParams.get("page")).toBe("3");
    expect(nextPath.searchParams.get("pageSize")).toBe("10");

    // The address moved, so the list reloads before its controls return.
    fireEvent.change(await screen.findByLabelText("Page size"), {
      target: { value: "50" },
    });
    await ownAddressSettled();
    nextPath = parseRouterPath(writes.last()!);
    expect(nextPath.searchParams.get("page")).toBeNull();
    expect(nextPath.searchParams.get("pageSize")).toBe("50");

    fireEvent.change(await screen.findByLabelText("From"), {
      target: { value: "2026-08-01" },
    });
    fireEvent.change(screen.getByLabelText("To"), {
      target: { value: "2026-08-05" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await ownAddressSettled();
    nextPath = parseRouterPath(writes.last()!);
    expect(nextPath.searchParams.get("from")).toBe("2026-08-01");
    expect(nextPath.searchParams.get("to")).toBe("2026-08-05");
    expect(nextPath.searchParams.get("page")).toBeNull();
    expect(nextPath.searchParams.get("pageSize")).toBe("10");
  });
});

describe("Admin refund and credit review page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    openAt("", adminHref("refund-requests"));
    global.fetch = fetchMock as typeof fetch;
  });

  // #5295: writing the address already shown was a soft navigation that
  // dropped the page's <title> until the server streamed it back (#5155).
  it.each([
    ["no query", ""],
    // A filter alone: an empty later page would step back a page, a real change.
    ["a filter", "status=APPROVED"],
  ])("writes nothing when opened at its own address (%s), once after a filter change", async (_label, search) => {
    openAt(search, adminHref("refund-requests"));
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/admin/refund-requests?")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: [], page: 1, pageSize: 25, total: 0 }),
        });
      }
      if (url.startsWith("/api/admin/credit-approvals?")) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<RefundRequestsPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes.spy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Rejected" }));
    await waitFor(() => expect(writes.spy).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes.spy).toHaveBeenCalledTimes(1);
    expect(writes.addresses()).toContain(`${adminHref("refund-requests")}?status=REJECTED`);
  });

  it("links approved manual credits to the member credit ledger instead of showing raw ids", async () => {
    openAt("status=APPROVED");
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);

      if (url === "/api/admin/refund-requests?status=APPROVED&page=1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: [], page: 1, pageSize: 25, total: 0 }),
        });
      }

      if (url === "/api/admin/credit-approvals?status=APPROVED") {
        return Promise.resolve({
          ok: true,
          json: async () => [
            {
              id: "credit-request-1",
              memberId: "member-1",
              amountCents: 4000,
              description: "Manual correction",
              status: "APPROVED",
              createdAt: "2026-05-01T00:00:00.000Z",
              reviewedAt: "2026-05-02T00:00:00.000Z",
              member: {
                id: "member-1",
                firstName: "Jane",
                lastName: "Doe",
                email: "jane@example.com",
              },
              requestedBy: {
                id: "admin-1",
                firstName: "Alex",
                lastName: "Admin",
              },
              reviewedBy: {
                id: "admin-2",
                firstName: "Riley",
                lastName: "Reviewer",
              },
              approvedCredit: {
                id: "credit-opaque-1",
                createdAt: "2026-05-02T00:00:00.000Z",
              },
            },
          ],
        });
      }

      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<RefundRequestsPage />);

    await screen.findByText("Manual Credit Approvals");

    const ledgerLink = screen.getByRole("link", { name: /View credit ledger/i });
    const href = decodeURIComponent(ledgerLink.getAttribute("href") ?? "");
    expect(href).toContain(
      `${servedAdminPathname("/admin/members/member-1")}?returnTo=${adminHref("refund-requests")}?status=APPROVED#account-credit`
    );
    expect(screen.queryByText("credit-opaque-1")).toBeNull();
  });

  it("disables refund and credit review actions for finance view-only access", async () => {
    openAt("");
    mocks.sessionUser = {
      id: "admin-readonly",
      role: "ADMIN",
      accessRoles: [{ role: "ADMIN_READONLY" }],
    };
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);

      if (url === "/api/admin/refund-requests?status=PENDING&page=1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: [
              {
                id: "refund-1",
                bookingId: "booking-1",
                memberId: "member-1",
                reason: "Weather closure",
                requestedAmountCents: 2000,
                status: "PENDING",
                adminNotes: null,
                approvedAmountCents: null,
                reviewedAt: null,
                createdAt: "2026-07-01T00:00:00.000Z",
                booking: {
                  id: "booking-1",
                  checkIn: "2026-08-01T00:00:00.000Z",
                  checkOut: "2026-08-03T00:00:00.000Z",
                  finalPriceCents: 10000,
                  status: "CANCELLED",
                  creditsFromCancellation: [],
                  appealCeilingCents: 10000, // #4124: the list route's `refundAppealCeilingParts`
                  payment: {
                    source: INTERNET_BANKING_PAYMENT_SOURCE,
                    status: "SUCCEEDED",
                    amountCents: 10000,
                    refundedAmountCents: 0,
                    stripePaymentIntentId: "pi_123",
                  },
                },
                member: {
                  id: "member-1",
                  firstName: "Jane",
                  lastName: "Doe",
                  email: "jane@example.com",
                },
              },
            ],
          }),
        });
      }

      if (url === "/api/admin/credit-approvals?status=PENDING") {
        return Promise.resolve({
          ok: true,
          json: async () => [
            {
              id: "credit-request-1",
              memberId: "member-2",
              amountCents: 3000,
              grantAccount: "GOODWILL",
              description: "Manual correction",
              status: "PENDING",
              createdAt: "2026-07-01T00:00:00.000Z",
              reviewedAt: null,
              member: {
                id: "member-2",
                firstName: "Rangi",
                lastName: "Smith",
                email: "rangi@example.com",
              },
              requestedBy: {
                id: "admin-1",
                firstName: "Alex",
                lastName: "Admin",
              },
              reviewedBy: null,
              approvedCredit: null,
            },
          ],
        });
      }

      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<RefundRequestsPage />);

    expect(
      await screen.findByText(/can view refund appeals, credit approvals and opening credits/i),
    ).toBeTruthy();
    expect((await screen.findByText("Refund or credit:")).parentElement?.textContent).toBe("Refund or credit: $0.00");
    expect(screen.getByRole("button", { name: /Review/ })).toBeDisabled();
    const creditSection = screen
      .getByText("Manual Credit Approvals")
      .closest("section");
    expect(creditSection).toBeTruthy();
    expect(
      within(creditSection as HTMLElement).getByRole("button", {
        name: /^Approve/,
      }),
    ).toBeDisabled();
    expect(
      within(creditSection as HTMLElement).getByRole("button", {
        name: /^Reject$/,
      }),
    ).toBeDisabled();
  });
  /*
    #3372 — the rendered half of #3340. The card's first money figure is the
    GROSS capture, which is right beside a net "Remaining", but it was labelled
    "Paid:" — the word that in the live incident read as "what the club holds".
    The label now says which figure it is; the figures themselves are unchanged.
  */
  it.each([
    [CARD_PAYMENT_SOURCE, 0, "To card: $65.00", "As credit: $0.00"],
    [INTERNET_BANKING_PAYMENT_SOURCE, 0, "Refund or credit: $65.00", "As credit: $0.00"],
    [INTERNET_BANKING_PAYMENT_SOURCE, 4000, "Refund or credit: $25.00", "As credit: $40.00"],
    [INTERNET_BANKING_PAYMENT_SOURCE, 6500, "Refund or credit: $0.00", "As credit: $65.00"],
    [INTERNET_BANKING_PAYMENT_SOURCE, 7000, "Refund or credit: $0.00", "As credit: $70.00"],
  ] as const)("shows gross, remaining and %s settlement with %i held", async (source, held, refundLine, creditLine) => {
    openAt("");
    mocks.sessionUser = {
      id: "admin-2",
      role: "ADMIN",
      accessRoles: [{ role: "ADMIN" }],
    };
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/refund-requests?status=PENDING&page=1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: [
              {
                id: "refund-1",
                bookingId: "booking-1",
                memberId: "member-1",
                reason: "Weather closure",
                requestedAmountCents: 2000,
                status: "PENDING",
                adminNotes: null,
                approvedAmountCents: null,
                reviewedAt: null,
                createdAt: "2026-07-01T00:00:00.000Z",
                booking: {
                  id: "booking-1",
                  checkIn: "2026-08-01T00:00:00.000Z",
                  checkOut: "2026-08-03T00:00:00.000Z",
                  finalPriceCents: 13000,
                  status: "CANCELLED",
                  creditsFromCancellation: held ? [{ amountCents: held, description: "Cancellation refund for booking booking-1" }] : [],
                  appealCeilingCents: 6500, // #4124: the list route's `refundAppealCeilingParts`
                  // The #3340 booking: $130.00 captured, $65.00 refunded.
                  payment: {
                    source,
                    status: "PARTIALLY_REFUNDED",
                    amountCents: 13000,
                    refundedAmountCents: 6500,
                    stripePaymentIntentId: "pi_123",
                  },
                },
                member: {
                  id: "member-1",
                  firstName: "Jane",
                  lastName: "Doe",
                  email: "jane@example.com",
                },
              },
            ],
          }),
        });
      }
      if (url === "/api/admin/credit-approvals?status=PENDING") {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<RefundRequestsPage />);

    const grossPaid = (await screen.findByText("Gross paid:")).parentElement;
    expect(grossPaid).toHaveTextContent("Gross paid: $130.00");
    // The net beside it says what it is: what can still be refunded.
    const remaining = screen.getByText("Remaining refundable:").parentElement;
    expect(remaining).toHaveTextContent("Remaining refundable: $65.00");
    // The bare words are gone, not merely supplemented.
    expect(screen.queryByText("Paid:")).toBeNull();
    expect(screen.queryByText("Remaining:")).toBeNull();
    expect(screen.getByText(/^(To card|Refund or credit):$/).parentElement?.textContent).toBe(refundLine);
    expect(screen.getByText("As credit:").parentElement?.textContent).toBe(creditLine);

    // Display only (#3372 acceptance): rendering the page sends nothing but
    // reads.
    expect(fetchMock).toHaveBeenCalled();
    for (const [, init] of fetchMock.mock.calls) {
      const method = (init as RequestInit | undefined)?.method ?? "GET";
      expect(method).toBe("GET");
    }
  });

  /*
    #2932 review. `startRefundReview` had an `if (payment)` with no `else`, so
    opening a review for a request whose booking has no payment showed the
    amount prefilled for the request reviewed BEFORE it. The server refuses that
    amount, so it was an interface wart rather than a money leak - but it is a
    money box, and the number in it was another member's.

    The ceiling was also derived by hand here, `amountCents - refundedAmountCents`
    in two places, while the approve route decides by
    `getRemainingRefundableCents`. A payment that never captured therefore
    offered a ceiling the server would refuse, and a refund larger than the
    capture could show a negative one. Both places route through the helper now,
    which is what makes the middle request below read $0.00.
  */
  it("clears the refund amount when the next request has nothing refundable", async () => {
    openAt("");
    mocks.sessionUser = {
      id: "admin-2",
      role: "ADMIN",
      accessRoles: [{ role: "ADMIN" }],
    };

    const refundRequest = (
      id: string,
      payment: Record<string, unknown> | null,
    ) => ({
      id,
      bookingId: `booking-${id}`,
      memberId: `member-${id}`,
      reason: "Weather closure",
      requestedAmountCents: null,
      status: "PENDING",
      adminNotes: null,
      approvedAmountCents: null,
      reviewedAt: null,
      createdAt: "2026-07-01T00:00:00.000Z",
      booking: {
        id: `booking-${id}`,
        checkIn: "2026-08-01T00:00:00.000Z",
        checkOut: "2026-08-03T00:00:00.000Z",
        finalPriceCents: 10000,
        status: "CANCELLED",
        noEmails: false,
        creditsFromCancellation: [],
        // #4124: the list route's `refundAppealCeilingParts` of this payment.
        appealCeilingCents: refundAppealCeilingParts(payment && ({ ...payment, recoveryOperations: [], refunds: [] } as never), []).ceilingCents,
        payment,
      },
      member: {
        id: `member-${id}`,
        firstName: "Jane",
        lastName: id,
        email: `${id}@example.com`,
      },
    });

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/refund-requests?status=PENDING&page=1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: [
              refundRequest("captured", {
                source: CARD_PAYMENT_SOURCE,
                status: "SUCCEEDED",
                amountCents: 10000,
                refundedAmountCents: 0,
                stripePaymentIntentId: "pi_123",
              }),
              // Money was never taken, so nothing is refundable - even though a
              // hand subtraction of the two cent columns says $100.00.
              refundRequest("uncaptured", {
                source: INTERNET_BANKING_PAYMENT_SOURCE,
                status: "PENDING",
                amountCents: 10000,
                refundedAmountCents: 0,
                stripePaymentIntentId: null,
              }),
              refundRequest("unpaid", null),
            ],
            page: 1,
            pageSize: 25,
            total: 3,
          }),
        });
      }
      if (url === "/api/admin/credit-approvals?status=PENDING") {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    render(<RefundRequestsPage />);

    await screen.findByText("Jane unpaid");
    expect(screen.getAllByText(/^(To card|Refund or credit):$/).map((label) => label.parentElement?.textContent))
      .toEqual(["To card: $0.00", "Refund or credit: $0.00"]);
    const amountBox = () =>
      screen.getByRole("textbox", { name: /Refund Amount/i }) as HTMLInputElement;

    /*
      Only one review panel is open at a time, and the request being reviewed
      hides its own Review button - so the remaining buttons shift. `expected`
      pins the whole remaining list at each step, so the walk below fails saying
      the ordering moved rather than silently clicking a different card.
    */
    const whoseCard = (button: HTMLElement) =>
      [...screen.getAllByText(/^Jane (captured|uncaptured|unpaid)$/)]
        .reverse()
        .find(
          (heading) =>
            heading.compareDocumentPosition(button) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        )?.textContent;

    const review = async (who: string, expected: string[]) => {
      const buttons = await screen.findAllByRole("button", { name: "Review" });
      expect(buttons.map(whoseCard)).toEqual(
        expected.map((name) => `Jane ${name}`),
      );
      fireEvent.click(buttons[expected.indexOf(who)] as HTMLElement);
    };

    await review("captured", ["captured", "uncaptured", "unpaid"]);
    expect(amountBox().value).toBe("100.00");
    expect(screen.getByText("Max refundable: $100.00")).toBeTruthy();

    // No payment row at all: the box is emptied, not left holding $100.00.
    await review("unpaid", ["uncaptured", "unpaid"]);
    expect(amountBox().value).toBe("");
    expect(screen.getByText("Max refundable: $0.00")).toBeTruthy();

    // A payment that never captured: same answer, and it is the one a hand
    // subtraction of the cent columns got wrong.
    await review("uncaptured", ["captured", "uncaptured"]);
    expect(amountBox().value).toBe("");
    expect(screen.getByText("Max refundable: $0.00")).toBeTruthy();
  });

  /** Paid 200, refunded 75 at cancel, a 50 edit refund still open: one pending appeal, ceiling 75. */
  function mockEditedPendingAppeal(appealCardRefundOwedCents = 0) {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/refund-requests?status=PENDING&page=1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: [
              {
                id: "edited",
                bookingId: "booking-edited",
                memberId: "member-edited",
                reason: "Weather closure",
                requestedAmountCents: null,
                status: "PENDING",
                adminNotes: null,
                approvedAmountCents: null,
                reviewedAt: null,
                createdAt: "2026-07-01T00:00:00.000Z",
                booking: {
                  id: "booking-edited",
                  checkIn: "2026-08-01T00:00:00.000Z",
                  checkOut: "2026-08-03T00:00:00.000Z",
                  finalPriceCents: 15000,
                  status: "CANCELLED",
                  noEmails: false,
                  creditsFromCancellation: [],
                  appealCeilingCents: 7500, // #4124: the list route's `refundAppealCeilingParts`
                  appealCardRefundOwedCents,
                  payment: {
                    status: "PARTIALLY_REFUNDED",
                    amountCents: 20000,
                    refundedAmountCents: 7500,
                    stripePaymentIntentId: null,
                  },
                },
                member: { id: "member-edited", firstName: "Jane", lastName: "edited", email: "e@example.com" },
              },
            ],
            page: 1,
            pageSize: 25,
            total: 1,
          }),
        });
      }
      if (url === "/api/admin/credit-approvals?status=PENDING") {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
  }

  // #3827 (`INV-PAY-117`): the ceiling the screen offers is the one the approve
  // route enforces - the remaining refundable cash LESS the edit refunds still
  // promised back by bank transfer. Paid 200, refunded 75 at cancel, a 50 edit
  // refund still open: 75, not the gross 125.
  it("offers the ceiling net of open edit refunds, the figure the approve route caps at", async () => {
    openAt("");
    mocks.sessionUser = { id: "admin-2", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] };
    mockEditedPendingAppeal();

    render(<RefundRequestsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));

    expect((screen.getByRole("textbox", { name: /Refund Amount/i }) as HTMLInputElement).value).toBe("75.00");
    expect(screen.getByText("Max refundable: $75.00")).toBeTruthy();
    // #3372 x #3827: the card's net figure is that same ceiling, beside the
    // gross capture labelled as gross.
    expect(screen.getByText("Remaining refundable:").parentElement).toHaveTextContent("Remaining refundable: $75.00");
    expect(screen.getByText("Gross paid:").parentElement).toHaveTextContent("Gross paid: $200.00");
  });

  // #4124: a card refund not yet made is netted from the ceiling, and the
  // officer is told why it is lower, and where that refund is tracked.
  it("says under the ceiling how much of it is a card refund not yet made", async () => {
    openAt("");
    mocks.sessionUser = { id: "admin-2", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] };
    mockEditedPendingAppeal(2500);

    render(<RefundRequestsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));

    expect(screen.getByText("Max refundable: $75.00")).toBeTruthy();
    const note = screen.getByText("Less $25.00 of card refund not yet made for this payment (retrying, or stopped and listed on Stuck states).");
    // The note and the maximum describe the amount box.
    const limits = document.getElementById("approvedAmountLimits");
    expect(limits?.contains(note)).toBe(true);
    expect(screen.getByRole("textbox", { name: /Refund Amount/i }).getAttribute("aria-describedby")).toContain("approvedAmountLimits");
  });

  it("CONTROL: shows no card refund line when none was netted", async () => {
    openAt("");
    mocks.sessionUser = { id: "admin-2", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] };
    mockEditedPendingAppeal(0);

    render(<RefundRequestsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));

    expect(screen.getByText("Max refundable: $75.00")).toBeTruthy();
    expect(screen.queryByText(/card refund not yet made/)).toBeNull();
  });

  /*
    #3956 round 3: while the group cancellation's own refund to the organiser's
    card is still being made, the ceiling is zero only for now. The screen says
    so, rather than "Max refundable $0.00", which an officer would decline on.
  */
  it("says a group joiner's appeal waits on the group refund, not that nothing is left", async () => {
    openAt("");
    mocks.sessionUser = { id: "admin-2", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] };
    const waitingRequest = (pending: boolean) => ({
      id: "joiner",
      bookingId: "booking-joiner",
      memberId: "member-joiner",
      reason: "Weather closure",
      requestedAmountCents: null,
      status: "PENDING",
      adminNotes: null,
      approvedAmountCents: null,
      reviewedAt: null,
      createdAt: "2026-07-01T00:00:00.000Z",
      booking: {
        id: "booking-joiner",
        checkIn: "2026-08-01T00:00:00.000Z",
        checkOut: "2026-08-03T00:00:00.000Z",
        finalPriceCents: 15000,
        status: "CANCELLED",
        noEmails: false,
        creditsFromCancellation: [],
        appealCeilingCents: 15000, // #4124: the list route's `refundAppealCeilingParts`
        // #4124 delta review: a card refund owed on the child's own payment is
        // already in the organiser cap's room, so no "Less ..." line here.
        appealCardRefundOwedCents: 2_500,
        payment: { status: "SUCCEEDED", amountCents: 15000, refundedAmountCents: 0, stripePaymentIntentId: null },
        organiserCardMaxRefundableCents: pending ? 0 : 4_000,
        organiserCardCombinedRefundPending: pending,
      },
      member: { id: "member-joiner", firstName: "Jo", lastName: "Joiner", email: "j@example.com" },
    });
    for (const pending of [true, false]) {
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/admin/refund-requests?status=PENDING&page=1") {
          return Promise.resolve({
            ok: true,
            json: async () => ({ data: [waitingRequest(pending)], page: 1, pageSize: 25, total: 1 }),
          });
        }
        if (url === "/api/admin/credit-approvals?status=PENDING") {
          return Promise.resolve({ ok: true, json: async () => [] });
        }
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      });

      const view = render(<RefundRequestsPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Review" }));

      if (pending) {
        expect(
          screen.getByText(
            "The group cancellation's refund to the organiser's card is still being made or reconciled. Approve this once it is made.",
          ),
        ).toBeTruthy();
        expect(screen.queryByText(/Max refundable/)).toBeNull();
        expect(screen.getByText("Remaining refundable:").parentElement).toHaveTextContent(
          "Remaining refundable: Waiting for the group refund",
        );
      } else {
        expect(screen.getByText("Max refundable: $40.00")).toBeTruthy();
        expect(screen.queryByText(/still being made or reconciled/)).toBeNull();
        expect(screen.getByText("Refunded to the group organiser's card; the most that payment can still return for this booking.")).toBeTruthy();
        expect(screen.queryByText(/card refund not yet made/)).toBeNull();
      }
      view.unmount();
    }
  });
});

/*
  #4117 (`INV-PAY-128`): an approved appeal's card refund may not be made in
  full - Stripe refused a part, or a part could not be sent - and that part is
  queued for retry. The screen says so, rather than "approved and processed",
  and its Refunded figure is what was actually refunded.
*/
describe("an approved appeal whose card refund is still partly owed (#4117)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    openAt("", adminHref("refund-requests"));
    global.fetch = fetchMock as typeof fetch;
    mocks.sessionUser = { id: "admin-2", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] };
  });

  function appeal(overrides: Record<string, unknown>) {
    return {
      id: "refund-1",
      bookingId: "booking-1",
      memberId: "member-1",
      reason: "Weather closure",
      requestedAmountCents: 2500,
      status: "PENDING",
      adminNotes: null,
      approvedAmountCents: null,
      reviewedAt: null,
      createdAt: "2026-07-01T00:00:00.000Z",
      booking: {
        id: "booking-1",
        checkIn: "2026-08-01T00:00:00.000Z",
        checkOut: "2026-08-03T00:00:00.000Z",
        finalPriceCents: 10000,
        status: "CANCELLED",
        noEmails: false,
        creditsFromCancellation: [],
        appealCeilingCents: 10000, // #4124: the list route's `refundAppealCeilingParts`
        payment: { status: "SUCCEEDED", amountCents: 10000, refundedAmountCents: 0, stripePaymentIntentId: "pi_1" },
      },
      member: { id: "member-1", firstName: "Jane", lastName: "Doe", email: "jane@example.com" },
      ...overrides,
    };
  }

  function serve(status: string, rows: unknown[], put?: unknown) {
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `/api/admin/refund-requests?status=${status}&page=1`) {
        return Promise.resolve({ ok: true, json: async () => ({ data: rows, page: 1, pageSize: 25, total: rows.length }) });
      }
      if (url === `/api/admin/credit-approvals?status=${status}`) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      if (url === "/api/admin/refund-requests/refund-1" && init?.method === "PUT") {
        return Promise.resolve({ ok: true, json: async () => put });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
  }

  it("shows Refunded as what was made, and the part still queued for retry", async () => {
    openAt("status=APPROVED");
    serve("APPROVED", [
      appeal({ status: "APPROVED", approvedAmountCents: 2500, reviewedAt: "2026-07-02T00:00:00.000Z", cardRefundState: "retrying", cardRefundOwedCents: 1000 }),
    ]);

    render(<RefundRequestsPage />);

    expect((await screen.findByText("Refunded:")).parentElement).toHaveTextContent("Refunded: $15.00");
    expect(screen.getByText("$10.00 of the card refund is queued for retry.")).toBeTruthy();
  });

  it.each([
    [{ cardRefundState: "dead", cardRefundOwedCents: 1000 }, "$15.00", "$10.00 of the card refund is still owed, and is not being retried."],
    [
      { cardRefundState: "not_queued", cardRefundOwedCents: 2500, cardRefundRefusedCents: 1500, cardRefundUnansweredCents: 1000 },
      "$0.00",
      "This card refund could not be queued for retry. $15.00 was refused by Stripe, so it certainly did not go back: refund it another way. $10.00 got no answer from Stripe and may have been made: check the payment in Stripe before refunding it another way. A refund made another way does not show here: check and record it.",
    ],
    [{ cardRefundState: "made", cardRefundOwedCents: 0, handBackOwedCents: 500 }, "$20.00", "$5.00 is still to be refunded by bank transfer."],
    [{ cardRefundState: "made", cardRefundOwedCents: 0, handBackDismissedCents: 700 }, "$18.00", "$7.00 was not refunded: its bank-transfer task was dismissed."],
    // #5740: the member declined it, said once.
    [{ cardRefundState: "made", cardRefundOwedCents: 0, handBackDismissedCents: 700, handBackDeclinedCents: 700 }, "$18.00", "$7.00 was declined by the person it was owed to, so its bank transfer was not sent."],
  ])("an appeal %o: Refunded %s, and says what is still owed", async (outcome, refunded, line) => {
    openAt("status=APPROVED");
    serve("APPROVED", [appeal({ status: "APPROVED", approvedAmountCents: 2500, reviewedAt: "2026-07-02T00:00:00.000Z", ...outcome })]);

    render(<RefundRequestsPage />);

    expect((await screen.findByText("Refunded:")).parentElement).toHaveTextContent(`Refunded: ${refunded}`);
    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.queryByText(/queued for retry\.$/)).toBeNull();
  });

  it("an appeal refunded in full shows the whole amount and no retry line", async () => {
    openAt("status=APPROVED");
    serve("APPROVED", [appeal({ status: "APPROVED", approvedAmountCents: 2500, reviewedAt: "2026-07-02T00:00:00.000Z", cardRefundOwedCents: 0 })]);

    render(<RefundRequestsPage />);

    expect((await screen.findByText("Refunded:")).parentElement).toHaveTextContent("Refunded: $25.00");
    expect(screen.queryByText(/queued for retry/)).toBeNull();
  });

  it.each([
    [{ cardRefundOwedCents: 1000, cardRefundQueued: true }, "Refund approved; $10.00 is queued for retry"],
    [{ cardRefundOwedCents: 0, cardRefundQueued: true }, "Refund approved and processed"],
    [
      { cardRefundOwedCents: 2500, cardRefundQueued: false, cardRefundRefusedCents: 1500, cardRefundUnansweredCents: 1000 },
      "Refund approved, but its card refund could not be queued for retry. $15.00 was refused by Stripe, so it certainly did not go back: refund it another way. $10.00 got no answer from Stripe and may have been made: check the payment in Stripe before refunding it another way.",
    ],
  ])("after approving, the toast reads the route's answer %o", async (answer, toast) => {
    openAt("");
    serve("PENDING", [appeal({})], { ...appeal({ status: "APPROVED", approvedAmountCents: 2500 }), ...answer });

    render(<RefundRequestsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve & Refund" }));
    fireEvent.click(await screen.findByRole("button", { name: "Approve and email member" }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(toast));
  });

  // #4966: the email-choice dialog is the last step before the money moves.
  describe("the approve dialog", () => {
    const refundPuts = () =>
      fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT");

    async function openApproveDialog(amount: string) {
      render(<RefundRequestsPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Review" }));
      fireEvent.change(screen.getByRole("textbox", { name: /Refund Amount/i }), {
        target: { value: amount },
      });
      fireEvent.click(screen.getByRole("button", { name: "Approve & Refund" }));
      return screen.findByRole("dialog");
    }

    it("repeats the amount typed, as money, and refunds exactly that many cents", async () => {
      openAt("");
      serve("PENDING", [appeal({})], {
        ...appeal({ status: "APPROVED", approvedAmountCents: 1250 }),
        cardRefundOwedCents: 0,
        cardRefundQueued: true,
      });

      const dialog = await openApproveDialog("12.5");

      expect(within(dialog).getByTestId("refund-appeal-confirm-amount")).toHaveTextContent(
        "Refund amount: $12.50",
      );
      fireEvent.click(within(dialog).getByRole("button", { name: "Approve without emailing" }));

      await waitFor(() => expect(refundPuts()).toHaveLength(1));
      const body = JSON.parse(String((refundPuts()[0]![1] as RequestInit).body));
      expect(body.approvedAmountCents).toBe(1250);
      expect(body.notifyMember).toBe(false);
    });

    it("Go back closes it with no request and keeps the typed amount", async () => {
      openAt("");
      serve("PENDING", [appeal({})]);

      const dialog = await openApproveDialog("50.00");
      fireEvent.click(within(dialog).getByRole("button", { name: "Go back" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(refundPuts()).toHaveLength(0);
      expect(
        (screen.getByRole("textbox", { name: /Refund Amount/i }) as HTMLInputElement).value,
      ).toBe("50.00");
    });

    it("shows no amount when rejecting", async () => {
      openAt("");
      serve("PENDING", [appeal({})]);

      render(<RefundRequestsPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Review" }));
      fireEvent.click(screen.getByRole("button", { name: "Reject" }));

      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByTestId("refund-appeal-confirm-amount")).toBeNull();
    });
  });
});

/*
  #4960 / INV-OPS-020: refund appeals are capped at 25 a page by their route.
  The list asks for a page, shows the total, keeps the page in the URL, and
  goes back to page 1 when the filter changes. Credit approvals stay unbounded.
*/
describe("refund appeal paging (#4960)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = fetchMock as typeof fetch;
    openAt("", adminHref("refund-requests"));
    mocks.sessionUser = { id: "admin-2", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] };
  });

  const appeal = {
    id: "refund-1",
    bookingId: "booking-1",
    memberId: "member-1",
    reason: "Weather closure",
    status: "PENDING",
    requestedAmountCents: 2500,
    adminNotes: null,
    approvedAmountCents: null,
    reviewedAt: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    booking: {
      id: "booking-1",
      checkIn: "2026-08-01T00:00:00.000Z",
      checkOut: "2026-08-03T00:00:00.000Z",
      finalPriceCents: 10000,
      status: "CANCELLED",
      noEmails: false,
      creditsFromCancellation: [],
      appealCeilingCents: 10000,
      payment: { status: "SUCCEEDED", amountCents: 10000, refundedAmountCents: 0, stripePaymentIntentId: "pi_1" },
    },
    member: { id: "member-1", firstName: "Jane", lastName: "Doe", email: "jane@example.com" },
  };

  function serveRefunds(total: number) {
    const refundUrls: URL[] = [];
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/admin/refund-requests") {
        refundUrls.push(url);
        const page = Number(url.searchParams.get("page"));
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: [appeal], page, pageSize: 25, total, totalPages: Math.ceil(total / 25) }),
        });
      }
      if (url.pathname === "/api/admin/credit-approvals") {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    return refundUrls;
  }

  it("asks for a page, shows the total, steps pages and restarts on a filter change", async () => {
    const refundUrls = serveRefunds(40);
    render(<RefundRequestsPage />);

    expect(await screen.findByText("Showing 1–25 of 40")).toBeInTheDocument();
    expect(refundUrls[0].searchParams.get("page")).toBe("1");
    // The badge counts every pending appeal, not the rows on this page.
    expect(screen.getByText("40")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByText("Showing 26–40 of 40")).toBeInTheDocument();
    expect(refundUrls.at(-1)!.searchParams.get("page")).toBe("2");
    await waitFor(() =>
      expect(writes.last()).toBe(`${adminHref("refund-requests")}?page=2`),
    );

    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    expect(await screen.findByText("Showing 1–25 of 40")).toBeInTheDocument();
    expect(refundUrls.at(-1)!.searchParams.get("page")).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await screen.findByText("Showing 26–40 of 40");
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    await waitFor(() => expect(refundUrls.at(-1)!.searchParams.get("status")).toBe("ALL"));
    expect(refundUrls.at(-1)!.searchParams.get("page")).toBe("1");
  });

  it("shows the total line when every appeal fits on one page", async () => {
    serveRefunds(1);
    render(<RefundRequestsPage />);
    expect(await screen.findByText("Showing 1–1 of 1")).toBeInTheDocument();
  });

  it("opens on the page the URL names", async () => {
    openAt("page=2");
    const refundUrls = serveRefunds(40);
    render(<RefundRequestsPage />);
    expect(await screen.findByText("Showing 26–40 of 40")).toBeInTheDocument();
    expect(refundUrls[0].searchParams.get("page")).toBe("2");
  });

  /*
    The page-2 read is held while the officer goes back to page 1. Its late
    answer must not put page 2's rows under page 1's pager or end the loading
    state of the read now shown, and the pager is the same focused button
    through the load (INV-OPS-020).
  */
  function serveSlowSecondPage(outcome: "rows" | "failure") {
    const slow: { release?: () => void } = {};
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/admin/credit-approvals") {
        return { ok: true, json: async () => [] };
      }
      const page = Number(url.searchParams.get("page"));
      if (page === 2) {
        await new Promise<void>((resolve) => {
          slow.release = resolve;
        });
        if (outcome === "failure") return { ok: false, json: async () => ({}) };
      }
      const row = { ...appeal, id: `refund-${page}`, member: { ...appeal.member, firstName: `Page${page}` } };
      return { ok: true, json: async () => ({ data: [row], page, pageSize: 25, total: 100, totalPages: 4 }) };
    });
    return slow;
  }

  it("keeps the pager focused through a load and ignores a slower read for a page left", async () => {
    const slow = serveSlowSecondPage("rows");
    render(<RefundRequestsPage />);
    expect(await screen.findByText("Showing 1–25 of 100")).toBeInTheDocument();

    const next = screen.getByRole("button", { name: "Next page" });
    next.focus();
    fireEvent.click(next);
    await waitFor(() => expect(slow.release).toBeDefined());
    expect(screen.getByRole("button", { name: "Next page" })).toBe(next);
    expect(document.activeElement).toBe(next);

    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    expect(await screen.findByText(/Page1 Doe/)).toBeInTheDocument();

    slow.release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(/Page2 Doe/)).not.toBeInTheDocument();
    expect(screen.getByText(/Page1 Doe/)).toBeInTheDocument();
    expect(screen.getByText("Showing 1–25 of 100")).toBeInTheDocument();
  });

  it("#5361: a failed second-page read drops page 1's appeals and range", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/admin/credit-approvals") {
        return { ok: true, json: async () => [] };
      }
      const page = Number(url.searchParams.get("page"));
      if (page === 2) return { ok: false, json: async () => ({}) };
      const row = { ...appeal, member: { ...appeal.member, firstName: "Page1" } };
      return { ok: true, json: async () => ({ data: [row], page, pageSize: 25, total: 100, totalPages: 4 }) };
    });
    render(<RefundRequestsPage />);
    expect(await screen.findByText(/Page1 Doe/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));

    expect(await screen.findByText("Failed to load review queue")).toBeInTheDocument();
    expect(screen.queryByText(/Page1 Doe/)).not.toBeInTheDocument();
    expect(screen.getByText("Page 2 of 4")).toBeInTheDocument();
    expect(screen.queryByText(/^Showing /)).not.toBeInTheDocument();
  });

  // PR #5658 review: a failed read is said with the shared "Try again" in place
  // of the list; there is no Dismiss that would leave a blank screen.
  it("#5361: a failed first read says so and Try again reads it again", async () => {
    let refundReads = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/admin/credit-approvals") {
        return { ok: true, json: async () => [] };
      }
      if (url.pathname !== "/api/admin/refund-requests") return { ok: true, json: async () => ({}) };
      refundReads += 1;
      if (refundReads === 1) return { ok: false, json: async () => ({}) };
      const row = { ...appeal, member: { ...appeal.member, firstName: "Page1" } };
      return { ok: true, json: async () => ({ data: [row], page: 1, pageSize: 25, total: 100, totalPages: 4 }) };
    });
    render(<RefundRequestsPage />);

    expect(await screen.findByText("Failed to load review queue")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
    expect(screen.queryByText(/refund appeals or credit approvals found/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/Page1 Doe/)).toBeInTheDocument();
    expect(screen.queryByText("Failed to load review queue")).not.toBeInTheDocument();
    expect(screen.getByText("Showing 1–25 of 100")).toBeInTheDocument();
    expect(refundReads).toBe(2);
  });

  it("#5361: a failed second page can be tried again from that page", async () => {
    let secondPageReads = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/admin/credit-approvals") {
        return { ok: true, json: async () => [] };
      }
      const page = Number(url.searchParams.get("page"));
      if (page === 2) {
        secondPageReads += 1;
        if (secondPageReads === 1) return { ok: false, json: async () => ({}) };
      }
      const row = { ...appeal, id: `refund-${page}`, member: { ...appeal.member, firstName: `Page${page}` } };
      return { ok: true, json: async () => ({ data: [row], page, pageSize: 25, total: 100, totalPages: 4 }) };
    });
    render(<RefundRequestsPage />);
    await screen.findByText(/Page1 Doe/);

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByText("Failed to load review queue")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/Page2 Doe/)).toBeInTheDocument();
    expect(screen.getByText("Showing 26–50 of 100")).toBeInTheDocument();
    expect(screen.queryByText("Failed to load review queue")).not.toBeInTheDocument();
    expect(secondPageReads).toBe(2);
  });

  it("never lets a slower failed read for a page left show its error", async () => {
    const slow = serveSlowSecondPage("failure");
    render(<RefundRequestsPage />);
    await screen.findByText("Showing 1–25 of 100");

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(slow.release).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    expect(await screen.findByText(/Page1 Doe/)).toBeInTheDocument();

    slow.release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Failed to load review queue")).not.toBeInTheDocument();
    expect(screen.getByText(/Page1 Doe/)).toBeInTheDocument();
  });
});

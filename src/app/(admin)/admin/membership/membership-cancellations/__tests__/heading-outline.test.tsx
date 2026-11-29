// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * Cancellation Requests' heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the page's h1 and one level 2 per tab. On the Requests tab
 * the archive and cancellation queues are each a level 3 under "Requests", and
 * each cancellation request a level 4 inside its queue. The Settings tab adds
 * no heading under its own. The page, both queues and the settings panel
 * render for real; only the session, the router and the API are answered here.
 */

const officer = vi.hoisted(() => ({ membership: "edit" as "edit" | "view" }));
const location = vi.hoisted(() => ({ search: "" }));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: officer.membership,
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));

// One router for every render, as Next's is (#5295).
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/membership/membership-cancellations",
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(location.search),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import MembershipCancellationsPage from "../page";

const OTHER_ADMIN = { id: "admin-2", name: "Other Admin", email: "other@example.org" };

const CANCELLATION = {
  id: "cancellation-00000001",
  status: "REQUESTED",
  reason: "Moving overseas",
  adminNote: null,
  submittedAt: "2026-06-01T00:00:00.000Z",
  reviewedAt: null,
  completedAt: null,
  requestedBy: OTHER_ADMIN,
  reviewedBy: null,
  participants: [
    {
      id: "participant-1",
      memberId: "member-1",
      name: "Ada Lovelace",
      email: "ada@example.org",
      ageTier: "ADULT",
      active: true,
      canLogin: true,
      cancelledAt: null,
      status: "CONFIRMED",
      reason: null,
      adminNote: null,
      confirmationTokenExpiresAt: null,
      confirmedAt: "2026-06-02T00:00:00.000Z",
      declinedAt: null,
      reviewedAt: null,
      cancelledAtParticipant: null,
      reviewedBy: null,
      blockers: [],
      sharedInvoiceNotice: null,
      invoiceCheckSkipped: false,
      holdsPrivilegedAccess: false,
      accountType: "user",
      includedWithoutOwnOrSecondAdultConfirmation: false,
    },
  ],
};

const ARCHIVE = {
  id: "archive-1",
  memberId: "member-2",
  action: "ARCHIVE",
  status: "REQUESTED",
  reason: "Duplicate record",
  reviewNote: null,
  requestedAt: "2026-06-01T00:00:00.000Z",
  reviewedAt: null,
  processedAt: null,
  requestedBy: OTHER_ADMIN,
  reviewedBy: null,
  member: {
    id: "member-2",
    name: "Grace Hopper",
    email: "grace@example.org",
    active: true,
    canLogin: true,
    cancelledAt: null,
    archivedAt: null,
    archivedReason: null,
  },
};

const SETTINGS = {
  settings: {
    warningText: "Cancelling ends your membership.",
    rejoinProcessText: "Apply again to rejoin.",
    xeroArchiveContactsOnCancellation: false,
    xeroContactGroups: [{ groupId: "group-1", groupName: "Cancelled members" }],
  },
};

type Answer = () => Response | Promise<Response>;

function queue(rows: unknown[]) {
  return {
    requests: rows,
    pendingCount: rows.length,
    page: 1,
    pageSize: 25,
    total: rows.length,
    totalPages: rows.length ? 1 : 0,
  };
}

/** Every read answers through `answer`; a successful answer carries `filled` or empty queues. */
function serve(answer: Answer, filled = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const gate = await answer();
      if (!gate.ok) return gate;
      const url = String(input);
      if (url.includes("/api/admin/membership-cancellation-settings")) return Response.json(SETTINGS);
      if (url.includes("/api/admin/member-lifecycle-action-requests")) {
        return Response.json(queue(filled ? [ARCHIVE] : []));
      }
      return Response.json(queue(filled ? [CANCELLATION] : []));
    }),
  );
}

const pending: Answer = () => new Promise<Response>(() => {});
const ok: Answer = () => Response.json({});
const down: Answer = () => Response.json({ error: "Cancellations are unavailable" }, { status: 500 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  officer.membership = "edit";
  location.search = "";
});

const H1 = getAdminPage("membership-cancellations").label;

function names(level: number) {
  return screen.queryAllByRole("heading", { level }).map((heading) => heading.textContent);
}

describe("/admin/membership/membership-cancellations heading outline, Requests tab (#5216)", () => {
  const QUEUES = ["Archive Review Queue", "Cancellation Review Queue"];

  function expectRequestsTab(levelFour: string[] = []) {
    expect(names(2)).toEqual(["Requests"]);
    expect(names(3)).toEqual(QUEUES);
    expect(names(4)).toEqual(levelFour);
    expectSoundOutline(H1);
  }

  it("while the queues load", () => {
    serve(pending);
    render(<MembershipCancellationsPage />);
    expect(screen.getByText("Loading requests...")).toBeInTheDocument();
    expectRequestsTab();
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("with a request in each queue, for %s", async (_who, membership) => {
    officer.membership = membership;
    serve(ok);
    render(<MembershipCancellationsPage />);
    await screen.findByText("Grace Hopper");
    await screen.findByText("Ada Lovelace");
    expectRequestsTab([`Request ${CANCELLATION.id.slice(-8)}`]);
  });

  it("with both queues empty", async () => {
    serve(ok, false);
    render(<MembershipCancellationsPage />);
    await screen.findByText("No archive requests are awaiting review.");
    await screen.findByText("No membership cancellation requests match this filter.");
    expectRequestsTab();
  });

  it("the queues failed to load", async () => {
    serve(down);
    render(<MembershipCancellationsPage />);
    await screen.findByText("Cancellations are unavailable");
    expectRequestsTab();
  });
});

describe("/admin/membership/membership-cancellations heading outline, Settings tab (#5216)", () => {
  function renderSettings() {
    location.search = "tab=settings";
    render(<MembershipCancellationsPage />);
  }

  /** The tab's own level 2 is the only heading under the h1. */
  function expectSettingsTab() {
    expect(names(2)).toEqual(["Settings"]);
    expect(names(3)).toEqual([]);
    expectSoundOutline(H1);
  }

  it("while the settings load", () => {
    serve(pending);
    renderSettings();
    expect(screen.getByText("Loading membership cancellation settings")).toBeInTheDocument();
    expectSettingsTab();
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("loaded, for %s", async (_who, membership) => {
    officer.membership = membership;
    serve(ok);
    renderSettings();
    expect(await screen.findByLabelText("Cancellation warning")).toHaveValue(SETTINGS.settings.warningText);
    expectSettingsTab();
  });

  it("the settings failed to load", async () => {
    const { toast } = await import("sonner");
    serve(down);
    renderSettings();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("Cancellations are unavailable"));
    expectSettingsTab();
  });
});

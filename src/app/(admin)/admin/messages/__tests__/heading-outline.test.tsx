// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Messages & email hub's heading outlines in every state each screen
 * renders (#5216, `INV-PUB-006`): one h1 per screen and its cards level 2
 * under it. On the notice editor's pages the editor's card is the page, so its
 * title is the h1, and a hidden h1 holds the page while the notice loads. Real
 * pages and panels; only `fetch`, the session and the server reads are faked.
 */

const mocks = vi.hoisted(() => ({
  canEdit: true as boolean | undefined,
  noticeId: "notice-1",
  canViewRoster: true,
  findMembers: vi.fn(),
}));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => mocks.canEdit,
}));

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("notFound");
  },
  useParams: () => ({ id: mocks.noticeId }),
  usePathname: () => "/admin/messages",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "officer-1" } }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { member: { findMany: mocks.findMembers } } }));
vi.mock("@/lib/admin-notification-preferences", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/admin-notification-preferences")),
  canViewAdminNotificationRoster: () => mocks.canViewRoster,
  isAdminNotificationRecipient: () => true,
}));
vi.mock("@/lib/admin-permissions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/admin-permissions")),
  hasAdminAreaAccess: () => true,
}));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: async () => ({ commsPortal: true }),
}));
vi.mock("@/lib/club-post-retention", () => ({
  countPostsBeyondRetention: async () => 0,
  loadClubPostSettings: async () => ({
    retentionDays: 365,
    lastCleanupAt: null,
    lastCleanupDeleted: null,
  }),
}));
vi.mock("@/lib/club-posts-admin", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-posts-admin")),
  listClubPostShareProblems: async () => [],
  listClubPostsForAdmin: async () => [],
}));

import type { AdminNoticeData } from "@/components/admin/notice-editor";
import CommunicationsPage from "../communications/page";
import AdminMessageBoardPage from "../message-board/page";
import EditNoticePage from "../notices/[id]/page";
import NewNoticePage from "../notices/new/page";
import AdminNoticesPage from "../notices/page";
import NotificationRecipientsPage from "../notification-recipients/page";
import NotificationsHubPage from "../notifications/page";

type State = "loading" | "loaded" | "failed";

/** Every read answers with `loaded`, hangs, or fails, by state. */
function serve(state: State, loaded: Record<string, unknown> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") {
        return Response.json({ error: "The service is unavailable" }, { status: 500 });
      }
      const url = String(input);
      const key = Object.keys(loaded).find((prefix) => url.startsWith(prefix));
      return Response.json(key ? loaded[key] : {});
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mocks.canEdit = true;
  mocks.noticeId = "notice-1";
  mocks.canViewRoster = true;
});

const STATES: State[] = ["loading", "loaded", "failed"];

const NOTICE: AdminNoticeData = {
  id: "notice-1",
  title: "Lodge closed for maintenance",
  status: "DRAFT",
  bodyHtml: "<p>The lodge is closed.</p>",
  publishedAt: null,
  expiresAt: null,
  pinned: false,
  requiresAcknowledgement: false,
  financialMembersOnly: false,
  emailedAt: null,
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
  createdByName: "Ada Officer",
  audiences: [],
  audienceCount: 0,
  readCount: 0,
  acknowledgedCount: 0,
};

describe("/admin/messages/notifications (the hub) heading outline (#5216)", () => {
  it("draws each destination card at level 2 under the h1", () => {
    render(<NotificationsHubPage />);
    expect(headingNamesAt(2)).toEqual([
      "Delivery Rules",
      "Recipients",
      "Email Messages",
      "Booking Messages",
      "Membership Cancellation",
    ]);
    expectSoundOutline("Notifications & Email");
  });
});

describe("/admin/messages/notification-recipients heading outline (#5216)", () => {
  it("each admin's card is a level 2 under the h1", async () => {
    mocks.findMembers.mockResolvedValue([
      {
        id: "member-1",
        firstName: "Ada",
        lastName: "Officer",
        email: "ada@example.org",
        canLogin: true,
        accessRoles: [],
        notificationPreference: null,
      },
    ]);
    render(await NotificationRecipientsPage());
    expect(headingNamesAt(2)).toEqual(["Ada Officer"]);
    expectSoundOutline("Recipients");
  });

  it("an officer who may not see the roster", async () => {
    mocks.canViewRoster = false;
    render(await NotificationRecipientsPage());
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline("Recipients");
  });
});

describe("/admin/messages/communications heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state, { "/api/admin/communications/history": { history: [] } });
    render(<CommunicationsPage />);
    if (state !== "loading") await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(headingNamesAt(2)).toEqual(["Compose Message", "Send History"]);
    expectSoundOutline("Communications");
  });
});

describe("/admin/messages/notices heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state, {
      "/api/admin/notices": { published: [], draft: [NOTICE], archived: [] },
    });
    render(<AdminNoticesPage />);
    if (state === "loaded") await screen.findByText(NOTICE.title);
    else if (state === "failed") await screen.findByText(/Failed to load notices/);
    expect(headingNamesAt(2)).toEqual(
      state === "loaded" ? ["Published", "Drafts", "Archived"] : [],
    );
    expectSoundOutline("Member notices");
  });
});

describe("/admin/messages/notices/new heading outline (#5216)", () => {
  it("the editor's card is the page", () => {
    serve("loaded");
    render(<NewNoticePage />);
    expectSoundOutline("New notice");
  });
});

describe("/admin/messages/notices/[id] heading outline (#5216)", () => {
  it("loading", () => {
    serve("loading");
    render(<EditNoticePage />);
    expectSoundOutline("Member Notice");
  });

  it.each([
    ["an officer who can edit", true],
    ["a view-only officer", false],
  ] as const)("loaded, for %s", async (_who, canEdit) => {
    mocks.canEdit = canEdit;
    serve("loaded", {
      "/api/admin/notices/notice-1/reads": {
        requiresAcknowledgement: false,
        rows: [],
        page: 1,
        pageSize: 25,
        total: 0,
        totalPages: 1,
        audienceCount: 0,
        readCount: 0,
        acknowledgedCount: 0,
      },
      "/api/admin/notices/notice-1": { notice: NOTICE },
    });
    render(<EditNoticePage />);
    await screen.findByText(/No members in this notice/);
    expect(headingNamesAt(2)).toEqual(["Read status"]);
    expectSoundOutline("Edit notice");
  });

  it("not found", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    render(<EditNoticePage />);
    await screen.findByText(/does not exist/);
    expectSoundOutline("Notice not found");
  });

  it("failed to load", async () => {
    serve("failed");
    render(<EditNoticePage />);
    await screen.findByText(/Failed to load this notice/);
    expectSoundOutline("Notice not found");
  });
});

describe("/admin/messages/message-board heading outline (#5216)", () => {
  it.each([
    ["an officer who can edit", true],
    ["a view-only officer", false],
  ] as const)("for %s", async (_who, canEdit) => {
    mocks.canEdit = canEdit;
    render(await AdminMessageBoardPage({ searchParams: Promise.resolve({}) }));
    expect(headingNamesAt(2)).toContain("Retention");
    expectSoundOutline("Message board");
  });
});

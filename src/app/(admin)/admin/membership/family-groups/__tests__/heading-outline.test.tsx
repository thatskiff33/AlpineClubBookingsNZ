// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * Family Groups' heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Family Groups" h1 and one level 2 per tab. On the Groups
 * tab the two queue cards, the new-group form and the group editor are each a
 * level 3 under "Groups", and the editor's own sections a level 4. On the
 * Suggestions tab the three counts are figures, not headings. The page, the
 * editor and the suggestions panel render for real; only the session, the
 * router and the API are answered here.
 */

const officer = vi.hoisted(() => ({ membership: "edit" as "edit" | "view" }));
const location = vi.hoisted(() => ({ search: new URLSearchParams() }));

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

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => location.search,
}));

import FamilyGroupsPage from "../page";
import { GROUP_LOAD_FALLBACK } from "@/components/admin/family-groups/family-group-refusals";

const PARENT = {
  id: "parent-1",
  firstName: "John",
  lastName: "Smith",
  email: "smiths@example.org",
  ageTier: "ADULT",
  active: true,
  canLogin: true,
  ageLabel: "52 years",
};
const PARTNER = { ...PARENT, id: "partner-1", firstName: "Jane", canLogin: false, ageLabel: "50 years" };

const GROUP = {
  id: "fg-1",
  name: "Smith Family",
  createdAt: "2026-01-01T00:00:00.000Z",
  members: [PARENT, PARTNER],
  memberCount: 2,
  inactiveCount: 0,
  pendingRequests: 1,
};

const REQUEST = {
  id: "request-1",
  type: "JOIN_REQUEST",
  createdAt: "2026-06-01T00:00:00.000Z",
  requester: {
    id: "joiner-1",
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.org",
    ageLabel: "36 years",
  },
  familyGroup: { id: GROUP.id, name: GROUP.name, members: [] },
  matchingMembers: [],
};

const INVITE = {
  id: "invite-1",
  invitedEmail: "partner@example.org",
  expiresAt: "2026-07-08T00:00:00.000Z",
  createdAt: "2026-06-24T00:00:00.000Z",
  familyGroupId: GROUP.id,
  familyGroupName: GROUP.name,
  createdBy: { id: PARENT.id, name: "John Smith" },
};

const SUGGESTION = {
  signature: "lovelace",
  suggestedName: "Lovelace Family",
  reason: "Shared last name",
  score: 12,
  members: [
    {
      id: "joiner-1",
      firstName: "Ada",
      lastName: "Lovelace",
      email: "ada@example.org",
      ageTier: "ADULT",
      canLogin: true,
      xeroContactId: null,
      ageLabel: "36 years",
    },
  ],
};

type Answer = () => Response | Promise<Response>;

/**
 * Every list read answers through `lists`, filled or empty; the editor's own
 * read of the group answers through `detail`.
 */
function serve(lists: Answer, { filled = true, detail = lists }: { filled?: boolean; detail?: Answer } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `/api/admin/family-groups/${GROUP.id}`) {
        const gate = await detail();
        return gate.ok ? Response.json(GROUP) : gate;
      }
      if (url.includes("/member-search")) return Response.json({ members: [] });
      const gate = await lists();
      if (!gate.ok) return gate;
      if (url.includes("/family-groups/requests")) return Response.json({ requests: filled ? [REQUEST] : [] });
      if (url.includes("/family-groups/partner-invites")) return Response.json({ invites: filled ? [INVITE] : [] });
      if (url.includes("/api/admin/family-suggestions")) {
        return Response.json({
          suggestions: filled ? [SUGGESTION] : [],
          ungroupedCount: 4,
          totalMembers: 12,
          hiddenCount: 0,
        });
      }
      return Response.json({ familyGroups: filled ? [GROUP] : [] });
    }),
  );
}

const pending: Answer = () => new Promise<Response>(() => {});
const ok: Answer = () => Response.json({});
const down: Answer = () => Response.json({ error: "Family groups are unavailable" }, { status: 500 });

afterEach(async () => {
  // Let a read still in flight settle before the tree goes away.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  cleanup();
  vi.unstubAllGlobals();
  officer.membership = "edit";
  location.search = new URLSearchParams();
});

const H1 = "Family Groups";

describe("/admin/membership/family-groups heading outline, Groups tab (#5216)", () => {
  const QUEUES = (count: number) => [
    `${count}Pending Family Group Changes`,
    `${count}Outstanding Partner Invitations`,
  ];

  function expectGroupsTab(levelThree: string[], levelFour: string[] = []) {
    expect(headingNamesAt(2)).toEqual(["Groups"]);
    expect(headingNamesAt(3)).toEqual(levelThree);
    expect(headingNamesAt(4)).toEqual(levelFour);
    expectSoundOutline(H1);
  }

  it("while the groups and queues load", () => {
    serve(pending);
    render(<FamilyGroupsPage />);
    expect(screen.getByText("Loading pending family group changes...")).toBeInTheDocument();
    expectGroupsTab(QUEUES(0));
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("with a group, a request and an invitation, for %s", async (_who, membership) => {
    officer.membership = membership;
    serve(ok);
    render(<FamilyGroupsPage />);
    await screen.findByRole("button", { name: "Edit Smith Family" });
    await screen.findByText("partner@example.org");
    expectGroupsTab(QUEUES(1));
  });

  it("with no groups and empty queues", async () => {
    serve(ok, { filled: false });
    render(<FamilyGroupsPage />);
    await screen.findByText("No family groups yet. Create one to link members together.");
    expectGroupsTab(QUEUES(0));
  });

  it("the groups and queues failed to load", async () => {
    serve(down);
    render(<FamilyGroupsPage />);
    await screen.findByText("No family group changes are awaiting review.");
    expectGroupsTab(QUEUES(0));
  });

  it("with the new-group form open", async () => {
    serve(ok);
    render(<FamilyGroupsPage />);
    await screen.findByRole("button", { name: "Edit Smith Family" });
    fireEvent.click(screen.getByRole("button", { name: "New Group" }));
    expectGroupsTab([...QUEUES(1), "New Family Group"]);
  });

  it("while the editor loads its group", async () => {
    serve(ok, { detail: pending });
    render(<FamilyGroupsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Smith Family" }));
    expect(screen.getByText("Loading family group...")).toBeInTheDocument();
    expectGroupsTab(QUEUES(1));
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("with the editor open, for %s", async (_who, membership) => {
    officer.membership = membership;
    serve(ok);
    render(<FamilyGroupsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Smith Family" }));
    await screen.findByRole("heading", { name: "Edit Family Group" });
    expectGroupsTab(
      [...QUEUES(1), "Edit Family Group"],
      ["Shared email & login", "Pending family changes"],
    );
  });

  it("the editor could not load its group", async () => {
    serve(ok, { detail: down });
    render(<FamilyGroupsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Smith Family" }));
    // A 5xx's own text is hidden (#5347): the editor shows its own load message.
    await screen.findByText(GROUP_LOAD_FALLBACK);
    expectGroupsTab(QUEUES(1));
  });
});

describe("/admin/membership/family-groups heading outline, Suggestions tab (#5216)", () => {
  function renderSuggestions() {
    location.search = new URLSearchParams("tab=suggestions");
    render(<FamilyGroupsPage />);
  }

  /** The tab's own level 2 is the only heading under the h1: no count is one. */
  function expectSuggestionsTab() {
    expect(headingNamesAt(2)).toEqual(["Family Group Suggestions"]);
    expect(headingNamesAt(3)).toEqual([]);
    expectSoundOutline(H1);
  }

  it("while the suggestions load", () => {
    serve(pending);
    renderSuggestions();
    expect(screen.getByText("Loading suggestions...")).toBeInTheDocument();
    expectSuggestionsTab();
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("with a suggestion, for %s", async (_who, membership) => {
    officer.membership = membership;
    serve(ok);
    renderSuggestions();
    await screen.findByDisplayValue("Lovelace Family");
    expect(screen.getByText("Ungrouped Members")).toBeInTheDocument();
    expectSuggestionsTab();
  });

  it("with no suggestion", async () => {
    serve(ok, { filled: false });
    renderSuggestions();
    await screen.findByText(/^No suggestions found\./);
    expectSuggestionsTab();
  });

  it("the suggestions failed to load", async () => {
    serve(down);
    renderSuggestions();
    await screen.findByText("Failed to load suggestions");
    expectSuggestionsTab();
  });
});

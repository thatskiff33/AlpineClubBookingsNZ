// @vitest-environment jsdom

/**
 * A refused family-group save, delete or partner-invitation revoke reads the
 * one way every admin write does (#5347): a worded 403 keeps its own sentence,
 * a bare 403 shows the shared reason (never the raw word "Forbidden"), a 4xx
 * shows the route's sentence, and a 5xx shows the screen's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import {
  installScrollIntoViewSpy,
  removeScrollIntoViewSpy,
} from "@/lib/__tests__/helpers/focus";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "u1", adminPermissionMatrix: { membership: "edit" } } },
    status: "authenticated",
  }),
}));

const stableSearchParams = new URLSearchParams();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => stableSearchParams,
}));

import FamilyGroupsPage from "../page";

type Answer = () => Response | Promise<Response>;

const SMITH = {
  id: "g1",
  name: "Smith Family",
  members: [],
  memberCount: 0,
  inactiveCount: 0,
  pendingRequests: 0,
  createdAt: "2026-04-15T23:30:00.000Z",
};

const INVITE = {
  id: "invite-1",
  invitedEmail: "partner@example.org",
  expiresAt: "2026-07-08T00:00:00.000Z",
  createdAt: "2026-06-24T00:00:00.000Z",
  familyGroupId: "g1",
  familyGroupName: "Smith Family",
  createdBy: { id: "m1", name: "John Smith" },
};

const ARIHIA = {
  id: "m1",
  firstName: "Arihia",
  lastName: "Kea",
  email: "arihia@example.test",
  ageLabel: "Adult",
};

const REVOKE_FALLBACK =
  "Could not revoke the invitation to partner@example.org. It may have just been claimed or already revoked.";

/** The reads succeed; `answer` stands in for the one write the case refuses. */
function stubFetch(refuses: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (refuses(url, method)) return answer();
      if (url.startsWith("/api/admin/family-groups/requests")) return Response.json({ requests: [] });
      if (url.startsWith("/api/admin/family-groups/partner-invites")) {
        return Response.json({ invites: [INVITE] });
      }
      if (url.startsWith("/api/admin/family-groups/member-search")) {
        return Response.json({ members: [ARIHIA] });
      }
      if (url.startsWith("/api/admin/family-groups/g1")) return Response.json({ ...SMITH });
      if (url.startsWith("/api/admin/family-groups")) return Response.json({ familyGroups: [SMITH] });
      return Response.json({ members: [] });
    }),
  );
}

async function refuseSave(answer: Answer) {
  stubFetch((url, method) => url === "/api/admin/family-groups" && method === "POST", answer);
  render(<FamilyGroupsPage />);
  fireEvent.click(await screen.findByRole("button", { name: /New Group/ }));
  fireEvent.change(screen.getByLabelText("Group Name"), { target: { value: "Kea Family" } });
  fireEvent.change(screen.getByPlaceholderText("Search members by name or email..."), {
    target: { value: "Ari" },
  });
  fireEvent.click(await screen.findByRole("button", { name: /Arihia Kea/ }));
  fireEvent.click(screen.getByRole("button", { name: "Create Group" }));
}

async function refuseDelete(answer: Answer) {
  stubFetch((url, method) => method === "DELETE" && url.endsWith("/g1"), answer);
  render(<FamilyGroupsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Delete Smith Family" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete group" }));
}

async function refuseRevoke(answer: Answer) {
  stubFetch((url, method) => method === "DELETE" && url.includes("partner-invites"), answer);
  render(<FamilyGroupsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke invitation" }));
}

beforeEach(() => installScrollIntoViewSpy());

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  removeScrollIntoViewSpy();
  vi.unstubAllGlobals();
});

describe.each([
  ["a refused group save", refuseSave, "Failed to save"],
  ["a refused group delete", refuseDelete, "Failed to delete family group"],
  ["a refused partner-invitation revoke", refuseRevoke, REVOKE_FALLBACK],
])("family groups: %s", (_label, refuse, fallback) => {
  itWordsA403Save({ submit: async (answer) => void (await refuse(answer)) });

  it("shows the route's sentence for a 4xx", async () => {
    await refuse(() => Response.json({ error: "That group no longer exists." }, { status: 404 }));

    expect(await screen.findByText("That group no longer exists.")).toBeInTheDocument();
  });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await refuse(() => Response.json({ error: "private database detail" }, { status: 500 }));

    expect(await screen.findByText(fallback)).toBeInTheDocument();
    expect(screen.queryByText("private database detail")).not.toBeInTheDocument();
  });
});

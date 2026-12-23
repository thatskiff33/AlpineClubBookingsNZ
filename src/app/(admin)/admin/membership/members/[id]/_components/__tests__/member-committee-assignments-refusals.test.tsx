// @vitest-environment jsdom

// #5347: every refused read or write on the member record's committee card
// words itself the one way every admin screen does. A worded 403 keeps its own
// sentence, a bare 403 shows the shared reason on a save and the card's own
// view-forbidden sentence on a load (never the raw word "Forbidden"), a 4xx
// shows the server's sentence and a 5xx shows the card's own message.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "admin-1", adminPermissionMatrix: { membership: "edit" } } },
  }),
}));

import { MemberCommitteeAssignmentsCard } from "../member-committee-assignments-card";
import type { MemberDetail } from "../../_types";

const ROLE = {
  id: "role-chair",
  key: "chair",
  name: "Chair",
  description: null,
  contactEmail: "chair@club.test",
  isActive: true,
  sortOrder: 0,
  assignmentCount: 0,
};

const ASSIGNMENT = {
  id: "assignment-1",
  memberId: "member-1",
  committeeRoleId: ROLE.id,
  blurb: null,
  sortOrder: 0,
  published: false,
  showPhone: false,
  contactable: false,
  contactEmailMode: "ROLE",
  contactEmailOverride: null,
  isActive: true,
  committeeRole: ROLE,
  member: { email: "alice@example.test" },
};

const member = {
  id: "member-1",
  firstName: "Alice",
  lastName: "Summit",
  email: "alice@example.test",
  committeeAssignments: [ASSIGNMENT],
} as unknown as MemberDetail;

type Answer = () => Response | Promise<Response>;

function stubFetch(refuses: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (refuses(url, init?.method ?? "GET")) return answer();
      if (url.startsWith("/api/admin/committee/roles")) return Response.json({ roles: [ROLE] });
      return Response.json({});
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function loadRoles(answer: Answer) {
  stubFetch((url) => url.startsWith("/api/admin/committee/roles"), answer);
  render(<MemberCommitteeAssignmentsCard member={member} onSaved={vi.fn()} />);
}

async function saveAssignment(answer: Answer) {
  stubFetch((_url, method) => method === "PATCH", answer);
  render(<MemberCommitteeAssignmentsCard member={member} onSaved={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit assignment" }));
  fireEvent.click(await screen.findByRole("button", { name: /Save Assignment/ }));
}

async function removeAssignment(answer: Answer) {
  vi.stubGlobal("confirm", () => true);
  stubFetch((_url, method) => method === "DELETE", answer);
  render(<MemberCommitteeAssignmentsCard member={member} onSaved={vi.fn()} />);
  const remove = await screen.findByRole("button", { name: "Remove assignment" });
  await waitFor(() => expect(remove).not.toBeDisabled());
  fireEvent.click(remove);
}

const VIEW_FORBIDDEN =
  "Your admin role cannot view committee roles. Membership view access is required. Refresh the page to see the latest permissions.";

describe("member committee card: a refused roles read", () => {
  itKeepsAWordedForbiddenLoad({ submit: loadRoles });
  itWordsABareForbiddenLoad({ submit: loadRoles, viewForbidden: VIEW_FORBIDDEN });

  it("shows the server's sentence for a 409", async () => {
    await loadRoles(() => Response.json({ error: "Roles are locked." }, { status: 409 }));
    expect(await screen.findByText("Roles are locked.")).toBeInTheDocument();
  });

  it("shows the card's own sentence for a 500, never the server's text", async () => {
    await loadRoles(() => Response.json({ error: "db exploded" }, { status: 500 }));
    expect(await screen.findByText("Failed to load committee roles")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});

describe("member committee card: a refused assignment save", () => {
  itWordsA403Save({ submit: saveAssignment });
});

describe("member committee card: a refused assignment removal", () => {
  itWordsA403Save({ submit: removeAssignment });

  it("shows the card's own sentence for a 500", async () => {
    await removeAssignment(() => Response.json({ error: "db exploded" }, { status: 500 }));
    expect(await screen.findByText("Failed to remove committee assignment")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});

// @vitest-environment jsdom

// #5347: every refused committee read or write words itself the one way every
// admin screen does. A worded 403 keeps its own sentence, a bare 403 shows the
// shared reason on a save and the screen's own view-forbidden sentence on a
// load (never the raw word "Forbidden"), and a 4xx shows the server's sentence.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  itKeepsAWordedForbiddenLoad,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import {
  installScrollIntoViewSpy,
  removeScrollIntoViewSpy,
} from "@/lib/__tests__/helpers/focus";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: { membership: "edit" },
      },
    },
  }),
}));

vi.mock("@/components/admin/committee-photo-display-control", () => ({
  CommitteePhotoDisplayControl: () => null,
}));

import CommitteePage from "@/app/(admin)/admin/membership/committee/page";

const role = {
  id: "role-1",
  key: "treasurer",
  name: "Treasurer",
  description: null,
  contactEmail: null,
  isActive: true,
  sortOrder: 1,
  assignmentCount: 1,
};

const assignment = {
  id: "assign-1",
  memberId: "member-1",
  committeeRoleId: "role-1",
  blurb: null,
  sortOrder: 0,
  published: true,
  showPhone: false,
  contactable: false,
  isActive: true,
  committeeRole: role,
  member: {
    id: "member-1",
    displayName: "Ada Example",
    email: "ada@example.org",
    phone: null,
    role: "MEMBER",
    active: true,
  },
};

type Answer = () => Response | Promise<Response>;

/** The listed reads succeed; `answer` stands in for the one the case refuses. */
function stubFetch(refuses: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (refuses(url, method)) return answer();
      if (url.includes("/api/admin/committee/roles")) return Response.json({ roles: [role] });
      return Response.json({ assignments: [assignment] });
    }),
  );
}

beforeEach(() => {
  installScrollIntoViewSpy();
  vi.stubGlobal("confirm", () => true);
});

afterEach(() => {
  cleanup();
  removeScrollIntoViewSpy();
  vi.unstubAllGlobals();
});

async function loadRoles(answer: Answer) {
  stubFetch((url, method) => method === "GET" && url.includes("/committee/roles"), answer);
  render(<CommitteePage />);
}

async function loadAssignments(answer: Answer) {
  stubFetch((url, method) => method === "GET" && url.includes("/committee/assignments"), answer);
  render(<CommitteePage />);
}

async function saveRole(answer: Answer) {
  stubFetch((_url, method) => method === "POST", answer);
  render(<CommitteePage />);
  fireEvent.click(await screen.findByRole("button", { name: /Add Role/i }));
  fireEvent.change(await screen.findByLabelText(/Role Name/i), { target: { value: "Chair" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Role" }));
}

async function saveAssignment(answer: Answer) {
  stubFetch((_url, method) => method === "PATCH", answer);
  render(<CommitteePage />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Edit Ada Example as Treasurer" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Save Assignment" }));
}

async function removeAssignment(answer: Answer) {
  stubFetch((_url, method) => method === "DELETE", answer);
  render(<CommitteePage />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Remove Ada Example as Treasurer" }),
  );
}

const VIEW_FORBIDDEN =
  "Your admin role cannot view committee roles and assignments. Membership view access is required. Refresh the page to see the latest permissions.";

describe("committee: a refused roles read", () => {
  itKeepsAWordedForbiddenLoad({ submit: loadRoles });
  itWordsABareForbiddenLoad({ submit: loadRoles, viewForbidden: VIEW_FORBIDDEN });
});

describe("committee: a refused assignments read", () => {
  itKeepsAWordedForbiddenLoad({ submit: loadAssignments });
  itWordsABareForbiddenLoad({ submit: loadAssignments, viewForbidden: VIEW_FORBIDDEN });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await loadAssignments(() => Response.json({ error: "db exploded" }, { status: 500 }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load committee assignments");
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});

describe("committee: a refused role save", () => {
  itWordsA403Save({ submit: saveRole });

  it("shows the server's sentence for a 409", async () => {
    await saveRole(() => Response.json({ error: "That role already exists." }, { status: 409 }));

    expect(await screen.findByRole("alert")).toHaveTextContent("That role already exists.");
  });
});

describe("committee: a refused assignment save", () => {
  itWordsA403Save({ submit: saveAssignment });
});

describe("committee: a refused assignment removal", () => {
  itWordsA403Save({ submit: removeAssignment });

  it("shows the screen's own sentence for a 500", async () => {
    await removeAssignment(() => Response.json({ error: "db exploded" }, { status: 500 }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to remove assignment");
  });
});

it("a committee save that succeeds shows no refusal", async () => {
  await saveRole(() => Response.json({ role }));
  await Promise.resolve();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

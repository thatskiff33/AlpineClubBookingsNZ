// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * Committee's heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Committee" h1; the Committee Photos, Committee Settings
 * and Member-Linked Assignments cards each a level 2 under it; and the role
 * form and the assignment form a level 3 inside the card that opens them.
 */

const access = vi.hoisted(() => ({ canEdit: true as boolean | undefined }));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => access.canEdit,
}));

import CommitteePage from "../page";

const ROLE = {
  id: "role-1",
  key: "treasurer",
  name: "Treasurer",
  description: "Keeps the books.",
  contactEmail: "treasurer@example.org",
  isActive: true,
  sortOrder: 0,
  assignmentCount: 1,
};

const ASSIGNMENT = {
  id: "assignment-1",
  memberId: "member-1",
  committeeRoleId: ROLE.id,
  blurb: "Ten years on the committee.",
  sortOrder: 0,
  published: true,
  showPhone: false,
  contactable: true,
  isActive: true,
  committeeRole: ROLE,
  member: {
    id: "member-1",
    displayName: "Ada Lovelace",
    email: "ada@example.org",
    phone: null,
    role: "MEMBER",
    active: true,
  },
};

type Answer = () => Response | Promise<Response>;

function serve(committee: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/public-content-settings")) {
        return Response.json({ settings: { committeePhotoDisplay: "CIRCLE" } });
      }
      if (url.includes("/api/admin/committee/roles")) {
        const answer = await committee();
        return answer.ok ? Response.json({ roles: [ROLE] }) : answer;
      }
      if (url.includes("/api/admin/committee/assignments")) {
        const answer = await committee();
        return answer.ok ? Response.json({ assignments: [ASSIGNMENT] }) : answer;
      }
      return Response.json({});
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  access.canEdit = true;
});

const H1 = "Committee";
const CARDS = ["Committee Photos", "Committee Settings", "Member-Linked Assignments"];

function expectCardsAtLevelTwo() {
  for (const name of CARDS) {
    expect(screen.getByRole("heading", { level: 2, name })).toBeInTheDocument();
  }
}

describe("/admin/membership/committee heading outline (#5216)", () => {
  it("loading", () => {
    serve(() => new Promise<Response>(() => {}));
    render(<CommitteePage />);
    expectCardsAtLevelTwo();
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit", true],
    ["a view-only officer", false],
  ])("loaded, for %s", async (_who, canEdit) => {
    access.canEdit = canEdit;
    serve(() => Response.json({}));
    render(<CommitteePage />);
    await screen.findByText("Ada Lovelace");
    expectCardsAtLevelTwo();
    expectSoundOutline(H1);
  });

  it("failed to load", async () => {
    serve(() => Response.json({ error: "Committee is unavailable" }, { status: 500 }));
    render(<CommitteePage />);
    await screen.findByText("Committee is unavailable");
    expectCardsAtLevelTwo();
    expectSoundOutline(H1);
  });

  it("the role form open", async () => {
    serve(() => Response.json({}));
    render(<CommitteePage />);
    await screen.findByText("Ada Lovelace");
    fireEvent.click(screen.getByRole("button", { name: "Add Role" }));
    expect(screen.getByRole("heading", { level: 3, name: "Add Role" })).toBeInTheDocument();
    expectSoundOutline(H1);
  });

  it("the assignment form open", async () => {
    serve(() => Response.json({}));
    render(<CommitteePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Ada Lovelace as Treasurer" }));
    expect(screen.getByRole("heading", { level: 3, name: "Edit Assignment" })).toBeInTheDocument();
    expectSoundOutline(H1);
  });
});

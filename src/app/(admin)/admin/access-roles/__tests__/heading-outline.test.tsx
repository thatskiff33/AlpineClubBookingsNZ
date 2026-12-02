// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Access Roles heading outline in every state it renders (#5216,
 * `INV-PUB-006`): one h1, and the Editable Roles and Protected System Roles
 * cards level 2 under it, while the roles load, once they arrive, when the
 * read fails, and for an officer who is not a Full Admin. Real page and cards;
 * only `fetch` and the session are faked.
 */

const session = vi.hoisted(() => ({ accessRoles: ["ADMIN"] as string[] }));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "officer-1", canLogin: true, accessRoles: session.accessRoles } },
  }),
}));

import AccessRolesPage from "../page";

const ROLE = {
  id: "role-1",
  key: "membership-officer",
  systemRole: null,
  label: "Membership Officer",
  description: "Looks after members.",
  sortOrder: 1,
  permissions: {
    overview: "view",
    bookings: "none",
    membership: "edit",
    finance: "none",
    lodge: "none",
    content: "none",
    support: "none",
  },
  requiresTwoFactor: null,
  memberCount: 2,
};

type State = "loading" | "loaded" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") return Response.json({ error: "down" }, { status: 500 });
      return Response.json({ roles: [ROLE] });
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  session.accessRoles = ["ADMIN"];
});

const CARDS = ["Editable Roles", "Protected System Roles"];

describe("/admin/access-roles heading outline (#5216)", () => {
  it("while the roles load", () => {
    serve("loading");
    render(<AccessRolesPage />);
    expect(screen.getByText("Loading access roles…")).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline("Access Roles");
  });

  it("loaded", async () => {
    serve("loaded");
    render(<AccessRolesPage />);
    await screen.findByText("Membership Officer");
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline("Access Roles");
  });

  it("loaded, for an officer who is not a Full Admin", async () => {
    session.accessRoles = ["USER"];
    serve("loaded");
    render(<AccessRolesPage />);
    await screen.findByText("Membership Officer");
    expect(screen.getByText(/Only a Full Admin can create/)).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline("Access Roles");
  });

  it("the roles failed to load", async () => {
    serve("failed");
    render(<AccessRolesPage />);
    await screen.findByRole("alert");
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline("Access Roles");
  });
});

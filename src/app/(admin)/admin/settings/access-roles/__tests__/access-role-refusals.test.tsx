// @vitest-environment jsdom

/**
 * A refused access role create, edit or delete reads the one way every admin
 * write does (#5347). Managing roles is Full-Admin only, so a worded 403 keeps
 * its own sentence and a bare 403 says the change needs Full Admin access,
 * never the raw word "Forbidden" nor the area-edit reason; a 4xx shows the
 * route's sentence and a 5xx the screen's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsAFullAdminWrite,
} from "@/lib/__tests__/support/failed-write-cases";
import { AccessRoleManager } from "../_components/access-role-manager";

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));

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
  memberCount: 0,
};

type Answer = () => Response | Promise<Response>;

/** The load answers with the role; the write (POST, PATCH or DELETE) with `answer`. */
function serve(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method ? answer() : Response.json({ roles: [ROLE] }),
    ),
  );
}

async function createRole(answer: Answer) {
  serve(answer);
  render(<AccessRoleManager actorIsFullAdmin />);
  await screen.findByText("Membership Officer");
  fireEvent.click(screen.getByRole("button", { name: /New Role/ }));
  fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Treasurer" } });
  fireEvent.click(screen.getByRole("button", { name: "Create Role" }));
}

async function editRole(answer: Answer) {
  serve(answer);
  render(<AccessRoleManager actorIsFullAdmin />);
  await screen.findByText("Membership Officer");
  fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Save Changes" }));
}

async function deleteRole(answer: Answer) {
  serve(answer);
  render(<AccessRoleManager actorIsFullAdmin />);
  await screen.findByText("Membership Officer");
  fireEvent.click(screen.getByRole("button", { name: /Delete/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete Role" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("access role refusals", () => {
  describe("creating a role", () => {
    itShowsEveryRefusal({ fallback: "Failed to save access role", submit: createRole });
    itWordsAFullAdminWrite({ fallback: "Failed to save access role", submit: createRole });
  });

  describe("editing a role", () => {
    itWordsAFullAdminWrite({ fallback: "Failed to save access role", submit: editRole });
  });

  describe("deleting a role", () => {
    itShowsEveryRefusal({ fallback: "Failed to delete access role", submit: deleteRole });
    itWordsAFullAdminWrite({ fallback: "Failed to delete access role", submit: deleteRole });
  });
});

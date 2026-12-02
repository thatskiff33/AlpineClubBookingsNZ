// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MEMBER_FIELDS_SETTINGS, MEMBER_FIELD_DEFINITIONS } from "@/config/member-fields";
import { headingOutline, expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * Member fields' heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Member fields" h1, out of sight while the settings
 * load, and nothing under it. Each field's card title is the label of its
 * checkbox, not a heading, so it names the checkbox and stays out of the
 * outline.
 */

const officer = vi.hoisted(() => ({ membership: "edit" as "edit" | "view" }));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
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

import AdminMemberFieldsPage from "../page";

const SETTINGS = {
  settings: DEFAULT_MEMBER_FIELDS_SETTINGS,
  updatedAt: null,
  updatedByMemberId: null,
};

function renderPage(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<AdminMemberFieldsPage />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  officer.membership = "edit";
});

const H1 = "Member fields";
const A_FIELD = MEMBER_FIELD_DEFINITIONS.showOccupation.label;

/** The h1 is the whole outline: no field label is announced as a heading. */
function expectOnlyThePageHeading() {
  expectSoundOutline(H1);
  expect(headingOutline()).toEqual([{ level: 1, name: H1 }]);
}

describe("/admin/membership/member-fields heading outline (#5216)", () => {
  it("while the settings load", () => {
    renderPage(() => new Promise<Response>(() => {}));
    expectOnlyThePageHeading();
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("loaded, for %s", async (_who, membership) => {
    officer.membership = membership;
    renderPage(() => Response.json(SETTINGS));
    expect(await screen.findByRole("checkbox", { name: A_FIELD })).toBeInTheDocument();
    expectOnlyThePageHeading();
  });

  it("while editing", async () => {
    renderPage(() => Response.json(SETTINGS));
    fireEvent.click(await screen.findByRole("button", { name: "Edit member fields" }));
    expect(screen.getByRole("checkbox", { name: A_FIELD })).toBeEnabled();
    expectOnlyThePageHeading();
  });

  it("the settings failed to load", async () => {
    // #5347: a refused request (4xx) shows the server's sentence; a 5xx shows the card's own.
    renderPage(() => Response.json({ error: "Member fields are unavailable" }, { status: 400 }));
    await screen.findByText("Member fields are unavailable");
    expectOnlyThePageHeading();
  });
});

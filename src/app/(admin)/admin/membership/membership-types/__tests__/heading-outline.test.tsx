// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
// The season renderer: this page derives the club's current season from
// `useClubTime()`, which throws with no provider mounted.
import { cleanup, render, screen } from "@/lib/__tests__/support/club-season-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Membership types heading outline in every state it renders (#5216,
 * `INV-PUB-006`): a visually hidden h1 over the spinner while the types load;
 * once they arrive, the page h1 with the Type list and Roll forward sections
 * level 2 and each type level 3 in the list; and the same two sections, with
 * no types, when the read fails. Real page; only `fetch`, the edit-access hook
 * and links are faked.
 */

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import AdminMembershipTypesPage from "../page";

function membershipType(id: string, name: string, sortOrder: number) {
  return {
    id,
    key: id.toUpperCase(),
    name,
    description: `${name} membership.`,
    isActive: true,
    isBuiltIn: true,
    bookingBehavior: "MEMBER_RATE",
    subscriptionBehavior: "REQUIRED",
    sortOrder,
    assignmentCount: 1,
    allowedAgeTiers: ["ADULT"],
    xeroContactGroupRules: [],
  };
}

type State = "loading" | "loaded" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") return Response.json({ error: "down" }, { status: 500 });
      const url = String(input);
      if (url === "/api/admin/membership-types") {
        return Response.json({
          membershipTypes: [membershipType("full", "Full", 0), membershipType("associate", "Associate", 1)],
        });
      }
      throw new Error(`Unstubbed fetch in test: ${url}`);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const H1 = "Membership types";
const SECTIONS = ["Type list", "Roll forward seasonal assignments"];

describe("/admin/membership/membership-types heading outline (#5216)", () => {
  it("while the types load", () => {
    serve("loading");
    render(<AdminMembershipTypesPage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });

  it("loaded", async () => {
    serve("loaded");
    render(<AdminMembershipTypesPage />);
    await screen.findByRole("heading", { level: 3, name: "Full" });
    expect(screen.getByRole("heading", { level: 1 })).not.toHaveClass("sr-only");
    expect(headingNamesAt(2)).toEqual(SECTIONS);
    expect(headingNamesAt(3)).toEqual(["Full", "Associate"]);
    expectSoundOutline(H1);
  });

  it("the types failed to load", async () => {
    serve("failed");
    render(<AdminMembershipTypesPage />);
    await screen.findByText("down");
    expect(headingNamesAt(2)).toEqual(SECTIONS);
    expect(headingNamesAt(3)).toEqual([]);
    expectSoundOutline(H1);
  });
});

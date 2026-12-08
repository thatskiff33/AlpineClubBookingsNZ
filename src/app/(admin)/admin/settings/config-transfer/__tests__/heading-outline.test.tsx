// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Export & Import heading outline in both states it renders (#5216,
 * `INV-PUB-006`): for a Full Admin, the page h1 with its Export and Import
 * cards level 2 under it; for any other officer, the full-admin-only notice
 * under a visually hidden h1 of the same name. The page reads nothing until
 * the officer acts, so there is no loading state. Real page and cards; only
 * the session is faked.
 */

const session = vi.hoisted(() => ({ accessRoles: ["ADMIN"] as string[] }));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "officer-1", canLogin: true, accessRoles: session.accessRoles } },
  }),
}));

import ConfigTransferPage from "../page";

const H1 = getAdminPage("config-transfer").label;

afterEach(() => {
  cleanup();
  session.accessRoles = ["ADMIN"];
});

describe("/admin/config-transfer heading outline (#5216)", () => {
  it("for a Full Admin", () => {
    render(<ConfigTransferPage />);
    expect(headingNamesAt(2)).toEqual(["Export", "Import"]);
    expectSoundOutline(H1);
  });

  it("for an officer who is not a Full Admin", () => {
    session.accessRoles = ["USER"];
    render(<ConfigTransferPage />);
    expect(screen.getByText(/is available to full administrators only/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });
});

// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";
import { AGE_TIER_DEFAULTS } from "@/lib/policies/age-tier";

/**
 * Age Groups' heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the page h1, and the "Age Tier Boundaries" editor and the
 * "Current Boundaries" table each a level 2 under it.
 */

const access = vi.hoisted(() => ({ canEdit: true }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => access.canEdit,
}));

import AgeTierSettingsPage from "../page";

function serve(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  access.canEdit = true;
});

const H1 = getAdminPage("age-tier-settings").label;

async function expectBothCards() {
  for (const name of ["Age Tier Boundaries", "Current Boundaries"]) {
    expect(await screen.findByRole("heading", { level: 2, name })).toBeInTheDocument();
  }
}

describe("/admin/rules/age-tier-settings heading outline (#5216)", () => {
  it("loading", async () => {
    serve(() => new Promise<Response>(() => {}));
    render(<AgeTierSettingsPage />);
    await expectBothCards();
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit", true],
    ["a view-only officer", false],
  ])("loaded, for %s", async (_who, canEdit) => {
    access.canEdit = canEdit;
    serve(() => Response.json({ settings: AGE_TIER_DEFAULTS }));
    render(<AgeTierSettingsPage />);
    await screen.findAllByDisplayValue(AGE_TIER_DEFAULTS[0]!.label);
    await expectBothCards();
    expectSoundOutline(H1);
  });

  it("editing", async () => {
    serve(() => Response.json({ settings: AGE_TIER_DEFAULTS }));
    render(<AgeTierSettingsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await expectBothCards();
    expectSoundOutline(H1);
  });

  it("failed to load", async () => {
    serve(() => Response.json({ error: "Forbidden" }, { status: 403 }));
    render(<AgeTierSettingsPage />);
    await screen.findByText(/Your admin role cannot view the age tier settings/);
    await expectBothCards();
    expectSoundOutline(H1);
  });
});
